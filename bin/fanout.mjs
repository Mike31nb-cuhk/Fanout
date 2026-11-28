#!/usr/bin/env -S node --no-warnings
// fanout — send one Query to every coding Agent in the Roster, each in its own Workspace.
//   fanout                 start the server in the background if needed, open the page
//   fanout start | stop    background server only
//   fanout serve [--port 7788] [--open]   foreground server (for debugging)
//   fanout send -t <Task> [-p <parent>] [-a opus,codex] [--attach f]... [-e low|medium|high|max] [--review fable,opus [--meta carbon] [--named]] [--dry-run] [--wait] [query | -f file | stdin]
//        --review/--meta: Workflow — once every Agent has answered, start these Reviews, then these Meta-reviews
//   fanout add <Task name|dir> -a astra,opus-agy   same Query to Agents the Task doesn't have yet (round 1)
//   fanout followup <Task name|dir> [-a opus,codex] [--steer] [--attach f]... [--review … [--meta …] [--named]] [--wait] [text | -f file | stdin]
//        idle Agents get a Follow-up (a new round); with --steer, running ones get the text in their turn (a Steer)
//   fanout review <Task name|dir> [-r opus] [--round 2] [--named] [-e low|medium|high|max] [--wait]
//   fanout meta <Task name|dir> [-r opus] [--round 2] [-e low|medium|high|max] [--wait]   Meta-review: reads every Answer and Review, talks it over
//   fanout organize <Task name|dir> ...   Antigravity: move the Task's conversations into its "fanout/<Task>" Project
//   fanout clean [Task name|dir ...] [--delete] [--yes]   archive test Sessions (default: ~/Projects/_fanout-spikes)
//   fanout quota           plan quotas of Claude / Codex (Cursor: plan + dashboard link)
//   fanout doctor
//   fanout setup [--undo] [--yes]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { HOME, isAlive, readJson, sleep, spawnDetached } from '../src/lib.mjs';
import { loadRoster } from '../src/task.mjs';

const [command, ...rest] = process.argv.slice(2);
const roster = loadRoster();
const defaultPort = roster.defaults?.port ?? 7788;
const SELF = import.meta.filename;
const PID_FILE = path.join(HOME, '.config/fanout/server.pid.json');

async function api(port, method, url, body) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function ensureServer(port) {
  try {
    await api(port, 'GET', '/api/state');
    return false;
  } catch {
    // start it
  }
  const logFile = path.join(HOME, '.config/fanout/server.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const { spawn } = await import('node:child_process');
  spawn(process.execPath, ['--no-warnings', SELF, 'serve', '--port', String(port)], { detached: true, stdio: ['ignore', fd, fd] }).unref();
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      await api(port, 'GET', '/api/state');
      console.log(`started fanout server on http://127.0.0.1:${port} (log: ${logFile})`);
      return true;
    } catch {
      // not yet
    }
  }
  throw new Error(`fanout server did not start; see ${logFile}`);
}

const ICON = { queued: '·', dispatching: '…', running: '▶', 'needs-input': '?', idle: '✓', failed: '✗', manual: '✋' };
const line = (a) =>
  `  ${ICON[a.status] ?? ' '} ${a.id.padEnd(8)} ${a.status.padEnd(11)} ${a.route.padEnd(8)} ${a.error ? `${a.error.step}: ${a.error.message}` : (a.step ?? '')}`;

/** A Task folder from its path or a recent Task's name. */
async function taskDir(target) {
  const { loadState } = await import('../src/task.mjs');
  const dir = fs.existsSync(path.join(path.resolve(target), 'task.json')) ? path.resolve(target) : loadState().recentTasks.find((t) => t.name === target)?.dir;
  if (!dir) throw new Error(`no Task "${target}" (give its folder or a recent Task name)`);
  return dir;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

// --review fable,opus [--meta carbon] [--named]: what happens after the answers, without a click (see src/workflow.mjs)
const WORKFLOW_OPTIONS = { review: { type: 'string' }, meta: { type: 'string' }, named: { type: 'boolean' } };
const ids = (list) => (list ?? '').split(',').map((s) => s.trim()).filter(Boolean);
function workflowFrom(values) {
  if (!values.review) {
    if (values.meta) throw new Error('--meta needs --review: a Meta-review reads the Reviews');
    return null;
  }
  return { reviewers: ids(values.review), metaReviewers: ids(values.meta), blind: !values.named, effort: 'max' };
}

async function send() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      task: { type: 'string', short: 't' },
      parent: { type: 'string', short: 'p' },
      agents: { type: 'string', short: 'a' },
      attach: { type: 'string', multiple: true },
      file: { type: 'string', short: 'f' },
      effort: { type: 'string', short: 'e' },
      cheap: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      wait: { type: 'boolean' },
      port: { type: 'string' },
      ...WORKFLOW_OPTIONS,
    },
  });
  if (!values.task) throw new Error('missing -t <Task name>');
  const query = values.file ? fs.readFileSync(values.file, 'utf8') : positionals.join(' ') || (await readStdin());
  if (!query.trim()) throw new Error('empty Query: pass it as an argument, with -f <file>, or on stdin');
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  const body = {
    name: values.task,
    parent: values.parent,
    query,
    agents: values.agents?.split(',').map((s) => s.trim()).filter(Boolean),
    attachPaths: (values.attach ?? []).map((p) => path.resolve(p)),
    effort: values.effort ?? (values.cheap ? 'low' : null),
    dryRun: Boolean(values['dry-run']),
    workflow: workflowFrom(values),
  };
  const { task, dryRun } = await api(port, 'POST', '/api/tasks', body);
  console.log(`${dryRun ? '[dry run] ' : ''}Task ${task.name} → ${task.dir}${task.effort ? ` (effort ${task.effort})` : ''}`);
  for (const a of task.agents) console.log(`  ${a.id.padEnd(8)} ${a.host.padEnd(7)} ${a.model} ${a.effort ?? ''}  ${a.workspace}`);
  if (dryRun) return;
  console.log(`board: http://127.0.0.1:${port}/`);
  // without --wait: until every Agent has been handed its Query; with --wait: until every turn 1 has ended
  const settled = (a) =>
    a.status === 'failed' || a.status === 'manual' || (values.wait ? Boolean(a.t?.firstTurnEnded) : !['queued', 'dispatching'].includes(a.status));
  const shown = new Map();
  for (;;) {
    const { task: t } = await api(port, 'GET', `/api/task?dir=${encodeURIComponent(task.dir)}`);
    for (const a of t.agents) {
      const l = line(a);
      if (shown.get(a.id) !== l) console.log(l);
      shown.set(a.id, l);
    }
    if (t.agents.every(settled)) break;
    await sleep(2_000);
  }
}

async function followup() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      agents: { type: 'string', short: 'a' },
      attach: { type: 'string', multiple: true },
      file: { type: 'string', short: 'f' },
      steer: { type: 'boolean' },
      wait: { type: 'boolean' },
      port: { type: 'string' },
      ...WORKFLOW_OPTIONS,
    },
  });
  const [target, ...words] = positionals;
  if (!target) throw new Error('usage: fanout followup <Task name|dir> [-a opus,codex] [--steer] [--attach f]... [--wait] [text | -f file | stdin]');
  const dir = await taskDir(target);
  const text = values.file ? fs.readFileSync(values.file, 'utf8') : words.join(' ') || (await readStdin());
  if (!text.trim()) throw new Error('empty message: pass it as an argument, with -f <file>, or on stdin');
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  const { followUp: fu, steer: st, notSent } = await api(port, 'POST', '/api/followup', {
    dir,
    text,
    agents: values.agents?.split(',').map((s) => s.trim()).filter(Boolean),
    attachPaths: (values.attach ?? []).map((p) => path.resolve(p)),
    workflow: workflowFrom(values),
    steer: Boolean(values.steer),
  });
  if (fu) console.log(`round ${fu.round} → ${fu.agentIds.join(', ')}`);
  if (st) console.log(`steer #${st.n} (into the running turn) → ${st.agentIds.join(', ')}`);
  for (const x of notSent) console.log(`  not sent to ${x.id}: ${x.reason}`);
  // Follow-up — without --wait: until every Agent has it (Claude: after you paste it); with --wait: until all answered.
  // Steer: until each one is sent or has failed.
  const final = values.wait ? ['answered', 'skipped', 'failed'] : ['sent', 'answered', 'skipped', 'failed'];
  const steerFinal = ['sent', 'new-turn', 'skipped', 'failed'];
  const shown = new Map();
  for (;;) {
    const { task } = await api(port, 'GET', `/api/task?dir=${encodeURIComponent(dir)}`);
    const agents = fu ? task.agents.filter((a) => fu.agentIds.includes(a.id)) : [];
    for (const a of agents) {
      const l = `  ${a.id.padEnd(8)} ${String(a.followUp?.state ?? '').padEnd(9)} ${a.step ?? ''}${a.followUp?.error ? ` — ${a.followUp.error}` : ''}`;
      if (shown.get(a.id) !== l) console.log(l);
      shown.set(a.id, l);
    }
    const results = st ? task.steers?.find((x) => x.n === st.n)?.results ?? {} : {};
    for (const [id, r] of Object.entries(results)) {
      const l = `  ${id.padEnd(8)} steer ${r.state}${r.error ? ` — ${r.error}` : ''}`;
      if (shown.get(`steer|${id}`) !== l) console.log(l);
      shown.set(`steer|${id}`, l);
    }
    const followUpDone = agents.every((a) => a.followUp?.round !== fu.round || final.includes(a.followUp.state));
    const steerDone = Object.values(results).every((r) => steerFinal.includes(r.state));
    if (followUpDone && steerDone) break;
    await sleep(2_000);
  }
}

async function add() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { agents: { type: 'string', short: 'a' }, port: { type: 'string' } } });
  if (!positionals[0] || !values.agents) throw new Error('usage: fanout add <Task name|dir> -a <agent,agent>');
  const dir = await taskDir(positionals[0]);
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  const { added } = await api(port, 'POST', '/api/tasks/add', { dir, agents: values.agents.split(',').map((s) => s.trim()).filter(Boolean) });
  console.log(`added ${added.join(', ')} — dispatching (watch the page or fanout status)`);
}

async function meta() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { reviewer: { type: 'string', short: 'r' }, effort: { type: 'string', short: 'e' }, round: { type: 'string' }, wait: { type: 'boolean' }, port: { type: 'string' } },
  });
  if (!positionals[0]) throw new Error('usage: fanout meta <Task name|dir> [-r <reviewer>] [--round N] [-e max] [--wait]');
  const dir = await taskDir(positionals[0]);
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  const reviewer = values.reviewer ?? (roster.agents.find((a) => a.id === 'opus') ?? roster.agents[0]).id;
  const { meta: m } = await api(port, 'POST', '/api/meta', { dir, reviewer, effort: values.effort ?? 'max', round: Number(values.round) || 1 });
  console.log(`meta-review of round ${m.round} by ${reviewer} (${m.reviewIds.length} reviews) → ${m.agent.workspace}`);
  if (!values.wait) return;
  let last = '';
  for (;;) {
    await sleep(3_000);
    const { task } = await api(port, 'GET', `/api/task?dir=${encodeURIComponent(dir)}`);
    const cur = task.metaReviews.find((x) => x.id === m.id);
    const l = line(cur.agent);
    if (l !== last) console.log((last = l));
    if (cur.text) return console.log(`\n${cur.text}`);
    if (cur.agent.status === 'failed') throw new Error(cur.agent.error?.message ?? 'meta-review failed');
  }
}

async function organize() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { port: { type: 'string' } } });
  if (!positionals.length) throw new Error('usage: fanout organize <Task name|dir> ...');
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  for (const target of positionals) {
    const dir = await taskDir(target);
    const { moved, failed } = await api(port, 'POST', '/api/organize', { dir });
    console.log(`${path.basename(dir)}: moved ${moved.length ? moved.join(', ') : 'nothing'}${failed.length ? ` · failed ${failed.map((f) => `${f.id} (${f.error})`).join(', ')}` : ''}`);
  }
}

async function review() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      reviewer: { type: 'string', short: 'r' },
      named: { type: 'boolean' },
      effort: { type: 'string', short: 'e' },
      round: { type: 'string' },
      cheap: { type: 'boolean' },
      wait: { type: 'boolean' },
      port: { type: 'string' },
    },
  });
  const target = positionals[0];
  if (!target) throw new Error('usage: fanout review <Task name|dir> [-r <reviewer>] [--named] [--cheap] [--wait]');
  const dir = await taskDir(target);
  const port = Number(values.port ?? defaultPort);
  await ensureServer(port);
  const reviewer = values.reviewer ?? (roster.agents.find((a) => a.id === 'opus') ?? roster.agents[0]).id;
  const { review: r } = await api(port, 'POST', '/api/review', { dir, reviewer, blind: !values.named, effort: values.effort ?? (values.cheap ? 'low' : 'max'), round: Number(values.round) || 1 });
  console.log(`review of round ${r.round ?? 1} by ${reviewer} → ${r.agent.workspace}`);
  if (!values.wait) return;
  let last = '';
  for (;;) {
    await sleep(3_000);
    const { task } = await api(port, 'GET', `/api/task?dir=${encodeURIComponent(dir)}`);
    const cur = task.reviews.find((x) => x.id === r.id);
    const l = line(cur.agent);
    if (l !== last) console.log((last = l));
    if (cur.result) {
      console.log(`\n${'#'.padEnd(3)}${'Agent'.padEnd(9)}分数  理由`);
      cur.result.scores.forEach((x, i) =>
        console.log(`${String(i + 1).padEnd(3)}${x.agentId.padEnd(9)}${String(x.score).padEnd(6)}${x.reason}${x.guess ? `  ｜猜作者 ${x.guessRight ? '✓' : '✗'} ${x.guess}` : ''}`),
      );
      const g = cur.result.guesses;
      if (g) console.log(`\n作者猜测：猜中 ${g.right}/${g.total}${g.self === undefined ? '' : g.self ? '，认出了自己' : '，没认出自己'}`);
      if (cur.result.summary) console.log(`\n${cur.result.summary}`);
      const { aggregateAnswerFile } = await import('../src/review.mjs');
      const answer = aggregateAnswerFile(cur.agent.workspace);
      if (answer) console.log(`\n综合答案：${answer}`);
      return;
    }
    if (cur.agent.status === 'failed') throw new Error(cur.agent.error?.message ?? 'review failed');
  }
}

async function clean() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { delete: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } } });
  const { SPIKES_ROOT, cleanSessions, findSessions } = await import('../src/clean.mjs');
  const roots = positionals.length ? await Promise.all(positionals.map(taskDir)) : [SPIKES_ROOT];
  const found = await findSessions(roots);
  console.log(`Sessions in ${roots.join(', ')}:`);
  for (const [host, list] of Object.entries(found)) {
    console.log(`  ${host} (${list.length})`);
    for (const x of list) console.log(`    ${x.title.slice(0, 50).padEnd(50)} ${path.relative(HOME, x.cwd ?? '')}`);
  }
  const action = values.delete ? 'delete the Codex threads and Antigravity conversations for good, archive the Cursor sessions' : 'archive the Codex threads, Cursor sessions and Antigravity conversations';
  if (!values.yes) return console.log(`\nDry run. \`fanout clean ${positionals.join(' ')} --yes\` will ${action}.`);
  const done = await cleanSessions(found, { remove: values.delete, log: (t) => console.log(`  ! ${t}`) });
  console.log(`\nCodex: ${done.codex}/${found.codex.length} ${values.delete ? 'deleted' : 'archived'} · Cursor: ${done.cursor}/${found.cursor.length} archived · Antigravity: ${done.antigravity}/${found.antigravity.length} ${values.delete ? 'deleted' : 'archived'}`);
  if (found.claude.length) {
    console.log(`Claude: ${found.claude.length} left as they are — the desktop offers no outside way to archive them. Archive them in its sidebar (right-click → Archive), or ask a Claude session in the desktop to do it.`);
  }
}

async function quota() {
  const { readQuota } = await import('../src/quota.mjs');
  const q = await readQuota({ maxAgeMs: 0 });
  for (const [host, d] of Object.entries({ Claude: q.claude, Codex: q.codex, Cursor: q.cursor, Antigravity: q.antigravity })) {
    console.log(`${host}${d.plan ? ` (${d.plan})` : ''}`);
    if (d.error) console.log(`  读取失败：${d.error}`);
    for (const w of d.windows ?? []) console.log(`  ${w.label.padEnd(16)} ${String(w.usedPercent).padStart(3)}%${w.resets ? `  ${w.resets} 重置` : ''}`);
    if (d.link) console.log(`  ${d.note ?? '用量页'}：${d.link}`);
  }
}

async function doctor() {
  const { runDoctor } = await import('../src/server.mjs');
  const result = await runDoctor();
  let bad = 0;
  for (const [host, checks] of Object.entries(result)) {
    console.log(host);
    for (const c of checks) {
      const mark = c.ok ? '✓' : c.warnOnly ? '!' : '✗';
      if (!c.ok && !c.warnOnly) bad++;
      console.log(`  ${mark} ${c.name}: ${c.detail}${!c.ok && c.fix ? `  → ${c.fix}` : ''}`);
    }
  }
  process.exit(bad ? 1 : 0);
}

async function setup() {
  const { values } = parseArgs({ args: rest, options: { undo: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } } });
  const { launcherPlan, installLaunchers, uninstallLaunchers, appEntryPlan, installAppEntry, uninstallAppEntry, CDP_PORT, AGY_CDP_PORT } = await import('../src/setup.mjs');
  const plan = launcherPlan();
  const entry = appEntryPlan();
  if (values.undo) {
    const files = [...plan.filter((p) => p.installed).map((p) => p.dest), ...(entry.installed ? [entry.dest] : [])];
    console.log(`remove: ${files.join(', ') || '(nothing installed)'}`);
  } else {
    const list = (app) => plan.filter((p) => p.app === app && p.content).map((p) => `  ${p.dest}${p.foreign ? ' (existing file backed up)' : ''}`);
    console.log(`write Cursor launchers with --remote-debugging-port=${CDP_PORT} (copies of the system ones):\n${list('cursor').join('\n')}`);
    if (list('antigravity').length) console.log(`write the Antigravity launcher with --remote-debugging-port=${AGY_CDP_PORT} (to open one conversation from the board):\n${list('antigravity').join('\n')}`);
    console.log(`write fanout's app entry (app-grid launcher + notification icon):\n  ${entry.dest}`);
    console.log('then quit Cursor and Antigravity completely (no conversation running) and reopen them from the app menu.');
  }
  if (!values.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ok = (await rl.question('proceed? [y/N] ')).trim().toLowerCase() === 'y';
    rl.close();
    if (!ok) return;
  }
  if (values.undo) {
    await uninstallLaunchers();
    await uninstallAppEntry();
  } else {
    await installLaunchers();
    await installAppEntry();
  }
  console.log('done');
}

async function serveCommand() {
  const { values } = parseArgs({ args: rest, options: { port: { type: 'string' }, open: { type: 'boolean' } } });
  const port = Number(values.port ?? defaultPort);
  const { serve } = await import('../src/server.mjs');
  await serve({ port });
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }));
  console.log(`fanout on http://127.0.0.1:${port}/`);
  if (values.open) spawnDetached('gio', ['open', `http://127.0.0.1:${port}/`]);
}

async function start({ open }) {
  const { values } = parseArgs({ args: rest, options: { port: { type: 'string' } } });
  const port = Number(values.port ?? defaultPort);
  const started = await ensureServer(port);
  if (!started) console.log(`fanout already running on http://127.0.0.1:${port}/`);
  if (open) spawnDetached('gio', ['open', `http://127.0.0.1:${port}/`]);
}

async function stop() {
  const { values } = parseArgs({ args: rest, options: { force: { type: 'boolean' } } });
  const info = readJson(PID_FILE);
  const ours = info?.pid && isAlive(info.pid) && fs.readFileSync(`/proc/${info.pid}/cmdline`, 'utf8').includes('fanout.mjs');
  if (!ours) return console.log('fanout server is not running');
  // Dispatches and headless Codex turns live inside the server process: stopping it kills them.
  const { tasks } = await api(info.port, 'GET', '/api/state').catch(() => ({ tasks: [] }));
  const inFlight = tasks.flatMap((t) =>
    [...t.agents, ...(t.reviews ?? []).map((r) => r.agent), ...(t.metaReviews ?? []).map((m) => m.agent)]
      .filter((a) => a.status === 'dispatching' || (a.route === 'headless' && a.status === 'running' && a.handoff === 'pending') || ['queued', 'sending'].includes(a.followUp?.state))
      .map((a) => `${t.name}/${a.id}`)
      .concat((t.steers ?? []).flatMap((st) => Object.entries(st.results ?? {}).filter(([, r]) => ['queued', 'sending'].includes(r.state)).map(([id]) => `${t.name}/${id} (插话 #${st.n})`))),
  );
  if (inFlight.length && !values.force) {
    throw new Error(`still running inside the server: ${inFlight.join(', ')} — wait, or use --force (they will be interrupted)`);
  }
  process.kill(info.pid, 'SIGTERM');
  for (let i = 0; i < 20 && isAlive(info.pid); i++) await sleep(150);
  fs.rmSync(PID_FILE, { force: true });
  console.log(`stopped fanout server (pid ${info.pid})`);
}

const commands = {
  undefined: () => start({ open: true }),
  open: () => start({ open: true }),
  start: () => start({ open: false }),
  stop,
  serve: serveCommand,
  send,
  add,
  followup,
  review,
  meta,
  organize,
  clean,
  quota,
  doctor,
  setup,
};
if (!Object.hasOwn(commands, String(command))) {
  console.log('usage: fanout | fanout start | stop | serve [--open] | send -t <Task> [options] [query] | add <Task> -a agents | followup <Task> [text] | review <Task> [-r agent] | meta <Task> [-r agent] | organize <Task> | clean [Task] [--yes] | quota | doctor | setup [--undo]');
  process.exit(['help', '--help', '-h'].includes(command) ? 0 : 1);
}
commands[String(command)]().catch((err) => {
  console.error(`fanout ${command}: ${err.message}`);
  process.exit(1);
});
