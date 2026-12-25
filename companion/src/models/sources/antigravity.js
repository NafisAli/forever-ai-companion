// ModelSource for the Google AI subscription (`agy acp`).
//
// What `agy acp` 1.6.1 really reports (see test/fixtures/acp/antigravity-session-new.json,
// captured from `session/new`):
//  - the `model` configOption lists one entry per BASE model (`gemini-4-neon`, ...) with the
//    provider's display name. This is the catalog.
//  - `thought_level` is a separate select (low/medium/high/xhigh).
//  - the older-protocol `models.availableModels` lists effort-suffixed slugs
//    (`gemini-4-neon-high`, `...-xhigh`, names like "Gemini Neon (High)"). They tell which
//    efforts each base model supports; the orchestrators have no suffixed slug (no adjustable effort).
// Open question Q1 (#52, agy half). The catalog comes in the `session/new` result itself, so no
// extra call is needed. Persistence, OBSERVED on this machine (agy 1.6.1, `agy acp --stdio
// --gemini-dir <agy-profile> --app-data-dir antigravity-acp ...`, `initialize` + `session/new`
// only, no prompt): `session/new` DOES write to the isolated profile, under
// `antigravity-acp/`: `brain/<sessionId>/` and `conversations/<sessionId>.db(-shm,-wal)`.
// `session/list` does NOT show the empty session. `session/close` returns {} but removes
// nothing on disk. So `discover()` below (#71) does, after `session/close` and after the agy process
// has exited, delete `brain/<sessionId>` and `conversations/<sessionId>.db*` itself (or accept a
// few stub files per refresh). Efforts collapse by stripping the
// `-low|medium|high|xhigh|max` suffix of `availableModels` ids onto the base entry.
// Q2: the tier heuristic lives here (below).
import fs from 'node:fs';
import path from 'node:path';
import { configOptionId, findConfigOption, flattenConfigOptions, setConfigOptionParams } from '../../acp/rpc.js';
import { DEFAULT_CHOICE } from './defaults.js';
import { discoverViaSession } from './session-discovery.js';

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/i;

// A tiny heuristic kept here on purpose (the provider reports no tier): flash is the fast one.
function tierOf(...texts) {
  const s = texts.join(' ').toLowerCase();
  if (s.includes('flash')) return 'fastest';
  if (s.includes('opus')) return 'smartest';
  if (s.includes('sonnet')) return 'balanced';
  return undefined;
}

// Map of base id -> supported efforts, from the suffixed slugs, in canonical order.
function effortsByBase(models, baseIds) {
  const found = new Map();
  for (const m of Array.isArray(models?.availableModels) ? models.availableModels : []) {
    const hit = SUFFIX.exec(String(m?.modelId || '').trim());
    if (!hit || !baseIds.has(hit[1])) continue;
    if (!found.has(hit[1])) found.set(hit[1], new Set());
    found.get(hit[1]).add(hit[2].toLowerCase());
  }
  return new Map([...found].map(([id, set]) => [id, EFFORT_ORDER.filter((e) => set.has(e))]));
}

// raw: the session's configOptions; extra: the session's `models` object (may be absent).
export function normalize(configOptions, extra) {
  const opt = findConfigOption(configOptions, 'model');
  let bases = flattenConfigOptions(opt?.options)
    .map((o) => ({
      id: String(o.value || '').trim(),
      label: String(o.name || o.value || '').trim(),
      description: typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined,
    }))
    .filter((b) => b.id);
  let current = String(opt?.currentValue || '').trim();
  // Older protocol without a model option: collapse the suffixed slugs ourselves.
  if (!bases.length) {
    const seen = new Map();
    for (const m of Array.isArray(extra?.availableModels) ? extra.availableModels : []) {
      const id = String(m?.modelId || '').trim();
      if (!id) continue;
      const base = SUFFIX.exec(id)?.[1] || id;
      if (!seen.has(base)) seen.set(base, String(m.name || base).replace(/\s*\([^)]*\)\s*$/, '').trim() || base);
    }
    bases = [...seen].map(([id, label]) => ({ id, label }));
    current = String(extra?.currentModelId || '').trim().replace(SUFFIX, '$1');
  }
  if (!bases.length) return [];
  const efforts = effortsByBase(extra, new Set(bases.map((b) => b.id)));
  const entries = bases.map((b) => {
    const entry = { id: b.id, label: b.label };
    if (b.description) entry.description = b.description;
    const tier = tierOf(b.id, b.label);
    if (tier) entry.tier = tier;
    const eff = efforts.get(b.id);
    if (eff?.length) entry.efforts = eff;
    if (b.id === current) entry.isDefault = true;
    return entry;
  });
  // The stored choice `default` means "send no model": the agent picks its own.
  return [{ id: 'default', label: "Your plan's default", alias: true }, ...entries];
}

// Deletes exactly what `session/new` left in the isolated profile for one session id:
// `<profile>/antigravity-acp/brain/<id>/` and `<profile>/antigravity-acp/conversations/<id>.db`
// (+ `-shm`, `-wal`). Anything else, or an id that is not a plain token, is left alone.
// A link (symlink or junction) anywhere on the way out of the profile is never followed.
// Ids are UUIDs in practice; the pattern accepts any plain token of either case.
// NOTE: a `session/new` that times out before it returns an id leaves a stub nobody can name.
// It is deliberately not swept: the profile also holds the player's real, resumable chats.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function removeSessionStub(profileDir, sessionId, { fsImpl = fs, log = () => {} } = {}) {
  if (!profileDir) return [];
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    log(`Model discovery: left the agent profile alone (unexpected session id ${JSON.stringify(String(sessionId).slice(0, 40))}).`);
    return [];
  }
  let realProfile;
  try { realProfile = fsImpl.realpathSync(profileDir); } catch { return []; }
  const root = path.join(profileDir, 'antigravity-acp');
  const targets = [
    ['brain', sessionId],
    ...['.db', '.db-shm', '.db-wal'].map((ext) => ['conversations', `${sessionId}${ext}`]),
  ];
  const removed = [];
  for (const [dir, name] of targets) {
    try {
      // The folder must really live inside the profile (no link redirecting the delete).
      const realDir = fsImpl.realpathSync(path.join(root, dir));
      if (!realDir.startsWith(realProfile + path.sep)) { log(`Model discovery: ${dir} points outside the agent profile; not touched.`); continue; }
      const target = path.join(realDir, name);
      const st = fsImpl.lstatSync(target);
      if (st.isSymbolicLink()) continue;
      // Windows may hold the .db a moment after the process exits.
      fsImpl.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed.push(target);
    } catch { /* not there */ }
  }
  return removed;
}

const LMH = ['low', 'medium', 'high'];

// A name for an id the catalog has no entry for (a model that was never listed): "gemini-4-hydrogen-low"
// -> "Gemini 4 Hydrogen", "gemini-pro-orchestrator-neon" -> "Orchestrator (Neon)". null = no idea.
const cap = (w) => `${w[0].toUpperCase()}${w.slice(1)}`;
export function fallbackLabel(id) {
  const s = String(id || '').trim();
  if (s === 'gemini-pro-orchestrator') return 'Orchestrator';
  if (s === 'gemini-pro-orchestrator-g1-pro') return 'Orchestrator (Argon)';
  const orch = /^gemini-pro-orchestrator-([a-z0-9]+)$/i.exec(s);
  if (orch) return `Orchestrator (${cap(orch[1])})`;
  const base = s.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
  const claude = /^claude-([a-z]+)-(\d+)-(\d+)/i.exec(base);
  if (claude) return `Claude ${cap(claude[1])} ${claude[2]}.${claude[3]}`;
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i.exec(base);
  if (gemini) return `Gemini ${gemini[1]} ${cap(gemini[2])}`;
  return null;
}

// Manual fallback taglines while `agy acp` omits `description` on model options.
// If `agy acp` starts sending `description`, the live value takes precedence.
const STATIC_DESCRIPTIONS = {
  'gemini-4-neon': 'Balanced flagship for everyday and complex questions.',
  'gemini-4-carbon': 'Deepest reasoning for your toughest questions.',
  'gemini-helium': 'Fast, efficient model for quick everyday answers.',
  'gemini-4-hydrogen': 'Older fast everyday model (replaced by Helium).',
  'gemini-pro-orchestrator-neon': 'Hybrid planner and fast executor led by Neon.',
  'gemini-pro-orchestrator': 'Hybrid planner and fast executor led by Carbon.',
};

// Reads the `thought_level` select from ACP configOptions, preserving the provider's exact order
// and names. Returns null when configOptions is missing/unusable (effort stays unknown),
// `{ effortLevels: [] }` when the model has no thought_level option, or `{ effortLevels, defaultEffort? }`.
function extractEffortFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions) || !findConfigOption(configOptions, 'model')) return null;
  const opt = findConfigOption(configOptions, 'thought_level');
  if (!opt) return { effortLevels: [] };
  const seen = new Set();
  const effortLevels = [];
  for (const o of flattenConfigOptions(opt.options)) {
    const id = String(o.value || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(o.name || id).trim();
    const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
    effortLevels.push(description ? { id, name, description } : { id, name });
  }
  if (!effortLevels.length) return { effortLevels: [] };
  const cur = String(opt.currentValue || '').trim();
  const defaultEffort = cur && effortLevels.some((l) => l.id === cur) ? cur : undefined;
  return defaultEffort ? { effortLevels, defaultEffort } : { effortLevels };
}

function applyEffort(entry, info, { trustDefault = true } = {}) {
  if (!entry || !info) return;
  entry.effortLevels = info.effortLevels.map((l) => ({ ...l }));
  if (info.effortLevels.length > 0) {
    entry.efforts = info.effortLevels.map((l) => l.id);
    if (trustDefault && info.defaultEffort) entry.defaultEffort = info.defaultEffort;
    else delete entry.defaultEffort;
  } else {
    delete entry.efforts;
    delete entry.defaultEffort;
  }
}

// Walks every model in the existing discovery session to learn its effort levels and true default.
// `agy acp` carries over the previous model's thought_level across switches, so selecting an
// Orchestrator (a model with no thought_level) before each model clears carry-over. Without an
// Orchestrator on the plan, every default except the starting model's stays unknown.
async function inspectAntigravityEfforts({ client, sessionId, initRes, sessionRes, models, timeoutMs }) {
  const modelOpt = findConfigOption(sessionRes?.configOptions, 'model');
  if (!modelOpt) return models;
  const modelConfigId = configOptionId(modelOpt) || 'model';
  const protocolGen = initRes && typeof initRes === 'object' && Object.hasOwn(initRes, 'info') ? 'v2' : 'v1';
  const byId = new Map(models.map((m) => [m.id, m]));
  const startingId = String(modelOpt.currentValue || '').trim()
    || models.find((m) => m.isDefault && m.id !== 'default')?.id
    || null;

  const visited = new Set();
  const pendingDefaults = []; // models walked before a reset model was found
  let resetModelId = null;
  let cleared = false;

  // 1. Read the starting model's levels and default directly from session/new.
  if (startingId && byId.has(startingId)) {
    const startInfo = extractEffortFromConfigOptions(sessionRes.configOptions);
    if (startInfo) {
      applyEffort(byId.get(startingId), startInfo, { trustDefault: true });
      visited.add(startingId);
      if (startInfo.effortLevels.length === 0) {
        resetModelId = startingId;
        cleared = true;
      }
    }
  }

  const selectModel = async (targetId) => {
    const res = await client.request(
      'session/set_config_option',
      setConfigOptionParams(protocolGen, sessionId, modelConfigId, targetId),
      { timeoutMs },
    );
    return extractEffortFromConfigOptions(res?.configOptions);
  };

  // 2. Find an Orchestrator (or any model without effort levels) first so carry-over can be cleared.
  const otherModels = models.filter((m) => m.id !== 'default' && !visited.has(m.id));
  const hasAnySlugEfforts = models.some((m) => m.id !== 'default' && Array.isArray(m.efforts) && m.efforts.length > 0);
  const resetCandidates = otherModels.filter((m) => /orchestrator/i.test(m.id) || /orchestrator/i.test(m.label)
    || (hasAnySlugEfforts && !m.efforts?.length));

  if (!resetModelId) {
    for (const candidate of resetCandidates) {
      let info;
      try { info = await selectModel(candidate.id); } catch { continue; }
      if (!info) continue;
      visited.add(candidate.id);
      if (info.effortLevels.length === 0) {
        applyEffort(candidate, info, { trustDefault: true });
        resetModelId = candidate.id;
        cleared = true;
        break;
      }
      applyEffort(candidate, info, { trustDefault: false });
      pendingDefaults.push(candidate);
      cleared = false;
    }
  }

  // 3. Walk every remaining model, resetting through the Orchestrator first whenever available.
  const walkModel = async (entry) => {
    if (resetModelId && !cleared) {
      try {
        const resetInfo = await selectModel(resetModelId);
        cleared = Boolean(resetInfo && resetInfo.effortLevels.length === 0);
      } catch {
        cleared = false;
      }
    }
    let info;
    try { info = await selectModel(entry.id); } catch { cleared = false; return; }
    if (!info) { cleared = false; return; }
    if (info.effortLevels.length === 0) {
      applyEffort(entry, info, { trustDefault: true });
      if (!resetModelId) resetModelId = entry.id;
      cleared = true;
    } else {
      applyEffort(entry, info, { trustDefault: cleared });
      if (!cleared) pendingDefaults.push(entry);
      cleared = false;
    }
  };

  for (const entry of otherModels) {
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    await walkModel(entry);
  }

  // If a level-less reset model was discovered partway through the walk, re-probe earlier models
  // that lacked a trusted default so their true defaults are learned too.
  if (resetModelId && pendingDefaults.length) {
    for (const entry of pendingDefaults) {
      if (entry.defaultEffort !== undefined) continue;
      await walkModel(entry);
    }
  }

  // 4. "Your plan's default" mirrors the levels and default of the model the plan picks.
  const defaultEntry = byId.get('default');
  const planModel = (startingId && byId.get(startingId)) || models.find((m) => m.isDefault && m.id !== 'default');
  if (defaultEntry && planModel && Array.isArray(planModel.effortLevels)) {
    applyEffort(defaultEntry, {
      effortLevels: planModel.effortLevels,
      defaultEffort: planModel.defaultEffort,
    }, { trustDefault: true });
  }

  return models;
}

export default {
  preset: 'antigravity',
  discoverOnStartup: true,
  // What a fresh install stores: the plan's own pick.
  defaultChoice: DEFAULT_CHOICE.antigravity,
  fallbackLabel,
  fallbackDescription: (id) => STATIC_DESCRIPTIONS[id] || null,
  normalize,
  isSecondary: (entry, list = []) => {
    if (entry.alias || entry.id === 'default') return false;
    if (entry.id === 'gemini-4-hydrogen' && list.some((m) => m.id === 'gemini-helium')) return true;
    return !(/^gemini-/i.test(entry.id) && !/orchestrator/i.test(entry.id));
  },
  // ctx (models/discovery.js) adds `profileDir` and `isolated`. Only the isolated profile is
  // cleaned: with the player's own profile we cannot tell a stub from their data.
  discover: (ctx) => discoverViaSession(ctx, {
    normalize,
    inspect: inspectAntigravityEfforts,
    afterExit: (id) => (ctx.isolated ? removeSessionStub(ctx.profileDir, id, { fsImpl: ctx.fs || fs, log: ctx.log }) : undefined),
  }),
  // The last-known list: used until a session reports the live one (`hintKey` = the app window's i18n hint).
  seed: [
    { id: 'default', label: "Your plan's default", alias: true, hintKey: 'model.planDefault.descRec' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: LMH },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', tier: 'smartest', efforts: LMH },
    { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: LMH },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: LMH },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'fastest', efforts: LMH, hintKey: 'p.antigravity.flash' },
  ],
};
