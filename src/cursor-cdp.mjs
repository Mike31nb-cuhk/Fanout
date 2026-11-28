// Drive Cursor's glass Agents window over the Chrome DevTools Protocol.
// Requires Cursor launched with --remote-debugging-port (see src/setup.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { Cdp, HOME, cdpTargets, run, sleep, waitFor } from './lib.mjs';
import { CDP_PORT } from './setup.mjs';

const PORT_FILE = path.join(HOME, '.config/Cursor/DevToolsActivePort');

// Verified against Cursor 3.20.17 glass (spikes S6–S8, S10).
export const SELECTORS = {
  // The prompt box. Sent messages render with the same editor class (read-only, inside #bubble-…), so an open
  // session has several: only the editable one outside the bubbles is the composer.
  input: '.ui-prompt-input-editor__input[contenteditable="true"]:not([id^="bubble-"] *)',
  submit: 'button.ui-prompt-input-submit-button', // aria-label "Start voice input" when empty, "Send message" with text
  paramsMenu: '[data-testid="selected-model-parameters-submenu-menu"]',
  modelList: '[data-testid="selected-model-list-submenu"]',
  modelItem: (modelId) => `[data-testid="model-item-${modelId}"]`,
  openSession: (composerId) => `[data-composer-id="${composerId}"]`, // the conversation view of an open session
};

// The composer's own container: the nearest ancestor of the editor that holds the Send button (and the model button).
const COMPOSER_ROOT = `(() => {
  const input = document.querySelector(${JSON.stringify(SELECTORS.input)});
  let root = input;
  for (let i = 0; root && i < 12; i++) {
    root = root.parentElement;
    if (root && root.querySelector(${JSON.stringify(SELECTORS.submit)})) return root;
  }
  return null;
})()`;

// Drafts also show the Workspace folder picker, a few levels further up; open sessions have none.
const FOLDER_BUTTON = `(() => {
  let root = document.querySelector(${JSON.stringify(SELECTORS.input)});
  for (let i = 0; root && i < 16; i++) {
    root = root.parentElement;
    const folder = root && root.querySelector('button.ui-select-trigger');
    if (folder) return folder;
  }
  return null;
})()`;

async function isCursorDevtools(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_500) });
    return res.ok && /Cursor\//.test((await res.json())['User-Agent'] ?? '');
  } catch {
    return false;
  }
}

/**
 * Cursor's live DevTools port: the fixed launcher port, else DevToolsActivePort (often stale), else
 * any port a process named "cursor" listens on (`ss` shows names and ports only — never Cursor's argv).
 */
export async function devtoolsPort() {
  if (await isCursorDevtools(CDP_PORT)) return CDP_PORT;
  try {
    const port = Number(fs.readFileSync(PORT_FILE, 'utf8').split('\n')[0]);
    if (port && (await isCursorDevtools(port))) return port;
  } catch {
    // no file
  }
  const ss = await run('ss', ['-ltnpH']);
  const ports = ss.stdout
    .split('\n')
    .filter((line) => line.includes('"cursor"') && /127\.0\.0\.1:\d+/.test(line))
    .map((line) => Number(/127\.0\.0\.1:(\d+)/.exec(line)[1]));
  for (const port of ports) if (await isCursorDevtools(port)) return port;
  return null;
}

const PROBE = `(() => ({
  title: document.title,
  href: location.href,
  hasComposer: !!document.querySelector(${JSON.stringify(SELECTORS.input)}),
  glass: !!document.querySelector('[class*="glass-"]'),
}))()`;

/** Connect to the glass Agents window (the page whose DOM uses glass-* classes). */
export async function connectGlass(port) {
  const pages = (await cdpTargets(port)).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  for (const page of pages) {
    const cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    try {
      const info = await cdp.evaluate(PROBE);
      if (info.glass) {
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        return { cdp, info, target: page };
      }
    } catch {
      // not a workbench page
    }
    cdp.close();
  }
  throw new Error('no glass Agents window found among DevTools targets');
}

/** Small DOM queries evaluated in the page. */
export const dom = {
  composerState: (cdp) =>
    cdp.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(SELECTORS.input)});
      const root = ${COMPOSER_ROOT};
      const submit = root && root.querySelector(${JSON.stringify(SELECTORS.submit)});
      const model = root && [...root.querySelectorAll('button.ui-button')].find((b) => !b.classList.contains('ui-pill'));
      const folder = ${FOLDER_BUTTON};
      return {
        hasInput: !!input,
        inputs: [...document.querySelectorAll(${JSON.stringify(SELECTORS.input)})].filter((e) => e.offsetParent !== null).length,
        text: input ? input.innerText : null,
        focused: !!input && (document.activeElement === input || input.contains(document.activeElement)),
        folder: folder ? folder.innerText.trim() : null,
        model: model ? model.innerText.replace(/\\s+/g, ' ').trim() : null,
        submit: submit ? submit.getAttribute('aria-label') : null,
      };
    })()`),

  /** Is this agent session the one on screen? */
  sessionShown: (cdp, composerId) =>
    cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.openSession(composerId))})].some((e) => e.offsetParent !== null)`),

  clickModelButton: (cdp) =>
    cdp.evaluate(`(() => {
      const root = ${COMPOSER_ROOT};
      const model = root && [...root.querySelectorAll('button.ui-button')].find((b) => !b.classList.contains('ui-pill'));
      if (!model) return false;
      model.click();
      return true;
    })()`),

  /** Click the first visible menu item in `menuSelector` whose text starts with `prefix`. */
  clickMenuItem: (cdp, menuSelector, prefix) =>
    cdp.evaluate(`(() => {
      const menus = [...document.querySelectorAll(${JSON.stringify(menuSelector)})].filter((m) => m.offsetParent !== null);
      for (const menu of menus) {
        const item = [...menu.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=option]')]
          .find((i) => i.innerText.replace(/\\s+/g, ' ').trim().startsWith(${JSON.stringify(prefix)}));
        if (item) { item.click(); return item.innerText.replace(/\\s+/g, ' ').trim(); }
      }
      return null;
    })()`),

  clickSelector: (cdp, selector) =>
    cdp.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null);
      if (!el) return null;
      el.click();
      return el.innerText.replace(/\\s+/g, ' ').trim();
    })()`),

  focusInput: (cdp) =>
    cdp.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(SELECTORS.input)});
      if (!input) return false;
      input.focus();
      return true;
    })()`),

  /** Paste text the way a user would: ProseMirror turns text/plain into proper paragraphs. */
  pasteText: (cdp, text) =>
    cdp.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(SELECTORS.input)});
      if (!input) return false;
      input.focus();
      const data = new DataTransfer();
      data.setData('text/plain', ${JSON.stringify(text)});
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    })()`),

  clickSend: (cdp) =>
    cdp.evaluate(`(() => {
      const root = ${COMPOSER_ROOT};
      const submit = root && root.querySelector(${JSON.stringify(SELECTORS.submit)});
      if (!submit || submit.getAttribute('aria-label') !== 'Send message') return false;
      submit.click();
      return true;
    })()`),
};

export async function pressKey(cdp, key, code = key, keyCode = 0) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode });
  }
}

const visible = (cdp, selector) =>
  cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.offsetParent !== null)`);

/**
 * Pick a model in the open draft: model button → "Model …" → [data-testid=model-item-<id>].
 * Cursor remembers each model's last reasoning level, so the label already includes it (e.g. "GLM 5.3 Max").
 * If the item is not in view, the list's search box narrows it down. Returns the model button's text afterwards.
 */
export async function selectModel(cdp, modelId, searchText = modelId) {
  try {
    if (!(await dom.clickModelButton(cdp))) throw new Error('model button not found');
    await waitFor(() => visible(cdp, SELECTORS.paramsMenu), { timeout: 8_000, interval: 200, label: 'model menu' });
    // The submenu sometimes ignores a click that lands while the menu is still animating: click until it opens.
    await waitFor(
      async () => {
        if (await visible(cdp, SELECTORS.modelList)) return true;
        await dom.clickMenuItem(cdp, SELECTORS.paramsMenu, 'Model');
        await sleep(700);
        return visible(cdp, SELECTORS.modelList);
      },
      { timeout: 10_000, interval: 100, label: 'model list' },
    );
    let picked = await waitFor(() => dom.clickSelector(cdp, SELECTORS.modelItem(modelId)), { timeout: 2_500, interval: 250, label: 'model item' }).catch(() => null);
    if (!picked) {
      const focused = await cdp.evaluate(`(() => {
        const box = [...document.querySelectorAll(${JSON.stringify(SELECTORS.modelList)} + ' input')].find((i) => i.offsetParent !== null);
        if (!box) return false;
        box.focus();
        return true;
      })()`);
      if (focused) await cdp.send('Input.insertText', { text: searchText });
      picked = await waitFor(() => dom.clickSelector(cdp, SELECTORS.modelItem(modelId)), {
        timeout: 6_000,
        interval: 250,
        label: `model-item-${modelId}`,
      });
    }
    await sleep(400);
    return { picked, state: await dom.composerState(cdp) };
  } finally {
    // close whatever menu is still open
    for (let i = 0; i < 2 && (await visible(cdp, '[role=menu]').catch(() => false)); i++) {
      await pressKey(cdp, 'Escape', 'Escape', 27).catch(() => {});
      await sleep(150);
    }
  }
}

/** Does the model button show this Agent's model? Labels may omit the reasoning level. */
export function modelMatches(shown, label, level) {
  if (!label) return true;
  const cap = level ? level[0].toUpperCase() + level.slice(1) : null;
  return shown === label || (cap && shown === `${label} ${cap}`);
}

/** Set the reasoning parameter: model button → "<param name> …" (Reasoning / Effort) → level item. */
export async function selectReasoning(cdp, paramName, levelDisplay) {
  try {
    if (!(await dom.clickModelButton(cdp))) throw new Error('model button not found');
    await waitFor(() => visible(cdp, SELECTORS.paramsMenu), { timeout: 8_000, interval: 200, label: 'model menu' });
    // Like the Model submenu, the click can be swallowed while the menu animates: retry until a level shows.
    const picked = await waitFor(
      async () => {
        const hit = await dom.clickMenuItem(cdp, `[role=menu]:not(${SELECTORS.paramsMenu})`, levelDisplay);
        if (hit) return hit;
        await dom.clickMenuItem(cdp, SELECTORS.paramsMenu, paramName);
        await sleep(600);
        return null;
      },
      { timeout: 10_000, interval: 100, label: `${paramName} ${levelDisplay}` },
    );
    await sleep(300);
    return picked;
  } finally {
    for (let i = 0; i < 2 && (await visible(cdp, '[role=menu]').catch(() => false)); i++) {
      await pressKey(cdp, 'Escape', 'Escape', 27).catch(() => {});
      await sleep(150);
    }
  }
}

/**
 * Turn the model's Fast mode off (it costs more; Cursor remembers it per model and turns it on by default for some,
 * e.g. Composer and Grok): model button → the "Fast" checkbox item. Returns true when it was on.
 */
export async function turnOffFast(cdp) {
  try {
    if (!(await dom.clickModelButton(cdp))) throw new Error('model button not found');
    await waitFor(() => visible(cdp, SELECTORS.paramsMenu), { timeout: 8_000, interval: 200, label: 'model menu' });
    await sleep(400);
    return await cdp.evaluate(`(() => {
      const box = [...document.querySelectorAll(${JSON.stringify(SELECTORS.paramsMenu)} + ' [role=menuitemcheckbox]')]
        .find((e) => e.offsetParent !== null && e.innerText.replace(/[\\s\\u200b]+/g, ' ').trim().startsWith('Fast'));
      if (!box || box.getAttribute('aria-checked') !== 'true') return false;
      box.click();
      return true;
    })()`);
  } finally {
    for (let i = 0; i < 2 && (await visible(cdp, '[role=menu]').catch(() => false)); i++) {
      await pressKey(cdp, 'Escape', 'Escape', 27).catch(() => {});
      await sleep(150);
    }
  }
}

/** Model button text without Cursor's zero-width spaces. */
export const buttonText = (s) => (s ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();

/** Normalized comparison of editor text with what we meant to send. */
export const sameText = (a, b) => (a ?? '').replace(/\s+/g, ' ').trim() === (b ?? '').replace(/\s+/g, ' ').trim();

export async function waitForEmptyComposer(cdp, timeout = 20_000) {
  return waitFor(
    async () => {
      const st = await dom.composerState(cdp);
      return st.hasInput && (st.text ?? '').trim() === '' ? st : null;
    },
    { timeout, interval: 400, label: 'empty glass composer' },
  );
}

export { sleep };
