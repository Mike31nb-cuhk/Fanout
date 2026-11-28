// Client for Antigravity's language server — the local service its own window talks to.
// It runs while the app is open and announces itself in ~/.gemini/antigravity/daemon/hub_<port>.json (ports and a
// CSRF token, owner-readable only; fanout never prints the token). Calls are Connect RPC with JSON bodies:
//   POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/<Method>, header x-codeium-csrf-token.
// Request shapes come from the proto descriptors embedded in the language_server binary (see README).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, isAlive } from './lib.mjs';

export const DAEMON_DIR = path.join(HOME, '.gemini/antigravity/daemon');
export const APP_BIN = '/snap/bin/antigravity';
const SERVICE = 'exa.language_server_pb.LanguageServerService';

/** The running language server's announcement, or null when Antigravity is not running. */
export function hub() {
  if (!fs.existsSync(DAEMON_DIR)) return null;
  const live = fs
    .readdirSync(DAEMON_DIR)
    .filter((f) => /^hub_\d+\.json$/.test(f))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(DAEMON_DIR, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter((h) => h?.httpPort && h.csrfToken && isAlive(h.pid));
  return live.at(-1) ?? null;
}

export async function call(method, body = {}, { timeoutMs = 30_000 } = {}) {
  const h = hub();
  if (!h) throw new Error('Antigravity is not running (open it once; its language server serves the API)');
  const res = await fetch(`http://127.0.0.1:${h.httpPort}/${SERVICE}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-codeium-csrf-token': h.csrfToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(`Antigravity ${method}: ${json.message ?? res.status}`);
  return json;
}

let catalog = null;
let catalogAt = 0;

/** modelId (e.g. "gemini-4-hydrogen-xhigh") → { displayName, model: enum name, quota: { remainingFraction, resetTime } }. */
export async function models() {
  if (catalog && Date.now() - catalogAt < 5 * 60_000) return catalog;
  const r = await call('GetAvailableModels', {});
  catalog = new Map(
    Object.entries(r.response?.models ?? {})
      .filter(([, m]) => m.displayName)
      .map(([id, m]) => [id, { displayName: m.displayName, model: m.model, quota: m.quotaInfo ?? null }]),
  );
  catalogAt = Date.now();
  return catalog;
}

const LEVELS = ['low', 'medium', 'high', 'xhigh'];

/**
 * A Roster model is a family plus a level ("gemini-4-hydrogen" + "xhigh" → "gemini-4-hydrogen-xhigh"). The unified
 * Effort level picks the variant: max → the family's highest, a missing level → the next higher one.
 */
export async function resolveModel(family, level) {
  const cat = await models();
  const id = pickVariant([...cat.keys()], family, level);
  if (!id) throw new Error(`Antigravity has no model "${family}" (see fanout doctor for the list)`);
  return { id, level: id === family ? null : id.slice(family.length + 1), ...cat.get(id) };
}

/** The model id for `family` at `level` among `ids` (pure, for tests). */
export function pickVariant(ids, family, level) {
  const variants = LEVELS.filter((l) => ids.includes(`${family}-${l}`));
  if (!variants.length) return ids.includes(family) ? family : null;
  const want = !level || level === 'max' ? variants.at(-1) : (variants.find((v) => v === level) ?? variants.find((v) => LEVELS.indexOf(v) > LEVELS.indexOf(level)) ?? variants.at(-1));
  return `${family}-${want}`;
}

/**
 * Per-message planner settings. memory: false leaves out the user-level rules (~/.gemini/config/rules: Antigravity's
 * memory, e.g. a communication-style preference) for this conversation. Verified 2026-11-19 with two Flash Lite
 * conversations: with it the model saw no user rule and the same 10 skills; without it, the rule and 10 skills.
 */
export function plannerConfig(model, { memory = true } = {}) {
  return {
    plannerConfig: {
      ...(model && { requestedModel: { model } }),
      ...(!memory && { customizationDiscoveryConfig: { rules: { inheritUser: false } } }),
    },
  };
}

/** Set annotations on conversations (title, archived, …), keeping the others. */
export const annotate = (ids, annotations) => call('UpdateConversationAnnotations', { cascadeIds: ids, annotations, mergeAnnotations: true });

/** Every conversation: id → { workspaces: [path], archived, summary }. */
export async function listConversations() {
  const r = await call('GetAllCascadeTrajectories', {});
  return Object.entries(r.trajectorySummaries ?? {}).map(([id, s]) => ({
    id,
    workspaces: (s.workspaces ?? []).map((w) => decodeURIComponent((w.workspaceFolderAbsoluteUri ?? '').replace(/^file:\/\//, ''))),
    archived: Boolean(s.annotations?.archived),
    title: s.annotations?.title || s.summary || '',
  }));
}

/**
 * New conversation in `workspace`, first message sent; returns its id. Runs live in Antigravity's window. With
 * `projectId` it is created inside that Project: the sidebar groups conversations by their own
 * trajectoryMetadata.projectId, which only StartCascade's projectEnvConfig sets (nothing moves one later).
 */
export async function startConversation({ workspace, text, model, title, permissionPreset, memory = true, projectId = null }) {
  const { cascadeId } = await call('StartCascade', {
    workspaceUris: [`file://${workspace}`],
    source: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE',
    trajectoryType: 'CORTEX_TRAJECTORY_TYPE_INTERACTIVE_CASCADE',
    ...(projectId && { projectEnvConfig: { projectId } }),
  });
  if (!cascadeId) throw new Error('Antigravity did not return a conversation id');
  if (title) await annotate([cascadeId], { title }).catch(() => {}); // the sidebar shows it; cosmetic, so never fatal
  // Per-conversation permissions (e.g. AGENT_PERMISSION_PRESET_TURBO: run commands without asking); the app's own
  // default stays as the user set it. Before the first message, so it governs the whole turn.
  if (permissionPreset) await annotate([cascadeId], { permissionPreset });
  await sendMessage({ id: cascadeId, text, model, memory });
  return cascadeId;
}

/**
 * Another message into an existing conversation (Follow-up), on `model` if given; memory: see plannerConfig.
 * steer: deliver it at the conversation's next model call (MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION), i.e. into
 * the turn that is running, rather than after it (WHEN_IDLE).
 */
export async function sendMessage({ id, text, model, memory = true, steer = false }) {
  const config = model || !memory ? { cascadeConfig: plannerConfig(model, { memory }) } : {};
  await call('SendUserCascadeMessage', { cascadeId: id, items: [{ text }], ...config, ...(steer && { deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION' }) });
}

// ---------------------------------------------------------------- Projects (sidebar groups)

/** The Project named `name` ({ id, name, projectConversations, projectResources, … }), or null. */
export async function findProject(name, rpc = call) {
  for (const id of (await rpc('ListProjects', {})).projectIds ?? []) {
    if (id === 'outside-of-project') continue;
    const p = (await rpc('ReadProject', { id })).project;
    if (p?.name === name) return p;
  }
  return null;
}

/**
 * The Project `name` with `folder` among its folders, created when missing; returns its id. Server behaviour
 * (probed 2026-11-19): CreateProject needs a client-side id (it then assigns its own; without one it writes an
 * unlisted, undeletable "" project) and the name must be unique; UpdateProject replaces the folder list but appends
 * the conversations it is given; DeleteProject leaves the conversations alone.
 */
export async function ensureProject(name, folder, rpc = call) {
  const folderUri = `file://${folder}`;
  const p = await findProject(name, rpc);
  if (!p) {
    await rpc('CreateProject', { project: { id: randomUUID(), name, projectResources: { resources: [{ folderUri }] } } });
    return (await findProject(name, rpc))?.id ?? null;
  }
  const resources = p.projectResources?.resources ?? [];
  if (!resources.some((r) => r.folderUri === folderUri)) {
    await rpc('UpdateProject', { project: { ...p, projectResources: { resources: [...resources, { folderUri }] }, projectConversations: { conversations: [] } } });
  }
  return p.id;
}

/**
 * Also list a conversation in the Project's own record (projectConversations). The sidebar does not use that list
 * (it goes by the conversation's projectId, see startConversation); it is kept so `fanout clean` can tell which
 * conversations a Project holds. Returns the Project id.
 */
export async function addToProject(name, { conversationId, folder }, rpc = call) {
  const folderUri = `file://${folder}`;
  const p = await findProject(name, rpc);
  if (!p) {
    await rpc('CreateProject', { project: { id: randomUUID(), name, projectResources: { resources: [{ folderUri }] }, projectConversations: { conversations: [{ conversationId }] } } });
    return (await findProject(name, rpc))?.id ?? null;
  }
  const resources = p.projectResources?.resources ?? [];
  const hasFolder = resources.some((r) => r.folderUri === folderUri);
  const hasConversation = (p.projectConversations?.conversations ?? []).some((c) => c.conversationId === conversationId);
  if (hasFolder && hasConversation) return p.id;
  await rpc('UpdateProject', {
    project: {
      ...p,
      projectResources: { resources: hasFolder ? resources : [...resources, { folderUri }] },
      projectConversations: { conversations: hasConversation ? [] : [{ conversationId }] }, // appended by the server
    },
  });
  return p.id;
}

/**
 * "Move" an existing conversation into a Project. Nothing changes a conversation's Project after it starts, but
 * StartCascade can start a new one from an existing trajectory (baseTrajectoryIdentifier): same steps, no model
 * call. So: copy it into the Project, check the copy has every step, carry over title and permissions, archive the
 * original. Returns the new conversation id. Probed 2026-11-19.
 */
export async function copyIntoProject({ id, workspace, projectId }, rpc = call) {
  const summaries = (await rpc('GetAllCascadeTrajectories', {})).trajectorySummaries ?? {};
  const s = summaries[id];
  if (!s) throw new Error(`no conversation ${id}`);
  if (s.trajectoryMetadata?.projectId === projectId) return id; // already there
  if (s.annotations?.archived) return id; // put away by the user (or `fanout clean`): leave it where it is
  if (/RUNNING|BUSY|CANCELING/.test(s.status ?? '') || s.notFullyIdle || runningSubagents(summaries, id).length) throw new Error('it is still running: try again when it is idle');
  const steps = (await rpc('GetCascadeTrajectory', { cascadeId: id })).trajectory?.steps?.length ?? 0;
  const { cascadeId } = await rpc('StartCascade', {
    workspaceUris: [`file://${workspace}`],
    source: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE',
    trajectoryType: 'CORTEX_TRAJECTORY_TYPE_INTERACTIVE_CASCADE',
    baseTrajectoryIdentifier: { cascadeId: id },
    projectEnvConfig: { projectId },
  });
  if (!cascadeId) throw new Error('Antigravity did not return the copy');
  const copied = (await rpc('GetCascadeTrajectory', { cascadeId })).trajectory?.steps?.length ?? 0;
  if (copied !== steps) {
    await rpc('UpdateConversationAnnotations', { cascadeIds: [cascadeId], annotations: { archived: true }, mergeAnnotations: true });
    throw new Error(`the copy has ${copied} of ${steps} steps: left the original as it was`);
  }
  const { title, permissionPreset } = s.annotations ?? {};
  await rpc('UpdateConversationAnnotations', { cascadeIds: [cascadeId], annotations: { ...(title && { title }), ...(permissionPreset && { permissionPreset }) }, mergeAnnotations: true });
  await rpc('UpdateConversationAnnotations', { cascadeIds: [id], annotations: { archived: true }, mergeAnnotations: true });
  return cascadeId;
}

/** Delete the Project `name` if it exists (its conversations stay, outside any Project). */
export async function deleteProject(name, rpc = call) {
  const p = await findProject(name, rpc);
  if (p) await rpc('DeleteProject', { id: p.id });
  return Boolean(p);
}

const at = (step) => Date.parse(step?.metadata?.createdAt ?? '') || null;
const RUNNING = ['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING'];

let summaryCache = null; // { rpc, at, list }: one GetAllCascadeTrajectories serves every Agent observed in a poll

/** Every conversation's summary (id → summary), at most ~1.5 s old. */
async function allSummaries(rpc) {
  if (summaryCache?.rpc === rpc && Date.now() - summaryCache.at < 1_500) return summaryCache.list;
  const list = rpc('GetAllCascadeTrajectories', {}).then((r) => r.trajectorySummaries ?? {});
  summaryCache = { rpc, at: Date.now(), list };
  list.catch(() => summaryCache?.list === list && (summaryCache = null));
  return list;
}

/**
 * The subagents of conversation `id` that are still running (`invoke_subagent` starts each as a conversation of its
 * own, with parentConversationId and rootConversationId; nested ones keep the root): [{ id, lastModified }].
 */
export function runningSubagents(all, id) {
  return Object.entries(all)
    .filter(([k, s]) => k !== id && RUNNING.includes(s.status) && [s.trajectoryMetadata?.parentConversationId, s.trajectoryMetadata?.rootConversationId].includes(id))
    .map(([k, s]) => ({ id: k, lastModified: Date.parse(s.lastModifiedTime ?? '') || null }));
}

/**
 * The conversation as fanout reads it: run status, turns (prompt + final answer text), the latest prompt/answer
 * times, the latest activity, the last tool used, and summed token usage. A conversation that started subagents
 * often stops right away ("I have dispatched four research tracks…", run status idle) and goes on when their reports
 * come in, so while any of them runs it counts as running (`subagents`: how many).
 */
export async function readConversation(id, rpc = call) {
  const r = await rpc('GetCascadeTrajectory', { cascadeId: id });
  const steps = r.trajectory?.steps ?? [];
  const turns = [];
  let lastPromptAt = null;
  let lastEndAt = null;
  let lastTool = null;
  let waiting = false;
  let spawned = false;
  const usage = { input: 0, output: 0 };
  for (const s of steps) {
    if (s.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      turns.push({ prompt: (s.userInput?.items ?? []).map((i) => i.text ?? '').join('\n'), answer: '' });
      lastPromptAt = at(s);
      continue;
    }
    if (/WAITING/.test(s.status ?? '')) waiting = true;
    if (/SUBAGENT/.test(s.type ?? '')) spawned = true;
    const u = s.metadata?.modelUsage;
    if (u) {
      usage.input += Number(u.inputTokens ?? 0);
      usage.output += Number(u.outputTokens ?? 0);
    }
    if (s.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const text = s.plannerResponse?.response ?? '';
      if (text.trim() && turns.length) turns.at(-1).answer = text; // the final text of the turn wins
    } else if (s.type && s.type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') lastTool = s.type.replace('CORTEX_STEP_TYPE_', '').toLowerCase(); // a message (e.g. a subagent's report) is no tool
  }
  let running = RUNNING.includes(r.status);
  let lastActivityAt = Math.max(at(steps.at(-1)) ?? 0, lastPromptAt ?? 0) || null;
  const subagents = !running && spawned ? runningSubagents(await allSummaries(rpc), id) : [];
  if (subagents.length) {
    running = true;
    lastActivityAt = Math.max(lastActivityAt ?? 0, ...subagents.map((a) => a.lastModified ?? 0)) || null;
  }
  if (!running && steps.length) lastEndAt = at(steps.at(-1));
  return { status: waiting ? 'needs-input' : running ? 'running' : 'idle', turns, lastPromptAt, lastEndAt, lastActivityAt, lastTool, subagents: subagents.length, usage };
}
