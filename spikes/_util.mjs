// Tiny harness shared by the spike scripts: PASS/FAIL lines + a JSON record in spikes/out/.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, writeJsonAtomic } from '../src/lib.mjs';

/**
 * What the spikes ask the models to do: write a fresh code into ./fanout-check.txt and reply with it. Cheap, and it
 * checks what fanout depends on — the Session runs in the Workspace and can write files there — not just a reply.
 * `followUp` appends a second code to the same file, so the follow-up spikes also prove they hit the same Session.
 */
export const CHECK_FILE = 'fanout-check.txt';

/**
 * By default the spikes spend no tokens and leave no Session behind: they check everything up to the point where a
 * message would be sent (CLI flags, protocol handshakes, the GUI's controls) and stop there. `--send` runs the full
 * check — one cheap turn per Host app, which leaves a test Session (clean it up with `fanout clean`).
 */
export const SEND = process.argv.includes('--send');
export const args = process.argv.slice(2).filter((a) => a !== '--send');
const code = () => `fanout-check-${randomBytes(4).toString('hex')}`;
export function writeCheck() {
  const nonce = code();
  return {
    nonce,
    prompt: `这是 fanout 的连通性检查，不需要做别的事。请在当前目录新建 ${CHECK_FILE}，内容只有一行：${nonce}。写好后只回复这一行。`,
    replied: (text) => (text ?? '').includes(nonce),
    written: (ws) => readCheckFile(ws).includes(nonce),
  };
}
export function followUpCheck() {
  const nonce = code();
  return {
    nonce,
    prompt: `连通性检查第二步：在 ${CHECK_FILE} 末尾追加一行 ${nonce}（保留原来的内容）。写好后只回复这一行。`,
    replied: (text) => (text ?? '').includes(nonce),
    written: (ws) => readCheckFile(ws).includes(nonce),
  };
}
const readCheckFile = (ws) => {
  try {
    return fs.readFileSync(path.join(ws, CHECK_FILE), 'utf8');
  } catch {
    return '';
  }
};
const OUT = path.join(import.meta.dirname, 'out');

export function spike(name) {
  const record = { spike: name, startedAt: new Date().toISOString(), checks: {}, notes: {} };
  let failed = false;
  const save = () => writeJsonAtomic(path.join(OUT, `${name}.json`), record);
  return {
    record,
    /** Fresh throwaway Workspace for this spike run. */
    workspace(suffix = 'ws') {
      const dir = path.join(HOME, 'Projects/_fanout-spikes', `${Date.now()}-${name}`, suffix);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    check(id, ok, detail = '') {
      record.checks[id] = { ok: Boolean(ok), detail };
      if (!ok) failed = true;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${name}.${id}${detail ? ` — ${detail}` : ''}`);
      save();
      return Boolean(ok);
    },
    note(key, value) {
      record.notes[key] = value;
      console.log(`  · ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
      save();
    },
    done() {
      record.finishedAt = new Date().toISOString();
      record.passed = !failed;
      save();
      console.log(failed ? `${name}: FAILED` : `${name}: all checks passed`);
      process.exitCode = failed ? 1 : 0;
    },
  };
}
