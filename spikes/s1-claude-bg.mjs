// S1: `claude --bg` starts a background Session with model/effort, we can follow it, and `claude stop` ends it cleanly.
// Leaves the stopped Session in place so S2 can import it: prints its id on the last line.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, claudeSlug, isAlive, randomUUID, readJson, readJsonlTail, run, sleep, waitFor } from '../src/lib.mjs';
import { SEND, spike, writeCheck } from './_util.mjs';
import { resolveClaudeBin } from '../src/claude-cli.mjs';
import { allowEditsInPlace } from '../src/hosts/claude.mjs';

const s = spike('s1');
const { bin, version } = await resolveClaudeBin('claude');
if (!SEND) {
  // Free: the CLI is logged in and still has what the bg Route uses; no Session is started.
  const auth = JSON.parse((await run(bin, ['auth', 'status'])).stdout || '{}');
  s.check('logged-in', auth.loggedIn === true, `authMethod=${auth.authMethod} — run: claude auth login`);
  const help = (await run(bin, ['--help'])).stdout;
  s.check('bg-flags', /--bg\b/.test(help) && /--resume/.test(help) && /\bstop\b/.test(help) && /\bagents\b/.test(help), `${version.join('.')}: --bg, --resume, stop, agents`);
  const agents = await run(bin, ['agents', '--json', '--all'], { timeout: 20_000 });
  let list = null;
  try {
    list = JSON.parse(agents.stdout);
  } catch {}
  s.check('agents-json', Array.isArray(list), Array.isArray(list) ? `${list.length} sessions listed` : agents.stdout.slice(0, 120));
  s.note('skipped', 'no background turn (run with --send for the full check)');
  s.done();
  process.exit();
}
const ws = s.workspace();
const check = writeCheck();
allowEditsInPlace(ws); // as fanout does for every Claude Workspace (the empty ~/.git would block the write)
let U = randomUUID();
s.note('workspace', ws);
s.note('bin', `${bin} (${version.join('.')})`);
s.note('sessionId', U);

const sessionsDir = path.join(HOME, '.claude/sessions');
const findSessionFile = () =>
  fs
    .readdirSync(sessionsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: path.join(sessionsDir, f), data: readJson(path.join(sessionsDir, f), {}) }))
    .find(({ data }) => data.sessionId === U && isAlive(data.pid));

const auth = JSON.parse((await run(bin, ['auth', 'status'])).stdout || '{}');
if (!s.check('logged-in', auth.loggedIn === true, `authMethod=${auth.authMethod} — run: claude auth login`)) {
  s.done();
  process.exit(1);
}

const t0 = Date.now();
// --bg assigns its own session id (it ignores --session-id); the short id is its first 8 hex chars.
const started = await run(
  bin,
  ['--bg', '--model', 'claude-opus-5-5', '--effort', 'low', '--permission-mode', 'auto', '-n', 'fanout-check', '--', check.prompt],
  { cwd: ws, timeout: 30_000 },
);
s.note('bgStdout', started.stdout.trim());
s.note('bgStderr', started.stderr.trim().slice(0, 500));
s.check('bg-exits', started.code === 0, `exit ${started.code} in ${Date.now() - t0} ms`);

const agents = await run(bin, ['agents', '--json', '--cwd', ws], { timeout: 20_000 });
let listed = [];
try {
  listed = JSON.parse(agents.stdout);
} catch {
  s.note('agentsJsonRaw', agents.stdout.slice(0, 500));
}
s.note('agentsJson', listed);
const bgId = /backgrounded\s*·\s*([0-9a-f]{6,})/.exec(started.stdout)?.[1];
const entry = Array.isArray(listed) ? listed.find((a) => a.id === bgId) : undefined;
U = entry?.sessionId ?? U;
s.note('bgId', bgId);
s.note('sessionId', U);
s.check('listed', Boolean(entry), `state=${entry?.state} status=${entry?.status}`);

let sessionFile;
try {
  sessionFile = await waitFor(findSessionFile, { timeout: 30_000, label: 'sessions file' });
  s.check('registered', true, `${path.basename(sessionFile.file)} kind=${sessionFile.data.kind} entrypoint=${sessionFile.data.entrypoint}`);
} catch (err) {
  s.check('registered', false, err.message);
}

const transcript = path.join(HOME, '.claude/projects', claudeSlug(ws), `${U}.jsonl`);
const statuses = [];
const replied = () =>
  readJsonlTail(transcript).some(
    (r) => r.type === 'assistant' && check.replied((r.message?.content ?? []).filter?.((c) => c.type === 'text').map((c) => c.text).join(' ')),
  );
let gotReply = false;
for (let i = 0; i < 120; i++) {
  const current = findSessionFile()?.data.status ?? '(no file)';
  if (statuses.at(-1) !== current) statuses.push(current);
  if (replied()) {
    gotReply = true;
    if (current === 'idle') break;
  }
  await sleep(1_000);
}
s.note('statusSequence', statuses);
s.check('first-status-not-waiting', statuses[0] !== 'waiting', 'no trust prompt blocking a new folder');
s.check('replied', gotReply, transcript);
s.check('file-written', check.written(ws), 'fanout-check.txt in the Workspace');
const last = readJsonlTail(transcript).filter((r) => r.type === 'assistant').at(-1);
s.note('lastAssistant', { stop_reason: last?.message?.stop_reason, model: last?.message?.model });

const stopped = await run(bin, ['stop', bgId], { timeout: 20_000 });
s.note('stopOutput', `${stopped.stdout}${stopped.stderr}`.trim().slice(0, 300));
let gone = false;
try {
  gone = await waitFor(() => !findSessionFile(), { timeout: 15_000, label: 'sessions file removal' });
} catch {}
s.check('stop', stopped.code === 0 && gone, `exit ${stopped.code}`);
s.check('transcript-intact', replied());
s.done();
console.log(`SESSION ${U} ${ws}`);
