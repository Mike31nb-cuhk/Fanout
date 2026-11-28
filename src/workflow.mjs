// Workflow: what to do after a round without waiting for a click. Answers → Reviews → Meta-review, as chosen when the
// round started (at Dispatch, or with a Follow-up). Kept per round in task.workflows[round]:
//   { reviewers, metaReviewers, blind, effort, state, since, reviewIds, metaIds, errors }
// state: answers (waiting for the Agents) → reviews (waiting for the Reviewers) → meta (waiting for the
// Meta-reviewers) → done; or failed / cancelled. This module only decides; the server carries the steps out.
import { followUpSettled, allFirstTurnsDone } from './notify.mjs';

export const WAIT_ANSWERS_MIN = 120; // then go on with whoever has answered
export const WAIT_REVIEWS_MIN = 60;

/** A new round's Workflow, or null when it asks for nothing. */
export function newWorkflow(opts, since) {
  const reviewers = [...new Set(opts?.reviewers ?? [])];
  const metaReviewers = [...new Set(opts?.metaReviewers ?? [])];
  if (!reviewers.length) return null; // a Meta-review needs Reviews to read
  return { reviewers, metaReviewers, blind: opts.blind !== false, effort: opts.effort || 'max', state: 'answers', since, reviewIds: [], metaIds: [], errors: [] };
}

/**
 * The first turn's end as an observation shows it, when that differs from what is recorded. While the latest prompt
 * is older than the recorded end (no new prompt since), a first turn that runs again has not ended (null: Antigravity
 * woken by its subagents' reports, Claude by a background task's notice), and one that stopped again ended at its
 * later end (an ISO time). undefined: keep what is recorded.
 */
export function firstTurnEnd(agent, patch) {
  const ended = Date.parse(agent.t?.firstTurnEnded ?? '');
  const prompt = patch.turn?.lastPromptAt;
  if (!ended || agent.followUp || prompt == null || prompt >= ended) return undefined;
  if (patch.status === 'running') return null;
  const end = patch.turn?.lastEndAt;
  return ['idle', 'needs-input'].includes(patch.status) && end > ended ? new Date(end).toISOString() : undefined;
}

/** Agents of `round` that have not finished answering yet (what the Workflow is waiting for). */
export function waitingFor(task, round) {
  if (round === 1) return task.agents.filter((a) => a.status !== 'failed' && !(a.t?.firstTurnEnded && a.status !== 'manual')).map((a) => a.id);
  const fu = (task.followUps ?? []).find((f) => f.round === round);
  if (!fu) return [];
  return fu.agentIds.filter((id) => {
    const f = task.agents.find((a) => a.id === id)?.followUp;
    return f?.round === round && !['answered', 'skipped', 'failed'].includes(f.state);
  });
}

const reviewFinished = (r) => Boolean(r.result) || r.agent.status === 'failed' || (r.agent.status !== 'running' && Boolean(r.agent.t?.firstTurnEnded));

/**
 * The step due now for this round's Workflow: 'reviews' (start them), 'meta' (start them), 'done', or null (keep
 * waiting). Past the waiting limit it goes on with what is there.
 */
export function workflowStep(task, round, wf, now = Date.now()) {
  const late = (minutes) => now - Date.parse(wf.since) > minutes * 60_000;
  if (wf.state === 'answers') {
    const fu = round === 1 ? null : (task.followUps ?? []).find((f) => f.round === round);
    const settled = round === 1 ? allFirstTurnsDone(task) : Boolean(fu && followUpSettled(task, fu));
    return settled || late(wf.waitAnswers ?? WAIT_ANSWERS_MIN) ? 'reviews' : null;
  }
  if (wf.state === 'reviews') {
    const mine = (task.reviews ?? []).filter((r) => wf.reviewIds.includes(r.id));
    if (!mine.every(reviewFinished) && !late(wf.waitReviews ?? WAIT_REVIEWS_MIN)) return null;
    return wf.metaReviewers.length && mine.some((r) => r.result || r.agent.status === 'idle') ? 'meta' : 'done';
  }
  if (wf.state === 'meta') {
    const mine = (task.metaReviews ?? []).filter((m) => wf.metaIds.includes(m.id));
    return mine.every((m) => m.textAt || m.agent.status === 'failed') ? 'done' : null;
  }
  return null;
}
