// Plan quotas of the three Host apps, read without spending tokens:
// Claude — the CLI's local `/usage` command; Codex — app-server `account/rateLimits/read`;
// Cursor — its CLI's `/usage` screen (needs `cursor-agent login` once), else just the plan type + dashboard link.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveClaudeBin } from './claude-cli.mjs';
import { CODEX_BIN, startAppServer } from './codex-protocol.mjs';
import { HOME, run, sleep, sqliteQuery, waitFor } from './lib.mjs';
import { Screen } from './vt.mjs';
import { hub, models } from './antigravity-protocol.mjs';
import { loadRoster } from './task.mjs';

const CLAUDE_LABELS = [
  [/^current session$/i, '5 小时窗口'],
  [/^current week \(all models\)$/i, '本周 · 全部模型'],
  [/^current week \((.+)\)$/i, (m) => `本周 · ${m[1]}`],
];

async function claudeQuota() {
  const { bin } = await resolveClaudeBin('claude');
  const r = await run(bin, ['-p', '--output-format', 'json', '--no-session-persistence', '/usage'], { cwd: HOME, timeout: 60_000 });
  const text = JSON.parse(r.stdout || '{}').result ?? '';
  const windows = [];
  for (const line of text.split('\n')) {
    const m = /^(.+?):\s*(\d+(?:\.\d+)?)% used\s*·\s*resets (.+)$/.exec(line.trim());
    if (!m) continue;
    const rule = CLAUDE_LABELS.find(([re]) => re.test(m[1]));
    const label = rule ? (typeof rule[1] === 'function' ? rule[1](rule[0].exec(m[1])) : rule[1]) : m[1];
    windows.push({ label, usedPercent: Number(m[2]), resets: m[3] });
  }
  if (!windows.length) throw new Error(text.split('\n')[0] || 'no usage in /usage output');
  return { plan: null, windows };
}

const windowLabel = (mins) => (mins >= 10_000 ? '本周' : mins >= 1_400 ? '今天' : `${Math.round(mins / 60)} 小时窗口`);

async function codexQuota() {
  const { rpc } = await startAppServer({ bin: CODEX_BIN, cwd: HOME });
  try {
    const r = await rpc.request('account/rateLimits/read', {}, 30_000);
    const snapshots = Object.values(r.rateLimitsByLimitId ?? {}).length ? Object.entries(r.rateLimitsByLimitId) : [['codex', r.rateLimits]];
    const windows = [];
    for (const [id, snap] of snapshots) {
      for (const w of [snap?.primary, snap?.secondary]) {
        if (!w) continue;
        const name = snap.limitName ?? (snapshots.length > 1 ? id : null);
        windows.push({
          label: `${windowLabel(w.windowDurationMins)}${name ? ` · ${name}` : ''}`,
          usedPercent: w.usedPercent,
          resets: w.resetsAt ? new Date(w.resetsAt * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null,
        });
      }
    }
    return { plan: r.rateLimits?.planType ?? null, windows, reached: r.rateLimits?.rateLimitReachedType ?? null };
  } finally {
    rpc.close();
  }
}

const CURSOR_CLI = path.join(HOME, '.config/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent');
const DASHBOARD = 'https://cursor.com/dashboard?tab=usage';

/**
 * Run the Cursor CLI's interactive `/usage` in a hidden terminal and read the screen. No model call:
 * it only shows the plan's usage. The CLI uses its own login; fanout never touches tokens.
 */
async function cursorUsageScreen() {
  const cwd = path.join(HOME, '.config/fanout/cursor-usage');
  fs.mkdirSync(cwd, { recursive: true });
  const screen = new Screen(110, 45);
  const child = spawn('script', ['-qfec', `stty cols 110 rows 45; exec '${CURSOR_CLI}' --trust`, '/dev/null'], {
    cwd,
    env: { ...process.env, TERM: 'xterm-256color' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdout.on('data', (d) => screen.write(d.toString('utf8')));
  try {
    await waitFor(() => /Cursor Agent/.test(screen.text()), { timeout: 20_000, interval: 300, label: 'Cursor CLI to start' });
    if (/log ?in|sign ?in/i.test(screen.text()) && !/Tip:/.test(screen.text())) throw new Error('Cursor CLI is not logged in');
    await sleep(1_500);
    child.stdin.write('/usage');
    await sleep(1_000);
    child.stdin.write('\r');
    return await waitFor(
      () => {
        const t = screen.text();
        if (/Failed to load usage data/.test(t)) throw new Error('Cursor CLI: failed to load usage data');
        return /Resets/.test(t) && /used|Disabled/.test(t) ? t : null;
      },
      { timeout: 20_000, interval: 300, label: 'Cursor usage screen' },
    );
  } finally {
    child.stdin.write('\x1b');
    child.stdin.write('\x03\x03');
    setTimeout(() => child.kill('SIGKILL'), 500).unref();
  }
}

/** "Included   1% used" rows → windows; "Usage • Pro+ … Resets Nov 26" → plan + reset date. */
export function parseCursorUsage(text) {
  const head = /Usage\s*•\s*(.+?)\s{2,}Resets\s+(.+)$/m.exec(text);
  const windows = [];
  for (const m of text.matchAll(/^\s*(Included|Auto|API|On-Demand)\s+(\d+(?:\.\d+)?)% used/gm)) {
    windows.push({ label: m[1] === 'Included' ? '本月 · 包含额度' : `本月 · ${m[1]}`, usedPercent: Number(m[2]), resets: head?.[2]?.trim() ?? null });
  }
  const onDemand = /^\s*On-Demand\s+(\S.*?)\s{2,}/m.exec(text)?.[1] ?? null;
  return { plan: head?.[1]?.trim() ?? null, windows, onDemand };
}

async function cursorQuota() {
  try {
    const usage = parseCursorUsage(await cursorUsageScreen());
    if (usage.windows.length) return { ...usage, link: DASHBOARD };
  } catch {
    // fall through to the plan type only
  }
  // A plan name like "pro" — read this one key only; the other cursorAuth/* entries are credentials.
  const db = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');
  const [row] = await sqliteQuery(db, "SELECT value FROM ItemTable WHERE key = 'cursorAuth/stripeMembershipType'");
  const plan = /^[a-z_]{2,30}$/i.test(row?.value ?? '') ? row.value : null;
  return { plan, windows: [], note: '用量读取失败（Cursor CLI 是否已登录？）', link: DASHBOARD };
}

/**
 * Antigravity reports quota per model, but models share pools (all Gemini in one; Claude and GPT-OSS in another):
 * one window per pool that a Roster Agent draws from, named after the vendors in it.
 */
async function antigravityQuota() {
  // not running is a state, not a failure (fanout starts it when it needs it)
  if (!hub()) return { plan: null, windows: [], offline: true, note: 'Antigravity 没开（分发时 fanout 会启动它）' };
  const cat = await models();
  const pools = new Map(); // quota fingerprint → { q, vendors }
  for (const [id, m] of cat) {
    if (!m.quota) continue;
    const k = `${m.quota.remainingFraction}|${m.quota.resetTime}`;
    const pool = pools.get(k) ?? { q: m.quota, vendors: new Set(), used: false };
    pool.vendors.add(vendorOf(id));
    pools.set(k, pool);
  }
  for (const a of loadRoster().agents.filter((x) => x.host === 'antigravity')) {
    const id = ['xhigh', 'high', 'medium', 'low'].map((l) => `${a.model}-${l}`).find((k) => cat.has(k)) ?? a.model;
    const q = cat.get(id)?.quota;
    if (q) pools.get(`${q.remainingFraction}|${q.resetTime}`).used = true;
  }
  const windows = [...pools.values()].filter((p) => p.used).map(({ q, vendors }) => ({
    label: [...vendors].join(' / '),
    usedPercent: Math.round((1 - (q.remainingFraction ?? 1)) * 100),
    resets: q.resetTime ? new Date(q.resetTime).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null,
  }));
  return { plan: null, windows };
}

const vendorOf = (id) => (/^gemini/.test(id) ? 'Gemini' : /^claude/.test(id) ? 'Claude' : /^gpt/.test(id) ? 'GPT-OSS' : id.split('-')[0]);

let cache = null;
let cachedAt = 0;
let inflight = null;

/** { claude, codex, cursor, antigravity, at } — each host either { plan, windows: [{ label, usedPercent, resets }] } or { error }. */
export async function readQuota({ maxAgeMs = 60_000 } = {}) {
  if (cache && Date.now() - cachedAt < maxAgeMs) return cache;
  inflight ??= (async () => {
    // One retry: the Codex endpoint in particular fails transiently now and then.
    const settle = (read) => read().catch(() => new Promise((r) => setTimeout(r, 2_000)).then(read)).catch((err) => ({ error: err.message }));
    const [claude, codex, cursor, antigravity] = await Promise.all([settle(claudeQuota), settle(codexQuota), settle(cursorQuota), settle(antigravityQuota)]);
    cache = { claude, codex, cursor, antigravity, at: new Date().toISOString() };
    cachedAt = Date.now();
    return cache;
  })().finally(() => (inflight = null));
  return inflight;
}
