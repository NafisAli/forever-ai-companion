// Deep ACP Engine: dual ACP v1/v2 negotiation, warm shared subprocess pool
// (1 active turn at a time per provider, multiplexing up to 60 ACP Sessions),
// atomic session persistence + resume/rollover/quarantine, volatile turn-delta
// rollback, normalized streaming updates, send-barrier cancellation, and
// activity-based inactivity watchdogs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '../config.js';
import defaultCatalog, { EFFORT_SUFFIX_RE } from '../models/catalog.js';
import { writeAtomic } from '../downlink/state.js';
import { err } from '../i18n.js';
import { recordToolDenial } from './denials.js';
import {
  WOW_MCP_SERVER_NAME, acpContextUsage, acpPermissionResponse, acpUsage, configOptionId, createAcpClient,
  extractChunkText, extractMcpToolCall, findConfigOption, flattenConfigOptions, isWebLookupTool,
  pickFallbackEffort, setConfigOptionParams,
} from './rpc.js';

const WEB_TOOL_NAMES = new Set([
  'search_web', 'web_search', 'websearch',
  'read_url', 'read_url_content', 'read_url_web_content',
  'fetch_url', 'fetch_web_page', 'web_fetch', 'webfetch',
]);

function safeToolName(raw, fallback) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.:/-]/g, '');
  return s && s.length <= 80 ? s : fallback;
}

export function createTurnToolTracker({ mcpAuthoritative = false } = {}) {
  const acpCalls = new Map();
  const deniedIds = new Set();
  let anonSeq = 0;
  let permissionDenials = 0;
  const srvLower = WOW_MCP_SERVER_NAME.toLowerCase();
  const srvPrefix = `${srvLower}_`;

  function classify(tc) {
    const extracted = extractMcpToolCall(tc);
    const rawName = String(tc?.name || tc?.toolName || '').trim().toLowerCase();
    const rawTitle = String(tc?.title || '').trim().toLowerCase();
    const strippedName = rawName.replace(/^[a-z0-9_.-]+:/i, '').trim().toLowerCase();
    const isCallWrapper = rawName === 'call_mcp_tool' || rawName === '';
    const titleMatchesWowMcp = isCallWrapper && (
      rawTitle.startsWith(`${srvLower}/`)
      || rawTitle.startsWith(`${srvLower}:`)
      || new RegExp(`^${srvPrefix}[0-9a-f]{8}[:/]`).test(rawTitle)
    );
    const isWowMcp = Boolean(
      extracted.serverName === srvLower
      || (extracted.serverName.startsWith(srvPrefix) && /^[0-9a-f]{8}$/.test(extracted.serverName.slice(srvPrefix.length)))
      || rawName.startsWith(`mcp__${srvLower}__`)
      || rawName.startsWith(`mcp_${srvPrefix}`)
      || titleMatchesWowMcp,
    );
    const isWeb = Boolean(isWebLookupTool(tc) || WEB_TOOL_NAMES.has(strippedName));
    const kindFallback = typeof tc?.kind === 'string' && tc.kind.trim() ? tc.kind.trim().toLowerCase() : 'tool';
    const name = safeToolName(
      extracted.toolName || strippedName || (isWeb ? 'web_lookup' : kindFallback),
      isWeb ? 'web_lookup' : 'tool',
    );
    return { name, isWowMcp, isWeb };
  }

  return {
    observeAcpToolCall(tc) {
      if (!tc || typeof tc !== 'object') return;
      const id = tc.toolCallId ? String(tc.toolCallId) : `anon-${++anonSeq}`;
      const prev = acpCalls.get(id);
      const info = classify(tc);
      acpCalls.set(id, {
        name: info.name !== 'tool' || !prev ? info.name : prev.name,
        isWowMcp: Boolean(prev?.isWowMcp || info.isWowMcp),
        isWeb: Boolean(prev?.isWeb || info.isWeb),
        denied: Boolean(prev?.denied || deniedIds.has(id)),
      });
    },
    recordPermissionDenial(tc) {
      const id = tc?.toolCallId ? String(tc.toolCallId) : null;
      if (id && deniedIds.has(id)) return;
      if (id) deniedIds.add(id);
      permissionDenials += 1;
      if (id) {
        const prev = acpCalls.get(id);
        const info = classify(tc);
        acpCalls.set(id, {
          name: info.name !== 'tool' || !prev ? info.name : prev.name,
          isWowMcp: Boolean(prev?.isWowMcp || info.isWowMcp),
          isWeb: Boolean(prev?.isWeb || info.isWeb),
          denied: true,
        });
      }
    },
    summarize(externalMcpStats = null) {
      const byName = Object.create(null);
      let totalCalls = 0;
      let webSearchCalls = 0;
      let denialCount = permissionDenials;
      if (externalMcpStats && typeof externalMcpStats === 'object') {
        totalCalls += Math.max(0, Math.round(Number(externalMcpStats.totalCalls) || 0));
        denialCount += Math.max(0, Math.round(Number(externalMcpStats.denialCount) || 0));
        if (externalMcpStats.byName && typeof externalMcpStats.byName === 'object') {
          for (const [k, v] of Object.entries(externalMcpStats.byName)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            const n = Math.max(0, Math.round(Number(v) || 0));
            if (n > 0) byName[k] = (byName[k] || 0) + n;
          }
        }
      }
      const skipWowMcp = Boolean(mcpAuthoritative || externalMcpStats != null);
      for (const entry of acpCalls.values()) {
        if (entry.denied) continue;
        if (entry.isWowMcp && skipWowMcp) continue;
        totalCalls += 1;
        if (entry.name !== '__proto__' && entry.name !== 'constructor' && entry.name !== 'prototype') {
          byName[entry.name] = (byName[entry.name] || 0) + 1;
        }
        if (entry.isWeb) webSearchCalls += 1;
      }
      return { totalCalls, byName, webSearchCalls, denialCount };
    },
  };
}

function attachUsageTelemetry(error, telemetry) {
  if (!error || typeof error !== 'object' || error.usageTelemetry) return error;
  error.usageTelemetry = telemetry;
  return error;
}

const STORE_VERSION = 1;
const MAX_QUARANTINED = 100;

export const acpSessionsFile = () => path.join(env.dataDir, 'acp-sessions.json');

// Checks a `session/request_permission` against the Turn Tool Policy and logs
// a refusal to the shared denials log.
function decidePermission(params, toolCall, policy, onDenied = null) {
  const response = acpPermissionResponse({ ...params, toolCall }, policy);
  const optionId = response?.outcome?.optionId;
  const option = (params?.options || []).find((o) => o?.optionId === optionId);
  if (option && !/^reject/i.test(String(option.kind || ''))) return response;
  try { onDenied?.(toolCall); } catch { /* telemetry only */ }
  recordToolDenial({
    via: 'session/request_permission',
    sessionId: params?.sessionId || null,
    toolCall,
    options: (params?.options || []).map((o) => o?.kind || o?.optionId),
    outcome: response?.outcome || null,
  });
  return response;
}

// Detects ACP generation via `"info" in response` (never `protocolVersion`:
// some v1 servers such as `agy` may report `protocolVersion: 2` while using
// v1 `agentInfo` / `agentCapabilities`).
export function detectAcpVersion(initResult) {
  return initResult && typeof initResult === 'object' && 'info' in initResult ? 'v2' : 'v1';
}

export function extractCapabilities(initResult, protocolGen = detectAcpVersion(initResult)) {
  if (protocolGen === 'v2') {
    const sess = initResult?.capabilities?.session || {};
    const mcp = sess?.mcp;
    return {
      protocolGen: 'v2',
      supportsResume: true,
      supportsAntigravitySystemPromptAppend: Boolean(initResult?._meta?.antigravity?.systemPrompt?.append),
      supportsV2SystemPromptOverride: Boolean(sess?.systemPrompt?.mode?.override),
      supportsCompaction: Boolean(sess?.compaction),
      hasMcpCapsFlag: Boolean(mcp && typeof mcp === 'object'),
      supportsHttpMcp: Boolean(mcp?.http),
      supportsAcpMcp: Boolean(mcp?.acp),
    };
  }
  const ac = initResult?.agentCapabilities || {};
  const mcp = ac?.mcpCapabilities;
  return {
    protocolGen: 'v1',
    supportsResume: Boolean(ac?.sessionCapabilities?.resume),
    supportsAntigravitySystemPromptAppend: Boolean(ac?._meta?.antigravity?.systemPrompt?.append),
    supportsV2SystemPromptOverride: false,
    supportsCompaction: false,
    hasMcpCapsFlag: Boolean(mcp && typeof mcp === 'object'),
    supportsHttpMcp: Boolean(mcp?.http),
    supportsAcpMcp: Boolean(mcp?.acp),
  };
}

export function hashAnchoredPrefix(prefix) {
  return crypto.createHash('sha256').update(String(prefix ?? '')).digest('hex');
}

function defaultStore() {
  return { version: STORE_VERSION, sessions: {}, quarantined: [], handoffs: {} };
}

export function loadAcpSessions(file = acpSessionsFile()) {
  if (!file) return defaultStore();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultStore();
    const sessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
      ? { ...raw.sessions }
      : {};
    const quarantined = Array.isArray(raw.quarantined) ? raw.quarantined.slice(-MAX_QUARANTINED) : [];
    const handoffs = raw.handoffs && typeof raw.handoffs === 'object' && !Array.isArray(raw.handoffs)
      ? { ...raw.handoffs }
      : {};
    return { version: STORE_VERSION, sessions, quarantined, handoffs };
  } catch {
    return defaultStore();
  }
}

export function saveAcpSessions(store, file = acpSessionsFile()) {
  if (!file) return store;
  const clean = {
    version: STORE_VERSION,
    sessions: store?.sessions && typeof store.sessions === 'object' ? store.sessions : {},
    quarantined: Array.isArray(store?.quarantined) ? store.quarantined.slice(-MAX_QUARANTINED) : [],
    handoffs: store?.handoffs && typeof store.handoffs === 'object' ? store.handoffs : {},
  };
  writeAtomic(file, JSON.stringify(clean, null, 2) + '\n');
  return clean;
}

const sessionStoreKey = (provider, chatId) => `${String(provider || 'generic')}::${String(chatId)}`;

function enforceMaxStoredSessions(store, provider, maxSessions) {
  if (maxSessions <= 0) return;
  const entries = Object.entries(store.sessions)
    .filter(([, rec]) => rec && rec.provider === provider && !rec.quarantined);
  if (entries.length <= maxSessions) return;
  entries.sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  const removeCount = entries.length - maxSessions;
  for (let i = 0; i < removeCount; i++) {
    delete store.sessions[entries[i][0]];
  }
}

function selectModelTarget(modelOpt, requestedModel, resolved, matchModelAlias = false) {
  const opts = flattenConfigOptions(modelOpt.options);
  const values = new Set(opts.map((o) => o.value));
  if (values.has(requestedModel)) {
    return {
      targetModel: requestedModel,
      clearEffort: EFFORT_SUFFIX_RE.test(requestedModel),
      overrideEffort: null,
    };
  }
  if (resolved?.model && resolved.model !== requestedModel && values.has(resolved.model)) {
    return { targetModel: resolved.model, clearEffort: true, overrideEffort: null };
  }
  const suffixed = EFFORT_SUFFIX_RE.exec(requestedModel);
  if (suffixed && values.has(suffixed[1])) {
    return {
      targetModel: suffixed[1],
      clearEffort: false,
      overrideEffort: suffixed[2].toLowerCase(),
    };
  }
  if (matchModelAlias && opts.length > 0) {
    const reqLower = requestedModel.toLowerCase();
    const aliasMatch = opts.find((o) => o.value.toLowerCase() === reqLower)
      || opts.find((o) => o.value.toLowerCase().includes(reqLower) || String(o.name || '').toLowerCase().includes(reqLower));
    if (aliasMatch) {
      return {
        targetModel: aliasMatch.value,
        clearEffort: EFFORT_SUFFIX_RE.test(aliasMatch.value),
        overrideEffort: null,
      };
    }
  }
  return {
    targetModel: requestedModel,
    clearEffort: EFFORT_SUFFIX_RE.test(requestedModel),
    overrideEffort: null,
  };
}

async function setSessionModel({
  client,
  protocolGen,
  sessionId,
  getConfigOptions,
  setConfigOptions,
  requestedModel,
  resolved,
  matchModelAlias = false,
  afterResume = false,
  fallbackConfigId = null,
  timeoutMs = 0,
}) {
  const reqOpts = timeoutMs > 0 ? { timeoutMs } : undefined;
  const configOptions = getConfigOptions();
  const modelOpt = findConfigOption(configOptions, 'model');
  if (modelOpt) {
    const { targetModel, clearEffort, overrideEffort } = selectModelTarget(modelOpt, requestedModel, resolved, matchModelAlias);
    if (afterResume || targetModel !== modelOpt.currentValue) {
      try {
        const res = await client.request(
          'session/set_config_option',
          setConfigOptionParams(protocolGen, sessionId, modelOpt, targetModel),
          reqOpts,
        );
        if (Array.isArray(res?.configOptions)) setConfigOptions(res.configOptions);
      } catch (e) {
        if (e?.code !== -32601) throw e;
        await client.request('session/set_model', {
          sessionId,
          modelId: resolved?.model || targetModel,
        }, reqOpts);
      }
    }
    const latestOpt = findConfigOption(getConfigOptions(), 'model');
    return {
      activeModel: latestOpt?.currentValue || targetModel,
      clearEffort,
      overrideEffort,
    };
  }

  if (afterResume && fallbackConfigId) {
    const targetModel = resolved?.model || requestedModel;
    try {
      const res = await client.request(
        'session/set_config_option',
        setConfigOptionParams(protocolGen, sessionId, fallbackConfigId, targetModel),
        reqOpts,
      );
      if (Array.isArray(res?.configOptions)) setConfigOptions(res.configOptions);
      return {
        activeModel: targetModel,
        clearEffort: EFFORT_SUFFIX_RE.test(targetModel),
        overrideEffort: null,
      };
    } catch (e) {
      if (e?.code !== -32601) throw e;
    }
  }

  const legacyModelId = resolved?.model || requestedModel;
  await client.request('session/set_model', { sessionId, modelId: legacyModelId }, reqOpts);
  return {
    activeModel: legacyModelId,
    clearEffort: resolved?.effort === null,
    overrideEffort: null,
  };
}

async function setSessionEffort({
  client,
  protocolGen,
  sessionId,
  getConfigOptions,
  setConfigOptions,
  desiredEffort,
  fallbackEffort,
  afterResume = false,
  fallbackConfigId = null,
  timeoutMs = 0,
}) {
  const reqOpts = timeoutMs > 0 ? { timeoutMs } : undefined;
  const effortOpt = findConfigOption(getConfigOptions(), 'thought_level');
  if (!effortOpt) {
    if (afterResume && fallbackConfigId && desiredEffort) {
      try {
        const res = await client.request(
          'session/set_config_option',
          setConfigOptionParams(protocolGen, sessionId, fallbackConfigId, desiredEffort),
          reqOpts,
        );
        if (Array.isArray(res?.configOptions)) setConfigOptions(res.configOptions);
      } catch (e) {
        if (e?.code !== -32601) throw e;
      }
    }
    return;
  }

  const opts = flattenConfigOptions(effortOpt.options);
  const avail = opts.map((o) => o.value);
  const matched = avail.find((v) => v.toLowerCase() === desiredEffort);
  let targetEffort = matched;
  if (!targetEffort) {
    if (avail.length > 0) {
      const fb = pickFallbackEffort(avail, desiredEffort);
      targetEffort = avail.find((v) => v.toLowerCase() === fb) || fb;
    } else {
      targetEffort = desiredEffort;
    }
  }
  if (!targetEffort || (!afterResume && targetEffort === effortOpt.currentValue)) return;

  try {
    const res = await client.request(
      'session/set_config_option',
      setConfigOptionParams(protocolGen, sessionId, effortOpt, targetEffort),
      reqOpts,
    );
    if (Array.isArray(res?.configOptions)) setConfigOptions(res.configOptions);
  } catch (e) {
    const retry = typeof fallbackEffort === 'function' ? fallbackEffort(e.message, targetEffort, avail) : undefined;
    if (typeof retry === 'string' && retry && retry !== targetEffort) {
      const retryTarget = avail.find((v) => v.toLowerCase() === retry.toLowerCase()) || retry;
      const res = await client.request(
        'session/set_config_option',
        setConfigOptionParams(protocolGen, sessionId, effortOpt, retryTarget),
        reqOpts,
      );
      if (Array.isArray(res?.configOptions)) setConfigOptions(res.configOptions);
    } else if (retry !== null) {
      throw e;
    }
  }
}

async function configureSession({
  client,
  protocolGen = 'v1',
  sessionId,
  getConfigOptions,
  setConfigOptions,
  initialModel = null,
  activeModel = null,
  hadExplicitModel = false,
  model,
  effort,
  resolveModel,
  fallbackEffort,
  matchModelAlias = false,
  afterResume = false,
  knownModelConfigId = null,
  knownEffortConfigId = null,
  timeoutMs = 0,
}) {
  const requestedModel = String(model || '').trim();
  const hasExplicitModel = Boolean(requestedModel && requestedModel !== 'default');
  let desiredEffort = String(effort || '').trim().toLowerCase() || null;
  const resolved = typeof resolveModel === 'function'
    ? resolveModel(model, effort)
    : { model: hasExplicitModel ? requestedModel : null, effort: desiredEffort };

  let nextActiveModel = activeModel;
  let nextHadExplicit = hadExplicitModel;

  if (hasExplicitModel) {
    const mRes = await setSessionModel({
      client,
      protocolGen,
      sessionId,
      getConfigOptions,
      setConfigOptions,
      requestedModel,
      resolved,
      matchModelAlias,
      afterResume,
      fallbackConfigId: knownModelConfigId,
      timeoutMs,
    });
    nextActiveModel = mRes.activeModel;
    nextHadExplicit = true;
    if (mRes.overrideEffort) desiredEffort = mRes.overrideEffort;
    else if (mRes.clearEffort) desiredEffort = null;
  } else if (hadExplicitModel && initialModel) {
    const mRes = await setSessionModel({
      client,
      protocolGen,
      sessionId,
      getConfigOptions,
      setConfigOptions,
      requestedModel: initialModel,
      resolved: { model: initialModel, effort: desiredEffort },
      matchModelAlias,
      afterResume,
      fallbackConfigId: knownModelConfigId,
      timeoutMs,
    });
    nextActiveModel = mRes.activeModel;
    nextHadExplicit = false;
  }

  if (desiredEffort) {
    await setSessionEffort({
      client,
      protocolGen,
      sessionId,
      getConfigOptions,
      setConfigOptions,
      desiredEffort,
      fallbackEffort,
      afterResume,
      fallbackConfigId: knownEffortConfigId,
      timeoutMs,
    });
  }

  const latestOpt = findConfigOption(getConfigOptions(), 'model');
  if (latestOpt?.currentValue) nextActiveModel = latestOpt.currentValue;
  return { activeModel: nextActiveModel, hadExplicitModel: nextHadExplicit, appliedEffort: desiredEffort };
}

function isSessionCorruptionError(error) {
  if (!error?.rpcError) return false;
  const msg = String(error.message || '');
  return /session.*(?:not found|unknown|invalid|expired|closed|corrupt)|corrupt(?:ed)?\s+session|unknown\s+session|invalid\s+session|no such session|cannot resume/i.test(msg);
}

function createTurnCancelledError() {
  const e = err('turnCancelled');
  e.code = 'ACP_CANCELLED';
  return e;
}

// ACP v2 agents (claude-agent-acp 0.117.1) acknowledge `session/prompt` at
// once with only `{ messageId }`, stream the reply afterwards, and end the turn
// with a `state_update` whose state is `idle` and which carries the stopReason.
// v1 agents answer `session/prompt` with the stopReason itself. Call before
// sending the prompt; `finish(promptRes)` resolves to a v1-shaped result. An
// idle seen before this turn ran (a late one from the previous turn) is ignored.
function trackTurnEnd(turn, protocolGen) {
  let resolveIdle;
  const idle = new Promise((resolve) => { resolveIdle = resolve; });
  let running = false;
  let acked = false;
  turn.onState = (u) => {
    if (u?.state === 'running') running = true;
    else if (u?.state === 'idle' && (running || acked)) resolveIdle(u);
  };
  return async function finish(promptRes, inactivityPromise) {
    if (promptRes?.stopReason || protocolGen !== 'v2') return promptRes;
    acked = true;
    const end = await Promise.race([idle, inactivityPromise]);
    return { ...(promptRes || {}), stopReason: end?.stopReason || 'end_turn' };
  };
}

function emitNormalizedUpdate(onUpdate, sid, u, turn, sess) {
  if (!u || typeof u !== 'object') return;
  const sessionId = sid || turn?.sessionId || sess?.sessionId || null;

  if (u.sessionUpdate === 'agent_thought_chunk') {
    const text = extractChunkText(u.content);
    if (text) onUpdate?.({ type: 'thought_delta', sessionId, text });
    return;
  }
  if (u.sessionUpdate === 'agent_message_chunk') {
    const text = extractChunkText(u.content);
    if (text) {
      turn?.chunks.push(text);
      onUpdate?.({ type: 'text_delta', sessionId, text });
    }
    return;
  }
  if (u.sessionUpdate === 'config_option_update') {
    if (Array.isArray(u.configOptions) && sess) {
      sess.configOptions = u.configOptions;
      const modelOpt = findConfigOption(u.configOptions, 'model');
      if (modelOpt?.currentValue) sess.activeModel = modelOpt.currentValue;
    }
    return;
  }
  if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
    const tcId = u.toolCallId;
    const prev = tcId && turn ? turn.toolCalls.get(tcId) : null;
    const merged = { ...(prev || {}), ...u };
    if (tcId && turn) turn.toolCalls.set(tcId, merged);
    turn?.toolTracker?.observeAcpToolCall(merged);
    onUpdate?.({
      type: 'tool_activity',
      sessionId,
      toolCallId: tcId || null,
      status: merged.status || null,
      kind: merged.kind || null,
      name: merged.name || null,
      title: merged.title || null,
      rawInput: merged.rawInput ?? null,
      locations: merged.locations ?? null,
    });
    return;
  }
  if (u.sessionUpdate === 'usage_update') {
    const ctx = acpContextUsage(u);
    if (ctx) {
      if (turn) turn.contextUsage = ctx;
      if (sess) sess.contextUsage = ctx;
      onUpdate?.({ type: 'usage_update', sessionId, ...ctx });
    }
    const candidate = u.usage || u._meta?.usage || u;
    const parsed = acpUsage(candidate, { inputMode: turn?.inputMode || 'auto' });
    if (parsed && turn) turn.lastUsage = candidate;
    return;
  }
  if (u.sessionUpdate === 'compaction_update') {
    if (u.status === 'completed' && sess) sess.contextUsage = null;
    onUpdate?.({
      type: 'compaction_update',
      sessionId,
      status: u.status || null,
      ...(u.summary !== undefined ? { summary: u.summary } : {}),
    });
    return;
  }
  if (u.sessionUpdate === 'state_update') {
    if (u.usage) {
      const parsed = acpUsage(u.usage, { inputMode: turn?.inputMode || 'auto' });
      if (parsed && turn) turn.lastUsage = u.usage;
    }
    turn?.onState?.(u);
    onUpdate?.({
      type: 'status',
      sessionId,
      state: u.state || null,
      ...(u.stopReason ? { stopReason: u.stopReason } : {}),
    });
    return;
  }
  if (u.sessionUpdate === 'available_commands_update') {
    const commands = Array.isArray(u.availableCommands) ? u.availableCommands : [];
    if (sess) sess.availableCommands = commands;
    onUpdate?.({ type: 'status', sessionId, state: 'commands', commands });
    return;
  }
  if (u.sessionUpdate === 'session_info_update' || u.sessionUpdate === 'plan') {
    onUpdate?.({ type: 'status', sessionId, state: u.sessionUpdate, info: u });
  }
}

// Runs a prompt on a one-shot ACP stdio subprocess (ephemeral, no sessionKey).
async function runEphemeralPrompt(opts) {
  const {
    bin,
    args = ['acp', '--stdio'],
    cwd = os.tmpdir(),
    env: childEnv = process.env,
    shell,
    clientInfo = { name: 'forever-ai-companion', version: 'unknown' },
    initializeParams = null,
    validateInit = null,
    buildSessionParams = null,
    validateResult = null,
    prompt,
    buildPrompt = null,
    model,
    effort,
    webSearch = false,
    allowTool = null,
    allowedMcpTools = null,
    onMcpMessage = null,
    mcpServers = [],
    sessionMeta = null,
    resolveModel = null,
    fallbackEffort = null,
    matchModelAlias = false,
    inputMode = 'auto',
    mcpAuthoritative = false,
    externalToolTelemetry = null,
    timeoutMs = 180000,
    inactivityTimeoutMs = timeoutMs,
    onUpdate = null,
    timers = null,
  } = opts;
  const setTimer = timers?.setTimeout || setTimeout;
  const clearTimer = timers?.clearTimeout || clearTimeout;

  let sessionId = null;
  let configOptions = null;
  let activeModel = null;
  let appliedEffort = effort || null;
  let protocolGen = 'v1';
  let collecting = false;
  let turnStderr = '';
  let inactivityTimer = null;
  let inPermission = 0;
  let rejectInactivity = null;

  const turnState = {
    sessionId: null,
    chunks: [],
    toolCalls: new Map(),
    toolTracker: createTurnToolTracker({ mcpAuthoritative }),
    lastUsage: null,
    contextUsage: null,
    inputMode,
  };

  const clearInactivity = () => {
    if (inactivityTimer) {
      clearTimer(inactivityTimer);
      inactivityTimer = null;
    }
  };
  const armInactivity = () => {
    clearInactivity();
    if (!collecting || inactivityTimeoutMs <= 0 || inPermission > 0) return;
    inactivityTimer = setTimer(() => {
      if (!collecting) return;
      if (sessionId) client?.notify('session/cancel', { sessionId });
      const e = err('tooSlow', { bin });
      e.code = 'ACP_TIMEOUT';
      rejectInactivity?.(e);
    }, inactivityTimeoutMs);
    inactivityTimer?.unref?.();
  };

  let client;
  client = createAcpClient({
    bin,
    args,
    cwd,
    env: childEnv,
    shell,
    timeoutMs: 0,
    onActivity() {
      armInactivity();
    },
    onStderr(chunk) {
      turnStderr = (turnStderr + chunk).slice(-8192);
    },
    onNotification(method, params) {
      if (method !== 'session/update') return;
      if (sessionId && params?.sessionId && params.sessionId !== sessionId) return;
      if (!collecting && params?.update?.sessionUpdate === 'agent_message_chunk') return;
      emitNormalizedUpdate(onUpdate, params?.sessionId || sessionId, params?.update, turnState, {
        get configOptions() { return configOptions; },
        set configOptions(v) { configOptions = v; },
        get activeModel() { return activeModel; },
        set activeModel(v) { activeModel = v; },
      });
    },
    async onRequest(method, params) {
      if (method === 'session/request_permission') {
        inPermission++;
        clearInactivity();
        try {
          const tcId = params?.toolCall?.toolCallId;
          const prev = tcId ? turnState.toolCalls.get(tcId) : null;
          const mergedToolCall = { ...(prev || {}), ...(params?.toolCall || {}) };
          return decidePermission(
            params,
            mergedToolCall,
            { allowWeb: webSearch, allowTool, allowedMcpTools },
            (tc) => turnState.toolTracker.recordPermissionDenial(tc),
          );
        } finally {
          inPermission = Math.max(0, inPermission - 1);
          armInactivity();
        }
      }
      if (method === 'mcp/message' && typeof onMcpMessage === 'function') {
        inPermission++;
        clearInactivity();
        try {
          return await onMcpMessage(params, {
            sessionId: params?.sessionId || sessionId,
            onUpdate,
            // The turn runs only while the prompt is in flight; its Turn Tool
            // Policy is checked where the MCP call lands (#51).
            turnActive: collecting,
            toolPolicy: { allowWeb: webSearch, allowTool, allowedMcpTools },
          });
        } finally {
          inPermission = Math.max(0, inPermission - 1);
          armInactivity();
        }
      }
      if ((method === 'mcp/connect' || method === 'mcp/disconnect') && typeof onMcpMessage === 'function') {
        return {};
      }
      const missing = new Error('Method not found');
      missing.rpcCode = -32601;
      throw missing;
    },
  });

  try {
    const reqOpts = timeoutMs > 0 ? { timeoutMs } : undefined;
    const initPayload = typeof initializeParams === 'function'
      ? initializeParams(clientInfo)
      : (initializeParams || { protocolVersion: 1, clientCapabilities: {}, clientInfo });
    const initResult = await client.request('initialize', initPayload, reqOpts);
    protocolGen = detectAcpVersion(initResult);
    const capabilities = extractCapabilities(initResult, protocolGen);
    await validateInit?.(initResult, protocolGen, capabilities);

    const extraSession = typeof buildSessionParams === 'function'
      ? buildSessionParams({ isNewSession: true, isResume: false, capabilities, initResult })
      : {};
    const sessionParams = {
      cwd,
      mcpServers,
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
      ...extraSession,
    };
    const session = await client.request('session/new', sessionParams, reqOpts);
    sessionId = session?.sessionId || null;
    if (!sessionId) throw new Error('ACP session/new returned no sessionId');
    turnState.sessionId = sessionId;

    configOptions = Array.isArray(session.configOptions) ? session.configOptions : null;
    activeModel = findConfigOption(configOptions, 'model')?.currentValue || session.models?.currentModelId || null;

    const cfgRes = await configureSession({
      client,
      protocolGen,
      sessionId,
      getConfigOptions: () => configOptions,
      setConfigOptions: (next) => { configOptions = next; },
      initialModel: activeModel,
      activeModel,
      model,
      effort,
      resolveModel,
      fallbackEffort,
      matchModelAlias,
      timeoutMs,
    });
    activeModel = cfgRes.activeModel;
    appliedEffort = cfgRes.appliedEffort ?? (effort || null);

    const promptText = typeof buildPrompt === 'function'
      ? buildPrompt({
        isNewSession: true,
        isResumedSession: false,
        turnCount: 0,
        sessionId,
        state: { lastMemoryRev: null },
        capabilities,
        initResult,
      })
      : String(prompt ?? '');

    collecting = true;
    armInactivity();
    const inactivityPromise = new Promise((_, reject) => { rejectInactivity = reject; });
    const finishTurn = trackTurnEnd(turnState, protocolGen);
    const promptReq = client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: String(promptText ?? '') }],
    });
    let promptRes;
    try {
      promptRes = await Promise.race([promptReq, inactivityPromise]);
      promptRes = await finishTurn(promptRes, inactivityPromise);
    } finally {
      clearInactivity();
      collecting = false;
    }

    const latestOpt = findConfigOption(configOptions, 'model');
    if (latestOpt?.currentValue) activeModel = latestOpt.currentValue;
    const rawUsage = promptRes?.usage || promptRes?._meta?.usage || turnState.lastUsage || null;

    const out = {
      text: turnState.chunks.join(''),
      stopReason: promptRes?.stopReason || null,
      model: activeModel,
      usage: acpUsage(rawUsage, { inputMode }),
      rawUsage,
      effort: appliedEffort,
      contextUsage: turnState.contextUsage,
      diagnostics: [turnStderr.trim(), client.getDiagnostics()].filter(Boolean).join('\n'),
      meta: promptRes?._meta || null,
      configOptions,
      initResult,
      protocolGen,
      sessionId,
      isNewSession: true,
      reusedSession: false,
      resumedSession: false,
      compactionSource: null,
      toolTelemetry: turnState.toolTracker.summarize(externalToolTelemetry),
    };
    try {
      validateResult?.(out);
    } catch (e) {
      attachUsageTelemetry(e, {
        usage: out.usage,
        rawUsage,
        contextUsage: out.contextUsage,
        resolvedModel: activeModel,
        effort: appliedEffort,
        protocolGen,
        sessionId,
        isNewSession: true,
        reusedSession: false,
        resumedSession: false,
        turnIndex: 1,
        compactionSource: null,
        tools: out.toolTelemetry,
        replyChars: out.text.length,
      });
      throw e;
    }
    return out;
  } catch (e) {
    const partialRaw = turnState.lastUsage || null;
    attachUsageTelemetry(e, {
      usage: acpUsage(partialRaw, { inputMode }),
      rawUsage: partialRaw,
      contextUsage: turnState.contextUsage,
      resolvedModel: activeModel,
      effort: appliedEffort,
      protocolGen,
      sessionId,
      isNewSession: true,
      reusedSession: false,
      resumedSession: false,
      turnIndex: 1,
      compactionSource: null,
      tools: turnState.toolTracker.summarize(externalToolTelemetry),
      replyChars: turnState.chunks.join('').length,
    });
    throw e;
  } finally {
    clearInactivity();
    await client.close();
  }
}

// Persistent ACP engine managing warm shared provider subprocesses, atomic
// session persistence, session/resume recovery, and out-of-band cancellation.
export function createAcpEngine({
  idleTimeoutMs = 15 * 60 * 1000,
  maxSessions = 60,
  storeFile = undefined,
  defaultCancelGraceMs = 1500,
  catalog = defaultCatalog, // the Model Catalog that learns from every session/new and session/resume
  timers = null,
} = {}) {
  const setTimer = timers?.setTimeout || setTimeout;
  const clearTimer = timers?.clearTimeout || clearTimeout;
  const servers = new Map(); // serverKey -> ServerEntry
  const locks = new Map();   // serverKey -> Promise chain
  const closing = new Set(); // in-flight evictServer promises
  const inflightTurns = new Set(); // active/queued turns before and during getOrCreateServer
  const handoffs = new Map(); // sessionStoreKey -> { summary, charKey, source, createdAt }

  const resolveStoreFile = () => (storeFile === undefined ? acpSessionsFile() : storeFile);
  const makeServerKey = ({ provider = 'generic', bin, args, cwd }) => JSON.stringify([provider, bin, args, cwd]);

  const getHandoffRecord = (provider, chatId) => {
    if (!chatId) return null;
    const key = sessionStoreKey(provider, chatId);
    if (handoffs.has(key)) return handoffs.get(key);
    const file = resolveStoreFile();
    if (!file) return null;
    const store = loadAcpSessions(file);
    const rec = store?.handoffs?.[key] || null;
    if (rec) handoffs.set(key, rec);
    return rec;
  };

  const clearHandoffRecord = (provider, chatId) => {
    if (!chatId) return;
    const key = sessionStoreKey(provider, chatId);
    handoffs.delete(key);
    const file = resolveStoreFile();
    if (file) {
      const store = loadAcpSessions(file);
      if (store.handoffs?.[key]) {
        delete store.handoffs[key];
        saveAcpSessions(store, file);
      }
    }
  };

  const setHandoffRecord = (provider, chatId, handoff) => {
    if (!chatId || !handoff) return;
    const key = sessionStoreKey(provider, chatId);
    handoffs.set(key, handoff);
    for (const server of servers.values()) {
      if (!provider || server.provider === provider) {
        server.sessions.delete(chatId);
      }
    }
    const file = resolveStoreFile();
    if (file) {
      const store = loadAcpSessions(file);
      if (!store.handoffs || typeof store.handoffs !== 'object') store.handoffs = {};
      store.handoffs[key] = handoff;
      delete store.sessions[key];
      saveAcpSessions(store, file);
    }
  };

  const clearIdle = (server) => {
    if (server?.idleTimer) {
      clearTimer(server.idleTimer);
      server.idleTimer = null;
    }
  };

  const evictServer = (server, { kill = false } = {}) => {
    if (!server) return Promise.resolve();
    clearIdle(server);
    server.closed = true;
    if (servers.get(server.key) === server) servers.delete(server.key);
    server.sessions.clear();
    server.activeTurns.clear();
    server.pendingTurns.clear();
    const p = Promise.resolve()
      .then(() => (kill ? server.client.kill() : server.client.close()))
      .catch(() => {});
    closing.add(p);
    p.finally(() => closing.delete(p));
    return p;
  };

  const scheduleIdle = (server) => {
    clearIdle(server);
    if (!server || server.closed || idleTimeoutMs <= 0 || server.activeTurns.size > 0) return;
    server.idleTimer = setTimer(() => {
      evictServer(server).catch(() => {});
    }, idleTimeoutMs);
    server.idleTimer?.unref?.();
  };

  const evictOldestSessions = (server) => {
    while (maxSessions > 0 && server.sessions.size > maxSessions) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, s] of server.sessions) {
        if (s.lastUsedAt < oldestAt) {
          oldestAt = s.lastUsedAt;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      server.sessions.delete(oldestKey);
    }
  };

  const findTurn = (server, sid) => {
    if (sid && server.activeTurns.has(sid)) return server.activeTurns.get(sid);
    if (!sid && server.activeTurns.size === 1) return server.activeTurns.values().next().value;
    return null;
  };

  const findSessionById = (server, sid) => {
    if (!sid) return null;
    for (const entry of server.sessions.values()) {
      if (entry.sessionId === sid) return entry;
    }
    return null;
  };

  const quarantineSession = (provider, chatId, sessionId, reason) => {
    const file = resolveStoreFile();
    if (!file || !chatId) return;
    const store = loadAcpSessions(file);
    const key = sessionStoreKey(provider, chatId);
    const prev = store.sessions[key];
    if (prev && prev.sessionId === sessionId) {
      delete store.sessions[key];
    }
    store.quarantined.push({
      provider,
      chatId,
      sessionId,
      reason: String(reason || 'corrupted').slice(0, 200),
      at: Date.now(),
    });
    saveAcpSessions(store, file);
  };

  const persistSessionRecord = (provider, chatId, entry) => {
    const file = resolveStoreFile();
    if (!file || !chatId || !entry?.sessionId) return;
    const store = loadAcpSessions(file);
    const key = sessionStoreKey(provider, chatId);
    const modelOpt = findConfigOption(entry.configOptions, 'model');
    const effortOpt = findConfigOption(entry.configOptions, 'thought_level');
    store.sessions[key] = {
      chatId,
      provider,
      sessionId: entry.sessionId,
      anchoredPrefixHash: entry.anchoredPrefixHash ?? null,
      lastTurnId: entry.lastTurnId ?? null,
      model: entry.activeModel ?? null,
      effort: entry.activeEffort ?? null,
      modelConfigId: configOptionId(modelOpt) || entry.modelConfigId || null,
      effortConfigId: configOptionId(effortOpt) || entry.effortConfigId || null,
      turnCount: entry.turnCount,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      contextUsage: entry.contextUsage ?? null,
      contextState: entry.contextState || { lastMemoryRev: null },
      quarantined: false,
    };
    enforceMaxStoredSessions(store, provider, maxSessions);
    saveAcpSessions(store, file);
  };

  const getOrCreateServer = async ({
    provider,
    bin,
    args,
    cwd,
    env: childEnv,
    shell,
    clientInfo,
    initializeParams,
    validateInit,
    timeoutMs,
  }) => {
    const key = makeServerKey({ provider, bin, args, cwd });
    const existing = servers.get(key);
    if (existing && !existing.closed && !existing.client.isClosed()) {
      clearIdle(existing);
      return existing;
    }
    if (existing) await evictServer(existing);

    const server = {
      key,
      provider,
      bin,
      client: null,
      initResult: null,
      protocolGen: 'v1',
      capabilities: null,
      sessions: new Map(),     // sessionKey -> SessionEntry
      activeTurns: new Map(),  // sessionId -> TurnState
      pendingTurns: new Map(), // sessionKey -> TurnState (before sessionId / during lock)
      mcpMessageHandler: null,
      idleTimer: null,
      closed: false,
    };

    const client = createAcpClient({
      bin,
      args,
      cwd,
      env: childEnv,
      shell,
      timeoutMs: 0,
      onActivity() {
        for (const turn of server.activeTurns.values()) {
          turn.touchActivity?.();
        }
      },
      onStderr(chunk) {
        for (const turn of server.activeTurns.values()) {
          turn.stderrBuf = (turn.stderrBuf + chunk).slice(-8192);
        }
      },
      onNotification(method, params) {
        if (method !== 'session/update') return;
        const sid = params?.sessionId;
        const turn = findTurn(server, sid);
        const sess = findSessionById(server, sid);
        emitNormalizedUpdate(turn?.onUpdate, sid, params?.update, turn, sess);
      },
      async onRequest(method, params) {
        if (method === 'session/request_permission') {
          const turn = findTurn(server, params?.sessionId);
          turn?.pauseInactivity?.();
          try {
            const tcId = params?.toolCall?.toolCallId;
            const prev = tcId && turn ? turn.toolCalls.get(tcId) : null;
            const mergedToolCall = { ...(prev || {}), ...(params?.toolCall || {}) };
            return decidePermission(
              params,
              mergedToolCall,
              {
                allowWeb: Boolean(turn?.webSearch),
                allowTool: turn?.allowTool || null,
                allowedMcpTools: turn?.allowedMcpTools || null,
              },
              (tc) => turn?.toolTracker?.recordPermissionDenial(tc),
            );
          } finally {
            turn?.resumeInactivity?.();
          }
        }
        if (method === 'mcp/message') {
          const turn = findTurn(server, params?.sessionId);
          const handler = turn?.onMcpMessage || server.mcpMessageHandler;
          if (typeof handler === 'function') {
            turn?.pauseInactivity?.();
            try {
              return await handler(params, {
                sessionId: params?.sessionId || turn?.sessionId || null,
                onUpdate: turn?.onUpdate || null,
                // Outside a turn (e.g. discovery during session/new) the
                // fallback handler answers, but `tools/call` is refused; inside
                // one, the turn's own Turn Tool Policy is checked (#51).
                turnActive: Boolean(turn),
                toolPolicy: turn
                  ? { allowWeb: Boolean(turn.webSearch), allowTool: turn.allowTool || null, allowedMcpTools: turn.allowedMcpTools || null }
                  : null,
              });
            } finally {
              turn?.resumeInactivity?.();
            }
          }
        }
        if ((method === 'mcp/connect' || method === 'mcp/disconnect') && server.mcpMessageHandler) {
          return {};
        }
        const missing = new Error('Method not found');
        missing.rpcCode = -32601;
        throw missing;
      },
      onClose() {
        clearIdle(server);
        server.closed = true;
        if (servers.get(key) === server) servers.delete(key);
        server.sessions.clear();
        server.activeTurns.clear();
        server.pendingTurns.clear();
      },
    });
    server.client = client;

    try {
      const initPayload = typeof initializeParams === 'function'
        ? initializeParams(clientInfo)
        : (initializeParams || { protocolVersion: 1, clientCapabilities: {}, clientInfo });
      server.initResult = await client.request('initialize', initPayload, timeoutMs > 0 ? { timeoutMs } : undefined);
      server.protocolGen = detectAcpVersion(server.initResult);
      server.capabilities = extractCapabilities(server.initResult, server.protocolGen);
      await validateInit?.(server.initResult, server.protocolGen, server.capabilities);
    } catch (e) {
      await evictServer(server, { kill: e?.code === 'ACP_TIMEOUT' });
      throw e;
    }

    servers.set(key, server);
    return server;
  };

  const withServerLock = (key, fn) => {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    locks.set(key, tail);
    tail.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  };

  return {
    async prompt(opts = {}) {
      const {
        provider = 'generic',
        sessionKey = null,
        anchoredPrefix = undefined,
        contextKey = undefined,
        lastTurnId = undefined,
        turnId = undefined,
        bin,
        args = ['acp', '--stdio'],
        cwd = os.tmpdir(),
        env: childEnv = process.env,
        shell,
        clientInfo = { name: 'forever-ai-companion', version: 'unknown' },
        initializeParams = null,
        validateInit = null,
        buildSessionParams = null,
        validateResult = null,
        prompt,
        buildPrompt = null,
        model,
        effort,
        webSearch = false,
        allowTool = null,
        allowedMcpTools = null,
        onMcpMessage = null,
        mcpServers = [],
        sessionMeta = null,
        resolveModel = null,
        fallbackEffort = null,
        inputMode = 'auto',
        mcpAuthoritative = false,
        externalToolTelemetry = null,
        onAttemptReset = null,
        supportsResume = true,
        recycleOnCancel = false,
        cancelGraceMs = defaultCancelGraceMs,
        timeoutMs = 180000,
        inactivityTimeoutMs = timeoutMs,
        shouldResetOnError = null,
        onUpdate = null,
        onSessionActive = null,
        internal = false,
      } = opts;

      if (!sessionKey) {
        return runEphemeralPrompt(timers && !opts.timers ? { ...opts, timers } : opts);
      }

      const key = makeServerKey({ provider, bin, args, cwd });
      const prefixHash = anchoredPrefix !== undefined
        ? hashAnchoredPrefix(anchoredPrefix)
        : (contextKey !== undefined ? hashAnchoredPrefix(contextKey) : null);

      const pendingControl = {
        provider,
        sessionKey,
        sessionId: null,
        server: null,
        cancelled: false,
        promptSent: false,
        isInternal: Boolean(internal),
        recycleOnCancel,
        cancelGraceMs,
        onUpdate,
        resolveBarrier: null,
        resolveDone: null,
      };
      pendingControl.sendBarrier = new Promise((resolve) => { pendingControl.resolveBarrier = resolve; });
      pendingControl.promptDone = new Promise((resolve) => { pendingControl.resolveDone = resolve; });
      inflightTurns.add(pendingControl);

      return withServerLock(key, async () => {
        try {
          if (pendingControl.cancelled) throw createTurnCancelledError();
          const server = await getOrCreateServer({
            provider,
            bin,
            args,
            cwd,
            env: childEnv,
            shell,
            clientInfo,
            initializeParams,
            validateInit,
            timeoutMs,
          });
          pendingControl.server = server;
          if (pendingControl.cancelled) throw createTurnCancelledError();
          server.pendingTurns.set(sessionKey, pendingControl);
          server.mcpMessageHandler = onMcpMessage || null;

        const baseSessionParams = {
          cwd,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        };

        const shouldRollover = (rec) => {
          if (!rec || rec.quarantined || rec.turnCount <= 0) return true;
          if (!internal && prefixHash !== null && rec.anchoredPrefixHash !== prefixHash) return true;
          if (!internal && lastTurnId !== undefined && rec.lastTurnId !== null && rec.lastTurnId !== undefined && rec.lastTurnId !== lastTurnId) {
            return true;
          }
          return false;
        };

        const runTurn = async (mode) => {
          if (pendingControl.cancelled) throw createTurnCancelledError();

          let entry = mode === 'reuse' ? server.sessions.get(sessionKey) : null;
          let isNewSession = false;
          let isResumedSession = false;

          if (mode === 'resume') {
            const file = resolveStoreFile();
            const store = file ? loadAcpSessions(file) : null;
            const persisted = store?.sessions?.[sessionStoreKey(provider, sessionKey)];
            if (persisted && !shouldRollover(persisted) && supportsResume && server.capabilities?.supportsResume) {
              try {
                const extraResume = typeof buildSessionParams === 'function'
                  ? buildSessionParams({ isNewSession: false, isResume: true, capabilities: server.capabilities, initResult: server.initResult })
                  : {};
                const resumed = await server.client.request(
                  'session/resume',
                  { sessionId: persisted.sessionId, ...baseSessionParams, ...extraResume },
                  timeoutMs > 0 ? { timeoutMs } : undefined,
                );
                const resumedId = resumed?.sessionId || persisted.sessionId;
                const configOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : null;
                catalog.observe(provider, configOptions, resumed?.models);
                const initialModel = findConfigOption(configOptions, 'model')?.currentValue
                  || resumed?.models?.currentModelId
                  || null;
                entry = {
                  sessionId: resumedId,
                  configOptions,
                  initialModel,
                  activeModel: initialModel,
                  activeEffort: null,
                  hadExplicitModel: Boolean(persisted.model && persisted.model !== 'default'),
                  modelConfigId: persisted.modelConfigId || null,
                  effortConfigId: persisted.effortConfigId || null,
                  anchoredPrefixHash: persisted.anchoredPrefixHash,
                  lastTurnId: persisted.lastTurnId ?? null,
                  turnCount: persisted.turnCount,
                  createdAt: persisted.createdAt || Date.now(),
                  lastUsedAt: Date.now(),
                  contextUsage: persisted.contextUsage ?? null,
                  contextState: persisted.contextState ? structuredClone(persisted.contextState) : { lastMemoryRev: null },
                  availableCommands: [],
                };
                server.sessions.set(sessionKey, entry);
                evictOldestSessions(server);
                isResumedSession = true;
              } catch (resumeErr) {
                if (
                  resumeErr?.code === 'ACP_TIMEOUT'
                  || resumeErr?.code === 'ACP_CLOSED'
                  || resumeErr?.code === 'ACP_SPAWN_ERROR'
                  || server.closed
                  || server.client.isClosed()
                  || (typeof shouldResetOnError === 'function' && shouldResetOnError(resumeErr))
                ) {
                  throw resumeErr;
                }
                quarantineSession(provider, sessionKey, persisted.sessionId, resumeErr.message);
                entry = null;
              }
            }
          }

          if (!entry) {
            if (pendingControl.cancelled) throw createTurnCancelledError();
            const extraNew = typeof buildSessionParams === 'function'
              ? buildSessionParams({ isNewSession: true, isResume: false, capabilities: server.capabilities, initResult: server.initResult })
              : {};
            const created = await server.client.request(
              'session/new',
              { ...baseSessionParams, ...extraNew },
              timeoutMs > 0 ? { timeoutMs } : undefined,
            );
            const sessionId = created?.sessionId || null;
            if (!sessionId) throw new Error('ACP session/new returned no sessionId');
            const configOptions = Array.isArray(created.configOptions) ? created.configOptions : null;
            catalog.observe(provider, configOptions, created.models);
            const initialModel = findConfigOption(configOptions, 'model')?.currentValue
              || created.models?.currentModelId
              || null;
            entry = {
              sessionId,
              configOptions,
              initialModel,
              activeModel: initialModel,
              activeEffort: null,
              hadExplicitModel: false,
              modelConfigId: configOptionId(findConfigOption(configOptions, 'model')),
              effortConfigId: configOptionId(findConfigOption(configOptions, 'thought_level')),
              anchoredPrefixHash: prefixHash,
              lastTurnId: null,
              turnCount: 0,
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              contextUsage: null,
              contextState: { lastMemoryRev: null },
              availableCommands: [],
            };
            server.sessions.set(sessionKey, entry);
            evictOldestSessions(server);
            isNewSession = true;
          }

          pendingControl.sessionId = entry.sessionId;
          onSessionActive?.(entry.sessionId);
          if (pendingControl.cancelled) throw createTurnCancelledError();

          const cfgRes = await configureSession({
            client: server.client,
            protocolGen: server.protocolGen,
            sessionId: entry.sessionId,
            getConfigOptions: () => entry.configOptions,
            setConfigOptions: (next) => { entry.configOptions = next; },
            initialModel: entry.initialModel,
            activeModel: entry.activeModel,
            hadExplicitModel: entry.hadExplicitModel,
            model,
            effort,
            resolveModel,
            fallbackEffort,
            matchModelAlias: Boolean(catalog.matchesAlias?.(provider)),
            afterResume: isResumedSession,
            knownModelConfigId: entry.modelConfigId || 'model',
            knownEffortConfigId: entry.effortConfigId || 'thought_level',
            timeoutMs,
          });
          entry.activeModel = cfgRes.activeModel;
          entry.hadExplicitModel = cfgRes.hadExplicitModel;
          entry.activeEffort = cfgRes.appliedEffort ?? entry.activeEffort;
          const mOpt = findConfigOption(entry.configOptions, 'model');
          const eOpt = findConfigOption(entry.configOptions, 'thought_level');
          if (mOpt) entry.modelConfigId = configOptionId(mOpt) || entry.modelConfigId;
          if (eOpt) entry.effortConfigId = configOptionId(eOpt) || entry.effortConfigId;

          if (pendingControl.cancelled) throw createTurnCancelledError();

          // Snapshot volatile context state; commit only after turn completes cleanly.
          const workingState = structuredClone(entry.contextState || { lastMemoryRev: null });
          const pendingHandoff = !internal && isNewSession ? getHandoffRecord(provider, sessionKey) : null;
          const promptText = typeof buildPrompt === 'function'
            ? buildPrompt({
              isNewSession,
              isResumedSession,
              turnCount: entry.turnCount,
              sessionId: entry.sessionId,
              state: workingState,
              capabilities: server.capabilities,
              initResult: server.initResult,
              pendingHandoff,
            })
            : String(prompt ?? '');

          let inactivityTimer = null;
          let inPermission = 0;
          let rejectInactivity = null;
          const inactivityPromise = new Promise((_, reject) => { rejectInactivity = reject; });

          const turnState = {
            sessionId: entry.sessionId,
            chunks: [],
            toolCalls: new Map(),
            toolTracker: createTurnToolTracker({ mcpAuthoritative }),
            lastUsage: null,
            contextUsage: null,
            stderrBuf: '',
            webSearch,
            allowTool,
            allowedMcpTools,
            onMcpMessage,
            inputMode,
            onUpdate,
            clearInactivity() {
              if (inactivityTimer) {
                clearTimer(inactivityTimer);
                inactivityTimer = null;
              }
            },
            armInactivity() {
              turnState.clearInactivity();
              if (inactivityTimeoutMs <= 0 || inPermission > 0 || turnState.settled) return;
              inactivityTimer = setTimer(() => {
                if (turnState.settled) return;
                turnState.settled = true;
                server.client.notify('session/cancel', { sessionId: entry.sessionId });
                const e = err('tooSlow', { bin });
                e.code = 'ACP_TIMEOUT';
                rejectInactivity?.(e);
              }, inactivityTimeoutMs);
              inactivityTimer?.unref?.();
            },
            touchActivity() {
              turnState.armInactivity();
            },
            pauseInactivity() {
              inPermission++;
              turnState.clearInactivity();
            },
            resumeInactivity() {
              inPermission = Math.max(0, inPermission - 1);
              turnState.armInactivity();
            },
            settled: false,
          };

          if (pendingControl.cancelled) throw createTurnCancelledError();

          server.activeTurns.set(entry.sessionId, turnState);
          turnState.armInactivity();
          const buildPartialTelemetry = (rawOverride = undefined) => {
            const rawU = rawOverride !== undefined ? rawOverride : (turnState.lastUsage || null);
            return {
              usage: acpUsage(rawU, { inputMode }),
              rawUsage: rawU,
              contextUsage: turnState.contextUsage ?? entry.contextUsage ?? null,
              resolvedModel: entry.activeModel ?? null,
              effort: cfgRes.appliedEffort ?? entry.activeEffort ?? (effort || null),
              protocolGen: server.protocolGen,
              sessionId: entry.sessionId,
              isNewSession: Boolean(isNewSession),
              reusedSession: !isNewSession,
              resumedSession: Boolean(isResumedSession),
              turnIndex: internal ? entry.turnCount : (entry.turnCount + 1),
              compactionSource: pendingHandoff?.source || null,
              tools: turnState.toolTracker.summarize(externalToolTelemetry),
              replyChars: turnState.chunks.join('').length,
            };
          };
          let promptRes;
          const finishTurn = trackTurnEnd(turnState, server.protocolGen);
          try {
            const promptReq = server.client.request('session/prompt', {
              sessionId: entry.sessionId,
              prompt: [{ type: 'text', text: String(promptText ?? '') }],
            });
            pendingControl.promptSent = true;
            pendingControl.resolveBarrier();
            promptRes = await Promise.race([promptReq, inactivityPromise]);
            promptRes = await finishTurn(promptRes, inactivityPromise);
          } catch (promptErr) {
            attachUsageTelemetry(promptErr, buildPartialTelemetry());
            throw promptErr;
          } finally {
            turnState.settled = true;
            turnState.clearInactivity();
            server.activeTurns.delete(entry.sessionId);
          }

          if (pendingControl.cancelled || promptRes?.stopReason === 'cancelled') {
            const rawCancel = promptRes?.usage || promptRes?._meta?.usage || turnState.lastUsage || null;
            throw attachUsageTelemetry(createTurnCancelledError(), buildPartialTelemetry(rawCancel));
          }

          const latestOpt = findConfigOption(entry.configOptions, 'model');
          if (latestOpt?.currentValue) entry.activeModel = latestOpt.currentValue;
          const rawUsage = promptRes?.usage || promptRes?._meta?.usage || turnState.lastUsage || null;
          const resolvedEffort = cfgRes.appliedEffort ?? entry.activeEffort ?? (effort || null);
          const toolTelemetry = turnState.toolTracker.summarize(externalToolTelemetry);
          const compactionSource = pendingHandoff?.source || null;

          const out = {
            text: turnState.chunks.join(''),
            stopReason: promptRes?.stopReason || null,
            model: entry.activeModel,
            usage: acpUsage(rawUsage, { inputMode }),
            rawUsage,
            effort: resolvedEffort,
            contextUsage: turnState.contextUsage ?? entry.contextUsage,
            diagnostics: [turnState.stderrBuf.trim(), server.client.getDiagnostics()].filter(Boolean).join('\n'),
            meta: promptRes?._meta || null,
            configOptions: entry.configOptions,
            initResult: server.initResult,
            protocolGen: server.protocolGen,
            sessionId: entry.sessionId,
            turnCount: internal ? entry.turnCount : (entry.turnCount + 1),
            isNewSession: Boolean(isNewSession),
            reusedSession: !isNewSession,
            resumedSession: isResumedSession,
            compactionSource,
            toolTelemetry,
          };

          // Let adapter validate/reject before committing session state (e.g. QUOTA_EXHAUSTED -> refusal).
          try {
            validateResult?.(out);
            if (out.stopReason === 'refusal' && !out.text.trim()) {
              throw err('refused');
            }
          } catch (valErr) {
            attachUsageTelemetry(valErr, buildPartialTelemetry(rawUsage));
            throw valErr;
          }

          if (internal) {
            entry.lastUsedAt = Date.now();
            entry.contextUsage = out.contextUsage ?? entry.contextUsage;
            return out;
          }

          // Commit volatile deltas and persist atomically.
          entry.contextState = workingState;
          entry.turnCount += 1;
          entry.lastTurnId = turnId ?? entry.lastTurnId;
          entry.lastUsedAt = Date.now();
          entry.contextUsage = out.contextUsage ?? entry.contextUsage;
          entry.anchoredPrefixHash = prefixHash ?? entry.anchoredPrefixHash;
          persistSessionRecord(provider, sessionKey, entry);
          if (pendingHandoff) {
            clearHandoffRecord(provider, sessionKey);
          }

          return out;
        };

        const warmEntry = server.sessions.get(sessionKey);
        const canReuseWarm = Boolean(warmEntry && !shouldRollover(warmEntry));

        try {
          if (canReuseWarm) {
            try {
              return await runTurn('reuse');
            } catch (e) {
              if (isSessionCorruptionError(e) && !server.closed && !server.client.isClosed() && !pendingControl.cancelled) {
                quarantineSession(provider, sessionKey, warmEntry.sessionId, e.message);
                server.sessions.delete(sessionKey);
                onAttemptReset?.();
                return await runTurn('new');
              }
              throw e;
            }
          }
          if (warmEntry && shouldRollover(warmEntry)) {
            server.sessions.delete(sessionKey);
          }

          try {
            return await runTurn('resume');
          } catch (e) {
            const current = server.sessions.get(sessionKey);
            if (isSessionCorruptionError(e) && current && !server.closed && !server.client.isClosed() && !pendingControl.cancelled) {
              quarantineSession(provider, sessionKey, current.sessionId, e.message);
              server.sessions.delete(sessionKey);
              onAttemptReset?.();
              return await runTurn('new');
            }
            throw e;
          }
        } catch (e) {
          const current = server.sessions.get(sessionKey);
          if (current && (current.turnCount === 0 || isSessionCorruptionError(e))) {
            if (isSessionCorruptionError(e)) {
              quarantineSession(provider, sessionKey, current.sessionId, e.message);
            }
            server.sessions.delete(sessionKey);
          }
          const resetServer = e?.code === 'ACP_TIMEOUT'
            || e?.code === 'ACP_CLOSED'
            || e?.code === 'ACP_SPAWN_ERROR'
            || server.closed
            || server.client.isClosed()
            || (typeof shouldResetOnError === 'function' && Boolean(shouldResetOnError(e)));
          if (resetServer) {
            await evictServer(server, { kill: e?.code === 'ACP_TIMEOUT' });
          }
          throw e;
        } finally {
          pendingControl.resolveBarrier();
          pendingControl.resolveDone();
          server.pendingTurns.delete(sessionKey);
          server.mcpMessageHandler = null;
          if (!server.closed) scheduleIdle(server);
        }
        } finally {
          inflightTurns.delete(pendingControl);
          pendingControl.resolveBarrier();
          pendingControl.resolveDone();
        }
      });
    },

    async cancelActiveTurn({ provider = null, sessionKey = null, sessionId = null, internalOnly = false } = {}) {
      let targetServer = null;
      let targetControl = null;

      for (const server of servers.values()) {
        if (provider && server.provider !== provider) continue;
        for (const ctrl of server.pendingTurns.values()) {
          if (internalOnly && !ctrl.isInternal) continue;
          if (sessionId && ctrl.sessionId !== sessionId) continue;
          if (sessionKey && ctrl.sessionKey !== sessionKey) continue;
          targetServer = server;
          targetControl = ctrl;
          break;
        }
        if (targetControl) break;
      }

      if (!targetControl) {
        for (const ctrl of inflightTurns) {
          if (provider && ctrl.provider !== provider) continue;
          if (internalOnly && !ctrl.isInternal) continue;
          if (sessionId && ctrl.sessionId !== sessionId) continue;
          if (sessionKey && ctrl.sessionKey !== sessionKey) continue;
          targetControl = ctrl;
          targetServer = ctrl.server || null;
          break;
        }
      }

      if (!targetControl) {
        return { cancelled: false, recycled: false };
      }

      targetControl.cancelled = true;
      targetControl.onUpdate?.({ type: 'status', sessionId: targetControl.sessionId, state: 'cancelling' });
      await targetControl.sendBarrier;

      const srv = targetServer || targetControl.server;
      let recycled = false;
      if (targetControl.promptSent && targetControl.sessionId && srv && !srv.closed) {
        srv.client.notify('session/cancel', { sessionId: targetControl.sessionId });
        const graceMs = Math.max(0, Number(targetControl.cancelGraceMs ?? defaultCancelGraceMs));
        let timer = null;
        const settled = await Promise.race([
          targetControl.promptDone.then(() => true),
          new Promise((resolve) => {
            timer = setTimer(() => resolve(false), graceMs);
            timer?.unref?.();
          }),
        ]);
        if (timer) clearTimer(timer);

        if (targetControl.recycleOnCancel || !settled) {
          recycled = true;
          await evictServer(srv, { kill: !settled });
        }
      } else if (targetControl.recycleOnCancel && srv && !srv.closed) {
        recycled = true;
        await evictServer(srv, { kill: false });
      }

      return { cancelled: true, recycled };
    },

    resetSession(sessionKey, provider = null) {
      for (const server of servers.values()) {
        if (!provider || server.provider === provider) {
          server.sessions.delete(sessionKey);
        }
      }
      if (provider) {
        handoffs.delete(sessionStoreKey(provider, sessionKey));
      } else {
        for (const k of [...handoffs.keys()]) {
          if (k.endsWith(`::${sessionKey}`)) handoffs.delete(k);
        }
      }
      const file = resolveStoreFile();
      if (file) {
        const store = loadAcpSessions(file);
        let changed = false;
        for (const [k, rec] of Object.entries(store.sessions)) {
          if (rec?.chatId === sessionKey && (!provider || rec.provider === provider)) {
            delete store.sessions[k];
            changed = true;
          }
        }
        for (const [k] of Object.entries(store.handoffs || {})) {
          if (k.endsWith(`::${sessionKey}`) && (!provider || k.startsWith(`${provider}::`))) {
            delete store.handoffs[k];
            changed = true;
          }
        }
        if (changed) saveAcpSessions(store, file);
      }
    },

    getSessionInfo(provider, sessionKey) {
      if (!provider || !sessionKey) return null;
      for (const server of servers.values()) {
        if (server.provider === provider && server.sessions.has(sessionKey)) {
          const entry = server.sessions.get(sessionKey);
          return {
            sessionId: entry.sessionId,
            turnCount: entry.turnCount || 0,
            contextUsage: entry.contextUsage ?? null,
            lastTurnId: entry.lastTurnId ?? null,
            lastMemoryRev: entry.contextState?.lastMemoryRev ?? null,
          };
        }
      }
      const file = resolveStoreFile();
      if (!file) return null;
      const store = loadAcpSessions(file);
      const rec = store?.sessions?.[sessionStoreKey(provider, sessionKey)];
      if (!rec || rec.quarantined) return null;
      return {
        sessionId: rec.sessionId,
        turnCount: rec.turnCount || 0,
        contextUsage: rec.contextUsage ?? null,
        lastTurnId: rec.lastTurnId ?? null,
        lastMemoryRev: rec.contextState?.lastMemoryRev ?? null,
      };
    },

    getPendingHandoff: getHandoffRecord,
    setPendingHandoff: setHandoffRecord,
    clearPendingHandoff: clearHandoffRecord,

    async close() {
      const list = [...servers.values()];
      await Promise.all([...list.map((s) => evictServer(s)), ...closing]);
    },

    stats() {
      let sessions = 0;
      for (const server of servers.values()) sessions += server.sessions.size;
      return { servers: servers.size, sessions };
    },
  };
}

// Backwards-compatible wrapper used by existing generic pool callers/tests.
export function createAcpSessionPool(opts = {}) {
  return createAcpEngine({ storeFile: null, ...opts });
}

export async function runAcpPrompt(opts = {}) {
  return runEphemeralPrompt(opts);
}
