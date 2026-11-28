// Claude Code CLI helpers: pick a binary new enough for the Roster's models, start/follow/stop background Sessions.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, claudeSlug, isAlive, readJson, run } from './lib.mjs';

const BUNDLED_DIR = path.join(HOME, '.config/Claude/claude-code');
const SESSIONS_DIR = path.join(HOME, '.claude/sessions');

const versionOf = (text) => /(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number) ?? [0, 0, 0];
const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

/**
 * The newest Claude Code binary on this machine: the one on PATH (self-updating, often stale if unused)
 * or the copy the desktop app bundles. New models need a recent CLI, e.g. Opus 5.5 needs ≥ 2.1.280.
 */
export async function resolveClaudeBin(preferred = 'claude') {
  const candidates = [];
  if (preferred && preferred !== 'auto') {
    const r = await run(preferred, ['--version'], { timeout: 15_000 });
    if (r.code === 0) candidates.push({ bin: preferred, version: versionOf(r.stdout) });
  }
  for (const dir of fs.existsSync(BUNDLED_DIR) ? fs.readdirSync(BUNDLED_DIR) : []) {
    const bin = path.join(BUNDLED_DIR, dir, 'claude');
    if (fs.existsSync(bin)) candidates.push({ bin, version: versionOf(dir) });
  }
  if (candidates.length === 0) throw new Error('no Claude Code CLI found (PATH or desktop bundle)');
  return candidates.reduce((best, c) => (newer(c.version, best.version) ? c : best));
}

export async function authStatus(bin) {
  const r = await run(bin, ['auth', 'status'], { timeout: 20_000 });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { loggedIn: false, error: (r.stderr || r.stdout).trim().slice(0, 200) };
  }
}

/** Start a background Session; resolves { bgId, sessionId } (the CLI assigns the id; --session-id is ignored). */
export async function startBackground(bin, { cwd, model, effort, permissionMode, name, prompt }) {
  const args = ['--bg', '--model', model, '--permission-mode', permissionMode ?? 'auto', '-n', name];
  if (effort) args.push('--effort', effort);
  args.push('--', prompt);
  const r = await run(bin, args, { cwd, timeout: 60_000 });
  const bgId = /backgrounded\s*·\s*([0-9a-f]{6,})/.exec(r.stdout)?.[1];
  if (r.code !== 0 || !bgId) throw new Error(`claude --bg failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const entry = (await listAgents(bin, cwd)).find((a) => a.id === bgId);
  return { bgId, sessionId: entry?.sessionId ?? null };
}

export async function listAgents(bin, cwd) {
  const args = ['agents', '--json', '--all'];
  if (cwd) args.push('--cwd', cwd);
  const r = await run(bin, args, { timeout: 20_000 });
  try {
    const list = JSON.parse(r.stdout);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function stopBackground(bin, bgId) {
  const r = await run(bin, ['stop', bgId], { timeout: 30_000 });
  return r.code === 0;
}

/** Live entry from ~/.claude/sessions/<pid>.json for a Session id, ignoring files left by dead processes. */
export function liveSessionFile(sessionId) {
  if (!fs.existsSync(SESSIONS_DIR)) return null;
  for (const f of fs.readdirSync(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const data = readJson(path.join(SESSIONS_DIR, f), {});
    if (data.sessionId === sessionId && isAlive(data.pid)) return data;
  }
  return null;
}

export const transcriptPath = (cwd, sessionId) => path.join(HOME, '.claude/projects', claudeSlug(cwd), `${sessionId}.jsonl`);
