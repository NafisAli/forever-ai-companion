// Model Catalog: what models each provider offers. Callers only use list(), observe()
// and refresh(); how a provider reports its models lives in models/sources/.
//
// The live list survives restarts in a small JSON file (`{ version, presets: { <preset>:
// { models, fetchedAt } } }`, `fetchedAt` = epoch milliseconds, a number everywhere). It is
// served instantly, even when old; once older than the TTL one background refresh is
// started (when the provider can actively discover and the app gave a discovery context).
import nodeFs from 'node:fs';
import path from 'node:path';
import { SOURCES } from './sources/index.js';
import { writeAtomic } from '../downlink/state.js';

export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
// After a failed (or any) background attempt, wait this long before trying again.
const RETRY_MS = 15 * 60 * 1000;
const FILE_VERSION = 1;
// "<base>-<effort>": group 1 is the base model id, group 2 the effort. The one home of this rule.
export const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
// The agent's own "no explicit model" choice: always valid, never substituted.
const PLAN_DEFAULT = { id: 'default', label: "your plan's default" };

const validEffortLevel = (l) => Boolean(l && typeof l === 'object'
  && typeof l.id === 'string' && l.id.trim().length > 0
  && typeof l.name === 'string' && l.name.trim().length > 0
  && (l.description === undefined || typeof l.description === 'string'));

const validEntryEffort = (m) => {
  if (m.effortLevels !== undefined) {
    if (!Array.isArray(m.effortLevels) || !m.effortLevels.every(validEffortLevel)) return false;
  }
  if (m.defaultEffort !== undefined) {
    if (typeof m.defaultEffort !== 'string' || !m.defaultEffort.trim()) return false;
    if (!Array.isArray(m.effortLevels) || !m.effortLevels.some((l) => l.id === m.defaultEffort)) return false;
  }
  return true;
};

const validEntries = (models) => Array.isArray(models) && models.length > 0
  && models.every((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id && typeof m.label === 'string' && validEntryEffort(m));

const cloneEffortLevels = (levels) => levels.map((l) => ({ ...l }));

const cloneEntry = (m) => ({
  ...m,
  ...(Array.isArray(m.efforts) ? { efforts: [...m.efforts] } : {}),
  ...(Array.isArray(m.effortLevels) ? { effortLevels: cloneEffortLevels(m.effortLevels) } : {}),
});

// opts: { file (path or () => path; none = memory only), context (preset => discovery context),
//         now, fs, ttlMs }
export function createCatalog(sources = SOURCES, opts = {}) {
  const byPreset = new Map(sources.map((s) => [s.preset, s]));
  const live = new Map(); // preset -> { models, fetchedAt }
  const unknown = new Map(); // presets this build has no source for: kept as found when rewriting
  const inflight = new Map(); // preset -> Promise
  const prior = new Map(); // preset -> ids seen in an earlier live list
  const attemptedAt = new Map(); // preset -> ms of the last background attempt
  const refreshSeq = new Map(); // preset -> monotonic refresh start counter
  const storedSeq = new Map(); // preset -> seq of newest refresh written to live cache
  const listeners = new Set(); // (preset) => void
  let { file = null, context = null } = opts;
  const now = opts.now || Date.now;
  const fs = opts.fs || nodeFs;
  const ttlMs = opts.ttlMs ?? CATALOG_TTL_MS;
  let loaded = false;

  const filePath = () => {
    try { return (typeof file === 'function' ? file() : file) || null; } catch { return null; }
  };

  // Reads the persisted catalog once. Missing or corrupt: nothing is loaded (the seed serves).
  const load = () => {
    if (loaded) return;
    loaded = true;
    const p = filePath();
    if (!p) return;
    try {
      const json = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const [preset, hit] of Object.entries(json?.presets || {})) {
        if (!byPreset.has(preset)) { if (!unknown.has(preset)) unknown.set(preset, hit); continue; }
        if (live.has(preset)) continue;
        if (!validEntries(hit?.models) || !Number.isFinite(hit?.fetchedAt)) continue;
        live.set(preset, { models: hit.models, fetchedAt: hit.fetchedAt });
      }
    } catch { /* missing or corrupt: fall back to the seed */ }
  };

  const save = () => {
    const p = filePath();
    if (!p) return;
    try {
      const presets = Object.fromEntries(unknown);
      for (const [preset, hit] of live) presets[preset] = { models: hit.models, fetchedAt: hit.fetchedAt };
      writeAtomic(p, JSON.stringify({ version: FILE_VERSION, presets }, null, 2));
    } catch { /* a read-only data folder must not break a turn */ }
  };

  const store = (preset, models) => {
    // Ids of a list that is being replaced stay "known": a later absence then means retired.
    const old = live.get(preset);
    if (old) {
      const set = prior.get(preset) || new Set();
      for (const m of old.models) set.add(m.id);
      prior.set(preset, set);
    }
    live.set(preset, { models: models.map(cloneEntry), fetchedAt: now() });
    save();
    for (const fn of listeners) {
      try { fn(preset); } catch { /* a listener must never break catalog updates */ }
    }
  };

  const snapshot = (preset) => {
    const src = byPreset.get(preset);
    if (!src) return { models: [], source: 'seed', fetchedAt: null };
    const hit = live.get(preset);
    if (hit) {
      // A hint text belongs to the app's own wording, not to the agent: live entries inherit the seed's.
      const hints = new Map(src.seed.filter((m) => m.hintKey).map((m) => [m.id, m.hintKey]));
      return {
        models: hit.models.map((m) => {
          const cloned = cloneEntry(m);
          const hintKey = hints.get(m.id);
          const desc = !m.description && !hintKey ? src.fallbackDescription?.(m.id) : null;
          return {
            ...(hintKey ? { hintKey } : {}),
            ...cloned,
            ...(desc ? { description: desc } : {}),
            ...(src.isSecondary?.(m, hit.models) ? { secondary: true } : {}),
          };
        }),
        source: 'live',
        fetchedAt: hit.fetchedAt,
      };
    }
    return {
      models: src.seed.map((m) => {
        const cloned = cloneEntry(m);
        const desc = !m.description && !m.hintKey ? src.fallbackDescription?.(m.id) : null;
        return desc ? { ...cloned, description: desc } : cloned;
      }),
      source: 'seed',
      fetchedAt: null,
    };
  };

  // Active discovery. Resolves { ...list(preset), refreshed, error? }; never rejects, and a
  // failed discovery keeps the last good data.
  // `background`: started by a stale cache, not by a player's click.
  // `contextOverride`: per-call discovery context (e.g. a transient unsaved API key), never
  // stored on the catalog and not coalesced with an unrelated in-flight refresh.
  function refresh(preset, { background = false, contextOverride } = {}) {
    const src = byPreset.get(preset);
    if (!src?.discover) return Promise.resolve({ ...snapshot(preset), refreshed: false, error: 'unsupported' });
    const hasOverride = contextOverride !== undefined;
    if (!hasOverride && inflight.has(preset)) return inflight.get(preset);
    load();
    const seq = (refreshSeq.get(preset) || 0) + 1;
    refreshSeq.set(preset, seq);
    const run = (async () => {
      try {
        const ctx = hasOverride
          ? await (typeof contextOverride === 'function' ? contextOverride(preset) : contextOverride)
          : await context?.(preset);
        if (!ctx) throw new Error('unavailable');
        if (background && ctx.manualOnly) throw new Error('manual-only');
        const models = await src.discover(ctx);
        if (!validEntries(models)) throw new Error('empty');
        if (seq < (storedSeq.get(preset) || 0)) {
          return { ...snapshot(preset), refreshed: false, error: 'stale' };
        }
        storedSeq.set(preset, seq);
        store(preset, models);
        return { ...snapshot(preset), refreshed: true };
      } catch (e) {
        return { ...snapshot(preset), refreshed: false, error: String(e?.message || e) };
      } finally {
        if (!hasOverride) inflight.delete(preset);
      }
    })();
    if (!hasOverride) inflight.set(preset, run);
    return run;
  }

  const supportsPlanDefault = (src, snap) => snap.models.some((m) => m.id === 'default')
    || Boolean(src?.seed?.some((m) => m.id === 'default'));

  const fallbackForApi = (src, snap, excludeId = null) => {
    if (snap.source === 'live' && snap.models.length) {
      const pool = excludeId ? snap.models.filter((m) => m.id !== excludeId) : snap.models;
      const list = pool.length ? pool : snap.models;
      const pick = list.find((m) => m.id === src.defaultChoice)
        || list.find((m) => !m.secondary)
        || list[0];
      return { id: pick.id, label: pick.label };
    }
    const seedHit = src.seed?.find((m) => m.id === src.defaultChoice);
    if (src.defaultChoice && src.defaultChoice !== excludeId) {
      return {
        id: src.defaultChoice,
        label: seedHit?.label || src.fallbackLabel?.(src.defaultChoice) || src.defaultChoice,
      };
    }
    if (excludeId) {
      const alt = snap.models.find((m) => m.id !== excludeId && !m.secondary)
        || snap.models.find((m) => m.id !== excludeId);
      if (alt) return { id: alt.id, label: alt.label };
    }
    return {
      id: src.defaultChoice || snap.models[0]?.id,
      label: seedHit?.label || src.fallbackLabel?.(src.defaultChoice) || src.defaultChoice || snap.models[0]?.label,
    };
  };

  return {
    // -> { models: ModelEntry[], source: 'live'|'seed', fetchedAt: number|null }
    // `background: true` (only GET /api/models) may start one refresh of a stale cache for sources
    // that use TTL refresh (e.g. Gemini API). Startup-discovered subscription sources never refresh
    // on a timer. The turn path reads with the default, which never launches an agent.
    list(preset, { background = false } = {}) {
      load();
      const out = snapshot(preset);
      const src = byPreset.get(preset);
      const staleRefresh = !src?.discoverOnStartup;
      if (background && staleRefresh && out.source === 'live' && src?.discover && context && !inflight.has(preset)) {
        const t = now();
        if (t - out.fetchedAt > ttlMs && t - (attemptedAt.get(preset) ?? -Infinity) > RETRY_MS) {
          attemptedAt.set(preset, t);
          refresh(preset, { background: true }); // background: serve the cache now
        }
      }
      return out;
    },
    // Feed a catalog seen during a normal session (proves retired models without changing stored
    // effort levels or defaults: only Refresh the list or a restart updates levels and defaults).
    observe(preset, raw, extra) {
      const src = byPreset.get(preset);
      if (!src) return;
      let models;
      try { models = src.normalize(raw, extra); } catch { return; }
      if (!Array.isArray(models) || !models.length) return;
      load();
      const prevById = new Map((live.get(preset)?.models || []).map((m) => [m.id, m]));
      const merged = models.map((m) => {
        const next = { ...m };
        delete next.effortLevels;
        delete next.defaultEffort;
        const prev = prevById.get(m.id);
        if (prev) {
          if (Array.isArray(prev.effortLevels)) {
            next.effortLevels = cloneEffortLevels(prev.effortLevels);
            if (prev.defaultEffort !== undefined) next.defaultEffort = prev.defaultEffort;
            if (prev.effortLevels.length > 0) next.efforts = prev.effortLevels.map((l) => l.id);
            else delete next.efforts;
          } else if (Array.isArray(prev.efforts) && prev.efforts.length) {
            next.efforts = [...prev.efforts];
          }
        }
        return next;
      });
      if (!validEntries(merged)) return;
      store(preset, merged);
    },
    // Which model to use for a stored choice. A live id (or the base of an effort-suffixed one) is
    // kept; a retired one falls back to the same family alias (a retired versioned Claude id -> its family alias),
    // else the plan default. Only a live catalog can call a choice retired: the bundled seed is a
    // last-known list and must never overrule a model it simply hasn't heard of.
    // `force`: the agent just rejected `chosen` although it is listed (e.g. not in the plan).
    // -> { id, label, substitutedFrom?, fromLabel?, reason?: 'retired'|'unknown' }
    resolve(preset, chosen, { force = false } = {}) {
      load();
      const src = byPreset.get(preset);
      const snap = snapshot(preset);
      const hasDefault = supportsPlanDefault(src, snap);
      const want = String(chosen ?? '').trim();
      if (!want || want === 'default') {
        if (src && !hasDefault) return fallbackForApi(src, snap);
        return { id: want || 'default', label: PLAN_DEFAULT.label };
      }
      const base = EFFORT_SUFFIX_RE.exec(want)?.[1];
      const find = (list) => list.find((m) => m.id === want || (base && m.id === base));
      const hit = find(snap.models);
      if (snap.source !== 'live' && !force) return { id: want, label: hit?.label || want };
      if (hit && !force) return { id: want, label: hit.label };
      const lower = want.toLowerCase();
      const family = snap.models
        .filter((m) => m.alias && m.id !== 'default' && m.id !== want && lower.includes(m.id.toLowerCase()))
        .sort((a, b) => b.id.length - a.id.length)[0];
      const seeded = find(src?.seed || []);
      const wasKnown = Boolean(seeded) || [want, base].some((id) => id && prior.get(preset)?.has(id));
      // The live list is not authoritative for full or hand-typed ids the agent accepts: only an id
      // that was known before and is now gone is replaced before the turn.
      if (!force && !wasKnown) return { id: want, label: want };
      const from = {
        substitutedFrom: want,
        fromLabel: hit?.label || seeded?.label || src?.fallbackLabel?.(want) || want,
        reason: hit || wasKnown ? 'retired' : 'unknown',
      };
      if (family) return { id: family.id, label: family.label, ...from };
      if (src && !hasDefault) return { ...fallbackForApi(src, snap, force ? want : null), ...from };
      return { ...PLAN_DEFAULT, ...from };
    },
    // The name shown after "answered by": the adapter's naming rule first (it keeps the names players
    // already know), the live entry's own label for an id the rule cannot name, then the seed's, then
    // the id itself. null for the plan default.
    label(preset, id) {
      load();
      const s = String(id ?? '').trim();
      if (!s || s === 'default') return null;
      const clean = s.replace(/^models\//i, '').trim();
      const base = EFFORT_SUFFIX_RE.exec(clean)?.[1];
      const find = (list) => list.find((m) => m.id === s || m.id === clean) || (base && list.find((m) => m.id === base)) || null;
      const src = byPreset.get(preset);
      const named = src?.fallbackLabel?.(s);
      if (named) return named;
      const snap = snapshot(preset);
      return (snap.source === 'live' && find(snap.models)?.label) || find(src?.seed || [])?.label || s;
    },
    // The presets this build has a source for.
    presets: () => [...byPreset.keys()],
    // What a fresh install stores for this preset (null when the preset has no source).
    defaultChoice: (preset) => byPreset.get(preset)?.defaultChoice ?? null,
    // True when the agent's own session options may need a family alias matched by name.
    matchesAlias: (preset) => Boolean(byPreset.get(preset)?.matchAlias),
    // True only with proof: a live list exists and the stored id is not in it.
    isGone(preset, id) {
      load();
      const want = String(id ?? '').trim();
      if (!want || want === 'default') return false;
      const snap = snapshot(preset);
      const base = EFFORT_SUFFIX_RE.exec(want)?.[1];
      return snap.source === 'live' && !snap.models.some((m) => m.id === want || (base && m.id === base));
    },
    refresh,
    // Startup lookup for every source that discovers on startup (whichever provider is selected).
    // Unavailable, signed-out, manual-only, or failing providers are skipped quietly.
    async refreshStartup() {
      load();
      const targets = [...byPreset.values()].filter((s) => s.discoverOnStartup && s.discover);
      const entries = await Promise.all(targets.map(async (s) => [s.preset, await refresh(s.preset, { background: true })]));
      return Object.fromEntries(entries);
    },
    // Look up a provider right after sign-in, only if it has never had a live list.
    discoverIfMissing(preset) {
      load();
      const src = byPreset.get(preset);
      if (!src?.discover) return Promise.resolve({ ...snapshot(preset), refreshed: false, error: 'unsupported' });
      if (live.has(preset)) return Promise.resolve({ ...snapshot(preset), refreshed: false });
      return refresh(preset, { background: true });
    },
    // Subscribe to live catalog updates (startup discovery, sign-in, manual refresh, observe).
    // Returns an unsubscribe function.
    onChange(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    // The app wires persistence and discovery once it knows its data folder and settings.
    configure(next = {}) {
      if ('file' in next) { file = next.file; loaded = false; }
      if ('context' in next) context = next.context;
    },
  };
}

const catalog = createCatalog();
export default catalog;
export const { list, observe, refresh, refreshStartup, discoverIfMissing, resolve, label } = catalog;
