// fanout serve: the single long-running process. Creates Tasks, dispatches Agents per Host app,
// polls each Session's status, triggers Handoffs, and streams everything to the page over SSE.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as antigravity from './hosts/antigravity.mjs';
import * as claude from './hosts/claude.mjs';
import * as codex from './hosts/codex.mjs';
import * as cursor from './hosts/cursor.mjs';
import { Mutex, copyToClipboard, localLinkTarget, nowIso, readJson, redact, run, spawnDetached } from './lib.mjs';
import { collectAnswer } from './answers.mjs';
import { arenaStats } from './arena.mjs';
import { allFirstTurnsDone, followUpDoneMessage, followUpSettled, metaDoneMessage, notify, reviewDoneMessage, taskDoneMessage } from './notify.mjs';
import { readQuota } from './quota.mjs';
import { aggregateAnswerFile, createMetaReview, createReview, metaAnswer, metaOutput, readReviewResult, saveMetaText } from './review.mjs';
import { REPO, addAgents, createMessage, createTask, loadRoster, loadState, loadTask, saveTask, validWorkflow } from './task.mjs';
import { firstTurnEnd, newWorkflow, workflowStep } from './workflow.mjs';

const HOSTS = { claude, codex, cursor, antigravity };
const locks = { claude: new Mutex(), codex: new Mutex(), cursor: new Mutex(), antigravity: new Mutex() };
const tasks = new Map(); // dir → task
const logs = new Map(); // `${dir}|${id}` → [{ ts, text }]
const busy = new Set(); // agents with a dispatch/handoff/action in flight
const skipRequests = new Set(); // `${dir}|${id}|${round}`: the user gave up on pasting a Claude Follow-up
const clients = new Set();
const saveTimers = new Map();
let doctorCache = null;
let boardPort = 7788;
const boardUrl = (task) => `http://127.0.0.1:${boardPort}/#${encodeURIComponent(task.dir)}`;

// ---------------------------------------------------------------- state + events

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}

function scheduleSave(task) {
  clearTimeout(saveTimers.get(task.dir));
  saveTimers.set(task.dir, setTimeout(() => saveTask(task), 500));
}

const key = (task, agent) => `${task.dir}|${agent.id}`;
/** The Task's Agents plus its Reviewers and Meta-reviewers (each is dispatched like an Agent). */
const allAgents = (task) => [...task.agents, ...(task.reviews ?? []).map((r) => r.agent), ...(task.metaReviews ?? []).map((m) => m.agent)];

function setAgent(task, agent, patch) {
  const before = JSON.stringify(agent);
  const end = firstTurnEnd(agent, patch);
  const { ids, ...rest } = patch;
  Object.assign(agent, rest);
  if (ids) agent.ids = { ...agent.ids, ...ids };
  const t = (agent.t ??= {});
  if (patch.status === 'dispatching' && !t.dispatched) t.dispatched = nowIso();
  if (['running', 'manual'].includes(patch.status) && !t.started) t.started = nowIso();
  if (end) t.firstTurnEnded = end;
  if (end === null) delete t.firstTurnEnded; // it stopped and went on by itself: set again when it really ends
  if (['idle', 'needs-input'].includes(agent.status) && t.started && !t.firstTurnEnded) t.firstTurnEnded = nowIso();
  if (patch.lastActivity) t.lastActivity = patch.lastActivity;
  if (JSON.stringify(agent) === before) return;
  scheduleSave(task);
  broadcast('agent', { dir: task.dir, agent });
}

function log(task, agent, text) {
  const entry = { ts: Date.now(), text: redact(text) };
  const k = key(task, agent);
  const list = logs.get(k) ?? [];
  list.push(entry);
  if (list.length > 300) list.shift();
  logs.set(k, list);
  try {
    fs.mkdirSync(path.join(task.dir, '.fanout'), { recursive: true });
    fs.appendFileSync(path.join(task.dir, '.fanout', `${agent.id}.log`), `${new Date(entry.ts).toISOString()} ${entry.text}\n`);
  } catch {
    // Task folder removed
  }
  broadcast('log', { dir: task.dir, id: agent.id, ...entry });
}

function context(task, agent, { queryFile } = {}) {
  const roster = loadRoster();
  return {
    task,
    cfg: roster.hosts?.[agent.host] ?? {},
    // Unified Effort level for this Agent (Review's own choice, else the Task's); old Tasks used `cheap`.
    effortLevel: agent.effortLevel ?? task.effort ?? ((agent.cheap ?? task.cheap) ? 'low' : null),
    query: fs.readFileSync(queryFile ?? agent.queryFile ?? path.join(task.dir, 'query.md'), 'utf8'),
    gui: locks[agent.host],
    set: (patch) => setAgent(task, agent, patch),
    log: (text) => log(task, agent, text),
  };
}

async function guarded(task, agent, label, fn) {
  const k = key(task, agent);
  if (busy.has(k)) throw new Error(`${agent.id}: ${label} already in progress`);
  busy.add(k);
  try {
    return await fn();
  } finally {
    busy.delete(k);
  }
}

// ---------------------------------------------------------------- dispatch, observe, handoff

async function dispatchAgent(task, agent) {
  const host = HOSTS[agent.host];
  if (!host) return setAgent(task, agent, { status: 'failed', error: { step: 'roster', message: `unknown host ${agent.host}` } });
  await guarded(task, agent, 'dispatch', async () => {
    const ctx = context(task, agent);
    setAgent(task, agent, { status: 'dispatching', step: 'starting', error: null });
    try {
      await host.dispatch(agent, ctx);
    } catch (err) {
      log(task, agent, `dispatch failed: ${err.message}`);
      setAgent(task, agent, { status: 'failed', error: { step: err.step ?? agent.step ?? 'dispatch', message: err.message } });
    }
  });
}

/** Host apps run in parallel; inside Cursor's adapter the GUI lock makes its Agents go one at a time. */
function dispatchTask(task) {
  return Promise.allSettled(task.agents.map((agent) => dispatchAgent(task, agent)));
}

// ---------------------------------------------------------------- Follow-ups

/** Update the Agent's latest Follow-up and its entry in agent.rounds, the per-round history the board stacks. */
function setFollowUp(task, agent, fields, patch = {}) {
  const f = { ...agent.followUp, ...fields };
  setAgent(task, agent, { ...patch, followUp: f, rounds: { ...agent.rounds, [f.round]: { ...agent.rounds?.[f.round], ...f } } });
}

/** Send one Agent its Follow-up through its Host app; the result is tracked in agent.followUp / agent.rounds. */
async function followUpAgent(task, agent, fu) {
  const k = `${key(task, agent)}|${fu.round}`;
  const issuedAt = Date.now() - 1_000; // the Session's own record of the new prompt comes after this
  const state = agent.host === 'claude' ? 'waiting' : 'sending';
  // prevSummary: until the new answer has text of its own, `summary` still shows the previous round's
  setFollowUp(task, agent, { round: fu.round, state, issuedAt, prevSummary: agent.summary ?? null }, { step: `第 ${fu.round} 轮：发送中` });
  try {
    await guarded(task, agent, 'follow-up', async () => {
      const ctx = context(task, agent, { queryFile: path.join(task.dir, fu.file) });
      ctx.followUp = { round: fu.round, issuedAt, skipRequested: () => skipRequests.has(k) };
      await HOSTS[agent.host].followUp(agent, ctx);
    });
    setFollowUp(task, agent, { state: 'sent', sentAt: nowIso() }, { status: 'running', step: `第 ${fu.round} 轮：已发送` });
  } catch (err) {
    const outcome = err.skipped ? 'skipped' : 'failed';
    log(task, agent, `round ${fu.round} ${outcome}: ${err.message}`);
    setFollowUp(task, agent, { state: outcome, error: err.message }, { status: 'idle', step: `第 ${fu.round} 轮：${err.skipped ? '没发送' : '发送失败'}` });
  } finally {
    skipRequests.delete(k);
  }
}

/**
 * Codex and Cursor first (fanout types into them itself), then the Claude Sessions one at a time for the user
 * to paste into — so no window that fanout opens takes the focus away mid-paste.
 */
/** Record one Agent's part of a Steer (task.steers[n].results[agentId]) and show it. */
function setSteer(task, st, agentId, fields) {
  st.results = { ...st.results, [agentId]: { ...st.results?.[agentId], ...fields } };
  scheduleSave(task);
  broadcast('update', task);
}

/**
 * Send a Steer to every Agent it names, into the turn each one is running (see each Host app's steer()). Claude
 * Sessions wait for the user's paste, so they go one at a time after the others; nothing here starts a Round.
 */
async function runSteer(task, st) {
  const file = path.join(task.dir, st.file);
  const one = async (agent) => {
    const k = `${key(task, agent)}|steer${st.n}`;
    setSteer(task, st, agent.id, { state: agent.host === 'claude' ? 'waiting' : 'sending', issuedAt: Date.now() - 1_000 });
    try {
      const ctx = { ...context(task, agent, { queryFile: file }), steer: { n: st.n, issuedAt: st.results[agent.id].issuedAt, skipRequested: () => skipRequests.has(k) } };
      const how = await guarded(task, agent, 'steer', () => HOSTS[agent.host].steer(agent, ctx));
      setSteer(task, st, agent.id, { state: how === 'new-turn' ? 'new-turn' : 'sent', sentAt: nowIso(), error: null });
      log(task, agent, how === 'new-turn' ? `插话 #${st.n}：它刚好答完，消息作为新的一轮发出` : `插话 #${st.n} 已发送`);
    } catch (err) {
      setSteer(task, st, agent.id, { state: err.skipped ? 'skipped' : 'failed', error: err.message });
      log(task, agent, `插话 #${st.n} ${err.skipped ? '没发送' : '失败'}：${err.message}`);
    } finally {
      skipRequests.delete(k);
    }
  };
  const agents = st.agentIds.map((id) => task.agents.find((a) => a.id === id)).filter(Boolean);
  await Promise.all(agents.filter((a) => a.host !== 'claude').map(one));
  for (const agent of agents.filter((a) => a.host === 'claude')) await one(agent);
}

async function runFollowUp(task, fu) {
  const targets = task.agents.filter((a) => fu.agentIds.includes(a.id));
  await Promise.allSettled(targets.filter((a) => a.host !== 'claude').map((a) => followUpAgent(task, a, fu)));
  const manual = targets.filter((a) => a.host === 'claude');
  if (manual.length) {
    notify({ title: `${task.name} · 第 ${fu.round} 轮：该你粘贴了`, body: `依次打开 ${manual.map((a) => a.id).join('、')} 的会话，每个按 Ctrl+V、回车`, url: boardUrl(task) });
  }
  for (const agent of manual) await followUpAgent(task, agent, fu);
}

const PASTE_GRACE = 16 * 60_000; // a little longer than the Claude adapter waits

/** Delivered = the Session shows a prompt newer than the Follow-up; answered = an answer ended after that prompt. */
function trackFollowUps(task) {
  for (const agent of task.agents) {
    const f = agent.followUp;
    if (!f?.issuedAt || busy.has(key(task, agent))) continue;
    const turn = agent.turn ?? {};
    const delivered = turn.lastPromptAt >= f.issuedAt;
    if (['waiting', 'failed'].includes(f.state) && delivered) {
      setFollowUp(task, agent, { state: 'sent', sentAt: nowIso(), error: null }, { step: `第 ${f.round} 轮：已发送` });
    } else if (f.state === 'waiting' && Date.now() - f.issuedAt > PASTE_GRACE) {
      setFollowUp(task, agent, { state: 'skipped', error: 'not sent' }, { step: `第 ${f.round} 轮：没发送` });
    } else if (f.state === 'sent' && delivered && turn.lastEndAt > turn.lastPromptAt && agent.status === 'idle') {
      if (turn.error) setFollowUp(task, agent, { state: 'failed', error: turn.error }, { step: `第 ${f.round} 轮出错：${turn.error}` });
      else setFollowUp(task, agent, { state: 'answered', answeredAt: nowIso(), summary: agent.summary ?? null }, { step: `第 ${f.round} 轮答完` });
    }
  }
  const fu = task.followUps?.at(-1);
  if (fu && !fu.notified && followUpSettled(task, fu)) {
    fu.notified = nowIso();
    scheduleSave(task);
    notify({ ...followUpDoneMessage(task, fu), url: boardUrl(task) });
  }
}

const OBSERVED = new Set(['running', 'needs-input', 'idle', 'manual']);

async function pollOnce() {
  const roster = loadRoster();
  for (const task of tasks.values()) {
    for (const agent of allAgents(task)) {
      if (!OBSERVED.has(agent.status) || busy.has(key(task, agent))) continue;
      try {
        const patch = await HOSTS[agent.host]?.observe(agent);
        if (patch) setAgent(task, agent, patch);
      } catch (err) {
        log(task, agent, `observe: ${err.message}`);
      }
      if (roster.defaults?.autoHandoff !== false && agent.handoff === 'pending' && agent.status === 'idle') {
        runHandoff(task, agent).catch(() => {});
      }
    }
    trackFollowUps(task);
    if (task.agents.length && !task.notified?.firstTurns && allFirstTurnsDone(task)) {
      task.notified = { ...task.notified, firstTurns: nowIso() };
      scheduleSave(task);
      notify({ ...taskDoneMessage(task), url: boardUrl(task) });
    }
    for (const review of task.reviews ?? []) {
      if (review.agent.status !== 'idle') continue;
      const endedAt = Date.parse(review.agent.t?.firstTurnEnded ?? '');
      if (!review.result && !review.notified && endedAt && Date.now() - endedAt > 60_000 && !readReviewResult(review)) {
        review.notified = nowIso();
        scheduleSave(task);
        notify({ title: `${task.name} · ${review.round > 1 ? `第 ${review.round} 轮 ` : ''}review 结束（${review.reviewerId}）`, body: '没读到评分表，打开会话看看', url: boardUrl(task) });
      }
      const result = readReviewResult(review);
      const changed = result && (JSON.stringify(result.scores) !== JSON.stringify(review.result?.scores) || result.summary !== review.result?.summary);
      if (changed) {
        const first = !review.result;
        review.result = result;
        scheduleSave(task);
        broadcast('review', { dir: task.dir, review });
        if (first && !review.notified) {
          review.notified = nowIso();
          notify({ ...reviewDoneMessage(task, review), url: boardUrl(task) });
        }
      }
    }
    for (const [round, wf] of Object.entries(task.workflows ?? {})) {
      if (['answers', 'reviews', 'meta'].includes(wf.state)) runWorkflow(task, Number(round), wf);
    }
    // Read the Meta-reviewer's answer whenever it settles again: its first turn can stop and go on (an API error,
    // then background-task notices wake it up), so the first read may be an interim note.
    for (const meta of task.metaReviews ?? []) {
      const a = meta.agent;
      const settled = Date.parse(a.t?.lastActivity ?? a.t?.firstTurnEnded ?? '') || 0;
      if (a.status === 'idle' && a.t?.firstTurnEnded && !busy.has(key(task, a)) && (!meta.textAt || Date.parse(meta.textAt) < settled)) readMetaReview(task, meta);
    }
  }
}

const metaReads = new Set(); // `${dir}|${id}` while a Meta-reviewer's answer is being read

/**
 * Once a Meta-reviewer's first turn is over, keep what it said (META_REVIEW.md) and show it on the board, together
 * with any file it wrote (its prompt does not say where to answer).
 */
async function readMetaReview(task, meta) {
  const k = `${task.dir}|${meta.id}`;
  if (metaReads.has(k)) return;
  metaReads.add(k);
  try {
    const { turns } = await collectAnswer(meta.agent, loadRoster().hosts?.[meta.agent.host] ?? {});
    const text = metaAnswer(turns);
    const { files, handoff, note } = metaOutput(meta.agent.workspace);
    if (text || note || handoff) {
      const changed = (text ?? '') !== (meta.text ?? '') || JSON.stringify([files, handoff, note]) !== JSON.stringify([meta.files ?? [], meta.handoff ?? null, meta.note ?? null]);
      meta.textAt = nowIso();
      scheduleSave(task);
      if (!changed) return;
      meta.text = text ? saveMetaText(meta, text) : '';
      meta.files = files;
      meta.handoff = handoff;
      meta.note = note;
      broadcast('meta', { dir: task.dir, meta });
      if (!meta.notified) {
        meta.notified = nowIso();
        notify({ ...metaDoneMessage(task, meta), url: boardUrl(task) });
      }
    } else if (!meta.notified && Date.now() - Date.parse(meta.agent.t.firstTurnEnded) > 60_000) {
      meta.notified = nowIso();
      scheduleSave(task);
      notify({ title: `${task.name} · ${meta.round > 1 ? `第 ${meta.round} 轮 ` : ''}meta review 结束（${meta.reviewerId}）`, body: '没读到它的回复，打开会话看看', url: boardUrl(task) });
    }
  } catch (err) {
    log(task, meta.agent, `reading the meta-review: ${err.message}`);
  } finally {
    metaReads.delete(k);
  }
}

const wfBusy = new Set(); // `${dir}|${round}` while a Workflow step is being carried out

/**
 * Carry out the step a round's Workflow is due for (see workflow.mjs). Out of the polling loop: building a Review
 * collects every Answer, which can take a while. Idempotent across restarts: Reviewers and Meta-reviewers already
 * started for this Workflow are not started again.
 */
async function runWorkflow(task, round, wf) {
  const k = `${task.dir}|${round}`;
  if (wfBusy.has(k)) return;
  const step = workflowStep(task, round, wf);
  if (!step) return;
  wfBusy.add(k);
  const label = `${task.name}${task.followUps?.length ? ` · 第 ${round} 轮` : ''}`;
  try {
    if (step === 'reviews') {
      const started = new Set((task.reviews ?? []).filter((r) => wf.reviewIds.includes(r.id)).map((r) => r.reviewerId));
      for (const reviewerId of wf.reviewers.filter((id) => !started.has(id))) {
        try {
          const review = await createReview(task, { reviewerId, blind: wf.blind, effort: wf.effort, round });
          wf.reviewIds.push(review.id);
          scheduleSave(task);
          dispatchAgent(task, review.agent);
        } catch (err) {
          wf.errors.push(`review ${reviewerId}：${err.message}`);
        }
      }
      Object.assign(wf, wf.reviewIds.length ? { state: 'reviews', since: nowIso() } : { state: 'failed', since: nowIso() });
      // starting is not news (the "全部答完" notice just went out); failing is
      if (!wf.reviewIds.length) notify({ title: `${label} · 自动 review 没能开始`, body: wf.errors.at(-1) ?? '', url: boardUrl(task) });
    } else if (step === 'meta') {
      const started = new Set((task.metaReviews ?? []).filter((m) => wf.metaIds.includes(m.id)).map((m) => m.reviewerId));
      for (const reviewerId of wf.metaReviewers.filter((id) => !started.has(id))) {
        try {
          const meta = await createMetaReview(task, { reviewerId, effort: wf.effort, round });
          wf.metaIds.push(meta.id);
          scheduleSave(task);
          dispatchAgent(task, meta.agent);
        } catch (err) {
          wf.errors.push(`meta review ${reviewerId}：${err.message}`);
        }
      }
      Object.assign(wf, wf.metaIds.length ? { state: 'meta', since: nowIso() } : { state: 'failed', since: nowIso() });
      if (!wf.metaIds.length) notify({ title: `${label} · 自动 meta review 没能开始`, body: wf.errors.at(-1) ?? '', url: boardUrl(task) });
    } else if (step === 'done') {
      Object.assign(wf, { state: 'done', since: nowIso() });
      // each Review and Meta-review already announced itself; only say so when the last step was not a Meta-review
      if (!wf.metaIds.length) notify({ title: `${label} · 自动流程走完了`, body: `${wf.reviewIds.length} 份 review，没有 meta review${wf.metaReviewers.length ? '（review 都没写出来）' : ''}`, url: boardUrl(task) });
    }
    scheduleSave(task);
    broadcast('update', task);
  } catch (err) {
    console.error(`workflow ${label}: ${err.message}`);
  } finally {
    wfBusy.delete(k);
  }
}

function runHandoff(task, agent) {
  return guarded(task, agent, 'handoff', async () => {
    try {
      await HOSTS[agent.host].handoff(agent, context(task, agent));
    } catch (err) {
      log(task, agent, `handoff failed: ${err.message}`);
      setAgent(task, agent, { handoff: 'failed', error: { step: 'handoff', message: err.message } });
    }
  });
}

async function action(task, agent, name, opts = {}) {
  const host = HOSTS[agent.host];
  const ctx = context(task, agent);
  switch (name) {
    case 'open-path': // a link in what the Agent wrote, relative to its Workspace; only inside the Task folder
      spawnDetached('gio', ['open', localLinkTarget(agent.workspace, task.dir, opts.path)]);
      return;
    case 'copy-handoff': {
      const { handoff } = metaOutput(agent.workspace);
      if (!handoff) throw new Error('还没有交接文档');
      return copyToClipboard(path.join(agent.workspace, handoff.rel));
    }
    case 'open':
      return host.open(agent, ctx);
    case 'watch': {
      const cmd = await host.watchCommand(agent, ctx);
      if (!cmd) throw new Error('nothing to watch in a terminal for this Agent');
      spawnDetached('ptyxis', ['--new-window', '-d', agent.workspace, '--', ...cmd]);
      return;
    }
    case 'import':
      return runHandoff(task, agent);
    case 'review-file': {
      const file = path.join(agent.workspace, 'review.md');
      if (!fs.existsSync(file)) throw new Error('review.md is not written yet');
      spawnDetached('gio', ['open', file]);
      return;
    }
    case 'open-folder':
      spawnDetached('gio', ['open', agent.workspace]);
      return;
    case 'answer-file': {
      const file = aggregateAnswerFile(agent.workspace); // answer.html opens in the default browser
      if (!file) throw new Error('answer.html is not written yet');
      spawnDetached('gio', ['open', file]);
      return;
    }
    case 'skip-followup':
      if (agent.followUp) skipRequests.add(`${key(task, agent)}|${agent.followUp.round}`);
      return;
    case 'skip-steer':
    case 'copy-steer': {
      const st = [...(task.steers ?? [])].reverse().find((s) => s.results?.[agent.id]?.state === 'waiting');
      if (!st) throw new Error('this Agent has no Steer waiting for a paste');
      if (name === 'skip-steer') return void skipRequests.add(`${key(task, agent)}|steer${st.n}`);
      return copyToClipboard(fs.readFileSync(path.join(task.dir, st.file), 'utf8'));
    }
    case 'copy-followup': {
      const fu = task.followUps?.find((f) => f.round === agent.followUp?.round);
      if (!fu) throw new Error('this Agent has no Follow-up');
      return copyToClipboard(fs.readFileSync(path.join(task.dir, fu.file), 'utf8'));
    }
    case 'retry':
      if (agent.handoff === 'failed') {
        setAgent(task, agent, { handoff: 'pending', error: null });
        return runHandoff(task, agent);
      }
      if (Object.keys(agent.ids ?? {}).length) agent.previous = [...(agent.previous ?? []), agent.ids];
      agent.ids = {};
      setAgent(task, agent, { status: 'queued', step: null, error: null, handoff: 'n/a', summary: null });
      return dispatchAgent(task, agent);
    case 'prefill':
      return guarded(task, agent, 'prefill', async () => {
        if (Object.keys(agent.ids ?? {}).length) agent.previous = [...(agent.previous ?? []), agent.ids];
        agent.ids = {};
        setAgent(task, agent, { route: 'prefill', error: null });
        await host.prefill(agent, ctx);
      });
    default:
      throw new Error(`unknown action ${name}`);
  }
}

export async function runDoctor() {
  const roster = loadRoster();
  const result = {};
  for (const [name, host] of Object.entries(HOSTS)) {
    try {
      result[name] = await host.doctor(roster.hosts?.[name] ?? {});
    } catch (err) {
      result[name] = [{ name: 'doctor', ok: false, detail: err.message }];
    }
  }
  // Hacks were validated against specific app versions (spikes/out/s0.json): flag drift.
  const validated = readJson(path.join(REPO, 'spikes/out/s0.json'))?.notes?.versions;
  if (validated) {
    const dpkg = await run('dpkg-query', ['-W', '-f=${Package} ${Version}\\n', 'claude-desktop', 'chatgpt', 'cursor']);
    const now = Object.fromEntries(dpkg.stdout.trim().split('\n').map((l) => l.split(' ')));
    for (const [pkg, host] of [['claude-desktop', 'claude'], ['chatgpt', 'codex'], ['cursor', 'cursor']]) {
      const same = now[pkg] === validated[pkg];
      result[host].push({ name: 'validated version', ok: same, warnOnly: true, detail: same ? now[pkg] : `${validated[pkg]} → ${now[pkg]}`, fix: 're-run the spikes in spikes/' });
    }
    const agy = /antigravity\s+(\S+)/.exec((await run('snap', ['list', 'antigravity'])).stdout)?.[1];
    if (agy && result.antigravity) {
      const same = agy === validated.antigravity;
      result.antigravity.push({ name: 'validated version', ok: same, warnOnly: true, detail: same ? agy : `${validated.antigravity ?? '?'} → ${agy}`, fix: 're-run spikes/s11-antigravity.mjs' });
    }
  }
  doctorCache = result;
  broadcast('doctor', result);
  return result;
}

// ---------------------------------------------------------------- HTTP

function guard(req, port) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) return 'bad Host';
  const origin = req.headers.origin;
  if (origin && !hosts.some((h) => origin === `http://${h}`)) return 'bad Origin';
  if (req.method === 'POST' && !(req.headers['content-type'] ?? '').startsWith('application/json')) return 'JSON only';
  return null;
}

function readBody(req, limit = 200 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

function snapshot() {
  const state = loadState();
  return {
    roster: loadRoster(),
    doctor: doctorCache,
    mruParents: state.mruParents,
    recent: state.recentTasks,
    tasks: [...tasks.values()],
  };
}

function track(task) {
  tasks.set(task.dir, task);
  const recent = [...tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const old of recent.slice(10)) tasks.delete(old.dir);
}

async function handle(req, res, port) {
  const problem = guard(req, port);
  if (problem) return json(res, 403, { error: problem });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(REPO, 'public/index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/arena') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(REPO, 'public/arena.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/arena') {
    return json(res, 200, await arenaStats({ includeSpikes: url.searchParams.has('spikes') }));
  }
  if (req.method === 'GET' && url.pathname === '/icon.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' });
    return res.end(fs.readFileSync(path.join(REPO, 'public/icon.svg')));
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, snapshot());
  if (req.method === 'GET' && url.pathname === '/api/quota') {
    return json(res, 200, await readQuota({ maxAgeMs: url.searchParams.has('refresh') ? 0 : 60_000 }));
  }
  if (req.method === 'GET' && url.pathname === '/api/task') {
    const dir = url.searchParams.get('dir');
    let task = tasks.get(dir);
    if (!task && dir && loadTask(dir)) {
      task = loadTask(dir);
      track(task);
    }
    if (!task) return json(res, 404, { error: 'no such Task' });
    const taskLogs = Object.fromEntries(task.agents.map((a) => [a.id, logs.get(key(task, a)) ?? []]));
    return json(res, 200, { task, logs: taskLogs });
  }
  if (req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (url.pathname === '/api/tasks') {
        const attachments = [...(body.attachments ?? []), ...(body.attachPaths ?? []).map((p) => ({ name: path.basename(p), path: p }))];
        const { task, query } = await createTask({ ...body, agentIds: body.agents, attachments });
        if (body.dryRun) return json(res, 200, { task, query, dryRun: true });
        track(task);
        broadcast('task', task);
        dispatchTask(task);
        return json(res, 201, { task, query });
      }
      if (url.pathname === '/api/tasks/add') {
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const added = await addAgents(task, { agentIds: body.agents });
        broadcast('task', task);
        Promise.allSettled(added.map((agent) => dispatchAgent(task, agent)));
        return json(res, 201, { added: added.map((a) => a.id) });
      }
      if (url.pathname === '/api/action') {
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        const agent = task && allAgents(task).find((a) => a.id === body.id);
        if (!agent) return json(res, 404, { error: 'no such Agent' });
        await action(task, agent, body.action, body);
        return json(res, 200, { ok: true, agent });
      }
      if (url.pathname === '/api/review') {
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const review = await createReview(task, { reviewerId: body.reviewer, blind: body.blind !== false, effort: body.effort || (body.cheap ? 'low' : null), round: Number(body.round) || 1 });
        broadcast('task', task);
        dispatchAgent(task, review.agent);
        return json(res, 201, { review });
      }
      if (url.pathname === '/api/workflow') {
        // cancel a round's Workflow, or give a round one (it starts from where the round is now)
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const round = Number(body.round) || 1;
        const wf = task.workflows?.[round];
        if (body.cancel) {
          if (wf && ['answers', 'reviews', 'meta'].includes(wf.state)) Object.assign(wf, { state: 'cancelled', since: nowIso() });
        } else {
          if (wf && ['answers', 'reviews', 'meta'].includes(wf.state)) return json(res, 409, { error: `round ${round} already has a Workflow running` });
          const next = newWorkflow(validWorkflow(body.workflow, loadRoster()), nowIso());
          if (!next) return json(res, 400, { error: 'pick at least one Reviewer' });
          task.workflows = { ...task.workflows, [round]: next };
        }
        saveTask(task);
        broadcast('update', task);
        return json(res, 200, { workflow: task.workflows?.[round] ?? null });
      }
      if (url.pathname === '/api/organize') {
        // Antigravity: move a Task's conversations (Agents, Reviewers, Meta-reviewers) into its "fanout/<Task>" Project.
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const moved = [];
        const failed = [];
        for (const agent of allAgents(task).filter((a) => a.host === 'antigravity' && a.ids?.conversationId)) {
          try {
            const newId = await guarded(task, agent, 'organize', () => locks.antigravity.run(() => HOSTS.antigravity.moveToProject(agent, context(task, agent))));
            if (!newId) continue;
            agent.previous = [...(agent.previous ?? []), { conversationId: agent.ids.conversationId, movedTo: newId }];
            setAgent(task, agent, { ids: { conversationId: newId } });
            log(task, agent, `moved into Antigravity Project fanout/${task.name} as ${newId} (original archived)`);
            moved.push(agent.id);
          } catch (err) {
            failed.push({ id: agent.id, error: err.message });
          }
        }
        return json(res, 200, { moved, failed });
      }
      if (url.pathname === '/api/meta') {
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const meta = await createMetaReview(task, { reviewerId: body.reviewer, effort: body.effort || null, round: Number(body.round) || 1 });
        broadcast('task', task);
        dispatchAgent(task, meta.agent);
        return json(res, 201, { meta });
      }
      if (url.pathname === '/api/followup') {
        const task = tasks.get(body.dir) ?? (loadTask(body.dir) && (track(loadTask(body.dir)), tasks.get(body.dir)));
        if (!task) return json(res, 404, { error: 'no such Task' });
        const attachments = [...(body.attachments ?? []), ...(body.attachPaths ?? []).map((p) => ({ name: path.basename(p), path: p }))];
        // idle Agents get a Follow-up (a new round), running ones a Steer (into their turn) when body.steer is set
        const { followUp, steer, notSent } = createMessage(task, { text: body.text, agentIds: body.agents, attachments, workflow: body.workflow, steer: body.steer === true });
        broadcast('task', task);
        if (followUp) runFollowUp(task, followUp).catch((err) => console.error(`follow-up ${task.name}/${followUp.round}: ${err.message}`));
        if (steer) runSteer(task, steer).catch((err) => console.error(`steer ${task.name}/${steer.n}: ${err.message}`));
        return json(res, 201, { followUp, steer, notSent });
      }
      if (url.pathname === '/api/doctor') return json(res, 200, await runDoctor());
    } catch (err) {
      return json(res, err.status ?? 500, { error: err.message });
    }
  }
  json(res, 404, { error: 'not found' });
}

export async function serve({ port }) {
  boardPort = port;
  for (const { dir } of loadState().recentTasks.slice(0, 10)) {
    const task = loadTask(dir);
    if (!task) continue;
    for (const agent of allAgents(task)) {
      // a dispatch that was interrupted by a restart: let observe pick it up if a Session exists
      if (agent.status === 'dispatching') agent.status = Object.keys(agent.ids ?? {}).length ? 'running' : 'failed';
      // a Follow-up that was still being sent: Claude pastes are picked up from the transcript, the rest is lost
      if (['queued', 'sending'].includes(agent.followUp?.state)) {
        agent.followUp = { ...agent.followUp, state: 'failed', error: 'interrupted by a server restart' };
        agent.rounds = { ...agent.rounds, [agent.followUp.round]: { ...agent.rounds?.[agent.followUp.round], ...agent.followUp } };
      }
    }
    // a Steer still being sent when the server stopped: its sending died with it (a paste may still have gone in)
    for (const st of task.steers ?? []) {
      for (const [id, r] of Object.entries(st.results ?? {})) {
        if (['queued', 'sending', 'waiting'].includes(r.state)) st.results[id] = { ...r, state: 'failed', error: 'interrupted by a server restart' };
      }
    }
    const fu = task.followUps?.at(-1);
    if (fu && !fu.notified && followUpSettled(task, fu)) fu.notified = 'before-start';
    // Tasks that finished before this server started were already seen: don't notify about them again.
    if (allFirstTurnsDone(task) && !task.notified?.firstTurns) task.notified = { ...task.notified, firstTurns: 'before-start' };
    tasks.set(dir, task);
  }
  const server = http.createServer((req, res) =>
    handle(req, res, port).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: err.message });
    }),
  );
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  let polling = false;
  setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      await pollOnce();
    } finally {
      polling = false;
    }
  }, 2_000);
  runDoctor().catch(() => {});
  return server;
}
