// Answers: what each Agent said (every turn's prompt + final answer) and which files it produced.
// Read-only: Claude transcripts, Codex's own thread/turns/list API, Cursor's state DB (text without thinking).
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_BIN, startAppServer } from './codex-protocol.mjs';
import { turns as antigravityTurns } from './hosts/antigravity.mjs';
import { currentTranscript, isHumanPrompt, typedPrompt } from './hosts/claude.mjs';
import { HOME, sqliteQuery } from './lib.mjs';

const CURSOR_DB = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');
const SKIP_DIRS = new Set(['_inputs', '.git', '.fanout', 'node_modules', '.venv', '__pycache__']);

/** The text that ends a turn: everything after its last tool call, or its last text if it never called one. */
function finalText(segments) {
  const lastTool = segments.findLastIndex((s) => s.tool);
  const after = segments.slice(lastTool + 1).filter((s) => s.text?.trim());
  if (after.length) return after.map((s) => s.text.trim()).join('\n\n');
  return segments.filter((s) => s.text?.trim()).at(-1)?.text.trim() ?? '';
}

function claudeTurns(agent) {
  const current = currentTranscript(agent);
  if (!current || !fs.existsSync(current.file)) return [];
  const turns = [];
  for (const line of fs.readFileSync(current.file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.isSidechain || r.isMeta) continue;
    const content = r.message?.content;
    if (r.type === 'user' && isHumanPrompt(r)) {
      // Only injected text (a reminder, a background-task notice): the turn goes on. The desktop also prepends a
      // reminder to the first message typed after an import, so strip injected parts rather than skip the record.
      const prompt = typedPrompt(r);
      if (!prompt) continue;
      turns.push({ prompt, segments: [] });
    } else if (r.type === 'assistant' && r.message?.model === '<synthetic>') {
      if (turns.length) turns.at(-1).cut = true; // "API Error: …", "No response requested." when a turn is cut off
    } else if (r.type === 'assistant' && Array.isArray(content) && turns.length) {
      turns.at(-1).cut = false; // it went on after all
      for (const c of content) {
        if (c.type === 'text') turns.at(-1).segments.push({ text: c.text });
        else if (c.type === 'tool_use') turns.at(-1).segments.push({ tool: c.name });
      }
    }
  }
  return turns.map((t) => ({ prompt: t.prompt, answer: finalText(t.segments), ...(t.cut && { cut: true }) }));
}

async function codexTurns(agent, cfg) {
  if (!agent.ids?.threadId) return [];
  const { rpc } = await startAppServer({ bin: cfg.bin ?? CODEX_BIN, cwd: agent.workspace });
  try {
    const turns = [];
    let cursor = null;
    do {
      const page = await rpc.request('thread/turns/list', { threadId: agent.ids.threadId, itemsView: 'summary', sortDirection: 'asc', limit: 100, cursor });
      for (const turn of page.data) {
        const items = turn.items ?? [];
        const user = items.find((i) => i.type === 'userMessage');
        const answers = items.filter((i) => i.type === 'agentMessage');
        const final = answers.findLast((i) => i.phase === 'final_answer') ?? answers.at(-1);
        const prompt = (user?.content ?? []).map((c) => c.text ?? '').join('\n');
        if (prompt || final) turns.push({ prompt, answer: final?.text ?? (turn.status === 'interrupted' ? '（这一轮被中断）' : '') });
      }
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return turns;
  } finally {
    rpc.close();
  }
}

async function cursorTurns(agent) {
  const cid = agent.ids?.composerId;
  if (!cid) return [];
  const [head] = await sqliteQuery(CURSOR_DB, 'SELECT value FROM cursorDiskKV WHERE key = ?', [`composerData:${cid}`]);
  if (!head) return [];
  const order = JSON.parse(head.value).fullConversationHeadersOnly ?? [];
  const turns = [];
  for (const { bubbleId } of order) {
    const [row] = await sqliteQuery(CURSOR_DB, 'SELECT value FROM cursorDiskKV WHERE key = ?', [`bubbleId:${cid}:${bubbleId}`]);
    if (!row) continue;
    const b = JSON.parse(row.value);
    if (b.type === 1) turns.push({ prompt: b.text ?? '', segments: [] });
    else if (b.type === 2 && turns.length) {
      if (b.toolFormerData) turns.at(-1).segments.push({ tool: b.toolFormerData.name ?? 'tool' });
      if (b.text?.trim()) turns.at(-1).segments.push({ text: b.text }); // `thinking` is kept apart and left out
    }
  }
  return turns.map((t) => ({ prompt: t.prompt, answer: finalText(t.segments) }));
}

/** Files the Agent wrote in its Workspace (relative paths), skipping inputs and tool folders. */
export function producedFiles(workspace, { maxFiles = 200 } = {}) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= maxFiles) return;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ rel: path.relative(workspace, full), size: fs.statSync(full).size });
    }
  };
  if (fs.existsSync(workspace)) walk(workspace);
  return out;
}

/** { turns: [{ prompt, answer }], files: [{ rel, size }] } for one Agent. */
export async function collectAnswer(agent, cfg = {}) {
  const read = { claude: claudeTurns, codex: codexTurns, cursor: cursorTurns, antigravity: antigravityTurns }[agent.host];
  const turns = read ? await read(agent, cfg) : [];
  return { turns, files: producedFiles(agent.workspace) };
}
