// Review: hand every Agent's Answer to one Reviewer Agent, which writes its best answer and a Scorecard.
// The Reviewer is dispatched like any Agent (same Routes); its Workspace is <Task>/<Task>-review[N].
// A Review covers one Round: round 1 is the Query; a later round is a Follow-up, judged with the earlier
// conversation as context.
// Meta-review: one more Agent reads every Answer and every finished Review of a round, says what it makes of them,
// then answers the round's question itself (its Workspace is <Task>/<Task>-meta[N]). Reading everything comes first
// on purpose: the answer is the last word, given with all of it in view. Prompts stay thin and flat on purpose: say what is where and what fanout
// needs back (a Review: answer.html, scores.json; a Meta-review: HANDOFF.md), never how to sound or what to cover. A
// Meta-review is not told where to answer: fanout reads its reply and whatever files it wrote (metaOutput). Before it
// answers, it writes a Handoff doc (HANDOFF.md) with the user's handoff skill, which fanout copies into its Workspace.
import fs from 'node:fs';
import path from 'node:path';
import { collectAnswer, producedFiles } from './answers.mjs';
import { HOME, nowIso, readJson } from './lib.mjs';
import { loadRoster, rosterId, saveTask } from './task.mjs';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_FILE = 5 * 1024 * 1024; // larger outputs are listed but not copied
const ANSWER_FILES = ['answer.html', 'answer.md']; // Reviews made before the HTML format wrote answer.md

/** The Aggregate answer of the Review in `workspace`, or null while it is not written yet. */
export function aggregateAnswerFile(workspace) {
  return ANSWER_FILES.map((f) => path.join(workspace, f)).find((f) => fs.existsSync(f)) ?? null;
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** One Answer as a section of ANSWERS.md: every exchange, then the list of produced files (opened on demand). */
function answerSection(label, answer, { hide, focus = null }) {
  const lines = [`# 回答 ${label}`, ''];
  answer.turns.forEach((t, i) => {
    const mark = i === focus ? '（本次评审）' : '';
    lines.push(`## 回答 ${label} · 对话 ${i + 1}${mark}`, '', '### 提问', '', hide(t.prompt.trim()), '', '### 回答', '', hide(t.answer.trim() || '（没有文字回答）'), '');
  });
  if (!answer.turns.length) lines.push('（没有可读取的对话）', '');
  lines.push(`## 回答 ${label} · 产出的文件`, '');
  if (answer.files.length) {
    for (const f of answer.files) lines.push(`- \`answers/${label}_files/${f.rel}\` (${Math.ceil(f.size / 1024)} KB)${f.size > MAX_FILE ? ' — 太大，未复制' : ''}`);
  } else lines.push('（无）');
  return lines.join('\n');
}

/**
 * The part of a conversation a Review of `round` looks at: up to (not including) the next round's prompt, and the
 * index of the round's own exchange. Matched by prompt text, since a Session may hold other exchanges too
 * (messages typed in the GUI, a "请继续").
 */
export function turnsForRound(turns, roundPrompts, round) {
  const key = (text) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const find = (r, from) => (roundPrompts[r - 1] ? turns.findIndex((t, i) => i >= from && key(t.prompt) === key(roundPrompts[r - 1])) : -1);
  const focus = round === 1 ? 0 : find(round, 0);
  const next = find(round + 1, Math.max(focus + 1, 1));
  return { turns: next > 0 ? turns.slice(0, next) : turns, focus };
}

const roundState = (agent, round) => (agent.rounds?.[round] ?? (agent.followUp?.round === round ? agent.followUp : null))?.state;

function reviewPrompt({ letters, blind, skipped, candidates, round }) {
  const later = round > 1;
  const oneEach = candidates.length === letters.length;
  const row = `{"answer": "${letters[0]}", "score": 7, "reason": "一句话"${blind ? ', "guess": "名单里的一个名字", "guessWhy": "一句话"' : ''}}`;
  return [
    `这里有 ${letters.length} 个 coding agent 对同一个问题的回答${blind ? `，匿名为回答 ${letters.join('、')}，顺序随机` : ''}。${later ? `这次看第 ${round} 轮：它们各自在原对话里对追问（FOLLOWUP.md）的回答，之前的对话是背景。` : ''}`,
    '',
    `- 问题：QUERY.md${later ? '；追问：FOLLOWUP.md' : ''}`,
    `- 回答：ANSWERS.md（每个回答的完整对话和产出文件清单），文件本身在 answers/<${blind ? '字母' : '名字'}>_files/`,
    skipped.length ? `- 另有 ${skipped.length} 个 Agent 没有${later ? '参加这一轮' : '作答'}，不用管` : null,
    '',
    '请做两件事：',
    '',
    '1. 写 answer.html：你心目中最好的答案。它会在浏览器里离线打开，所以别引用外部资源。',
    `2. 给每个回答打 1–10 分，写进 scores.json：{"summary": "两三句话，你的结论", "scores": [${row}, …]}`,
    blind ? `   打分只看内容。打完分后，再给每个回答猜一个作者（guess）：名单是 ${candidates.join('、')}${oneEach ? '，各一份' : ''}，你自己也在其中。` : null,
    '',
    '不要改动 ANSWERS.md 和 answers/。',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/** Where the user's handoff skill is looked for (the first that has a SKILL.md), and where a Meta-review gets a copy. */
const HANDOFF_SKILL_DIRS = ['.claude/skills/handoff', '.codex/skills/handoff', '.agents/skills/handoff'];
const HANDOFF_SKILL_COPY = 'skills/handoff';

export function handoffSkillDir(home = HOME) {
  return HANDOFF_SKILL_DIRS.map((d) => path.join(home, d)).find((d) => fs.existsSync(path.join(d, 'SKILL.md'))) ?? null;
}

export function metaPrompt({ answerers, reviews, round, skipped, handoffSkill = false }) {
  const later = round > 1;
  // the skill saves to the OS temporary folder; fanout needs the file in the Workspace
  const handoff = handoffSkill ? `按 ${HANDOFF_SKILL_COPY}/SKILL.md 写一份 handoff，存成这个文件夹里的 HANDOFF.md（不放临时目录）` : '写一份 handoff，存成这个文件夹里的 HANDOFF.md';
  return [
    `同一个问题，${answerers.length} 个 coding agent 各自做了回答；之后${reviews === 1 ? '有 1 位评审读了全部回答' : ` ${reviews} 位评审各自读了全部回答`}，写了心目中最好的答案，也给每个回答打了分。请你把这些都看一遍，说说你的看法，然后回答${later ? '这一轮的追问' : '这个问题'}。`,
    '',
    `- 问题：QUERY.md${later ? `；这次看的是第 ${round} 轮，追问在 FOLLOWUP.md` : ''}`,
    `- 回答：ANSWERS.md，答题的是 ${answerers.join('、')}；它们产出的文件在 answers/<名字>_files/`,
    skipped.length ? `- 另有 ${skipped.length} 个 Agent 没有${later ? '参加这一轮' : '作答'}` : null,
    '- 评审：REVIEWS.md 是索引（谁评的、匿名字母对应谁、打分汇总），每位评审留下的东西在 reviews/<编号>/',
    '',
    `回答之前，先${handoff}：总结我们收集到的所有信息，链接到原始材料，同样的材料只链接一份。`,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/** Human-readable model name for author guessing: Roster `name`, else derived from label/model id. */
function modelName(agent, roster) {
  const named = agent.name ?? roster.agents.find((a) => a.id === agent.id)?.name;
  if (named) return named;
  if (agent.label) return agent.label.replace(/\s+(Max|High|Medium|Low|Xhigh|Minimal)$/i, '');
  return agent.model;
}

const normalize = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9.]+/g, '');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function findReviewer(roster, reviewerId) {
  const reviewer = roster.agents.find((a) => a.id === rosterId(roster, reviewerId));
  if (!reviewer) throw fail(`no Agent "${reviewerId}" in the Roster`);
  return reviewer;
}

/** The Follow-up that opened `round` (null for round 1); throws when the Task has no such round. */
function roundFollowUp(task, round) {
  const fu = (task.followUps ?? []).find((f) => f.round === round) ?? null;
  if (round !== 1 && !fu) throw fail(`${task.name} has no round ${round}`);
  return fu;
}

/** Who answered `round`: Agents whose Session started (round 1) or that got the round's Follow-up. */
function participants(task, round) {
  const took = (a) => (round === 1 ? Object.keys(a.ids ?? {}).length && a.status !== 'failed' : ['sent', 'answered'].includes(roundState(a, round)));
  const answered = task.agents.filter(took);
  const skipped = task.agents
    .filter((a) => !answered.includes(a))
    .map((a) => ({ id: a.id, reason: round === 1 ? a.error?.message ?? a.status : `not in round ${round}` }));
  if (!answered.length) throw fail(round === 1 ? 'no Agent has answered yet' : `no Agent has round ${round}`);
  return { answered, skipped };
}

/** <Task>/<Task>-<id>/ with QUERY.md (and FOLLOWUP.md for a later round). */
function newWorkspace(task, id, fu) {
  const workspace = path.join(task.dir, `${task.name}-${id}`);
  if (fs.existsSync(workspace)) throw fail(`already exists: ${workspace}`, 409);
  fs.mkdirSync(path.join(workspace, 'answers'), { recursive: true });
  fs.copyFileSync(path.join(task.dir, 'query.md'), path.join(workspace, 'QUERY.md'));
  if (fu) fs.copyFileSync(path.join(task.dir, fu.file), path.join(workspace, 'FOLLOWUP.md'));
  return workspace;
}

/**
 * ANSWERS.md plus answers/<label>_files/: each Answer up to `round` (that round's exchange marked), labelled by
 * shuffled letters when blind, else by Agent id. Returns { mapping: label → Agent id, names: Agent id → model name }.
 */
async function writeAnswers(task, workspace, { answered, round, blind, roster }) {
  const followUps = [...(task.followUps ?? [])].sort((a, b) => a.round - b.round);
  const roundPrompts = [path.join(task.dir, 'query.md'), ...followUps.map((f) => path.join(task.dir, f.file))].map((f) => fs.readFileSync(f, 'utf8'));
  const order = blind ? shuffle(answered) : answered;
  const names = Object.fromEntries(answered.map((a) => [a.id, modelName(a, roster)]));
  const mapping = {};
  const sections = [];
  for (const [i, agent] of order.entries()) {
    const label = blind ? LETTERS[i] : agent.id;
    mapping[label] = agent.id;
    const full = await collectAnswer(agent, roster.hosts?.[agent.host] ?? {});
    const { turns, focus } = turnsForRound(full.turns, roundPrompts, round);
    const answer = { ...full, turns };
    // Blind: hide the Workspace path and folder name (they contain the Agent id).
    const hide = (text) =>
      blind ? text.replaceAll(agent.workspace, `./answers/${label}_files`).replaceAll(path.basename(agent.workspace), `${task.name}-${label}`) : text;
    sections.push(answerSection(label, answer, { hide, focus: round > 1 && focus >= 0 ? focus : null }));
    for (const f of answer.files) {
      if (f.size > MAX_FILE) continue;
      const dest = path.join(workspace, 'answers', `${label}_files`, f.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(agent.workspace, f.rel), dest);
    }
  }
  // One file instead of one per Answer: the Reviewer loads everything in a single read, and every extra
  // request would re-send the whole context.
  const header = `# 全部回答（${sections.length} 份${blind ? '，匿名、顺序随机' : ''}${round > 1 ? `，第 ${round} 轮` : ''}）`;
  fs.writeFileSync(path.join(workspace, 'ANSWERS.md'), `${header}\n\n${sections.join('\n\n---\n\n')}\n`);
  return { mapping, names };
}

/**
 * The Reviewer (or Meta-reviewer) as an Agent record, dispatched like any other. `memory`: whether the Host app's
 * own cross-session memory is on (Reviewers: off, it can unblind them; Meta-reviewers: on, they talk to the user).
 */
function reviewerAgent(reviewer, roster, { id, task, workspace, queryFile, effort, memory }) {
  return {
    id,
    reviewOf: task.name,
    memory,
    host: reviewer.host,
    model: reviewer.model,
    effort: reviewer.effort ?? null,
    maxEffort: reviewer.maxEffort ?? null,
    permissionMode: reviewer.permissionMode ?? null,
    label: reviewer.label ?? null,
    route: reviewer.route ?? roster.hosts?.[reviewer.host]?.route ?? 'prefill',
    workspace,
    queryFile,
    effortLevel: effort,
    status: 'queued',
    step: null,
    error: null,
    ids: {},
    handoff: 'n/a',
    modelVerified: null,
    t: { queued: nowIso() },
    summary: null,
    previous: [],
  };
}

/** Build the Review Workspace and the Reviewer's Agent record; returns the review (already saved in task.json). */
export async function createReview(task, { reviewerId, blind = true, effort = null, round = 1 }) {
  const roster = loadRoster();
  const reviewer = findReviewer(roster, reviewerId);
  const fu = roundFollowUp(task, round);
  const { answered, skipped } = participants(task, round);
  task.reviews ??= [];
  const n = task.reviews.length + 1;
  const id = n === 1 ? 'review' : `review${n}`;
  const workspace = newWorkspace(task, id, fu);
  const { mapping, names } = await writeAnswers(task, workspace, { answered, round, blind, roster });
  const candidates = [...new Set(Object.values(names))].sort((x, y) => x.localeCompare(y));
  const prompt = reviewPrompt({ letters: Object.keys(mapping), blind, skipped, candidates, round });
  fs.writeFileSync(path.join(workspace, 'REVIEW_PROMPT.md'), `${prompt}\n`);
  const queryFile = path.join(workspace, 'REVIEW_PROMPT.md');
  const review = { id, createdAt: nowIso(), reviewerId, round, blind, mapping, names, skipped, result: null, agent: reviewerAgent(reviewer, roster, { id, task, workspace, queryFile, effort, memory: false }) };
  task.reviews.push(review);
  saveTask(task);
  return review;
}

/** Reviews of `round` that have something to read: a Scorecard or at least the Aggregate answer. */
export const finishedReviews = (task, round = 1) =>
  (task.reviews ?? []).filter((r) => (r.round ?? 1) === round && (r.result || aggregateAnswerFile(r.agent.workspace)));

const baseModel = (m) => String(m ?? '').replace(/\[.*$/, '').trim().toLowerCase();

/**
 * Average score and rank of each Agent over the scored Reviews of one round. A score a Reviewer gave an Answer of
 * its own model (same model id, whatever the Host app or effort) is marked `self` and left out of `meanOthers`.
 */
export function scoreStats(task, round = 1) {
  const reviews = (task.reviews ?? []).filter((r) => (r.round ?? 1) === round && r.result?.scores?.length);
  const byAgent = new Map();
  for (const r of reviews) {
    for (const s of r.result.scores) {
      const agent = task.agents.find((a) => a.id === s.agentId);
      if (!agent || !Number.isFinite(Number(s.score))) continue;
      const list = byAgent.get(agent.id) ?? [];
      list.push({ reviewId: r.id, reviewerId: r.reviewerId, score: Number(s.score), self: baseModel(agent.model) === baseModel(r.agent.model) });
      byAgent.set(agent.id, list);
    }
  }
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const rows = [...byAgent].map(([agentId, scores]) => ({
    agentId,
    scores,
    mean: mean(scores.map((s) => s.score)),
    meanOthers: mean(scores.filter((s) => !s.self).map((s) => s.score)),
  }));
  rows.sort((a, b) => b.mean - a.mean || (b.meanOthers ?? -1) - (a.meanOthers ?? -1) || a.agentId.localeCompare(b.agentId));
  rows.forEach((r, i) => (r.rank = i && r.mean === rows[i - 1].mean ? rows[i - 1].rank : i + 1));
  // Reviews ordered by their Reviewer's own average this round (its Agent id, else its model), best first.
  const own = (r) => {
    const mine = rows.filter((x) => x.agentId === r.reviewerId);
    const same = mine.length ? mine : rows.filter((x) => baseModel(task.agents.find((a) => a.id === x.agentId)?.model) === baseModel(r.agent.model));
    return same.length ? Math.max(...same.map((x) => x.mean)) : null;
  };
  const cols = reviews.map((r) => ({ id: r.id, reviewerId: r.reviewerId, own: own(r) }));
  cols.sort((a, b) => (b.own ?? -1) - (a.own ?? -1) || a.reviewerId.localeCompare(b.reviewerId) || a.id.localeCompare(b.id));
  return { reviews: cols, rows };
}

const fmt = (x) => (x === null ? '—' : Number.isInteger(x) ? String(x) : x.toFixed(1));

/** REVIEWS.md for the Meta-reviewer: each Review (who, blind letters, conclusion, files) and the scores side by side. */
function reviewsIndex(task, round, entries, roster) {
  const who = (id) => roster.agents.find((a) => a.id === id)?.name ?? id;
  const lines = [`# 评审（${round > 1 ? `第 ${round} 轮，` : ''}共 ${entries.length} 份）`, ''];
  for (const { review: r, files } of entries) {
    lines.push(`## ${r.id} · 评审人 ${r.reviewerId}（${who(r.reviewerId)}）· ${r.blind ? '匿名' : '实名'}`, '');
    if (r.blind) lines.push(`- 匿名字母：${Object.entries(r.mapping).map(([l, id]) => `${l} = ${id}`).join('，')}`);
    if (r.result?.summary) lines.push(`- 它的结论：${r.result.summary.replace(/\s+/g, ' ')}`);
    lines.push(`- 留下的文件：${files.length ? files.map((f) => `reviews/${r.id}/${f}`).join('、') : '（无）'}`, '');
  }
  const stats = scoreStats(task, round);
  if (stats.rows.length) {
    const cols = stats.reviews.map((r) => `${r.id}（${r.reviewerId}${r.own === null ? '' : `，自己 ${fmt(r.own)}`}）`);
    const anySelf = stats.rows.some((row) => row.scores.some((x) => x.self));
    lines.push('## 打分汇总', '', `| Agent | ${cols.join(' | ')} | 平均 |${anySelf ? ' 不含自评 |' : ''}`, `|${' --- |'.repeat(cols.length + (anySelf ? 3 : 2))}`);
    for (const row of stats.rows) {
      const cell = (r) => {
        const s = row.scores.find((x) => x.reviewId === r.id);
        return s ? `${s.score}${s.self ? '*' : ''}` : '—';
      };
      lines.push(`| ${row.agentId} | ${stats.reviews.map(cell).join(' | ')} | ${fmt(row.mean)} |${anySelf ? ` ${fmt(row.meanOthers)} |` : ''}`);
    }
    if (anySelf) lines.push('', '\\* 评审人给自己同一个模型的回答打的分。');
  }
  return `${lines.join('\n')}\n`;
}

/** What a Reviewer said in its chat: the final text of its first turn, then any later exchange. */
function replyText(turns) {
  return turns
    .map((t, i) => (i === 0 ? `## 评审人在对话里说的\n\n${t.answer || '（没有文字）'}` : `## 之后的对话 ${i}\n\n**用户：** ${t.prompt}\n\n${t.answer}`))
    .join('\n\n');
}

const GIVEN = new Set(['ANSWERS.md', 'QUERY.md', 'FOLLOWUP.md', 'REVIEW_PROMPT.md']);

/**
 * Build the Meta-review Workspace: the round's Answers by name, and for each finished Review of the round its own
 * files plus what its Reviewer said in the chat. Returns the meta-review record (already saved in task.json).
 */
export async function createMetaReview(task, { reviewerId, effort = null, round = 1 }) {
  const roster = loadRoster();
  const reviewer = findReviewer(roster, reviewerId);
  const fu = roundFollowUp(task, round);
  const reviews = finishedReviews(task, round);
  if (!reviews.length) throw fail(round === 1 ? 'no finished Review yet' : `no finished Review of round ${round} yet`);
  const { answered, skipped } = participants(task, round);
  task.metaReviews ??= [];
  const n = task.metaReviews.length + 1;
  const id = n === 1 ? 'meta' : `meta${n}`;
  const workspace = newWorkspace(task, id, fu);
  const { names } = await writeAnswers(task, workspace, { answered, round, blind: false, roster });
  const entries = [];
  for (const r of reviews) {
    const dir = path.join(workspace, 'reviews', r.id);
    fs.mkdirSync(dir, { recursive: true });
    const files = producedFiles(r.agent.workspace).filter((f) => !GIVEN.has(f.rel) && !f.rel.startsWith(`answers${path.sep}`) && f.size <= MAX_FILE);
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dir, f.rel)), { recursive: true });
      fs.copyFileSync(path.join(r.agent.workspace, f.rel), path.join(dir, f.rel));
    }
    const listed = files.map((f) => f.rel);
    const { turns } = await collectAnswer(r.agent, roster.hosts?.[r.agent.host] ?? {}).catch(() => ({ turns: [] }));
    if (turns.length) {
      fs.writeFileSync(path.join(dir, 'reply.md'), `${replyText(turns)}\n`);
      listed.push('reply.md');
    }
    entries.push({ review: r, files: listed });
  }
  fs.writeFileSync(path.join(workspace, 'REVIEWS.md'), reviewsIndex(task, round, entries, roster));
  const skill = handoffSkillDir();
  if (skill) fs.cpSync(skill, path.join(workspace, HANDOFF_SKILL_COPY), { recursive: true });
  const prompt = metaPrompt({ answerers: answered.map((a) => `${a.id}（${names[a.id]}）`), reviews: reviews.length, round, skipped, handoffSkill: Boolean(skill) });
  fs.writeFileSync(path.join(workspace, 'META_PROMPT.md'), `${prompt}\n`);
  const queryFile = path.join(workspace, 'META_PROMPT.md');
  const meta = { id, createdAt: nowIso(), reviewerId, round, reviewIds: reviews.map((r) => r.id), text: null, agent: reviewerAgent(reviewer, roster, { id, task, workspace, queryFile, effort, memory: true }) };
  task.metaReviews.push(meta);
  saveTask(task);
  return meta;
}

/** Keep the Meta-reviewer's first answer next to its prompt (META_REVIEW.md) and return it. */
export function saveMetaText(meta, text) {
  fs.writeFileSync(path.join(meta.agent.workspace, 'META_REVIEW.md'), `${text.trim()}\n`);
  return text.trim();
}

/**
 * The Meta-review in a Meta-reviewer's turns: the first turn's answer, or, when that turn was cut off (an API
 * error) and the user got it going again, the first later turn that was not cut off.
 */
export function metaAnswer(turns) {
  let k = 0;
  while (k < turns.length - 1 && turns[k].cut) k++;
  return turns[k]?.answer?.trim() ?? '';
}

const META_GIVEN = new Set(['QUERY.md', 'FOLLOWUP.md', 'ANSWERS.md', 'REVIEWS.md', 'META_PROMPT.md', 'META_REVIEW.md']);
const MAX_NOTE = 200 * 1024;

/**
 * What a Meta-reviewer wrote in its Workspace besides the chat: { files: [{ rel, size }], handoff, note }, each of the
 * last two { rel, text } or null. `handoff` is its Handoff doc (HANDOFF.md at the top; text null when too large to
 * show); `note` is its one other Markdown file when there is exactly one. Both are shown on the board.
 */
export function metaOutput(workspace) {
  const files = producedFiles(workspace).filter((f) => !META_GIVEN.has(f.rel) && !/^(answers|reviews|skills)[\\/]/.test(f.rel));
  // looked up directly: producedFiles stops at 200 files, and the copied answers can be more
  const top = fs.existsSync(workspace) ? fs.readdirSync(workspace, { withFileTypes: true }) : [];
  const rel = top.find((e) => e.isFile() && /^handoff[^\\/]*\.md$/i.test(e.name))?.name ?? null;
  const read = (r) => (fs.statSync(path.join(workspace, r)).size <= MAX_NOTE ? fs.readFileSync(path.join(workspace, r), 'utf8') : null);
  const handoff = rel ? { rel, text: read(rel) } : null;
  const md = files.filter((f) => f.rel !== rel && /\.(md|markdown|txt)$/i.test(f.rel));
  const note = md.length === 1 && md[0].size <= MAX_NOTE ? { rel: md[0].rel, text: read(md[0].rel) } : null;
  return { files, handoff, note };
}

/** Parse the markdown Scorecard as a fallback when scores.json is missing or broken. */
function scoresFromMarkdown(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const m = /^\|\s*(?:回答\s*)?([A-Za-z0-9._-]+)\s*\|\s*(\d+(?:\.\d+)?)\s*(?:\/\s*10)?\s*\|\s*(.+?)\s*\|?\s*$/.exec(line.trim());
    if (m) rows.push({ answer: m[1], score: Number(m[2]), reason: m[3] });
  }
  return rows;
}

/** The Reviewer's Scorecard mapped back to Agent ids, or null while it is not written yet. */
export function readReviewResult(review) {
  const ws = review.agent.workspace;
  const json = readJson(path.join(ws, 'scores.json'));
  let summary = typeof json?.summary === 'string' ? json.summary : null;
  let rows = Array.isArray(json?.scores) ? json.scores : null;
  if (!rows?.length) {
    const md = fs.existsSync(path.join(ws, 'review.md')) ? fs.readFileSync(path.join(ws, 'review.md'), 'utf8') : '';
    rows = scoresFromMarkdown(md);
    summary ??= /##?\s*总结\s*\n+([\s\S]*?)(\n##|\n\||$)/.exec(md)?.[1]?.trim() ?? null;
  }
  if (!rows?.length) return null;
  const scores = rows
    .map((r) => {
      const label = String(r.answer ?? '').replace(/^回答\s*/, '').trim();
      const agentId = review.mapping[label] ?? null;
      const guess = r.guess ? String(r.guess).trim() : null;
      return {
        label,
        agentId,
        score: Number(r.score),
        reason: String(r.reason ?? '').trim(),
        ...(guess ? { guess, guessWhy: String(r.guessWhy ?? '').trim(), guessRight: normalize(guess) === normalize(review.names?.[agentId]) } : {}),
      };
    })
    .filter((r) => r.agentId && Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score);
  if (!scores.length) return null;
  const guessed = scores.filter((r) => r.guess);
  const own = scores.find((r) => r.agentId === review.reviewerId);
  const guesses = guessed.length
    ? { right: guessed.filter((r) => r.guessRight).length, total: guessed.length, ...(own?.guess ? { self: own.guessRight } : {}) }
    : null;
  return { summary, scores, guesses, notes: fs.existsSync(path.join(ws, 'review.md')), readAt: nowIso() };
}
