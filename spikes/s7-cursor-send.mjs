// S7+S8: in a fresh draft bound to <ws>, pick the model by testid, paste the Query, send, and find the Session on disk.
import path from 'node:path';
import { HOME, cursorWorkspaceId, readJsonlTail, run, sleep, sqliteQuery, waitFor } from '../src/lib.mjs';
import { connectGlass, devtoolsPort, dom, sameText, selectModel, waitForEmptyComposer } from '../src/cursor-cdp.mjs';
import { SEND, args, spike, writeCheck } from './_util.mjs';

const s = spike('s7');
const MODEL_ID = args[0] ?? 'glm-5p3';
const LABEL = args[1] ?? 'GLM 5.3 Max';
const check = writeCheck();
const QUERY = `${check.prompt}\n\n（下面的代码块只用来检查粘贴后格式不变）\n\n\`\`\`\nfence check\n\`\`\``;

const port = await devtoolsPort();
if (!s.check('devtools-port', Boolean(port))) process.exit(1);
const { cdp } = await connectGlass(port);
const ws = s.workspace();
s.note('workspace', ws);

await run('cursor', [ws], { timeout: 20_000 });
await sleep(1_000);
const draft = await waitForEmptyComposer(cdp, 20_000).catch(() => null);
s.check('draft-bound', draft?.folder === path.basename(ws), `folder=${draft?.folder} model=${draft?.model}`);

const { picked, state } = await selectModel(cdp, MODEL_ID);
s.check('model-selected', state.model === LABEL, `picked "${picked}", button shows "${state.model}"`);
s.check('still-bound', state.folder === path.basename(ws), `folder=${state.folder}`);

await dom.pasteText(cdp, QUERY);
await sleep(300);
const filled = await dom.composerState(cdp);
s.note('editorText', filled.text);
s.check('paste-exact', sameText(filled.text, QUERY), `submit="${filled.submit}"`);

if (!SEND) {
  // Free: the Send button became active; empty the box instead of pressing it (the draft stays empty).
  s.check('send-ready', filled.submit === 'Send message', `submit="${filled.submit}"`);
  await dom.focusInput(cdp);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await sleep(300);
  s.check('emptied', ((await dom.composerState(cdp)).text ?? '').trim() === '');
  s.note('skipped', 'not sent (run with --send for the full check)');
  cdp.close();
  s.done();
  process.exit();
}
const sent = await dom.clickSend(cdp);
s.check('send-clicked', sent);
const cleared = await waitFor(async () => {
  const st = await dom.composerState(cdp);
  return !st.hasInput || (st.text ?? '').trim() === '' ? true : null;
}, { timeout: 10_000, interval: 300, label: 'composer cleared' }).catch(() => false);
s.check('composer-cleared', cleared);

const wsId = cursorWorkspaceId(ws);
const stateDb = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');
const cols = (await sqliteQuery(stateDb, 'PRAGMA table_info(composerHeaders)')).map((c) => c.name);
s.note('composerHeadersColumns', cols);
const header = await waitFor(
  async () => (await sqliteQuery(stateDb, 'SELECT * FROM composerHeaders WHERE workspaceId = ?', [wsId]))[0],
  { timeout: 20_000, interval: 1_000, label: 'composerHeaders row' },
).catch(() => null);
const composerId = header?.composerId ?? header?.id;
s.check('session-recorded', Boolean(composerId), `workspaceId=${wsId} composer=${composerId}`);

if (composerId) {
  const [kv] = await sqliteQuery(stateDb, "SELECT value FROM cursorDiskKV WHERE key = ?", [`composerData:${composerId}`]);
  const data = kv ? JSON.parse(kv.value) : {};
  s.note('composerData', { modelName: data.modelConfig?.modelName, params: data.modelConfig?.parameters ?? data.modelConfig?.params, unifiedMode: data.unifiedMode, status: data.status });
  s.check('model-recorded', data.modelConfig?.modelName === MODEL_ID, `modelName=${data.modelConfig?.modelName}`);
  const transcript = await waitFor(async () => {
    const r = await run('bash', ['-c', `ls ~/.cursor/projects/*/agent-transcripts/${composerId}/${composerId}.jsonl 2>/dev/null | head -1`]);
    const file = r.stdout.trim();
    if (!file) return null;
    const recs = readJsonlTail(file);
    return recs.some((x) => x.type === 'turn_ended') ? { file, last: recs.at(-1) } : null;
  }, { timeout: 180_000, interval: 3_000, label: 'turn_ended' }).catch(() => null);
  s.note('transcript', transcript?.file);
  s.check('turn-ended', Boolean(transcript), JSON.stringify(transcript?.last ?? {}).slice(0, 160));
}
cdp.close();
s.done();
