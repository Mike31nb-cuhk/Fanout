// Host app: Codex desktop.
// Route `headless`: our own app-server (the desktop's bundled codex binary) runs turn 1 with model + effort;
// Handoff opens the finished thread in the desktop. The Workspace is trusted via the app-server's config API and
// registered as a desktop Project *before* the thread exists (creating it later would mark the thread projectless).
// Route `prefill`: codex://new opens the Workspace with the Query in the composer; the user sends.
// Follow-ups go through the desktop's IPC to the window that owns the thread (see followUp).
import fs from 'node:fs';
import path from 'node:path';
import { connectIpc, findThreadOwner, startFollowerTurn, steerFollowerTurn, steerNeedsStart } from '../codex-ipc.mjs';
import { CODEX_BIN, STATE_DB, runTurn, startAppServer, startThread, trustWorkspace } from '../codex-protocol.mjs';
import { effortFor } from '../effort.mjs';
import { HOME, mtimeMs, openUrl, readJson, readJsonlTail, run, sleep, sqliteQuery, truncate, waitFor } from '../lib.mjs';

const GLOBAL_STATE = path.join(HOME, '.codex/.codex-global-state.json');
const turns = new Map(); // threadId → Promise that settles when our app-server has exited
const live = new Map(); // threadId → { rpc, turnId } while turn 1 runs in our own app-server (for Steers)

const projectFor = (dir) =>
  Object.values(readJson(GLOBAL_STATE, {})['local-projects'] ?? {}).find((p) => p.rootPaths?.includes(dir));

async function ensureProject(agent, ctx) {
  await ctx.gui.run(async () => {
    if (projectFor(agent.workspace)) return;
    await openUrl(`codex://new?path=${encodeURIComponent(agent.workspace)}`);
    const project = await waitFor(() => projectFor(agent.workspace), { timeout: 20_000, label: 'Codex Project' }).catch(() => null);
    ctx.log(project ? `Codex Project ${project.name} created` : 'Codex Project not confirmed (consent dialog?)');
    await sleep(1_500);
  });
}

/** One log line per meaningful thread item. */
function describe(msg) {
  if (msg.method !== 'item/started') return null;
  const item = msg.params?.item ?? {};
  switch (item.type) {
    case 'commandExecution':
      return `$ ${truncate(Array.isArray(item.command) ? item.command.join(' ') : item.command, 160)}`;
    case 'fileChange':
      return `edit ${truncate((item.changes ?? []).map((c) => c.path).join(', '), 160)}`;
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return `tool ${item.tool ?? item.name ?? ''}`;
    case 'webSearch':
      return `search ${truncate(item.query ?? '', 120)}`;
    case 'collabAgentToolCall':
      return `subagent ${item.tool ?? ''}`;
    default:
      return null;
  }
}

/** Status + summary from the thread's rollout file (works for headless runs and later turns in the desktop). */
export function readRollout(file) {
  let status = null;
  let summary = null;
  let lastPromptAt = null; // when the latest turn started
  let lastEndAt = null;
  let lastError = null; // the latest turn ended with an error (e.g. "You've hit your usage limit"), not an answer
  for (const r of readJsonlTail(file, 1024 * 1024)) {
    const p = r.payload ?? {};
    if (r.type === 'event_msg' && p.type === 'task_started') {
      status = 'running';
      lastPromptAt = Date.parse(r.timestamp) || lastPromptAt;
      lastError = null;
    } else if (r.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
      status = 'idle';
      lastEndAt = Date.parse(r.timestamp) || lastEndAt;
      if (p.last_agent_message) summary = p.last_agent_message;
      lastError = p.error?.message ?? null;
    } else if (r.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
      const text = (p.content ?? []).map((c) => c.text ?? '').join(' ');
      if (text.trim()) summary = text;
    }
  }
  return { status, summary, mtime: mtimeMs(file), lastPromptAt, lastEndAt, lastError };
}

export async function doctor(cfg) {
  const bin = cfg.bin ?? CODEX_BIN;
  const v = await run(bin, ['--version'], { timeout: 15_000 });
  const checks = [{ name: 'Codex binary', ok: v.code === 0, detail: v.code === 0 ? `${v.stdout.trim()} (${bin})` : `${bin} not runnable`, fix: 'install the Codex desktop app' }];
  const desktop = (await run('pgrep', ['-x', 'ChatGPT'])).code === 0;
  checks.push({ name: 'Codex desktop running', ok: desktop, detail: desktop ? 'yes' : 'no — Handoff will launch it', fix: '', warnOnly: true });
  if (v.code === 0) checks.push(await accountCheck(bin));
  return checks;
}

/**
 * The ChatGPT account fanout's own app-server signs in as, against the one Codex desktop's latest thread used. A
 * half-done account switch (2026-11-18/19) left fanout on another, non-Pro account while the desktop stayed on Pro:
 * its turns hit "You've hit your usage limit. Upgrade to Pro". A warning, not a block: right after a proper switch
 * the desktop's latest thread is still from the old account.
 */
async function accountCheck(bin) {
  const name = 'Codex account';
  let server = null;
  let plan = null;
  try {
    const { rpc } = await startAppServer({ bin, cwd: HOME });
    try {
      const q = await rpc.request('account/rateLimits/read', {}, 20_000);
      server = q.accountId ?? null;
      plan = q.rateLimits?.planType ?? null;
    } finally {
      rpc.close();
    }
  } catch (err) {
    return { name, ok: false, warnOnly: true, detail: err.message, fix: 'sign in to Codex' };
  }
  const [row] = await sqliteQuery(STATE_DB, "SELECT creator_account_id AS id FROM threads WHERE originator = 'Codex Desktop' AND creator_account_id IS NOT NULL ORDER BY created_at_ms DESC LIMIT 1");
  const desktopAccount = row?.id ?? null;
  const same = !desktopAccount || !server || desktopAccount === server;
  return {
    name,
    ok: same,
    warnOnly: true,
    detail: same
      ? `${plan ?? 'unknown plan'}${desktopAccount ? ' · same account as Codex desktop' : ''}`
      : `fanout signs in as ${server.slice(0, 8)}… (${plan ?? '?'}), Codex desktop's latest thread used ${desktopAccount.slice(0, 8)}…`,
    fix: 'finish the account switch: the same account in Codex desktop and ~/.codex/auth.json',
  };
}

export async function dispatch(agent, ctx) {
  if (agent.route === 'prefill') return prefill(agent, ctx);
  const { cfg } = ctx;
  const effort = effortFor('codex', ctx.effortLevel, agent) ?? agent.effort;
  ctx.set({ step: 'starting app-server', effortUsed: effort });
  const server = await startAppServer({ bin: cfg.bin ?? CODEX_BIN, cwd: agent.workspace, onLog: ctx.log });
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  try {
    await trustWorkspace(server.rpc, agent.workspace);
    ctx.set({ step: 'registering Codex Project' });
    await ensureProject(agent, ctx);
    const started = await startThread(server.rpc, {
      cwd: agent.workspace,
      model: agent.model,
      approvalPolicy: cfg.approvalPolicy ?? 'on-request',
      approvalsReviewer: cfg.approvalsReviewer ?? 'auto_review',
      sandbox: cfg.sandbox ?? 'workspace-write',
    });
    const threadId = started.thread.id;
    ctx.set({ status: 'running', step: 'turn 1 (headless — open in Codex after it finishes)', ids: { threadId, rollout: started.thread.path }, handoff: 'pending' });
    ctx.log(`thread ${threadId} (${started.model}, effort ${effort})`);
    turns.set(threadId, exited);
    exited.then(() => {
      turns.delete(threadId);
      live.delete(threadId);
    });
    runTurn(server.rpc, {
      threadId,
      text: ctx.query,
      effort,
      onStarted: (turnId) => turnId && live.set(threadId, { rpc: server.rpc, turnId }),
      onEvent: (msg) => {
        const line = describe(msg);
        if (line) ctx.log(line);
      },
    })
      .then((turn) => {
        // a turn can end "completed" yet carry an error and no answer (a usage limit, for one)
        const failed = turn?.status === 'failed' || Boolean(turn?.error);
        ctx.set({
          status: failed ? 'failed' : 'idle',
          step: failed ? 'turn 1 failed' : 'turn 1 done',
          error: failed ? { step: 'turn', message: turn.error?.message ?? 'turn failed' } : null,
        });
      })
      .catch((err) => ctx.set({ status: 'failed', error: { step: 'turn', message: err.message } }))
      .finally(() => {
        live.delete(threadId); // later Steers go through the desktop
        server.rpc.close();
      });
  } catch (err) {
    server.rpc.close();
    throw err;
  }
}

export async function observe(agent) {
  let rollout = agent.ids?.rollout;
  if (!rollout && agent.status === 'manual') {
    const [row] = await sqliteQuery(STATE_DB, 'SELECT id, rollout_path FROM threads WHERE cwd = ? ORDER BY created_at DESC LIMIT 1', [agent.workspace]);
    if (!row) return null;
    return { status: 'running', step: 'in Codex desktop', ids: { threadId: row.id, rollout: row.rollout_path }, handoff: 'n/a' };
  }
  if (!rollout || !fs.existsSync(rollout)) return null;
  const r = readRollout(rollout);
  const patch = { lastActivity: r.mtime ? new Date(r.mtime).toISOString() : agent.lastActivity, turn: { lastPromptAt: r.lastPromptAt, lastEndAt: r.lastEndAt, error: r.lastError } };
  if (r.summary) patch.summary = truncate(r.summary, 240);
  // While our headless turn runs, the turn promise owns the status; afterwards the rollout does.
  if (r.status && !turns.has(agent.ids.threadId)) patch.status = r.status;
  // A first turn that ended with an error and no answer failed: Reviews leave it out instead of scoring an empty answer.
  if (patch.status === 'idle' && r.lastError && !agent.t?.firstTurnEnded) Object.assign(patch, { status: 'failed', error: { step: 'turn', message: r.lastError } });
  return patch;
}

export async function handoff(agent, ctx) {
  const { threadId } = agent.ids;
  const exited = turns.get(threadId);
  if (exited) await Promise.race([exited, sleep(10_000)]); // never let two processes write the same rollout
  await ctx.gui.run(async () => {
    ctx.set({ step: 'Handoff: opening in Codex desktop' });
    await openUrl(`codex://threads/${threadId}`);
    await sleep(2_000);
  });
  ctx.set({ handoff: 'done', step: 'in Codex desktop' });
}

export async function open(agent, ctx) {
  if (agent.ids?.threadId && agent.handoff !== 'pending') return openUrl(`codex://threads/${agent.ids.threadId}`);
  if (agent.handoff === 'pending' && agent.status !== 'running') return handoff(agent, ctx);
  throw new Error('turn 1 is still running headless — open it in Codex when it finishes');
}

export async function watchCommand() {
  return null;
}

/** IPC to the desktop, launching it through the thread's deep link if it is not running. */
async function desktopIpc(ctx, threadId) {
  try {
    return await connectIpc();
  } catch {
    ctx.set({ step: '追问：启动 Codex 桌面版' });
    await ctx.gui.run(() => openUrl(`codex://threads/${threadId}`));
    return waitFor(() => connectIpc(), { timeout: 60_000, interval: 1_500, label: 'Codex desktop IPC' });
  }
}

/**
 * Follow-up: the desktop owns the thread after Handoff, so a second app-server must not write to it. Instead ask
 * the desktop window that owns the thread (opening it there first if no window does) to start the turn — it runs
 * live in the GUI with the thread's own model and effort.
 */
/** The desktop window that owns the thread, opening the thread there first if no window has it. */
async function threadOwner(ipc, ctx, threadId) {
  let owner = await findThreadOwner(ipc, threadId);
  if (!owner) {
    ctx.set({ step: '在 Codex 桌面版打开线程' });
    await ctx.gui.run(async () => {
      await openUrl(`codex://threads/${threadId}`);
      owner = await waitFor(() => findThreadOwner(ipc, threadId), { timeout: 30_000, interval: 1_000, label: 'Codex desktop to open the thread' });
    });
  }
  return owner;
}

/**
 * Steer: add the message to the turn that is running now, as typing mid-turn in Codex does (no new round). While
 * turn 1 runs in our own app-server only that connection may write the thread, so it goes through `turn/steer`
 * there; a thread the desktop owns takes it through the desktop's IPC. Returns 'steered', or 'new-turn' when the
 * turn had just ended and the message started a new one.
 */
export async function steer(agent, ctx) {
  const { threadId } = agent.ids ?? {};
  if (!threadId) throw new Error('no Codex thread yet');
  const ours = live.get(threadId);
  if (ours) {
    await ours.rpc.request('turn/steer', { threadId, expectedTurnId: ours.turnId, input: [{ type: 'text', text: ctx.query }] }, 30_000);
    return 'steered';
  }
  if (turns.has(threadId)) throw new Error('turn 1 is just starting in the background: try again in a moment');
  const ipc = await desktopIpc(ctx, threadId);
  try {
    const owner = await threadOwner(ipc, ctx, threadId);
    try {
      await steerFollowerTurn(ipc, { owner, threadId, text: ctx.query, cwd: agent.workspace });
      return 'steered';
    } catch (err) {
      if (!steerNeedsStart(err)) throw err; // the turn ended meanwhile: the message starts a new one
      await startFollowerTurn(ipc, { owner, threadId, text: ctx.query });
      return 'new-turn';
    }
  } finally {
    ipc.close();
  }
}

export async function followUp(agent, ctx) {
  const { threadId } = agent.ids ?? {};
  if (!threadId) throw Object.assign(new Error('no Codex thread yet'), { step: 'follow-up' });
  if (turns.has(threadId)) throw Object.assign(new Error('turn 1 is still running headless'), { step: 'follow-up' });
  const ipc = await desktopIpc(ctx, threadId);
  try {
    const owner = await threadOwner(ipc, ctx, threadId);
    const { turn } = await startFollowerTurn(ipc, { owner, threadId, text: ctx.query });
    ctx.log(`round ${ctx.followUp.round}: turn ${turn?.id ?? '?'} started in Codex desktop`);
  } finally {
    ipc.close();
  }
  if (agent.handoff === 'pending') ctx.set({ handoff: 'done' }); // the thread is open in the desktop now
}

export async function prefill(agent, ctx) {
  const server = await startAppServer({ bin: ctx.cfg.bin ?? CODEX_BIN, cwd: agent.workspace, onLog: ctx.log });
  try {
    await trustWorkspace(server.rpc, agent.workspace);
  } finally {
    server.rpc.close();
  }
  await ctx.gui.run(async () => {
    await openUrl(`codex://new?path=${encodeURIComponent(agent.workspace)}&prompt=${encodeURIComponent(ctx.query)}`);
    await sleep(2_000);
  });
  ctx.set({ status: 'manual', route: 'prefill', step: `in Codex desktop: pick ${agent.model} · ${agent.effort}, then Send`, handoff: 'n/a' });
}
