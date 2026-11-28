// Arena: how each contestant has done across fanout's Tasks. A contestant is a model in a Host app (Gemini 4 Argon in
// Cursor and in Antigravity are two). Round 1 only, so that Tasks compare: a rating from the Reviews' pairwise results,
// rank, time to finish the first turn. Reviewers get their own table: how they score, guess, and treat themselves.
// Read-only: task.json files.
import fs from 'node:fs';
import path from 'node:path';
import { SPIKES_ROOT } from './clean.mjs';
import { loadRoster, loadState, loadTask, rosterId } from './task.mjs';
import { scoreStats } from './review.mjs';

const HOST_NAMES = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', antigravity: 'Antigravity' };

/** Every Task fanout knows of: the recent list, plus the Task folders under the parent folders it has used. */
export function allTaskDirs() {
  const state = loadState();
  const dirs = new Set(state.recentTasks.map((t) => t.dir));
  const parents = new Set([...(state.mruParents ?? []), ...state.recentTasks.map((t) => path.dirname(t.dir))]);
  for (const parent of parents) {
    let entries = [];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) if (e.isDirectory() && fs.existsSync(path.join(parent, e.name, 'task.json'))) dirs.add(path.join(parent, e.name));
  }
  return [...dirs];
}

const baseModel = (m) => String(m ?? '').replace(/\[.*$/, '');
const modelKey = (a, withEffort = false) => `${a.host}|${baseModel(a.model)}${withEffort ? `|${a.effort ?? ''}` : ''}`;

/** Names that Agent records carried, by Host app + model (+ effort), for the records that did not carry one. */
export function knownNames(tasks) {
  const known = new Map();
  for (const task of tasks) {
    for (const a of task.agents) {
      if (!a.name) continue;
      if (!known.has(modelKey(a, true))) known.set(modelKey(a, true), a.name);
      if (!known.has(modelKey(a))) known.set(modelKey(a), a.name);
    }
  }
  return known;
}
const plainLabel = (label) => label?.replace(/\s+(Max|High|Medium|Low|Xhigh|Extra High|Minimal)$/i, '');

/**
 * The contestant an Agent record plays as: its name in its Host app. Early Tasks did not store names, and Agent ids
 * moved around (codex → astra → astra6.2 → astra, the last one GPT-6.2): look in the same Task first, then the
 * Roster (same id, or a former one, and same model), then fall back on the label without its effort suffix.
 */
export function contestantOf(agent, roster, taskAgents = [], known = new Map()) {
  const same = (a) => a.host === agent.host && baseModel(a.model) === baseModel(agent.model);
  const name =
    agent.name ||
    taskAgents.find((a) => a.id === agent.id && a.host === agent.host)?.name ||
    taskAgents.find((a) => same(a) && a.name)?.name ||
    known.get(modelKey(agent, true)) ||
    known.get(modelKey(agent)) ||
    roster.agents.find((a) => a.id === rosterId(roster, agent.id) && same(a))?.name ||
    roster.agents.find(same)?.name ||
    plainLabel(agent.label) ||
    agent.model;
  return { key: `${agent.host}|${name}`, name, host: agent.host };
}

// ---------------------------------------------------------------- the tables

/**
 * Whether an Agent's first turn is a fair sample of its model: it ran to the end and answered. Out: a failed
 * dispatch, a turn that ended in an error (a usage limit, a dropped connection), one that never finished, an empty
 * answer. None of those is the model's doing, so they count nowhere (only as 剔除). An error after the answer — a
 * Handoff that did not go through — does not matter.
 */
export function completedFirstTurn(agent) {
  if (!agent || agent.status === 'failed') return false;
  if (agent.error && agent.error.step !== 'handoff') return false;
  if (!agent.t?.firstTurnEnded) return false;
  return Boolean(String(agent.rounds?.[1]?.summary ?? agent.summary ?? '').trim());
}

// ---------------------------------------------------------------- Bradley–Terry rating (difficulty does not matter)

/**
 * The pairwise results one Review gives: of every two Answers it scored differently, the higher one wins. Only the
 * order within a Review counts, so an easy Task does not lift anyone. Ties are left out: an easy Task where everyone
 * gets 9 says nothing about who is stronger, and should not pull anyone toward the middle. An Answer of the
 * Reviewer's own model is left out of that Reviewer's pairs, and so is an Answer that did not complete. Returns
 * [[winner key, loser key], …].
 */
export function reviewPairs(task, review, keyOf) {
  const scored = (review.result?.scores ?? [])
    .map((s) => ({ agent: task.agents.find((a) => a.id === s.agentId), score: Number(s.score) }))
    // an Answer that is not a fair sample (an outage, an unfinished turn) is not a lost game
    .filter((x) => completedFirstTurn(x.agent) && Number.isFinite(x.score) && baseModel(x.agent.model) !== baseModel(review.agent?.model));
  const pairs = [];
  for (let i = 0; i < scored.length; i++) {
    for (let j = i + 1; j < scored.length; j++) {
      const [a, b] = [scored[i], scored[j]];
      if (a.score === b.score) continue;
      const [w, l] = a.score > b.score ? [a, b] : [b, a];
      pairs.push([keyOf(w.agent), keyOf(l.agent)]);
    }
  }
  return pairs;
}

/**
 * Bradley–Terry strengths from pairwise wins, on an Elo-like scale (1000 = the average contestant, +400 = 10:1
 * odds). Minorization–maximization (Hunter 2004) with a weak prior — every contestant also has `prior` wins and
 * `prior` losses against a virtual average player — so one-sided or sparse records stay finite. Contestants with no
 * comparisons get null.
 */
export function bradleyTerry(pairs, keys, { prior = 1, iterations = 300 } = {}) {
  const idx = new Map(keys.map((k, i) => [k, i]));
  const n = keys.length;
  const wins = Array.from({ length: n }, () => new Float64Array(n));
  const games = new Float64Array(n);
  for (const [w, l] of pairs) {
    if (!idx.has(w) || !idx.has(l)) continue;
    wins[idx.get(w)][idx.get(l)] += 1;
    games[idx.get(w)] += 1;
    games[idx.get(l)] += 1;
  }
  let p = new Float64Array(n).fill(1);
  for (let it = 0; it < iterations; it++) {
    const next = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let won = prior;
      let denom = (2 * prior) / (p[i] + 1);
      for (let j = 0; j < n; j++) {
        const nij = i === j ? 0 : wins[i][j] + wins[j][i];
        if (!nij) continue;
        won += wins[i][j];
        denom += nij / (p[i] + p[j]);
      }
      next[i] = won / denom;
    }
    p = next;
  }
  const played = keys.map((_, i) => i).filter((i) => games[i] > 0);
  const center = played.length ? played.reduce((a, i) => a + Math.log(p[i]), 0) / played.length : 0;
  return new Map(keys.map((k, i) => [k, games[i] > 0 ? 1000 + (400 / Math.LN10) * (Math.log(p[i]) - center) : null]));
}

/** Small deterministic generator, so the bootstrap interval does not jump between page loads. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A rating as a share, which reads more easily: the chance to beat each other rated contestant in one comparison on
 * the same question (Bradley–Terry: 1 / (1 + 10^((R_other − R) / 400))), averaged over the field. 100% would beat
 * everyone; the field averages 50%. Like the rating, it does not depend on how hard the questions were. In: Map key →
 * rating or null.
 */
export function fieldStrength(ratings) {
  const rated = [...ratings].filter(([, r]) => r !== null && r !== undefined);
  return new Map(
    [...ratings].map(([k, r]) => {
      const others = rated.filter(([j]) => j !== k);
      if (r === null || r === undefined || !others.length) return [k, null];
      return [k, others.reduce((sum, [, o]) => sum + 1 / (1 + 10 ** ((o - r) / 400)), 0) / others.length];
    }),
  );
}

/**
 * Each contestant's rating and strength (fieldStrength), comparison count, and 95% intervals of both from resampling
 * whole Tasks `rounds` times.
 */
export function ratingWithInterval(taskPairs, keys, { rounds = 200 } = {}) {
  const all = taskPairs.flat();
  const rating = bradleyTerry(all, keys);
  const strength = fieldStrength(rating);
  const samples = new Map(keys.map((k) => [k, { rating: [], strength: [] }]));
  const rnd = seeded(20261124);
  for (let b = 0; b < rounds && taskPairs.length > 1; b++) {
    const drawn = [];
    for (let t = 0; t < taskPairs.length; t++) drawn.push(...taskPairs[Math.floor(rnd() * taskPairs.length)]);
    const r = bradleyTerry(drawn, keys, { iterations: 120 });
    const s = fieldStrength(r);
    for (const [k, v] of r) {
      if (v !== null) samples.get(k).rating.push(v);
      if (s.get(k) !== null) samples.get(k).strength.push(s.get(k));
    }
  }
  const pct = (xs, q) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : null);
  const comparisons = new Map(keys.map((k) => [k, 0]));
  for (const [w, l] of all) {
    comparisons.set(w, (comparisons.get(w) ?? 0) + 1);
    comparisons.set(l, (comparisons.get(l) ?? 0) + 1);
  }
  return new Map(
    keys.map((k) => {
      const s = samples.get(k);
      return [k, { rating: rating.get(k), low: pct(s.rating, 0.025), high: pct(s.rating, 0.975), strength: strength.get(k), strengthLow: pct(s.strength, 0.025), strengthHigh: pct(s.strength, 0.975), comparisons: comparisons.get(k) }];
    }),
  );
}

const mean = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const median = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/**
 * { contestants, reviewers, tasks, skipped }: one row per contestant and per Reviewer. `includeSpikes` also counts
 * the Tasks under ~/Projects/_fanout-spikes (test runs).
 */
export async function arenaStats({ includeSpikes = false } = {}) {
  const roster = loadRoster();
  const contestants = new Map();
  const reviewers = new Map();
  const taskNames = [];
  const row = (map, who, extra) => map.get(who.key) ?? map.set(who.key, { name: who.name, host: who.host, hostName: HOST_NAMES[who.host] ?? who.host, ...extra }).get(who.key);
  const tasks = allTaskDirs()
    .filter((dir) => includeSpikes || !(dir === SPIKES_ROOT || dir.startsWith(`${SPIKES_ROOT}/`)))
    .map((dir) => [dir, loadTask(dir)])
    .filter(([, task]) => task?.agents?.length);
  const known = knownNames(tasks.map(([, task]) => task));
  const taskPairs = []; // per Task: the pairwise results of its round-1 Reviews, for the Bradley–Terry rating
  for (const [, task] of tasks) {
    taskNames.push(task.name);
    const keyOf = (agent) => contestantOf(agent, roster, task.agents, known).key;
    taskPairs.push((task.reviews ?? []).filter((r) => (r.round ?? 1) === 1 && r.result?.scores?.length).flatMap((r) => reviewPairs(task, r, keyOf)));
    const stats = scoreStats(task, 1);
    // rank among the Answers that count: an excluded one (often scored 1) must not push the others up
    const counted = stats.rows.filter((r) => completedFirstTurn(task.agents.find((a) => a.id === r.agentId)));
    counted.forEach((r, i) => (r.place = i && r.mean === counted[i - 1].mean ? counted[i - 1].place : i + 1));
    const n = counted.length;
    for (const agent of task.agents) {
      const c = row(contestants, contestantOf(agent, roster, task.agents, known), { tasks: 0, excluded: 0, excludedWhy: [], others: [], positions: [], wins: 0, times: [], taskNames: [] });
      if (!completedFirstTurn(agent)) {
        c.excluded += 1;
        c.excludedWhy.push(`${task.name}：${agent.error?.message ?? (agent.status === 'failed' ? '失败' : !agent.t?.firstTurnEnded ? '第一轮没结束' : '没有 answer')}`);
        continue;
      }
      c.tasks += 1;
      c.taskNames.push(task.name);
      const seconds = (Date.parse(agent.t?.firstTurnEnded ?? '') - Date.parse(agent.t?.started ?? '')) / 1000;
      if (seconds > 5) c.times.push(seconds); // shorter: a retried or hand-sent record, not a real turn
      const s = counted.find((r) => r.agentId === agent.id);
      if (s) {
        c.others.push(s.meanOthers); // without the Reviewers' scores for their own model
        c.positions.push(n > 1 ? 1 - (s.place - 1) / (n - 1) : 1);
        if (s.place === 1 && n > 1) c.wins += 1;
      }
    }
    for (const review of task.reviews ?? []) {
      const res = review.result;
      if (!res?.scores?.length) continue;
      const reviewerAgent = { ...review.agent, id: review.reviewerId };
      const r = row(reviewers, contestantOf(reviewerAgent, roster, task.agents, known), { reviews: 0, given: [], guessRight: 0, guessTotal: 0, selfSeen: 0, selfKnown: 0, selfBias: [] });
      r.reviews += 1;
      // only the Answers that count: a 1 for an empty Answer says nothing about how this Reviewer scores
      const fair = res.scores.filter((x) => completedFirstTurn(task.agents.find((a) => a.id === x.agentId)));
      r.given.push(mean(fair.map((x) => Number(x.score))));
      const guessed = fair.filter((x) => x.guess);
      r.guessRight += guessed.filter((x) => x.guessRight).length;
      r.guessTotal += guessed.length;
      if (res.guesses) {
        if (res.guesses.self !== undefined) {
          r.selfSeen += 1;
          if (res.guesses.self) r.selfKnown += 1;
        }
      }
      // how much higher it scored its own model's Answer than the other Reviewers did
      const roundStats = scoreStats(task, review.round ?? 1);
      for (const sc of roundStats.rows.filter((x) => completedFirstTurn(task.agents.find((a) => a.id === x.agentId)))) {
        const mine = sc.scores.find((x) => x.reviewId === review.id);
        if (mine?.self && sc.meanOthers !== null) r.selfBias.push(mine.score - sc.meanOthers);
      }
    }
  }
  const out = (rows, fn) => [...rows.values()].map(fn);
  const ratings = ratingWithInterval(taskPairs.filter((p) => p.length), [...contestants.keys()]);
  return {
    tasks: taskNames.length,
    includeSpikes,
    contestants: [...contestants].map(([key, c]) => ({
      ...ratings.get(key),
      name: c.name,
      host: c.host,
      hostName: c.hostName,
      tasks: c.tasks,
      excluded: c.excluded,
      excludedWhy: c.excludedWhy,
      scored: c.positions.length,
      scoreOthers: mean(c.others),
      position: mean(c.positions),
      wins: c.wins,
      time: mean(c.times),
      timeMedian: median(c.times),
      timed: c.times.length,
      taskNames: c.taskNames,
    })).sort((a, b) => (b.rating ?? -1e9) - (a.rating ?? -1e9) || (b.position ?? -1) - (a.position ?? -1)),
    reviewers: out(reviewers, (r) => ({
      name: r.name,
      host: r.host,
      hostName: r.hostName,
      reviews: r.reviews,
      given: mean(r.given),
      guessRate: r.guessTotal ? r.guessRight / r.guessTotal : null,
      guessTotal: r.guessTotal,
      selfKnownRate: r.selfSeen ? r.selfKnown / r.selfSeen : null,
      selfSeen: r.selfSeen,
      selfBias: mean(r.selfBias),
      selfScored: r.selfBias.length,
    })).sort((a, b) => b.reviews - a.reviews),
  };
}
