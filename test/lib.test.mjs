import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  Mutex,
  claudeSlug,
  cursorProjectSlug,
  cursorWorkspaceId,
  localLinkTarget,
  parseCursorSlug,
  readJsonlTail,
  redact,
  sleep,
} from '../src/lib.mjs';

test('localLinkTarget: links in an Agent\'s Markdown open only inside the Task folder', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-link-'));
  const root = path.join(parent, 'My Task');
  const meta = path.join(root, 'My Task-meta');
  const put = (rel) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x');
    return path.join(root, rel);
  };
  const copied = put('My Task-meta/answers/opus_files/report.md');
  const original = put('My Task-opus/report.md');
  const desktop = put('My Task-meta/run.desktop');
  fs.writeFileSync(path.join(parent, 'secret.txt'), 'x');
  assert.equal(localLinkTarget(meta, root, 'answers/opus_files/report.md'), copied);
  assert.equal(localLinkTarget(meta, root, 'answers/opus_files/report.md#结论'), copied);
  assert.equal(localLinkTarget(meta, root, 'answers/opus_files/report.md:12'), copied);
  assert.equal(localLinkTarget(meta, root, '../My Task-opus/report.md'), original);
  assert.equal(localLinkTarget(meta, root, `file://${original.replaceAll(' ', '%20')}`), original);
  assert.equal(localLinkTarget(meta, root, 'answers/'), path.join(meta, 'answers'));
  assert.equal(localLinkTarget(meta, root, 'run.desktop'), path.dirname(desktop)); // would run: its folder instead
  assert.throws(() => localLinkTarget(meta, root, '../../secret.txt'), /只能打开这个 Task 文件夹里的文件/);
  assert.throws(() => localLinkTarget(meta, root, 'answers/missing.md'), /找不到/);
});

test('claudeSlug: the folder name Claude Code gives a project under ~/.claude/projects', () => {
  assert.equal(claudeSlug('/home/u/Projects/Demo/Task/Task-opus'), '-home-u-Projects-Demo-Task-Task-opus');
  assert.equal(claudeSlug('/home/x/My Notes (3)'), '-home-x-My-Notes--3-');
});

test('cursorWorkspaceId: md5 of the folder path and its inode, as Cursor names workspaceStorage folders', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-ws-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-ws-'));
  assert.equal(cursorWorkspaceId(a), createHash('md5').update(a).update(String(fs.statSync(a).ino)).digest('hex'));
  assert.notEqual(cursorWorkspaceId(a), cursorWorkspaceId(b));
  fs.rmSync(a, { recursive: true });
  fs.rmSync(b, { recursive: true });
});

test('parseCursorSlug splits model id and bracket params', () => {
  assert.deepEqual(parseCursorSlug('glm-5p3[reasoning=max]'), {
    modelId: 'glm-5p3',
    params: [{ id: 'reasoning', value: 'max' }],
  });
  assert.deepEqual(parseCursorSlug('gemini-4-argon[reasoning_effort=high, fast=false]'), {
    modelId: 'gemini-4-argon',
    params: [
      { id: 'reasoning_effort', value: 'high' },
      { id: 'fast', value: 'false' },
    ],
  });
  assert.deepEqual(parseCursorSlug('kimi-k3'), { modelId: 'kimi-k3', params: [] });
});

test('cursorProjectSlug matches ~/.cursor/projects folder names', () => {
  assert.equal(cursorProjectSlug('/home/u/Projects/_fanout-spikes/1793513757948-s7/ws'), 'home-u-Projects-fanout-spikes-1793513757948-s7-ws');
  assert.equal(cursorProjectSlug('/home/u/Projects/Demo/Task/Task-glm5.3'), 'home-u-Projects-Demo-Task-Task-glm5-3');
});

test('readJsonlTail skips a partial first line and bad lines', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-')), 't.jsonl');
  fs.writeFileSync(file, `${'{"pad":"xxxxxxxxxx"}\n'.repeat(20)}not json\n{"last":true}\n`);
  assert.deepEqual(readJsonlTail(file, 30), [{ last: true }]);
  assert.equal(readJsonlTail(file).length, 21);
});

test('Mutex runs tasks one at a time in order, even after a failure', async () => {
  const mutex = new Mutex();
  const order = [];
  const job = (name, ms, fail) =>
    mutex.run(async () => {
      order.push(`start ${name}`);
      await sleep(ms);
      order.push(`end ${name}`);
      if (fail) throw new Error(name);
    });
  const results = await Promise.allSettled([job('a', 20, true), job('b', 5), job('c', 1)]);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
});

test('redact masks credential-looking values', () => {
  assert.equal(redact('--api-key abcdefgh12345678'), '--api-key ***');
  assert.equal(redact('"token": "sk-ABCDEFGHIJKL"'), '"token": "***"');
  assert.equal(redact('nothing secret here'), 'nothing secret here');
});

test('unified effort maps to each Host app and to each Cursor model', async () => {
  const { effortFor, cursorLevel } = await import('../src/effort.mjs');
  assert.equal(effortFor('codex', 'max'), 'ultra');
  assert.equal(effortFor('codex', 'max', { maxEffort: 'max' }), 'max'); // astra: capped below ultra
  assert.equal(effortFor('codex', 'high', { maxEffort: 'max' }), 'high');
  assert.equal(effortFor('claude', 'max'), 'max');
  assert.equal(effortFor('claude', null), null);
  const levels = (...v) => ({ reasoning: { id: 'reasoning', name: 'Reasoning', values: v.map((x) => ({ value: x, displayName: x[0].toUpperCase() + x.slice(1) })) } });
  const glm = levels('low', 'high', 'max');
  const argon = levels('low', 'medium', 'high');
  assert.equal(cursorLevel(glm, 'medium').value, 'high'); // no medium: next one up
  assert.equal(cursorLevel(glm, 'max').displayName, 'Max');
  assert.equal(cursorLevel(argon, 'max').value, 'high'); // its highest
  assert.equal(cursorLevel(levels('minimal', 'low', 'max'), 'low').value, 'low');
  assert.equal(cursorLevel({ reasoning: null }, 'high'), null);
});

test('a long Claude transcript counts as finished even when its prompt is outside the tail window', async () => {
  const { readTranscript } = await import('../src/hosts/claude.mjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-')), 't.jsonl');
  const line = (o) => `${JSON.stringify(o)}\n`;
  const tool = line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }], stop_reason: 'tool_use' } });
  const result = line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(4000) }] } });
  fs.writeFileSync(file, line({ type: 'user', message: { content: 'review these answers' } }) + (tool + result).repeat(400));
  fs.appendFileSync(file, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }));
  assert.ok(fs.statSync(file).size > 1024 * 1024);
  assert.equal(readTranscript(file).turnEnded, true);
  fs.appendFileSync(file, line({ type: 'user', message: { content: 'one more question' } }));
  assert.equal(readTranscript(file).turnEnded, false);
});

test('Screen replays cursor moves so a redrawn TUI line reads correctly', async () => {
  const { Screen } = await import('../src/vt.mjs');
  const s = new Screen(60, 5);
  s.write('Loading usage data...\r\n');
  s.write('\x1b[1A\x1b[2K\x1b[1G Usage • Pro+\x1b[30GResets Nov 26\r\n');
  s.write(' Included        1% used\x1b[0K');
  assert.equal(s.text().split('\n')[0], `${' Usage \u2022 Pro+'.padEnd(29)}Resets Nov 26`);
  assert.equal(s.text().split('\n')[1], ' Included        1% used');
});

test('parseCursorUsage reads the CLI /usage screen', async () => {
  const { parseCursorUsage } = await import('../src/quota.mjs');
  const screen = [
    ' Usage • Pro+                                                                                 Resets Nov 26',
    ' Monthly plan and on-demand usage',
    ' Category        Current             Usage',
    ' Included        1% used             █░░░',
    '   Auto          0% used             ░░░░',
    '   API           22% used            ██░░',
    ' On-Demand       Disabled            ————',
  ].join('\n');
  const u = parseCursorUsage(screen);
  assert.equal(u.plan, 'Pro+');
  assert.equal(u.onDemand, 'Disabled');
  assert.deepEqual(u.windows.map((w) => [w.label, w.usedPercent, w.resets]), [
    ['本月 · 包含额度', 1, 'Nov 26'],
    ['本月 · Auto', 0, 'Nov 26'],
    ['本月 · API', 22, 'Nov 26'],
  ]);
});

test('workspaceSettings: edits in place, auto-memory off (or kept on), other settings untouched, written once', async () => {
  const { workspaceSettings } = await import('../src/hosts/claude.mjs');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-ws-'));
  const file = path.join(ws, '.claude', 'settings.json');
  assert.equal(workspaceSettings(ws), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { worktree: { bgIsolation: 'none' }, autoMemoryEnabled: false });
  assert.equal(workspaceSettings(ws), false);
  fs.writeFileSync(file, JSON.stringify({ model: 'x', worktree: { baseRef: 'head', bgIsolation: 'none' } })); // written before memory was handled
  assert.equal(workspaceSettings(ws), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'x', worktree: { baseRef: 'head', bgIsolation: 'none' }, autoMemoryEnabled: false });
  assert.equal(workspaceSettings(ws, { memory: true }), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autoMemoryEnabled, true);
  // the desktop's default mode for the folder: the one the background turn ran in; other permission rules kept
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
  assert.equal(workspaceSettings(ws, { permissionMode: 'auto' }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).permissions, { allow: ['Bash(ls)'], defaultMode: 'auto' });
  assert.equal(workspaceSettings(ws, { permissionMode: 'auto' }), false);
  fs.writeFileSync(file, '{ not json');
  assert.equal(workspaceSettings(ws), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  fs.rmSync(ws, { recursive: true });
});

test('aggregateAnswerFile prefers answer.html and still finds an older answer.md', async () => {
  const { aggregateAnswerFile } = await import('../src/review.mjs');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-review-'));
  assert.equal(aggregateAnswerFile(ws), null);
  fs.writeFileSync(path.join(ws, 'answer.md'), '# old');
  assert.equal(aggregateAnswerFile(ws), path.join(ws, 'answer.md'));
  fs.writeFileSync(path.join(ws, 'answer.html'), '<!doctype html>');
  assert.equal(aggregateAnswerFile(ws), path.join(ws, 'answer.html'));
  fs.rmSync(ws, { recursive: true });
});

test('Antigravity effort picks the model variant: max → highest, a missing level → the next higher one', async () => {
  const { pickVariant } = await import('../src/antigravity-protocol.mjs');
  const ids = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-carbon-low', 'gemini-4-carbon-high', 'gpt-oss-120b-medium', 'gemini-2.5-pro'];
  assert.equal(pickVariant(ids, 'gemini-4-hydrogen', 'max'), 'gemini-4-hydrogen-xhigh');
  assert.equal(pickVariant(ids, 'gemini-4-hydrogen', 'medium'), 'gemini-4-hydrogen-medium');
  assert.equal(pickVariant(ids, 'gemini-4-carbon', 'max'), 'gemini-4-carbon-high');
  assert.equal(pickVariant(ids, 'gemini-4-carbon', 'medium'), 'gemini-4-carbon-high');
  assert.equal(pickVariant(ids, 'gemini-2.5-pro', 'low'), 'gemini-2.5-pro');
  assert.equal(pickVariant(ids, 'nope', 'low'), null);
});

test('run() returns once the command exits even if a program it started keeps its output open', async () => {
  const { run } = await import('../src/lib.mjs');
  const started = Date.now();
  // the shell exits at once; the backgrounded sleep inherits stdout/stderr and keeps them open for 20 s
  const r = await run('bash', ['-c', 'echo hi; sleep 20 & exit 0'], { timeout: 10_000 });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /hi/);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('setup patched(): the DevTools flag on every Exec line that starts the app, once; other lines as they were', async () => {
  const { patched } = await import('../src/setup.mjs');
  const agy = '[Desktop Entry]\nName=Antigravity\nExec=/snap/bin/antigravity %U\nIcon=/snap/antigravity/current/x.png\n';
  const out = patched(agy, { exec: '/snap/bin/antigravity', flag: '--remote-debugging-port=29230' });
  assert.equal(out, '[Desktop Entry]\nX-Fanout-Generated=true\nName=Antigravity\nExec=/snap/bin/antigravity --remote-debugging-port=29230 %U\nIcon=/snap/antigravity/current/x.png\n');
  const again = patched(agy.replace('antigravity %U', 'antigravity --remote-debugging-port=1 %U'), { exec: '/snap/bin/antigravity', flag: '--remote-debugging-port=29230' });
  assert.match(again, /^Exec=\/snap\/bin\/antigravity --remote-debugging-port=29230 %U$/m);
  const cursor = '[Desktop Entry]\nExec=/usr/share/cursor/cursor %F\n[Desktop Action new-empty-window]\nExec=/usr/share/cursor/cursor --new-window %F\nExec=/usr/share/cursor/cursorx\n';
  const c = patched(cursor, { exec: '/usr/share/cursor/cursor', flag: '--remote-debugging-port=29229' });
  assert.equal(c.match(/--remote-debugging-port=29229/g).length, 2);
  assert.match(c, /^Exec=\/usr\/share\/cursor\/cursorx$/m, 'another program is left alone');
});
