// S4: Route `headless` — our app-server runs turn 1 with model + effort, then Handoff opens it in the Codex desktop.
import path from 'node:path';
import { HOME, openUrl, readJson, readJsonlTail, sleep, sqliteQuery, waitFor } from '../src/lib.mjs';
import { STATE_DB, runTurn, startAppServer, startThread, trustWorkspace } from '../src/codex-protocol.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { SEND, spike, writeCheck } from './_util.mjs';

const s = spike('s4');
if (!SEND) {
  // Free: our own app-server starts and resolves the model; a thread with no turn is never written (spike S3), so
  // nothing shows up in the desktop. Trusting the folder and creating a Project are skipped (they would leave traces).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-s4-'));
  const { rpc } = await startAppServer({ cwd: tmp });
  s.check('app-server', true, 'initialize ok');
  const started = await startThread(rpc, { cwd: tmp, model: 'gpt-6-astra', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
  s.check('thread-start', started.model === 'gpt-6-astra', `model=${started.model} effort=${started.reasoningEffort}`);
  rpc.close();
  await sleep(1_000);
  const [row] = await sqliteQuery(STATE_DB, 'SELECT id FROM threads WHERE id = ?', [started.thread.id]);
  s.check('left-no-thread', !row, 'the unused thread was not persisted');
  fs.rmSync(tmp, { recursive: true, force: true });
  s.note('skipped', 'no turn, no Project, no desktop handoff (run with --send for the full check)');
  s.done();
  process.exit();
}
const ws = s.workspace();
const check = writeCheck();
s.note('workspace', ws);

const log = [];
const { rpc, child } = await startAppServer({ cwd: ws, onLog: (t) => log.push(t) });
const appServerPid = child.pid;
const trusted = await trustWorkspace(rpc, ws).then(() => true, (err) => err.message);
s.check('trust-workspace', trusted === true, trusted === true ? 'config/batchWrite ok' : trusted);

// Register the Workspace as a desktop Project *before* the thread exists. Creating a Project marks
// already-existing threads in that folder as "projectless", so the order matters.
const globalState = path.join(HOME, '.codex/.codex-global-state.json');
const projectFor = () =>
  Object.values(readJson(globalState, {})['local-projects'] ?? {}).find((p) => p.rootPaths?.includes(ws));
await openUrl(`codex://new?path=${encodeURIComponent(ws)}`);
const project = await waitFor(projectFor, { timeout: 20_000, label: 'desktop project' }).catch(() => null);
s.check('project-created', Boolean(project), project ? `${project.id} (no consent dialog)` : 'consent dialog shown?');
const started = await startThread(rpc, {
  cwd: ws,
  model: 'gpt-6-astra',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
  sandbox: 'workspace-write',
});
const T = started.thread.id;
s.note('thread', T);

let reply = '';
const t0 = Date.now();
const turn = await runTurn(rpc, {
  threadId: T,
  text: check.prompt,
  effort: 'low',
  onEvent: (msg) => {
    if (msg.method === 'item/agentMessage/delta') reply += msg.params.delta ?? '';
    else if (!msg.method.includes('delta')) log.push(msg.method);
  },
});
s.note('turn', { status: turn.status, error: turn.error?.message, ms: Date.now() - t0 });
s.note('events', [...new Set(log)]);
s.check('turn-completed', turn.status === 'completed' && check.replied(reply), `reply=${JSON.stringify(reply.slice(0, 80))}`);
s.check('file-written', check.written(ws), 'fanout-check.txt in the Workspace');
rpc.close();
await sleep(2_000);

const [row] = await sqliteQuery(STATE_DB, 'SELECT rollout_path, source, model, reasoning_effort FROM threads WHERE id = ?', [T]);
s.check('persisted', Boolean(row), row ? `source=${row.source} model=${row.model} effort=${row.reasoning_effort}` : '');
const events = readJsonlTail(row?.rollout_path ?? '').map((r) => r.payload?.type ?? r.type);
s.note('rolloutEventTypes', [...new Set(events)]);

await sleep(2_000);
await openUrl(`codex://threads/${T}`);
// Evidence the desktop opened it: its own app-server (not ours) logs a thread/resume for T.
const ourPid = String(appServerPid);
const resumed = await waitFor(
  async () => {
    const rows = await sqliteQuery(
      path.join(HOME, '.codex/logs_2.sqlite'),
      "SELECT DISTINCT process_uuid FROM logs WHERE thread_id = ? AND feedback_log_body LIKE '%thread/resume%'",
      [T],
    );
    return rows.find((r) => !r.process_uuid.startsWith(`pid:${ourPid}:`));
  },
  { timeout: 30_000, interval: 1_000, label: 'desktop thread/resume' },
).catch(() => null);
s.check('desktop-opened', Boolean(resumed), resumed?.process_uuid ?? '');
s.done();
console.log(`THREAD ${T} ${ws}`);
