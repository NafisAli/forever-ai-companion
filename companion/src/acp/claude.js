// Claude Subscription ACP adapter (`@agentclientprotocol/claude-agent-acp` v2):
// on-demand npm install under `<dataDir>/tools/claude-acp/<version>`, direct
// `node.exe` execution (`shell: false`), critical #25 tool/MCP lockdown
// (`strictMcpConfig: true`, `settingSources: []`, explicit `tools`, native
// `/compact` preserved), fail-closed permissions, fast cancel, and automatic
// fallback to legacy `claude.exe -p`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { env } from '../config.js';
import { findClaudeCode, spawnArgs } from '../claude-code.js';
import { pathDirs, shellQuote } from '../providers/legacy/codex.js';
import { flattenPrompt, splitSystemDetails } from '../context/prompt.js';
import { runHybridAcpTurn } from '../context/compactor.js';
import catalog from '../models/catalog.js';
import { withModelRepair } from '../models/repair.js';
import { err, t } from '../i18n.js';
import { detectAcpVersion } from './engine.js';
import { createAcpClient } from './rpc.js';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

export const DEFAULT_CLAUDE_ACP_VERSION = '0.117.1';
export const CLAUDE_ACP_PACKAGE = '@agentclientprotocol/claude-agent-acp';
const CLIENT_INFO = { name: 'forever-ai-companion', version: '2.1.0' };

function ensureSandboxDir() {
  const dir = path.join(os.tmpdir(), 'forever-ai-companion-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function tokenUsage(input = 0, cached = 0, output = 0) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  return { input: n(input), cached: n(cached), output: n(output) };
}

function addUsage(total, u) {
  return total ? tokenUsage(total.input + u.input, total.cached + u.cached, total.output + u.output) : u;
}

export const claudeAcpInstallDir = (version = DEFAULT_CLAUDE_ACP_VERSION) => path.join(
  env.dataDir,
  'tools',
  'claude-acp',
  String(version || DEFAULT_CLAUDE_ACP_VERSION),
);

export const claudeAcpEntrypoint = (dir) => path.join(
  dir,
  'node_modules',
  '@agentclientprotocol',
  'claude-agent-acp',
  'dist',
  'index.js',
);

// Discovers a usable `node` executable (needed when running as a Windows SEA .exe).
export function findNode() {
  const selfName = path.basename(process.execPath || '').toLowerCase();
  if ((selfName === 'node.exe' || selfName === 'node') && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  const candidates = [];
  const exeName = isWin ? 'node.exe' : 'node';
  for (const d of pathDirs()) {
    candidates.push(path.join(d, exeName));
  }
  if (isWin) {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'nodejs', 'node.exe'),
      path.join(local, 'Programs', 'nodejs', 'node.exe'),
      path.join(os.homedir(), 'scoop', 'shims', 'node.exe'),
    );
  } else if (isMac) {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  } else {
    candidates.push('/usr/local/bin/node', '/usr/bin/node');
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export function findNpm(nodePath = findNode()) {
  if (nodePath) {
    const dir = path.dirname(nodePath);
    const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cli)) return { kind: 'cli', nodePath, scriptPath: cli };
    const siblingCli = path.resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(siblingCli)) return { kind: 'cli', nodePath, scriptPath: siblingCli };
  }
  const names = isWin ? ['npm.cmd', 'npm'] : ['npm'];
  for (const d of pathDirs()) {
    for (const name of names) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return { kind: 'bin', binPath: p };
    }
  }
  return null;
}

function resolvePackageEntryFromBin(binPath) {
  const dir = path.dirname(binPath);
  const candidates = [
    path.join(dir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'),
    path.resolve(dir, '..', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'),
    path.resolve(dir, '..', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'),
    path.resolve(dir, '..', 'lib', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

// Locates `@agentclientprotocol/claude-agent-acp` for direct `node.exe dist/index.js` launch.
export function findClaudeAcp(cfgClaudeCode = {}, { findNodeImpl = findNode } = {}) {
  const version = String(cfgClaudeCode?.acpVersion || DEFAULT_CLAUDE_ACP_VERSION);
  const nodePath = findNodeImpl();
  const acpBin = cfgClaudeCode?.acpBin;

  if (acpBin && path.isAbsolute(acpBin) && fs.existsSync(acpBin)) {
    if (/\.(?:m|c)?js$/i.test(acpBin)) {
      return nodePath ? { kind: 'script', nodePath, scriptPath: acpBin, version, source: 'config' } : null;
    }
    if (/\.(?:cmd|bat)$/i.test(acpBin)) {
      const entry = resolvePackageEntryFromBin(acpBin);
      if (entry && nodePath) {
        return { kind: 'script', nodePath, scriptPath: entry, version, source: 'config' };
      }
      return null;
    }
    return { kind: 'bin', binPath: acpBin, version, source: 'config' };
  }

  const managedDir = claudeAcpInstallDir(version);
  const managedEntry = claudeAcpEntrypoint(managedDir);
  if (fs.existsSync(managedEntry) && nodePath) {
    return { kind: 'script', nodePath, scriptPath: managedEntry, version, source: 'managed' };
  }

  for (const d of pathDirs()) {
    const cmd = path.join(d, isWin ? 'claude-agent-acp.cmd' : 'claude-agent-acp');
    if (!fs.existsSync(cmd)) continue;
    const entry = resolvePackageEntryFromBin(cmd);
    if (entry && nodePath) {
      return { kind: 'script', nodePath, scriptPath: entry, version, source: 'path' };
    }
    if (!isWin) {
      return { kind: 'bin', binPath: cmd, version, source: 'path' };
    }
  }
  return null;
}

const installState = { status: 'idle', version: DEFAULT_CLAUDE_ACP_VERSION, error: null, path: null };
let installing = null;

export const claudeAcpInstallState = () => ({ ...installState });

export function claudeAcpStatus(cfgClaudeCode = {}, { findNodeImpl = findNode } = {}) {
  const version = String(cfgClaudeCode?.acpVersion || DEFAULT_CLAUDE_ACP_VERSION);
  const nodeAvailable = Boolean(findNodeImpl());
  const found = findClaudeAcp(cfgClaudeCode, { findNodeImpl });
  return {
    installed: Boolean(found),
    source: found?.source || null,
    version: found?.version || version,
    nodeAvailable,
    install: claudeAcpInstallState(),
  };
}

export function installClaudeAcp({
  version = DEFAULT_CLAUDE_ACP_VERSION,
  log = () => {},
  findNodeImpl = findNode,
  findNpmImpl = findNpm,
  execImpl = null,
} = {}) {
  if (installing) return installing;
  const targetVersion = String(version || DEFAULT_CLAUDE_ACP_VERSION);
  installing = (async () => {
    Object.assign(installState, { status: 'installing', version: targetVersion, error: null, path: null });
    try {
      const nodePath = findNodeImpl();
      if (!nodePath) throw new Error('Node.js was not found on this PC');
      const npm = findNpmImpl(nodePath);
      if (!npm) throw new Error('npm was not found on this PC');

      const dir = claudeAcpInstallDir(targetVersion);
      fs.mkdirSync(dir, { recursive: true });
      const pkgJson = path.join(dir, 'package.json');
      if (!fs.existsSync(pkgJson)) {
        fs.writeFileSync(pkgJson, JSON.stringify({ name: 'faic-claude-acp', private: true }, null, 2) + '\n');
      }

      const npmArgs = ['install', '--no-audit', '--no-fund', '--omit=dev', '--prefix', dir, `${CLAUDE_ACP_PACKAGE}@${targetVersion}`];
      await new Promise((resolve, reject) => {
        const runExec = execImpl || execFile;
        if (npm.kind === 'cli') {
          runExec(npm.nodePath, [npm.scriptPath, ...npmArgs], {
            cwd: dir,
            shell: false,
            windowsHide: true,
            timeout: 5 * 60000,
            encoding: 'utf8',
          }, (e, _stdout, stderr) => {
            if (e) reject(new Error(String(stderr || e.message).trim()));
            else resolve();
          });
        } else {
          const { file, shell } = spawnArgs(npm.binPath);
          const finalArgs = shell ? shellQuote(npmArgs) : npmArgs;
          runExec(file, finalArgs, {
            cwd: dir,
            shell,
            windowsHide: true,
            timeout: 5 * 60000,
            encoding: 'utf8',
          }, (e, _stdout, stderr) => {
            if (e) reject(new Error(String(stderr || e.message).trim()));
            else resolve();
          });
        }
      });

      const entry = claudeAcpEntrypoint(dir);
      if (!fs.existsSync(entry)) {
        throw new Error(`${CLAUDE_ACP_PACKAGE} installed without dist/index.js`);
      }
      Object.assign(installState, { status: 'done', version: targetVersion, error: null, path: entry });
      log(`Claude ACP ${targetVersion} installed in ${dir}`);
      return { path: entry, version: targetVersion };
    } catch (e) {
      Object.assign(installState, { status: 'error', error: e.message });
      log(`Claude ACP install failed: ${e.message}`);
      throw e;
    } finally {
      installing = null;
    }
  })();
  return installing;
}

// --- ACP v2 initialize + critical #25 lockdown payload ---------------------

export function claudeAcpInitializeParams(clientInfo = CLIENT_INFO) {
  return {
    protocolVersion: 2,
    capabilities: {
      session: {
        compaction: {},
      },
    },
    info: clientInfo,
  };
}

// What the Model Catalog needs to discover the live models: the same claude-agent-acp launch
// as a turn, locked down, and only `initialize` + `session/new` (no prompt). null: no ACP agent.
export function claudeDiscoveryContext(cfgClaudeCode = {}, { findClaudeAcpImpl = findClaudeAcp, cwd, createClient = createAcpClient } = {}) {
  const found = findClaudeAcpImpl(cfgClaudeCode);
  if (!found) return null;
  const workDir = cwd || ensureSandboxDir();
  return {
    createClient,
    bin: found.kind === 'script' ? found.nodePath : found.binPath,
    args: found.kind === 'script' ? [found.scriptPath] : [],
    cwd: workDir,
    env: { ...process.env, CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: '1' },
    initParams: claudeAcpInitializeParams(),
    sessionParams: claudeAcpSessionParams({ anchoredPrefix: 'Model discovery.', webSearch: false, cwd: workDir }),
    timeoutMs: 30000,
  };
}

export function claudeAcpSessionParams({ anchoredPrefix, webSearch = false, cwd, mcpServers = [] }) {
  return {
    cwd,
    mcpServers,
    systemPrompt: {
      mode: 'override',
      content: [{ type: 'text', text: anchoredPrefix }],
    },
    _meta: {
      systemPrompt: anchoredPrefix,
      claudeCode: {
        options: {
          strictMcpConfig: true,
          settingSources: [],
          tools: webSearch ? ['WebSearch', 'WebFetch'] : [],
        },
      },
    },
  };
}

export function verifyClaudeAcpLockdown(initResult, protocolGen = detectAcpVersion(initResult)) {
  if (protocolGen !== 'v2' || !initResult?.capabilities?.session?.systemPrompt?.mode?.override) {
    const e = new Error('Claude ACP server does not support v2 systemPrompt override lockdown');
    e.code = 'CLAUDE_ACP_LOCKDOWN_FAILED';
    throw e;
  }
}

// --- Legacy `claude.exe -p` fallback & usage -------------------------------

// Claude Code's JSON result: modelUsage adds up every model call of the
// question (web searches included).
export function claudeCodeUsage(json) {
  const models = Object.values(json?.modelUsage || {});
  if (models.length) {
    return models.reduce((t, m) => addUsage(t, tokenUsage(
      (m.inputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0),
      m.cacheReadInputTokens, m.outputTokens,
    )), null);
  }
  const u = json?.usage;
  if (!u) return null;
  return tokenUsage((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.cache_read_input_tokens, u.output_tokens);
}

// Arguments for `claude -p` so it behaves as a plain chat model, not as a
// coding agent: our own system prompt instead of Claude Code's (which alone
// is ~38k tokens of the plan's limit per question), no tools, no MCP servers,
// no user/project settings, skills or CLAUDE.md, and nothing saved to
// ~/.claude/projects.
export function claudeCodeArgs(c, systemFile, shell, { webSearch = false } = {}) {
  const empty = shell ? '""' : '';
  // Web search only (no files, no commands), allowed without asking.
  const tools = webSearch ? ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch'] : ['--tools', empty];
  const args = [
    '-p', '--output-format', 'json',
    '--system-prompt-file', systemFile,
    '--no-session-persistence',
    ...tools,
    '--strict-mcp-config',
    '--setting-sources', empty,
    '--disable-slash-commands',
  ];
  if (c.model && c.model !== 'default') args.push('--model', c.model);
  if (c.effort) args.push('--effort', c.effort);
  args.push(...(c.extraArgs || []));
  return args;
}

function runLegacy(bin, args, input, timeoutMs, cwd, shell = isWin) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, shell, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(err('tooSlow', { bin }));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(err('cannotRun', { bin, error: e.message }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else {
        const e = err('exitCode', { bin, code, output: (stderr || stdout).slice(0, 300) });
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      }
    });
    child.stdin.end(input);
  });
}

export async function claudeCodeLegacy(cfg, system, messages, { canSearch = true, cwd = ensureSandboxDir() } = {}) {
  const c = cfg.claudeCode;
  const found = findClaudeCode(c.bin);
  if (!found) {
    throw err('claudeMissing');
  }
  const { file, shell } = spawnArgs(found.path);
  // The system prompt goes in a file: with the server knowledge it can be far
  // longer than a Windows command line allows.
  const systemFile = path.join(cwd, `system-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(systemFile, system);
  const args = claudeCodeArgs(c, systemFile, shell, { webSearch: canSearch });
  let out;
  try {
    out = await runLegacy(file, args, flattenPrompt(null, messages), cfg.timeoutMs, cwd, shell);
  } catch (e) {
    // claude -p exits with 1 on errors but still prints its JSON result.
    out = e.stdout;
    if (!out) throw e;
  } finally {
    fs.rmSync(systemFile, { force: true });
  }
  let json;
  try {
    json = JSON.parse(out);
  } catch {
    throw err('claudeUnexpected', { output: String(out).slice(0, 200) });
  }
  const used = Object.keys(json.modelUsage || {})[0] || null;
  const rawUsage = json.modelUsage
    ? { modelUsage: json.modelUsage, ...(json.usage ? { usage: json.usage } : {}) }
    : (json.usage || null);
  const usage = claudeCodeUsage(json);
  if (json.is_error) {
    const outErr = /not logged in|\/login/i.test(json.result || '')
      ? err('claudeSignedOut')
      : err('claudeError', { error: json.result || 'error' });
    outErr.usageTelemetry = {
      usage,
      rawUsage,
      resolvedModel: used,
      effort: c.effort || null,
      webSearchEnabled: Boolean(canSearch),
      extras: { fallbackTransport: 'claude-p' },
    };
    throw outErr;
  }
  const label = used ? catalog.label('claude-code', used) : null;
  return {
    text: json.result,
    model: label ? `${label} · ${t('yourSubscription')}` : t('yourClaudeSubscription'),
    resolvedModel: used,
    usage,
    rawUsage,
    telemetry: {
      effort: c.effort || null,
      protocolGen: null,
      webSearchEnabled: Boolean(canSearch),
      extras: { fallbackTransport: 'claude-p' },
    },
  };
}

function isClaudeAuthError(error) {
  const msg = typeof error === 'string' ? error : String(error?.message || '');
  return (error?.code === -32000 && /auth|sign in|log ?in/i.test(msg))
    || /not logged in|please log ?in|authentication required|unauthori[sz]ed|\/login|\b401\b/i.test(msg);
}

// The agent refused the chosen model (retired, or not in the player's plan).
export function isClaudeModelError(error) {
  const msg = typeof error === 'string' ? error : String(error?.message || '');
  if (isClaudeAuthError(msg) || /usage limit|rate limit|\b429\b|overloaded|quota|limit reached/i.test(msg)) return false;
  // Only wording that clearly means "this model id is invalid or not allowed": a 404, 503, overload or
  // network error without that wording must never change the stored choice.
  return /(?:unknown|invalid|unsupported|unrecognized)\s+model|issue with the selected model|model\b.*\b(?:does not exist|may not exist|not found)/i.test(msg);
}

function claudeError(e) {
  const out = new Error(friendlyClaudeError(e?.message || String(e)));
  if (isClaudeModelError(e)) out.isModelRejected = true;
  if (e?.usageTelemetry) out.usageTelemetry = e.usageTelemetry;
  return out;
}

function friendlyClaudeError(message) {
  const m = String(message || '');
  if (isClaudeAuthError(m)) return t('claudeSignedOut');
  if (/usage limit|rate limit|weekly.*limit|\b429\b|overloaded|quota|limit reached/i.test(m)) {
    return t('claudeLimit');
  }
  return t('claudeError', { error: m.slice(0, 300) });
}

// A retired stored model is repaired around the turn (see models/repair.js).
export function askClaudeCode(engine, cfg, system, messages, req = {}, opts = {}) {
  return withModelRepair({
    preset: 'claude-code',
    chosen: cfg.claudeCode?.model,
    catalog: opts.modelCatalog || catalog,
    isRejected: (e) => e?.isModelRejected === true,
    run: (model) => askClaudeCodeTurn(engine, { ...cfg, claudeCode: { ...cfg.claudeCode, model } }, system, messages, req, opts),
  });
}

async function askClaudeCodeTurn(engine, cfg, system, messages, req = {}, opts = {}) {
  const c = cfg.claudeCode;
  // `webSearch`: may THIS turn search (never an automated tip: ADR-0013, enforced
  // per turn by the permission layer and kept off the legacy CLI fallback).
  // `sessionWebSearch`: the session's tool list, which must not change between
  // a tip and a manual follow-up of the same Field Notes chat (contract §6).
  const sessionWebSearch = cfg.webSearch !== false;
  const webSearch = !req?.proactive && sessionWebSearch;
  const workDir = opts.cwd || ensureSandboxDir();
  const findAcpFn = opts.findClaudeAcp || findClaudeAcp;
  const foundAcp = findAcpFn(c, opts);

  if (!foundAcp) {
    return claudeCodeLegacy(cfg, system, messages, { canSearch: webSearch, cwd: workDir });
  }

  const sessionKey = req?.chat?.id ? String(req.chat.id) : null;
  const bin = foundAcp.kind === 'script' ? foundAcp.nodePath : foundAcp.binPath;
  const args = foundAcp.kind === 'script' ? [foundAcp.scriptPath] : [];
  const childEnv = {
    ...process.env,
    CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: '1',
    // Recent Claude models default thinking.display to "omitted" (signature-only
    // empty blocks); request summarized thinking so Thought Whispers & #47 work.
    CLAUDE_CODE_THINKING_DISPLAY: 'summarized',
  };

  if (req?.context && typeof req.context === 'object' && opts.compactContext !== false) {
    try {
      return await runHybridAcpTurn({
        engine,
        compactor: opts.compactor || null,
        wowMcp: opts.wowMcp || null,
        almanac: opts.almanac || null,
        memory: opts.memory || null,
        provider: 'claude-code',
        cfg,
        messages,
        req,
        opts,
        transport: 'acp',
        buildBaseEngineOpts: ({ anchoredPrefix, webSearch: ws, sessionKey: sk }) => ({
          provider: 'claude-code',
          sessionKey: sk,
          anchoredPrefix,
          bin,
          args,
          cwd: workDir,
          env: childEnv,
          shell: false,
          clientInfo: CLIENT_INFO,
          initializeParams: claudeAcpInitializeParams,
          validateInit: verifyClaudeAcpLockdown,
          buildSessionParams: ({ mcpServers = [] } = {}) => claudeAcpSessionParams({
            anchoredPrefix,
            webSearch: ws,
            cwd: workDir,
            mcpServers,
          }),
          model: c.model,
          effort: c.effort,
          inputMode: 'exclusive',
          recycleOnCancel: false,
          timeoutMs: cfg.timeoutMs,
          inactivityTimeoutMs: opts?.inactivityTimeoutMs ?? cfg.timeoutMs,
          shouldResetOnError: isClaudeAuthError,
        }),
        formatAnswer: (result) => {
          let text = String(result.text || '');
          if (result.stopReason === 'refusal' && !text.trim()) {
            throw err('refused');
          }
          if (result.stopReason === 'max_tokens' && text.trim()) {
            text += ' [...]';
          }
          if (!text.trim()) {
            throw err('claudeNoAnswer');
          }
          const label = catalog.label('claude-code', result.model || c.model);
          return {
            text,
            model: label ? `${label} · ${t('yourSubscription')}` : t('yourClaudeSubscription'),
          };
        },
      });
    } catch (e) {
      if (e?.code === 'ACP_SPAWN_ERROR' || e?.code === 'CLAUDE_ACP_LOCKDOWN_FAILED') {
        opts?.log?.(`Claude ACP unavailable (${e.message}); falling back to claude CLI.`);
        return claudeCodeLegacy(cfg, system, messages, { canSearch: webSearch, cwd: workDir });
      }
      if (e?.code === 'ACP_TIMEOUT' || e?.code === 'ACP_CANCELLED') throw e;
      if (e?.message === t('refused')) throw e;
      throw claudeError(e);
    }
  }

  const { baseSystem, questionDetails, freshness } = splitSystemDetails(system);
  const anchoredPrefix = baseSystem;
  const lastUserMessage = [...(messages || [])].reverse().find((m) => m?.role === 'user')?.content ?? '';

  let result;
  try {
    result = await engine.prompt({
      provider: 'claude-code',
      sessionKey,
      anchoredPrefix,
      lastTurnId: req?.lastTurnId,
      turnId: req?.id,
      bin,
      args,
      cwd: workDir,
      env: childEnv,
      shell: false,
      clientInfo: CLIENT_INFO,
      initializeParams: claudeAcpInitializeParams,
      validateInit: verifyClaudeAcpLockdown,
      buildSessionParams: () => claudeAcpSessionParams({
        anchoredPrefix,
        webSearch: sessionWebSearch,
        cwd: workDir,
        mcpServers: opts?.mcpServers || [],
      }),
      buildPrompt({ isNewSession, state }) {
        if (isNewSession) {
          state.sentDetails = questionDetails ? [questionDetails] : [];
          state.lastFreshness = freshness || null;
          return [freshness, questionDetails, flattenPrompt(null, messages)].filter(Boolean).join('\n\n');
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
      model: c.model,
      effort: c.effort,
      webSearch,
      allowTool: opts?.allowTool || null,
      allowedMcpTools: opts?.allowedMcpTools || null,
      onMcpMessage: opts?.onMcpMessage || null,
      mcpServers: opts?.mcpServers || [],
      inputMode: 'exclusive',
      recycleOnCancel: false,
      timeoutMs: cfg.timeoutMs,
      inactivityTimeoutMs: opts?.inactivityTimeoutMs ?? cfg.timeoutMs,
      shouldResetOnError: isClaudeAuthError,
      onUpdate: opts?.onUpdate || null,
    });
  } catch (e) {
    if (e?.code === 'ACP_SPAWN_ERROR' || e?.code === 'CLAUDE_ACP_LOCKDOWN_FAILED') {
      opts?.log?.(`Claude ACP unavailable (${e.message}); falling back to claude CLI.`);
      return claudeCodeLegacy(cfg, system, messages, { canSearch: webSearch, cwd: workDir });
    }
    if (e?.code === 'ACP_TIMEOUT' || e?.code === 'ACP_CANCELLED') throw e;
    if (e?.message === t('refused')) throw e;
    throw claudeError(e);
  }

  let text = String(result.text || '');
  const telemetry = {
    attempt: 1,
    effort: result.effort ?? c.effort ?? null,
    protocolGen: result.protocolGen || null,
    sessionId: result.sessionId || null,
    webSearchEnabled: webSearch,
    session: {
      isNew: Boolean(result.isNewSession),
      reused: Boolean(result.reusedSession),
      resumed: Boolean(result.resumedSession),
      turnIndex: result.turnCount ?? null,
      compactionSource: result.compactionSource || null,
    },
    context: {
      mode: 'legacy',
      sentSections: Array.isArray(opts.sentSections) ? [...opts.sentSections] : [],
      changedSections: [],
      anchoredPrefixChars: anchoredPrefix.length,
      userPayloadChars: null,
      almanacTopics: null,
      memoryIncluded: false,
      historyTurns: Array.isArray(req?.history) ? req.history.length : 0,
    },
    tools: result.toolTelemetry || null,
  };
  const withResultTelemetry = (e) => {
    e.usageTelemetry = {
      usage: result.usage || null,
      rawUsage: result.rawUsage ?? null,
      contextUsage: result.contextUsage || null,
      resolvedModel: result.model || null,
      effort: telemetry.effort,
      protocolGen: telemetry.protocolGen,
      sessionId: telemetry.sessionId,
      webSearchEnabled: webSearch,
      isNewSession: telemetry.session.isNew,
      reusedSession: telemetry.session.reused,
      resumedSession: telemetry.session.resumed,
      turnIndex: telemetry.session.turnIndex,
      compactionSource: telemetry.session.compactionSource,
      context: telemetry.context,
      tools: telemetry.tools,
      replyChars: text.length,
    };
    return e;
  };
  if (result.stopReason === 'refusal' && !text.trim()) {
    throw withResultTelemetry(err('refused'));
  }
  if (result.stopReason === 'max_tokens' && text.trim()) {
    text += ' [...]';
  }
  if (!text.trim()) {
    throw withResultTelemetry(err('claudeNoAnswer'));
  }
  const label = catalog.label('claude-code', result.model || c.model);
  return {
    text,
    model: label ? `${label} · ${t('yourSubscription')}` : t('yourClaudeSubscription'),
    resolvedModel: result.model || null,
    usage: result.usage,
    rawUsage: result.rawUsage ?? null,
    contextUsage: result.contextUsage || null,
    telemetry,
  };
}
