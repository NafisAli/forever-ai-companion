// Progressive turn-update coalescer, closed 14-code semantic Activity Cue
// priority picker, strict ADR-0012 Thought Whisper scrubber, 11-code closed
// error normalizer, and ack context summary helper.

import { stripSummary } from '../context/summary.js';

export const CUE_CODES = Object.freeze([
  'compacting',
  'web_search',
  'web_read',
  'memory_save',
  'memory_forget',
  'window',
  'storage',
  'recipes',
  'abilities',
  'world',
  'guide',
  'memory_read',
  'thinking',
  'streaming',
]);

export const CUE_PRIORITY = Object.freeze({
  compacting: 70,
  web_search: 60,
  web_read: 60,
  memory_save: 50,
  memory_forget: 50,
  window: 40,
  storage: 30,
  recipes: 30,
  abilities: 30,
  world: 30,
  guide: 30,
  memory_read: 30,
  thinking: 20,
  streaming: 10,
});

export const ERR_CODES = Object.freeze([
  'rate_limit',
  'quota',
  'auth',
  'overloaded',
  'refused',
  'timeout',
  'unreadable',
  'too_big',
  'busy_sending',
  'slots_exhausted',
  'unknown',
]);

export const PHASE_FLOOR_MS = 750;
export const STEADY_TICK_MS = 1750;
export const MAX_CUE_ARG_CHARS = 48;
export const MAX_THOUGHT_CHARS = 160;
export const MAX_DELTA_CHARS = 4500;

const CUE_SET = new Set(CUE_CODES);
const ERR_SET = new Set(ERR_CODES);

export function truncateClean(str, maxLen) {
  const s = String(str ?? '').trim();
  if (!s || maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  if (maxLen === 1) return '…';
  const budget = maxLen - 1;
  let cut = s.slice(0, budget);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace >= Math.floor(budget * 0.4)) {
    cut = cut.slice(0, lastSpace);
  }
  cut = cut.replace(/[,:;.\-–—\s]+$/, '').trim();
  if (!cut) cut = s.slice(0, budget).trim();
  return `${cut}…`;
}

function stripPathsAndUrls(text) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s)>"']+?(?=[.!?,:;]*(?:[\s)>"']|$))/gi, ' ')
    .replace(/\bwww\.[^\s)>"']+?(?=[.!?,:;]*(?:[\s)>"']|$))/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s,;)"']+?(?=[.!?,:;]*(?:[\s,;)"']|$))/g, ' ')
    .replace(/\\\\[^\s,;)"']+?(?=[.!?,:;]*(?:[\s,;)"']|$))/g, ' ')
    .replace(/(?:^|\s)(?:\.\.?\/|\/)[A-Za-z0-9_.-][^\s,;)"']*?(?=[.!?,:;]*(?:[\s,;)"']|$))/g, ' ');
}

function cleanArg(val) {
  if (val === undefined || val === null) return undefined;
  let s = stripPathsAndUrls(String(val));
  s = s.replace(/[`"'|]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  return truncateClean(s, MAX_CUE_ARG_CHARS);
}

function extractHost(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const match = /https?:\/\/[^\s)>"']+/i.exec(raw) || /\b[a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?/i.exec(raw);
  const candidate = match ? (/^https?:\/\//i.test(match[0]) ? match[0] : `https://${match[0]}`) : raw.trim();
  try {
    const u = new URL(candidate);
    if (!u.hostname) return undefined;
    return truncateClean(u.hostname.replace(/^www\./i, ''), MAX_CUE_ARG_CHARS);
  } catch {
    return undefined;
  }
}

export function pickPriorityCue(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let best = null;
  let bestPriority = -1;
  for (const item of candidates) {
    const rawCue = typeof item === 'string' ? item : item?.cue;
    if (typeof rawCue !== 'string' || !CUE_SET.has(rawCue)) continue;
    const prio = CUE_PRIORITY[rawCue] ?? 0;
    if (prio >= bestPriority) {
      bestPriority = prio;
      const arg = typeof item === 'object' ? cleanArg(item.arg) : undefined;
      best = arg ? { cue: rawCue, arg } : { cue: rawCue };
    }
  }
  return best;
}

// --- Closed Error Code Normalizer --------------------------------------------

const SAFE_DETAIL_CHARS = 120;

function sanitizeErrorDetail(err) {
  const raw = typeof err === 'string' ? err : String(err?.message ?? '');
  if (!raw) return null;
  let line = raw.split(/\r?\n/)[0] || '';
  line = line
    .replace(/^Error:\s*/i, '')
    .replace(/\s+at\s+\S+.*$/g, '')
    .replace(/[A-Za-z]:\\[^\s,;)"']+/g, '')
    .replace(/\\\\[^\s,;)"']+/g, '')
    .replace(/(?:^|\s)\/(?:Users|home|tmp|var|etc|opt|usr|app|src)\/[^\s,;)"']+/g, ' ')
    .replace(/https?:\/\/[^\s)>"']+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return null;
  return truncateClean(line, SAFE_DETAIL_CHARS);
}

export function normalizeErrorCode(err) {
  const detail = sanitizeErrorDetail(err);
  if (err && typeof err === 'object' && typeof err.errCode === 'string' && ERR_SET.has(err.errCode)) {
    return { errCode: err.errCode, detail };
  }

  const code = String(err?.code ?? '').trim();
  const name = String(err?.name ?? '').trim();
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  const msg = typeof err === 'string'
    ? err
    : [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n');

  let errCode = 'unknown';

  if (
    code === 'SLOTS_EXHAUSTED'
    || /slots?.*exhaust|10[,.]?000 message slots|2[,.]?000 message slots|overflow slot pool|out of message slots|mensajes de esta sesión|nachrichten-slots/i.test(msg)
  ) {
    errCode = 'slots_exhausted';
  } else if (
    code === 'BUSY_SENDING'
    || /send.*already in progress|still sending|busy_sending|envío en curso|sendevorgang/i.test(msg)
  ) {
    errCode = 'busy_sending';
  } else if (
    code === 'TOO_BIG'
    || status === 413
    || /request too large|too big|doesn't fit|exceeds.*limit|frame.*too.*big|payload.*too.*large|entity too large|demasiado grande|anfrage zu groß|no caben/i.test(msg)
  ) {
    errCode = 'too_big';
  } else if (
    name === 'GridUnreadableError'
    || code === 'UNREADABLE'
    || /unreadable|could not read.*(?:screen|question|strip)|franja ilegible|no pude leer|no se pudo leer|nicht gelesen|covering the top/i.test(msg)
  ) {
    errCode = 'unreadable';
  } else if (
    code === 'ACP_TIMEOUT'
    || code === 'ETIMEDOUT'
    || code === 'ESOCKETTIMEDOUT'
    || name === 'TimeoutError'
    || /timed?\s*out|took too long|tardó demasiado|zu lange|deadline exceeded/i.test(msg)
  ) {
    errCode = 'timeout';
  } else if (
    err?.isQuotaError === true
    || /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|insufficient_quota|out of credits?|no credit left|sin crédito|kein guthaben|billing|spending limit|spend[- ]?cap|plan's usage limit|weekly.*limit|límite de uso de tu plan|nutzungslimit deines.*plans|limit reached|\bquota\b/i.test(msg)
  ) {
    errCode = 'quota';
  } else if (
    status === 429
    || /rate[- ]?limit|too many requests|usage limit.*api|límite de uso de la api|nutzungslimit der api|throttl|retry[- ]?after|\b429\b/i.test(msg)
  ) {
    errCode = 'rate_limit';
  } else if (
    err?.isAuthError === true
    || status === 401
    || status === 403
    || (Number(err?.code) === -32000 && /auth|sign in|log ?in/i.test(msg))
    || /not (?:signed|logged) in|sign[- ]?in|log ?in|authentication|unauthori[sz]ed|api key.*not valid|key is not valid|clave.*no es válida|schlüssel.*ungültig|invalid[_ ]api[_ ]key|bad[_ ]?key|permission denied|not allowed to use this model|subscription_required|eligible.*plan|tiene permiso|darf dieses modell nicht/i.test(msg)
  ) {
    errCode = 'auth';
  } else if (
    status === 503
    || status === 529
    || /overloaded|sobrecargada|überlastet|service unavailable|temporarily unavailable|server busy|high demand|\b503\b|\b529\b/i.test(msg)
  ) {
    errCode = 'overloaded';
  } else if (
    err?.stopReason === 'refusal'
    || /declined to answer|no quiso responder|wollte diese frage nicht beantworten|refus(?:ed|al)|content policy|safety filter/i.test(msg)
  ) {
    errCode = 'refused';
  }

  return { errCode, detail };
}

// --- Tool Activity -> Semantic Cue & Consulted Source ------------------------

function normalizeToolName(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  const mcpMatch = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/.exec(s);
  if (mcpMatch) return mcpMatch[1];
  const colonIdx = s.lastIndexOf(':');
  if (colonIdx !== -1) return s.slice(colonIdx + 1).trim();
  const slashIdx = s.lastIndexOf('/');
  if (slashIdx !== -1) return s.slice(slashIdx + 1).trim();
  return s;
}

function parseRawInput(rawInput) {
  if (!rawInput) return {};
  if (typeof rawInput === 'object' && !Array.isArray(rawInput)) return rawInput;
  if (typeof rawInput === 'string') {
    try {
      const parsed = JSON.parse(rawInput);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

const STORAGE_SOURCES = {
  bank: 'Bank',
  inventory: 'Bags',
  bags: 'Bags',
  gear: 'Equipped gear',
  auctionprices: 'Auction prices',
};

const ABILITY_SOURCES = {
  actionbars: 'Action bars',
  spells: 'Spellbook',
  beasttraining: 'Pet & stable',
  stable: 'Pet & stable',
};

const WORLD_SOURCES = {
  reputations: 'Reputations',
  flightpaths: 'Flight paths',
  knownflightpaths: 'Flight paths',
  lockouts: 'Dungeon lockouts',
  currencies: 'Currencies',
  quests: 'Quest log',
  completedquests: 'Completed quests',
};

const WEB_SEARCH_NAMES = new Set(['search_web', 'web_search', 'websearch']);
const WEB_READ_NAMES = new Set([
  'read_url', 'read_url_content', 'read_url_web_content',
  'fetch_url', 'fetch_web_page', 'web_fetch', 'webfetch',
]);

const KNOWN_TOOL_TITLE_RE = /(?:^|[^a-z0-9]|__)(get_storage|get_recipes|get_abilities|get_world_state|get_open_window|search_forever_guide|get_memories|read_memory|list_memories|save_memory|upsert_memory|add_memory|update_memory|forget_memory|delete_memory|remove_memory)\b/i;

export function mapToolActivityToCue(event) {
  if (!event || typeof event !== 'object') return null;
  let name = normalizeToolName(event.name || event.toolName);
  const title = String(event.title || '').trim();
  const kind = String(event.kind || '').trim().toLowerCase();
  let input = parseRawInput(event.rawInput);
  if ((!name || name === 'call_mcp_tool') && (input.ToolName || input.toolName)) {
    name = normalizeToolName(input.ToolName || input.toolName);
    input = parseRawInput(input.Arguments ?? input.arguments);
  }
  if (!name && title) {
    const m = KNOWN_TOOL_TITLE_RE.exec(title);
    if (m) name = m[1].toLowerCase();
  }

  if (name === 'get_storage') {
    const arg = cleanArg(input.query || input.item || input.name);
    const secKey = String(input.section || input.scope || '').trim().toLowerCase();
    const source = STORAGE_SOURCES[secKey] || (arg ? `Bank & bags: ${arg}` : 'Bank & bags');
    return { cue: 'storage', ...(arg ? { arg } : {}), source };
  }

  if (name === 'get_recipes') {
    const arg = cleanArg(input.profession || input.query || input.recipe);
    return {
      cue: 'recipes',
      ...(arg ? { arg } : {}),
      source: arg ? `Recipes: ${arg}` : 'Known recipes',
    };
  }

  if (name === 'get_abilities') {
    const arg = cleanArg(input.query || input.spell || input.tab || input.section || (input.scope && input.scope !== 'all' ? input.scope : undefined));
    const secKey = String(input.section || input.scope || '').trim().toLowerCase();
    const source = ABILITY_SOURCES[secKey] || 'Spellbook & action bars';
    return { cue: 'abilities', ...(arg ? { arg } : {}), source };
  }

  if (name === 'get_world_state') {
    const arg = cleanArg(input.query || input.faction || input.section || (input.scope && input.scope !== 'all' ? input.scope : undefined));
    const secKey = String(input.section || input.scope || '').trim().toLowerCase();
    const source = WORLD_SOURCES[secKey] || 'World & reputations';
    return { cue: 'world', ...(arg ? { arg } : {}), source };
  }

  if (name === 'get_open_window') {
    const arg = cleanArg((input.window && input.window !== 'all' ? input.window : undefined) || input.kind || input.query);
    return {
      cue: 'window',
      ...(arg ? { arg } : {}),
      source: arg ? `Open window: ${arg}` : 'Open game window',
    };
  }

  if (name === 'search_forever_guide') {
    const arg = cleanArg(input.query || input.topic || input.q);
    return {
      cue: 'guide',
      ...(arg ? { arg } : {}),
      source: arg ? `Forever Almanac: ${arg}` : 'Forever Almanac',
    };
  }

  if (name === 'get_memories' || name === 'read_memory' || name === 'list_memories') {
    const arg = cleanArg(input.query || input.charKey || input.category || (input.scope && input.scope !== 'all' ? input.scope : undefined));
    return {
      cue: 'memory_read',
      ...(arg ? { arg } : {}),
      source: 'Companion notes',
    };
  }

  if (name === 'save_memory' || name === 'upsert_memory' || name === 'add_memory' || name === 'update_memory') {
    const arg = cleanArg(input.category || input.text || input.note || input.summary);
    const label = cleanArg(input.text || input.note || input.summary || input.category);
    return {
      cue: 'memory_save',
      ...(arg ? { arg } : {}),
      source: label ? `Noted: ${label}` : 'Noted: companion note',
    };
  }

  if (name === 'forget_memory' || name === 'delete_memory' || name === 'remove_memory') {
    const arg = cleanArg(input.reason || input.note || input.text || input.query);
    return {
      cue: 'memory_forget',
      ...(arg ? { arg } : {}),
      source: arg ? `Forgot: ${arg}` : 'Forgot: companion note',
    };
  }

  const isLocalSearchTitle = /\b(?:grep|files?|codebase|workspace|directory|folder|symbol|definition)\b/i.test(title);
  const isWebSearch = WEB_SEARCH_NAMES.has(name)
    || (kind === 'search' && !isLocalSearchTitle)
    || (!name && /\b(?:web\s*search|search(?:ing)?\s+(?:the\s+)?web)\b/i.test(title));
  if (isWebSearch) {
    const titleQuery = title.replace(/^(?:web\s*search|search(?:ing)?\s+(?:the\s+)?web(?:\s+for)?)\s*[:\-]?\s*/i, '');
    const arg = cleanArg(input.query || input.Query || input.q || titleQuery);
    return {
      cue: 'web_search',
      ...(arg ? { arg } : {}),
      source: arg ? `Web: ${arg}` : 'Web search',
    };
  }

  const isWebRead = WEB_READ_NAMES.has(name)
    || kind === 'fetch'
    || (!name && /\b(?:read\s+url|fetch\s+url|fetch\s+web|reading\s+page|web\s*fetch)\b/i.test(title));
  if (isWebRead) {
    const rawUrl = input.url || input.Url || input.uri || input.target_url
      || (Array.isArray(input.urls) ? input.urls[0] : undefined)
      || title;
    const host = extractHost(rawUrl);
    const titleFallback = cleanArg(title.replace(/^(?:read\s+url|fetch\s+url|fetch\s+web(?:\s+page)?|reading\s+page|web\s*fetch)\s*[:\-]?\s*/i, ''));
    const arg = host || titleFallback;
    return {
      cue: 'web_read',
      ...(arg ? { arg } : {}),
      source: arg ? `Web: ${arg}` : 'Web page',
    };
  }

  return null;
}

// --- Strict Thought Whisper Scrubber (ADR-0012) ------------------------------

const META_SENTENCE_RES = [
  /^(?:(?:okay|ok|alright|so|first|now|next|wait|hmm),?\s+)?(?:the user|user|the player|player)(?:\s+(?:is|seems|wants|asked|mentioned|needs))?\s+(?:asking|wants|wondering|requesting|inquiring|talking|referring|mentioned|asked)\b/i,
  /^(?:(?:okay|ok|alright|so|first|now|next),?\s+)?(?:let me|i(?:'ll| will| should| need to| must| can| am going to|'m going to))\s+(?:call|use|invoke|run|execute|query|fetch|inspect|parse|check|look up|read|access)\s+(?:the\s+)?(?:tool|mcp|json|cache|api|context|prompt|system|file|data|storage|memory|guide|function|endpoint|schema|payload|snippet|forever_ai_companion_wow|get_\w+|search_\w+|save_\w+|forget_\w+|web_?\w+)\b/i,
  /^(?:(?:okay|ok|alright|so|first|now|next),?\s+)?(?:let me|i(?:'ll| should| need to| will))\s+(?:call|invoke|execute)\b/i,
  /\b(?:according to|per|following|based on)\s+(?:my|the)\s+(?:system\s+prompt|developer\s+prompt|instructions|rules|persona|guidelines|prompt|context\s+json|json)\b/i,
  /\b(?:as an ai|as a language model|my system prompt|the system prompt|developer prompt|stay in character|in-character|persona instructions|tool call|tool_call|mcp server|json payload|json blob|context-cache|context cache)\b/i,
  /^(?:(?:okay|ok|alright|so|first|now|next),?\s+)?(?:i should|i need to|let me)\s+(?:respond|answer|reply|keep my|make sure|remember to|follow|avoid|format)\b/i,
  /^(?:looking at|checking|reading|inspecting|parsing)\s+(?:the\s+)?(?:json|payload|context|tool\s+output|tool\s+result|schema|prompt)\b/i,
];

const TOOL_OR_JARGON_RE = /\b(?:forever_ai_companion_wow|mcp__[a-z0-9_]+|get_storage|get_recipes|get_abilities|get_world_state|get_open_window|search_forever_guide|get_memories|save_memory|forget_memory|WebSearch|WebFetch|search_web|read_url|read_url_content|read_url_web_content|fetch_url|fetch_web_page|web_search|web_fetch)\b|\b(?:get|set|search|read|fetch|save|forget|list|call|run|exec)_[a-z0-9_]+\b|\b(?:MCP|JSON|ACP|LLM|API)\b/gi;

function stripJsonBlobs(text) {
  let out = String(text ?? '');
  // Remove multi-line or single-line JSON-like object/array literals.
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/\{[^{}]*(?:"[^"]*"\s*:|:[^}]*)[^{}]*\}/g, ' ')
      .replace(/\[[^\[\]]*"[^\[\]]*"[^\[\]]*\]/g, ' ');
    if (next === out) break;
    out = next;
  }
  return out;
}

const STOPWORD_SET = new Set([
  'a', 'an', 'and', 'at', 'by', 'check', 'details', 'for', 'from', 'in', 'into',
  'of', 'on', 'or', 'see', 'the', 'to', 'via', 'view', 'visit', 'with',
]);

export function scrubThoughtWhisper(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;

  let text = raw
    // 1. Fenced code blocks (closed and unclosed)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ')
    // 2. Inline code spans
    .replace(/`[^`\r\n]*`/g, ' ');

  // 3. JSON blobs
  text = stripJsonBlobs(text);

  // Drop callout phrases pointing to URLs or file paths before stripping the paths/URLs themselves.
  text = text
    .replace(/\b(?:see|check|visit|open|read|view)\s+(?:https?:\/\/\S+|www\.\S+|[A-Za-z]:\\\S+|\\\\\S+|(?:\/|\.\.?\/)[A-Za-z0-9_.-]\S*)[^\r\n]*?(?=[.!?](?:\s|$)|[\r\n]|$)/gi, ' ');

  // 4. URLs, file paths, and code/config filenames (preserving trailing sentence punctuation).
  text = stripPathsAndUrls(text)
    .replace(/\b[\w.-]+\.(?:js|mjs|cjs|ts|tsx|lua|json|md|ttf|exe|ps1|sh|yaml|yml|toml|xml|log)(?=[.!?,:;\s]|$)/gi, ' ');

  // 5. Drop pure meta-prompting / tool-narration sentences
  const rawSegments = text.split(/(?:\r?\n+|(?<=[.!?])\s+)/);
  const kept = [];
  for (const seg of rawSegments) {
    let s = seg
      .replace(/^[\s\-*#>"']+/, '')
      .replace(/["']+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) continue;
    if (META_SENTENCE_RES.some((re) => re.test(s))) continue;

    // 6. Strip lingering tool/MCP names, markdown emphasis, empty brackets, WoW escapes
    s = s
      .replace(TOOL_OR_JARGON_RE, ' ')
      .replace(/\|c[0-9a-fA-F]{8}|\|cn[\w_]*:|\|r|\|H[^|]*\|h|\|h/g, ' ')
      .replace(/[*_~]+/g, '')
      .replace(/\(\s*\)|\[\s*\]/g, ' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/^[\s,;:.–—\-]+/, '')
      .replace(/\s+/g, ' ')
      .trim();

    const words = s.toLowerCase().match(/[a-z0-9]+/g) || [];
    const contentWords = words.filter((w) => !STOPWORD_SET.has(w));
    if (contentWords.length >= 2 || (contentWords.length === 1 && contentWords[0].length >= 5)) {
      kept.push(s);
    }
  }

  if (kept.length === 0) return null;

  const combined = kept
    .join(' ')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const alnumCount = (combined.match(/[A-Za-z0-9]/g) || []).length;
  if (alnumCount < 6) return null;

  return truncateClean(combined, MAX_THOUGHT_CHARS);
}

// --- CONTROL(ack) Context Category Summary -----------------------------------

const ACK_CATEGORY_GROUPS = [
  ['character', ['character', 'stats', 'specialization']],
  ['gear', ['gear']],
  ['quests', ['quests']],
  ['bags', ['inventory', 'bags']],
  ['bank', ['bank']],
  ['position', ['position']],
  ['screen', ['screen']],
  ['target', ['target']],
  ['linked', ['linkedItems']],
  ['pet', ['pet', 'stable', 'beastTraining']],
  ['group', ['group']],
  ['professions', ['professions', 'knownRecipes', 'skills']],
  ['abilities', ['spells', 'actionBars']],
  ['world', ['reputations', 'currencies', 'lockouts', 'knownFlightPaths']],
];

function hasNonEmptySectionValue(val) {
  if (val === undefined || val === null) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return Boolean(val);
}

export function deriveAckContext(req, contextCache = {}) {
  const ctxObj = req?.context && typeof req.context === 'object' ? req.context : {};
  const sameObj = req?.same && typeof req.same === 'object' ? req.same : {};
  const charCache = req?.charKey && contextCache?.[req.charKey] ? contextCache[req.charKey] : null;

  const hasSection = (name) => {
    if (name in ctxObj) return hasNonEmptySectionValue(ctxObj[name]);
    if (name in sameObj) {
      if (charCache && charCache[name] !== undefined) {
        return hasNonEmptySectionValue(charCache[name].value);
      }
      return true;
    }
    return false;
  };

  const ctx = [];
  for (const [label, sections] of ACK_CATEGORY_GROUPS) {
    if (sections.some(hasSection)) ctx.push(label);
  }

  const delta = Boolean(
    Object.keys(sameObj).length > 0
    || (Array.isArray(req?.history) && req.history.length > 0)
    || req?.delta === true,
  );

  return { ctx, delta };
}

// --- TurnProgressEmitter Coalescer -------------------------------------------

export function createTurnProgressEmitter({
  id,
  downlink,
  req = {},
  enabled = true,
  phaseFloorMs = PHASE_FLOOR_MS,
  steadyTickMs = STEADY_TICK_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimer = (t) => clearTimeout(t),
  onEmit = null,
} = {}) {
  const skipped = Boolean(
    !enabled
    || !downlink
    || req?.proactive !== undefined
    || req?.backgroundCompaction
    || req?.silentCompaction
    || req?.silent,
  );
  const allowThoughts = req?.prefs?.thoughts !== false;

  let closed = false;
  let pseq = 0;
  let lastEmitAt = null;
  let lastEmittedCue = null;
  let lastEmittedArg = undefined;
  let lastEmittedThought = null;

  let pendingCues = [];
  const sources = [];
  const sourceSet = new Set();

  let thoughtBuffer = '';
  let currentText = '';
  // What the player may see: the raw stream minus any <summary> block (#58).
  const visibleText = () => stripSummary(currentText, { partial: !closed });
  let emittedText = '';
  let emittedPartial = false;

  let timer = null;
  let timerDueAt = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
      timerDueAt = null;
    }
  };

  const addSource = (source) => {
    if (typeof source !== 'string') return;
    const clean = source.trim();
    if (!clean || sourceSet.has(clean)) return;
    sourceSet.add(clean);
    sources.push(clean);
  };

  const nextScrubbedThought = () => {
    if (!allowThoughts || !thoughtBuffer.trim()) return null;
    const paragraphs = thoughtBuffer.split(/\r?\n\s*\r?\n/);
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const scrubbed = scrubThoughtWhisper(paragraphs[i]);
      if (scrubbed) return scrubbed;
    }
    return scrubThoughtWhisper(thoughtBuffer);
  };

  const scheduleAt = (dueAt) => {
    if (closed || skipped) return;
    const delay = Math.max(0, dueAt - now());
    if (timer !== null && timerDueAt !== null && timerDueAt <= dueAt) {
      return;
    }
    stopTimer();
    timerDueAt = dueAt;
    timer = setTimer(() => {
      timer = null;
      timerDueAt = null;
      flush();
    }, delay);
  };

  const flush = () => {
    if (closed || skipped) return null;
    stopTimer();

    const tier = typeof downlink?.getBudgetTier === 'function' ? downlink.getBudgetTier() : 'full';
    if (tier === 'final-only') {
      pendingCues = [];
      return null;
    }

    let best = pickPriorityCue(pendingCues);
    if (!best) {
      if (visibleText() !== emittedText) {
        best = { cue: 'streaming' };
      } else if (lastEmittedCue) {
        best = lastEmittedArg ? { cue: lastEmittedCue, arg: lastEmittedArg } : { cue: lastEmittedCue };
      } else {
        return null;
      }
    }

    const isPhaseChange = best.cue !== lastEmittedCue || (best.arg ?? undefined) !== (lastEmittedArg ?? undefined);
    if (tier === 'phase-only' && !isPhaseChange) {
      pendingCues = [];
      return null;
    }

    let delta;
    let replace;
    let thought;

    if (tier === 'full') {
      const shown = visibleText();
      if (shown !== emittedText) {
        if (shown.startsWith(emittedText)) {
          delta = shown.slice(emittedText.length, emittedText.length + MAX_DELTA_CHARS);
          emittedText += delta;
          if (delta.length > 0) emittedPartial = true;
        } else {
          replace = shown.slice(0, MAX_DELTA_CHARS);
          emittedText = replace;
          if (replace.length > 0) emittedPartial = true;
        }
      }

      if (allowThoughts && !emittedText && delta === undefined && replace === undefined) {
        const candidateThought = nextScrubbedThought();
        if (candidateThought && candidateThought !== lastEmittedThought) {
          thought = candidateThought;
          lastEmittedThought = candidateThought;
        }
      }
    }

    if (
      tier === 'full'
      && !isPhaseChange
      && delta === undefined
      && replace === undefined
      && thought === undefined
    ) {
      pendingCues = [];
      return null;
    }

    pseq += 1;
    const frame = {
      kind: 'progress',
      id,
      pseq,
      cue: best.cue,
      ...(best.arg ? { arg: best.arg } : {}),
      ...(sources.length > 0 ? { sources: [...sources] } : {}),
      ...(thought ? { thought } : {}),
      ...(delta !== undefined ? { delta } : {}),
      ...(replace !== undefined ? { replace } : {}),
    };

    try {
      const res = downlink.sendControl(frame);
      if (res && res.skipped) {
        pseq -= 1;
        pendingCues = [];
        return null;
      }
    } catch {
      pseq -= 1;
      pendingCues = [];
      return null;
    }

    lastEmitAt = now();
    lastEmittedCue = best.cue;
    lastEmittedArg = best.arg;
    pendingCues = [];
    onEmit?.(frame);

    if (tier === 'full' && visibleText() !== emittedText) {
      scheduleAt(lastEmitAt + steadyTickMs);
    }

    return frame;
  };

  const onUpdate = (event) => {
    if (closed || skipped || !event || typeof event !== 'object') return;

    if (event.type === 'compaction_update') {
      if (event.background || event.silent) return;
      const st = String(event.status || '').toLowerCase();
      if (!st || st === 'started' || st === 'running' || st === 'in_progress') {
        pendingCues.push({ cue: 'compacting' });
      }
    } else if (event.type === 'tool_activity') {
      const mapped = mapToolActivityToCue(event);
      if (!mapped) return;
      const st = String(event.status || '').toLowerCase();
      if (st !== 'failed') addSource(mapped.source);
      if ((st === 'completed' || st === 'failed') && (lastEmittedCue !== null || currentText.length > 0)) {
        return;
      }
      if (st === 'failed') return;
      pendingCues.push({ cue: mapped.cue, ...(mapped.arg ? { arg: mapped.arg } : {}) });
    } else if (event.type === 'thought_delta') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text) return;
      thoughtBuffer = (thoughtBuffer + text).slice(-2000);
      pendingCues.push({ cue: 'thinking' });
    } else if (event.type === 'text_delta') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text) return;
      if (event.replace === true) currentText = text;
      else currentText += text;
      pendingCues.push({ cue: 'streaming' });
    } else if (event.type === 'text_replace') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text && !currentText) return;
      currentText = text;
      pendingCues.push({ cue: 'streaming' });
    } else if (event.type === 'status') {
      if (event.state === 'thinking') {
        pendingCues.push({ cue: 'thinking' });
      } else if (event.state === 'compacting' && !event.background && !event.silent) {
        pendingCues.push({ cue: 'compacting' });
      } else {
        return;
      }
    } else {
      return;
    }

    const tier = typeof downlink?.getBudgetTier === 'function' ? downlink.getBudgetTier() : 'full';
    if (tier === 'final-only') return;

    const best = pickPriorityCue(pendingCues);
    const isPhaseChange = Boolean(
      best && (best.cue !== lastEmittedCue || (best.arg ?? undefined) !== (lastEmittedArg ?? undefined)),
    );

    if (tier === 'phase-only' && !isPhaseChange) return;

    const hasPendingThought = allowThoughts && !emittedText && (() => {
      const t = nextScrubbedThought();
      return Boolean(t && t !== lastEmittedThought);
    })();
    const hasPendingText = tier === 'full' && visibleText() !== emittedText;

    if (!isPhaseChange && !hasPendingText && !hasPendingThought) return;

    const gap = isPhaseChange ? phaseFloorMs : steadyTickMs;
    const tNow = now();
    if (lastEmitAt === null || tNow >= lastEmitAt + gap) {
      flush();
    } else {
      scheduleAt(lastEmitAt + gap);
    }
  };

  const closeAndSummary = () => {
    closed = true;
    stopTimer();
    return {
      pseq,
      sources: [...sources],
      partial: emittedText,
      hadPartial: emittedPartial,
    };
  };

  return {
    onUpdate,
    push: onUpdate,
    flush,
    finish: closeAndSummary,
    cancel: closeAndSummary,
    getState() {
      return {
        closed,
        pseq,
        cue: lastEmittedCue,
        arg: lastEmittedArg,
        sources: [...sources],
        partial: emittedText,
        hadPartial: emittedPartial,
      };
    },
  };
}
