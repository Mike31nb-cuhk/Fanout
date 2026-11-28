// S0 (free): record Host app versions, the Codex app-server schema, and the desktop ipc protocol markers.
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../src/lib.mjs';
import { spike } from './_util.mjs';

const s = spike('s0');
const CODEX = '/usr/lib/chatgpt/resources/codex';

// --- versions
const dpkg = await run('dpkg-query', ['-W', '-f=${Package} ${Version}\\n', 'claude-desktop', 'chatgpt', 'cursor']);
const versions = Object.fromEntries(dpkg.stdout.trim().split('\n').map((l) => l.split(' ')));
versions.claudeCli = (await run('claude', ['--version'])).stdout.trim();
versions.codex = (await run(CODEX, ['--version'])).stdout.trim();
versions.cursorCli = (await run('cursor', ['--version'])).stdout.split('\n')[0];
versions.antigravity = /antigravity\s+(\S+)/.exec((await run('snap', ['list', 'antigravity'])).stdout)?.[1] ?? null;
s.note('versions', versions);
s.check('versions', versions['claude-desktop'] && versions.chatgpt && versions.cursor && versions.claudeCli);

// --- Codex app-server schema
const schemaDir = path.join(import.meta.dirname, 'out/codex-schema');
fs.rmSync(schemaDir, { recursive: true, force: true });
const gen = await run(CODEX, ['app-server', 'generate-json-schema', '--out', schemaDir], { timeout: 60_000 });
const clientRequest = JSON.parse(fs.readFileSync(path.join(schemaDir, 'ClientRequest.json'), 'utf8'));
const defs = clientRequest.definitions ?? {};
const methods = (clientRequest.oneOf ?? []).map((v) => v.properties?.method?.enum?.[0]).filter(Boolean);
const envelope = JSON.parse(fs.readFileSync(path.join(schemaDir, 'JSONRPCRequest.json'), 'utf8'));
s.note('envelopeFields', Object.keys(envelope.properties ?? {}));
s.note('threadStartFields', Object.keys(defs.ThreadStartParams?.properties ?? {}));
s.note('turnStartFields', Object.keys(defs.TurnStartParams?.properties ?? {}));
s.note('approvalPolicy', defs.AskForApproval?.oneOf?.[0]?.enum);
s.note('approvalsReviewer', defs.ApprovalsReviewer?.enum);
s.note('sandbox', defs.SandboxMode?.enum);
const serverRequests = JSON.parse(fs.readFileSync(path.join(schemaDir, 'ServerRequest.json'), 'utf8'));
s.note('serverRequests', (serverRequests.oneOf ?? []).map((v) => v.properties?.method?.enum?.[0]));
s.check(
  'codex-schema',
  gen.code === 0 && ['initialize', 'thread/start', 'turn/start'].every((m) => methods.includes(m)) && !envelope.properties?.jsonrpc,
  'no "jsonrpc" envelope field; thread/start + turn/start present',
);

// --- desktop ipc markers (protocol version table + start-turn request shape)
const asar = fs.readFileSync('/usr/lib/chatgpt/resources/app.asar');
// The bundle is too big for one string: only decode windows around the markers.
const around = (marker, before = 200, after = 1200) => {
  const i = asar.indexOf(marker);
  return i < 0 ? '' : asar.subarray(Math.max(0, i - before), i + after).toString('utf8');
};
const text = around('"thread-owner-discovery":') + around('turnStart:{request:', 50, 900);
const versionTable = /"thread-owner-discovery":(\d+),"thread-follower-start-turn":(\d+)/.exec(text);
s.note('ipcVersions', versionTable && { 'thread-owner-discovery': +versionTable[1], 'thread-follower-start-turn': +versionTable[2] });
const shape = /turnStart:\{request:[A-Za-z_$.]+request,context:\{([^}]{0,600})\}/.exec(text);
s.note('startTurnContextKeys', shape?.[1].match(/[A-Za-z]+(?=:)/g));
s.check('ipc-protocol', Boolean(versionTable && shape), 'version table and turnStart{request,context} found');
s.done();
