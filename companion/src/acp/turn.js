// The turn runner both ACP provider adapters share: builds the prompt, applies
// the Turn Tool Policy, compacts when needed and reports telemetry.
import { ACP_TOPICS_BUDGET, createForeverAlmanac } from '../context/almanac.js';
import { buildContextTurn, evaluateCompaction, isContextOverflowError, resolveCharKey } from '../context/compactor.js';
import { proactiveQuestion, proactiveTopicQuery } from '../context/proactive.js';
import { PROACTIVE_TURN, buildAcpSystem, flattenPrompt, guideSection } from '../context/prompt.js';
import { WOW_MCP_ALLOWED_TOOLS } from '../context/wow-mcp.js';
import { extractMcpToolCall, isAllowedMcpTool, isWebLookupTool } from './rpc.js';

let fallbackAlmanac = null;
function defaultAlmanac() {
  if (!fallbackAlmanac) fallbackAlmanac = createForeverAlmanac({ autoStart: false });
  return fallbackAlmanac;
}

function dedupeMcpServers(list) {
  const out = [];
  const seen = new Set();
  for (const s of list || []) {
    if (!s || typeof s !== 'object') continue;
    const key = `${s.type || ''}:${s.name || ''}:${s.serverId || s.url || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

// Shared hybrid ACP turn orchestrator for Antigravity & Claude ACP.
// Coordinates background preemption, inline hard-band / overflow compaction,
// anchored prefix, ForeverAlmanac user-side freshness + deduped ~6 KB topics,
// 3-tier compact context + transactional deltas, dual MCP transport, and
// post-Downlink soft-band background compaction (`afterDelivery`).
export async function runHybridAcpTurn({
  engine,
  compactor = null,
  wowMcp = null,
  almanac = null,
  memory = null,
  provider,
  cfg,
  messages,
  req = {},
  opts = {},
  transport = 'http', // 'http' (Antigravity) | 'acp' (Claude ACP)
  providerNote = '',
  buildBaseEngineOpts,
  formatAnswer,
  shouldRetryOverflow = true,
}) {
  const alm = almanac || defaultAlmanac();
  const mem = memory || opts.memory || null;
  const sessionKey = req?.chat?.id ? String(req.chat.id) : null;
  // A request can come without character data: it is answered all the same.
  const context = req?.context && typeof req.context === 'object' ? req.context : {};
  const charKey = resolveCharKey(context, req.charKey);
  const isProactive = req?.proactive !== undefined;
  // One persistent session per chat (contract §6): the anchored prefix and the
  // session parameters follow `cfg.webSearch` only, so a Field Notes tip and a
  // manual follow-up in the same chat never recreate the session. An automated
  // turn refuses the provider's web tools per turn instead (`turnWebSearch`
  // feeds the permission layer; `allowedMcpTools` / `allowTool` below).
  const sessionWebSearch = cfg.webSearch !== false;
  const turnWebSearch = sessionWebSearch && !isProactive;
  const nowVal = opts.now instanceof Date ? opts.now : new Date();
  // A structured tip may arrive with a blank question (the watcher normally
  // fills it, `withProactiveQuestion`): synthesize it rather than ask nothing.
  const lastQuestion = String(
    (isProactive && !String(req?.question ?? '').trim() ? proactiveQuestion(req.proactive) : '')
    || req?.question
    || [...(messages || [])].reverse().find((m) => m?.role === 'user')?.content
    || '',
  );
  // What the Forever Almanac is searched with: a tip's kind keywords plus its
  // zone / instance / profession, not the synthesized prose.
  const topicQuery = (isProactive && proactiveTopicQuery(req.proactive)) || lastQuestion;

  if (compactor && sessionKey) {
    await compactor.preemptBackground({ provider, chatId: sessionKey });
  }

  const uk = alm.getUserKnowledgeInline();
  const baseGuide = alm.getBaseGuide();
  const anchoredPrefix = buildAcpSystem(uk.inline, req?.assistant || 'fizzi', {
    canSearch: sessionWebSearch,
    guide: baseGuide,
    client: context.client || null,
    lang: req?.lang || null,
    hasMcp: Boolean(wowMcp),
    knowledgeOverflow: uk.truncated,
    providerNote,
  });

  const baseEngineOpts = buildBaseEngineOpts({ anchoredPrefix, webSearch: sessionWebSearch, sessionKey });
  const compactionMeta = {
    turnId: req?.id || null,
    preset: cfg?.preset || provider,
    requestedModel: baseEngineOpts.model || null,
    effort: baseEngineOpts.effort || null,
    usageLedger: opts?.usageLedger || null,
  };

  // Pre-turn Hard Band Auto-Compaction check (strictly Chat-scoped).
  if (compactor && sessionKey && !engine.getPendingHandoff?.(provider, sessionKey)) {
    const sessInfo = engine.getSessionInfo?.(provider, sessionKey);
    if (sessInfo) {
      const preEval = evaluateCompaction({
        contextUsage: sessInfo.contextUsage,
        turnCount: sessInfo.turnCount || 0,
        config: opts.compactionConfig,
      });
      if (preEval.band === 'hard') {
        await compactor.runInlineCompaction({
          provider,
          chatId: sessionKey,
          charKey,
          enginePromptOpts: baseEngineOpts,
          history: req?.history || [],
          memory: mem,
          onUpdate: opts?.onUpdate || null,
          onCompactionSummary: opts?.onCompactionSummary || null,
          ...compactionMeta,
          triggerBand: 'hard',
          triggerReason: preEval.reason || 'tokens',
        });
      }
    }
  }

  const extraAllowedMcp = Array.isArray(opts.allowedMcpTools) ? opts.allowedMcpTools : [];
  const baseAllowedMcp = wowMcp
    ? [...new Set([...WOW_MCP_ALLOWED_TOOLS, ...extraAllowedMcp])]
    : (opts.allowedMcpTools || null);
  // Automated turns (Field Notes tips) are read-only and offline, per turn:
  // Companion Memory writes and the provider's web search / fetch tools are
  // refused by the permission layer, whichever way the provider names them
  // (WebSearch/WebFetch for Claude, search_web/read_url_content for Antigravity).
  const isMemoryWriteCall = (toolCall) => {
    const extracted = extractMcpToolCall(toolCall);
    const rawName = String(toolCall?.name || toolCall?.toolName || '').trim().toLowerCase();
    const re = /(?:^|__|[:_/])(?:save_memory|forget_memory)$/;
    return re.test(rawName) || re.test(extracted.toolName || '') || re.test(extracted.fullName || '');
  };
  const refusedOnTip = (toolCall) => isMemoryWriteCall(toolCall) || isWebLookupTool(toolCall);
  const allowedMcpTools = isProactive && baseAllowedMcp
    ? (toolCall) => !isMemoryWriteCall(toolCall) && isAllowedMcpTool(toolCall, baseAllowedMcp)
    : baseAllowedMcp;
  // A caller-supplied `allowTool` overrides the web / MCP rules entirely, so
  // an automated turn narrows it too.
  const allowTool = isProactive && typeof opts?.allowTool === 'function'
    ? (toolCall) => !refusedOnTip(toolCall) && Boolean(opts.allowTool(toolCall))
    : (opts?.allowTool || null);

  // This turn's Turn Tool Policy (#51), the same values the permission layer
  // gets. The WoW MCP server checks it at `tools/call`: on `mcp/message`
  // (Claude) the engine supplies the active turn's own policy in `extra`, on
  // HTTP `/mcp` (Antigravity) the binding carries this one.
  const turnToolPolicy = { allowWeb: turnWebSearch, allowTool, allowedMcpTools };

  const createMcpStats = () => ({ totalCalls: 0, byName: Object.create(null), denialCount: 0 });
  let currentMcpStats = createMcpStats();
  let lastContextTelemetry = null;
  let attempt = 1;
  let attemptStarted = Date.now();
  const recordMcpTelemetry = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'denial') {
      currentMcpStats.denialCount += 1;
    } else if (ev.type === 'call') {
      currentMcpStats.totalCalls += 1;
      const name = String(ev.name || 'mcp_tool');
      if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype') {
        currentMcpStats.byName[name] = (currentMcpStats.byName[name] || 0) + 1;
      }
    }
  };

  let activeWorkingState = null;
  const makeMcpTurnCtx = (sessionId = null, extra = {}) => ({
    ...extra,
    toolPolicy: extra && 'toolPolicy' in extra ? extra.toolPolicy : turnToolPolicy,
    charKey,
    context,
    same: req.same || null,
    contextCache: opts.contextCache || null,
    almanac: alm,
    memory: mem,
    proactive: isProactive,
    client: context.client || null,
    onUpdate: opts?.onUpdate || null,
    onToolTelemetry: recordMcpTelemetry,
    onMemoryMutated: (rev) => {
      if (activeWorkingState && typeof rev === 'number') {
        activeWorkingState.lastMemoryRev = rev;
      }
    },
    sessionId,
    now: nowVal,
  });

  let httpBinding = null;
  if (wowMcp && transport === 'http') {
    httpBinding = wowMcp.getOrCreateHttpBinding
      ? await wowMcp.getOrCreateHttpBinding(sessionKey)
      : await wowMcp.createHttpBinding(sessionKey);
    httpBinding.setTurn(makeMcpTurnCtx(null));
  }

  const buildMcpList = (capabilities) => {
    const list = [...(opts.mcpServers || [])];
    if (wowMcp) {
      if (transport === 'http' && httpBinding && capabilities?.supportsHttpMcp !== false) {
        // Attach HTTP MCP whenever capability advertises `http: true` (or if explicit flag allows);
        // note: if server explicitly advertises `mcpCapabilities` without `http`, skip gracefully.
        const explicitCaps = capabilities?.hasMcpCapsFlag === true;
        if (!explicitCaps || capabilities?.supportsHttpMcp) {
          list.push(httpBinding.serverConfig);
        }
      } else if (transport === 'acp' && capabilities?.supportsAcpMcp !== false) {
        const explicitCaps = capabilities?.hasMcpCapsFlag === true;
        if (!explicitCaps || capabilities?.supportsAcpMcp) {
          list.push(wowMcp.acpServerConfig());
        }
      }
    }
    return dedupeMcpServers(list);
  };

  const makeTurnPromptOpts = () => ({
    ...baseEngineOpts,
    anchoredPrefix,
    lastTurnId: req?.lastTurnId,
    turnId: req?.id,
    webSearch: turnWebSearch,
    allowTool,
    allowedMcpTools,
    mcpAuthoritative: Boolean(wowMcp),
    externalToolTelemetry: currentMcpStats,
    onMcpMessage: wowMcp && transport === 'acp'
      ? (params, turnCtx) => wowMcp.handleMcpMessage(params, makeMcpTurnCtx(turnCtx?.sessionId || null, turnCtx))
      : undefined,
    buildSessionParams: (ctx) => {
      const mcpServers = buildMcpList(ctx?.capabilities);
      return baseEngineOpts.buildSessionParams({ ...ctx, mcpServers });
    },
    mcpServers: dedupeMcpServers(opts.mcpServers || []),
    onSessionActive: (sid) => {
      if (httpBinding) {
        httpBinding.setTurn(makeMcpTurnCtx(sid));
      }
    },
    buildPrompt({ isNewSession, sessionId, state, capabilities, pendingHandoff }) {
      activeWorkingState = state;
      if (httpBinding) {
        httpBinding.setTurn(makeMcpTurnCtx(sessionId));
      }
      const parts = [];

      // 1. User-side Date / Build / Almanac freshness (outside immutable anchored prefix).
      if (isNewSession) {
        state.freshnessKey = alm.formatFreshnessDelta(null, context.client || null, nowVal).key;
        parts.push(alm.formatFreshnessTurn1(context.client || null, nowVal));
        state.sentTopics = [];
        state.compactSnapshot = null;
        state.lastMemoryRev = null;
        state.lastMemoryCharKey = null;
        state.lastMemoryHadNotes = false;
      } else {
        const fd = alm.formatFreshnessDelta(state.freshnessKey || null, context.client || null, nowVal);
        if (fd.changed) {
          state.freshnessKey = fd.key;
          parts.push(fd.text);
        }
      }

      // 2. Continuity on new session: Handoff Summary from Auto-Compaction, else addon history.
      let historyTurns = 0;
      if (isNewSession) {
        if (pendingHandoff?.summary) {
          parts.push(`## Previous adventure summary\n${pendingHandoff.summary}`);
        } else if (!isProactive && Array.isArray(req?.history) && req.history.length > 0) {
          const historyLines = [];
          for (const turn of req.history) {
            if (turn && turn.q && turn.a) {
              historyLines.push(`PLAYER:\n${String(turn.q)}\n\nASSISTANT:\n${String(turn.a)}`);
              historyTurns += 1;
            }
          }
          if (historyLines.length) parts.push(historyLines.join('\n\n'));
        }
      }

      // 3. Per-topic-deduped ~6 KB Forever Almanac pre-match (suppressed when stale + webSearch on).
      const sentSet = new Set(Array.isArray(state.sentTopics) ? state.sentTopics : []);
      const pre = alm.selectPreMatch({
        question: topicQuery,
        context,
        webSearch: turnWebSearch,
        client: context.client || null,
        now: nowVal,
        sentTopics: sentSet,
        budget: opts.topicsBudget || ACP_TOPICS_BUDGET,
      });
      if (!pre.suppressed && pre.text) {
        state.sentTopics = [...sentSet, ...pre.titles];
        parts.push(guideSection(pre.text, 'WoW Forever details for this question (reference data)'));
      }

      // 4. 3-tier compact context (Turn 1 / alt reset) or transactional Context Delta.
      const ctxTurn = buildContextTurn({
        prevSnapshot: isNewSession ? null : (state.compactSnapshot || null),
        context,
        charKey,
        contextCache: opts.contextCache || null,
        hasMcp: Boolean(wowMcp),
      });
      state.compactSnapshot = ctxTurn.snapshot;

      // 4b. Cross-Chat Companion Memory (user-side outside anchored prefix; Turn 1, alt switch, or out-of-band rev change).
      let memoryIncluded = false;
      if (mem) {
        const currentMemRev = mem.getRev();
        const altSwitched = Boolean(
          ctxTurn.mode === 'alt_reset'
          || (state.lastMemoryCharKey != null && charKey != null && state.lastMemoryCharKey !== charKey),
        );
        const revChanged = state.lastMemoryRev !== currentMemRev;
        if (isNewSession || altSwitched || revChanged) {
          const reason = isNewSession || state.lastMemoryRev == null
            ? 'turn1'
            : altSwitched
              ? 'alt_switch'
              : (state.lastMemoryHadNotes ? 'rev_change' : 'turn1');
          const memText = mem.formatForTurn({ charKey, now: nowVal, reason });
          if (memText) parts.push(memText);
          state.lastMemoryHadNotes = Boolean(memText && memText.startsWith('## Companion memory'));
          memoryIncluded = state.lastMemoryHadNotes;
        }
        state.lastMemoryRev = currentMemRev;
        state.lastMemoryCharKey = charKey ?? null;
      }

      parts.push(ctxTurn.text);

      // 5. A tip's own instructions (never in the anchored prefix), then the question.
      if (isProactive) parts.push(PROACTIVE_TURN);
      parts.push(`Question: ${lastQuestion}`);

      const userPayload = parts.filter(Boolean).join('\n\n');
      lastContextTelemetry = {
        mode: ctxTurn.mode,
        sentSections: Array.isArray(opts.sentSections) ? [...opts.sentSections] : Object.keys(ctxTurn.snapshot?.sections || {}),
        changedSections: [...(ctxTurn.changedSections || [])],
        anchoredPrefixChars: anchoredPrefix.length,
        userPayloadChars: userPayload.length,
        almanacTopics: {
          titles: pre.suppressed ? [] : [...(pre.titles || [])],
          chars: pre.suppressed ? 0 : String(pre.text || '').length,
          suppressed: Boolean(pre.suppressed),
        },
        memoryIncluded,
        historyTurns,
      };
      if (
        isNewSession
        && transport === 'http'
        && capabilities
        && capabilities.supportsAntigravitySystemPromptAppend === false
      ) {
        return flattenPrompt(anchoredPrefix, [{ role: 'user', content: userPayload }]);
      }
      return userPayload;
    },
    onUpdate: opts?.onUpdate || null,
  });

  const recordOverflowRetry = (e) => (opts?.usageLedger || compactor?.usageLedger)?.recordInvocation({
    kind: isProactive ? 'proactive' : 'manual',
    provider: {
      id: provider,
      preset: cfg?.preset || provider,
      requestedModel: baseEngineOpts.model,
      effort: baseEngineOpts.effort,
    },
    webSearchEnabled: turnWebSearch,
    turnId: req?.id,
    chatId: sessionKey,
    charKey,
    proactiveKind: req?.proactive?.kind,
    startedAt: attemptStarted,
    promptContext: lastContextTelemetry,
    tools: { ...currentMcpStats, webSearchCalls: 0 },
  }, { outcome: 'overflow_retry', error: e });

  const attachAttemptTelemetry = (e) => {
    if (e && typeof e === 'object') {
      e.usageTelemetry = {
        ...(e.usageTelemetry || {}),
        attempt,
        durationMs: Math.max(0, Date.now() - attemptStarted),
        webSearchEnabled: turnWebSearch,
        context: lastContextTelemetry,
      };
    }
  };

  const resetAttemptTelemetry = () => {
    currentMcpStats = createMcpStats();
    lastContextTelemetry = null;
  };

  try {
    let result;
    try {
      result = await engine.prompt({ ...makeTurnPromptOpts(), onAttemptReset: resetAttemptTelemetry });
    } catch (e) {
      if (shouldRetryOverflow && sessionKey && compactor && isContextOverflowError(e)) {
        recordOverflowRetry(e);
        await compactor.runInlineCompaction({
          provider,
          chatId: sessionKey,
          charKey,
          enginePromptOpts: baseEngineOpts,
          history: req?.history || [],
          memory: mem,
          onUpdate: opts?.onUpdate || null,
          onCompactionSummary: opts?.onCompactionSummary || null,
          ...compactionMeta,
          triggerBand: 'overflow',
          triggerReason: 'overflow',
        });
        attempt = 2;
        resetAttemptTelemetry();
        attemptStarted = Date.now();
        try {
          result = await engine.prompt({ ...makeTurnPromptOpts(), onAttemptReset: resetAttemptTelemetry });
        } catch (retryErr) {
          attachAttemptTelemetry(retryErr);
          throw retryErr;
        }
      } else {
        attachAttemptTelemetry(e);
        throw e;
      }
    }

    const durationMs = Math.max(0, Date.now() - attemptStarted);
    const telemetry = {
      attempt,
      durationMs,
      effort: result.effort ?? baseEngineOpts.effort ?? null,
      protocolGen: result.protocolGen || null,
      sessionId: result.sessionId || null,
      webSearchEnabled: turnWebSearch,
      session: {
        isNew: Boolean(result.isNewSession),
        reused: Boolean(result.reusedSession),
        resumed: Boolean(result.resumedSession),
        turnIndex: result.turnCount ?? null,
        compactionSource: result.compactionSource || null,
      },
      context: lastContextTelemetry,
      tools: result.toolTelemetry || null,
    };

    let formatted;
    try {
      formatted = formatAnswer(result);
    } catch (formatErr) {
      if (formatErr && typeof formatErr === 'object') {
        formatErr.usageTelemetry = {
          usage: result.usage || null,
          rawUsage: result.rawUsage ?? null,
          contextUsage: result.contextUsage || null,
          resolvedModel: result.model || null,
          effort: telemetry.effort,
          protocolGen: telemetry.protocolGen,
          sessionId: telemetry.sessionId,
          webSearchEnabled: turnWebSearch,
          attempt,
          durationMs,
          isNewSession: telemetry.session.isNew,
          reusedSession: telemetry.session.reused,
          resumedSession: telemetry.session.resumed,
          turnIndex: telemetry.session.turnIndex,
          compactionSource: telemetry.session.compactionSource,
          context: lastContextTelemetry,
          tools: telemetry.tools,
          replyChars: String(result.text || '').length,
        };
      }
      throw formatErr;
    }

    // Post-turn Soft Band (and post-response Hard Band) background Auto-Compaction hook.
    let afterDelivery = null;
    if (compactor && sessionKey) {
      const postEval = evaluateCompaction({
        contextUsage: result.contextUsage,
        turnCount: result.turnCount || 0,
        config: opts.compactionConfig,
      });
      if (postEval.band === 'soft' || postEval.band === 'hard') {
        afterDelivery = () => {
          compactor.scheduleBackgroundCompaction({
            provider,
            chatId: sessionKey,
            charKey,
            enginePromptOpts: baseEngineOpts,
            history: req?.history || [],
            memory: mem,
            onCompactionSummary: opts?.onCompactionSummary || null,
            ...compactionMeta,
            triggerBand: postEval.band,
            triggerReason: postEval.reason || 'tokens',
          });
        };
      }
    }

    return {
      ...formatted,
      usage: result.usage,
      rawUsage: result.rawUsage ?? null,
      resolvedModel: result.model || null,
      contextUsage: result.contextUsage || null,
      telemetry,
      ...(afterDelivery ? { afterDelivery } : {}),
    };
  } finally {
    if (sessionKey) httpBinding?.clearTurn();
    else httpBinding?.revoke();
  }
}
