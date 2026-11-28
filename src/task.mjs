// Tasks on disk: the Roster, Task folder + Workspaces, query.md, task.json, and fanout's own small state file.
import fs from 'node:fs';
import path from 'node:path';
import { EFFORT_LEVELS } from './effort.mjs';
import { HOME, expandHome, nowIso, readJson, run, writeJsonAtomic } from './lib.mjs';
import { newWorkflow } from './workflow.mjs';

export const REPO = path.resolve(import.meta.dirname, '..');
export const STATE_FILE = path.join(HOME, '.config/fanout/state.json');
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** The Roster: $FANOUT_ROSTER, else roster.json, else the shipped roster.example.json (copy it to make your own). */
export function loadRoster() {
  const own = path.join(REPO, 'roster.json');
  const file = process.env.FANOUT_ROSTER ?? (fs.existsSync(own) ? own : path.join(REPO, 'roster.example.json'));
  const roster = readJson(file);
  if (!roster?.agents?.length) throw new Error(`${path.basename(file)} has no agents`);
  return roster;
}

/** The Roster id for `id`: an Agent renamed in the Roster keeps its former ids in `was` (astra6.2 → astra). */
export function rosterId(roster, id) {
  if (roster.agents.some((a) => a.id === id)) return id;
  return roster.agents.find((a) => a.was?.includes(id))?.id ?? id;
}

export function loadState() {
  return readJson(STATE_FILE, { mruParents: [], recentTasks: [] });
}

export function rememberTask(task) {
  const state = loadState();
  const parent = path.dirname(task.dir);
  state.mruParents = [parent, ...state.mruParents.filter((p) => p !== parent)].slice(0, 8);
  state.recentTasks = [{ dir: task.dir, name: task.name, createdAt: task.createdAt }, ...state.recentTasks.filter((t) => t.dir !== task.dir)].slice(0, 30);
  writeJsonAtomic(STATE_FILE, state);
}

export const taskFile = (dir) => path.join(dir, 'task.json');
export const loadTask = (dir) => readJson(taskFile(dir));
export const saveTask = (task) => writeJsonAtomic(taskFile(task.dir), task);

/** File names that are safe inside _inputs/. */
const safeName = (name) => path.basename(name).replace(/[^\p{L}\p{N}._ -]+/gu, '_').slice(0, 120) || 'file';

/** Unique safe names for Attachments, avoiding names already used in the Workspaces' _inputs/. */
function attachmentNames(attachments, taken = []) {
  const names = [];
  for (const a of attachments) {
    let n = safeName(a.name);
    while (names.includes(n) || taken.includes(n)) n = `_${n}`;
    names.push(n);
  }
  return names;
}

function copyAttachments(workspace, attachments, names) {
  if (!names.length) return;
  const inputs = path.join(workspace, '_inputs');
  fs.mkdirSync(inputs, { recursive: true });
  attachments.forEach((a, i) => {
    const dest = path.join(inputs, names[i]);
    if (a.b64 !== undefined) fs.writeFileSync(dest, Buffer.from(a.b64, 'base64'));
    else fs.copyFileSync(expandHome(a.path), dest);
  });
}

export const PROMPTS_DIR = 'Z_Prompts';
const pad = (n) => String(n).padStart(2, '0');

/**
 * The project's shared-context folder for a Task folder: a folder named like "public-context" (A_public-context,
 * PublicContext…) next to the Task folder or next to one of its parent folders, below the home folder; else null.
 */
export function publicContextOf(taskDir) {
  for (let dir = path.dirname(taskDir); dir !== HOME && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const hit = entries.find((e) => e.isDirectory() && /publiccontext$/.test(e.name.toLowerCase().replace(/[^a-z0-9]/g, '')));
    if (hit) return path.join(dir, hit.name);
  }
  return null;
}

/** The first free name for a prompt of `taskName` sent on `at`'s local date: <date>_<Task>.md, then _2, _3… */
export function promptFile(dir, taskName, at) {
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  for (let i = 1; ; i++) {
    const file = path.join(dir, `${date}_${taskName}${i > 1 ? `_${i}` : ''}.md`);
    if (!fs.existsSync(file)) return file;
  }
}

/**
 * Keep a copy of what the user wrote (a Query, Follow-up or Steer: their own text, without fanout's list of
 * Attachments) in the project's shared-context folder: <public-context>/Z_Prompts/<local date>_<Task>.md. A project
 * without one keeps nothing. Never in the way of sending: on failure it returns null.
 */
export function keepPrompt(task, text, at = new Date()) {
  try {
    const context = publicContextOf(task.dir);
    if (!context) return null;
    const dir = path.join(context, PROMPTS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    for (;;) {
      const file = promptFile(dir, task.name, at);
      try {
        fs.writeFileSync(file, text, { flag: 'wx' }); // another send may take the same name at the same moment
        return file;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  } catch {
    return null;
  }
}

/** The text every Agent receives: the Query plus the list of copied Attachments. */
export function composeQuery(query, attachmentNames) {
  if (!attachmentNames.length) return query;
  const list = attachmentNames.map((n) => `- _inputs/${n}`).join('\n');
  return `${query}\n\n附件（已复制到当前目录的 _inputs/）：\n${list}`;
}

/**
 * Create the Task folder, one Workspace per Agent, copy Attachments, write query.md and task.json.
 * attachments: [{ name, b64 } | { name, path }]
 */
export async function createTask({ name, parent, query, agentIds, attachments = [], effort = null, cheap = false, dryRun = false, workflow = null }) {
  effort = effort || (cheap ? 'low' : null);
  if (effort && !EFFORT_LEVELS.includes(effort)) throw Object.assign(new Error(`effort must be one of ${EFFORT_LEVELS.join('/')}`), { status: 400 });
  if (!NAME_RE.test(name ?? '')) throw Object.assign(new Error('Task name: letters, digits, . _ - (max 80)'), { status: 400 });
  if (!query?.trim()) throw Object.assign(new Error('Query is empty'), { status: 400 });
  const roster = loadRoster();
  const parentDir = path.resolve(expandHome(parent || roster.defaults?.parent || '~/Projects'));
  const dir = path.join(parentDir, name);
  const want = agentIds?.map((id) => rosterId(roster, id));
  const agents = roster.agents.filter((a) => (want?.length ? want.includes(a.id) : a.enabled !== false));
  if (!agents.length) throw Object.assign(new Error('no Agents selected'), { status: 400 });
  if (fs.existsSync(dir)) throw Object.assign(new Error(`Task folder already exists: ${dir}`), { status: 409 });

  const names = attachmentNames(attachments);
  const finalQuery = composeQuery(query, names);
  const task = {
    v: 1,
    name,
    dir,
    createdAt: nowIso(),
    attachments: names,
    effort,
    agents: agents.map((a) => agentRecord(a, roster, dir, name)),
  };
  const wf = newWorkflow(validWorkflow(workflow, roster), task.createdAt);
  if (wf) task.workflows = { 1: wf };
  if (dryRun) return { task, query: finalQuery };

  fs.mkdirSync(dir, { recursive: true });
  for (const agent of task.agents) {
    fs.mkdirSync(agent.workspace);
    if (roster.defaults?.gitInit) await run('git', ['init', '-q'], { cwd: agent.workspace });
    copyAttachments(agent.workspace, attachments, names);
  }
  fs.writeFileSync(path.join(dir, 'query.md'), finalQuery);
  keepPrompt(task, query);
  saveTask(task);
  rememberTask(task);
  return { task, query: finalQuery };
}

/** The Workflow options as asked, checked against the Roster (unknown Reviewers are an error, not a silent skip). */
export function validWorkflow(workflow, roster) {
  if (!workflow) return null;
  const ids = (list) => list?.map((id) => rosterId(roster, id));
  workflow = { ...workflow, reviewers: ids(workflow.reviewers), metaReviewers: ids(workflow.metaReviewers) };
  const unknown = [...(workflow.reviewers ?? []), ...(workflow.metaReviewers ?? [])].filter((id) => !roster.agents.some((a) => a.id === id));
  if (unknown.length) throw Object.assign(new Error(`no Agent ${unknown.join(', ')} in the Roster`), { status: 400 });
  if (workflow.effort && !EFFORT_LEVELS.includes(workflow.effort)) throw Object.assign(new Error(`effort must be one of ${EFFORT_LEVELS.join('/')}`), { status: 400 });
  return workflow;
}

/** A Roster Agent as the Task records it (its own copy: later Roster edits don't change a Task). */
function agentRecord(a, roster, dir, name) {
  return {
    id: a.id,
    name: a.name ?? null,
    host: a.host,
    model: a.model,
    effort: a.effort ?? null,
    maxEffort: a.maxEffort ?? null,
    permissionMode: a.permissionMode ?? null,
    label: a.label ?? null,
    route: a.route ?? roster.hosts?.[a.host]?.route ?? 'prefill',
    workspace: path.join(dir, `${name}-${a.id}`),
    status: 'queued',
    step: null,
    error: null,
    ids: {},
    handoff: 'n/a',
    modelVerified: null,
    t: { queued: nowIso() },
    summary: null,
    previous: [],
  };
}

/**
 * Add Roster Agents to an existing Task: same Query (query.md), same Effort level, same round-1 Attachments, each
 * in a new Workspace of the Task folder, so one Review covers them all. They join at round 1 only (no Follow-ups).
 * Returns the new Agent records, already saved in task.json; the caller dispatches them.
 */
export async function addAgents(task, { agentIds }) {
  const roster = loadRoster();
  const have = new Set(task.agents.map((a) => rosterId(roster, a.id))); // under a former id it is there already
  const want = agentIds?.map((id) => rosterId(roster, id)) ?? [];
  const picked = roster.agents.filter((a) => want.includes(a.id) && !have.has(a.id));
  if (!picked.length) throw Object.assign(new Error('no new Agents: pick Roster Agents that are not in this Task yet'), { status: 400 });
  // the round-1 Attachments, copied from a Workspace that has them (the upload itself is not kept)
  const names = task.attachments ?? [];
  const source = task.agents.map((a) => path.join(a.workspace, '_inputs')).find((d) => names.every((n) => fs.existsSync(path.join(d, n))));
  if (names.length && !source) throw Object.assign(new Error('the round-1 Attachments are no longer in any Workspace'), { status: 409 });
  const added = picked.map((a) => ({ ...agentRecord(a, roster, task.dir, task.name), addedAt: nowIso() }));
  for (const agent of added) {
    fs.mkdirSync(agent.workspace, { recursive: true });
    if (roster.defaults?.gitInit && !fs.existsSync(path.join(agent.workspace, '.git'))) await run('git', ['init', '-q'], { cwd: agent.workspace });
    copyAttachments(agent.workspace, names.map((n) => ({ name: n, path: path.join(source, n) })), names);
  }
  task.agents.push(...added);
  saveTask(task);
  return added;
}

// ---------------------------------------------------------------- Follow-ups

/** Attachment names already used in the Task's Workspaces (round 1, Follow-ups, Steers). */
const takenNames = (task) => [
  ...(task.attachments ?? []),
  ...(task.followUps ?? []).flatMap((f) => f.attachments ?? []),
  ...(task.steers ?? []).flatMap((s) => s.attachments ?? []),
];

const PENDING = ['queued', 'sending', 'waiting'];

/**
 * What a message from the follow-up box does for one Agent: 'follow-up' (its Session is idle: a new Round),
 * 'steer' (its turn is running: the message joins that turn, no new Round), or why it cannot take one now.
 */
export function messageRoute(task, agent) {
  if (!Object.keys(agent.ids ?? {}).length) return '还没有会话';
  if (PENDING.includes(agent.followUp?.state)) return '上一条追问还没发完';
  if ((task.steers ?? []).some((s) => PENDING.includes(s.results?.[agent.id]?.state))) return '上一条插话还没发完';
  if (agent.status === 'idle') return 'follow-up';
  if (['running', 'needs-input'].includes(agent.status)) return 'steer';
  return { failed: '分发失败', manual: '等你在 Host app 里发送', queued: '还在排队', dispatching: '还在分发' }[agent.status] ?? agent.status;
}

/**
 * One message to the chosen Agents: those whose Session is idle get it as a Follow-up (round N), those still
 * running get it as a Steer into the turn they are in — only when `steer` is set, so a Follow-up never interrupts
 * running Agents by accident. Returns { followUp, steer, notSent }.
 */
export function createMessage(task, { text, agentIds, attachments = [], workflow = null, steer = false }) {
  if (!text?.trim()) throw Object.assign(new Error('the message is empty'), { status: 400 });
  const chosen = agentIds?.length ? task.agents.filter((a) => agentIds.includes(a.id)) : task.agents;
  const route = (a) => {
    const r = messageRoute(task, a);
    return r === 'steer' && !steer ? '还在跑（要插话就明确选上）' : r;
  };
  const idle = chosen.filter((a) => route(a) === 'follow-up');
  const running = chosen.filter((a) => route(a) === 'steer');
  const notSent = chosen.filter((a) => !idle.includes(a) && !running.includes(a)).map((a) => ({ id: a.id, reason: route(a) }));
  if (!idle.length && !running.length) {
    throw Object.assign(new Error(`no Agent can take the message now (${notSent.map((x) => `${x.id}: ${x.reason}`).join('; ') || 'none chosen'})`), { status: 409 });
  }
  const names = attachmentNames(attachments, takenNames(task));
  const followUp = idle.length ? createFollowUp(task, { text, agentIds: idle.map((a) => a.id), attachments, workflow, names }) : null;
  if (followUp) followUp.notSent = notSent;
  let steerRecord = null;
  if (running.length) {
    for (const a of running) copyAttachments(a.workspace, attachments, names);
    const n = (task.steers?.length ?? 0) + 1;
    const file = `steer-${n}.md`;
    fs.writeFileSync(path.join(task.dir, file), composeQuery(text, names));
    if (!followUp) keepPrompt(task, text); // sent as a Follow-up too: kept once already
    steerRecord = {
      n,
      createdAt: nowIso(),
      file,
      preview: text.trim().slice(0, 300),
      agentIds: running.map((a) => a.id),
      attachments: names,
      results: Object.fromEntries(running.map((a) => [a.id, { state: 'queued' }])),
    };
    task.steers = [...(task.steers ?? []), steerRecord];
  }
  saveTask(task);
  return { followUp, steer: steerRecord, notSent };
}

/** Why an Agent cannot take a Follow-up right now, or null when it can: it needs an idle Session. */
export function followUpBlocker(agent) {
  if (!Object.keys(agent.ids ?? {}).length) return '还没有会话';
  if (['queued', 'sending', 'waiting'].includes(agent.followUp?.state)) return '上一条追问还没发完';
  if (agent.status !== 'idle') return agent.status === 'failed' ? '分发失败' : '上一轮还没结束';
  return null;
}

/**
 * A Follow-up: one more message into the existing Session of each chosen Agent, as round 2, 3, …
 * Attachments go into the same _inputs/ folders as round 1; the text is kept as followup-<round>.md.
 */
export function createFollowUp(task, { text, agentIds, attachments = [], workflow = null, names: given = null }) {
  if (!text?.trim()) throw Object.assign(new Error('Follow-up is empty'), { status: 400 });
  const chosen = agentIds?.length ? task.agents.filter((a) => agentIds.includes(a.id)) : task.agents;
  const targets = chosen.filter((a) => !followUpBlocker(a));
  if (!targets.length) {
    const why = chosen.map((a) => `${a.id}: ${followUpBlocker(a)}`).join('; ');
    throw Object.assign(new Error(`no Agent can take a Follow-up now (${why || 'none chosen'})`), { status: 409 });
  }
  const round = (task.followUps?.length ?? 0) + 2;
  const names = given ?? attachmentNames(attachments, takenNames(task));
  for (const a of targets) copyAttachments(a.workspace, attachments, names);
  const file = `followup-${round}.md`;
  fs.writeFileSync(path.join(task.dir, file), composeQuery(text, names));
  keepPrompt(task, text);
  const followUp = {
    round,
    createdAt: nowIso(),
    file,
    preview: text.trim().slice(0, 300),
    agentIds: targets.map((a) => a.id),
    notSent: chosen.filter((a) => !targets.includes(a)).map((a) => ({ id: a.id, reason: followUpBlocker(a) })),
    attachments: names,
    notified: null,
  };
  task.followUps = [...(task.followUps ?? []), followUp];
  const wf = newWorkflow(validWorkflow(workflow, loadRoster()), followUp.createdAt);
  if (wf) task.workflows = { ...task.workflows, [round]: wf };
  for (const a of targets) {
    // The board stacks rounds: keep the previous round's final answer before the next one replaces `summary`.
    const prev = a.rounds?.[round - 1] ?? (a.followUp?.round === round - 1 ? a.followUp : { round: round - 1 });
    a.rounds = { ...a.rounds, [round - 1]: { ...prev, summary: prev.summary ?? a.summary ?? null }, [round]: { round, state: 'queued' } };
    a.followUp = { round, state: 'queued' };
  }
  saveTask(task);
  return followUp;
}
