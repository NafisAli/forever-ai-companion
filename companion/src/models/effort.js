// Per-chat Effort resolution for subscription ACP providers (`claude-code` and
// `antigravity`). Reads `req.chat.effort` (ignoring saved `cfg.efforts` and
// ignoring `req.chat.effort` on proactive tips), validates it against the
// Model Catalog's per-model effort levels, and returns both the wire value to
// send to the provider and the real effort level for the Token Usage Ledger.
import defaultCatalog, { EFFORT_SUFFIX_RE } from './catalog.js';

const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
const KNOWN_CLAUDE_EFFORTS = new Set(EFFORT_RANK);
export const IN_GAME_EFFORT_PRESETS = Object.freeze(['claude-code', 'antigravity']);
const SUBSCRIPTION_EFFORT_PRESETS = new Set(IN_GAME_EFFORT_PRESETS);
export const isInGameEffortPreset = (preset) => SUBSCRIPTION_EFFORT_PRESETS.has(preset);
export const MAX_STATUS_EFFORT_DESC_CHARS = 400;
export const MAX_STATUS_EFFORT_DESC_BYTES = 512;

const makeResult = ({
  wireEffort = null,
  defaultEffort = null,
  knownDefaultEffort = null,
  cliEffort = null,
  ledgerEffort = null,
  supported = null,
} = {}) => ({ wireEffort, defaultEffort, knownDefaultEffort, cliEffort, ledgerEffort, supported });

const UNSUPPORTED = makeResult({ supported: false });

function findCatalogEntry(models, modelId) {
  if (!Array.isArray(models) || !models.length) return null;
  const want = String(modelId ?? '').trim() || 'default';
  const lower = want.toLowerCase();
  const exact = models.find((m) => m.id === want)
    || models.find((m) => String(m.id || '').toLowerCase() === lower);
  if (exact) return exact;
  const base = EFFORT_SUFFIX_RE.exec(want)?.[1];
  if (!base) return null;
  const baseLower = base.toLowerCase();
  return models.find((m) => m.id === base)
    || models.find((m) => String(m.id || '').toLowerCase() === baseLower)
    || null;
}

function requestedTurnEffort(req, tipEffort = null) {
  const raw = req?.proactive !== undefined ? tipEffort : req?.chat?.effort;
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'default') return null;
  return clean;
}

export function matchEffortId(list, want) {
  if (!want || !Array.isArray(list)) return null;
  const lower = String(want).trim().toLowerCase();
  return list.find((id) => String(id).toLowerCase() === lower) || null;
}

// Picks Medium if offered, otherwise the lowest effort level (ranking standard
// effort names first so unordered provider lists still pick the true lowest).
export function pickLowestOrMediumEffort(ids) {
  if (!Array.isArray(ids) || !ids.length) return 'medium';
  const medium = matchEffortId(ids, 'medium');
  if (medium) return medium;
  for (const level of EFFORT_RANK) {
    const hit = matchEffortId(ids, level);
    if (hit) return hit;
  }
  return ids[0];
}

// Validates a desired effort against a live ACP `thought_level` option list.
// Falls back to `defaultEffort` (if provided), else `'default'` if offered,
// else Medium or the lowest offered level.
export function resolveOptionEffort(avail, desiredEffort, defaultEffort = null, fallbackFn = null) {
  const matched = matchEffortId(avail, desiredEffort);
  if (matched) return matched;
  if (!Array.isArray(avail) || !avail.length) return desiredEffort || defaultEffort || null;
  if (defaultEffort !== null && defaultEffort !== undefined) {
    return matchEffortId(avail, defaultEffort)
      || matchEffortId(avail, 'default')
      || pickLowestOrMediumEffort(avail);
  }
  if (typeof fallbackFn === 'function') {
    const fb = fallbackFn(avail, desiredEffort);
    return matchEffortId(avail, fb) || fb;
  }
  return pickLowestOrMediumEffort(avail);
}

// Resolves the effort for one turn of a subscription provider (`claude-code` or
// `antigravity`), ignoring saved `cfg.efforts`. Proactive tips use `tipEffort`
// (never `req.chat.effort`); manual turns use `req.chat.effort` (never `tipEffort`).
export function resolveTurnEffort(preset, { model = 'default', req = {}, tipEffort = null, catalog = defaultCatalog } = {}) {
  const requested = requestedTurnEffort(req, tipEffort);
  const models = catalog?.list?.(preset)?.models || [];
  const entry = findCatalogEntry(models, model);

  if (preset === 'claude-code') {
    if (Array.isArray(entry?.effortLevels)) {
      if (!entry.effortLevels.length) return { ...UNSUPPORTED };
      const ids = entry.effortLevels.map((l) => l.id);
      const matched = matchEffortId(ids, requested);
      const knownDefault = matchEffortId(ids, entry.defaultEffort);
      if (matched) {
        return makeResult({
          wireEffort: matched,
          defaultEffort: 'default',
          knownDefaultEffort: knownDefault,
          cliEffort: matched,
          ledgerEffort: matched,
          supported: true,
        });
      }
      return makeResult({
        wireEffort: 'default',
        defaultEffort: 'default',
        knownDefaultEffort: knownDefault,
        ledgerEffort: knownDefault || 'default',
        supported: true,
      });
    }

    // Effort levels not yet discovered (seed catalog or unlisted model).
    if (requested) {
      const cliEffort = KNOWN_CLAUDE_EFFORTS.has(requested) ? requested : null;
      return makeResult({
        wireEffort: requested,
        defaultEffort: 'default',
        cliEffort,
        ledgerEffort: cliEffort || 'default',
      });
    }
    return makeResult({ wireEffort: 'default', defaultEffort: 'default', ledgerEffort: 'default' });
  }

  if (preset === 'antigravity') {
    if (Array.isArray(entry?.effortLevels)) {
      if (!entry.effortLevels.length) return { ...UNSUPPORTED };
      const ids = entry.effortLevels.map((l) => l.id);
      const def = matchEffortId(ids, entry.defaultEffort) || pickLowestOrMediumEffort(ids);
      const chosen = matchEffortId(ids, requested) || def;
      return makeResult({
        wireEffort: chosen,
        defaultEffort: def,
        knownDefaultEffort: def,
        ledgerEffort: chosen,
        supported: true,
      });
    }

    // Seed catalog or 2.2.1 cache without discovered effortLevels:
    // default is Medium (or lowest listed), and an explicit pick is deferred to live session options.
    const seedIds = Array.isArray(entry?.efforts) && entry.efforts.length ? entry.efforts : [];
    const def = seedIds.length ? pickLowestOrMediumEffort(seedIds) : 'medium';
    const wireEffort = requested || def;
    return makeResult({ wireEffort, defaultEffort: def, ledgerEffort: wireEffort });
  }

  return makeResult();
}

function truncateEffortDesc(raw, maxChars = MAX_STATUS_EFFORT_DESC_CHARS, maxBytes = MAX_STATUS_EFFORT_DESC_BYTES) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const codepoints = Array.from(clean);
  if (codepoints.length <= maxChars && Buffer.byteLength(clean, 'utf8') <= maxBytes) {
    return clean;
  }
  const ellipsis = '...';
  const charBudget = Math.max(0, maxChars - ellipsis.length);
  const byteBudget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));
  let out = '';
  let bytes = 0;
  let chars = 0;
  for (const ch of codepoints) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chars + 1 > charBudget || bytes + chBytes > byteBudget) break;
    out += ch;
    bytes += chBytes;
    chars += 1;
  }
  return `${out.trimEnd()}${ellipsis}`;
}

// Builds the `effort` field for a `status` Control Frame from the live Model Catalog:
// `{ model, levels: [{ id, name, desc? }], default? }`, or null when levels are unknown,
// empty, seed-only, or for providers outside Claude Subscription and Antigravity.
export function buildStatusEffort(preset, { model = 'default', catalog = defaultCatalog } = {}) {
  if (!SUBSCRIPTION_EFFORT_PRESETS.has(preset)) return null;
  const listed = catalog?.list?.(preset);
  if (!listed || listed.source !== 'live' || !Array.isArray(listed.models)) return null;
  const entry = findCatalogEntry(listed.models, model);
  if (!entry || !Array.isArray(entry.effortLevels) || !entry.effortLevels.length) return null;

  const levels = [];
  for (const lvl of entry.effortLevels) {
    const id = typeof lvl?.id === 'string' ? lvl.id.trim() : '';
    const name = typeof lvl?.name === 'string' ? lvl.name.trim() : '';
    if (!id || !name) continue;
    const desc = truncateEffortDesc(lvl.description);
    levels.push(desc ? { id, name, desc } : { id, name });
  }
  if (!levels.length) return null;

  const matchedDefault = matchEffortId(levels.map((l) => l.id), entry.defaultEffort);
  return {
    model: entry.id,
    levels,
    ...(matchedDefault ? { default: matchedDefault } : {}),
  };
}
