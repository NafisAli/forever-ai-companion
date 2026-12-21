// Pure schema, extended token derivation, strict prose-free sanitization, and
// forward-compatible record normalization for the local Token Usage Ledger.
// See docs/adr/0019-local-token-usage-ledger.md.
import crypto from 'node:crypto';

export const USAGE_SCHEMA_VERSION = 1;
export const VALID_KINDS = Object.freeze(['manual', 'proactive', 'compaction', 'test']);
export const VALID_OUTCOMES = Object.freeze(['ok', 'error', 'cancelled', 'timeout', 'overflow_retry']);

const KIND_SET = new Set(VALID_KINDS);
const OUTCOME_SET = new Set(VALID_OUTCOMES);

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:/+@-]{1,64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:/+@-]{1,128}$/;
const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_.:/-]{0,63}$/;
const SAFE_CHAR_KEY_RE = /^[\p{L}\p{N}_. -]{1,64}$/u;
const SECRET_PREFIX_RE = /^(?:sk-|sk-ant-|AIza|gh[pousr]_|xox[baprs]-|ya29\.|xai-|gsk_|pplx-|hf_|AKIA|eyJ|bearer\b)/i;
const SECRET_VALUE_RE = /(?:sk-ant-[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9_.-]{8,}|xai-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|pplx-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|bearer\s+[A-Za-z0-9._-]+)/i;
const FORBIDDEN_KEY_RE = /^(?:text|content|prompt|question|answer|reply|result|messages|arguments|rawInput|rawOutput|apiKey|api_key|key|token|secret|password|authorization|cookie|memory|memories|note|notes|summary|toolResult|tool_result|body|input_text|output_text)$/i;
const SECRET_KEY_RE = /(?:api[_-]?key|secret|password|auth(?:orization)?|cookie|credential)/i;
const COST_KEYS = Object.freeze(['amount', 'currency', 'total', 'input', 'output', 'unit']);

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonNegInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const nonNegNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const coerceNonNegInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
};
const hasFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function sanitizeSafeToken(val, maxLen = 64, re = SAFE_TOKEN_RE) {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s || s.length > maxLen) return null;
  if (/\s/.test(s) || SECRET_PREFIX_RE.test(s) || SECRET_VALUE_RE.test(s)) return null;
  return re.test(s) ? s : null;
}

function sanitizeId(val) {
  return sanitizeSafeToken(val, 128, SAFE_ID_RE);
}

function sanitizeCharKey(val) {
  if (typeof val !== 'string') return null;
  const s = val.replace(/\s+/g, ' ').trim();
  if (!s || s.length > 64) return null;
  if (/[\x00-\x1f\x7f]/.test(val) || SECRET_PREFIX_RE.test(s) || SECRET_VALUE_RE.test(s)) return null;
  return SAFE_CHAR_KEY_RE.test(s) ? s : null;
}

function sanitizeTitle(val) {
  if (typeof val !== 'string') return null;
  const s = val.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 120) return null;
  if (SECRET_PREFIX_RE.test(s) || SECRET_VALUE_RE.test(s)) return null;
  return s;
}

function sanitizeSectionList(val) {
  if (!Array.isArray(val)) return [];
  const out = [];
  for (const item of val) {
    if (out.length >= 64) break;
    const clean = sanitizeSafeToken(item, 64, SAFE_TOKEN_RE);
    if (clean) out.push(clean);
  }
  return out;
}

export function sanitizeRawUsage(val, depth = 0) {
  if (depth > 4) return null;
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return sanitizeSafeToken(val, 64, SAFE_TOKEN_RE);
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (out.length >= 32) break;
      const clean = sanitizeRawUsage(item, depth + 1);
      if (clean !== null && clean !== undefined) out.push(clean);
    }
    return out;
  }
  if (isPlainObject(val)) {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count >= 64) break;
      if (!k || k.length > 80 || FORBIDDEN_KEY_RE.test(k) || SECRET_KEY_RE.test(k)) continue;
      if (/\s/.test(k) || SECRET_PREFIX_RE.test(k) || SECRET_VALUE_RE.test(k)) continue;
      const clean = sanitizeRawUsage(v, depth + 1);
      if (clean !== null) {
        out[k] = clean;
        count++;
      }
    }
    return out;
  }
  return null;
}

export function sanitizeCost(cost) {
  if (cost === null || cost === undefined) return null;
  if (typeof cost === 'number') return nonNegNum(cost);
  if (!isPlainObject(cost)) return null;
  const out = {};
  for (const k of COST_KEYS) {
    if (!Object.hasOwn(cost, k) || cost[k] === undefined || cost[k] === null) continue;
    if (k === 'currency' || k === 'unit') {
      const tok = sanitizeSafeToken(cost[k], 16, SAFE_TOKEN_RE);
      if (tok) out[k] = tok;
    } else {
      const num = nonNegNum(cost[k]);
      if (num !== null) out[k] = num;
    }
  }
  return Object.keys(out).length ? out : null;
}

export function sanitizeContextUsage(cu) {
  if (!isPlainObject(cu)) return null;
  const used = nonNegNum(cu.used);
  const size = nonNegNum(cu.size);
  if (used === null || size === null || size <= 0) return null;
  return {
    used: Math.round(used),
    size: Math.round(size),
    cost: sanitizeCost(cu.cost),
  };
}

export function sanitizeContextTelemetry(ctx) {
  if (!isPlainObject(ctx)) return null;
  let almanacTopics = null;
  if (isPlainObject(ctx.almanacTopics)) {
    const titles = [];
    if (Array.isArray(ctx.almanacTopics.titles)) {
      for (const item of ctx.almanacTopics.titles) {
        if (titles.length >= 32) break;
        const clean = sanitizeTitle(item);
        if (clean) titles.push(clean);
      }
    }
    almanacTopics = {
      titles,
      chars: coerceNonNegInt(ctx.almanacTopics.chars),
      suppressed: Boolean(ctx.almanacTopics.suppressed),
    };
  }
  return {
    mode: sanitizeSafeToken(ctx.mode, 32, SAFE_TOKEN_RE),
    sentSections: sanitizeSectionList(ctx.sentSections),
    changedSections: sanitizeSectionList(ctx.changedSections),
    anchoredPrefixChars: nonNegInt(ctx.anchoredPrefixChars),
    userPayloadChars: nonNegInt(ctx.userPayloadChars),
    almanacTopics,
    memoryIncluded: typeof ctx.memoryIncluded === 'boolean' ? ctx.memoryIncluded : null,
    historyTurns: nonNegInt(ctx.historyTurns),
  };
}

export function sanitizeToolsTelemetry(tools) {
  if (!isPlainObject(tools)) return null;
  const byName = Object.create(null);
  if (isPlainObject(tools.byName)) {
    let count = 0;
    for (const [k, v] of Object.entries(tools.byName)) {
      if (count >= 64) break;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const name = sanitizeSafeToken(k, 64, SAFE_TOOL_NAME_RE);
      const n = nonNegInt(v);
      if (name && n !== null && n > 0) {
        byName[name] = n;
        count++;
      }
    }
  }
  return {
    totalCalls: coerceNonNegInt(tools.totalCalls),
    byName,
    webSearchCalls: coerceNonNegInt(tools.webSearchCalls),
    denialCount: coerceNonNegInt(tools.denialCount),
  };
}

export function sanitizeExtras(extras, depth = 0) {
  if (!isPlainObject(extras) || depth > 2) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(extras)) {
    if (count >= 32) break;
    if (!k || k.length > 64 || FORBIDDEN_KEY_RE.test(k) || SECRET_KEY_RE.test(k)) continue;
    if (/\s/.test(k) || SECRET_PREFIX_RE.test(k) || SECRET_VALUE_RE.test(k)) continue;
    if (v === null) {
      out[k] = null;
      count++;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count++;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count++;
    } else if (typeof v === 'string') {
      const tok = sanitizeSafeToken(v, 64, SAFE_TOKEN_RE);
      if (tok) {
        out[k] = tok;
        count++;
      }
    } else if (isPlainObject(v) && depth < 1) {
      const nested = sanitizeExtras(v, depth + 1);
      if (Object.keys(nested).length) {
        out[k] = nested;
        count++;
      }
    }
  }
  return out;
}

function rawUsageEntries(rawUsage) {
  if (!rawUsage) return [];
  if (Array.isArray(rawUsage)) return rawUsage.filter(isPlainObject);
  if (!isPlainObject(rawUsage)) return [];
  if (isPlainObject(rawUsage.modelUsage)) {
    const models = Object.values(rawUsage.modelUsage).filter(isPlainObject);
    if (models.length) return models;
  }
  if (isPlainObject(rawUsage.usage)) return [rawUsage.usage];
  return [rawUsage];
}

function sumOptionalField(entries, getters) {
  let found = false;
  let sum = 0;
  for (const entry of entries) {
    for (const get of getters) {
      const v = get(entry);
      if (hasFinite(v)) {
        found = true;
        sum += v;
        break;
      }
    }
  }
  return found ? Math.round(sum) : null;
}

function extractEntryTokens(e) {
  const hasAcpOrClaude = [
    e.inputTokens, e.outputTokens, e.cachedReadTokens, e.cachedWriteTokens, e.cacheReadInputTokens, e.cacheCreationInputTokens,
    e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens, e.cache_read_input_tokens, e.cache_creation_input_tokens, e.cached_input_tokens,
  ].some(hasFinite);
  if (hasAcpOrClaude) {
    const rawIn = coerceNonNegInt(e.inputTokens ?? e.input_tokens);
    const cached = coerceNonNegInt(e.cachedReadTokens ?? e.cache_read_tokens ?? e.cacheReadInputTokens ?? e.cache_read_input_tokens ?? e.cached_input_tokens);
    const write = coerceNonNegInt(e.cachedWriteTokens ?? e.cache_write_tokens ?? e.cacheCreationInputTokens ?? e.cache_creation_input_tokens);
    const rawOut = coerceNonNegInt(e.outputTokens ?? e.output_tokens);
    const thought = coerceNonNegInt(e.thoughtTokens ?? e.thinking_tokens ?? e.thoughtsTokenCount);
    const output = Math.max(rawOut, thought);
    const total = coerceNonNegInt(e.totalTokens ?? e.total_tokens);
    const excl = rawIn + cached + write;
    let input = rawIn;
    if (cached > 0 || write > 0) {
      if (Object.hasOwn(e, 'cacheCreationInputTokens') || Object.hasOwn(e, 'cache_creation_input_tokens') || Object.hasOwn(e, 'cacheReadInputTokens') || Object.hasOwn(e, 'cache_read_input_tokens')) {
        input = excl;
      } else if (Object.hasOwn(e, 'cached_input_tokens')) {
        input = rawIn;
      } else if (total > 0) {
        const distExcl = Math.min(Math.abs(total - (excl + rawOut)), Math.abs(total - (excl + output)), Math.abs(total - (excl + rawOut + thought)));
        const distIncl = Math.min(Math.abs(total - (rawIn + rawOut)), Math.abs(total - (rawIn + output)), Math.abs(total - (rawIn + rawOut + thought)));
        if (distExcl < distIncl) input = excl;
        else if (distIncl < distExcl) input = rawIn;
        else if (cached > rawIn || write > 0) input = excl;
      } else if (cached > rawIn || write > 0) {
        input = excl;
      }
    }
    return { input, cached, output };
  }
  const hasOpenAi = [e.prompt_tokens, e.completion_tokens, e.total_tokens].some(hasFinite);
  if (hasOpenAi) {
    const prompt = coerceNonNegInt(e.prompt_tokens);
    const cached = coerceNonNegInt(e.prompt_tokens_details?.cached_tokens);
    const completion = coerceNonNegInt(e.completion_tokens);
    const total = coerceNonNegInt(e.total_tokens);
    const output = Math.max(completion, Math.max(0, total - prompt));
    return { input: prompt, cached, output };
  }
  return null;
}

// Preserves the companion's inclusive-input convention (`input` includes `cached`
// and `cacheWrite`) and derives nullable `cacheWrite`, `thought`, and `total`.
export function extractExtendedUsage(usage, rawUsage) {
  const u = isPlainObject(usage) ? usage : null;
  const entries = rawUsageEntries(rawUsage);

  const hasNormalized = Boolean(u && (hasFinite(u.input) || hasFinite(u.cached) || hasFinite(u.output)));
  let input = null;
  let cached = null;
  let output = null;

  if (hasNormalized) {
    input = coerceNonNegInt(u.input);
    cached = coerceNonNegInt(u.cached);
    output = coerceNonNegInt(u.output);
  } else {
    let foundAny = false;
    let sumIn = 0;
    let sumCached = 0;
    let sumOut = 0;
    for (const entry of entries) {
      const t = extractEntryTokens(entry);
      if (!t) continue;
      foundAny = true;
      sumIn += t.input;
      sumCached += t.cached;
      sumOut += t.output;
    }
    if (foundAny) {
      input = sumIn;
      cached = sumCached;
      output = sumOut;
    }
  }

  if (input === null && cached === null && output === null) return null;

  const cacheWrite = u && hasFinite(u.cacheWrite)
    ? Math.round(u.cacheWrite)
    : sumOptionalField(entries, [
      (e) => e.cachedWriteTokens,
      (e) => e.cache_write_tokens,
      (e) => e.cacheCreationInputTokens,
      (e) => e.cache_creation_input_tokens,
    ]);

  const thought = u && hasFinite(u.thought)
    ? Math.round(u.thought)
    : sumOptionalField(entries, [
      (e) => e.thoughtTokens,
      (e) => e.thinking_tokens,
      (e) => e.thoughtsTokenCount,
      (e) => e.completion_tokens_details?.reasoning_tokens,
      (e) => e.output_tokens_details?.reasoning_tokens,
      (e) => e.reasoning_tokens,
    ]);

  const rawTotal = sumOptionalField(entries, [
    (e) => e.totalTokens,
    (e) => e.total_tokens,
    (e) => e.total,
  ]);
  const explicitTotal = u && hasFinite(u.total) ? Math.round(u.total) : rawTotal;
  const minTotal = input + output;
  const total = explicitTotal !== null ? Math.max(explicitTotal, minTotal) : minTotal;

  return { input, cached, cacheWrite, output, thought, total };
}

function generateId(nowDate) {
  const ts = Math.max(0, Math.floor(nowDate.getTime())).toString(36);
  return `u_${ts}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeVersions(v, defaults = null) {
  const src = isPlainObject(v) ? v : {};
  const def = isPlainObject(defaults) ? defaults : {};
  const pick = (k) => sanitizeSafeToken(src[k] ?? def[k], 64, SAFE_TOKEN_RE);
  return {
    appVersion: pick('appVersion'),
    edition: pick('edition'),
    gitSha: pick('gitSha'),
    addonVersion: pick('addonVersion'),
    nodeVersion: pick('nodeVersion'),
  };
}

function normalizeProvider(p) {
  const src = isPlainObject(p) ? p : {};
  return {
    id: sanitizeSafeToken(src.id, 64, SAFE_TOKEN_RE) || 'unknown',
    preset: sanitizeSafeToken(src.preset, 64, SAFE_TOKEN_RE),
    requestedModel: sanitizeSafeToken(src.requestedModel, 64, SAFE_TOKEN_RE),
    resolvedModel: sanitizeSafeToken(src.resolvedModel, 64, SAFE_TOKEN_RE),
    effort: sanitizeSafeToken(src.effort, 32, SAFE_TOKEN_RE),
    protocolGen: sanitizeSafeToken(src.protocolGen, 16, SAFE_TOKEN_RE),
    webSearchEnabled: typeof src.webSearchEnabled === 'boolean' ? src.webSearchEnabled : null,
  };
}

function normalizeSession(s) {
  if (!isPlainObject(s)) return null;
  return {
    isNew: typeof s.isNew === 'boolean' ? s.isNew : null,
    reused: typeof s.reused === 'boolean' ? s.reused : null,
    resumed: typeof s.resumed === 'boolean' ? s.resumed : null,
    turnIndex: nonNegInt(s.turnIndex),
    compactionSource: sanitizeSafeToken(s.compactionSource, 32, SAFE_TOKEN_RE),
  };
}

function buildEnvelope(raw, { tsIso, id, defaultVersions = null, schemaVersion = USAGE_SCHEMA_VERSION }) {
  const kind = KIND_SET.has(raw.kind) ? raw.kind : 'manual';
  const outcome = OUTCOME_SET.has(raw.outcome) ? raw.outcome : 'error';
  const attempt = Math.max(1, coerceNonNegInt(raw.attempt) || 1);
  const cleanRawUsage = sanitizeRawUsage(raw.rawUsage);
  const usage = extractExtendedUsage(raw.usage, cleanRawUsage);
  const durationMs = isPlainObject(raw.timing) ? nonNegInt(raw.timing.durationMs) : null;

  return {
    schemaVersion,
    id,
    ts: tsIso,
    kind,
    outcome,
    attempt,
    turnId: sanitizeId(raw.turnId),
    chatId: sanitizeId(raw.chatId),
    sessionId: sanitizeId(raw.sessionId),
    charKey: sanitizeCharKey(raw.charKey),
    versions: normalizeVersions(raw.versions, defaultVersions),
    provider: normalizeProvider(raw.provider),
    usage,
    contextUsage: sanitizeContextUsage(raw.contextUsage),
    rawUsage: cleanRawUsage,
    timing: { durationMs },
    replyChars: nonNegInt(raw.replyChars),
    errCode: sanitizeSafeToken(raw.errCode, 64, SAFE_TOKEN_RE),
    proactiveKind: sanitizeSafeToken(raw.proactiveKind, 32, SAFE_TOKEN_RE),
    session: normalizeSession(raw.session),
    context: sanitizeContextTelemetry(raw.context),
    tools: sanitizeToolsTelemetry(raw.tools),
    extras: sanitizeExtras(raw.extras),
  };
}

export function sanitizeRecord(record, { now = () => new Date(), defaultVersions = null } = {}) {
  const raw = isPlainObject(record) ? record : {};
  const nowDate = now() instanceof Date && !Number.isNaN(now().getTime()) ? now() : new Date();
  const parsedTs = typeof raw.ts === 'string' ? Date.parse(raw.ts) : NaN;
  const tsIso = Number.isNaN(parsedTs) ? nowDate.toISOString() : new Date(parsedTs).toISOString();
  const id = sanitizeId(raw.id) || generateId(nowDate);
  return buildEnvelope(raw, { tsIso, id, defaultVersions, schemaVersion: USAGE_SCHEMA_VERSION });
}

// Pure forward-compatible reader adapter: accepts schemaVersion 1 or 2+,
// ignores unknown fields, normalizes missing optional fields to null, and
// returns null on structurally invalid lines without throwing.
export function normalizeUsageRecord(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.ts !== 'string') return null;
  const parsedTs = Date.parse(raw.ts);
  if (Number.isNaN(parsedTs)) return null;
  const verRaw = Number(raw.schemaVersion);
  const schemaVersion = Number.isInteger(verRaw) && verRaw >= 1 ? verRaw : USAGE_SCHEMA_VERSION;
  const tsIso = new Date(parsedTs).toISOString();
  const id = sanitizeId(raw.id);
  return buildEnvelope(raw, { tsIso, id, defaultVersions: null, schemaVersion });
}
