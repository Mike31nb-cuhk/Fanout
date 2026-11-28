// fanout clean: find the Sessions whose Workspace lies under some folders (by default the spikes' test folder) in all
// three Host apps, and archive them so they stop cluttering the apps' sidebars.
//   Codex  — app-server `thread/archive` (or `thread/delete` with --delete, permanent).
//   Cursor — opens each session and presses its own Archive shortcut (Ctrl+Shift+E); Cursor has no delete.
//   Antigravity — `archived` annotation through its language server (it has a delete too: --delete).
//   Claude — the desktop offers no outside way to archive or delete: listed, to archive by hand (or by a Claude
//            session in the desktop, which has tools for it).
import fs from 'node:fs';
import path from 'node:path';
import { annotate, call as agyCall, deleteProject, findProject, hub as agyHub, listConversations } from './antigravity-protocol.mjs';
import { CODEX_BIN, STATE_DB, startAppServer } from './codex-protocol.mjs';
import { connectGlass, devtoolsPort, dom } from './cursor-cdp.mjs';
import { CDP_FLAG } from './setup.mjs';
import { HOME, cursorWorkspaceId, readJson, run, sleep, spawnDetached, sqliteQuery, waitFor } from './lib.mjs';

export const SPIKES_ROOT = path.join(HOME, 'Projects/_fanout-spikes');
const CLAUDE_INDEX = path.join(HOME, '.config/Claude/claude-code-sessions');
const CURSOR_DB = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');

const within = (roots) => (p) => typeof p === 'string' && roots.some((r) => p === r || p.startsWith(`${r}/`));

/** Every folder under the roots that could be a Workspace (Cursor keys sessions by folder id, not path). */
function folders(roots, depth = 3) {
  const out = [];
  const walk = (dir, d) => {
    out.push(dir);
    if (d >= depth) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.') && !['_inputs', 'answers', 'node_modules'].includes(e.name)) walk(path.join(dir, e.name), d + 1);
    }
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, 0);
  return out;
}

/** { claude, codex, cursor }: the not-yet-archived Sessions in folders under `roots`. Read-only. */
export async function findSessions(roots) {
  const inside = within(roots.map((r) => path.resolve(r)));
  const claude = [];
  for (const acct of fs.existsSync(CLAUDE_INDEX) ? fs.readdirSync(CLAUDE_INDEX) : []) {
    const acctDir = path.join(CLAUDE_INDEX, acct);
    if (!fs.statSync(acctDir).isDirectory()) continue;
    for (const org of fs.readdirSync(acctDir)) {
      const dir = path.join(acctDir, org);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('local_')) continue;
        const e = readJson(path.join(dir, f), {});
        if (!e.isArchived && (inside(e.cwd) || inside(e.originCwd))) claude.push({ id: e.sessionId, title: e.title ?? '', cwd: e.cwd });
      }
    }
  }
  const codex = (await sqliteQuery(STATE_DB, 'SELECT id, title, cwd FROM threads WHERE archived = 0')).filter((t) => inside(t.cwd)).map((t) => ({ id: t.id, title: (t.title ?? '').split('\n')[0], cwd: t.cwd }));
  const byId = new Map(folders(roots.map((r) => path.resolve(r))).map((d) => [cursorWorkspaceId(d), d]));
  const rows = byId.size
    ? await sqliteQuery(CURSOR_DB, `SELECT composerId, workspaceId FROM composerHeaders WHERE (isSubagent IS NULL OR isSubagent = 0) AND (isArchived IS NULL OR isArchived = 0) AND workspaceId IN (${[...byId.keys()].map(() => '?').join(',')})`, [...byId.keys()])
    : [];
  const cursor = [];
  for (const r of rows) {
    const [kv] = await sqliteQuery(CURSOR_DB, "SELECT json_extract(value, '$.name') AS name FROM cursorDiskKV WHERE key = ?", [`composerData:${r.composerId}`]);
    cursor.push({ id: r.composerId, title: kv?.name ?? '(untitled)', cwd: byId.get(r.workspaceId) });
  }
  const antigravity = agyHub()
    ? (await listConversations()).filter((c) => !c.archived && c.workspaces.some(inside)).map((c) => ({ id: c.id, title: c.title.split('\n')[0], cwd: c.workspaces.find(inside) }))
    : [];
  return { claude, codex, cursor, antigravity };
}

async function archiveCodex(threads, { remove, log }) {
  if (!threads.length) return 0;
  const { rpc } = await startAppServer({ bin: CODEX_BIN, cwd: HOME });
  let n = 0;
  try {
    for (const t of threads) {
      try {
        await rpc.request(remove ? 'thread/delete' : 'thread/archive', { threadId: t.id }, 30_000);
        n++;
      } catch (err) {
        log(`codex ${t.id}: ${err.message}`);
      }
    }
  } finally {
    rpc.close();
  }
  return n;
}

const isArchived = async (id) => (await sqliteQuery(CURSOR_DB, 'SELECT isArchived FROM composerHeaders WHERE composerId = ?', [id]))[0]?.isArchived === 1;

async function archiveCursor(sessions, { log }) {
  if (!sessions.length) return 0;
  let port = await devtoolsPort();
  if (!port) {
    if ((await run('pgrep', ['-x', 'cursor'])).code === 0) throw new Error('Cursor is running without its DevTools port: quit it and reopen it from the app menu');
    spawnDetached('/usr/share/cursor/cursor', [CDP_FLAG]);
    port = await waitFor(devtoolsPort, { timeout: 45_000, interval: 1_000, label: 'Cursor DevTools port' });
  }
  const { cdp } = await waitFor(() => connectGlass(port), { timeout: 45_000, interval: 1_500, label: 'Cursor Agents window' });
  let n = 0;
  try {
    for (const s of sessions) {
      try {
        await run('gio', ['open', `cursor://anysphere.cursor-deeplink/agent?id=${s.id}`], { timeout: 15_000 });
        await waitFor(() => dom.sessionShown(cdp, s.id), { timeout: 20_000, interval: 300, label: 'the session in Cursor' });
        await sleep(400);
        // Cursor's own Archive command (also in the session's right-click menu); never touches another session.
        if (!(await dom.sessionShown(cdp, s.id))) throw new Error('another session was opened meanwhile');
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'E', code: 'KeyE', modifiers: 2 | 8, windowsVirtualKeyCode: 69 });
        await waitFor(() => isArchived(s.id), { timeout: 10_000, interval: 500, label: 'Cursor to archive it' });
        n++;
      } catch (err) {
        log(`cursor ${s.id}: ${err.message}`);
      }
    }
  } finally {
    cdp.close();
  }
  return n;
}

async function archiveAntigravity(list, { remove, log }) {
  if (!list.length) return 0;
  try {
    if (remove) for (const c of list) await agyCall('DeleteCascadeTrajectory', { cascadeId: c.id });
    else await annotate(list.map((c) => c.id), { archived: true });
  } catch (err) {
    log(`antigravity: ${err.message}`);
    return 0;
  }
  // The Tasks' "fanout/<Task>" Projects go too once nothing live is left in them (deleting one keeps its conversations).
  try {
    const gone = new Set([...list.map((c) => c.id), ...(await listConversations()).filter((c) => c.archived).map((c) => c.id)]);
    for (const task of new Set(list.map((c) => path.basename(path.dirname(c.cwd))))) {
      const p = await findProject(`fanout/${task}`);
      if (p && (p.projectConversations?.conversations ?? []).every((c) => gone.has(c.conversationId))) await deleteProject(p.name);
    }
  } catch (err) {
    log(`antigravity projects: ${err.message}`);
  }
  return list.length;
}

/** Archive what findSessions found (Codex can delete instead). Returns how many per app; Claude is never touched. */
export async function cleanSessions(found, { remove = false, log = () => {} } = {}) {
  return {
    codex: await archiveCodex(found.codex, { remove, log }),
    cursor: await archiveCursor(found.cursor, { log }),
    antigravity: await archiveAntigravity(found.antigravity ?? [], { remove, log }),
    claude: 0,
  };
}
