import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const T0 = Date.parse('2026-11-19T10:00:00Z');
const at = (minutes) => T0 + minutes * 60_000;
const iso = (minutes) => new Date(at(minutes)).toISOString();

test('newWorkflow: Reviewers are required (a Meta-review reads Reviews); defaults blind, effort max', async () => {
  const { newWorkflow } = await import('../src/workflow.mjs');
  assert.equal(newWorkflow(null, iso(0)), null);
  assert.equal(newWorkflow({ reviewers: [], metaReviewers: ['carbon'] }, iso(0)), null);
  const wf = newWorkflow({ reviewers: ['fable', 'opus', 'fable'], metaReviewers: ['carbon'] }, iso(0));
  assert.deepEqual(wf, { reviewers: ['fable', 'opus'], metaReviewers: ['carbon'], blind: true, effort: 'max', state: 'answers', since: iso(0), reviewIds: [], metaIds: [], errors: [] });
});

test('workflowStep, round 1: wait for every first turn, or go on after 2 hours; then Reviews, then Meta-review', async () => {
  const { newWorkflow, workflowStep, waitingFor } = await import('../src/workflow.mjs');
  const agent = (id, status, ended = true) => ({ id, status, t: ended ? { firstTurnEnded: iso(5) } : {} });
  const task = { agents: [agent('a', 'idle'), agent('b', 'running', false), agent('c', 'failed', false)], reviews: [], metaReviews: [] };
  const wf = newWorkflow({ reviewers: ['r1', 'r2'], metaReviewers: ['m1'] }, iso(0));
  assert.deepEqual(waitingFor(task, 1), ['b']);
  assert.equal(workflowStep(task, 1, wf, at(30)), null); // b is still answering
  assert.equal(workflowStep(task, 1, wf, at(121)), 'reviews'); // waited long enough: go on with a (c failed)
  task.agents[1] = agent('b', 'idle');
  assert.equal(workflowStep(task, 1, wf, at(30)), 'reviews');

  Object.assign(wf, { state: 'reviews', since: iso(40), reviewIds: ['review', 'review2'] });
  const review = (id, status, result = null) => ({ id, round: 1, result, agent: { status, t: status === 'queued' ? {} : { firstTurnEnded: iso(50) } } });
  task.reviews = [review('review', 'idle', { scores: [] }), review('review2', 'running')];
  assert.equal(workflowStep(task, 1, wf, at(60)), null); // review2 still running
  assert.equal(workflowStep(task, 1, wf, at(101)), 'meta'); // an hour later: go on with the finished one
  task.reviews[1] = review('review2', 'failed');
  assert.equal(workflowStep(task, 1, wf, at(60)), 'meta');
  assert.equal(workflowStep(task, 1, { ...wf, metaReviewers: [] }, at(60)), 'done');

  Object.assign(wf, { state: 'meta', since: iso(70), metaIds: ['meta'] });
  task.metaReviews = [{ id: 'meta', agent: { status: 'running' } }];
  assert.equal(workflowStep(task, 1, wf, at(80)), null);
  task.metaReviews = [{ id: 'meta', textAt: iso(90), agent: { status: 'idle' } }];
  assert.equal(workflowStep(task, 1, wf, at(91)), 'done');
  for (const state of ['done', 'failed', 'cancelled']) assert.equal(workflowStep(task, 1, { ...wf, state }, at(500)), null);
});

test('workflowStep, a later round: waits for that Follow-up to settle', async () => {
  const { newWorkflow, workflowStep, waitingFor } = await import('../src/workflow.mjs');
  const task = {
    agents: [
      { id: 'a', status: 'idle', followUp: { round: 2, state: 'answered' } },
      { id: 'b', status: 'running', followUp: { round: 2, state: 'sent' } },
    ],
    followUps: [{ round: 2, agentIds: ['a', 'b'] }],
  };
  const wf = newWorkflow({ reviewers: ['r1'] }, iso(0));
  assert.deepEqual(waitingFor(task, 2), ['b']);
  assert.equal(workflowStep(task, 2, wf, at(10)), null);
  task.agents[1].followUp.state = 'answered';
  assert.equal(workflowStep(task, 2, wf, at(10)), 'reviews');
});

test('createTask keeps the Workflow as round 1 and rejects Reviewers that are not in the Roster', async () => {
  const { createTask } = await import('../src/task.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-wf-'));
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: {}, agents: [{ id: 'a', host: 'claude', model: 'm' }, { id: 'r', host: 'codex', model: 'n' }] }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    const { task } = await createTask({ name: 'T', parent: dir, query: 'q', agentIds: ['a'], dryRun: true, workflow: { reviewers: ['r'], metaReviewers: ['a'] } });
    assert.equal(task.workflows[1].state, 'answers');
    assert.deepEqual(task.workflows[1].reviewers, ['r']);
    await assert.rejects(createTask({ name: 'T2', parent: dir, query: 'q', agentIds: ['a'], dryRun: true, workflow: { reviewers: ['nobody'] } }), /no Agent nobody/);
    const { task: plain } = await createTask({ name: 'T3', parent: dir, query: 'q', agentIds: ['a'], dryRun: true });
    assert.equal(plain.workflows, undefined);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});

test('firstTurnEnd: no new prompt since the recorded end: running again → not ended; stopped later → the later end', async () => {
  const { firstTurnEnd } = await import('../src/workflow.mjs');
  const paused = { status: 'idle', t: { started: iso(0), firstTurnEnded: iso(3) }, turn: { lastPromptAt: at(0), lastEndAt: at(3) } };
  const goesOn = { status: 'running', turn: { lastPromptAt: at(0), lastEndAt: null } };
  assert.equal(firstTurnEnd(paused, goesOn), null);
  assert.equal(firstTurnEnd({ ...paused, status: 'running' }, goesOn), null, 'also when it was seen running already (carbon, 2026-11-25)');
  assert.equal(firstTurnEnd({ ...paused, status: 'needs-input' }, goesOn), null);
  assert.equal(firstTurnEnd(paused, { status: 'idle', turn: { lastPromptAt: at(0), lastEndAt: at(17) } }), iso(17), 'stopped again later (neon)');
  assert.equal(firstTurnEnd(paused, { status: 'idle', turn: { lastPromptAt: at(0), lastEndAt: at(2) } }), undefined);
  assert.equal(firstTurnEnd(paused, { status: 'running', turn: { lastPromptAt: at(10) } }), undefined, 'a newer prompt: a new turn');
  assert.equal(firstTurnEnd(paused, { status: 'idle', turn: { lastPromptAt: at(10), lastEndAt: at(12) } }), undefined);
  assert.equal(firstTurnEnd({ ...paused, followUp: { round: 2, state: 'sent' } }, goesOn), undefined);
  assert.equal(firstTurnEnd({ ...paused, t: { started: iso(0) } }, goesOn), undefined);
  assert.equal(firstTurnEnd(paused, { status: 'running' }), undefined, 'no turn reported: cannot tell');
});

test('rosterId: an Agent renamed in the Roster is still found under a former id (Dispatch, Workflow)', async () => {
  const { createTask, rosterId } = await import('../src/task.mjs');
  const agents = [{ id: 'astra', was: ['astra6.2'], host: 'codex', model: 'gpt-6.2-astra' }, { id: 'opus', host: 'claude', model: 'claude-opus-5-5' }];
  assert.equal(rosterId({ agents }, 'astra6.2'), 'astra');
  assert.equal(rosterId({ agents }, 'astra'), 'astra');
  assert.equal(rosterId({ agents }, 'nobody'), 'nobody');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-ids-'));
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ hosts: {}, agents }));
  const prev = process.env.FANOUT_ROSTER;
  process.env.FANOUT_ROSTER = roster;
  try {
    const { task } = await createTask({ name: 'T', parent: dir, query: 'q', agentIds: ['astra6.2', 'opus'], dryRun: true, workflow: { reviewers: ['astra6.2'], metaReviewers: ['opus'] } });
    assert.deepEqual(task.agents.map((a) => a.id), ['astra', 'opus']);
    assert.deepEqual(task.workflows[1].reviewers, ['astra']);
  } finally {
    if (prev === undefined) delete process.env.FANOUT_ROSTER;
    else process.env.FANOUT_ROSTER = prev;
  }
});
