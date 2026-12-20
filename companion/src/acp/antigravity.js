// Google Antigravity CLI (`agy`) ACP adapter: isolated `--gemini-dir` profile
// management, `agy acp` `session/list` auth probe, OAuth login flow, env var
// sanitization, immutable `_meta.antigravity.systemPrompt.append` anchoring,
// and `QUOTA_EXHAUSTED` -> refusal classification.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { env } from '../config.js';
import catalog from '../models/catalog.js';
import { withModelRepair } from '../models/repair.js';
import antigravitySource from '../models/sources/antigravity.js';
import { acpUsage, createAcpClient, killChild, pickFallbackEffort } from './rpc.js';
import { macTerminal, spawnArgs, visibleConsole } from '../claude-code.js';
import { openUrl as defaultOpenUrl } from '../app/system.js';
import { pathDirs, shellQuote } from '../providers/legacy/codex.js';
import { flattenPrompt, splitSystemDetails } from '../context/prompt.js';
import { runHybridAcpTurn } from '../context/compactor.js';
import { err, t } from '../i18n.js';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const CLIENT_INFO = { name: 'forever-ai-companion', version: '2.0.0' };

function ensureSandboxDir() {
  const dir = path.join(os.tmpdir(), 'forever-ai-companion-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Dedicated Antigravity profile dir outside the player's default `~/.gemini`.
export const antigravityProfileDir = () => path.join(env.dataDir, 'agy-profile');

// Strips inherited ANTIGRAVITY_*, GEMINI_*, AGY_ACP_FORCE_FILE_STORAGE, and SSH_*
// env vars (inherited SSH_CONNECTION silently switches agy to file-based token storage).
export function cleanAntigravityEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^(?:ANTIGRAVITY_|GEMINI_|SSH_)/i.test(k) || /^AGY_ACP_FORCE_FILE_STORAGE$/i.test(k)) {
      continue;
    }
    out[k] = v;
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return out;
}

// Base model slugs shown in the app window or mapped with an effort level.
export const ANTIGRAVITY_MODELS = {
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
};

// "gemini-4-hydrogen-low" -> "Gemini 4 Hydrogen", "gemini-pro-orchestrator-neon" -> "Orchestrator (Neon)".
export function prettyAntigravityModel(id) {
  const s = String(id || '').trim();
  if (!s || s === 'default') return null;
  if (s === 'gemini-pro-orchestrator') return 'Orchestrator';
  if (s === 'gemini-pro-orchestrator-g1-pro') return 'Orchestrator (Argon)';
  const orch = /^gemini-pro-orchestrator-([a-z0-9]+)$/i.exec(s);
  if (orch) return `Orchestrator (${orch[1][0].toUpperCase()}${orch[1].slice(1)})`;

  const base = s.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
  if (ANTIGRAVITY_MODELS[base]) return ANTIGRAVITY_MODELS[base];

  const claude = /^claude-([a-z]+)-(\d+)-(\d+)/i.exec(base);
  if (claude) return `Claude ${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}.${claude[3]}`;

  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i.exec(base);
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2][0].toUpperCase()}${gemini[2].slice(1)}`;

  return s;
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

export function antigravityLoginArgs(c = {}, { mode = 'acp', profileDir = antigravityProfileDir() } = {}) {
  const isolated = c?.useDefaultProfile === true
    ? []
    : ['--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false'];
  return mode === 'code'
    ? ['acp', '--login', ...isolated]
    : ['acp', '--stdio', ...isolated, ...(c?.extraArgs || [])];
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

export const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback';

// Validates a Google OAuth URL emitted by `agy acp` (loopback or oauth-callback code flow).
export function parseAntigravityAuthUrl(url, kind = 'code') {
  if (typeof url !== 'string' || !url || url.length > 16384 || /\s/.test(url)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== 'https://accounts.google.com') return null;
  if (u.pathname !== '/o/oauth2/auth' && u.pathname !== '/o/oauth2/v2/auth') return null;
  if (u.username !== '' || u.password !== '' || u.hash !== '') return null;
  const responseTypes = u.searchParams.getAll('response_type');
  if (responseTypes.length !== 1 || responseTypes[0] !== 'code') return null;
  const states = u.searchParams.getAll('state');
  const state = states.length === 1 ? states[0] : '';
  if (!state || state.length > 512 || /\s/.test(state)) return null;
  const redirects = u.searchParams.getAll('redirect_uri');
  const redirectUri = redirects.length === 1 ? redirects[0] : '';
  if (!redirectUri) return null;
  if (kind === 'code') {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return null;
  } else if (kind === 'loopback') {
    const m = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/(?:oauth-callback)?$/.exec(redirectUri);
    const port = m ? Number(m[1]) : 0;
    if (!m || port < 1024 || port > 65535) return null;
  } else {
    return null;
  }
  return { authUrl: url, redirectUri, state };
}

// Validates the user-pasted code or full `antigravity.google/oauth-callback` URL.
export function parseAntigravityLoginCode(pending, input) {
  const value = String(input ?? '').trim();
  if (!value || value.length > 16384 || /\s|\0/.test(value)) return null;
  if (/^[A-Za-z0-9._/~+=-]{1,2048}$/.test(value)) return value;
  let u;
  try { u = new URL(value); } catch { return null; }
  if (!pending || `${u.origin}${u.pathname}` !== pending.redirectUri) return null;
  if (u.username !== '' || u.password !== '') return null;
  const states = u.searchParams.getAll('state');
  const codes = u.searchParams.getAll('code');
  if (states.length !== 1 || states[0] !== pending.state) return null;
  if (codes.length !== 1 || !codes[0]) return null;
  return value;
}

export function friendlyAntigravityLoginError(message) {
  const m = String(message || '');
  if (/unknown (?:sub)?command|flag provided but not defined|unknown flag|usage of agy/i.test(m)) {
    return t('antigravityUpdateCli');
  }
  if (/SUBSCRIPTION_REQUIRED/i.test(m)) {
    return t('antigravitySubscriptionRequired');
  }
  if (/access_denied|denied access|cancelled|canceled/i.test(m)) {
    return t('antigravityLoginDenied');
  }
  if (/invalid_grant|malformed auth code|expired.*code|code.*expired|couldn't log in/i.test(m)) {
    return t('antigravityCodeRejected');
  }
  if (/timed out|timeout/i.test(m)) {
    return t('antigravityLoginTimeout');
  }
  return t('antigravityLoginFailed');
}

const IDLE_LOGIN_STATE = { phase: 'idle', mode: null, authUrl: null, error: null };
let loginState = { ...IDLE_LOGIN_STATE };
let activeLogin = null;
let nextSessionId = 0;

export function antigravityLoginState() {
  return { ...loginState };
}

function createLoginSession(mode, onLoggedIn) {
  const id = ++nextSessionId;
  const session = {
    id,
    mode,
    phase: 'starting',
    child: null,
    pending: null,
    authUrl: null,
    authTimer: null,
    startupTimer: null,
    cancelled: false,
    onLoggedIn,
    onCancel: null,
    clearTimers() {
      if (session.authTimer) { clearTimeout(session.authTimer); session.authTimer = null; }
      if (session.startupTimer) { clearTimeout(session.startupTimer); session.startupTimer = null; }
    },
  };
  activeLogin = session;
  return session;
}

const isCurrentSession = (session) => !session.cancelled && activeLogin === session && session.id === nextSessionId;

function spawnAntigravityChild(bin, args, cwd, childEnv) {
  const { file, shell } = spawnArgs(bin);
  const finalArgs = shell ? shellQuote(args) : args;
  return spawn(file, finalArgs, {
    cwd: cwd || ensureSandboxDir(),
    shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
  });
}

export function cancelAntigravityLogin() {
  const session = activeLogin;
  activeLogin = null;
  nextSessionId++;
  loginState = { ...IDLE_LOGIN_STATE };
  if (!session) return Promise.resolve({ ...loginState });
  session.cancelled = true;
  session.clearTimers();
  try { session.onCancel?.(); } catch { /* ignore */ }
  try { session.child?.stdin?.end(); } catch { /* ignore */ }
  return killChild(session.child).then(() => ({ ...loginState }));
}

export const stopAntigravityLogin = cancelAntigravityLogin;

export function notifyAntigravityLoggedIn() {
  const session = activeLogin;
  if (session) {
    session.cancelled = true;
    session.clearTimers();
    activeLogin = null;
    nextSessionId++;
    try { session.onCancel?.(); } catch { /* ignore */ }
    try { session.child?.stdin?.end(); } catch { /* ignore */ }
    killChild(session.child).catch(() => {});
  }
  loginState = { ...IDLE_LOGIN_STATE };
}

export function openAntigravityInstall() {
  if (isMac) {
    macTerminal(t('consoleInstallAntigravity'), 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
    return;
  }
  visibleConsole(t('consoleInstallAntigravity'),
    `powershell -NoProfile -ExecutionPolicy Bypass -NoExit -Command "irm https://antigravity.google/cli/install.ps1 | iex; Write-Host; Write-Host '${t('consoleDone')}'"`);
}

function appendBounded(buf, chunk, max = 16384) {
  const next = buf + chunk;
  return next.length > max ? next.slice(-max) : next;
}

function extractAuthUrlFromText(text, preferKind) {
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const m = /https:\/\/accounts\.google\.com\/\S+/.exec(rawLine.trim());
    if (!m) continue;
    const candidate = m[0];
    const parsed = preferKind === 'code'
      ? parseAntigravityAuthUrl(candidate, 'code')
      : (parseAntigravityAuthUrl(candidate, 'loopback') || parseAntigravityAuthUrl(candidate, 'code'));
    if (parsed) return parsed;
  }
  return null;
}

async function startCodeFlow(bin, workDir, {
  openUrl = defaultOpenUrl,
  onLoggedIn = () => {},
  authTimeoutMs = 300000,
  startupTimeoutMs = 30000,
  env: baseEnv = null,
  useDefaultProfile = false,
  profileDir = antigravityProfileDir(),
} = {}) {
  const session = createLoginSession('code', onLoggedIn);
  loginState = { phase: 'starting', mode: 'code', authUrl: null, error: null };

  if (!useDefaultProfile) fs.mkdirSync(profileDir, { recursive: true });
  const childEnv = cleanAntigravityEnv(baseEnv || process.env);
  if (!isWin && !isMac) {
    delete childEnv.DISPLAY;
    delete childEnv.WAYLAND_DISPLAY;
  }

  let child;
  try {
    const args = antigravityLoginArgs({ useDefaultProfile }, { mode: 'code', profileDir });
    child = spawnAntigravityChild(bin, args, workDir, childEnv);
  } catch {
    if (activeLogin === session) activeLogin = null;
    loginState = { phase: 'failed', mode: 'code', authUrl: null, error: t('antigravityLoginStartFailed') };
    return { ...loginState };
  }
  session.child = child;
  child.stdin.on('error', () => {});

  let output = '';
  let stdoutTail = '';
  let stderrTail = '';
  let urlSettled = false;
  let resolveUrl;
  const urlPromise = new Promise((resolve) => { resolveUrl = resolve; });
  const finishUrl = (res) => {
    if (urlSettled) return;
    urlSettled = true;
    resolveUrl(res);
  };
  session.onCancel = () => finishUrl({ ok: false, cancelled: true });

  const handleChunk = (isOut, chunk) => {
    const s = String(chunk);
    output = appendBounded(output, s);
    const combined = (isOut ? stdoutTail : stderrTail) + s;
    const lines = combined.split(/\r?\n/);
    const tail = lines.pop() ?? '';
    if (isOut) stdoutTail = tail; else stderrTail = tail;
    if (!urlSettled && lines.length) {
      const parsed = extractAuthUrlFromText(lines.join('\n'), 'code');
      if (parsed) finishUrl({ ok: true, parsed });
    }
  };
  child.stdout.on('data', (d) => handleChunk(true, d));
  child.stderr.on('data', (d) => handleChunk(false, d));

  child.once('error', () => finishUrl({ ok: false, error: t('antigravityLoginStartFailed') }));
  child.once('close', () => {
    if (!urlSettled) {
      const parsed = extractAuthUrlFromText(`${stdoutTail}\n${stderrTail}`, 'code');
      if (parsed) finishUrl({ ok: true, parsed });
      else finishUrl({ ok: false, error: friendlyAntigravityLoginError(output) });
    }
    if (isCurrentSession(session) && session.phase === 'code') {
      session.clearTimers();
      activeLogin = null;
      loginState = { phase: 'failed', mode: 'code', authUrl: null, error: friendlyAntigravityLoginError(output) };
    }
  });

  session.startupTimer = setTimeout(() => {
    finishUrl({ ok: false, error: t('antigravityLoginTimeout') });
  }, startupTimeoutMs);
  session.startupTimer.unref?.();

  const urlRes = await urlPromise;
  session.clearTimers();
  if (!isCurrentSession(session)) {
    await killChild(child);
    return { ...loginState };
  }
  if (!urlRes.ok) {
    if (activeLogin === session) activeLogin = null;
    await killChild(child);
    loginState = { phase: 'failed', mode: 'code', authUrl: null, error: urlRes.error || t('antigravityLoginFailed') };
    return { ...loginState };
  }

  session.pending = urlRes.parsed;
  session.phase = 'code';
  session.authUrl = urlRes.parsed.authUrl;
  session.getOutput = () => output;
  loginState = { phase: 'code', mode: 'code', authUrl: urlRes.parsed.authUrl, error: null };

  try { openUrl(urlRes.parsed.authUrl); } catch { /* link also shown in UI */ }

  session.authTimer = setTimeout(() => {
    if (!isCurrentSession(session)) return;
    session.cancelled = true;
    session.clearTimers();
    activeLogin = null;
    loginState = { phase: 'failed', mode: 'code', authUrl: null, error: t('antigravityLoginTimeout') };
    try { child.stdin.end(); } catch { /* ignore */ }
    killChild(child).catch(() => {});
  }, authTimeoutMs);
  session.authTimer.unref?.();

  return { ...loginState };
}

async function startAcpFlow(bin, workDir, opts = {}) {
  const {
    onLoggedIn = () => {},
    authTimeoutMs = 300000,
    startupTimeoutMs = 30000,
    settleMs = 1200,
    env: baseEnv = null,
    useDefaultProfile = false,
    profileDir = antigravityProfileDir(),
  } = opts;
  const session = createLoginSession('acp', onLoggedIn);
  loginState = { phase: 'starting', mode: 'acp', authUrl: null, error: null };

  if (!useDefaultProfile) fs.mkdirSync(profileDir, { recursive: true });
  const childEnv = cleanAntigravityEnv(baseEnv || process.env);
  let child;
  try {
    const args = antigravityLoginArgs({ useDefaultProfile }, { mode: 'acp', profileDir });
    child = spawnAntigravityChild(bin, args, workDir, childEnv);
  } catch {
    if (activeLogin === session) activeLogin = null;
    loginState = { phase: 'failed', mode: 'acp', authUrl: null, error: t('antigravityLoginStartFailed') };
    return { ...loginState };
  }
  session.child = child;
  child.stdin.on('error', () => {});

  let stderrBuf = '';
  let stdoutNonJson = '';
  let stdoutTail = '';
  let stderrTail = '';
  let initSettled = false;
  let authSettled = false;
  let resolveInit;
  let resolveAuth;
  const initPromise = new Promise((resolve) => { resolveInit = resolve; });
  const authPromise = new Promise((resolve) => { resolveAuth = resolve; });
  const finishInit = (res) => {
    if (initSettled) return;
    initSettled = true;
    resolveInit(res);
  };
  const finishAuth = (res) => {
    if (authSettled) return;
    authSettled = true;
    resolveAuth(res);
  };
  session.onCancel = () => {
    finishInit({ ok: false, cancelled: true });
    finishAuth({ status: 'cancelled' });
  };

  const maybeCaptureUrl = (line) => {
    if (!/accounts\.google\.com/.test(line)) return;
    const parsed = extractAuthUrlFromText(line, 'loopback');
    if (parsed && isCurrentSession(session)) {
      session.authUrl = parsed.authUrl;
      if (loginState.phase === 'browser') {
        loginState = { ...loginState, authUrl: parsed.authUrl };
      }
    }
  };

  const handleStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    maybeCaptureUrl(trimmed);
    if (trimmed.startsWith('{')) {
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id === 1) finishInit({ ok: true, msg });
        else if (msg.id === 2) finishAuth({ status: 'rpc', msg });
        return;
      } catch { /* non-JSON line */ }
    }
    stdoutNonJson = appendBounded(stdoutNonJson, `${trimmed}\n`, 4096);
  };

  child.stdout.on('data', (d) => {
    const combined = stdoutTail + String(d);
    const lines = combined.split(/\r?\n/);
    stdoutTail = lines.pop() ?? '';
    for (const line of lines) handleStdoutLine(line);
  });
  child.stderr.on('data', (d) => {
    const s = String(d);
    stderrBuf = appendBounded(stderrBuf, s, 8192);
    const combined = stderrTail + s;
    const lines = combined.split(/\r?\n/);
    stderrTail = lines.pop() ?? '';
    for (const line of lines) maybeCaptureUrl(line);
  });

  child.once('error', () => {
    finishInit({ ok: false, error: t('antigravityLoginStartFailed') });
    finishAuth({ status: 'error', error: t('antigravityLoginStartFailed') });
  });
  child.once('close', () => {
    if (stdoutTail) handleStdoutLine(stdoutTail);
    if (stderrTail) maybeCaptureUrl(stderrTail);
    const errText = `${stderrBuf}\n${stdoutNonJson}`;
    finishInit({ ok: false, error: friendlyAntigravityLoginError(errText) });
    finishAuth({ status: 'closed', error: friendlyAntigravityLoginError(errText) });
  });

  session.startupTimer = setTimeout(() => {
    finishInit({ ok: false, error: t('antigravityLoginTimeout') });
  }, startupTimeoutMs);
  session.startupTimer.unref?.();

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'forever-ai-companion', version: opts.clientVersion || 'unknown' },
      },
    })}\n`);
  } catch {
    finishInit({ ok: false, error: t('antigravityLoginStartFailed') });
  }

  const initRes = await initPromise;
  session.clearTimers();
  if (!isCurrentSession(session)) {
    await killChild(child);
    return { ...loginState };
  }
  if (!initRes.ok) {
    if (activeLogin === session) activeLogin = null;
    await killChild(child);
    loginState = { phase: 'failed', mode: 'acp', authUrl: null, error: initRes.error || t('antigravityLoginFailed') };
    return { ...loginState };
  }
  if (initRes.msg?.error) {
    if (activeLogin === session) activeLogin = null;
    await killChild(child);
    loginState = {
      phase: 'failed',
      mode: 'acp',
      authUrl: null,
      error: friendlyAntigravityLoginError(initRes.msg.error.message || ''),
    };
    return { ...loginState };
  }

  const methods = initRes.msg?.result?.authMethods;
  if (Array.isArray(methods) && methods.length > 0 && !methods.some((m) => m?.id === 'oauth-personal')) {
    if (activeLogin === session) activeLogin = null;
    await killChild(child);
    return startCodeFlow(bin, workDir, opts);
  }

  session.phase = 'browser';
  loginState = { phase: 'browser', mode: 'acp', authUrl: session.authUrl, error: null };

  session.authTimer = setTimeout(() => {
    if (!isCurrentSession(session)) return;
    session.cancelled = true;
    session.clearTimers();
    activeLogin = null;
    loginState = { phase: 'failed', mode: 'acp', authUrl: null, error: t('antigravityLoginTimeout') };
    try { child.stdin.end(); } catch { /* ignore */ }
    killChild(child).catch(() => {});
    finishAuth({ status: 'timeout' });
  }, authTimeoutMs);
  session.authTimer.unref?.();

  let fallbackPromise = null;
  const outcomePromise = authPromise.then(async (res) => {
    if (!isCurrentSession(session)) return 'cancelled';
    session.clearTimers();
    if (activeLogin === session) activeLogin = null;
    try { child.stdin.end(); } catch { /* ignore */ }
    await killChild(child);
    if (session.cancelled) return 'cancelled';

    if (res.status === 'rpc' && !res.msg?.error) {
      loginState = { phase: 'succeeded', mode: 'acp', authUrl: null, error: null };
      try { await onLoggedIn(); } catch { /* status check handles */ }
      return 'succeeded';
    }
    const errMsg = res.status === 'rpc' ? String(res.msg?.error?.message || '') : '';
    const needsCodeFallback = res.status === 'rpc'
      && /no browser is available|sign-in redirect can't reach|cannot open browser|failed to open browser|localhost|loopback|bind|address already in use|eaddrinuse/i.test(errMsg);
    if (needsCodeFallback) {
      fallbackPromise = startCodeFlow(bin, workDir, opts).catch((e) => {
        loginState = { phase: 'failed', mode: 'code', authUrl: null, error: e?.message || t('antigravityLoginFailed') };
        return { ...loginState };
      });
      return 'fallback-code';
    }
    const message = res.status === 'rpc' ? friendlyAntigravityLoginError(errMsg) : (res.error || t('antigravityLoginFailed'));
    loginState = { phase: 'failed', mode: 'acp', authUrl: null, error: message };
    return 'failed';
  });

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'authenticate',
      params: { methodId: 'oauth-personal' },
    })}\n`);
  } catch {
    finishAuth({ status: 'error', error: t('antigravityLoginStartFailed') });
  }

  let settleTimer = null;
  const settled = await Promise.race([
    outcomePromise,
    new Promise((resolve) => {
      settleTimer = setTimeout(() => resolve('pending'), settleMs);
      settleTimer.unref?.();
    }),
  ]);
  if (settleTimer) clearTimeout(settleTimer);

  if (settled === 'fallback-code' && fallbackPromise) {
    return fallbackPromise;
  }
  return { ...loginState };
}

export async function startAntigravityLogin(bin, workDir, opts = {}) {
  await cancelAntigravityLogin();
  if (opts.mode === 'code') {
    return startCodeFlow(bin, workDir, opts);
  }
  return startAcpFlow(bin, workDir, opts);
}

export async function submitAntigravityLoginCode(rawCode, { exchangeTimeoutMs = 30000 } = {}) {
  const session = activeLogin;
  if (!session || session.cancelled || session.mode !== 'code' || session.phase !== 'code' || !session.pending) {
    throw err('antigravityNoActiveLogin');
  }
  const validated = parseAntigravityLoginCode(session.pending, rawCode);
  if (!validated) {
    throw err('antigravityInvalidCode');
  }

  session.phase = 'submitting';
  session.clearTimers();
  loginState = { phase: 'submitting', mode: 'code', authUrl: null, error: null };

  const child = session.child;
  const result = await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };
    timer = setTimeout(() => finish({ ok: false, timedOut: true }), exchangeTimeoutMs);
    timer.unref?.();

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      finish({ ok: child?.exitCode === 0, timedOut: false });
      return;
    }
    child.once('close', (code) => finish({ ok: code === 0, timedOut: false }));
    child.once('error', () => finish({ ok: false, timedOut: false }));
    try {
      child.stdin.end(`${validated}\n`);
    } catch {
      finish({ ok: false, timedOut: false });
    }
  });

  if (session.cancelled) {
    await killChild(child);
    return { ok: false, login: { ...loginState } };
  }

  if (activeLogin === session) activeLogin = null;
  const output = session.getOutput ? session.getOutput() : '';
  await killChild(child);

  if (result.ok) {
    loginState = { phase: 'succeeded', mode: 'code', authUrl: null, error: null };
    try { await session.onLoggedIn(); } catch { /* status check handles */ }
    return { ok: true, login: { ...loginState } };
  }

  const message = result.timedOut ? t('antigravityLoginTimeout') : friendlyAntigravityLoginError(output);
  loginState = { phase: 'failed', mode: 'code', authUrl: null, error: message };
  throw new Error(message);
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
export function askAntigravity(engine, cfg, system, messages, req = {}, opts = {}) {
  return withModelRepair({
    preset: 'antigravity',
    chosen: cfg.antigravity?.model,
    catalog: opts.modelCatalog || catalog,
    isRejected: (e) => e?.isModelRejected === true,
    run: (model) => askAntigravityTurn(engine, { ...cfg, antigravity: { ...cfg.antigravity, model } }, system, messages, req, opts),
  });
}

async function askAntigravityTurn(engine, cfg, system, messages, req = {}, opts = {}) {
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

  const sessionKey = req?.chat?.id ? String(req.chat.id) : null;
  // Antigravity has no session-level web switch: search is allowed or refused
  // per turn by the permission layer, so a tip (never searches, ADR-0013) and a
  // manual follow-up share one session.
  const webSearch = !req?.proactive && cfg.webSearch !== false;

  if (req?.context && typeof req.context === 'object' && opts.compactContext !== false) {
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
          const name = prettyAntigravityModel(result.model || c.model);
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
      throw withModelFlag(new Error(friendlyAntigravityError(e?.message || String(e))), isAntigravityModelError(e));
    }
  }

  const { baseSystem, questionDetails, freshness } = splitSystemDetails(system);
  const anchoredPrefix = baseSystem ? `${baseSystem}\n\n${ANTIGRAVITY_NOTE}` : ANTIGRAVITY_NOTE;
  const lastUserMessage = [...(messages || [])].reverse().find((m) => m?.role === 'user')?.content ?? '';

  let result;
  try {
    result = await engine.prompt({
      provider: 'antigravity',
      sessionKey,
      anchoredPrefix,
      lastTurnId: req?.lastTurnId,
      turnId: req?.id,
      bin: found.path,
      args: antigravityAcpArgs(c, { profileDir }),
      cwd: workDir,
      env: cleanAntigravityEnv(process.env),
      clientInfo: CLIENT_INFO,
      buildSessionParams: () => ({
        _meta: {
          antigravity: {
            systemPrompt: { append: anchoredPrefix },
          },
        },
      }),
      buildPrompt({ isNewSession, state, capabilities }) {
        const anchoredByMeta = Boolean(capabilities?.supportsAntigravitySystemPromptAppend);
        if (isNewSession) {
          state.sentDetails = questionDetails ? [questionDetails] : [];
          state.lastFreshness = freshness || null;
          if (anchoredByMeta) {
            return [freshness, questionDetails, flattenPrompt(null, messages)].filter(Boolean).join('\n\n');
          }
          return flattenPrompt([anchoredPrefix, freshness, questionDetails].filter(Boolean).join('\n\n'), messages);
        }
        const parts = [];
        if (freshness && freshness !== state.lastFreshness) {
          state.lastFreshness = freshness;
          parts.push(freshness);
        }
        if (questionDetails && !state.sentDetails?.includes(questionDetails)) {
          if (!state.sentDetails) state.sentDetails = [];
          state.sentDetails.push(questionDetails);
          parts.push(questionDetails);
        }
        parts.push(String(lastUserMessage));
        return parts.join('\n\n');
      },
      validateResult: (res) => classifyAntigravityResult(res),
      model: c.model,
      effort: c.effort,
      webSearch,
      allowTool: opts?.allowTool || null,
      allowedMcpTools: opts?.allowedMcpTools || null,
      mcpServers: opts?.mcpServers || [],
      resolveModel: resolveAntigravityModel,
      fallbackEffort: fallbackAntigravityEffort,
      inputMode: 'exclusive',
      recycleOnCancel: true,
      timeoutMs: cfg.timeoutMs,
      inactivityTimeoutMs: opts?.inactivityTimeoutMs ?? cfg.timeoutMs,
      shouldResetOnError: isAntigravityAuthError,
      onUpdate: opts?.onUpdate || null,
    });
  } catch (e) {
    if (e?.code === 'ACP_TIMEOUT' || e?.code === 'ACP_SPAWN_ERROR' || e?.code === 'ACP_CANCELLED') throw e;
    if (e?.isQuotaError || e?.message === t('refused') || e?.message === t('antigravityNoAnswer')) throw e;
    if (isAntigravityAuthError(e) || e?.isAuthError) {
      antigravityLogin = { ok: false, at: 0, bin: null, useDefaultProfile: false };
    }
    throw withModelFlag(new Error(friendlyAntigravityError(e?.message || String(e))), isAntigravityModelError(e));
  }

  const text = classifyAntigravityResult(result);
  const name = prettyAntigravityModel(result.model || c.model);
  return {
    text,
    model: `${name || 'Gemini'} · ${t('yourSubscription')}`,
    usage: result.usage,
    contextUsage: result.contextUsage || null,
  };
}

export { shellQuote };
