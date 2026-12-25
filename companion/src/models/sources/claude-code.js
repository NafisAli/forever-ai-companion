// ModelSource for the Claude subscription (claude-agent-acp).
// Active discovery runs one short session through the `@anthropic-ai/claude-agent-sdk`
// inside the installed adapter (via external `node.exe` so the packaged `.exe` works
// identically), reading `supportedEffortLevels` and each model's true default via
// `applyFlagSettings({ model })` + `getSettings().applied.effort` with no model request.
import { spawn } from 'node:child_process';
import { findConfigOption, flattenConfigOptions } from '../../acp/rpc.js';
import { DEFAULT_CHOICE } from './defaults.js';

// A tiny heuristic, kept here on purpose (the providers do not report a tier).
function tierOf(...texts) {
  const s = texts.join(' ').toLowerCase();
  if (s.includes('haiku')) return 'fastest';
  if (s.includes('opus')) return 'smartest';
  if (s.includes('sonnet')) return 'balanced';
  return undefined;
}

// HEURISTIC: the agent does not flag aliases, so this is inferred. Family aliases (`sonnet`, `opus`, `default`...) have no `claude-` prefix;
// concrete versioned ids (`claude-opus-4-8`) do.
const isAlias = (id) => !/^claude-/i.test(id);

const VERSIONABLE_DISPLAY_RE = /^(?:Claude\s+)?([a-z][a-z0-9-]*)(?:\s+\d+(?:\.\d+)?)?(?:\s+\(\d+[mk]\s+context\))?$/i;
const DISPLAY_CONTEXT_SUFFIX_RE = /\s+\((\d+[mk])\s+context\)$/i;

// Matches claude-agent-acp's effortLevelName: Low, Medium, High, Xhigh, Max.
export function effortLevelName(level) {
  return String(level || '')
    .split(/[_-]/)
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ');
}

function versionedDisplayName(model) {
  const displayName = String(model.displayName || model.value || '').trim();
  const match = VERSIONABLE_DISPLAY_RE.exec(displayName);
  if (!match) return displayName;
  const family = match[1];
  const familyVersionRe = new RegExp(`\\b${family}[-\\s]+(\\d+)(?:[-.](\\d+))?`, 'i');
  let version = null;
  for (const src of [model.resolvedModel, model.description, model.value]) {
    if (typeof src !== 'string') continue;
    const hit = familyVersionRe.exec(src);
    if (hit) {
      version = hit[2] ? `${hit[1]}.${hit[2]}` : hit[1];
      break;
    }
  }
  if (!version) return displayName;
  const contextSuffix = DISPLAY_CONTEXT_SUFFIX_RE.exec(displayName);
  const desc = typeof model.description === 'string' ? model.description : '';
  const descKeepsContext = Boolean(contextSuffix && new RegExp(`\\b${contextSuffix[1]}\\s+context\\b`, 'i').test(desc));
  const withoutContext = displayName.replace(DISPLAY_CONTEXT_SUFFIX_RE, '');
  if (/\b\d+(?:\.\d+)?\b/.test(withoutContext)) {
    return descKeepsContext ? withoutContext : displayName;
  }
  if (descKeepsContext || !contextSuffix) return `${withoutContext} ${version}`;
  return `${withoutContext} ${version}${contextSuffix[0]}`;
}

function buildBaseEntry(id, label, description) {
  const entry = { id, label };
  if (typeof description === 'string' && description.trim()) entry.description = description.trim();
  const tier = id === 'default' ? undefined : tierOf(id, label);
  if (tier) entry.tier = tier;
  if (id === 'default') entry.isDefault = true;
  if (isAlias(id)) entry.alias = true;
  return entry;
}

// Aliases and the plan default stay first-class; concrete ids follow.
const orderEntries = (entries) => [...entries.filter((e) => e.alias), ...entries.filter((e) => !e.alias)];

// Match claude-agent-acp's modelRows(): add concrete versions to terse alias names unless they collide.
function resolveSdkLabels(rows) {
  const versioned = rows.map(versionedDisplayName);
  const versionedCounts = new Map();
  for (const n of versioned) versionedCounts.set(n, (versionedCounts.get(n) || 0) + 1);
  const labels = rows.map((m, i) => (
    versionedCounts.get(versioned[i]) === 1 ? versioned[i] : String(m.displayName || m.value).trim()
  ));
  const labelCounts = new Map();
  for (const n of labels) labelCounts.set(n, (labelCounts.get(n) || 0) + 1);
  return rows.map((m, i) => (
    labelCounts.get(labels[i]) === 1 ? labels[i] : `${labels[i]} (${String(m.value).trim()})`
  ));
}

function sdkRowEffortLevels(model) {
  if (model?.supportsEffort === false || !Array.isArray(model?.supportedEffortLevels)) return [];
  const seen = new Set();
  const levels = [];
  for (const lvl of model.supportedEffortLevels) {
    if (typeof lvl !== 'string') continue;
    const clean = lvl.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    levels.push(clean);
  }
  return levels;
}

// Turns `@anthropic-ai/claude-agent-sdk` initializationResult().models plus per-model
// `getSettings().applied.effort` readings into ModelEntry[]. Throws if the SDK no longer
// reports effort metadata so a changed SDK never overwrites a saved catalog.
export function normalizeSdkModels(sdkModels, defaultsById = {}) {
  if (!Array.isArray(sdkModels) || !sdkModels.length) return [];
  const rows = [];
  const seenIds = new Set();
  for (const m of sdkModels) {
    if (!m || typeof m !== 'object') continue;
    const id = typeof m.value === 'string' ? m.value.trim() : '';
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    rows.push(m);
  }
  if (!rows.length) return [];

  const hasEffortSchema = rows.some((m) => typeof m.supportsEffort === 'boolean' || Array.isArray(m.supportedEffortLevels));
  if (!hasEffortSchema) {
    throw new Error('Claude SDK model list has no effort metadata');
  }

  const finalLabels = resolveSdkLabels(rows);
  const targetNameByResolved = new Map();
  rows.forEach((m, i) => {
    const id = String(m.value).trim();
    const resolved = typeof m.resolvedModel === 'string' ? m.resolvedModel.trim() : '';
    if (id !== 'default' && resolved && !targetNameByResolved.has(resolved)) {
      targetNameByResolved.set(resolved, finalLabels[i]);
    }
  });

  const entries = rows.map((m, i) => {
    const id = String(m.value).trim();
    const resolved = typeof m.resolvedModel === 'string' ? m.resolvedModel.trim() : '';
    const description = id === 'default' && resolved
      ? (targetNameByResolved.get(resolved) || resolved)
      : m.description;
    const entry = buildBaseEntry(id, finalLabels[i], description);
    const levels = sdkRowEffortLevels(m);
    entry.effortLevels = levels.map((lvl) => ({ id: lvl, name: effortLevelName(lvl) }));
    if (levels.length) {
      entry.efforts = levels;
      const rawDefault = defaultsById?.[id];
      const def = typeof rawDefault === 'string' ? rawDefault.trim() : '';
      if (def && levels.includes(def)) entry.defaultEffort = def;
    }
    return entry;
  });

  return orderEntries(entries);
}

function stripDiscoveryEnv(env) {
  const out = { ...(env || process.env) };
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (upper === 'CLAUDE_CODE_EFFORT_LEVEL' || upper === 'CLAUDE_AGENT_SDK_VERSION') delete out[key];
  }
  return out;
}

// Executed by external `node.exe --input-type=module -e` so dynamic ESM import of the
// adapter's installed SDK works identically in dev mode and from a Windows SEA .exe.
const SDK_PROBE_SCRIPT = `
import { pathToFileURL } from 'node:url';

console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;

async function readStdin() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

async function main() {
  const cfg = await readStdin();
  const sdk = await import(pathToFileURL(cfg.sdkPath).href);
  if (typeof sdk?.query !== 'function') {
    throw new Error('Claude Agent SDK query() is unavailable');
  }
  let release;
  const closed = new Promise((resolve) => { release = resolve; });
  async function* input() { await closed; }
  const abortController = new AbortController();
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 30000;
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  timer.unref?.();

  let q;
  try {
    const options = {
      cwd: cfg.cwd,
      env: { ...process.env },
      settingSources: [],
      tools: [],
      strictMcpConfig: true,
      persistSession: false,
      abortController,
      ...(cfg.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: cfg.pathToClaudeCodeExecutable } : {}),
    };
    q = sdk.query({ prompt: input(), options });
    if (typeof q?.initializationResult !== 'function') {
      throw new Error('Claude Agent SDK initializationResult() is unavailable');
    }
    const init = await q.initializationResult();
    const models = Array.isArray(init?.models) ? init.models : [];
    if (!models.length) throw new Error('Claude Agent SDK returned no models');

    const defaults = {};
    if (typeof q.applyFlagSettings === 'function' && typeof q.getSettings === 'function') {
      const seen = new Set();
      for (const m of models) {
        const id = typeof m?.value === 'string' ? m.value.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (m.supportsEffort === false || !Array.isArray(m.supportedEffortLevels) || !m.supportedEffortLevels.length) continue;
        try {
          await q.applyFlagSettings({ model: id });
          const settings = await q.getSettings();
          const effort = typeof settings?.applied?.effort === 'string' ? settings.applied.effort.trim() : '';
          if (effort) defaults[id] = effort;
        } catch {
          // Missing/rejected default stays unknown (never guessed or carried over).
        }
      }
    }
    return { models, defaults };
  } finally {
    clearTimeout(timer);
    release();
    try { q?.close?.(); } catch {}
  }
}

main()
  .then((payload) => {
    process.stdout.write(JSON.stringify(payload) + '\\n', () => process.exit(0));
  })
  .catch((err) => {
    const msg = String(err?.message || err || 'Claude SDK probe failed');
    process.stderr.write(msg + '\\n', () => process.exit(1));
  });
`;

function runSdkProbe(ctx) {
  if (!ctx?.nodePath || !ctx?.sdkPath) {
    return Promise.reject(new Error('Claude Agent SDK not found inside the installed adapter'));
  }
  const timeoutMs = ctx.timeoutMs ?? 30000;
  const cleanEnv = stripDiscoveryEnv(ctx.env);
  const pathToClaudeCodeExecutable = Object.entries(cleanEnv)
    .find(([k]) => k.toUpperCase() === 'CLAUDE_CODE_EXECUTABLE')?.[1] || null;
  const payload = JSON.stringify({
    sdkPath: ctx.sdkPath,
    cwd: ctx.cwd,
    pathToClaudeCodeExecutable,
    timeoutMs,
  });

  return new Promise((resolve, reject) => {
    const child = spawn(ctx.nodePath, ['--input-type=module', '-e', SDK_PROBE_SCRIPT], {
      cwd: ctx.cwd,
      env: cleanEnv,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error(`Claude SDK discovery timed out after ${timeoutMs}ms`));
    }, timeoutMs + 2000);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const msg = stderr.trim().split(/\r?\n/).filter(Boolean).at(-1) || `Claude SDK probe exited with code ${code}`;
        finish(new Error(msg));
        return;
      }
      try {
        finish(null, JSON.parse(stdout.trim()));
      } catch (err) {
        finish(new Error(`Invalid Claude SDK probe output: ${err.message}`));
      }
    });
    child.stdin.end(payload);
  });
}

export async function discoverClaudeModels(ctx) {
  const raw = await runSdkProbe(ctx);
  return normalizeSdkModels(raw?.models, raw?.defaults);
}

export function normalize(configOptions) {
  const opt = findConfigOption(configOptions, 'model');
  const rawOptions = flattenConfigOptions(opt?.options);
  // When a session starts or resumes on an unlisted model, claude-agent-acp appends a bare
  // `{ value: currentValue, name: currentValue }` row and Claude Code itself appends a
  // `"Newer version available · ..."` row for that pinned model alone. Drop those ephemeral
  // currentValue-only rows when real described rows exist so unlisted/rejected models never
  // enter the live catalog or falsely trigger retirement after switching away.
  const hasDescribedRows = rawOptions.some((o) => Boolean(o.description) || (o.name && o.name !== o.value));
  const entries = rawOptions
    .filter((o) => !(
      hasDescribedRows
      && opt?.currentValue === o.value
      && ((o.name === o.value && !o.description) || /^Newer version available\b/i.test(String(o.description || '')))
    ))
    .map((o) => {
      const id = String(o.value).trim();
      const label = String(o.name || id).trim();
      return buildBaseEntry(id, label, o.description);
    });
  return orderEntries(entries);
}

// A name for an id the catalog has no entry for: "claude-sonnet-5-5" -> "Claude Sonnet 5.5", "sonnet" -> "Claude Sonnet".
export function fallbackLabel(id) {
  const s = String(id || '').trim();
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(s);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  if (/^(?:sonnet|opus|haiku)$/i.test(s)) return `Claude ${s[0].toUpperCase()}${s.slice(1).toLowerCase()}`;
  return null;
}

export default {
  preset: 'claude-code',
  discoverOnStartup: true,
  // What a fresh install stores: the recommended family alias.
  defaultChoice: DEFAULT_CHOICE['claude-code'],
  // The agent's session options may list only versioned ids (`claude-sonnet-5-5`) for a stored family
  // alias (`sonnet`): the engine then matches the alias against them (see engine selectModelTarget).
  matchAlias: true,
  fallbackLabel,
  normalize,
  isSecondary: (entry) => !entry.alias,
  // ctx comes from the app (models/discovery.js): the installed adapter's SDK via external node.exe.
  discover: discoverClaudeModels,
  // The last-known list: used until a session reports the live one (`hintKey` = the app window's i18n hint).
  seed: [
    { id: 'sonnet', label: 'Sonnet', tier: 'balanced', alias: true, hintKey: 'p.claudeCode.sonnet' },
    { id: 'opus', label: 'Opus', tier: 'smartest', alias: true },
    { id: 'haiku', label: 'Haiku', tier: 'fastest', alias: true },
    { id: 'default', label: "Your plan's default", isDefault: true, alias: true },
  ],
};
