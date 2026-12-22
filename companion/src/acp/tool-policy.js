// The Turn Tool Policy (#51, #87): what a tool call is, whether a turn may make it, and the log
// of refusals. Everything that reads an agent's tool calls identifies them here, so the
// permission checks, the Token Usage Ledger and the Activity Cues agree on what each call is.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';

export const WOW_MCP_SERVER_NAME = 'forever_ai_companion_wow';

// The name the WoW MCP server's own tools go by, whatever name the agent used.
export const wowMcpToolName = (tool) => `mcp__${WOW_MCP_SERVER_NAME}__${tool}`;

const WEB_SEARCH_TOOL_NAMES = ['search_web', 'web_search', 'websearch'];
const WEB_FETCH_TOOL_NAMES = [
  'read_url', 'read_url_content', 'read_url_web_content',
  'fetch_url', 'fetch_web_page', 'web_fetch', 'webfetch',
];
export const WEB_TOOL_NAMES = Object.freeze([...WEB_SEARCH_TOOL_NAMES, ...WEB_FETCH_TOOL_NAMES]);

// --- Identity ----------------------------------------------------------------

const MCP_WRAPPER_NAME = 'call_mcp_tool';
// Antigravity adds `_<8 hex>` to a server's name for each session.
const WOW_SERVER = `${WOW_MCP_SERVER_NAME}(?:_[0-9a-f]{8})?`;
const WOW_SERVER_RE = new RegExp(`^${WOW_SERVER}$`);
const WOW_TOOL_NAME_RE = new RegExp(`^(?:mcp__${WOW_SERVER}__|mcp_${WOW_SERVER}_|${WOW_MCP_SERVER_NAME}[:/])(.*)$`);
const NAMESPACED_RE = /^([a-z0-9][a-z0-9_.-]*)([/:])([a-z0-9][a-z0-9_.-]*)$/;
const MCP_NAME_RE = /^mcp__([a-z0-9][a-z0-9_.-]*?)__([a-z0-9][a-z0-9_.-]*)$/;
const TITLE_TOOL_RE = /\b([a-z0-9][a-z0-9_.-]{2,})[/:]([a-z0-9][a-z0-9_.-]*)\b/;
const TITLE_MCP_NAME_RE = /\bmcp__([a-z0-9][a-z0-9_.-]*?)__([a-z0-9][a-z0-9_.-]*)/;
const MEMORY_WRITE_RE = /(?:^|[_:/])(?:save_memory|forget_memory)$/;

// Names that act on the computer or start another agent, so never a web lookup or a tool of ours.
const UNSAFE_TOOL_WORDS = 'browser|execute_url|command|bash|shell|terminal|read_file|write_file|edit_file|delete|patch|grep|glob|find|list_dir|subagent|skill|notebook|computer_use';
const UNSAFE_TOOL_RE = new RegExp(UNSAFE_TOOL_WORDS);
const NOT_WEB_TOOL_RE = new RegExp(`${UNSAFE_TOOL_WORDS}|mcp`);
const LOCAL_SEARCH_TITLE_RE = /\b(?:grep|files?|codebase|workspace|directory|folder|symbol|definition)\b/;
const LOCAL_SEARCH_KEY_RE = /^(?:pattern|glob|includes)$/i;
const UNSAFE_INPUT_KEY_RE = /^(?:path|filepath|file_path|targetfile|target_file|directory|directorypath|directory_path|searchpath|search_path|searchdirectory|search_directory|cwd|workdir|command|commandline|command_line|cmd|script|code|content|patch|diff)$/i;
const WEB_SEARCH_TITLE_RE = /\b(?:web\s*search|search(?:ing)?\s+(?:the\s+)?web)\b/;
const WEB_FETCH_TITLE_RE = /\b(?:read\s+url|fetch\s+url|fetch\s+web|reading\s+page|web\s*fetch)\b/;
// The titles that are proof enough of a web lookup to permit one.
const CLEAR_WEB_TITLE_RE = /^(?:read\s+url|fetch\s+url|fetch\s+web|web\s*search|search(?:ing)?\s+(?:the\s+)?web)\b/;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// A field an agent should have sent as text. Anything else becomes a value no rule matches.
const MALFORMED = '[malformed]';
const text = (v) => {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v.trim() : MALFORMED;
};
const lower = (v) => text(v).toLowerCase();
const firstText = (...values) => values.map(lower).find(Boolean) || '';

// The call's input as an object, or null when it has one that cannot be read.
function readInput(raw) {
  if (isObject(raw)) return raw;
  if (raw === undefined || raw === null || raw === '') return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
const parseInput = (raw) => readInput(raw) || {};

// `{ server, tool }` from the call's name, its `call_mcp_tool` input or its title; `server` is ''
// when nothing names one. `weak` marks a guess good enough to describe a call, not to permit it.
// `unlessWeb` marks a server that only counts when the call is not plainly a web lookup.
function readMcpTarget(call, input) {
  const name = firstText(call.name, call.toolName);
  const namedServer = firstText(call.serverName, call.server, isObject(call._meta) ? call._meta.mcpServer : null);
  const inputServer = firstText(input.ServerName, input.serverName, input.server);
  const explicitServer = namedServer || inputServer;

  if (name && name !== MCP_WRAPPER_NAME) {
    const ours = WOW_TOOL_NAME_RE.exec(name);
    if (ours) return { server: WOW_MCP_SERVER_NAME, tool: ours[1] };
    const mcp = MCP_NAME_RE.exec(name);
    if (mcp) return { server: mcp[1], tool: mcp[2] };
    const spaced = NAMESPACED_RE.exec(name);
    // An agent may write one of its own tools as `namespace:tool`.
    if (spaced) return { server: spaced[1], tool: spaced[3], unlessWeb: spaced[2] === ':' };
    // A web tool can have an input that happens to be called `server`.
    return { server: explicitServer, tool: name, unlessWeb: !namedServer };
  }

  const wrapped = firstText(input.ToolName, input.toolName, input.tool);
  if (explicitServer || wrapped) {
    const ours = !explicitServer || WOW_SERVER_RE.test(explicitServer) ? WOW_TOOL_NAME_RE.exec(wrapped) : null;
    return {
      server: ours ? WOW_MCP_SERVER_NAME : explicitServer,
      tool: ours ? ours[1] : wrapped,
      unlessWeb: !namedServer && !wrapped,
      ...(wrapped ? { args: parseInput(input.Arguments ?? input.arguments) } : {}),
    };
  }

  const title = lower(call.title);
  const inTitle = TITLE_TOOL_RE.exec(title);
  // `https://host/path` in a title looks like `server/tool`; only our own server counts.
  if (inTitle && WOW_SERVER_RE.test(inTitle[1])) {
    const kind = lower(call.kind);
    const inUrl = /\/\/\S*$/.test(title.slice(0, inTitle.index));
    const plain = !kind || kind === 'other';
    if (!inUrl && (plain || name || inTitle.index === 0)) {
      return { server: WOW_MCP_SERVER_NAME, tool: inTitle[2], weak: !plain, unlessWeb: !plain };
    }
  }
  const nameInTitle = TITLE_MCP_NAME_RE.exec(title);
  if (nameInTitle) return { server: nameInTitle[1], tool: nameInTitle[2], weak: true, unlessWeb: true };
  return { server: '', tool: '' };
}

// Whether the call looks up the web, judged by its name, then its kind, then its title.
function readWebLookup(call, input) {
  const name = firstText(call.name, call.toolName).replace(/^[a-z0-9_.-]+:/, '').trim();
  if (NOT_WEB_TOOL_RE.test(name)) return null;
  const isSearch = WEB_SEARCH_TOOL_NAMES.includes(name);
  if (!isSearch && !WEB_FETCH_TOOL_NAMES.includes(name)) return readUnnamedWebLookup(call, input, name);
  // `toolName` is not an ACP field: it needs something else to back it up.
  const backed = text(call.name) || readUnnamedWebLookup(call, input, name)?.weak === false;
  return { category: isSearch ? 'web_search' : 'web_fetch', weak: !backed };
}

function readUnnamedWebLookup(call, input, name) {
  const title = lower(call.title);
  const kind = lower(call.kind);
  if (kind === 'fetch') return { category: 'web_fetch', weak: false };
  if (kind === 'search') {
    if (WEB_SEARCH_TITLE_RE.test(title)) return { category: 'web_search', weak: false };
    const hasQuery = [input.query, input.Query].some((q) => typeof q === 'string' && q.trim());
    const isLocal = LOCAL_SEARCH_TITLE_RE.test(title)
      || Object.keys(input).some((k) => LOCAL_SEARCH_KEY_RE.test(k) || UNSAFE_INPUT_KEY_RE.test(k));
    return hasQuery && !isLocal ? { category: 'web_search', weak: false } : null;
  }
  if (kind && kind !== 'other') return null;
  const clear = CLEAR_WEB_TITLE_RE.test(title);
  if (!clear && name) return null;
  if (WEB_SEARCH_TITLE_RE.test(title)) return { category: 'web_search', weak: !clear };
  if (WEB_FETCH_TITLE_RE.test(title)) return { category: 'web_fetch', weak: !clear };
  return null;
}

/**
 * What a raw tool call is, in any shape an agent sends it. Never throws. Says nothing about
 * whether the call is allowed: a fetch of a private address is still a web fetch.
 *
 * @returns {{
 *   category: 'wow_mcp' | 'other_mcp' | 'web_search' | 'web_fetch' | 'other',
 *   server: string,          // the MCP server, '' when the call names none
 *   tool: string,            // the short tool name, '' when unknown
 *   args: object,            // the tool's own arguments, out of any wrapper
 *   writesMemory: boolean,   // writes Companion Memory
 *   weak: boolean,           // a guess: fine to describe the call by, not to permit it
 * }}
 */
export function identifyToolCall(toolCall) {
  const call = isObject(toolCall) ? toolCall : {};
  const input = parseInput(call.rawInput);
  const target = readMcpTarget(call, input);
  const identity = {
    category: 'other',
    server: target.server,
    tool: target.tool,
    args: target.args || input,
    writesMemory: MEMORY_WRITE_RE.test(target.tool),
    weak: Boolean(target.weak),
  };
  const ours = WOW_SERVER_RE.test(target.server);
  const isMcp = Boolean(target.server) || lower(call.name) === MCP_WRAPPER_NAME;
  const web = !isMcp || (target.unlessWeb && !ours) || (ours && target.weak) ? readWebLookup(call, input) : null;
  if (web && (!isMcp || !web.weak)) {
    return { ...identity, category: web.category, server: '', tool: target.weak ? '' : target.tool, args: input, weak: web.weak };
  }
  if (isMcp) return { ...identity, category: ours ? 'wow_mcp' : 'other_mcp', server: ours ? WOW_MCP_SERVER_NAME : target.server };
  return identity;
}

// --- Permission --------------------------------------------------------------

const UNSAFE_KINDS = new Set(['read', 'edit', 'delete', 'move', 'execute', 'switch_mode']);
const UNSAFE_TITLE_RE = /\b(?:open\s+browser|browser\s+subagent|execute_url|run\s+command|bash|shell|terminal|read\s+file|write\s+file|edit\s+file|delete\s+file|grep|files?\s+named|list\s+dir|subagent|notebook)\b/i;
const URL_KEY_RE = /^(?:(?:target_?)?url|uri|href|urls)$/i;
const URL_IN_TITLE_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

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

function urlsIn(call, input) {
  const urls = Object.entries(input)
    .filter(([k]) => URL_KEY_RE.test(k))
    .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v === 'string' && v.trim());
  return [...urls, ...(text(call.title).match(URL_IN_TITLE_RE) || [])];
}

function looksUnsafe(call, input) {
  const kind = lower(call.kind);
  // agy 1.6 labels its `call_mcp_tool` wrapper `kind: "execute"` (live #45 capture). Only the
  // kind is waived: the wrapped server and tool are still checked.
  const isMcpWrapper = kind === 'execute' && lower(call.name) === MCP_WRAPPER_NAME;
  if (UNSAFE_KINDS.has(kind) && !isMcpWrapper) return true;
  if (Array.isArray(call.locations) && call.locations.length > 0) return true;
  if (Object.keys(input).some((k) => UNSAFE_INPUT_KEY_RE.test(k))) return true;
  if (UNSAFE_TITLE_RE.test(text(call.title))) return true;
  return urlsIn(call, input).some((u) => !isPublicHttpUrl(u));
}

/** No tools at all, for the Handoff Summary calls of Auto-Compaction. */
export const NO_TOOLS_POLICY = Object.freeze({ web: false, wowMcp: false, memoryWrites: false });

/**
 * The Turn Tool Policy for one turn. Proactive turns (Field Notes tips) are read-only and
 * offline: no web lookup and no Companion Memory writes.
 */
export function createTurnToolPolicy({ webSearch = false, wowMcp = false, proactive = false } = {}) {
  return Object.freeze({
    web: Boolean(webSearch) && !proactive,
    wowMcp: Boolean(wowMcp),
    memoryWrites: Boolean(wowMcp) && !proactive,
  });
}

/**
 * The one decision, shared by every place a turn's tool call is checked:
 * `session/request_permission` (agents that send it) and the WoW MCP server's `tools/call`
 * (every agent). Fails closed: no policy, or a call it cannot read, is a refusal.
 */
export function isToolCallPermitted(toolCall, policy) {
  if (!isObject(policy) || !isObject(toolCall)) return false;
  if ([toolCall.name, toolCall.toolName, toolCall.title, toolCall.kind].some((v) => text(v) === MALFORMED)) return false;
  // Input that is not an object is still checked for unsafe values, but never helps to permit a call.
  const { rawInput } = toolCall;
  const { category, tool, writesMemory, weak } = identifyToolCall(isObject(rawInput) ? toolCall : { ...toolCall, rawInput: null });
  const input = readInput(rawInput);
  if (weak || looksUnsafe(toolCall, input || {})) return false;
  if (category === 'wow_mcp') {
    return Boolean(policy.wowMcp && tool && !UNSAFE_TOOL_RE.test(tool) && (policy.memoryWrites || !writesMemory));
  }
  if (category === 'web_search' || category === 'web_fetch') {
    // Without its input there is no telling which address it would open.
    return Boolean(policy.web && input) && !/\bmcp\s+tool\b/i.test(text(toolCall.title));
  }
  return false;
}

/**
 * Answers an agent's `session/request_permission` under the turn's policy, picking one of the
 * options it offered. A refusal is logged and reported to `onDenied(toolCall)`.
 */
export function answerPermissionRequest(params, { toolCall = params?.toolCall, policy = null, onDenied = null } = {}) {
  const options = Array.isArray(params?.options) ? params.options.filter((o) => o && typeof o.optionId === 'string') : [];
  const pick = (primaryKind, secondaryKind, idPattern) => (
    options.find((o) => o.kind === primaryKind)
    || options.find((o) => o.kind === secondaryKind)
    || options.find((o) => idPattern.test(o.optionId))
  );
  const permitted = isToolCallPermitted(toolCall, policy);
  const chosen = permitted
    ? pick('allow_once', 'allow_always', /allow/i)
    : pick('reject_once', 'reject_always', /reject|deny/i);
  const outcome = chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' };

  if (!permitted || !chosen) {
    try { onDenied?.(toolCall); } catch { /* telemetry only */ }
    recordToolDenial({
      via: 'session/request_permission',
      sessionId: params?.sessionId || null,
      toolCall,
      options: options.map((o) => o.kind || o.optionId),
      outcome,
    });
  }
  return { outcome };
}

// --- Refusal log -------------------------------------------------------------

const DENIALS_FILE = 'acp-permission-denials.log';
const DENIALS_MAX_BYTES = 256_000;

const clip = (v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v);

// One JSON line per refused tool call, so a live refusal can be traced to the exact call the agent
// sent (#45) and to where it was refused (`via`): `session/request_permission`, or the WoW MCP
// server's `tools/call` over `mcp/message` (Claude) or `http` (Antigravity).
// Best-effort, capped at ~256 KB, and never written under `node --test`.
export function recordToolDenial({ via, sessionId = null, toolCall = null, options = null, outcome = null }) {
  if (process.env.NODE_TEST_CONTEXT) return; // keep `node --test` out of the real data dir
  try {
    const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === 'object'
      ? Object.fromEntries(Object.entries(toolCall.rawInput).map(([k, v]) => [k, clip(typeof v === 'string' ? v : JSON.stringify(v))]))
      : toolCall?.rawInput ?? null;
    const file = path.join(env.dataDir, DENIALS_FILE);
    if (fs.existsSync(file) && fs.statSync(file).size > DENIALS_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${JSON.stringify({
      at: new Date().toISOString(),
      via,
      sessionId,
      toolCall: { toolCallId: toolCall?.toolCallId, name: toolCall?.name, title: clip(toolCall?.title), kind: toolCall?.kind, rawInput },
      options,
      outcome,
    })}\n`);
  } catch { /* diagnostics only */ }
}
