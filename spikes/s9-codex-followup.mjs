// S9: send a follow-up into an existing Codex thread through the desktop's IPC: find the window that owns the
// thread (opening it via codex://threads/ if none does), ask it to start a turn, and watch the rollout.
// Usage: node spikes/s9-codex-followup.mjs [threadId]   (default: the thread S4 left behind)
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DB } from '../src/codex-protocol.mjs';
import { connectIpc, findThreadOwner, startFollowerTurn } from '../src/codex-ipc.mjs';
import { openUrl, readJson, readJsonlTail, sleep, sqliteQuery, waitFor } from '../src/lib.mjs';
import { SEND, args, followUpCheck, spike } from './_util.mjs';

const s = spike('s9');
if (!SEND) {
  // Free: the desktop's IPC router accepts us and answers owner discovery for a thread it has open (with the protocol
  // version fanout sends); no turn is started.
  const ipc = await connectIpc();
  s.check('ipc-initialize', Boolean(ipc.clientId), `clientId ${ipc.clientId}`);
  const recent = await sqliteQuery(STATE_DB, 'SELECT id FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT 20');
  let owned = null;
  for (const { id } of recent) if ((owned = (await findThreadOwner(ipc, id)) && id)) break;
  s.check('owner-discovery', true, owned ? `a desktop window owns thread ${owned}` : 'no open thread among the 20 most recent (protocol not exercised)');
  ipc.close();
  s.note('skipped', 'no follow-up turn (run with --send after s4 --send for the full check)');
  s.done();
  process.exit();
}
const s4 = readJson(path.join(import.meta.dirname, 'out/s4.json'), { notes: {} });
const threadId = args[0] ?? s4.notes.thread;
const [row] = await sqliteQuery(STATE_DB, 'SELECT rollout_path, cwd FROM threads WHERE id = ?', [threadId]);
if (!s.check('thread-known', Boolean(row), `thread ${threadId} (run s4 first)`)) process.exit(1);
const rollout = row.rollout_path;
const check = followUpCheck();
const TEXT = check.prompt;

const events = () => readJsonlTail(rollout, 4 * 1024 * 1024).filter((r) => r.type === 'event_msg').map((r) => r.payload?.type);
const count = (type) => events().filter((t) => t === type).length;

const ipc = await connectIpc();
s.check('ipc-initialize', Boolean(ipc.clientId), `clientId ${ipc.clientId}`);
let owner = await findThreadOwner(ipc, threadId);
s.note('ownerBeforeOpen', owner ?? 'none');
if (!owner) {
  await openUrl(`codex://threads/${threadId}`);
  owner = await waitFor(() => findThreadOwner(ipc, threadId), { timeout: 30_000, interval: 1_000, label: 'thread owner' }).catch(() => null);
}
if (!s.check('owner-found', Boolean(owner), `owner ${owner}`)) process.exit(1);

const completedBefore = count('task_complete');
const result = await startFollowerTurn(ipc, { owner, threadId, text: TEXT, effort: 'low' }).catch((err) => ({ error: err.message }));
s.check('start-turn-accepted', !result?.error, JSON.stringify(result).slice(0, 300));

const started = await waitFor(() => count('task_started') > 0 && events().lastIndexOf('task_started') > events().lastIndexOf('task_complete'), { timeout: 30_000, interval: 1_000, label: 'task_started' }).catch(() => false);
s.check('turn-started-in-rollout', started);
const done = await waitFor(() => count('task_complete') > completedBefore, { timeout: 180_000, interval: 2_000, label: 'task_complete' }).catch(() => false);
s.check('turn-completed', done);
const records = readJsonlTail(rollout, 4 * 1024 * 1024);
const userTexts = records.filter((r) => r.type === 'response_item' && r.payload?.type === 'message' && r.payload.role === 'user').map((r) => (r.payload.content ?? []).map((c) => c.text ?? '').join(''));
s.check('prompt-in-same-thread', userTexts.some((t) => t.includes(check.nonce)), `${userTexts.length} user messages in the rollout`);
const last = records.filter((r) => r.type === 'event_msg' && r.payload?.type === 'task_complete').at(-1)?.payload?.last_agent_message;
s.check('answer', check.replied(last), `last_agent_message: ${String(last).slice(0, 80)}`);
s.check('file-appended', check.written(row.cwd), 'second code appended to fanout-check.txt');
s.note('rolloutSize', fs.statSync(rollout).size);
ipc.close();
await sleep(100);
s.done();
