// S11: Antigravity's language server. Free by default: it is announced and answers, its model list has the Roster's
// families, and conversations are listed with their workspaces. --send: one cheap conversation in a fresh Workspace
// (write fanout-check.txt + reply with the code), then a follow-up into it; archived afterwards.
import path from 'node:path';
import { annotate, hub, listConversations, models, pickVariant, readConversation, sendMessage, startConversation } from '../src/antigravity-protocol.mjs';
import { run, sleep, waitFor } from '../src/lib.mjs';
import { loadRoster } from '../src/task.mjs';
import { SEND, followUpCheck, spike, writeCheck } from './_util.mjs';

const s = spike('s11');
const version = /antigravity\s+(\S+)/.exec((await run('snap', ['list', 'antigravity'])).stdout)?.[1];
s.note('version', version);
const h = hub();
if (!s.check('language-server', Boolean(h), h ? `lsVersion ${h.lsVersion}, port ${h.httpPort}` : 'open Antigravity once')) {
  s.done();
  process.exit(1);
}
const cat = await models();
s.check('models', cat.size > 0, `${cat.size} models`);
for (const a of loadRoster().agents.filter((x) => x.host === 'antigravity')) {
  const id = pickVariant([...cat.keys()], a.model, 'max');
  s.check(`roster-${a.id}`, Boolean(id), id ? `${a.model} → ${id} (${cat.get(id).displayName})` : `${a.model} not offered`);
}
const list = await listConversations();
s.check('list-conversations', Array.isArray(list), `${list.length} conversations`);
if (!SEND) {
  s.note('skipped', 'no conversation started (run with --send for the full check)');
  s.done();
  process.exit();
}

const ws = s.workspace();
const model = cat.get(pickVariant([...cat.keys()], 'gemini-3.1-flash-lite', 'low'))?.model ?? 'MODEL_PLACEHOLDER_M50';
const first = writeCheck();
const id = await startConversation({ workspace: ws, text: first.prompt, model, title: `fanout-check ${path.basename(path.dirname(ws))}` });
s.note('conversation', id);
const idle = () => readConversation(id).then((c) => (c.status === 'idle' && c.lastEndAt > c.lastPromptAt ? c : null));
let c = await waitFor(idle, { timeout: 120_000, interval: 2_000, label: 'first answer' }).catch(() => null);
s.check('replied', first.replied(c?.turns.at(-1)?.answer), JSON.stringify(c?.turns.at(-1)?.answer ?? '').slice(0, 80));
s.check('file-written', first.written(ws));
const second = followUpCheck();
await sendMessage({ id, text: second.prompt, model });
await sleep(2_000);
c = await waitFor(async () => ((await idle())?.turns.length === 2 ? readConversation(id) : null), { timeout: 120_000, interval: 2_000, label: 'follow-up answer' }).catch(() => null);
s.check('follow-up', second.replied(c?.turns.at(-1)?.answer) && second.written(ws), JSON.stringify(c?.turns.at(-1)?.answer ?? '').slice(0, 80));
s.note('usage', c?.usage);
await annotate([id], { archived: true });
s.done();
