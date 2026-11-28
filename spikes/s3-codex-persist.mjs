// S3 (no model call): does a thread created by our own app-server persist before its first turn?
// If yes, the desktop can open it and run turn 1 itself (Route `live`); if not, only `headless` works.
import fs from 'node:fs';
import { sleep, sqliteQuery, waitFor } from '../src/lib.mjs';
import { STATE_DB, startAppServer, startThread } from '../src/codex-protocol.mjs';
import { spike } from './_util.mjs';

const s = spike('s3');
const ws = s.workspace();
s.note('workspace', ws);

const { rpc } = await startAppServer({ cwd: ws, onLog: (t) => s.note('serverLog', t) });
const res = await startThread(rpc, {
  cwd: ws,
  model: 'gpt-6-astra',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
  sandbox: 'workspace-write',
});
const T = res.thread.id;
s.note('thread', { id: T, path: res.thread.path, source: res.thread.source, originator: res.thread.originator });
s.note('resolved', { model: res.model, reasoningEffort: res.reasoningEffort, sandbox: res.sandbox, approvalsReviewer: res.approvalsReviewer });

const row = () => sqliteQuery(STATE_DB, 'SELECT id, rollout_path, source, cwd FROM threads WHERE id = ?', [T]).then((r) => r[0]);
const inDb = await waitFor(row, { timeout: 5_000, label: 'threads row' }).catch(() => null);
const rolloutBefore = Boolean(res.thread.path && fs.existsSync(res.thread.path));
s.check('row-before-exit', Boolean(inDb), inDb ? `source=${inDb.source}` : 'no threads row');
s.check('rollout-before-exit', rolloutBefore, res.thread.path ?? '(no path)');

rpc.close();
await sleep(4_000);
const after = await row();
s.check('row-after-exit', Boolean(after));
s.check('rollout-after-exit', Boolean(res.thread.path && fs.existsSync(res.thread.path)));
s.done();
console.log(`THREAD ${T} ${ws}`);
