// Per-chat Effort resolution for subscription ACP providers (`claude-code` and
// `antigravity`). Reads `req.chat.effort` (ignoring saved `cfg.efforts` and
// ignoring `req.chat.effort` on proactive tips), validates it against the
// Model Catalog's per-model effort levels, and returns both the wire value to
// send to the provider and the real effort level for the Token Usage Ledger.
import defaultCatalog, { EFFORT_SUFFIX_RE } from './catalog.js';

const KNOWN_CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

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

function requestedChatEffort(req) {
  if (req?.proactive !== undefined) return null;
  const raw = req?.chat?.effort;
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'default') return null;
  return clean;
}

function matchInList(list, want) {
  if (!want || !Array.isArray(list)) return null;
  const lower = String(want).trim().toLowerCase();
  return list.find((id) => String(id).toLowerCase() === lower) || null;
}

function pickAntigravityFallbackDefault(ids) {
  return matchInList(ids, 'medium') || ids[0] || 'medium';
}

// Resolves the effort for one turn of a subscription provider (`claude-code` or
// `antigravity`), ignoring saved `cfg.efforts`.
// Returns:
//   wireEffort         - value to send over ACP `session/set_config_option` (null = model has no effort)
//   defaultEffort      - wire value meaning "model default" if live options reject wireEffort
//   knownDefaultEffort - real default effort name when known from the catalog (maps Claude 'default' -> real level)
//   cliEffort          - value to pass via `--effort` on legacy `claude -p` (null = omit flag)
//   ledgerEffort       - real effort level to record in the Token Usage Ledger (before live engine refinement)
//   supported          - true (has levels), false (proven to have none), or null (unknown; defer to live session)
export function resolveTurnEffort(preset, { model = 'default', req = {}, catalog = defaultCatalog } = {}) {
  const requested = requestedChatEffort(req);
  const models = catalog?.list?.(preset)?.models || [];
  const entry = findCatalogEntry(models, model);

  if (preset === 'claude-code') {
    if (Array.isArray(entry?.effortLevels)) {
      if (!entry.effortLevels.length) {
        return {
          wireEffort: null,
          defaultEffort: null,
          knownDefaultEffort: null,
          cliEffort: null,
          ledgerEffort: null,
          supported: false,
        };
      }
      const ids = entry.effortLevels.map((l) => l.id);
      const matched = matchInList(ids, requested);
      const knownDefault = matchInList(ids, entry.defaultEffort);
      if (matched) {
        return {
          wireEffort: matched,
          defaultEffort: 'default',
          knownDefaultEffort: knownDefault,
          cliEffort: matched,
          ledgerEffort: matched,
          supported: true,
        };
      }
      return {
        wireEffort: 'default',
        defaultEffort: 'default',
        knownDefaultEffort: knownDefault,
        cliEffort: null,
        ledgerEffort: knownDefault || 'default',
        supported: true,
      };
    }

    // Effort levels not yet discovered (seed catalog or unlisted model).
    if (requested) {
      const cliEffort = KNOWN_CLAUDE_EFFORTS.has(requested) ? requested : null;
      return {
        wireEffort: requested,
        defaultEffort: 'default',
        knownDefaultEffort: null,
        cliEffort,
        ledgerEffort: cliEffort || 'default',
        supported: null,
      };
    }
    return {
      wireEffort: 'default',
      defaultEffort: 'default',
      knownDefaultEffort: null,
      cliEffort: null,
      ledgerEffort: 'default',
      supported: null,
    };
  }

  if (preset === 'antigravity') {
    if (Array.isArray(entry?.effortLevels)) {
      if (!entry.effortLevels.length) {
        return {
          wireEffort: null,
          defaultEffort: null,
          knownDefaultEffort: null,
          cliEffort: null,
          ledgerEffort: null,
          supported: false,
        };
      }
      const ids = entry.effortLevels.map((l) => l.id);
      const def = matchInList(ids, entry.defaultEffort) || pickAntigravityFallbackDefault(ids);
      const matched = matchInList(ids, requested);
      const chosen = matched || def;
      return {
        wireEffort: chosen,
        defaultEffort: def,
        knownDefaultEffort: def,
        cliEffort: null,
        ledgerEffort: chosen,
        supported: true,
      };
    }

    // Seed catalog or 2.2.1 cache without discovered effortLevels:
    // default is Medium (or lowest listed), and an explicit pick is deferred to live session options.
    const seedIds = Array.isArray(entry?.efforts) && entry.efforts.length ? entry.efforts : [];
    const def = seedIds.length ? pickAntigravityFallbackDefault(seedIds) : 'medium';
    if (requested) {
      return {
        wireEffort: requested,
        defaultEffort: def,
        knownDefaultEffort: null,
        cliEffort: null,
        ledgerEffort: requested,
        supported: null,
      };
    }
    return {
      wireEffort: def,
      defaultEffort: def,
      knownDefaultEffort: null,
      cliEffort: null,
      ledgerEffort: def,
      supported: null,
    };
  }

  return {
    wireEffort: null,
    defaultEffort: null,
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: null,
    supported: null,
  };
}
