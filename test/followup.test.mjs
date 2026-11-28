import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('readTranscript reports when the latest prompt and answer happened, ignoring meta records', async () => {
  const { readTranscript } = await import('../src/hosts/claude.mjs');
  const dir = tmp('fanout-tr-');
  const file = path.join(dir, 't.jsonl');
  const rec = (r) => `${JSON.stringify(r)}\n`;
  fs.writeFileSync(
    file,
    rec({ type: 'user', timestamp: '2026-11-02T10:00:00.000Z', message: { content: 'first' } }) +
      rec({ type: 'assistant', timestamp: '2026-11-02T10:01:00.000Z', message: { content: [{ type: 'text', text: 'one' }], stop_reason: 'end_turn' } }) +
      rec({ type: 'user', isMeta: true, timestamp: '2026-11-02T10:05:00.000Z', message: { content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] } }),
  );
  let t = readTranscript(file);
  assert.equal(t.lastPromptAt, Date.parse('2026-11-02T10:00:00.000Z'));
  assert.equal(t.lastEndAt, Date.parse('2026-11-02T10:01:00.000Z'));
  assert.equal(t.turnEnded, true, 'a meta record does not open a new turn');
  fs.appendFileSync(file, rec({ type: 'user', timestamp: '2026-11-02T10:10:00.000Z', message: { content: 'follow-up' } }));
  t = readTranscript(file);
  assert.equal(t.lastPromptAt, Date.parse('2026-11-02T10:10:00.000Z'));
  assert.equal(t.turnEnded, false);
  fs.rmSync(dir, { recursive: true });
});

/** A stand-in for the Codex desktop's IPC router plus one window that owns thread T1. */
function fakeRouter(socketPath, seen) {
  const frame = (msg) => {
    const body = Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    return Buffer.concat([head, body]);
  };
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        const msg = JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString());
        buf = buf.subarray(4 + buf.readUInt32LE(0));
        seen.push(msg);
        const reply = (extra) => sock.write(frame({ type: 'response', requestId: msg.requestId, method: msg.method, ...extra }));
        if (msg.method === 'initialize') reply({ resultType: 'success', handledByClientId: 'c1', result: { clientId: 'c1' } });
        else if (msg.method === 'thread-owner-discovery') {
          if (msg.params.conversationId === 'T1') reply({ resultType: 'success', handledByClientId: 'owner-window', result: { supportsUntrustedAppInput: true } });
          else reply({ resultType: 'error', error: 'no-client-found' });
        } else if (msg.method === 'thread-follower-start-turn') reply({ resultType: 'success', handledByClientId: 'owner-window', result: { turn: { id: 'turn-2', status: 'inProgress' } } });
      }
    });
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

test('Codex IPC client: initialize, find the owning window, hand it the follow-up turn', async () => {
  const { connectIpc, findThreadOwner, startFollowerTurn } = await import('../src/codex-ipc.mjs');
  const dir = tmp('fanout-ipc-');
  const socket = path.join(dir, 'ipc.sock');
  const seen = [];
  const server = await fakeRouter(socket, seen);
  const ipc = await connectIpc({ socket });
  assert.equal(ipc.clientId, 'c1');
  assert.equal(await findThreadOwner(ipc, 'T0'), null);
  assert.equal(await findThreadOwner(ipc, 'T1'), 'owner-window');
  const result = await startFollowerTurn(ipc, { owner: 'owner-window', threadId: 'T1', text: 'and now?' });
  assert.equal(result.turn.id, 'turn-2');
  const start = seen.find((m) => m.method === 'thread-follower-start-turn');
  assert.equal(start.version, 2);
  assert.equal(start.targetClientId, 'owner-window');
  assert.deepEqual(start.params, { conversationId: 'T1', turnStart: { request: { threadId: 'T1', input: [{ type: 'text', text: 'and now?', text_elements: [] }] }, context: {} } });
  assert.equal(seen.find((m) => m.method === 'thread-owner-discovery').version, 1);
  ipc.close();
  server.close();
  fs.rmSync(dir, { recursive: true });
});

test('createFollowUp: idle Sessions only, round numbers, attachment names that do not clash', async () => {
  const { createFollowUp, followUpBlocker, PROMPTS_DIR } = await import('../src/task.mjs');
  const parent = tmp('fanout-task-');
  const dir = path.join(parent, 'T');
  fs.mkdirSync(dir);
  const kept = path.join(parent, 'A_public-context', PROMPTS_DIR);
  fs.mkdirSync(path.dirname(kept));
  const agent = (id, extra) => ({ id, host: 'codex', workspace: path.join(dir, `T-${id}`), status: 'idle', ids: { threadId: id }, ...extra });
  const task = { name: 'T', dir, attachments: ['notes.md'], agents: [agent('a'), agent('b', { status: 'running' }), agent('c', { ids: {}, status: 'failed' })] };
  for (const a of task.agents) fs.mkdirSync(a.workspace);
  const src = path.join(dir, 'notes.md');
  fs.writeFileSync(src, 'v2');

  const fu = createFollowUp(task, { text: 'Why?', attachments: [{ name: 'notes.md', path: src }] });
  assert.equal(fu.round, 2);
  assert.deepEqual(fu.agentIds, ['a']);
  assert.deepEqual(fu.notSent.map((x) => x.id), ['b', 'c']);
  assert.deepEqual(fu.attachments, ['_notes.md'], 'round 1 already has notes.md');
  assert.equal(fs.readFileSync(path.join(dir, 'T-a', '_inputs', '_notes.md'), 'utf8'), 'v2');
  assert.match(fs.readFileSync(path.join(dir, 'followup-2.md'), 'utf8'), /^Why\?\n\n附件.*\n- _inputs\/_notes\.md$/s);
  assert.deepEqual(task.agents[0].followUp, { round: 2, state: 'queued' });
  assert.equal(followUpBlocker(task.agents[0]), '上一条追问还没发完');
  assert.throws(() => createFollowUp(task, { text: 'again', agentIds: ['a'] }), /no Agent can take a Follow-up/);

  task.agents[0].followUp.state = 'answered';
  assert.equal(createFollowUp(task, { text: 'third' }).round, 3);
  assert.ok(fs.existsSync(path.join(dir, 'task.json')));
  // what the user wrote, kept in the project's public context: no list of Attachments, _2 for a second one that day
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.deepEqual(fs.readdirSync(kept).sort(), [`${today}_T.md`, `${today}_T_2.md`]);
  assert.equal(fs.readFileSync(path.join(kept, `${today}_T.md`), 'utf8'), 'Why?');
  assert.equal(fs.readFileSync(path.join(kept, `${today}_T_2.md`), 'utf8'), 'third');
  fs.rmSync(parent, { recursive: true });
});

test('a round is settled when every Agent answered, was skipped, or failed', async () => {
  const { followUpDoneMessage, followUpSettled } = await import('../src/notify.mjs');
  const task = { name: 'T', agents: [{ id: 'a', followUp: { round: 2, state: 'answered' } }, { id: 'b', followUp: { round: 2, state: 'sent' } }] };
  const fu = { round: 2, agentIds: ['a', 'b'] };
  assert.equal(followUpSettled(task, fu), false);
  task.agents[1].followUp.state = 'skipped';
  assert.equal(followUpSettled(task, fu), true);
  assert.deepEqual(followUpDoneMessage(task, fu), { title: 'T · 第 2 轮答完', body: '1 个 Agent 答完，b 没发送' });
});

test('typedPrompt keeps what the user typed and drops text the tools injected', async () => {
  const { readTranscript, typedPrompt } = await import('../src/hosts/claude.mjs');
  const user = (content) => ({ type: 'user', message: { content } });
  // the desktop prepends a reminder to the first message typed after an import
  assert.equal(typedPrompt(user('<system-reminder>\nNow in the desktop app\n</system-reminder>\nAnd round 2?')), 'And round 2?');
  assert.equal(typedPrompt(user([{ type: 'text', text: '<task-notification>\nbg job done\n</task-notification>' }])), '');
  assert.equal(typedPrompt(user('<command-name>/usage</command-name>\n<command-message>usage</command-message>')), '');
  // a background-task notice is not a new prompt, so it cannot pass for a pasted Follow-up
  const dir = tmp('fanout-tp-');
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', timestamp: '2026-11-02T10:00:00.000Z', message: { content: 'question' } },
    { type: 'assistant', timestamp: '2026-11-02T10:01:00.000Z', message: { content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
    { type: 'user', timestamp: '2026-11-02T10:02:00.000Z', message: { content: '<task-notification>done</task-notification>' } },
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.equal(readTranscript(file).lastPromptAt, Date.parse('2026-11-02T10:00:00.000Z'));
  fs.rmSync(dir, { recursive: true });
});

test('turnsForRound finds a round by its prompt and stops before the next one', async () => {
  const { turnsForRound } = await import('../src/review.mjs');
  const prompts = ['Q1: read the papers', 'Q2: and the code?', 'Q3: summarize'];
  const turns = [
    { prompt: 'Q1: read  the papers', answer: 'a1' }, // whitespace differs
    { prompt: '请继续', answer: 'a1b' }, // typed in the GUI, not a round
    { prompt: 'Q2: and the code?', answer: 'a2' },
    { prompt: 'Q3: summarize', answer: 'a3' },
  ];
  assert.deepEqual(turnsForRound(turns, prompts, 1), { turns: turns.slice(0, 2), focus: 0 });
  assert.deepEqual(turnsForRound(turns, prompts, 2), { turns: turns.slice(0, 3), focus: 2 });
  assert.deepEqual(turnsForRound(turns, prompts, 3), { turns, focus: 3 });
  // no rounds yet: a round-1 Review keeps the whole conversation, as before
  assert.deepEqual(turnsForRound(turns, prompts.slice(0, 1), 1), { turns, focus: 0 });
  // the user edited the pasted text: no marker, nothing cut away
  assert.equal(turnsForRound(turns, ['Q1: read the papers', 'Q2 (edited)'], 2).focus, -1);
});

test('typedPrompt unwraps the desktop\'s <pasted_content> tags', async () => {
  const { typedPrompt } = await import('../src/hosts/claude.mjs');
  const r = { type: 'user', message: { content: '<pasted_content id="e91b">\nline one\nline two\n</pasted_content id="e91b">' } };
  assert.equal(typedPrompt(r), 'line one\nline two');
});

test('publicContextOf / keepPrompt: the nearest public-context folder up the tree; none, nothing kept', async () => {
  const { publicContextOf, keepPrompt, PROMPTS_DIR } = await import('../src/task.mjs');
  const root = tmp('fanout-ctx-');
  const task = { name: 'T', dir: path.join(root, 'Project', 'MultiAgents', 'T') };
  fs.mkdirSync(task.dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'Project', 'public-context.html'), 'a file, not the folder');
  assert.equal(publicContextOf(task.dir), null);
  assert.equal(keepPrompt(task, 'q'), null);
  fs.mkdirSync(path.join(root, 'Project', 'A_public-context'));
  assert.equal(publicContextOf(task.dir), path.join(root, 'Project', 'A_public-context'));
  const at = new Date(2026, 10, 25, 0, 6); // local time
  assert.equal(keepPrompt(task, 'q', at), path.join(root, 'Project', 'A_public-context', PROMPTS_DIR, '2026-11-25_T.md'));
  assert.equal(keepPrompt(task, 'follow-up', new Date(2026, 10, 25, 14, 25)), path.join(root, 'Project', 'A_public-context', PROMPTS_DIR, '2026-11-25_T_2.md'));
  fs.rmSync(root, { recursive: true });
});

test('addAgents: same Task, new Workspaces with the round-1 Attachments, only Agents it lacks', async () => {
  const { addAgents } = await import('../src/task.mjs');
  const dir = tmp('fanout-add-');
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: { codex: { route: 'headless' } }, agents: [
    { id: 'a', host: 'claude', model: 'm1' },
    { id: 'b', host: 'codex', model: 'm2', effort: 'max', maxEffort: 'max' },
  ] }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    const wsA = path.join(dir, 'T-a');
    fs.mkdirSync(path.join(wsA, '_inputs'), { recursive: true });
    fs.writeFileSync(path.join(wsA, '_inputs', 'data.csv'), 'x,y\n');
    const task = { name: 'T', dir, attachments: ['data.csv'], agents: [{ id: 'a', host: 'claude', workspace: wsA }] };
    const added = await addAgents(task, { agentIds: ['a', 'b'] });
    assert.deepEqual(added.map((x) => x.id), ['b']);
    assert.equal(added[0].workspace, path.join(dir, 'T-b'));
    assert.equal(added[0].route, 'headless');
    assert.equal(added[0].maxEffort, 'max');
    assert.ok(added[0].addedAt);
    assert.equal(fs.readFileSync(path.join(dir, 'T-b', '_inputs', 'data.csv'), 'utf8'), 'x,y\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8')).agents.map((x) => x.id), ['a', 'b']);
    await assert.rejects(addAgents(task, { agentIds: ['a', 'b'] }), /no new Agents/);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});

test('addAgents: an Agent the Task has under a former id is not added again', async () => {
  const { addAgents } = await import('../src/task.mjs');
  const dir = tmp('fanout-add-');
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: {}, agents: [{ id: 'astra', was: ['astra6.2'], host: 'codex', model: 'gpt-6.2-astra' }] }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    const task = { name: 'T', dir, attachments: [], agents: [{ id: 'astra6.2', host: 'codex', workspace: path.join(dir, 'T-astra6.2') }] };
    await assert.rejects(addAgents(task, { agentIds: ['astra'] }), /no new Agents/);
    await assert.rejects(addAgents(task, { agentIds: ['astra6.2'] }), /no new Agents/);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});

test('scoreStats: average and rank per round, self-scores marked and left out of meanOthers', async () => {
  const { scoreStats } = await import('../src/review.mjs');
  const scores = (list) => ({ scores: list.map(([agentId, score]) => ({ agentId, score })) });
  const task = {
    agents: [{ id: 'a', model: 'm-a' }, { id: 'b', model: 'm-b[effort=max]' }, { id: 'c', model: 'm-c' }],
    reviews: [
      { id: 'review', reviewerId: 'b', round: 1, agent: { model: 'm-b' }, result: scores([['a', 8], ['b', 9], ['c', 6]]) },
      { id: 'review2', reviewerId: 'c', agent: { model: 'm-c' }, result: scores([['a', 7], ['b', 6], ['c', 7]]) }, // old: no round = 1
      { id: 'review3', reviewerId: 'a', round: 2, agent: { model: 'm-a' }, result: scores([['a', 10]]) },
      { id: 'review4', reviewerId: 'a', round: 1, agent: { model: 'm-a' }, result: null }, // not finished
    ],
  };
  const st = scoreStats(task, 1);
  assert.deepEqual(st.reviews.map((r) => [r.id, r.own]), [['review', 7.5], ['review2', 6.5]]); // by the Reviewer's own average
  // a and b tie on 7.5 (shared rank 1); a comes first because b's 9 was its own Reviewer's model
  assert.deepEqual(st.rows.map((r) => [r.agentId, r.mean, r.rank]), [['a', 7.5, 1], ['b', 7.5, 1], ['c', 6.5, 3]]);
  assert.equal(st.rows[1].meanOthers, 6);
  assert.deepEqual(st.rows[1].scores.map((s) => s.self), [true, false]);
  assert.equal(scoreStats(task, 2).rows[0].mean, 10);
});

test('createMetaReview: named Answers, each finished Review\'s own files, an index with the scores side by side', async () => {
  const { createMetaReview } = await import('../src/review.mjs');
  const dir = tmp('fanout-meta-');
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: {}, agents: [{ id: 'judge', name: 'Judge 1', host: 'none', model: 'j-1' }] }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    fs.writeFileSync(path.join(dir, 'query.md'), 'What now?');
    const agent = (id) => ({ id, host: 'none', model: `m-${id}`, workspace: path.join(dir, `T-${id}`), ids: { x: 1 }, status: 'idle' });
    const rws = path.join(dir, 'T-review');
    fs.mkdirSync(path.join(rws, 'answers', 'A_files'), { recursive: true });
    for (const [f, text] of [['answer.html', '<p>best</p>'], ['scores.json', '{}'], ['notes.md', 'free notes'], ['ANSWERS.md', 'given'], ['answers/A_files/x.txt', 'given']]) fs.writeFileSync(path.join(rws, f), text);
    const review = { id: 'review', reviewerId: 'judge', round: 1, blind: true, mapping: { A: 'b', B: 'a' }, agent: { host: 'none', model: 'j-1', workspace: rws }, result: { summary: 'b wins', scores: [{ agentId: 'b', score: 9 }, { agentId: 'a', score: 5 }] } };
    const task = { name: 'T', dir, agents: [agent('a'), agent('b')], reviews: [review] };
    const meta = await createMetaReview(task, { reviewerId: 'judge', round: 1 });
    const ws = path.join(dir, 'T-meta');
    assert.equal(meta.id, 'meta');
    assert.deepEqual(meta.reviewIds, ['review']);
    assert.equal(meta.agent.workspace, ws);
    assert.equal(meta.agent.memory, true); // the Meta-reviewer keeps its Host app's memory; Reviewers do not
    assert.match(fs.readFileSync(path.join(ws, 'ANSWERS.md'), 'utf8'), /# 回答 a\b/); // named, not blind
    const metaPromptText = fs.readFileSync(path.join(ws, 'META_PROMPT.md'), 'utf8');
    assert.match(metaPromptText, /REVIEWS\.md/);
    assert.match(metaPromptText, /说说你的看法，然后回答这个问题/); // look at everything first, then answer
    const [answerPart, handoffPart] = metaPromptText.split('\n\n回答之前，');
    assert.doesNotMatch(answerPart, /说人话|大白话|总结|对话里|写文件/); // flat: no tone, content or delivery instructions
    assert.match(handoffPart, /HANDOFF\.md/); // the one file it is asked for, the Handoff doc
    // with the user's handoff skill when it has one: copied in, and named in the prompt
    assert.equal(fs.existsSync(path.join(ws, 'skills', 'handoff', 'SKILL.md')), /skills\/handoff\/SKILL\.md/.test(handoffPart));
    const index = fs.readFileSync(path.join(ws, 'REVIEWS.md'), 'utf8');
    assert.match(index, /A = b，B = a/);
    assert.match(index, /\| b \| 9 \| 9 \|/);
    assert.equal(fs.readFileSync(path.join(ws, 'reviews', 'review', 'notes.md'), 'utf8'), 'free notes');
    assert.ok(fs.existsSync(path.join(ws, 'reviews', 'review', 'answer.html')));
    assert.ok(!fs.existsSync(path.join(ws, 'reviews', 'review', 'ANSWERS.md'))); // what the Reviewer was given stays out
    assert.ok(!fs.existsSync(path.join(ws, 'reviews', 'review', 'answers')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8')).metaReviews[0].id, 'meta');
    await assert.rejects(createMetaReview({ ...task, reviews: [] }, { reviewerId: 'judge' }), /no finished Review/);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});

test('Antigravity plannerConfig: memory off leaves out user-level rules, nothing else', async () => {
  const { plannerConfig } = await import('../src/antigravity-protocol.mjs');
  assert.deepEqual(plannerConfig('M1'), { plannerConfig: { requestedModel: { model: 'M1' } } });
  assert.deepEqual(plannerConfig('M1', { memory: false }), {
    plannerConfig: { requestedModel: { model: 'M1' }, customizationDiscoveryConfig: { rules: { inheritUser: false } } },
  });
  assert.deepEqual(plannerConfig(null, { memory: false }).plannerConfig.requestedModel, undefined);
});

test('addToProject: creates "fanout/<Task>" once, then adds folders and conversations without duplicates', async () => {
  const { addToProject, deleteProject } = await import('../src/antigravity-protocol.mjs');
  // a fake language server that behaves like the real one (probed 2026-11-19)
  const projects = new Map();
  let n = 0;
  const calls = [];
  const rpc = async (method, body) => {
    calls.push(method);
    if (method === 'ListProjects') return { projectIds: [...projects.keys(), 'outside-of-project'] };
    if (method === 'ReadProject') return { project: structuredClone(projects.get(body.id)) };
    if (method === 'CreateProject') {
      assert.ok(body.project.id, 'CreateProject needs a client-side id');
      const id = `srv-${++n}`; // the server assigns its own
      projects.set(id, { ...structuredClone(body.project), id });
      return {};
    }
    if (method === 'UpdateProject') {
      const p = projects.get(body.project.id);
      p.projectResources = body.project.projectResources; // replaced
      p.projectConversations.conversations.push(...body.project.projectConversations.conversations); // appended
      return {};
    }
    if (method === 'DeleteProject') return projects.delete(body.id), {};
    throw new Error(method);
  };
  const id = await addToProject('fanout/T', { conversationId: 'c1', folder: '/t/T-a' }, rpc);
  assert.equal(id, 'srv-1');
  await addToProject('fanout/T', { conversationId: 'c2', folder: '/t/T-b' }, rpc);
  await addToProject('fanout/T', { conversationId: 'c2', folder: '/t/T-b' }, rpc); // again: no change, no call
  const p = projects.get('srv-1');
  assert.deepEqual(p.projectResources.resources.map((r) => r.folderUri), ['file:///t/T-a', 'file:///t/T-b']);
  assert.deepEqual(p.projectConversations.conversations.map((c) => c.conversationId), ['c1', 'c2']);
  assert.equal(calls.filter((c) => c === 'UpdateProject').length, 1);
  assert.equal(await deleteProject('fanout/T', rpc), true);
  assert.equal(projects.size, 0);
});

test('scoreStats orders Reviewer columns by the Reviewer\'s own average; a Reviewer that did not answer goes last', async () => {
  const { scoreStats } = await import('../src/review.mjs');
  const scored = (list) => ({ scores: list.map(([agentId, score]) => ({ agentId, score })) });
  const task = {
    agents: [{ id: 'opus', model: 'claude-opus-5-5' }, { id: 'carbon', model: 'gemini-4-carbon' }, { id: 'opus-agy', model: 'claude-opus-5-5' }],
    reviews: [
      { id: 'review', reviewerId: 'outsider', agent: { model: 'x-1' }, result: scored([['opus', 9], ['carbon', 9], ['opus-agy', 9]]) },
      { id: 'review2', reviewerId: 'carbon', agent: { model: 'gemini-4-carbon' }, result: scored([['opus', 3], ['carbon', 3], ['opus-agy', 3]]) },
      { id: 'review3', reviewerId: 'opus', agent: { model: 'claude-opus-5-5' }, result: scored([['opus', 9], ['carbon', 3], ['opus-agy', 6]]) },
    ],
  };
  const st = scoreStats(task, 1);
  assert.deepEqual(st.rows.map((r) => [r.agentId, r.mean]), [['opus', 7], ['opus-agy', 6], ['carbon', 5]]);
  assert.deepEqual(st.reviews.map((r) => [r.reviewerId, r.own]), [['opus', 7], ['carbon', 5], ['outsider', null]]);
});

test('metaOutput: what the Meta-reviewer wrote besides the chat; its single Markdown file becomes the note', async () => {
  const { metaOutput } = await import('../src/review.mjs');
  const ws = tmp('fanout-metaout-');
  for (const [f, text] of [['ANSWERS.md', 'given'], ['REVIEWS.md', 'given'], ['META_PROMPT.md', 'given'], ['META_REVIEW.md', 'ours'], ['answers/a_files/x.md', 'given'], ['reviews/review/answer.html', 'given']]) {
    fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
    fs.writeFileSync(path.join(ws, f), text);
  }
  assert.deepEqual(metaOutput(ws), { files: [], handoff: null, note: null });
  fs.writeFileSync(path.join(ws, 'verdict.md'), '# 看法\n\n…');
  assert.deepEqual(metaOutput(ws).note, { rel: 'verdict.md', text: '# 看法\n\n…' });
  fs.writeFileSync(path.join(ws, 'chart.html'), '<p>');
  assert.equal(metaOutput(ws).files.length, 2);
  fs.writeFileSync(path.join(ws, 'more.md'), 'b');
  assert.equal(metaOutput(ws).note, null); // two Markdown files: no single note, only the folder button
});

test('review prompt stays flat: what is where and what to hand back, no steering phrases', async () => {
  const { createReview } = await import('../src/review.mjs');
  const dir = tmp('fanout-rprompt-');
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: {}, agents: [{ id: 'judge', name: 'Judge 1', host: 'none', model: 'j-1' }] }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    fs.writeFileSync(path.join(dir, 'query.md'), 'What now?');
    const agent = (id) => ({ id, host: 'none', model: `m-${id}`, workspace: path.join(dir, `T-${id}`), ids: { x: 1 }, status: 'idle' });
    const review = await createReview({ name: 'T', dir, agents: [agent('a'), agent('b')] }, { reviewerId: 'judge', blind: true });
    const text = fs.readFileSync(review.agent.queryFile, 'utf8');
    assert.match(text, /answer\.html/);
    assert.match(text, /scores\.json/);
    assert.doesNotMatch(text, /集各家之长|推翻|随你|由你决定|说人话|大白话/);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});

test('an image-only message counts as the user\'s turn; a Meta-review cut off by an API error takes the next turn', async () => {
  const { typedPrompt, isHumanPrompt } = await import('../src/hosts/claude.mjs');
  const { metaAnswer } = await import('../src/review.mjs');
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } };
  const afterImport = { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>\nnow in the desktop\n</system-reminder>' }, image] } };
  assert.equal(isHumanPrompt(afterImport), true);
  assert.equal(typedPrompt(afterImport), '（图片）');
  assert.equal(typedPrompt({ type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] } }), '');
  assert.equal(isHumanPrompt({ type: 'user', message: { content: [{ type: 'tool_result', content: [image] }] } }), false);
  assert.equal(metaAnswer([{ answer: 'the review' }, { answer: 'reply to a later question' }]), 'the review');
  assert.equal(metaAnswer([{ answer: 'checking…', cut: true }, { answer: 'the review' }, { answer: 'later' }]), 'the review');
  assert.equal(metaAnswer([{ answer: 'checking…', cut: true }]), 'checking…');
  assert.equal(metaAnswer([]), '');
});

test('ensureProject: the Task\'s Project exists, with each Workspace folder, before a conversation starts in it', async () => {
  const { ensureProject } = await import('../src/antigravity-protocol.mjs');
  const projects = new Map();
  let n = 0;
  const rpc = async (method, body) => {
    if (method === 'ListProjects') return { projectIds: [...projects.keys(), 'outside-of-project'] };
    if (method === 'ReadProject') return { project: structuredClone(projects.get(body.id)) };
    if (method === 'CreateProject') return projects.set(`srv-${++n}`, { ...structuredClone(body.project), id: `srv-${n}`, projectConversations: { conversations: [] } }), {};
    if (method === 'UpdateProject') {
      const p = projects.get(body.project.id);
      p.projectResources = body.project.projectResources;
      p.projectConversations.conversations.push(...body.project.projectConversations.conversations);
      return {};
    }
    throw new Error(method);
  };
  assert.equal(await ensureProject('fanout/T', '/t/T-a', rpc), 'srv-1');
  assert.equal(await ensureProject('fanout/T', '/t/T-b', rpc), 'srv-1');
  assert.equal(await ensureProject('fanout/T', '/t/T-b', rpc), 'srv-1');
  assert.deepEqual(projects.get('srv-1').projectResources.resources.map((r) => r.folderUri), ['file:///t/T-a', 'file:///t/T-b']);
  assert.deepEqual(projects.get('srv-1').projectConversations.conversations, []);
});

test('copyIntoProject: a full copy goes into the Project and the original is archived; otherwise nothing changes', async () => {
  const { copyIntoProject } = await import('../src/antigravity-protocol.mjs');
  const make = ({ status = 'CASCADE_RUN_STATUS_IDLE', projectId = '', dropSteps = 0 } = {}) => {
    const convs = { old: { steps: 5, status, projectId, annotations: { title: 'T-carbon', permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' } } };
    const rpc = async (method, body) => {
      if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: Object.fromEntries(Object.entries(convs).map(([id, c]) => [id, { status: c.status, annotations: c.annotations, trajectoryMetadata: { projectId: c.projectId } }])) };
      if (method === 'GetCascadeTrajectory') return { trajectory: { steps: Array(convs[body.cascadeId].steps).fill({}) } };
      if (method === 'StartCascade') {
        const base = convs[body.baseTrajectoryIdentifier.cascadeId];
        convs.copy = { steps: base.steps - dropSteps, status: 'CASCADE_RUN_STATUS_IDLE', projectId: body.projectEnvConfig.projectId, annotations: {} };
        return { cascadeId: 'copy' };
      }
      if (method === 'UpdateConversationAnnotations') return body.cascadeIds.forEach((id) => Object.assign(convs[id].annotations, body.annotations)), {};
      throw new Error(method);
    };
    return { convs, rpc };
  };
  let { convs, rpc } = make();
  assert.equal(await copyIntoProject({ id: 'old', workspace: '/t/T-carbon', projectId: 'P' }, rpc), 'copy');
  assert.equal(convs.old.annotations.archived, true);
  assert.deepEqual(convs.copy.annotations, { title: 'T-carbon', permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' });
  assert.equal(convs.copy.projectId, 'P');
  ({ convs, rpc } = make({ dropSteps: 1 }));
  await assert.rejects(copyIntoProject({ id: 'old', workspace: '/t/T-carbon', projectId: 'P' }, rpc), /4 of 5 steps/);
  assert.equal(convs.old.annotations.archived, undefined); // the original stays as it was
  assert.equal(convs.copy.annotations.archived, true); // the incomplete copy is put away
  ({ convs, rpc } = make({ projectId: 'P' }));
  assert.equal(await copyIntoProject({ id: 'old', workspace: '/t/T-carbon', projectId: 'P' }, rpc), 'old');
  ({ convs, rpc } = make());
  convs.old.annotations.archived = true;
  assert.equal(await copyIntoProject({ id: 'old', workspace: '/t/T-carbon', projectId: 'P' }, rpc), 'old'); // archived: left alone
  assert.equal(convs.copy, undefined);
  ({ convs, rpc } = make({ status: 'CASCADE_RUN_STATUS_RUNNING' }));
  await assert.rejects(copyIntoProject({ id: 'old', workspace: '/t/T-carbon', projectId: 'P' }, rpc), /still running/);
});

test('readRollout: a turn that ends with an error (a usage limit) is reported as such, and a later good turn clears it', async () => {
  const { readRollout } = await import('../src/hosts/codex.mjs');
  const file = path.join(tmp('fanout-rollout-'), 'rollout.jsonl');
  const ev = (ts, payload) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload });
  const limit = { message: 'You’ve hit your usage limit.' };
  fs.writeFileSync(file, [ev('2026-11-19T10:06:38Z', { type: 'task_started' }), ev('2026-11-19T10:06:41Z', { type: 'task_complete', last_agent_message: null, error: limit })].join('\n') + '\n');
  let r = readRollout(file);
  assert.equal(r.status, 'idle');
  assert.equal(r.lastError, limit.message);
  assert.equal(r.summary, null);
  fs.appendFileSync(file, [ev('2026-11-19T11:00:00Z', { type: 'task_started' }), ev('2026-11-19T11:05:00Z', { type: 'task_complete', last_agent_message: 'done' })].join('\n') + '\n');
  r = readRollout(file);
  assert.equal(r.lastError, null);
  assert.equal(r.summary, 'done');
});

test('createMessage: idle Agents get a Follow-up, running ones a Steer only when asked; attachments share names', async () => {
  const { createMessage, messageRoute, PROMPTS_DIR } = await import('../src/task.mjs');
  const parent = tmp('fanout-msg-');
  const dir = path.join(parent, 'MultiAgents', 'T'); // the public context sits higher up
  fs.mkdirSync(dir, { recursive: true });
  const keptDir = path.join(parent, 'PublicContext', PROMPTS_DIR);
  fs.mkdirSync(path.dirname(keptDir));
  const agent = (id, status, extra = {}) => ({ id, host: 'codex', status, workspace: path.join(dir, `T-${id}`), ids: { threadId: id }, ...extra });
  const task = {
    name: 'T',
    dir,
    agents: [agent('idle', 'idle'), agent('busy', 'running'), agent('asking', 'needs-input'), agent('none', 'running', { ids: {} }), agent('broke', 'failed'), agent('pasting', 'idle', { followUp: { round: 2, state: 'waiting' } })],
  };
  assert.deepEqual(task.agents.map((a) => messageRoute(task, a)), ['follow-up', 'steer', 'steer', '还没有会话', '分发失败', '上一条追问还没发完']);

  const src = path.join(dir, 'notes.txt');
  fs.writeFileSync(src, 'n');
  const plain = createMessage(task, { text: 'Next?', attachments: [{ name: 'notes.txt', path: src }] });
  assert.deepEqual(plain.followUp.agentIds, ['idle']);
  assert.equal(plain.steer, null); // a Follow-up never interrupts running Agents unless asked
  assert.deepEqual(plain.notSent.map((x) => x.id), ['busy', 'asking', 'none', 'broke', 'pasting']);
  assert.match(plain.notSent[0].reason, /插话/);

  task.agents[0].followUp = { round: 2, state: 'answered' };
  const both = createMessage(task, { text: 'Also check X', agentIds: ['idle', 'busy', 'asking'], attachments: [{ name: 'notes.txt', path: src }], steer: true });
  assert.equal(both.followUp.round, 3);
  assert.deepEqual(both.steer.agentIds, ['busy', 'asking']);
  assert.equal(both.steer.n, 1);
  assert.deepEqual(both.steer.results, { busy: { state: 'queued' }, asking: { state: 'queued' } });
  assert.match(fs.readFileSync(path.join(dir, 'steer-1.md'), 'utf8'), /Also check X[\s\S]*_notes\.txt/); // round 2 already used notes.txt
  assert.deepEqual(both.followUp.attachments, both.steer.attachments);
  assert.ok(fs.existsSync(path.join(dir, 'T-busy', '_inputs', '_notes.txt')));
  assert.equal(messageRoute(task, task.agents[1]), '上一条插话还没发完'); // until that Steer is sent
  const kept = fs.readdirSync(keptDir).sort().map((f) => fs.readFileSync(path.join(keptDir, f), 'utf8'));
  assert.deepEqual(kept, ['Next?', 'Also check X'], 'one copy per message, even when it went out as a Follow-up and a Steer');

  await assert.rejects(async () => createMessage(task, { text: 'x', agentIds: ['none', 'broke'], steer: true }), /no Agent can take the message/);
});
