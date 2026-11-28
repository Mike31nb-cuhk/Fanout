import assert from 'node:assert/strict';
import { test } from 'node:test';

test('contestantOf: a model in a Host app, named even when old records carried no name', async () => {
  const { contestantOf, knownNames } = await import('../src/arena.mjs');
  const roster = { agents: [{ id: 'argon', host: 'antigravity', model: 'gemini-4-argon', name: 'Gemini 4 Argon' }] };
  const old = [{ id: 'codex', host: 'codex', model: 'gpt-6-astra', effort: 'ultra' }];
  const named = [{ id: 'codex', host: 'codex', model: 'gpt-6-astra', effort: 'ultra', name: 'GPT-6 Astra' }];
  const known = knownNames([{ agents: old }, { agents: named }]);
  assert.equal(contestantOf(old[0], roster, old, known).name, 'GPT-6 Astra'); // named elsewhere
  // the same model in two Host apps: two contestants
  const cursorArgon = { id: 'argon', host: 'cursor', model: 'gemini-4-argon[reasoning_effort=high]', label: 'Gemini 4 Argon High' };
  const agyArgon = { id: 'argon', host: 'antigravity', model: 'gemini-4-argon' };
  assert.deepEqual(contestantOf(cursorArgon, roster), { key: 'cursor|Gemini 4 Argon', name: 'Gemini 4 Argon', host: 'cursor' });
  assert.deepEqual(contestantOf(agyArgon, roster), { key: 'antigravity|Gemini 4 Argon', name: 'Gemini 4 Argon', host: 'antigravity' });
});

test('contestantOf: the Roster names an Agent under its id or a former one, only for the same model', async () => {
  const { contestantOf } = await import('../src/arena.mjs');
  const roster = { agents: [
    { id: 'astra-ultra', was: ['astra6.2-ultra'], host: 'codex', model: 'gpt-6.2-astra', name: 'GPT-6.2 Astra Ultra' },
    { id: 'astra', was: ['astra6.2'], host: 'codex', model: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
  ] };
  assert.equal(contestantOf({ id: 'astra6.2', host: 'codex', model: 'gpt-6.2-astra' }, roster).name, 'GPT-6.2 Astra');
  assert.equal(contestantOf({ id: 'astra6.2-ultra', host: 'codex', model: 'gpt-6.2-astra' }, roster).name, 'GPT-6.2 Astra Ultra');
  // the id astra was GPT-6 Astra's before it was GPT-6.2's
  assert.equal(contestantOf({ id: 'astra', host: 'codex', model: 'gpt-6-astra' }, roster).name, 'gpt-6-astra');
});

test('bradleyTerry: order from pairwise wins, equal records rate equal, no games no rating', async () => {
  const { bradleyTerry } = await import('../src/arena.mjs');
  const pairs = [...Array(3).fill(['A', 'B']), ...Array(3).fill(['B', 'C']), ['A', 'C'], ['B', 'A']];
  const r = bradleyTerry(pairs, ['A', 'B', 'C', 'D']);
  assert.ok(r.get('A') > r.get('B') && r.get('B') > r.get('C'), JSON.stringify([...r]));
  assert.equal(r.get('D'), null); // never played
  const even = bradleyTerry([['X', 'Y'], ['Y', 'X']], ['X', 'Y']);
  assert.ok(Math.abs(even.get('X') - even.get('Y')) < 1e-6);
  assert.ok(Math.abs(even.get('X') - 1000) < 1e-6); // centered on the average contestant
});

test('reviewPairs: ties, the Reviewer\'s own model and failed Agents are left out', async () => {
  const { reviewPairs } = await import('../src/arena.mjs');
  const task = {
    agents: [
      { id: 'a', model: 'm-a', status: 'idle' },
      { id: 'b', model: 'm-b', status: 'idle' },
      { id: 'c', model: 'm-c', status: 'idle' },
      { id: 'own', model: 'judge[x=1]', status: 'idle' },
      { id: 'dead', model: 'm-d', status: 'failed' },
      { id: 'limit', model: 'm-e', status: 'idle', error: { step: 'turn', message: 'usage limit' } },
    ].map((a) => ({ t: { firstTurnEnded: '2026-11-24T00:00:00Z' }, summary: 'answer', ...a })),
  };
  const review = { agent: { model: 'judge' }, result: { scores: [['a', 9], ['b', 7], ['c', 7], ['own', 10], ['dead', 1], ['limit', 1]].map(([agentId, score]) => ({ agentId, score })) } };
  const pairs = reviewPairs(task, review, (agent) => agent.id);
  assert.deepEqual(pairs.sort(), [['a', 'b'], ['a', 'c']]); // b–c tie, own, dead, limit: none
});

test('ratingWithInterval: the same data gives the same interval every time', async () => {
  const { ratingWithInterval } = await import('../src/arena.mjs');
  const tasks = [[['A', 'B'], ['A', 'C']], [['B', 'C'], ['A', 'B']], [['C', 'B'], ['A', 'C']]];
  const one = ratingWithInterval(tasks, ['A', 'B', 'C']);
  const two = ratingWithInterval(tasks, ['A', 'B', 'C']);
  assert.deepEqual([...one], [...two]);
  assert.ok(one.get('A').low <= one.get('A').rating && one.get('A').rating <= one.get('A').high);
  assert.equal(one.get('A').comparisons, 4);
  const { strength, strengthLow, strengthHigh } = one.get('A');
  assert.ok(strength > 0.5 && strength < 1 && strengthLow <= strengthHigh, JSON.stringify(one.get('A'))); // A wins most
});

test('fieldStrength: the chance to beat the rest of the field, 50% on average', async () => {
  const { fieldStrength } = await import('../src/arena.mjs');
  const s = fieldStrength(new Map([['A', 1400], ['B', 1000], ['C', 600], ['D', null]]));
  assert.ok(Math.abs(s.get('A') - (10 / 11 + 100 / 101) / 2) < 1e-9); // +400 = 10:1, +800 = 100:1
  assert.ok(Math.abs(s.get('B') - 0.5) < 1e-9); // in the middle: wins half
  assert.ok(Math.abs((s.get('A') + s.get('B') + s.get('C')) / 3 - 0.5) < 1e-9);
  assert.equal(s.get('D'), null); // no rating, no share, and not part of the field
  assert.equal(fieldStrength(new Map([['solo', 1000]])).get('solo'), null); // nobody to beat
});

test('completedFirstTurn: outages, unfinished turns and empty answers do not count; a failed Handoff does', async () => {
  const { completedFirstTurn } = await import('../src/arena.mjs');
  const done = { status: 'idle', t: { firstTurnEnded: '2026-11-24T00:00:00Z' }, summary: 'answer' };
  assert.equal(completedFirstTurn(done), true);
  assert.equal(completedFirstTurn({ ...done, status: 'failed' }), false);
  assert.equal(completedFirstTurn({ ...done, error: { step: 'turn', message: 'You’ve hit your usage limit' } }), false);
  assert.equal(completedFirstTurn({ ...done, error: { step: 'handoff', message: 'timed out' } }), true); // after the answer
  assert.equal(completedFirstTurn({ ...done, t: {} }), false); // never finished
  assert.equal(completedFirstTurn({ ...done, summary: '' }), false); // nothing to judge
  assert.equal(completedFirstTurn({ ...done, summary: 'round 2', rounds: { 1: { summary: '' } } }), false); // round 1 empty
});
