// Desktop notifications through a small D-Bus helper (not notify-send, see notify_helper.py). "打开看板" opens the board.
import path from 'node:path';
import { spawnDetached } from './lib.mjs';

export const ICON = path.resolve(import.meta.dirname, '../public/icon.svg');

const HELPER = path.resolve(import.meta.dirname, 'notify_helper.py');

/**
 * Show a notification; clicking it (or "打开看板") opens `url`. The helper runs detached and holds its own
 * D-Bus connection, so clicks still work after the server restarts.
 */
export function notify({ title, body, url }) {
  spawnDetached('python3', [HELPER, ICON, title, body, url ?? '']);
}

/** First turn finished for every Agent (failed ones count as finished; manual ones still wait for you). */
export function allFirstTurnsDone(task) {
  return task.agents.every((a) => a.status === 'failed' || (a.t?.firstTurnEnded && a.status !== 'manual'));
}

export function taskDoneMessage(task) {
  const failed = task.agents.filter((a) => a.status === 'failed').map((a) => a.id);
  const done = task.agents.length - failed.length;
  return {
    title: `${task.name} · 全部答完`,
    body: failed.length ? `${done} 个 Agent 答完，${failed.join('、')} 失败` : `${done} 个 Agent 的第一轮都答完了`,
  };
}

const FINAL = ['answered', 'skipped', 'failed'];

/** Every Agent of the Follow-up has answered it, or it was not sent / failed (or a newer round replaced it). */
export function followUpSettled(task, fu) {
  return fu.agentIds.every((id) => {
    const f = task.agents.find((a) => a.id === id)?.followUp;
    return !f || f.round !== fu.round || FINAL.includes(f.state);
  });
}

export function followUpDoneMessage(task, fu) {
  const states = fu.agentIds.map((id) => [id, task.agents.find((a) => a.id === id)?.followUp]);
  const answered = states.filter(([, f]) => f?.state === 'answered').length;
  const others = states.filter(([, f]) => f?.state !== 'answered').map(([id, f]) => `${id} ${f?.state === 'skipped' ? '没发送' : '失败'}`);
  return { title: `${task.name} · 第 ${fu.round} 轮答完`, body: `${answered} 个 Agent 答完${others.length ? `，${others.join('、')}` : ''}` };
}

const guessNote = (g) => (g ? ` ｜猜作者 ${g.right}/${g.total}${g.self === undefined ? '' : g.self ? '，认出了自己' : '，没认出自己'}` : '');

/** Compact ranking: "fable 9 · codex 8 · opus 8 · …" — the reasons live on the board. */
export function metaDoneMessage(task, meta) {
  const text = (meta.text || meta.note?.text || '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim();
  return {
    title: `${task.name} · ${meta.round > 1 ? `第 ${meta.round} 轮 ` : ''}meta review（${meta.reviewerId}）`,
    body: text.length > 140 ? `${text.slice(0, 140)}…` : text,
  };
}

export function reviewDoneMessage(task, review) {
  const scores = review.result?.scores ?? [];
  return {
    title: `${task.name} · ${review.round > 1 ? `第 ${review.round} 轮 ` : ''}review 完成（${review.reviewerId}）`,
    body: scores.length ? scores.map((s) => `${s.agentId} ${s.score}`).join(' · ') + guessNote(review.result.guesses) : 'review.md 已写好',
  };
}
