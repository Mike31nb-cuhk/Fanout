// S6 (free): attach to Cursor's glass window over CDP; `cursor <ws>` must give an empty draft bound to <ws>.
import path from 'node:path';
import { run, sleep } from '../src/lib.mjs';
import { connectGlass, devtoolsPort, dom, waitForEmptyComposer } from '../src/cursor-cdp.mjs';
import { spike } from './_util.mjs';

const s = spike('s6');
const port = await devtoolsPort();
if (!s.check('devtools-port', Boolean(port), port ? `port ${port}` : 'restart Cursor from the fanout launcher')) {
  s.done();
  process.exit(1);
}
const { cdp, info } = await connectGlass(port);
s.check('glass-window', info.glass, `${info.title} ${info.href.split('/').slice(-2).join('/')}`);
const before = await dom.composerState(cdp);
s.note('before', { ...before, text: before.text?.slice(0, 40) });

const ws = s.workspace();
s.note('workspace', ws);
const opened = await run('cursor', [ws], { timeout: 20_000 });
s.check('cursor-cli', opened.code === 0, `${opened.stdout}${opened.stderr}`.trim().slice(0, 200));

let state = null;
try {
  await sleep(1_000);
  state = await waitForEmptyComposer(cdp, 20_000);
} catch (err) {
  s.note('waitError', err.message);
}
s.note('after', state);
s.check('empty-draft', Boolean(state));
s.check('bound-to-workspace', state?.folder === path.basename(ws), `folder button shows ${state?.folder}`);
s.check('controls', Boolean(state?.model && state?.submit), `model="${state?.model}" submit="${state?.submit}"`);
cdp.close();
s.done();
