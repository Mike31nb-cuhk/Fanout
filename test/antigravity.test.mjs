import assert from 'node:assert/strict';
import { test } from 'node:test';

const T0 = Date.parse('2026-11-24T15:06:51Z');
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const step = (type, s, extra = {}) => ({ type: `CORTEX_STEP_TYPE_${type}`, status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: iso(s) }, ...extra });
const summary = (status, { parent, root, modified = 0 } = {}) => ({
  status: `CASCADE_RUN_STATUS_${status}`,
  lastModifiedTime: iso(modified),
  trajectoryMetadata: { ...(parent && { parentConversationId: parent }), rootConversationId: root ?? parent },
});

/** A fake language server: one conversation's trajectory plus every summary; counts the summary-list calls. */
function fakeRpc(trajectory, summaries) {
  const rpc = async (method) => {
    if (method === 'GetCascadeTrajectory') return trajectory;
    if (method === 'GetAllCascadeTrajectories') {
      rpc.listCalls++;
      return { trajectorySummaries: summaries };
    }
    throw new Error(method);
  };
  rpc.listCalls = 0;
  return rpc;
}

// The neon case (2026-11-24): four invoke_subagent steps, a short "dispatched" note, then the run status is idle.
const dispatched = {
  status: 'CASCADE_RUN_STATUS_IDLE',
  trajectory: {
    steps: [
      step('USER_INPUT', 0, { userInput: { items: [{ text: '请带我理一下项目进度' }] } }),
      step('INVOKE_SUBAGENT', 110),
      step('PLANNER_RESPONSE', 138, { plannerResponse: { response: 'I have dispatched four parallel research tracks…' } }),
    ],
  },
};

test('runningSubagents: running descendants of the conversation, nested ones by their root', async () => {
  const { runningSubagents } = await import('../src/antigravity-protocol.mjs');
  const all = {
    main: summary('IDLE', { root: 'main' }),
    a: summary('RUNNING', { parent: 'main', modified: 300 }),
    b: summary('IDLE', { parent: 'main' }),
    c: summary('BUSY', { parent: 'a', root: 'main', modified: 200 }),
    other: summary('RUNNING', { parent: 'elsewhere' }),
    lone: summary('RUNNING'),
  };
  assert.deepEqual(runningSubagents(all, 'main'), [
    { id: 'a', lastModified: T0 + 300_000 },
    { id: 'c', lastModified: T0 + 200_000 },
  ]);
  assert.deepEqual(runningSubagents(all, 'b'), []);
});

test('readConversation: idle while its subagents run counts as running; idle once they are done', async () => {
  const { readConversation } = await import('../src/antigravity-protocol.mjs');
  const busy = fakeRpc(dispatched, { main: summary('IDLE', { root: 'main' }), k1: summary('RUNNING', { parent: 'main', modified: 500 }), k2: summary('RUNNING', { parent: 'main', modified: 400 }) });
  const c = await readConversation('main', busy);
  assert.equal(c.status, 'running');
  assert.equal(c.subagents, 2);
  assert.equal(c.lastEndAt, null);
  assert.equal(c.lastActivityAt, T0 + 500_000);
  assert.equal(c.turns[0].answer, 'I have dispatched four parallel research tracks…');

  const done = fakeRpc(dispatched, { main: summary('IDLE', { root: 'main' }), k1: summary('IDLE', { parent: 'main', modified: 900 }) });
  const d = await readConversation('main', done);
  assert.equal(d.status, 'idle');
  assert.equal(d.subagents, 0);
  assert.equal(d.lastEndAt, T0 + 138_000);
  assert.equal(d.lastActivityAt, T0 + 138_000);
});

test('readConversation: no summary list without subagent steps, or while it runs anyway; one list per poll', async () => {
  const { readConversation } = await import('../src/antigravity-protocol.mjs');
  const plain = { status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [step('USER_INPUT', 0, { userInput: { items: [{ text: 'q' }] } }), step('PLANNER_RESPONSE', 60, { plannerResponse: { response: 'a' } })] } };
  const rpc = fakeRpc(plain, {});
  assert.equal((await readConversation('x', rpc)).status, 'idle');
  const running = fakeRpc({ ...dispatched, status: 'CASCADE_RUN_STATUS_RUNNING' }, {});
  const r = await readConversation('main', running);
  assert.equal(r.status, 'running');
  assert.equal(r.lastActivityAt, T0 + 138_000, 'the last step, not the prompt');
  assert.equal(rpc.listCalls + running.listCalls, 0);

  const shared = fakeRpc(dispatched, { main: summary('IDLE', { root: 'main' }) });
  await readConversation('main', shared);
  await readConversation('main', shared);
  assert.equal(shared.listCalls, 1);
});
