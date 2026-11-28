import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-review-'));
const write = (root, rel, text = 'x') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

test('metaOutput: the Handoff doc apart from other notes; given files and the copied skill are not its output', async () => {
  const { metaOutput } = await import('../src/review.mjs');
  const ws = tmp();
  for (const rel of ['QUERY.md', 'ANSWERS.md', 'REVIEWS.md', 'META_PROMPT.md', 'answers/opus_files/report.md', 'reviews/review/answer.html', 'skills/handoff/SKILL.md']) write(ws, rel);
  write(ws, 'HANDOFF.md', '# 交接\n- [报告](answers/opus_files/report.md)');
  write(ws, 'notes.md', '它自己的笔记');
  const out = metaOutput(ws);
  assert.deepEqual(out.handoff, { rel: 'HANDOFF.md', text: '# 交接\n- [报告](answers/opus_files/report.md)' });
  assert.deepEqual(out.note, { rel: 'notes.md', text: '它自己的笔记' });
  assert.deepEqual(out.files.map((f) => f.rel).sort(), ['HANDOFF.md', 'notes.md']);
  fs.rmSync(path.join(ws, 'HANDOFF.md'));
  assert.equal(metaOutput(ws).handoff, null);
  assert.equal(metaOutput(ws).note.rel, 'notes.md');
});

test('metaPrompt: asks for HANDOFF.md before the answer, with the handoff skill when there is one', async () => {
  const { metaPrompt } = await import('../src/review.mjs');
  const base = { answerers: ['opus（Claude Opus 5.5）', 'astra（GPT-6.2 Astra）'], reviews: 2, round: 1, skipped: [] };
  const withSkill = metaPrompt({ ...base, handoffSkill: true });
  assert.match(withSkill, /回答之前，先按 skills\/handoff\/SKILL\.md 写一份 handoff，存成这个文件夹里的 HANDOFF\.md（不放临时目录）/);
  assert.match(withSkill, /总结我们收集到的所有信息，链接到原始材料，同样的材料只链接一份。$/);
  const without = metaPrompt(base);
  assert.match(without, /回答之前，先写一份 handoff，存成这个文件夹里的 HANDOFF\.md：/);
  assert.doesNotMatch(without, /SKILL\.md|临时目录/);
});

test('handoffSkillDir: the first handoff skill that has a SKILL.md', async () => {
  const { handoffSkillDir } = await import('../src/review.mjs');
  const home = tmp();
  assert.equal(handoffSkillDir(home), null);
  write(home, '.codex/skills/handoff/SKILL.md');
  assert.equal(handoffSkillDir(home), path.join(home, '.codex/skills/handoff'));
  write(home, '.claude/skills/handoff/SKILL.md');
  assert.equal(handoffSkillDir(home), path.join(home, '.claude/skills/handoff'));
});
