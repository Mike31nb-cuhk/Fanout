// Host app: Antigravity (Google). Route `ls`: fanout asks Antigravity's own language server to start the conversation
// in the Workspace with the chosen model — it runs live in the app from the first turn, so there is no Handoff.
// Follow-ups go into the same conversation the same way. The app must be running (its language server is the API).
// "Open" shows the very conversation over the app's DevTools port (see showConversation); without it, only the window.
// A Task's conversations (Agents, Reviewers, Meta-reviewers) are grouped in one Project, "fanout/<Task>".
// Memory (Antigravity's user-level rules) is left out for Agents and Reviewers unless Roster hosts.antigravity.memory
// is true; Meta-reviewers keep it.
import fs from 'node:fs';
import path from 'node:path';
import { APP_BIN, addToProject, copyIntoProject, ensureProject, hub, models, readConversation, resolveModel, sendMessage, startConversation } from '../antigravity-protocol.mjs';
import { Cdp, cdpTargets, spawnDetached, truncate, waitFor } from '../lib.mjs';
import { AGY_CDP_FLAG, AGY_CDP_PORT, launcherPlan } from '../setup.mjs';

/** Start Antigravity if needed (with its DevTools port, as `fanout setup`'s launcher does) and wait for its language server. */
async function ensureRunning(ctx) {
  if (hub()) return false;
  ctx?.log?.('starting Antigravity');
  spawnDetached(APP_BIN, [AGY_CDP_FLAG]);
  await waitFor(() => hub(), { timeout: 60_000, interval: 1_000, label: 'Antigravity language server' });
  return true;
}

/** Whether Antigravity's DevTools port answers (only when it was started with `--remote-debugging-port`). */
async function devtoolsOpen() {
  try {
    const res = await fetch(`http://127.0.0.1:${AGY_CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1_500) });
    return res.ok && /Antigravity\//i.test((await res.json())['User-Agent'] ?? '');
  } catch {
    return false;
  }
}

/** The Agent Manager page among Antigravity's DevTools targets: the language server's web app, not a standalone view. */
async function managerPage() {
  const port = hub()?.httpsPort;
  const pages = (await cdpTargets(AGY_CDP_PORT)).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.url.startsWith('https://127.0.0.1:'));
  const ok = (t) => !/^\/(settings-standalone|terminal-standalone|artifact)/.test(new URL(t.url).pathname);
  return pages.find((t) => ok(t) && new URL(t.url).port === String(port)) ?? pages.find(ok) ?? null;
}

/**
 * Show conversation `id` in the Agent Manager window. Antigravity has no link for one conversation (2.33.0: its
 * antigravity:// links prefill a new one, import a project or open the marketplace), but its window is a web app whose
 * router has /c/<id> and follows history.pushState (TanStack Router: a push with the next __TSR_index), so the page is
 * told to go there. Returns the path the page is on.
 */
async function showConversation(id) {
  const page = await managerPage();
  if (!page) throw new Error('no Agent Manager window among its DevTools targets');
  const cdp = await Cdp.connect(page.webSocketDebuggerUrl);
  try {
    return await cdp.evaluate(`(() => {
      const path = ${JSON.stringify(`/c/${encodeURIComponent(id)}`)};
      if (location.pathname !== path) {
        const s = history.state ?? {};
        const key = Math.random().toString(36).slice(2, 10);
        history.pushState({ ...s, key, __TSR_key: key, __TSR_index: (s.__TSR_index ?? 0) + 1 }, '', path);
      }
      return location.pathname;
    })()`);
  } finally {
    cdp.close();
  }
}

// Roster hosts.antigravity.permissions: 'turbo' (default: commands run without asking), 'auto', 'review' or 'app'
// (leave Antigravity's own setting).
const PRESETS = { turbo: 'AGENT_PERMISSION_PRESET_TURBO', auto: 'AGENT_PERMISSION_PRESET_AUTO', review: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW', app: null };

/** Roster `model` is a family ("gemini-4-hydrogen"); `effort` its default level. */
async function pickModel(agent, ctx) {
  return resolveModel(agent.model, ctx.effortLevel ?? agent.effort ?? 'max');
}

export async function doctor() {
  const installed = fs.existsSync(APP_BIN);
  const checks = [{ name: 'Antigravity', ok: installed, detail: installed ? APP_BIN : 'not installed', fix: 'snap install antigravity --classic' }];
  const h = hub();
  checks.push({ name: 'Antigravity running', ok: Boolean(h) || !installed, warnOnly: true, detail: h ? `language server ${h.lsVersion} on port ${h.httpPort}` : 'not running — fanout will start it', fix: '' });
  if (installed) {
    const [launcher] = launcherPlan('antigravity');
    checks.push({ name: 'Antigravity launcher with DevTools port', ok: Boolean(launcher?.installed), warnOnly: true, detail: launcher?.installed ? (launcher.upToDate ? 'installed' : 'installed (system launcher changed: re-run setup)') : 'not installed — 「打开会话」 only brings the window up', fix: 'run `fanout setup`' });
    if (h) {
      const open = await devtoolsOpen();
      checks.push({ name: 'Antigravity DevTools port', ok: open, warnOnly: true, detail: open ? `127.0.0.1:${AGY_CDP_PORT}` : 'closed — 「打开会话」 only brings the window up', fix: 'quit Antigravity completely (no conversation running) and reopen it from the app menu' });
    }
  }
  if (h) {
    try {
      const cat = await models();
      checks.push({ name: 'Antigravity models', ok: cat.size > 0, detail: `${cat.size} models`, fix: 'sign in to Antigravity' });
    } catch (err) {
      checks.push({ name: 'Antigravity models', ok: false, detail: err.message, fix: 'sign in to Antigravity' });
    }
  }
  return checks;
}

/** Whether this Agent's conversation keeps Antigravity's memory (user-level rules). */
const memoryOn = (agent, ctx) => agent.memory ?? ctx.cfg.memory === true;

/** The Project that groups a Task's conversations in Antigravity's sidebar. */
export const projectName = (taskName) => `fanout/${taskName}`;

export async function dispatch(agent, ctx) {
  await ensureRunning(ctx);
  const m = await pickModel(agent, ctx);
  ctx.set({ step: `starting conversation (${m.displayName})`, effortUsed: m.level ?? null });
  const permissionPreset = PRESETS[ctx.cfg.permissions ?? 'turbo'] ?? null;
  const memory = memoryOn(agent, ctx);
  // The Task's Project must exist before the conversation: only StartCascade can put a conversation in a Project.
  // Sidebar grouping is cosmetic, so a failure here only logs. One at a time (read-modify-write of the Project).
  const name = projectName(ctx.task.name);
  const projectId = await ctx.gui.run(() => ensureProject(name, agent.workspace)).catch((err) => (ctx.log(`Antigravity Project ${name}: ${err.message}`), null));
  const id = await startConversation({ workspace: agent.workspace, text: ctx.query, model: m.model, title: path.basename(agent.workspace), permissionPreset, memory, projectId });
  ctx.log(`Antigravity conversation ${id} started (${m.displayName}, memory ${memory ? 'on' : 'off'}${projectId ? `, in Project ${name}` : ''})`);
  ctx.set({ status: 'running', step: 'in Antigravity', ids: { conversationId: id }, handoff: 'n/a', modelVerified: true, modelEnum: m.model });
  if (projectId) await ctx.gui.run(() => addToProject(name, { conversationId: id, folder: agent.workspace })).catch(() => {});
}

export async function observe(agent) {
  const id = agent.ids?.conversationId;
  if (!id || !hub()) return null;
  const c = await readConversation(id);
  const answer = c.turns.findLast((t) => t.answer.trim())?.answer;
  return {
    status: c.status,
    summary: answer ? truncate(answer, 240) : agent.summary,
    lastActivity: c.lastActivityAt ? new Date(c.lastActivityAt).toISOString() : agent.lastActivity,
    activity: c.status !== 'running' ? null : c.subagents ? `${c.subagents} 个子代理` : c.lastTool,
    turn: { lastPromptAt: c.lastPromptAt, lastEndAt: c.lastEndAt },
    usage: c.usage,
  };
}

export async function handoff() {}

/**
 * Put a conversation started before Projects (or outside one) into its Task's Project: a copy with every step goes
 * there and the original is archived. Returns the new id, or null when it was already in place.
 */
export async function moveToProject(agent, ctx) {
  const id = agent.ids?.conversationId;
  if (!id) return null;
  const name = projectName(ctx.task.name);
  const projectId = await ensureProject(name, agent.workspace);
  const newId = await copyIntoProject({ id, workspace: agent.workspace, projectId });
  if (newId === id) return null;
  await addToProject(name, { conversationId: newId, folder: agent.workspace });
  return newId;
}

/**
 * Bring Antigravity's window up on this conversation: over its DevTools port the window goes to it, then comes to the
 * front. Without the port it only comes to the front, and the error says how to get the port.
 */
export async function open(agent, ctx) {
  const started = await ensureRunning(ctx);
  const id = agent.ids?.conversationId;
  const port = Boolean(id) && (await devtoolsOpen());
  let error = null;
  if (port) {
    // a window that just started needs a moment before its page is there
    await (started ? waitFor(() => showConversation(id).catch(() => null), { timeout: 30_000, interval: 1_000, label: 'Antigravity window' }) : showConversation(id)).catch((err) => (error = err));
  }
  if (!started) spawnDetached(APP_BIN, []); // a second launch focuses the running window
  const title = path.basename(agent.workspace);
  if (id && !port) throw new Error(`Antigravity is in front, but its DevTools port is closed, so fanout cannot open this conversation (${title}) there: run \`fanout setup\`, then quit Antigravity completely and reopen it from the app menu`);
  if (error) throw new Error(`Antigravity is in front, but fanout could not open this conversation (${title}) there: ${error.message}`);
}

export async function watchCommand() {
  return null;
}

export async function prefill() {
  throw new Error('Antigravity has no prefill route: fanout always starts the conversation itself');
}

/** Follow-up: one more message into the same conversation, on the model it started with. */
export async function followUp(agent, ctx) {
  const id = agent.ids?.conversationId;
  if (!id) throw Object.assign(new Error('no Antigravity conversation yet'), { step: 'follow-up' });
  await ensureRunning(ctx);
  const model = agent.modelEnum ?? (await pickModel(agent, ctx)).model;
  await sendMessage({ id, text: ctx.query, model, memory: memoryOn(agent, ctx) });
  ctx.log(`round ${ctx.followUp.round} sent`);
}

/** Steer: the message joins the turn that is running (delivered at its next model call). */
export async function steer(agent, ctx) {
  const id = agent.ids?.conversationId;
  if (!id) throw new Error('no Antigravity conversation yet');
  await ensureRunning(ctx);
  await sendMessage({ id, text: ctx.query, model: agent.modelEnum ?? null, memory: memoryOn(agent, ctx), steer: true });
  return 'steered';
}

/** All turns, for Reviews. */
export async function turns(agent) {
  const id = agent.ids?.conversationId;
  if (!id) return [];
  return (await readConversation(id)).turns;
}
