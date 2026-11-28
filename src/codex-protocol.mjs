// Codex app-server client (JSON-RPC over stdio), using the desktop app's bundled codex binary.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { HOME, StdioRpc } from './lib.mjs';

export const CODEX_BIN = '/usr/lib/chatgpt/resources/codex';
export const STATE_DB = path.join(HOME, '.codex/state_5.sqlite');

// Approvals normally go to the auto_review subagent; anything that still reaches us is declined.
const DECLINE = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  applyPatchApproval: { decision: 'abort' },
  execCommandApproval: { decision: 'abort' },
};

/**
 * Spawn `codex app-server` and complete the initialize handshake.
 * Server→client requests are answered conservatively: approvals declined, everything else errors.
 */
export async function startAppServer({ bin = CODEX_BIN, cwd, onLog = () => {} } = {}) {
  const child = spawn(bin, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-8_000)));
  const rpc = new StdioRpc(child);
  rpc.on('request', (msg) => {
    if (DECLINE[msg.method]) {
      onLog(`declined ${msg.method}`);
      rpc.respond(msg.id, DECLINE[msg.method]);
    } else {
      onLog(`unsupported server request ${msg.method}`);
      rpc.respondError(msg.id, -32601, `fanout does not handle ${msg.method}`);
    }
  });
  await rpc.request('initialize', { clientInfo: { name: 'fanout', title: 'fanout', version: '0.1.0' } }, 30_000);
  rpc.notify('initialized');
  return { rpc, child, stderr: () => stderr };
}

/**
 * Mark a Workspace as trusted in ~/.codex/config.toml through the app-server's own config API —
 * the same edit the desktop makes when you confirm a new project folder. Without it, opening the
 * Workspace in the desktop blocks on a consent dialog.
 */
export function trustWorkspace(rpc, dir) {
  const key = dir.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return rpc.request(
    'config/batchWrite',
    { edits: [{ keyPath: `projects."${key}".trust_level`, mergeStrategy: 'replace', value: 'trusted' }] },
    30_000,
  );
}

/** Create a thread; returns the ThreadStartResponse ({ thread: { id, path, … }, model, reasoningEffort, … }). */
export function startThread(rpc, { cwd, model, approvalPolicy, approvalsReviewer, sandbox }) {
  return rpc.request('thread/start', { cwd, model, approvalPolicy, approvalsReviewer, sandbox }, 60_000);
}

/**
 * Run one turn to completion, streaming progress through onEvent.
 * Resolves with the completed Turn ({ id, status, error, … }).
 */
export function runTurn(rpc, { threadId, text, effort, onEvent = () => {}, onStarted = () => {} }) {
  return new Promise((resolve, reject) => {
    const onNotification = (msg) => {
      const p = msg.params ?? {};
      if (p.threadId && p.threadId !== threadId) return;
      onEvent(msg);
      if (msg.method === 'turn/completed') {
        cleanup();
        resolve(p.turn);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`app-server exited during the turn (${code ?? signal})`));
    };
    const cleanup = () => {
      rpc.off('notification', onNotification);
      rpc.off('exit', onExit);
    };
    rpc.on('notification', onNotification);
    rpc.on('exit', onExit);
    rpc
      .request('turn/start', { threadId, input: [{ type: 'text', text }], effort }, 60_000)
      .then((r) => onStarted(r?.turn?.id ?? null)) // the id `turn/steer` needs while the turn runs
      .catch((err) => {
        cleanup();
        reject(err);
      });
  });
}
