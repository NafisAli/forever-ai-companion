import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { revealSecrets, sealSecrets, secretsProtected } from './secrets.js';
import { DEFAULT_CHOICE } from './models/sources/defaults.js';
import { ADDON_NAME as IDENTITY_ADDON_NAME, ADDON_SRC_DIR_NAME, APP_ID as IDENTITY_APP_ID, DEFAULT_LANGUAGE } from './identity.js';

// Folder of the companion source (dev mode). In the packaged app this is unused.
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Internal id: data and install folders, the in-game addon, the silent voice.
export const APP_ID = IDENTITY_APP_ID;
export const ADDON_NAME = IDENTITY_ADDON_NAME;
export const ADDON_SRC = path.resolve(ROOT, '..', 'addon', ADDON_SRC_DIR_NAME);
// The project's previous name, still found on PCs that had version 1.5.0 or
// older (addon folders, saved variables, data and install folders). Only used
// to migrate those installs.
export const LEGACY_NAME = 'AzerothIA';

// Where config.json, state.json, knowledge/ and logs live.
// Dev: the companion folder. Packaged app: %APPDATA%\ForeverAICompanion on
// Windows, ~/Library/Application Support/ForeverAICompanion on macOS (see app/main.js).
export const env = { dataDir: ROOT };

// %APPDATA% (Windows) or ~/Library/Application Support (macOS): the packaged
// app's data folder and the silent voice's inbox live there.
export const roamingDir = () => (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support')
  : process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'));

// Settings from environment variables (FAIC_*). The AZIA_* spelling from
// before the rename still works.
export const envVar = (name) => process.env[`FAIC_${name}`] || process.env[`AZIA_${name}`] || '';

// Published guide: the same file as knowledge-builtin/wow-forever.md, read from
// the project's public repository. Editing it there updates every player.
export const GUIDE_URL = 'https://raw.githubusercontent.com/lucasmenares/forever-ai-companion/main/companion/knowledge-builtin/wow-forever.md';

export const DEFAULTS = {
  // WoW Forever folder (the one that contains Interface/ and Screenshots/).
  // null = detect it. The FAIC_WOW_DIR variable also works.
  wowDir: null,

  // "anthropic" | "openai" | "claude-code" | "codex" | "antigravity" | "echo"
  provider: 'echo',

  anthropic: {
    model: 'claude-opus-5-5',
    effort: 'low',
    maxTokens: 2000,
    apiKey: null, // null = use ANTHROPIC_API_KEY
    fallbacks: true,
  },
  // Any OpenAI-compatible API: OpenAI, Gemini, Grok, Ollama, LM Studio, OpenRouter...
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5-mini',
    apiKey: null, // null = use the apiKeyEnv variable
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  // model: a family alias, "default" (the plan's default) or a full model id; the choices are the Model Catalog's.
  claudeCode: { bin: 'claude', model: DEFAULT_CHOICE['claude-code'], effort: 'low', extraArgs: [], acpBin: null, acpVersion: '0.117.1' },
  // Codex CLI with a ChatGPT Plus / Pro plan. model: "default" (the plan's) or a slug.
  codex: { bin: 'codex', model: 'default', effort: 'low', extraArgs: [] },
  // Antigravity CLI (`agy`) with a Google account or Google AI Pro / Ultra plan.
  antigravity: { bin: 'agy', model: DEFAULT_CHOICE.antigravity, effort: 'low', extraArgs: [], useDefaultProfile: false },

  // Set by the app window: "claude" | "chatgpt" | "gemini" | "grok" | "ollama" | "claude-code" | "codex" | "antigravity" | "echo".
  // When set, it overrides provider/anthropic/openai above (see PRESETS).
  preset: null,
  keys: {},
  models: {},
  efforts: {}, // reasoning per preset: "low" | "medium" | "high"
  fieldNotesTips: {}, // per-subscription Field Notes tip override: { model: string|null, effort: string|null }

  slots: 50,
  signals: 500,
  pollMs: 1000,
  keepAnswers: 30,
  timeoutMs: 180000,

  // Let the AI search the web when it needs to (Claude, Codex, Antigravity).
  webSearch: true,

  // Where the up-to-date WoW Forever guide is published (see src/context/almanac.js).
  // The app downloads it every few hours; null = only the guide inside the app.
  guideUrl: GUIDE_URL,

  // Language of the app and its messages: "en", "es", "de", or "auto" (the system's language).
  language: DEFAULT_LANGUAGE,

  // Closing the app window: "ask" | "tray" (keep running next to the clock /
  // in the menu bar) | "quit".
  closeAction: 'ask',

  // macOS: false when the player turned invisible sending off (the silent
  // voice ships inside the app and is on by default; see mac-voice.js).
  macVoice: true,
};

// The moments a proactive tip can come from (see addon/.../Proactive.lua).
// Which ones are on is decided in the game (Options → AddOns); the app only
// refuses a kind it does not know (see watcher.js).
export const PROACTIVE_KINDS = ['level', 'zone', 'dungeon', 'profession', 'talents'];

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null
      ? merge(base[k], v)
      : v;
  }
  return out;
}

export const configFile = () => path.join(env.dataDir, 'config.json');
export const memoryFile = () => path.join(env.dataDir, 'memory.json');

export function readUserConfig(file = configFile()) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`config.json is not valid JSON: ${e.message}`);
  }
}

// Simple choices shown in the app window. Each maps onto a provider config.
// The user's keys and models are stored per preset in `keys` / `models`.
export const PRESETS = {
  claude: { provider: 'anthropic', model: 'claude-opus-5-5', needsKey: true, effort: 'low' },
  chatgpt: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', needsKey: true, effort: 'low' },
  // gemini-2.5-flash is closed to new users and shuts down on 2026-12-01.
  // With the app's full prompt (free tier, 2026-11, low effort) 4 Hydrogen
  // took 5-28 s, 3.8 Flash 32-73 s.
  gemini: { provider: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: DEFAULT_CHOICE.gemini, needsKey: true, effort: 'low' },
  grok: { provider: 'openai', baseUrl: 'https://api.x.ai/v1', model: 'grok-4.3', needsKey: true, effort: 'low' },
  ollama: { provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2', needsKey: false },
  'claude-code': { provider: 'claude-code', model: DEFAULT_CHOICE['claude-code'], needsKey: false, effort: 'low' },
  codex: { provider: 'codex', model: 'default', needsKey: false, effort: 'low' },
  antigravity: { provider: 'antigravity', model: DEFAULT_CHOICE.antigravity, needsKey: false, effort: 'low' },
  echo: { provider: 'echo', needsKey: false },
};

// How much the AI thinks before answering, chosen in the app window: Claude's
// effort (API and Claude Code), Codex's model_reasoning_effort and the
// reasoning_effort of ChatGPT, Gemini and Grok. Their own default is often
// high, which is slow for a question in the game (a short Gemini answer: 9 s
// at low, 54 s by default). Every model offered accepts these three.
export const EFFORTS = ['low', 'medium', 'high'];

export function presetEffort(cfg, preset = cfg.preset) {
  const p = PRESETS[preset];
  if (!p?.effort) return null;
  const chosen = cfg.efforts?.[preset];
  return EFFORTS.includes(chosen) ? chosen : p.effort;
}

export const IN_GAME_EFFORT_PRESETS = Object.freeze(['claude-code', 'antigravity']);
const IN_GAME_EFFORT_SET = new Set(IN_GAME_EFFORT_PRESETS);
export const isInGameEffortPreset = (preset) => IN_GAME_EFFORT_SET.has(preset);

function cleanTipToken(val, { lower = false } = {}) {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s) return null;
  return lower ? s.toLowerCase() : s;
}

export function normalizeFieldNotesTip(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const model = cleanTipToken(obj.model);
  const rawEffort = cleanTipToken(obj.effort, { lower: true });
  const effort = rawEffort && rawEffort !== 'default' ? rawEffort : null;
  return { model, effort };
}

// Per-provider Field Notes tips override for Claude subscription and Antigravity.
// Returns { model: string|null, effort: string|null } (null model = "Same as chat"),
// or null for presets that do not have a separate tips setting.
export function presetFieldNotesTip(cfg, preset = cfg?.preset) {
  if (!isInGameEffortPreset(preset)) return null;
  const saved = cfg?.fieldNotesTips?.[preset];
  if (saved && typeof saved === 'object') return normalizeFieldNotesTip(saved);
  const fallbackObj = preset === 'claude-code' ? cfg?.claudeCode : cfg?.antigravity;
  return normalizeFieldNotesTip({ model: fallbackObj?.tipModel, effort: fallbackObj?.tipEffort });
}

// Providers that can search the web (WoW Forever is newer than the models).
export function canSearch(cfg) {
  return cfg.webSearch !== false && ['claude-code', 'anthropic', 'codex', 'antigravity'].includes(cfg.provider);
}

export function applyPreset(cfg) {
  const p = PRESETS[cfg.preset];
  if (!p) return cfg;
  const key = cfg.keys?.[cfg.preset] || null;
  const model = cfg.models?.[cfg.preset] || p.model;
  cfg.provider = p.provider;
  const effort = presetEffort(cfg);
  if (p.provider === 'anthropic') {
    cfg.anthropic = { ...cfg.anthropic, apiKey: key, model, ...(effort ? { effort } : {}) };
  } else if (p.provider === 'openai') {
    cfg.openai = { ...cfg.openai, baseUrl: p.baseUrl, model, apiKey: key, apiKeyEnv: null, params: effort ? { reasoning_effort: effort } : null };
  } else if (p.provider === 'claude-code') {
    const tip = presetFieldNotesTip(cfg, 'claude-code');
    cfg.claudeCode = { ...cfg.claudeCode, model, ...(effort ? { effort } : {}), tipModel: tip.model, tipEffort: tip.effort };
  } else if (p.provider === 'codex') {
    cfg.codex = { ...cfg.codex, model, ...(effort ? { effort } : {}) };
  } else if (p.provider === 'antigravity') {
    const tip = presetFieldNotesTip(cfg, 'antigravity');
    cfg.antigravity = { ...cfg.antigravity, model, ...(effort ? { effort } : {}), tipModel: tip.model, tipEffort: tip.effort };
  }
  return cfg;
}

function writeConfig(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// API keys are stored encrypted (Windows DPAPI, see secrets.js) and decrypted here.
export function loadConfig(file = configFile()) {
  const saved = readUserConfig(file);
  const { cfg: user, plainFound } = revealSecrets(saved);
  // Keys saved as plain text (earlier versions, or typed into config.json): encrypt them now.
  if (plainFound && secretsProtected()) {
    try { writeConfig(file, sealSecrets(saved)); } catch { /* left as is; retried on the next start */ }
  }
  const cfg = applyPreset(merge(DEFAULTS, user));
  if (!process.env.NODE_TEST_CONTEXT && envVar('WOW_DIR')) cfg.wowDir = envVar('WOW_DIR');
  if (envVar('PROVIDER')) cfg.provider = envVar('PROVIDER');
  return cfg;
}

// Merges `patch` into the saved user config (only what the user changed is
// stored). New keys are encrypted before they reach the disk; if that fails
// nothing is saved.
export function saveConfig(patch, file = configFile()) {
  const next = merge(readUserConfig(file), patch);
  writeConfig(file, sealSecrets(next));
  return loadConfig(file);
}

function candidateDirs() {
  const out = [];
  if (process.platform === 'win32') {
    for (const drive of ['C', 'D', 'E', 'F']) {
      for (const base of ['Program Files (x86)', 'Program Files', '', 'Games', 'Juegos']) {
        out.push(path.join(`${drive}:\\`, base, 'World of Warcraft', '_forever_'));
      }
    }
  } else if (process.platform === 'darwin') {
    out.push('/Applications/World of Warcraft/_forever_');
    out.push(path.join(os.homedir(), 'Applications', 'World of Warcraft', '_forever_'));
  }
  return out;
}

export function resolveWowDir(cfg) {
  if (cfg.wowDir) {
    if (!fs.existsSync(cfg.wowDir)) throw new Error(`The configured WoW folder does not exist: ${cfg.wowDir}`);
    return cfg.wowDir;
  }
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error(
      'resolveWowDir() is blocked from scanning for a real WoW folder under `node --test`: ' +
      'pass an explicit temporary `cfg.wowDir`.',
    );
  }
  const found = candidateDirs().find((d) => fs.existsSync(d));
  if (!found) {
    throw new Error(
      'WoW Forever folder not found. Set "wowDir" in config.json ' +
      '(the _forever_ folder that contains Interface and Screenshots).',
    );
  }
  return found;
}

const SLOT_BUCKET_SIZE = 1000;

// `name`: the addon's folder name. legacy() gives the same paths for the addon
// under the project's previous name (see install.js).
export function wowPaths(wowDir, name = ADDON_NAME) {
  const addons = path.join(wowDir, 'Interface', 'AddOns');
  const addonDir = path.join(addons, name);
  const slotsDir = path.join(addonDir, 'slots');
  const pad = (n, w) => String(n).padStart(w, '0');
  const slotGenDir = (overflowGen = 0) => (overflowGen >= 2 ? path.join(slotsDir, `g${overflowGen}`) : slotsDir);
  const slotBucketDir = (bucket, overflowGen = 0) => path.join(slotGenDir(overflowGen), String(bucket));
  const sentinelFontFor = (overflowGen = 0) => path.join(slotGenDir(overflowGen), 'sentinel.ttf');
  return {
    wowDir,
    name,
    addons,
    addonDir,
    screenshots: path.join(wowDir, 'Screenshots'),
    slotsDir,
    slotGenDir,
    slotBucketDir,
    sentinelFontFor,
    sentinelFont: sentinelFontFor(0),
    downlinkSlot: (i, overflowGen = 0) => {
      const idx = i - 1;
      const bucket = Math.floor(idx / SLOT_BUCKET_SIZE);
      const inBucket = (idx % SLOT_BUCKET_SIZE) + 1;
      return path.join(slotGenDir(overflowGen), String(bucket), `${pad(inBucket, 4)}.ttf`);
    },
    // Legacy paths retained only for post-exit cleanup / uninstall migration.
    sigDir: path.join(addonDir, 'sig'),
    slotName: (i) => `${name}_S${pad(i, 2)}`,
    slotDir: (i) => path.join(addons, `${name}_S${pad(i, 2)}`),
    legacy: name === ADDON_NAME ? () => wowPaths(wowDir, LEGACY_NAME) : null,
  };
}
