// Shared building blocks for fanout. Zero dependencies: Node 22 built-ins only.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export { randomUUID };
export const HOME = os.homedir();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const nowIso = () => new Date().toISOString();
export const expandHome = (p) => (typeof p === 'string' && p.startsWith('~') ? path.join(HOME, p.slice(1)) : p);

// ---------------------------------------------------------------- processes

/** Run a command to completion. Never put secrets in argv: process args are world-readable. */
export function run(cmd, args = [], { cwd, timeout = 30_000, input, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let lingering = null;
    const done = (result) => {
      clearTimeout(timer);
      clearTimeout(lingering);
      resolve(result);
    };
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => done({ code: -1, stdout, stderr: stderr + String(err) }));
    child.on('close', (code, signal) => done({ code: code ?? -1, signal, stdout, stderr }));
    // 'close' waits for every holder of the pipes. A program the command started may keep them (gio open → an app
    // that hangs), which once held fanout's Claude lock for hours: once the command itself has exited, give its
    // output a second and go on.
    child.on('exit', (code, signal) => {
      lingering = setTimeout(() => done({ code: code ?? -1, signal, stdout, stderr }), 1_000);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

/** Start a process that outlives fanout (desktop apps, terminals). */
export function spawnDetached(cmd, args = [], { cwd, env } = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Hand a URL (claude://, codex://, cursor://) to its registered handler. */
/**
 * Open a URL with its desktop handler. gio starts the handler app, which inherits gio's stdio: without pipes here a
 * handler that hangs cannot keep this waiting (it did once, for 10 hours, holding the Claude lock).
 */
export function openUrl(url, { timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('gio', ['open', url], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`gio open did not return within ${timeout / 1000}s`));
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`gio open failed (exit ${code})`));
    });
  });
}

// documents, images, data and source files open in their app; anything else stands for its folder, since opening it
// could run it (a .desktop file would)
const OPENABLE = /\.(md|markdown|txt|html?|pdf|png|jpe?g|gif|svg|webp|csv|tsv|json|jsonl|ya?ml|toml|xml|ipynb|py|m?js|cjs|tsx?|jsx|css|tex|bib|log|sh|c|cc|cpp|h|hpp|rs|go|java|rb|sql|r)$/i;

/**
 * What a link in an Agent's Markdown points at, for opening: relative to `base` (the Workspace it wrote in), or
 * absolute, file://, ~/; an #anchor, ?query or :line suffix is dropped. It must be inside `root` (the Task folder) and
 * exist, else this throws. Returns the file or folder to open.
 */
export function localLinkTarget(base, root, link) {
  let p = String(link ?? '').trim().replace(/^file:\/\//, '').replace(/[?#].*$/, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    // not percent-encoded after all: keep it as written
  }
  p = expandHome(p.replace(/:\d+(?::\d+)?$/, ''));
  let real;
  try {
    real = fs.realpathSync(path.resolve(base, p));
  } catch {
    throw new Error(`找不到 ${link}`);
  }
  const top = fs.realpathSync(root);
  if (real !== top && !real.startsWith(top + path.sep)) throw new Error('只能打开这个 Task 文件夹里的文件');
  return fs.statSync(real).isDirectory() || OPENABLE.test(real) ? real : path.dirname(real);
}

/** Put text on the Wayland clipboard. wl-copy forks to serve it, so wait for exit, not close. */
export function copyToClipboard(text) {
  return new Promise((resolve, reject) => {
    const child = spawn('wl-copy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`wl-copy exited ${code}`))));
    child.stdin.end(text);
  });
}

// ---------------------------------------------------------------- waiting & locking

export async function waitFor(fn, { timeout = 10_000, interval = 500, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // treat as "not yet"
    }
    if (Date.now() >= deadline) throw new Error(`timed out after ${Math.round(timeout / 1000)}s waiting for ${label}`);
    await sleep(interval);
  }
}

/** Serializes async work, e.g. everything that drives one Host app's window. */
export class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(() => fn());
    this.#tail = result.catch(() => {});
    return result;
  }
}

// ---------------------------------------------------------------- files

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Parse the last `maxBytes` of a JSONL file (transcripts can be many MB). */
export function readJsonlTail(file, maxBytes = 512 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString('utf8').split('\n');
    if (start > 0) lines = lines.slice(1);
    return lines.flatMap((line) => parseJsonLine(line));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function parseJsonLine(line) {
  if (!line.trim()) return [];
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- sqlite (read-only)

let DatabaseSync;
/** Open an app-owned SQLite DB strictly read-only. Callers must close() it. */
export async function sqliteRO(file) {
  DatabaseSync ??= (await import('node:sqlite')).DatabaseSync;
  return new DatabaseSync(file, { readOnly: true });
}

export async function sqliteQuery(file, sql, params = []) {
  const db = await sqliteRO(file);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- JSON-RPC over stdio (Codex app-server)

export class StdioRpc extends EventEmitter {
  constructor(child, { envelope = false } = {}) {
    super();
    this.child = child;
    this.envelope = envelope; // add "jsonrpc":"2.0" to outgoing messages
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => {
      buf += data;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.#onLine(line);
      }
    });
    child.on('exit', (code, signal) => {
      for (const p of this.pending.values()) p.reject(new Error(`process exited (${code ?? signal})`));
      this.pending.clear();
      this.emit('exit', code, signal);
    });
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.emit('garbage', line);
      return;
    }
    if (msg.method === undefined && msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'rpc error'), { rpc: msg.error }));
      else p.resolve(msg.result);
    } else if (msg.method !== undefined && msg.id !== undefined) {
      this.emit('request', msg);
    } else if (msg.method !== undefined) {
      this.emit('notification', msg);
    }
  }

  #write(obj) {
    if (this.envelope) obj = { jsonrpc: '2.0', ...obj };
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(method, params, timeout = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeout / 1000)}s`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ id, method, params });
    });
  }

  notify(method, params) {
    this.#write(params === undefined ? { method } : { method, params });
  }

  respond(id, result) {
    this.#write({ id, result });
  }

  respondError(id, code, message) {
    this.#write({ id, error: { code, message } });
  }

  close() {
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    setTimeout(() => this.child.exitCode === null && this.child.kill('SIGTERM'), 3_000).unref();
  }
}

// ---------------------------------------------------------------- Chrome DevTools Protocol (Cursor)

export async function cdpTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
  return res.json();
}

export class Cdp extends EventEmitter {
  static connect(wsUrl, timeout = 5_000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP connect timed out'));
      }, timeout);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`CDP connect failed: ${wsUrl}`));
      });
    });
  }

  constructor(ws) {
    super();
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.emit(msg.method, msg.params);
      }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('CDP connection closed'));
      this.pending.clear();
      this.emit('close');
    });
  }

  send(method, params = {}, timeout = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeout);
      this.pending.set(id, {
        method,
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate an expression in the page and return its JSON value. */
  async evaluate(expression, { awaitPromise = true, timeout } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, timeout);
    if (r.exceptionDetails) {
      const text = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text;
      throw new Error(`page threw: ${text}`);
    }
    return r.result.value;
  }

  close() {
    this.ws.close();
  }
}

// ---------------------------------------------------------------- Host app naming rules

/** ~/.claude/projects/<slug>: every character outside [A-Za-z0-9] becomes '-'. */
export const claudeSlug = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

/** ~/.cursor/projects/<slug>: runs of characters outside [A-Za-z0-9] become one '-', no leading/trailing '-'. */
export const cursorProjectSlug = (dir) => dir.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** VS Code / Cursor workspace id on Linux: md5(fsPath + inode). */
export function cursorWorkspaceId(dir) {
  const { ino } = fs.statSync(dir);
  return createHash('md5').update(dir).update(String(ino)).digest('hex');
}

/** 'glm-5p3[reasoning=max]' → { modelId: 'glm-5p3', params: [{ id: 'reasoning', value: 'max' }] } */
export function parseCursorSlug(slug) {
  const m = /^([^[\]]+?)\s*(?:\[(.*)\])?$/.exec(slug.trim());
  if (!m) throw new Error(`bad Cursor model slug: ${slug}`);
  const params = (m[2] ?? '')
    .split(',')
    .map((kv) => kv.trim())
    .filter(Boolean)
    .map((kv) => {
      const [id, ...rest] = kv.split('=');
      return { id: id.trim(), value: rest.join('=').trim() };
    });
  return { modelId: m[1].trim(), params };
}

/** Mask values that look like credentials before they reach logs or the UI. */
export function redact(text) {
  return String(text).replace(
    /((?:api[-_]?key|token|secret|password|authorization|bearer)["']?\s*[:=]?\s*["']?)([A-Za-z0-9._~+/=-]{8,})/gi,
    '$1***',
  );
}

export function truncate(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
