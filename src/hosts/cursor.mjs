// Host app: Cursor (glass Agents window).
// Route `cdp`: `cursor <ws>` opens a draft bound to the Workspace; over the DevTools Protocol we pick the model,
// paste the Query and press Send — the Session runs live in Cursor from the first turn.
// Route `prefill`: `cursor <ws>` + Query on the clipboard; the user pastes, picks the model and sends.
// Follow-ups: deep link to the session, then paste + send the same way (see followUp).
import fs from 'node:fs';
import path from 'node:path';
import { buttonText, connectGlass, devtoolsPort, dom, modelMatches, sameText, selectModel, selectReasoning, turnOffFast, waitForEmptyComposer } from '../cursor-cdp.mjs';
import { cursorCatalog, cursorLevel } from '../effort.mjs';
import { CDP_FLAG, launcherPlan } from '../setup.mjs';
import { HOME, copyToClipboard, cursorProjectSlug, cursorWorkspaceId, mtimeMs, parseCursorSlug, readJsonlTail, run, sleep, spawnDetached, sqliteQuery, truncate, waitFor } from '../lib.mjs';

const STATE_DB = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');
const cursorRunning = async () => (await run('pgrep', ['-x', 'cursor'])).code === 0; // never read Cursor's argv: it holds an API key

async function glass(ctx) {
  let port = await devtoolsPort();
  if (!port) {
    if (await cursorRunning()) {
      throw Object.assign(new Error('Cursor is running without its DevTools port: quit Cursor completely and reopen it from the app menu'), { step: 'cdp' });
    }
    ctx.log('starting Cursor with a DevTools port');
    spawnDetached('/usr/share/cursor/cursor', [CDP_FLAG]);
    port = await waitFor(devtoolsPort, { timeout: 45_000, interval: 1_000, label: 'Cursor DevTools port' });
  }
  return waitFor(() => connectGlass(port), { timeout: 45_000, interval: 1_500, label: 'Cursor Agents window' });
}

function transcriptFor(agent) {
  const cid = agent.ids?.composerId;
  if (!cid) return null;
  const file = path.join(HOME, '.cursor/projects', cursorProjectSlug(agent.workspace), 'agent-transcripts', cid, `${cid}.jsonl`);
  return fs.existsSync(file) ? file : null;
}

async function composerFor(dir) {
  const rows = await sqliteQuery(STATE_DB, 'SELECT composerId FROM composerHeaders WHERE workspaceId = ? AND (isSubagent IS NULL OR isSubagent = 0) ORDER BY createdAt DESC', [cursorWorkspaceId(dir)]);
  return rows[0]?.composerId ?? null;
}

export async function doctor() {
  const launchers = launcherPlan('cursor');
  const installed = launchers.every((l) => l.installed);
  const checks = [{ name: 'Cursor launchers with DevTools port', ok: installed, detail: installed ? (launchers.every((l) => l.upToDate) ? 'installed' : 'installed (system launcher changed: re-run setup)') : 'not installed', fix: 'run `fanout setup`' }];
  const cli = path.join(HOME, '.config/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent');
  const status = fs.existsSync(cli) ? await run(cli, ['status'], { timeout: 20_000 }) : null;
  const loggedIn = /Logged in/i.test(status?.stdout ?? '');
  checks.push({ name: 'Cursor CLI login (for usage)', ok: loggedIn, warnOnly: true, detail: loggedIn ? 'logged in' : 'not logged in — Cursor usage shows only the plan', fix: `${cli} login` });
  const port = await devtoolsPort();
  const running = await cursorRunning();
  checks.push({
    name: 'Cursor DevTools port',
    ok: Boolean(port) || !running,
    detail: port ? `port ${port}` : running ? 'Cursor runs without it' : 'Cursor not running (fanout will start it)',
    fix: 'quit Cursor completely and reopen it from the app menu',
  });
  return checks;
}

export async function dispatch(agent, ctx) {
  if (agent.route === 'prefill') return prefill(agent, ctx);
  const { modelId, params } = parseCursorSlug(agent.model);
  await ctx.gui.run(async () => {
    ctx.set({ step: 'connecting to Cursor' });
    const { cdp } = await glass(ctx);
    try {
      ctx.set({ step: 'opening a draft in the Workspace' });
      const opened = await run('cursor', [agent.workspace], { timeout: 30_000 });
      if (opened.code !== 0) throw Object.assign(new Error(`cursor CLI failed: ${opened.stderr.trim()}`), { step: 'draft' });
      await sleep(800);
      const draft = await waitForEmptyComposer(cdp, 25_000);
      if (draft.folder !== path.basename(agent.workspace)) {
        throw Object.assign(new Error(`draft is bound to "${draft.folder}", not ${path.basename(agent.workspace)}`), { step: 'draft' });
      }

      // Expected button text = catalog display name + reasoning level, e.g. "GLM 5.3 Max".
      const info = (await cursorCatalog()).get(modelId);
      const rosterLevel = params.find((p) => /reasoning/.test(p.id))?.value;
      const target = cursorLevel(info, ctx.effortLevel ?? rosterLevel);
      const expected = info && target ? `${info.displayName} ${target.displayName}` : agent.label;
      ctx.set({ step: `selecting ${expected ?? modelId}`, effortUsed: target?.value ?? rosterLevel ?? null });
      let { state } = await selectModel(cdp, modelId, info?.displayName ?? (agent.label ?? modelId).replace(/\s+(Max|High|Medium|Low|Xhigh)$/i, ''));
      if (target && buttonText(state.model).replace(/ Fast$/, '') !== expected) {
        await selectReasoning(cdp, target.param.name, target.displayName);
        state = await dom.composerState(cdp);
      }
      if (/ Fast$/.test(buttonText(state.model))) {
        ctx.set({ step: 'turning Fast mode off' });
        if (await turnOffFast(cdp)) ctx.log('Fast mode was on for this model: turned it off');
        await sleep(300);
        state = await dom.composerState(cdp);
      }
      state.model = buttonText(state.model);
      const ok = target ? state.model === expected : modelMatches(state.model, agent.label, rosterLevel);
      if (!ok) {
        throw Object.assign(new Error(`model shows "${state.model}", expected "${expected}"`), { step: 'model' });
      }

      ctx.set({ step: 'pasting the Query' });
      await dom.pasteText(cdp, ctx.query);
      await sleep(300);
      let filled = await dom.composerState(cdp);
      if (!sameText(filled.text, ctx.query)) {
        await dom.focusInput(cdp);
        await cdp.send('Input.insertText', { text: ctx.query });
        filled = await dom.composerState(cdp);
      }
      if (!sameText(filled.text, ctx.query)) throw Object.assign(new Error('editor text differs from the Query'), { step: 'paste' });

      if (!(await dom.clickSend(cdp))) throw Object.assign(new Error('Send button not active'), { step: 'send' });
      await waitFor(async () => ((await dom.composerState(cdp)).text ?? '').trim() === '', { timeout: 15_000, interval: 300, label: 'composer to clear' });
      const composerId = await waitFor(() => composerFor(agent.workspace), { timeout: 25_000, interval: 1_000, label: 'Cursor Session record' });
      ctx.log(`Cursor agent ${composerId} started (${state.model})`);
      ctx.set({ status: 'running', step: 'in Cursor', ids: { composerId, workspaceId: cursorWorkspaceId(agent.workspace) }, handoff: 'n/a', modelVerified: true });
    } finally {
      cdp.close();
    }
  });
}

export async function observe(agent) {
  if (!agent.ids?.composerId) {
    if (agent.status !== 'manual') return null;
    const composerId = await composerFor(agent.workspace);
    return composerId ? { status: 'running', step: 'in Cursor', ids: { composerId } } : null;
  }
  const [kv] = await sqliteQuery(STATE_DB, 'SELECT value FROM cursorDiskKV WHERE key = ?', [`composerData:${agent.ids.composerId}`]);
  const data = kv ? JSON.parse(kv.value) : null;
  const file = transcriptFor(agent);
  const records = file ? readJsonlTail(file, 512 * 1024) : [];
  const generating = (data?.generatingBubbleIds?.length ?? 0) > 0 || data?.status === 'generating';
  const ended = records.at(-1)?.type === 'turn_ended';
  const patch = { lastActivity: new Date(Math.max(mtimeMs(file ?? ''), data?.lastUpdatedAt ?? 0)).toISOString() };
  if (generating) patch.status = 'running';
  else if (ended || data?.status === 'completed') patch.status = 'idle';
  // From the bubbles, not the transcript file: that one lags behind and mixes in the reasoning.
  const headers = data?.fullConversationHeadersOnly ?? [];
  const summary = await latestAnswerText(agent.ids.composerId, headers);
  if (summary) patch.summary = truncate(summary, 240);
  // Turn times from the bubbles too (lastUpdatedAt moves when a message is added, not when the answer ends).
  const lastUser = headers.findLast((h) => h.type === 1);
  const lastAi = !generating && headers.at(-1)?.type === 2 ? headers.at(-1) : null;
  patch.turn = { lastPromptAt: await bubbleTime(agent.ids.composerId, lastUser), lastEndAt: await bubbleTime(agent.ids.composerId, lastAi) };
  return patch;
}

/** Text of the newest answer bubble since the user's last message (tool-call bubbles have none). */
async function latestAnswerText(composerId, headers) {
  for (let i = headers.length - 1, seen = 0; i >= 0 && headers[i].type === 2 && seen < 40; i--, seen++) {
    const [row] = await sqliteQuery(STATE_DB, "SELECT json_extract(value, '$.text') AS text FROM cursorDiskKV WHERE key = ?", [`bubbleId:${composerId}:${headers[i].bubbleId}`]);
    if (row?.text?.trim()) return row.text;
  }
  return null;
}

async function bubbleTime(composerId, header) {
  if (!header) return null;
  const [row] = await sqliteQuery(STATE_DB, "SELECT json_extract(value, '$.createdAt') AS createdAt FROM cursorDiskKV WHERE key = ?", [`bubbleId:${composerId}:${header.bubbleId}`]);
  return Date.parse(row?.createdAt ?? '') || null;
}

export async function handoff() {}

export async function open(agent, ctx) {
  if (agent.ids?.composerId) {
    await run('gio', ['open', `cursor://anysphere.cursor-deeplink/agent?id=${agent.ids.composerId}`], { timeout: 15_000 });
    return;
  }
  await ctx.gui.run(() => run('cursor', [agent.workspace], { timeout: 30_000 }));
}

export async function watchCommand() {
  return null;
}

/** Follow-up: open the session by deep link, then paste + send into its prompt box, like turn 1. */
/** Select all in the prompt box and delete it (used when a Steer could not be sent). */
async function clearInput(cdp) {
  await dom.focusInput(cdp);
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
}

/**
 * Open the session, paste ctx.query, check it, press Send; returns the model the session shows. `label` names the
 * kind of message in the board's step text. A Steer (clearIfUnsent) may meet Cursor mid-turn showing Stop instead
 * of Send: then nothing is sent and the pasted text is taken out again (Stop is never clicked).
 */
async function typeAndSend(agent, ctx, { label, clearIfUnsent = false }) {
  const { composerId } = agent.ids ?? {};
  if (!composerId) throw Object.assign(new Error('no Cursor session yet'), { step: label });
  let model = null;
  await ctx.gui.run(async () => {
    ctx.set({ step: `${label}：连接 Cursor` });
    const { cdp } = await glass(ctx);
    try {
      ctx.set({ step: `${label}：打开会话` });
      await run('gio', ['open', `cursor://anysphere.cursor-deeplink/agent?id=${composerId}`], { timeout: 15_000 });
      await waitFor(() => dom.sessionShown(cdp, composerId), { timeout: 20_000, interval: 300, label: 'the session in Cursor' });
      await sleep(300);
      const st = await dom.composerState(cdp);
      model = st.model;
      if (st.inputs !== 1) throw Object.assign(new Error(`expected one prompt box in the Agents window, found ${st.inputs}`), { step: label });
      if ((st.text ?? '').trim()) throw Object.assign(new Error('this session has unsent text in its prompt box — clear it in Cursor'), { step: label });
      await dom.pasteText(cdp, ctx.query);
      await sleep(300);
      let filled = await dom.composerState(cdp);
      if (!sameText(filled.text, ctx.query)) {
        await dom.focusInput(cdp);
        await cdp.send('Input.insertText', { text: ctx.query });
        filled = await dom.composerState(cdp);
      }
      if (!sameText(filled.text, ctx.query)) throw Object.assign(new Error('prompt box text differs from the message'), { step: 'paste' });
      if (!(await dom.sessionShown(cdp, composerId))) throw Object.assign(new Error('another session was opened meanwhile'), { step: 'send' });
      if (!(await dom.clickSend(cdp))) {
        if (clearIfUnsent) {
          await clearInput(cdp);
          throw Object.assign(new Error('Cursor shows no Send button while it runs (only Stop): nothing was sent'), { step: 'send' });
        }
        throw Object.assign(new Error('Send button not active'), { step: 'send' });
      }
      await waitFor(async () => ((await dom.composerState(cdp)).text ?? '').trim() === '', { timeout: 15_000, interval: 300, label: 'prompt box to clear' });
    } finally {
      cdp.close();
    }
  });
  return model;
}

export async function followUp(agent, ctx) {
  const model = await typeAndSend(agent, ctx, { label: '追问' });
  ctx.log(`round ${ctx.followUp.round} sent (${model})`);
}

/** Steer: the message goes into the running session the way you would type it in Cursor mid-turn. */
export async function steer(agent, ctx) {
  await typeAndSend(agent, ctx, { label: '插话', clearIfUnsent: true });
  return 'steered';
}

export async function prefill(agent, ctx) {
  await ctx.gui.run(async () => {
    await copyToClipboard(ctx.query);
    await run('cursor', [agent.workspace], { timeout: 30_000 });
  });
  ctx.set({ status: 'manual', route: 'prefill', step: `in Cursor: Ctrl+V, pick ${agent.label ?? agent.model}, Enter`, handoff: 'n/a' });
}
