// Host app: Claude desktop (Code tab).
// Route `bg`: turn 1 runs as a Claude Code background Session; Handoff imports it into the Code tab.
// Route `prefill`: claude://code/new opens the Workspace with the Query in the composer; the user sends.
// Follow-ups: the desktop holds imported Sessions, so the user pastes them (see followUp).
import fs from 'node:fs';
import path from 'node:path';
import { authStatus, listAgents, liveSessionFile, resolveClaudeBin, startBackground, stopBackground, transcriptPath } from '../claude-cli.mjs';
import { effortFor } from '../effort.mjs';
import { HOME, claudeSlug, copyToClipboard, mtimeMs, openUrl, readJson, readJsonlTail, sleep, truncate, waitFor, writeJsonAtomic } from '../lib.mjs';

const INDEX_ROOT = path.join(HOME, '.config/Claude/claude-code-sessions');
const PREFILL_LIMIT = 14_000; // the desktop truncates q= at 14336 characters

let binCache;
async function claudeBin(cfg) {
  binCache ??= await resolveClaudeBin(cfg.bin ?? 'claude');
  return binCache.bin;
}

/** The desktop's index entry (local_<id>.json) for a CLI Session id, or the newest one for a folder. */
function findIndexEntry({ cliSessionId, cwd }) {
  if (!fs.existsSync(INDEX_ROOT)) return null;
  let best = null;
  for (const acct of fs.readdirSync(INDEX_ROOT)) {
    const acctDir = path.join(INDEX_ROOT, acct);
    if (!fs.statSync(acctDir).isDirectory()) continue;
    for (const org of fs.readdirSync(acctDir)) {
      const dir = path.join(acctDir, org);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        const e = readJson(path.join(dir, f), {});
        if (cliSessionId && (e.cliSessionId === cliSessionId || e.priorCliSessionIds?.includes(cliSessionId))) return e;
        if (cwd && e.cwd === cwd && (!best || (e.lastActivityAt ?? 0) > (best.lastActivityAt ?? 0))) best = e;
      }
    }
  }
  return cwd ? best : null;
}

export const isHumanPrompt = (r) => {
  const c = r.message?.content;
  return typeof c === 'string' || (Array.isArray(c) && c.some((x) => x.type === 'text' || x.type === 'image'));
};

// Text the tools put into user records: reminders (the desktop prepends one to the first message after an
// import), background-task notices, slash-command echoes.
const INJECTED = /<(system-reminder|task-notification|command-[\w-]+|local-command-[\w-]+)>[\s\S]*?<\/\1>/g;

// The desktop wraps long pastes in <pasted_content id="…"> … </pasted_content id="…">: the inside is the user's text.
const PASTE_TAG = /<\/?pasted_content id="[^"]*">\n?/g;

/**
 * What the user actually typed or pasted in a user record ('' when it only carries injected text). A message that is
 * only an image (top-level image blocks come from the user; tool screenshots sit inside tool_result) reads "（图片）".
 */
export function typedPrompt(r) {
  const c = r.message?.content;
  const text = typeof c === 'string' ? c : (c ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
  const typed = text.replace(INJECTED, '').replace(PASTE_TAG, '').trim();
  return typed || (Array.isArray(c) && c.some((x) => x.type === 'image') ? '（图片）' : '');
}

/** Transcript of the Agent's current CLI Session — after Handoff the desktop may fork to a new id. */
export function currentTranscript(agent) {
  const sessionId = agent.ids?.sessionId;
  if (!sessionId) return null;
  const entry = agent.ids.guiId ? findIndexEntry({ cliSessionId: sessionId }) : null;
  const currentId = entry?.cliSessionId ?? sessionId;
  return { currentId, file: transcriptPath(agent.workspace, currentId) };
}

/**
 * Turn state + last assistant text from a transcript. A turn has ended only when an assistant message
 * with a final stop_reason comes after the latest human prompt — a background Session reports "idle"
 * for a moment before it even starts, so the sessions file alone is not enough.
 */
export function readTranscript(file) {
  const records = readJsonlTail(file, 1024 * 1024);
  let summary = null;
  let lastTool = null;
  let lastPrompt = -1;
  let lastEnd = -1;
  let lastPromptAt = null;
  let lastEndAt = null;
  records.forEach((r, i) => {
    if (r.type === 'user' && !r.isSidechain && !r.isMeta && isHumanPrompt(r)) {
      lastPrompt = i;
      if (typedPrompt(r)) lastPromptAt = Date.parse(r.timestamp) || lastPromptAt; // a real message, not a notice
    }
    if (r.type !== 'assistant' || !r.message) return;
    if (['end_turn', 'stop_sequence'].includes(r.message.stop_reason)) {
      lastEnd = i;
      lastEndAt = Date.parse(r.timestamp) || lastEndAt;
    }
    if (r.message.model === '<synthetic>') return; // e.g. "No response requested." when a turn is cut off
    const content = Array.isArray(r.message.content) ? r.message.content : [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
    if (text.trim()) summary = text;
    const tool = content.find((c) => c.type === 'tool_use');
    if (tool) lastTool = tool.name;
  });
  // Only the tail of long transcripts is read, so the prompt itself may be out of view (lastPrompt = -1):
  // what matters is that no new prompt came after the last finished answer.
  return { summary, turnEnded: lastEnd >= 0 && lastEnd > lastPrompt, lastTool, mtime: mtimeMs(file), lastPromptAt, lastEndAt };
}

export async function doctor(cfg) {
  const checks = [];
  let bin;
  try {
    const resolved = await resolveClaudeBin(cfg.bin ?? 'claude');
    bin = resolved.bin;
    const v = resolved.version.join('.');
    const ok = resolved.version[0] > 2 || (resolved.version[0] === 2 && (resolved.version[1] > 1 || resolved.version[2] >= 280));
    checks.push({ name: 'Claude Code CLI', ok, detail: `${v} (${bin})`, fix: ok ? '' : 'Opus 5.5 needs ≥ 2.1.280: run `claude update`' });
  } catch (err) {
    checks.push({ name: 'Claude Code CLI', ok: false, detail: err.message, fix: 'install Claude Code' });
  }
  if (bin) {
    const auth = await authStatus(bin);
    checks.push({ name: 'CLI login', ok: auth.loggedIn === true, detail: auth.authMethod ?? auth.error ?? '', fix: 'run `claude auth login`' });
  }
  const desktop = fs.existsSync('/usr/lib/claude-desktop/claude-desktop');
  checks.push({ name: 'Claude desktop', ok: desktop, detail: desktop ? 'installed' : 'missing', fix: 'needed for Handoff' });
  return checks;
}

/**
 * Project settings fanout keeps in every Claude Workspace (<cwd>/.claude/settings.json; the CLI and the desktop read
 * project settings from the session's cwd), and only there:
 * - worktree.bgIsolation "none": background Sessions refuse Write/Edit in a repo's main checkout until they call
 *   EnterWorktree. With the empty ~/.git every folder under ~ counts as that checkout and EnterWorktree fails there,
 *   so the Agent would end up writing into a temp dir and copying files over.
 * - autoMemoryEnabled false (Roster hosts.claude.memory: true keeps it on): the same ~/.git makes every session
 *   under ~ share one auto-memory. With it on, a Claude Agent starts with notes from other Tasks (including which
 *   Agent found what, which unblinds Reviews: it happened in a real Task) and leaves new ones; the other
 *   Host apps have no such memory, so the comparison is uneven. Off means neither read nor written.
 * - permissions.defaultMode (when given): the mode the background turn ran in (--permission-mode). That flag is not
 *   stored anywhere, and when the desktop imports the Session it picks the mode itself: with no defaultMode in
 *   user or project settings it falls back to "default" (asks for everything), so a Session that ran in auto came
 *   back in manual mode. The desktop reads project settings for the Session's folder.
 * Other settings in the file are kept. Returns true when the file was written.
 */
export function workspaceSettings(workspace, { memory = false, permissionMode = null } = {}) {
  const file = path.join(workspace, '.claude', 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    settings = readJson(file);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false; // unreadable: leave it alone
  }
  const next = { ...settings, worktree: { ...settings.worktree, bgIsolation: 'none' }, autoMemoryEnabled: memory };
  if (permissionMode) next.permissions = { ...settings.permissions, defaultMode: permissionMode };
  if (JSON.stringify(next) === JSON.stringify(settings)) return false;
  writeJsonAtomic(file, next);
  return true;
}

export async function dispatch(agent, ctx) {
  if (agent.route === 'prefill') return prefill(agent, ctx);
  const bin = await claudeBin(ctx.cfg);
  const effort = effortFor('claude', ctx.effortLevel, agent) ?? agent.effort;
  const memory = agent.memory ?? ctx.cfg.memory === true; // Meta-reviewers set memory: true, Reviewers false
  const permissionMode = agent.permissionMode ?? 'auto'; // the same mode the background turn runs in
  if (workspaceSettings(agent.workspace, { memory, permissionMode })) ctx.log(`wrote .claude/settings.json: edits in place (no worktree), auto-memory ${memory ? 'on' : 'off'}, default mode ${permissionMode}`);
  ctx.set({ step: 'starting background Session', effortUsed: effort });
  const { bgId, sessionId } = await startBackground(bin, {
    cwd: agent.workspace,
    model: agent.model,
    effort,
    permissionMode: agent.permissionMode ?? 'auto',
    name: path.basename(agent.workspace),
    prompt: ctx.query,
  });
  let id = sessionId;
  if (!id) {
    id = await waitFor(async () => (await listAgents(bin, agent.workspace)).find((a) => a.id === bgId)?.sessionId, {
      timeout: 20_000,
      label: 'background Session id',
    });
  }
  ctx.log(`background Session ${bgId} started (${agent.model}, effort ${effort})`);
  ctx.set({ status: 'running', step: 'turn 1 (background)', ids: { bgId, sessionId: id }, handoff: 'pending' });
}

export async function observe(agent) {
  const sessionId = agent.ids?.sessionId;
  if (!sessionId) {
    if (agent.status !== 'manual') return null;
    // prefill: wait for the user's Send to create a transcript in the Workspace's project dir
    const dir = path.join(HOME, '.claude/projects', claudeSlug(agent.workspace));
    if (!fs.existsSync(dir)) return null;
    const newest = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, m: mtimeMs(path.join(dir, f)) }))
      .sort((a, b) => b.m - a.m)[0];
    if (!newest) return null;
    const entry = findIndexEntry({ cwd: agent.workspace });
    return { status: 'running', step: 'in Claude desktop', ids: { sessionId: newest.f.replace(/\.jsonl$/, ''), guiId: entry?.sessionId }, handoff: 'n/a' };
  }
  const { currentId, file } = currentTranscript(agent);
  const t = readTranscript(file);
  const live = liveSessionFile(currentId);
  // A background Session reports "idle" for a moment before turn 1 starts, so before Handoff only a
  // finished turn counts; once the desktop owns the Session, its idle (or no process at all) is real.
  const desktopOwned = agent.handoff !== 'pending';
  let status = agent.status;
  if (live?.status === 'waiting') status = 'needs-input';
  else if (live?.status === 'busy') status = 'running';
  else if (t.turnEnded || desktopOwned) status = 'idle';
  else if (live) status = 'running';
  return {
    status,
    summary: t.summary ? truncate(t.summary, 240) : agent.summary,
    lastActivity: t.mtime ? new Date(t.mtime).toISOString() : agent.lastActivity,
    activity: t.lastTool,
    turn: { lastPromptAt: t.lastPromptAt, lastEndAt: t.lastEndAt },
    ...(currentId !== sessionId ? { ids: { ...agent.ids, sessionId: currentId } } : {}),
  };
}

/** Move a finished background Session into the Code tab. */
export async function handoff(agent, ctx) {
  const bin = await claudeBin(ctx.cfg);
  const { bgId, sessionId } = agent.ids;
  // Already in the desktop (an earlier import that fanout did not see finish, or opened there by hand): nothing to
  // stop or open. Stopping would not work anyway — the desktop's own process holds it, not the background job.
  const imported = findIndexEntry({ cliSessionId: sessionId });
  if (imported) {
    ctx.set({ handoff: 'done', step: 'in Claude desktop', ids: { ...agent.ids, guiId: imported.sessionId }, modelVerified: imported.model === agent.model });
    ctx.log(`already in Claude desktop as ${imported.sessionId}`);
    return;
  }
  ctx.set({ step: 'Handoff: stopping background Session' });
  const live = liveSessionFile(sessionId);
  if (bgId && live && live.entrypoint !== 'claude-desktop') {
    await stopBackground(bin, bgId);
    await waitFor(() => !liveSessionFile(sessionId), { timeout: 20_000, label: 'background Session to stop' });
  }
  await ctx.gui.run(async () => {
    ctx.set({ step: 'Handoff: importing into Claude desktop' });
    await openUrl(`claude://resume?session=${sessionId}`);
    const entry = await waitFor(() => findIndexEntry({ cliSessionId: sessionId }), {
      timeout: 45_000,
      interval: 1_000,
      label: 'Claude desktop to import the Session',
    });
    ctx.set({
      handoff: 'done',
      step: 'in Claude desktop',
      ids: { ...agent.ids, guiId: entry.sessionId },
      modelVerified: entry.model === agent.model,
    });
    ctx.log(`imported into Claude desktop as ${entry.sessionId}`);
  });
}

export async function open(agent, ctx) {
  if (agent.ids?.guiId) return openUrl(`claude://claude.ai/epitaxy/${agent.ids.guiId}`);
  if (agent.handoff === 'pending') return handoff(agent, ctx);
  return openUrl(`claude://code/new?folder=${encodeURIComponent(agent.workspace)}`);
}

const FOLLOW_UP_WAIT = 15 * 60_000;

/**
 * Follow-up: once imported, a Session is held by the desktop's own CLI process, and nothing outside the app can
 * send into it as the user (`--bg --resume` would only start a copy). So open the Session, put the text on the
 * clipboard, and wait until the user's Ctrl+V + Enter shows up in its transcript.
 */
/**
 * The desktop holds the Session, so the user sends: put the text on the clipboard, open the Session, and wait until
 * a prompt typed after `issuedAt` shows up in its transcript (or the board says skip, or time runs out). Mid-turn
 * the desktop queues what is typed and hands it to the running turn, so this also serves Steers.
 */
async function pasteAndWait(agent, ctx, { label, issuedAt, skipRequested }) {
  if (agent.handoff === 'pending') await handoff(agent, ctx); // stops the background turn and imports it
  const guiId = agent.ids?.guiId ?? findIndexEntry({ cliSessionId: agent.ids?.sessionId })?.sessionId;
  if (!guiId) throw Object.assign(new Error('this Session is not in the Claude desktop'), { step: label });
  await ctx.gui.run(async () => {
    await copyToClipboard(ctx.query);
    await openUrl(`claude://claude.ai/epitaxy/${guiId}`);
    ctx.set({ status: 'manual', step: `${label}：会话已打开，按 Ctrl+V、回车` });
    const deadline = Date.now() + FOLLOW_UP_WAIT;
    for (;;) {
      if (skipRequested()) throw Object.assign(new Error('skipped on the board'), { skipped: true });
      const cur = currentTranscript(agent);
      if (cur && readTranscript(cur.file).lastPromptAt >= issuedAt) return;
      if (Date.now() > deadline) throw Object.assign(new Error(`not sent within ${FOLLOW_UP_WAIT / 60_000} minutes`), { skipped: true });
      await sleep(1_500);
    }
  });
}

export async function followUp(agent, ctx) {
  const { round, issuedAt, skipRequested } = ctx.followUp;
  await pasteAndWait(agent, ctx, { label: `第 ${round} 轮`, issuedAt, skipRequested });
}

/**
 * Steer. In the desktop: same as a Follow-up, the user pastes and the running turn takes it. Still in the
 * background (turn 1, before Handoff): nothing outside can type into that turn, so the board warns first that it
 * will be stopped and the Session imported, then the user pastes.
 */
export async function steer(agent, ctx) {
  const { n, issuedAt, skipRequested } = ctx.steer;
  await pasteAndWait(agent, ctx, { label: `插话 #${n}`, issuedAt, skipRequested });
  return 'steered';
}

/** Terminal command to watch (and answer) a Session that still runs in the background. */
export async function watchCommand(agent, ctx) {
  if (!agent.ids?.bgId || agent.handoff !== 'pending') return null;
  return [await claudeBin(ctx.cfg), 'attach', agent.ids.bgId];
}

export async function prefill(agent, ctx) {
  workspaceSettings(agent.workspace, { memory: agent.memory ?? ctx.cfg.memory === true, permissionMode: agent.permissionMode ?? 'auto' }); // the desktop Session reads it too
  let q = ctx.query;
  if (q.length > PREFILL_LIMIT) {
    fs.mkdirSync(path.join(agent.workspace, '_inputs'), { recursive: true });
    fs.writeFileSync(path.join(agent.workspace, '_inputs/QUERY.md'), q);
    q = '请阅读 ./_inputs/QUERY.md 并按其中的要求执行。';
  }
  await ctx.gui.run(() => openUrl(`claude://code/new?folder=${encodeURIComponent(agent.workspace)}&q=${encodeURIComponent(q)}`));
  ctx.set({ status: 'manual', route: 'prefill', step: `in Claude desktop: pick ${agent.model} · ${agent.effort}, then Send`, handoff: 'n/a' });
}

