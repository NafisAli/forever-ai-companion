// Turns one AI invocation (what the caller knows, plus the provider's result or
// thrown error) into a v1 Token Usage Ledger envelope. Values are taken from the
// first source that has them: the provider's report, the caller's context, the
// provider config. Unknown stays null. See docs/adr/0019-local-token-usage-ledger.md.
import { canSearch, presetFieldNotesTip } from '../config.js';
import { normalizeErrorCode } from '../downlink/progress.js';

const MAX_CAUSE_DEPTH = 8;

// Where each provider keeps its model and effort in the companion config.
function configuredModel(cfg, kind = null) {
  switch (cfg?.provider) {
    case 'anthropic': return { model: cfg.anthropic?.model, effort: cfg.anthropic?.effort };
    case 'openai': return { model: cfg.openai?.model, effort: cfg.openai?.params?.reasoning_effort };
    case 'claude-code': {
      const tip = kind === 'proactive' ? presetFieldNotesTip(cfg, 'claude-code') : null;
      return { model: tip?.model || cfg.claudeCode?.model };
    }
    case 'codex': return { model: cfg.codex?.model, effort: cfg.codex?.effort };
    case 'antigravity': {
      const tip = kind === 'proactive' ? presetFieldNotesTip(cfg, 'antigravity') : null;
      return { model: tip?.model || cfg.antigravity?.model };
    }
    default: return {};
  }
}

// An outcome the caller names wins; the rest is read from the top-level error,
// the one the player saw.
function classify(outcome, result, error) {
  if (outcome === 'overflow_retry') return { outcome, errCode: 'context_overflow' };
  if (outcome === 'cancelled' || (!outcome && error?.code === 'ACP_CANCELLED')) {
    return { outcome: 'cancelled', errCode: 'cancelled' };
  }
  if (outcome === 'ok' || (!outcome && result && !error)) return { outcome: 'ok', errCode: null };
  const { errCode } = normalizeErrorCode(error);
  const timedOut = error?.code === 'ACP_TIMEOUT' || errCode === 'timeout';
  return { outcome: outcome || (timedOut ? 'timeout' : 'error'), errCode };
}

// Adapters rethrow engine errors under a friendlier message with the original as
// `cause`: the nearest error that carries telemetry speaks for the attempt.
function telemetryOf(error) {
  let e = error;
  for (let i = 0; i < MAX_CAUSE_DEPTH && e && typeof e === 'object'; i++) {
    if (e.usageTelemetry) return e.usageTelemetry;
    e = e.cause;
  }
  return null;
}

// Engine results and error telemetry spell the session out in flat fields.
function flatSession(src, turnIndex) {
  return {
    isNew: src.isNewSession,
    reused: src.reusedSession,
    resumed: src.resumedSession,
    turnIndex,
    compactionSource: src.compactionSource,
  };
}

function reportFrom(result, error) {
  if (!result) {
    const ut = telemetryOf(error);
    return ut ? { ...ut, session: flatSession(ut, ut.turnIndex) } : {};
  }
  const { usage, rawUsage, contextUsage } = result;
  // Straight from the ACP engine (Auto-Compaction): `model` is the real model id.
  if (typeof result.isNewSession === 'boolean') {
    return {
      usage,
      rawUsage,
      contextUsage,
      resolvedModel: result.model,
      effort: result.effort,
      protocolGen: result.protocolGen,
      sessionId: result.sessionId,
      session: flatSession(result, result.turnCount),
      tools: result.toolTelemetry,
    };
  }
  // A provider's answer: `model` is only the "answered by" label.
  return { ...(result.telemetry || {}), usage, rawUsage, contextUsage, resolvedModel: result.resolvedModel };
}

// context: { kind, cfg, provider?: { id, preset, requestedModel, effort }, turnId,
//   chatId, charKey, addonVersion, proactiveKind, startedAt, endedAt (default: now), attempt,
//   webSearchEnabled, promptContext, tools, extras }
// ended: { result | error, outcome?, replyChars? }
// Returns null for the zero-AI `echo` provider, which is never recorded.
export function buildInvocationRecord(context, ended, { nowMs }) {
  const { result = null, error = null, outcome = null, replyChars = null } = ended;
  const { kind, cfg = null, startedAt = null, endedAt = null } = context;
  const configured = configuredModel(cfg, kind);
  const report = reportFrom(result, error);
  const provider = {
    id: context.provider?.id ?? cfg?.provider ?? null,
    preset: context.provider?.preset ?? cfg?.preset ?? null,
    requestedModel: report.requestedModel ?? context.provider?.requestedModel ?? configured.model ?? null,
    effort: context.provider?.effort ?? configured.effort ?? null,
  };
  if (provider.id === 'echo' || provider.preset === 'echo') return null;

  const maySearch = kind === 'proactive' ? false : (cfg ? canSearch(cfg) : null);
  // A compaction's own prompt is never seeded by an earlier Handoff Summary.
  const session = report.session && kind === 'compaction'
    ? { ...report.session, compactionSource: null }
    : (report.session ?? null);
  return {
    kind,
    ...classify(outcome, result, error),
    attempt: report.attempt ?? context.attempt ?? 1,
    turnId: context.turnId ?? null,
    chatId: context.chatId ?? null,
    sessionId: report.sessionId ?? null,
    charKey: context.charKey ?? null,
    versions: context.addonVersion ? { addonVersion: String(context.addonVersion) } : undefined,
    provider: {
      ...provider,
      resolvedModel: report.resolvedModel ?? null,
      effort: 'effort' in report && report.effort !== undefined ? report.effort : provider.effort,
      protocolGen: report.protocolGen ?? null,
      webSearchEnabled: report.webSearchEnabled ?? context.webSearchEnabled ?? maySearch,
    },
    usage: report.usage ?? null,
    contextUsage: report.contextUsage ?? null,
    rawUsage: report.rawUsage ?? null,
    timing: { durationMs: report.durationMs ?? (startedAt === null ? null : Math.max(0, (endedAt ?? nowMs) - startedAt)) },
    replyChars: replyChars ?? report.replyChars ?? null,
    proactiveKind: context.proactiveKind ?? null,
    session,
    context: report.context ?? context.promptContext ?? null,
    tools: report.tools ?? context.tools ?? null,
    extras: report.extras ?? context.extras ?? {},
  };
}
