// Low-level Agent Client Protocol (ACP) stdio JSON-RPC 2.0 transport,
// dual v1/v2 configOption helpers, usage normalization, and fail-closed
// tool permission gating.
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { spawnArgs } from '../claude-code.js';
import { WOW_MCP_ALLOWED_TOOLS, WOW_MCP_SERVER_NAME } from '../context/wow-mcp.js';
import { shellQuote } from '../providers/legacy/codex.js';
import { err } from '../i18n.js';

export { WOW_MCP_ALLOWED_TOOLS, WOW_MCP_SERVER_NAME };

const isWin = process.platform === 'win32';

function appendBounded(buf, chunk, max) {
  const next = buf + chunk;
  return next.length > max ? next.slice(-max) : next;
}

function killProcessTree(pid) {
  if (!isWin || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => resolve());
  });
}

// Terminates a spawned CLI child process (and its process tree on Windows).
export function killChild(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  if (isWin) return killProcessTree(child.pid);
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once('close', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      finish();
    }, 1500);
    killTimer.unref?.();
  });
}

// Closes stdin so an ACP stdio server can exit cleanly, escalating to killChild after graceMs.
export function closeChild(child, graceMs = 1000) {
  if (!child) return Promise.resolve();
  try { child.stdin?.end(); } catch { /* ignore */ }
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('close', onClose);
      killChild(child).then(resolve, resolve);
    }, graceMs);
    timer.unref?.();
    child.once('close', onClose);
  });
}

export function extractChunkText(content) {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  return '';
}

const RAW_USAGE_KEYS = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens',
  'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'thinking_tokens',
  'cacheReadInputTokens', 'cacheCreationInputTokens',
];

// Normalizes ACP PromptResponse usage (camelCase) or legacy CLI usage (snake_case)
// into { input, cached, output }. Context-window `usage_update` payloads
// (`{ used, size }`) intentionally return null so they never clobber turn token counts.
export function acpUsage(u, { inputMode = 'auto' } = {}) {
  if (!u || typeof u !== 'object') return null;
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  const hasRaw = RAW_USAGE_KEYS.some((k) => u[k] !== undefined && u[k] !== null);
  if (!hasRaw) {
    if (u.input !== undefined || u.output !== undefined || u.cached !== undefined) {
      return { input: n(u.input), cached: n(u.cached), output: n(u.output) };
    }
    return null;
  }
  const rawInput = n(u.inputTokens ?? u.input_tokens);
  const cached = n(u.cachedReadTokens ?? u.cache_read_tokens ?? u.cacheReadInputTokens);
  const cachedWrite = n(u.cachedWriteTokens ?? u.cache_write_tokens ?? u.cacheCreationInputTokens);
  const rawOutput = n(u.outputTokens ?? u.output_tokens);
  const thought = n(u.thoughtTokens ?? u.thinking_tokens);
  const output = Math.max(rawOutput, thought);
  const total = n(u.totalTokens ?? u.total_tokens);

  const exclusiveInput = rawInput + cached + cachedWrite;
  let input = rawInput;
  if (cached > 0 || cachedWrite > 0) {
    if (total > 0) {
      const distExcl = Math.min(
        Math.abs(total - (exclusiveInput + rawOutput)),
        Math.abs(total - (exclusiveInput + output)),
        Math.abs(total - (exclusiveInput + rawOutput + thought)),
      );
      const distIncl = Math.min(
        Math.abs(total - (rawInput + rawOutput)),
        Math.abs(total - (rawInput + output)),
        Math.abs(total - (rawInput + rawOutput + thought)),
      );
      if (distExcl < distIncl) {
        input = exclusiveInput;
      } else if (distIncl < distExcl) {
        input = rawInput;
      } else if (inputMode === 'exclusive' || cached > rawInput || cachedWrite > 0) {
        input = exclusiveInput;
      }
    } else if (inputMode === 'exclusive' || cached > rawInput || cachedWrite > 0) {
      input = exclusiveInput;
    }
  }
  return { input, cached, output };
}

// Normalizes ACP `usage_update` context occupancy (`{ used, size, cost }`).
export function acpContextUsage(u) {
  if (!u || typeof u !== 'object') return null;
  if (typeof u.used !== 'number' || !Number.isFinite(u.used) || u.used < 0) return null;
  if (typeof u.size !== 'number' || !Number.isFinite(u.size) || u.size <= 0) return null;
  return {
    used: Math.round(u.used),
    size: Math.round(u.size),
    ...(u.cost !== undefined ? { cost: u.cost } : {}),
  };
}

// ACP v2 uses `configId`; v1 uses `id`.
export function configOptionId(opt) {
  if (!opt || typeof opt !== 'object') return null;
  if (typeof opt.configId === 'string' && opt.configId) return opt.configId;
  if (typeof opt.id === 'string' && opt.id) return opt.id;
  return null;
}

// Flattens flat or grouped ACP SessionConfigSelectOptions into [{ value, name, ... }].
export function flattenConfigOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.options)) {
      out.push(...flattenConfigOptions(item.options));
    } else if (typeof item.value === 'string' && item.value.trim()) {
      out.push(item);
    }
  }
  return out;
}

// Finds a SessionConfigOption by semantic category, falling back to conventional v1/v2 IDs.
export function findConfigOption(configOptions, category) {
  if (!Array.isArray(configOptions)) return null;
  const byCategory = configOptions.find((o) => o && o.category === category);
  if (byCategory) return byCategory;
  if (category === 'model') {
    return configOptions.find((o) => configOptionId(o) === 'model') || null;
  }
  if (category === 'thought_level') {
    return configOptions.find((o) => {
      const oid = configOptionId(o);
      return Boolean(oid && /^(?:thought_level|thinking_level|reasoning_effort|effort)$/i.test(oid));
    }) || null;
  }
  return configOptions.find((o) => configOptionId(o) === category) || null;
}

// Builds `session/set_config_option` params for ACP v1 (`{ sessionId, configId, value }`)
// or ACP v2 (`{ sessionId, configId, type: 'id', value }`).
export function setConfigOptionParams(protocolGen, sessionId, optOrId, value) {
  const configId = typeof optOrId === 'string' ? optOrId : configOptionId(optOrId);
  return protocolGen === 'v2'
    ? { sessionId, configId, type: 'id', value }
    : { sessionId, configId, value };
}

export function pickFallbackEffort(available, currentEffort) {
  const list = (Array.isArray(available) ? available : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return null;
  if (String(currentEffort || '').toLowerCase() === 'low' && list.includes('medium')) return 'medium';
  if (list.includes('low')) return 'low';
  if (list.includes('medium')) return 'medium';
  return list[0];
}

function isPrivateIpv4Parts(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const nums = ipv4.slice(1).map(Number);
    if (nums.some((n) => n < 0 || n > 255)) return true;
    return isPrivateIpv4Parts(nums[0], nums[1]);
  }

  // IPv6 loopback / unspecified / unique-local (fc00::/7) / link-local (fe80::/10) / IPv4-mapped.
  if (host === '::' || host === '::1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  const v4MappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(host);
  if (v4MappedDotted) {
    const nums = v4MappedDotted.slice(1).map(Number);
    return isPrivateIpv4Parts(nums[0], nums[1]);
  }
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    return isPrivateIpv4Parts((hi >> 8) & 0xff, hi & 0xff);
  }
  return false;
}

// Rejects non-HTTP(S) schemes and loopback / private / link-local hosts to prevent SSRF.
export function isPublicHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let u;
  try { u = new URL(raw.trim()); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (!u.hostname || isPrivateHost(u.hostname)) return false;
  return true;
}

const DISALLOWED_TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'execute', 'switch_mode']);
const DANGEROUS_NAME_RE = /browser|execute_url|command|bash|shell|terminal|read_file|write_file|edit_file|delete|patch|grep|glob|find|list_dir|mcp|subagent|skill|notebook|computer_use/i;
const DANGEROUS_TITLE_RE = /\b(?:open\s+browser|browser\s+subagent|execute_url|run\s+command|bash|shell|terminal|read\s+file|write\s+file|edit\s+file|delete\s+file|grep|files?\s+named|list\s+dir|mcp\s+tool|subagent|notebook)\b/i;
const DANGEROUS_INPUT_KEY_RE = /^(?:path|filepath|file_path|targetfile|target_file|directory|directorypath|directory_path|searchpath|search_path|searchdirectory|search_directory|cwd|workdir|command|commandline|command_line|cmd|script|code|content|patch|diff)$/i;
const URL_KEY_RE = /^(?:(?:target_?)?url|uri|href|urls)$/i;
const URL_IN_TITLE_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const WEB_LOOKUP_TOOL_NAMES = new Set([
  'search_web', 'web_search', 'websearch',
  'read_url', 'read_url_content', 'read_url_web_content',
  'fetch_url', 'fetch_web_page', 'web_fetch', 'webfetch',
]);

function extractUrlsFromInput(rawInput) {
  const urls = [];
  for (const [k, v] of Object.entries(rawInput)) {
    if (!URL_KEY_RE.test(k)) continue;
    if (typeof v === 'string' && v.trim()) urls.push(v);
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim()) urls.push(item);
      }
    }
  }
  return urls;
}

function hasUnsafeToolSignals(toolCall) {
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  if (DISALLOWED_TOOL_KINDS.has(kind)) return true;
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) return true;
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? toolCall.rawInput
    : null;
  if (rawInput) {
    for (const k of Object.keys(rawInput)) {
      if (DANGEROUS_INPUT_KEY_RE.test(k)) return true;
    }
    for (const u of extractUrlsFromInput(rawInput)) {
      if (!isPublicHttpUrl(u)) return true;
    }
  }
  const title = String(toolCall.title || '').trim();
  const titleUrls = title.match(URL_IN_TITLE_RE) || [];
  for (const u of titleUrls) {
    if (!isPublicHttpUrl(u)) return true;
  }
  return false;
}

// Fail-closed check: only permits read-only web search and public HTTP(S) URL fetching.
export function isWebLookupTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (hasUnsafeToolSignals(toolCall)) return false;

  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  const rawName = String(toolCall.name || '').replace(/^[a-z0-9_.-]+:/i, '').trim().toLowerCase();
  const title = String(toolCall.title || '').trim();
  if (DANGEROUS_NAME_RE.test(rawName) || DANGEROUS_TITLE_RE.test(title)) return false;

  if (WEB_LOOKUP_TOOL_NAMES.has(rawName)) return true;
  if (kind === 'fetch') return true;
  if (kind === 'search') {
    if (/\b(?:web\s*search|search(?:ing)?\s+(?:the\s+)?web)\b/i.test(title)) return true;
    const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
      ? toolCall.rawInput
      : null;
    const query = rawInput && (typeof rawInput.query === 'string' ? rawInput.query : typeof rawInput.Query === 'string' ? rawInput.Query : '');
    const hasLocalSearchKey = rawInput && Object.keys(rawInput).some((k) => /^(?:pattern|glob|includes)$/i.test(k));
    if (query.trim() && !hasLocalSearchKey && !/\b(?:grep|files?|codebase|workspace|directory|folder|symbol|definition)\b/i.test(title)) {
      return true;
    }
    return false;
  }
  if (!kind || kind === 'other') {
    return /^(?:read\s+url|fetch\s+url|fetch\s+web|web\s*search|search(?:ing)?\s+(?:the\s+)?web)\b/i.test(title);
  }
  return false;
}

const DANGEROUS_MCP_SUBTOOL_RE = /browser|execute_url|command|bash|shell|terminal|read_file|write_file|edit_file|delete|patch|grep|glob|find|list_dir|subagent|skill|notebook|computer_use/i;
const DANGEROUS_MCP_TITLE_RE = /\b(?:open\s+browser|browser\s+subagent|execute_url|run\s+command|bash|shell|terminal|read\s+file|write\s+file|edit\s+file|delete\s+file|grep|files?\s+named|list\s+dir|subagent|notebook)\b/i;
const SESSION_HASH_SUFFIX_RE = /^[0-9a-f]{8}$/;

function matchesAllowedMcpServer(serverName, expectedServer) {
  if (!serverName || !expectedServer) return false;
  if (serverName === expectedServer) return true;
  if (serverName.startsWith(`${expectedServer}_`)) {
    return SESSION_HASH_SUFFIX_RE.test(serverName.slice(expectedServer.length + 1));
  }
  return false;
}

// Extracts normalized { fullName, serverName, toolName } from an ACP toolCall,
// supporting direct MCP tool names (`mcp__srv__tool`, `srv/tool`, `srv:tool`)
// as well as Antigravity's lazy `call_mcp_tool` wrapper (`rawInput.ServerName`/`ToolName`).
export function extractMcpToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return { fullName: '', serverName: '', toolName: '' };
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? toolCall.rawInput
    : null;
  const fullName = String(toolCall.name || toolCall.toolName || '').trim().toLowerCase();
  const explicitServer = String(
    toolCall.serverName || toolCall.server || toolCall._meta?.mcpServer
    || rawInput?.ServerName || rawInput?.serverName || rawInput?.server || '',
  ).trim().toLowerCase();

  if (!fullName || fullName === 'call_mcp_tool') {
    const wrappedTool = String(rawInput?.ToolName || rawInput?.toolName || rawInput?.tool || '').trim().toLowerCase();
    if (explicitServer || wrappedTool) {
      return {
        fullName: explicitServer && wrappedTool ? `${explicitServer}/${wrappedTool}` : wrappedTool,
        serverName: explicitServer,
        toolName: wrappedTool,
      };
    }
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
    const title = String(toolCall.title || '').trim();
    if ((!kind || kind === 'other') && title) {
      const m = /\b([a-z0-9][a-z0-9_.-]{2,})[/:]([a-z0-9][a-z0-9_.-]*)\b/i.exec(title);
      if (m) {
        const srv = m[1].toLowerCase();
        const tl = m[2].toLowerCase();
        return { fullName: `${srv}/${tl}`, serverName: srv, toolName: tl };
      }
    }
    return { fullName: '', serverName: explicitServer, toolName: '' };
  }

  // Parse `server/tool` or `server:tool` or `mcp__server__tool`.
  const slashOrColon = /^([a-z0-9][a-z0-9_.-]*)[/:]([a-z0-9][a-z0-9_.-]*)$/.exec(fullName);
  if (slashOrColon) {
    return { fullName, serverName: slashOrColon[1], toolName: slashOrColon[2] };
  }
  const doubleUnder = /^mcp__([a-z0-9][a-z0-9_.-]*?)__([a-z0-9][a-z0-9_.-]*)$/.exec(fullName);
  if (doubleUnder) {
    return { fullName, serverName: doubleUnder[1], toolName: doubleUnder[2] };
  }
  return { fullName, serverName: explicitServer, toolName: fullName };
}

// Fail-closed allowlist check for explicit companion MCP tools (e.g. Track 3 WoW MCP).
export function isAllowedMcpTool(toolCall, allowedMcpTools) {
  if (!allowedMcpTools || !toolCall || typeof toolCall !== 'object') return false;
  if (typeof allowedMcpTools === 'function') return Boolean(allowedMcpTools(toolCall));
  // agy 1.6 labels its `call_mcp_tool` wrapper `kind: "execute"` (live #45 capture). Waive only
  // that kind check; the wrapped server/tool must still match the allowlist below.
  const isMcpWrapper = String(toolCall.name || '').trim().toLowerCase() === 'call_mcp_tool'
    && String(toolCall.kind || '').trim().toLowerCase() === 'execute';
  if (hasUnsafeToolSignals(isMcpWrapper ? { ...toolCall, kind: 'other' } : toolCall)) return false;

  const title = String(toolCall.title || '').trim();
  if (DANGEROUS_MCP_TITLE_RE.test(title)) return false;

  const { fullName, serverName, toolName } = extractMcpToolCall(toolCall);
  if (!fullName && !toolName) return false;

  const list = allowedMcpTools instanceof Set ? [...allowedMcpTools] : Array.isArray(allowedMcpTools) ? allowedMcpTools : [];
  for (const entry of list) {
    const allowed = String(entry || '').trim().toLowerCase();
    if (!allowed) continue;
    if (allowed === fullName) {
      if (DANGEROUS_MCP_SUBTOOL_RE.test(fullName)) return false;
      return true;
    }
    if (allowed.endsWith(':*') || allowed.endsWith('__*') || allowed.endsWith('_*') || allowed.endsWith('/*')) {
      const prefix = allowed.slice(0, -1);
      if (prefix.length < 4) continue;
      if (fullName.startsWith(prefix)) {
        const sub = fullName.slice(prefix.length);
        if (!sub || DANGEROUS_MCP_SUBTOOL_RE.test(sub)) return false;
        return true;
      }
      const serverFromPrefix = prefix.replace(/^mcp_+/, '').replace(/(?:__+|[:_/]+)$/, '');
      if (serverFromPrefix && serverName && toolName && matchesAllowedMcpServer(serverName, serverFromPrefix)) {
        if (!DANGEROUS_MCP_SUBTOOL_RE.test(toolName)) {
          return true;
        }
      }
      // Also handle `mcp_<server>_<8hex>_<tool>` single-underscore form.
      if (serverFromPrefix && fullName.startsWith(`mcp_${serverFromPrefix}_`)) {
        const rest = fullName.slice(`mcp_${serverFromPrefix}_`.length);
        const hashMatch = /^([0-9a-f]{8})_(.+)$/.exec(rest);
        if (hashMatch && hashMatch[2] && !DANGEROUS_MCP_SUBTOOL_RE.test(hashMatch[2])) {
          return true;
        }
      }
    }
  }
  return false;
}

// The Turn Tool Policy decision (#51), shared by every place a turn's tool call
// is checked: `session/request_permission` (providers that send it) and the WoW
// MCP server's `tools/call` dispatch (every provider). A caller-supplied
// `allowTool` overrides the web / MCP rules entirely. It must accept both the
// provider's own tool-call shape (e.g. Antigravity's `call_mcp_tool` wrapper)
// and the canonical `{ name: "mcp__<server>__<tool>", kind: "other" }` shape the
// WoW MCP server checks; `extractMcpToolCall` reads both.
export function isToolCallPermitted(toolCall, { allowWeb = false, allowTool = null, allowedMcpTools = null } = {}) {
  if (typeof allowTool === 'function') return Boolean(allowTool(toolCall));
  return Boolean((allowWeb && isWebLookupTool(toolCall)) || isAllowedMcpTool(toolCall, allowedMcpTools));
}

// Builds a RequestPermissionResponse selecting allow_once or reject_once safely.
export function acpPermissionResponse(params, policy = {}) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const permitted = isToolCallPermitted(params?.toolCall, policy || {});

  const pick = (primaryKind, secondaryKind, idPattern) => (
    options.find((o) => o && o.kind === primaryKind && typeof o.optionId === 'string')
    || options.find((o) => o && o.kind === secondaryKind && typeof o.optionId === 'string')
    || options.find((o) => o && typeof o.optionId === 'string' && idPattern.test(o.optionId))
  );

  const chosen = permitted
    ? pick('allow_once', 'allow_always', /allow/i)
    : pick('reject_once', 'reject_always', /reject|deny/i);

  if (chosen) {
    return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

// Spawns an ACP stdio subprocess and speaks line-delimited JSON-RPC 2.0 over stdin/stdout.
export function createAcpClient({
  bin,
  args = [],
  cwd = os.tmpdir(),
  env = process.env,
  shell: explicitShell,
  timeoutMs = 180000,
  onNotification = () => {},
  onRequest = null,
  onTimeout = null,
  onClose = null,
  onActivity = null,
  onStderr = null,
} = {}) {
  const resolved = explicitShell !== undefined
    ? { file: bin, shell: Boolean(explicitShell) }
    : spawnArgs(bin);
  const finalArgs = resolved.shell ? shellQuote(args) : args;
  const child = spawn(resolved.file, finalArgs, {
    cwd,
    shell: resolved.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  child.stdin.on('error', () => {});

  let nextId = 1;
  let closed = false;
  let closeNotified = false;
  let stdoutTail = '';
  let stdoutNonJson = '';
  let stderrBuf = '';
  const pending = new Map();

  const notifyClosed = () => {
    if (closeNotified) return;
    closeNotified = true;
    try { onClose?.(); } catch { /* ignore */ }
  };

  const clearTimer = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  const clearPendingTimer = (entry) => {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const rejectAllPending = (error) => {
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
      entry.reject(error);
    }
    pending.clear();
  };

  const writeJson = (payload) => {
    if (closed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const getDiagnostics = () => [stderrBuf.trim(), stdoutNonJson.trim()].filter(Boolean).join('\n');

  let deadlineTimer = null;
  if (timeoutMs > 0) {
    deadlineTimer = setTimeout(() => {
      if (closed) return;
      try { onTimeout?.(); } catch { /* ignore */ }
      closed = true;
      const e = err('tooSlow', { bin });
      e.code = 'ACP_TIMEOUT';
      rejectAllPending(e);
      notifyClosed();
      killChild(child).catch(() => {});
    }, timeoutMs);
    deadlineTimer.unref?.();
  }

  const handleServerRequest = (msg) => {
    const id = msg.id;
    if (typeof onRequest !== 'function') {
      writeJson({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    Promise.resolve()
      .then(() => onRequest(msg.method, msg.params))
      .then((result) => {
        writeJson({ jsonrpc: '2.0', id, result: result === undefined ? {} : result });
      })
      .catch((e) => {
        writeJson({
          jsonrpc: '2.0',
          id,
          error: {
            code: typeof e?.rpcCode === 'number' ? e.rpcCode : -32601,
            message: e?.message || 'Method not found',
          },
        });
      });
  };

  const handleStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('{')) {
      let msg;
      try { msg = JSON.parse(trimmed); } catch { msg = null; }
      if (msg && typeof msg === 'object') {
        try { onActivity?.(msg); } catch { /* ignore */ }
        if (msg.id !== undefined && typeof msg.method === 'string') {
          handleServerRequest(msg);
          return;
        }
        if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
          const waiter = pending.get(msg.id);
          if (!waiter) return;
          pending.delete(msg.id);
          clearPendingTimer(waiter);
          if (msg.error) {
            const e = new Error(String(msg.error.message || 'ACP error'));
            e.code = msg.error.code;
            e.data = msg.error.data;
            e.rpcError = true;
            waiter.reject(e);
          } else {
            waiter.resolve(msg.result);
          }
          return;
        }
        if (typeof msg.method === 'string') {
          try { onNotification(msg.method, msg.params); } catch { /* ignore */ }
          return;
        }
      }
    }
    stdoutNonJson = appendBounded(stdoutNonJson, `${trimmed}\n`, 4096);
  };

  child.stdout.on('data', (chunk) => {
    const combined = stdoutTail + String(chunk);
    const lines = combined.split(/\r?\n/);
    stdoutTail = lines.pop() ?? '';
    for (const line of lines) handleStdoutLine(line);
  });

  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    stderrBuf = appendBounded(stderrBuf, text, 8192);
    try { onStderr?.(text); } catch { /* ignore */ }
  });

  child.once('error', (spawnErr) => {
    closed = true;
    clearTimer();
    const e = err('cannotRun', { bin, error: spawnErr.message });
    e.code = 'ACP_SPAWN_ERROR';
    rejectAllPending(e);
    notifyClosed();
  });

  child.once('close', (code) => {
    if (stdoutTail) {
      handleStdoutLine(stdoutTail);
      stdoutTail = '';
    }
    closed = true;
    clearTimer();
    if (pending.size > 0) {
      const diag = getDiagnostics();
      const e = new Error(diag || `${path.basename(bin)} exited with code ${code ?? 1}`);
      e.code = 'ACP_CLOSED';
      e.exitCode = code;
      rejectAllPending(e);
    }
    notifyClosed();
  });

  return {
    child,
    getDiagnostics,
    isClosed: () => closed,
    notify(method, params) {
      return writeJson({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    },
    request(method, params, { timeoutMs: reqTimeoutMs = 0, onTimeout: onReqTimeout = null } = {}) {
      if (closed) {
        return Promise.reject(new Error(getDiagnostics() || 'ACP connection closed'));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null };
        if (reqTimeoutMs > 0) {
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            try { onReqTimeout?.(); } catch { /* ignore */ }
            const e = err('tooSlow', { bin });
            e.code = 'ACP_TIMEOUT';
            reject(e);
          }, reqTimeoutMs);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        if (!writeJson({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })) {
          pending.delete(id);
          clearPendingTimer(entry);
          reject(new Error(getDiagnostics() || 'Failed to write ACP request'));
        }
      });
    },
    close(graceMs = 1000) {
      closed = true;
      clearTimer();
      rejectAllPending(new Error('ACP connection closed'));
      notifyClosed();
      return closeChild(child, graceMs);
    },
    kill() {
      closed = true;
      clearTimer();
      rejectAllPending(new Error('ACP connection closed'));
      notifyClosed();
      return killChild(child);
    },
  };
}
