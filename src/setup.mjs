// One-time machine setup that lives outside the repo: Cursor and Antigravity launchers that open a DevTools port.
// Everything here is reversible with `fanout setup --undo`.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, run } from './lib.mjs';

const APPS_DIR = path.join(HOME, '.local/share/applications');
const MARKER = 'X-Fanout-Generated=true';
// A fixed port: with port 0, every extra Electron start (cursor:// links, opening files) rewrites
// ~/.config/Cursor/DevToolsActivePort with a port that dies a second later.
export const CDP_PORT = 29229;
export const CDP_FLAG = `--remote-debugging-port=${CDP_PORT}`;
// Antigravity's: only to show one conversation in its window (it has no link for that). Its shell supports the switch.
export const AGY_CDP_PORT = 29230;
export const AGY_CDP_FLAG = `--remote-debugging-port=${AGY_CDP_PORT}`;
const LAUNCHERS = [
  { app: 'cursor', name: 'cursor.desktop', dir: '/usr/share/applications', exec: '/usr/share/cursor/cursor', flag: CDP_FLAG },
  { app: 'cursor', name: 'cursor-url-handler.desktop', dir: '/usr/share/applications', exec: '/usr/share/cursor/cursor', flag: CDP_FLAG },
  { app: 'antigravity', name: 'antigravity_antigravity.desktop', dir: '/var/lib/snapd/desktop/applications', exec: '/snap/bin/antigravity', flag: AGY_CDP_FLAG, optional: true },
];

/** Copy of a system launcher with the DevTools flag added to every Exec line that starts the app. */
export function patched(systemText, { exec, flag }) {
  const starts = new RegExp(`^Exec=${exec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
  const lines = systemText.split('\n').map((line) => (starts.test(line) ? line.replace(/ --remote-debugging-port=\d+/, '').replace(exec, `${exec} ${flag}`) : line));
  const entry = lines.indexOf('[Desktop Entry]');
  lines.splice(entry + 1, 0, MARKER);
  return lines.join('\n');
}

const APP_ENTRY = path.join(APPS_DIR, 'fanout.desktop');
const REPO = path.resolve(import.meta.dirname, '..');

/** fanout's own app entry: a launcher in the app grid, and the name + icon GNOME shows on notifications. */
export function appEntryContent() {
  return [
    '[Desktop Entry]',
    MARKER,
    'Type=Application',
    'Name=fanout',
    'Comment=一次输入 Query，分发给所有 coding agent',
    `Exec=${path.join(REPO, 'bin/fanout.mjs')}`,
    `Icon=${path.join(REPO, 'public/icon.svg')}`,
    'Terminal=false',
    'Categories=Development;',
    'StartupNotify=false',
    '',
  ].join('\n');
}

export function appEntryPlan() {
  const current = fs.existsSync(APP_ENTRY) ? fs.readFileSync(APP_ENTRY, 'utf8') : null;
  return { dest: APP_ENTRY, installed: current?.includes(MARKER) ?? false, upToDate: current === appEntryContent() };
}

export async function installAppEntry() {
  fs.mkdirSync(APPS_DIR, { recursive: true });
  fs.writeFileSync(APP_ENTRY, appEntryContent());
  await run('update-desktop-database', [APPS_DIR]);
}

export async function uninstallAppEntry() {
  if (appEntryPlan().installed) fs.rmSync(APP_ENTRY);
  await run('update-desktop-database', [APPS_DIR]);
}

/** The launchers to override (one app's, or all), each with what fanout would write and what is there now. */
export function launcherPlan(app = null) {
  return LAUNCHERS.filter((l) => !app || l.app === app).map((l) => {
    const { name } = l;
    const source = path.join(l.dir, name);
    const dest = path.join(APPS_DIR, name);
    const current = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    const content = fs.existsSync(source) ? patched(fs.readFileSync(source, 'utf8'), l) : null;
    return {
      app: l.app,
      optional: Boolean(l.optional),
      name,
      source,
      dest,
      content,
      installed: current !== null && current.includes(MARKER),
      upToDate: current === content,
      foreign: current !== null && !current.includes(MARKER), // someone else's override: back it up first
    };
  });
}

export async function installLaunchers() {
  fs.mkdirSync(APPS_DIR, { recursive: true });
  for (const item of launcherPlan()) {
    if (!item.content && item.optional) continue; // that app is not installed
    if (!item.content) throw new Error(`missing system launcher ${item.source}`);
    if (item.foreign) fs.copyFileSync(item.dest, `${item.dest}.fanout-backup`);
    fs.writeFileSync(item.dest, item.content);
  }
  await run('update-desktop-database', [APPS_DIR]);
}

export async function uninstallLaunchers() {
  for (const item of launcherPlan()) {
    if (!item.installed) continue;
    fs.rmSync(item.dest);
    if (fs.existsSync(`${item.dest}.fanout-backup`)) fs.renameSync(`${item.dest}.fanout-backup`, item.dest);
  }
  await run('update-desktop-database', [APPS_DIR]);
}
