// One Effort level for the whole Task, translated to each Host app's own scale.
import path from 'node:path';
import { HOME, sqliteQuery } from './lib.mjs';

/** Levels offered in the page/CLI. `max` means "the highest this model has". Empty = Roster default. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'max'];

/**
 * Claude: low…max as is. Codex: its top level is `ultra`. Cursor: resolved per model, see cursorLevel().
 * An Agent's Roster `maxEffort` caps `max` (e.g. astra tops out at Codex `max`; astra-ultra is the `ultra` one).
 */
export function effortFor(host, level, agent) {
  if (!level) return null;
  if (level === 'max' && agent?.maxEffort) return agent.maxEffort;
  if (host === 'codex') return level === 'max' ? 'ultra' : level;
  return level;
}

// ---------------------------------------------------------------- Cursor model catalog (read-only)

const CURSOR_DB = path.join(HOME, '.config/Cursor/User/globalStorage/state.vscdb');
const CATALOG_KEY = 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';
let catalog = null;
let catalogAt = 0;

/** modelId → { displayName, reasoning: { id, name, values: [{ value, displayName }] } | null } */
export async function cursorCatalog() {
  if (catalog && Date.now() - catalogAt < 10 * 60_000) return catalog;
  const [row] = await sqliteQuery(CURSOR_DB, 'SELECT value FROM ItemTable WHERE key = ?', [CATALOG_KEY]);
  const models = row ? (JSON.parse(row.value).availableDefaultModels2 ?? []) : [];
  catalog = new Map(
    models.map((m) => {
      const def = (m.parameterDefinitions ?? []).find((d) => /reasoning/.test(d.id));
      const values = def?.parameterType?.enumParameter?.values ?? [];
      return [m.name, { displayName: m.clientDisplayName ?? m.name, reasoning: def ? { id: def.id, name: def.name, values } : null }];
    }),
  );
  catalogAt = Date.now();
  return catalog;
}

/**
 * The reasoning value to use for a Cursor model: `max` → its highest value, a missing level → the next
 * higher one (GLM has no medium → high). Returns { param, value, displayName } or null if the model has none.
 */
export function cursorLevel(info, level) {
  const r = info?.reasoning;
  if (!r || !level) return null;
  const values = r.values.filter((v) => v.value !== 'minimal');
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  const pick =
    level === 'max'
      ? values.at(-1)
      : (values.find((v) => v.value === level) ?? values.find((v) => order.indexOf(v.value) > order.indexOf(level)) ?? values.at(-1));
  return pick ? { param: r, value: pick.value, displayName: pick.displayName } : null;
}
