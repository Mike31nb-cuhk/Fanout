// S10: send a follow-up into an existing Cursor agent session: open it by deep link, find out how the glass
// window marks the open session, paste + send over DevTools, and check the new turn lands in the same composer.
// Usage: node spikes/s10-cursor-followup.mjs <composerId>   (an existing Cursor agent session)
import path from 'node:path';
import { SELECTORS, connectGlass, devtoolsPort, dom, sameText } from '../src/cursor-cdp.mjs';
import { HOME, run, sleep, sqliteQuery, waitFor } from '../src/lib.mjs';
import { SEND, args, followUpCheck, spike } from './_util.mjs';

const s = spike('s10');
const composerId = args[0];
if (!composerId) throw new Error('usage: node spikes/s10-cursor-followup.mjs <composerId>');
const TEXT = followUpCheck().prompt;
const STATE_DB = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');

async function composer() {
  const [kv] = await sqliteQuery(STATE_DB, 'SELECT value FROM cursorDiskKV WHERE key = ?', [`composerData:${composerId}`]);
  const data = kv ? JSON.parse(kv.value) : null;
  const headers = data?.fullConversationHeadersOnly ?? [];
  return { data, users: headers.filter((h) => h.type === 1).length, ais: headers.filter((h) => h.type === 2).length, status: data?.status };
}

// Where does the page mention the composer id? (attributes only; no conversation text is read)
const marks = (cdp) =>
  cdp.evaluate(`(() => {
    const id = ${JSON.stringify(composerId)};
    const hits = [];
    for (const el of document.querySelectorAll('*')) {
      for (const a of el.attributes) if (a.value.includes(id)) hits.push({ tag: el.tagName.toLowerCase(), attr: a.name, value: a.value.slice(0, 100), visible: el.offsetParent !== null, selected: el.getAttribute('aria-selected') ?? el.getAttribute('aria-current') ?? null });
      if (hits.length >= 12) break;
    }
    return { href: location.href.slice(0, 160), hits };
  })()`);

const port = await devtoolsPort();
if (!s.check('devtools-port', Boolean(port))) process.exit(1);
const { cdp } = await connectGlass(port);
const before = await composer();
s.note('before', { users: before.users, ais: before.ais, status: before.status, model: before.data?.modelConfig?.modelName });
s.note('marksBefore', await marks(cdp));

await run('gio', ['open', `cursor://anysphere.cursor-deeplink/agent?id=${composerId}`], { timeout: 15_000 });
const shown = await waitFor(() => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.openSession(composerId))})].some((e) => e.offsetParent !== null)`), { timeout: 15_000, interval: 300, label: 'session view' }).catch(() => false);
s.check('session-open', shown);
s.note('marksAfterOpen', await marks(cdp));
const state = await dom.composerState(cdp);
s.note('composerState', state);
s.check('input-empty', state.hasInput && (state.text ?? '').trim() === '', `text=${JSON.stringify(state.text)}`);

if (!SEND) {
  s.note('skipped', 'nothing pasted or sent (run with --send for the full check)');
  cdp.close();
  s.done();
  process.exit();
}
await dom.pasteText(cdp, TEXT);
await sleep(300);
const filled = await dom.composerState(cdp);
s.check('pasted', sameText(filled.text, TEXT), `text=${JSON.stringify(filled.text)}`);
s.check('sent', await dom.clickSend(cdp));
await waitFor(async () => ((await dom.composerState(cdp)).text ?? '').trim() === '', { timeout: 15_000, interval: 300, label: 'composer to clear' }).catch(() => null);

const landed = await waitFor(async () => ((await composer()).users > before.users ? composer() : null), { timeout: 30_000, interval: 1_000, label: 'new user bubble' }).catch(() => null);
s.check('same-composer', Boolean(landed), `user bubbles ${before.users} → ${landed?.users}`);
const answered = await waitFor(async () => {
  const c = await composer();
  return c.ais > before.ais && c.status !== 'generating' && !(c.data?.generatingBubbleIds?.length) ? c : null;
}, { timeout: 180_000, interval: 2_000, label: 'answer' }).catch(() => null);
s.check('answered', Boolean(answered), `ai bubbles ${before.ais} → ${answered?.ais}, status ${answered?.status}`);
cdp.close();
s.done();
