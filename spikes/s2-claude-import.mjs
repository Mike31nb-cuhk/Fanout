// S2: Handoff for Claude — import a stopped background Session into the desktop Code tab via claude://resume.
// Usage: node spikes/s2-claude-import.mjs <sessionId> [workspace]   (defaults to the Session S1 left behind)
import fs from 'node:fs';
import path from 'node:path';
import { HOME, openUrl, readJson, waitFor } from '../src/lib.mjs';
import { SEND, args, spike } from './_util.mjs';

const s = spike('s2');
const s1 = readJson(path.join(import.meta.dirname, 'out/s1.json'), { notes: {} });
if (!SEND) {
  // Free: the desktop still has the claude://resume handler, and its index looks the way fanout reads it.
  const asar = fs.readFileSync('/usr/lib/claude-desktop/resources/app.asar');
  s.check('resume-handler', asar.includes('Resume deep link: importing CLI session'), 'claude://resume?session= imports a CLI Session');
  const root = path.join(HOME, '.config/Claude/claude-code-sessions');
  const sample = [];
  for (const acct of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    for (const org of fs.statSync(path.join(root, acct)).isDirectory() ? fs.readdirSync(path.join(root, acct)) : []) {
      const dir = path.join(root, acct, org);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('local_')).slice(0, 20)) sample.push(readJson(path.join(dir, f), {}));
    }
  }
  const shaped = sample.filter((e) => e.sessionId && e.cliSessionId && e.cwd);
  s.check('index-shape', shaped.length > 0 && shaped.length === sample.length, `${shaped.length}/${sample.length} entries have sessionId, cliSessionId, cwd`);
  s.note('skipped', 'nothing imported (run with --send after s1 --send for the full check)');
  s.done();
  process.exit();
}
const U = args[0] ?? s1.notes.sessionId;
s.note('sessionId', U);

const indexRoot = path.join(HOME, '.config/Claude/claude-code-sessions');
export function findIndexEntry(cliSessionId) {
  for (const acct of fs.readdirSync(indexRoot)) {
    for (const org of fs.readdirSync(path.join(indexRoot, acct))) {
      const dir = path.join(indexRoot, acct, org);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        const entry = readJson(path.join(dir, f), {});
        if (entry.cliSessionId === cliSessionId || entry.priorCliSessionIds?.includes(cliSessionId)) return entry;
      }
    }
  }
  return null;
}

s.check('not-yet-imported', !findIndexEntry(U));
await openUrl(`claude://resume?session=${U}`);
const entry = await waitFor(() => findIndexEntry(U), { timeout: 45_000, interval: 1_000, label: 'desktop index entry' }).catch(
  () => null,
);
s.check('imported', Boolean(entry), entry?.sessionId ?? '');
if (entry) {
  s.note('index', {
    sessionId: entry.sessionId,
    title: entry.title,
    cwd: entry.cwd,
    model: entry.model,
    effort: entry.effort,
    permissionMode: entry.permissionMode,
  });
  s.check('model-kept', entry.model === 'claude-opus-5-5', `model=${entry.model}`);
}
s.done();
console.log(`GUI ${entry?.sessionId ?? ''}`);
