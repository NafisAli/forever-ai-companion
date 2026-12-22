// Google Antigravity CLI (`agy`) ACP adapter: isolated `--gemini-dir` profile
// management, `agy acp` `session/list` auth probe, env var sanitization,
// immutable `_meta.antigravity.systemPrompt.append` anchoring, and
// `QUOTA_EXHAUSTED` -> refusal classification. Sign-in: antigravity-login.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '../config.js';
import catalog from '../models/catalog.js';
import { withModelRepair } from '../models/repair.js';
import antigravitySource from '../models/sources/antigravity.js';
import { acpUsage, createAcpClient, pickFallbackEffort } from './rpc.js';
import { pathDirs } from '../providers/legacy/codex.js';
import { runHybridAcpTurn } from './turn.js';
import { err, t } from '../i18n.js';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const CLIENT_INFO = { name: 'forever-ai-companion', version: '2.2.0' };

export function ensureSandboxDir() {
  const dir = path.join(os.tmpdir(), 'forever-ai-companion-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Dedicated Antigravity profile dir outside the player's default `~/.gemini`.
export const antigravityProfileDir = () => path.join(env.dataDir, 'agy-profile');

// Strips inherited ANTIGRAVITY_*, GEMINI_*, AGY_*, and SSH_* env vars
// (inherited SSH_CONNECTION or AGY_CLI_FORCE_FILE_TOKEN_STORAGE switches agy to file-based token storage).
export function cleanAntigravityEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^(?:ANTIGRAVITY_|GEMINI_|SSH_|AGY_)/i.test(k)) {
      continue;
    }
    out[k] = v;
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return out;
}

// --- Finding Antigravity CLI ------------------------------------------------

export function antigravityCandidates(configured) {
  const out = [];
  if (configured && path.isAbsolute(configured)) out.push([configured, 'config']);
  const home = os.homedir();
  if (!isWin) {
    out.push([path.join(home, '.local', 'bin', 'agy'), 'native']);
    for (const d of pathDirs()) out.push([path.join(d, 'agy'), 'path']);
    if (isMac) {
      out.push(['/opt/homebrew/bin/agy', 'homebrew'], ['/usr/local/bin/agy', 'path']);
    }
    return out;
  }
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  out.push([path.join(local, 'agy', 'bin', 'agy.exe'), 'native']);
  for (const d of pathDirs()) {
    out.push([path.join(d, 'agy.exe'), 'path']);
    out.push([path.join(d, 'agy.cmd'), 'path']);
  }
  out.push([path.join(home, '.local', 'bin', 'agy.exe'), 'native']);
  out.push([path.join(home, 'scoop', 'shims', 'agy.exe'), 'scoop']);
  return out;
}

export function findAntigravity(configured) {
  const hit = antigravityCandidates(configured).find(([p]) => p && fs.existsSync(p));
  return hit ? { path: hit[0], source: hit[1] } : null;
}

// --- Legacy model-line helpers (retained for unit test coverage) ------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SKIP_MODEL_LINE = /^(?:fetching|error:|please sign in|usage:|available models)/i;

function parseModelsLines(text) {
  const out = [];
  for (const line of String(text || '').replace(ANSI_RE, '').split(/[\r\n]+/)) {
    const trimmed = line.trim();
    if (!trimmed || SKIP_MODEL_LINE.test(trimmed)) continue;
    const m = /^([a-z0-9][a-z0-9._:/-]+)(?:\t+|\s{2,})(\S.*)$/i.exec(trimmed)
      || /^([a-z0-9][a-z0-9._:/-]*[-/:.][a-z0-9._:/-]+)\s+(\S.*)$/i.exec(trimmed);
    if (m) out.push({ id: m[1], label: m[2].trim() });
  }
  return out;
}

function extractModelsFromJson(ev) {
  const list = ev?.command?.data?.models || ev?.models;
  if (Array.isArray(list)) {
    const items = list
      .filter((m) => m && typeof m.id === 'string' && m.id.trim())
      .map((m) => ({ id: m.id.trim(), label: String(m.label || m.name || m.id).trim() }));
    if (items.length) return items;
  }
  if (typeof ev?.response === 'string' && ev.response.trim()) {
    return parseModelsLines(ev.response);
  }
  return [];
}

export function parseAntigravityModels(text) {
  const cleaned = String(text || '').replace(ANSI_RE, '').trim();
  if (!cleaned) return [];
  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned);
      return extractModelsFromJson(Array.isArray(parsed) ? { models: parsed } : parsed);
    } catch { /* fall through to line-by-line JSON / text */ }
  }
  const fromJsonLines = [];
  for (const line of cleaned.split(/[\r\n]+/)) {
    const tline = line.trim();
    if (!tline.startsWith('{')) continue;
    try {
      fromJsonLines.push(...extractModelsFromJson(JSON.parse(tline)));
    } catch { /* ignore */ }
  }
  if (fromJsonLines.length) return fromJsonLines;
  return parseModelsLines(cleaned);
}

export function parseAntigravityAuthStatus(code, stdout, stderr) {
  const parsed = parseAntigravityModels(stdout);
  const models = parsed.length ? parsed : parseAntigravityModels(stderr);
  if (code === 0 && models.length > 0) return { loggedIn: true, models };
  const text = `${stdout || ''}\n${stderr || ''}`;
  if (/please sign in|authentication required|not (?:signed|logged) in|unauthori[sz]ed/i.test(text)) {
    return { loggedIn: false, models: [] };
  }
  return { loggedIn: false, models: [], error: t('antigravityStatusFailed') };
}

// --- Isolated profile launch arguments & ACP-based auth check ---------------

export function antigravityAcpArgs(c = {}, { profileDir = antigravityProfileDir() } = {}) {
  const base = c?.useDefaultProfile === true
    ? ['acp', '--stdio']
    : ['acp', '--stdio', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false'];
  return [...base, ...(c?.extraArgs || [])];
}

// Non-mutating auth check via `agy acp`: `initialize` -> `session/list`.
// Never uses `agy models` (which fails on `--gemini-dir` in agy 1.5.29).
export async function antigravityAuthStatus(bin, optsOrTimeout = {}) {
  const opts = typeof optsOrTimeout === 'number' ? { timeout: optsOrTimeout } : (optsOrTimeout || {});
  const timeout = opts.timeout ?? 20000;
  const useDefaultProfile = Boolean(opts.useDefaultProfile);
  const profileDir = opts.profileDir || antigravityProfileDir();
  const cwd = opts.cwd || ensureSandboxDir();
  if (!useDefaultProfile) {
    fs.mkdirSync(profileDir, { recursive: true });
  }
  const client = createAcpClient({
    bin,
    args: antigravityAcpArgs({ useDefaultProfile }, { profileDir }),
    cwd,
    env: cleanAntigravityEnv(opts.env || process.env),
    timeoutMs: timeout,
  });
  try {
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs: timeout });
    await client.request('session/list', {}, { timeoutMs: timeout });
    return { loggedIn: true, models: [] };
  } catch (e) {
    if (isAntigravityAuthError(e)) {
      return { loggedIn: false, models: [] };
    }
    return { loggedIn: false, models: [], error: t('antigravityStatusFailed') };
  } finally {
    await client.close();
  }
}

// What the Model Catalog needs to discover the live models: the auth-probe launch (isolated
// profile unless the player chose their own), only `initialize` + `session/new`. null: no agy.
export function antigravityDiscoveryContext(cfgAntigravity = {}, {
  profileDir = antigravityProfileDir(), cwd, createClient = createAcpClient, findImpl = findAntigravity,
} = {}) {
  const found = findImpl(cfgAntigravity?.bin);
  if (!found) return null;
  const useDefaultProfile = cfgAntigravity?.useDefaultProfile === true;
  const workDir = cwd || ensureSandboxDir();
  if (!useDefaultProfile) fs.mkdirSync(profileDir, { recursive: true });
  return {
    createClient,
    bin: found.path,
    args: antigravityAcpArgs({ useDefaultProfile }, { profileDir }),
    cwd: workDir,
    env: cleanAntigravityEnv(process.env),
    initParams: { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT_INFO },
    sessionParams: { cwd: workDir, mcpServers: [] },
    profileDir,
    isolated: !useDefaultProfile,
    // Only the manual button may add a stub to the player's own profile.
    manualOnly: useDefaultProfile,
    timeoutMs: 30000,
  };
}

// --- Running chat turns via AcpEngine ---------------------------------------

// Chat-only guardrail: replaces coding-agent assumptions when talking to the player.
export const ANTIGRAVITY_NOTE = `## Tools
Do not run commands or read or write files: nothing on this PC helps answer. Answer directly from the character data, the guide and, if allowed above, a web search.`;

// Which base models publish effort-suffixed slugs comes from the Model Catalog (live list, else the seed).
export function resolveAntigravityModel(model, effort, models = catalog) {
  const m = String(model || '').trim();
  const e = String(effort || '').trim().toLowerCase();
  if (!m || m === 'default') return { model: null, effort: e || null };
  // A live entry that reports no suffixed slugs for a seed model keeps the seed's efforts (as before).
  const efforts = models.list('antigravity').models.find((x) => x.id === m)?.efforts
    || antigravitySource.seed.find((x) => x.id === m)?.efforts;
  // A stored effort this model doesn't offer would name a slug that doesn't exist: use an offered one.
  if (efforts?.length) {
    const use = !e || efforts.includes(e) ? e : pickFallbackEffort(efforts, e);
    return { model: use ? `${m}-${use}` : m, effort: null };
  }
  return { model: m, effort: null };
}

export function fallbackAntigravityEffort(errorText, currentEffort, available = null) {
  const text = String(errorText || '');
  if (/effort\s+(?:isn't|is not)\s+adjustable/i.test(text)) return null;
  if (/thinking level\s+["'`]?[a-z]+["'`]?\s+is not (?:offered|available)/i.test(text)) {
    const cur = String(currentEffort || '').trim().toLowerCase();
    const rest = (Array.isArray(available) ? available : [])
      .filter((v) => String(v || '').trim().toLowerCase() !== cur);
    return rest.length ? pickFallbackEffort(rest, cur) : null;
  }
  const m = /has no ["'`]?[a-z]+["'`]? effort\s*\(\s*available\s*:\s*([^)]+)\)/i.exec(text);
  if (!m) return undefined;
  const parsed = m[1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return parsed.length ? pickFallbackEffort(parsed, currentEffort) : null;
}

export function antigravityUsage(u) {
  return acpUsage(u);
}

const AUTH_ERROR_RE = /authentication required|please sign in|not (?:signed|logged) in|log ?in required|\b401\b|unauthori[sz]ed/i;
const QUOTA_ERROR_RE = /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|usage limit|rate limit|weekly.*limit|\b429\b|quota|out of credits|exhausted|spend[- ]?cap/i;

export function isAntigravityAuthError(error) {
  const msg = typeof error === 'string' ? error : String(error?.message || '');
  return (error?.code === -32000 && /auth|sign in|log ?in/i.test(msg)) || AUTH_ERROR_RE.test(msg);
}

const MODEL_ERROR_RE = /unknown model(?:\s+id)?|invalid model|not recognized as a known model|model.*(?:not (?:supported|available|found|recognized)|does not exist)|access to model|not included in your plan|\bmodel\b.*\bis unavailable\b|^["'`]?[a-z0-9][a-z0-9._:/-]+["'`]?\s+is unavailable\b/i;

// The agent refused the chosen model (retired, or not in the player's plan).
// Stricter than the friendly-message matcher: only wording that clearly says the model id is refused.
const MODEL_REJECTED_RE = /unknown model(?:\s+id)?|invalid model|not recognized as a known model|access to model|not included in your plan|model\b.*\b(?:does not exist|not (?:supported|found|recognized))/i;

export function isAntigravityModelError(error) {
  const msg = typeof error === 'string' ? error : String(error?.message || '');
  return !AUTH_ERROR_RE.test(msg) && !QUOTA_ERROR_RE.test(msg) && MODEL_REJECTED_RE.test(msg);
}

function withModelFlag(error, rejected) {
  if (rejected) error.isModelRejected = true;
  return error;
}

export function friendlyAntigravityError(message) {
  const m = String(message || '');
  if (AUTH_ERROR_RE.test(m)) {
    return t('antigravitySignedOut');
  }
  if (QUOTA_ERROR_RE.test(m)) {
    return t('antigravityLimit');
  }
  if (MODEL_ERROR_RE.test(m)) {
    return t('antigravityModel');
  }
  return t('antigravityError', { error: m.slice(0, 300) });
}

// Classifies QUOTA_EXHAUSTED / auth errors surfaced as stopReason='refusal' or empty text.
export function classifyAntigravityResult(result) {
  const text = String(result?.text || '');
  const metaText = result?.meta ? JSON.stringify(result.meta) : '';
  const diag = [result?.diagnostics, metaText, text].filter(Boolean).join('\n');

  if (result?.stopReason === 'refusal' || !text.trim()) {
    if (QUOTA_ERROR_RE.test(diag)) {
      const e = err('antigravityLimit');
      e.isQuotaError = true;
      throw e;
    }
    if (isAntigravityAuthError(diag)) {
      const e = err('antigravitySignedOut');
      e.isAuthError = true;
      throw e;
    }
  }
  if (/\b(?:QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED)\b/i.test(text)) {
    const e = err('antigravityLimit');
    e.isQuotaError = true;
    throw e;
  }
  if (result?.stopReason === 'refusal' && !text.trim()) {
    throw err('refused');
  }
  if (!text.trim()) {
    throw err('antigravityNoAnswer');
  }
  return result.stopReason === 'max_tokens' ? `${text} [...]` : text;
}

let antigravityLogin = { ok: false, at: 0, bin: null, useDefaultProfile: false };

export function resetAntigravityAuthCache() {
  antigravityLogin = { ok: false, at: 0, bin: null, useDefaultProfile: false };
}

// A retired stored model is repaired around the turn (see models/repair.js).
export function askAntigravity(engine, cfg, _system, messages, req = {}, opts = {}) {
  return withModelRepair({
    preset: 'antigravity',
    chosen: cfg.antigravity?.model,
    catalog: opts.modelCatalog || catalog,
    isRejected: (e) => e?.isModelRejected === true,
    run: (model) => askAntigravityTurn(engine, { ...cfg, antigravity: { ...cfg.antigravity, model } }, messages, req, opts),
  });
}

async function askAntigravityTurn(engine, cfg, messages, req = {}, opts = {}) {
  const c = cfg.antigravity;
  const found = findAntigravity(c.bin);
  if (!found) {
    throw err('antigravityMissing');
  }

  const useDefaultProfile = Boolean(c.useDefaultProfile);
  const profileDir = antigravityProfileDir();
  if (!useDefaultProfile) {
    fs.mkdirSync(profileDir, { recursive: true });
  }
  const workDir = opts.cwd || ensureSandboxDir();

  if (
    !antigravityLogin.ok
    || antigravityLogin.bin !== found.path
    || antigravityLogin.useDefaultProfile !== useDefaultProfile
    || Date.now() - antigravityLogin.at > 10 * 60000
  ) {
    const s = await antigravityAuthStatus(found.path, { useDefaultProfile, profileDir, cwd: workDir });
    if (!s.loggedIn && !s.error) throw new Error(friendlyAntigravityError('not signed in'));
    if (s.loggedIn) antigravityLogin = { ok: true, at: Date.now(), bin: found.path, useDefaultProfile };
  }

  try {
    return await runHybridAcpTurn({
      engine,
      compactor: opts.compactor || null,
      wowMcp: opts.wowMcp || null,
      almanac: opts.almanac || null,
      memory: opts.memory || null,
      provider: 'antigravity',
      cfg,
      messages,
      req,
      opts,
      transport: 'http',
      providerNote: ANTIGRAVITY_NOTE,
      buildBaseEngineOpts: ({ anchoredPrefix, sessionKey: sk }) => ({
        provider: 'antigravity',
        sessionKey: sk,
        anchoredPrefix,
        bin: found.path,
        args: antigravityAcpArgs(c, { profileDir }),
        cwd: workDir,
        env: cleanAntigravityEnv(process.env),
        clientInfo: CLIENT_INFO,
        buildSessionParams: ({ mcpServers = [] } = {}) => ({
          ...(mcpServers.length ? { mcpServers } : {}),
          _meta: {
            antigravity: {
              systemPrompt: { append: anchoredPrefix },
            },
          },
        }),
        validateResult: (res) => classifyAntigravityResult(res),
        model: c.model,
        effort: c.effort,
        resolveModel: resolveAntigravityModel,
        fallbackEffort: fallbackAntigravityEffort,
        inputMode: 'exclusive',
        recycleOnCancel: true,
        timeoutMs: cfg.timeoutMs,
        inactivityTimeoutMs: opts?.inactivityTimeoutMs ?? cfg.timeoutMs,
        shouldResetOnError: isAntigravityAuthError,
      }),
      formatAnswer: (result) => {
        const text = classifyAntigravityResult(result);
        const name = catalog.label('antigravity', result.model || c.model);
        return {
          text,
          model: `${name || 'Gemini'} · ${t('yourSubscription')}`,
        };
      },
    });
  } catch (e) {
    if (e?.code === 'ACP_TIMEOUT' || e?.code === 'ACP_SPAWN_ERROR' || e?.code === 'ACP_CANCELLED') throw e;
    if (e?.isQuotaError || e?.message === t('refused') || e?.message === t('antigravityNoAnswer')) throw e;
    if (isAntigravityAuthError(e) || e?.isAuthError) {
      antigravityLogin = { ok: false, at: 0, bin: null, useDefaultProfile: false };
    }
    throw withModelFlag(new Error(friendlyAntigravityError(e?.message || String(e)), { cause: e }), isAntigravityModelError(e));
  }
}
