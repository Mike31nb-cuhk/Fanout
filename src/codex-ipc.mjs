// Client for the Codex desktop's IPC router (~/.codex/ipc/ipc.sock, owner-only): frames are a 4-byte
// little-endian length + JSON. The desktop's windows use it to hand work for a thread to the window that owns
// (streams) it; fanout uses it the same way to start a follow-up turn, which then runs live in the desktop.
import net from 'node:net';
import path from 'node:path';
import { HOME, randomUUID } from './lib.mjs';

export const IPC_SOCKET = path.join(HOME, '.codex/ipc/ipc.sock');

// The owner rejects other versions with `request-version-mismatch` (recorded by spikes/s0 from the bundle).
const VERSIONS = { 'thread-owner-discovery': 1, 'thread-follower-start-turn': 2, 'thread-follower-steer-turn': 1 };

function frame(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Connect and register as a client; returns { clientId, request(method, params, opts), close() }. */
export async function connectIpc({ socket = IPC_SOCKET, clientType = 'fanout' } = {}) {
  const sock = net.createConnection({ path: socket });
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', (err) => reject(new Error(`Codex desktop IPC unavailable (${err.code ?? err.message}) — is the desktop running?`)));
  });
  const pending = new Map();
  const write = (msg) => sock.write(frame(msg));
  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      buf = buf.subarray(4 + len);
      if (msg.type === 'response') {
        const p = pending.get(msg.requestId);
        if (p) {
          pending.delete(msg.requestId);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      } else if (msg.type === 'client-discovery-request') {
        // The router asks every client whether it can handle a request: we handle none.
        write({ type: 'client-discovery-response', requestId: msg.requestId, response: { canHandle: false } });
      } else if (msg.type === 'request') {
        write({ type: 'response', requestId: msg.requestId, resultType: 'error', error: 'no-handler-for-request' });
      }
      // broadcasts (thread stream snapshots etc.) are ignored
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ resultType: 'error', error: 'connection-closed' });
    }
    pending.clear();
  });

  let clientId = null;
  const request = (method, params, { targetClientId, timeoutMs = 10_000 } = {}) => {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ resultType: 'error', error: 'timeout' });
      }, timeoutMs + 2_000);
      pending.set(requestId, { resolve, timer });
      write({ type: 'request', requestId, method, params, version: VERSIONS[method] ?? 0, timeoutMs, ...(targetClientId && { targetClientId }), ...(clientId && { sourceClientId: clientId }) });
    });
  };
  const init = await request('initialize', { clientType });
  if (init.resultType !== 'success') {
    sock.destroy();
    throw new Error(`Codex desktop IPC: initialize failed (${init.error})`);
  }
  clientId = init.result.clientId;
  return { clientId, request, close: () => sock.destroy() };
}

/** The desktop window that owns the thread, or null when no window has it open. */
export async function findThreadOwner(ipc, threadId) {
  const r = await ipc.request('thread-owner-discovery', { hostId: 'local', conversationId: threadId }, { timeoutMs: 5_000 });
  if (r.resultType === 'success') return r.handledByClientId;
  if (r.error === 'no-client-found' || r.error === 'timeout') return null;
  throw new Error(`Codex desktop IPC: owner discovery failed (${r.error})`);
}

/** Ask the owning window to start a turn with `text`, inheriting the thread's settings (model, effort, …). */
export async function startFollowerTurn(ipc, { owner, threadId, text, effort }) {
  const request = { threadId, input: [{ type: 'text', text, text_elements: [] }], ...(effort && { effort }) };
  const r = await ipc.request('thread-follower-start-turn', { conversationId: threadId, turnStart: { request, context: {} } }, { targetClientId: owner, timeoutMs: 30_000 });
  if (r.resultType !== 'success') throw new Error(`Codex desktop did not start the turn (${r.error})`);
  return r.result;
}

/**
 * Add `text` to the turn that is running now, as the desktop's composer does when you type mid-turn. Starting a turn
 * instead while one runs makes the core fold the message into the running turn while the window also draws a new
 * turn for it, so the message shows twice. The owner fails without side effects when no turn is running
 * (see steerNeedsStart).
 */
export async function steerFollowerTurn(ipc, { owner, threadId, text, cwd }) {
  const id = randomUUID();
  const params = {
    conversationId: threadId,
    clientUserMessageId: id, // lets the window match its pending bubble to the message the core echoes back
    input: [{ type: 'text', text, text_elements: [] }],
    attachments: [],
    restoreMessage: { id, text, context: {}, cwd, createdAt: Date.now() }, // what the composer would get back on failure
  };
  const r = await ipc.request('thread-follower-steer-turn', params, { targetClientId: owner, timeoutMs: 30_000 });
  if (r.resultType !== 'success') throw Object.assign(new Error(`Codex desktop did not take the message (${r.error})`), { ipcError: r.error });
  return r.result;
}

/** The owner refused to steer because no turn is running any more, so a new turn has to be started (pure). */
export const steerNeedsStart = (err) => /is not being streamed|active turn already ended|without an active turn id/.test(String(err?.ipcError ?? ''));
