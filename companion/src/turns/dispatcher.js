// Single-entry stateful turn dispatcher for Forever AI Companion.
//
// Owns turn admission, serial queueing, out-of-band cancellation, proactive
// preemption, legacy Character Key migration, Chat Restore (ADR-0020),
// Context Sync Token resolution (ADR-0016), Turn Progress streaming (ADR-0009),
// Token Usage Ledger & transcript recording, and Downlink delivery.
import { PROACTIVE_KINDS } from '../config.js';
import { createTurnProgressEmitter, deriveAckContext, normalizeErrorCode } from '../downlink/progress.js';
import { splitSummary } from '../context/summary.js';
import { classifyChatTopic, iconForKind } from '../context/topic.js';
import { getTranscriptStore, packRestoreFrames } from '../context/transcripts.js';
import { buildMessages, buildSystem, cleanAnswer, loadKnowledge, plainAnswer, playerLang } from '../context/prompt.js';
import { guideFreshness } from '../context/almanac.js';
import { ask, canSearch, cancelActiveTurn, closeProviderSessions, getAcpEngine, getCompanionMemory } from '../providers/index.js';
import { resolveCharKey } from '../context/compactor.js';
import { extractProviderMeta, getUsageLedger } from '../usage/index.js';
import { migrateCharKey } from '../context/charkey.js';
import { loadContextCache, resolveContext, resolveSync, saveContextCache } from '../context/cache.js';
import { withProactiveQuestion } from '../context/proactive.js';
import { probeReport } from '../uplink/probe.js';
import { runInLang, t } from '../i18n.js';

const RESYNC_RETRY_IDS_MAX = 256;

// Processes deleted-chat tombstones, optional icon metadata, and SavedVariables-wipe
// Chat Restore (#54, ADR-0020). Runs once per fresh request BEFORE resolveSyncRequest
// so a wiped DB recovers immediately even if context-cache.json holds pre-wipe sections.
function processForgetAndRestore(req, { transcripts, forgetSessionFn, downlink, log }) {
  if (!req || !transcripts) return { forgotten: 0, restored: 0, deferred: false };

  const charKey = resolveCharKey(req.context, req.charKey);
  if (!charKey) return { forgotten: 0, restored: 0, deferred: false };
  const legacyCharKey = (typeof req.legacyCharKey === 'string' && req.legacyCharKey && req.legacyCharKey !== charKey)
    ? req.legacyCharKey
    : null;

  let forgotten = 0;
  if (Array.isArray(req.forget) && req.forget.length > 0) {
    const ids = transcripts.recordForget(charKey, req.forget, legacyCharKey);
    forgotten = ids.length;
    for (const cid of ids) {
      try {
        forgetSessionFn?.(cid);
      } catch (e) {
        log(`Could not purge session for deleted chat ${cid}: ${e.message}`);
      }
    }
    if (forgotten > 0) log(`Forgot ${forgotten} deleted chat(s) for ${charKey}.`);
  }

  if (Array.isArray(req.chatMeta) && req.chatMeta.length > 0) {
    transcripts.recordChatMeta(charKey, req.chatMeta, legacyCharKey);
  }

  const dbToken = typeof req.dbToken === 'string' ? req.dbToken.trim() : '';
  if (req.dbFresh !== true || !dbToken || !transcripts.shouldRestore(charKey, legacyCharKey, dbToken, true)) {
    return { forgotten, restored: 0, deferred: false };
  }

  const tier = typeof downlink?.getBudgetTier === 'function' ? downlink.getBudgetTier() : 'full';
  if (tier === 'final-only') {
    log(`Chat restore deferred for ${charKey}: Downlink budget tier is final-only.`);
    return { forgotten, restored: 0, deferred: true };
  }

  const limits = tier === 'phase-only'
    ? { maxChats: 6, maxSlots: 4 }
    : { maxChats: 16, maxSlots: 16 };
  const bundle = transcripts.getRestoreBundle(charKey, legacyCharKey, { maxChats: limits.maxChats });
  const frames = packRestoreFrames(bundle, { dbToken, maxSlots: limits.maxSlots });
  if (!frames.length) return { forgotten, restored: 0, deferred: false };

  let sent = 0;
  let failed = false;
  let restoredChats = 0;
  for (const frame of frames) {
    try {
      const res = downlink.sendControl({ ...frame, id: req.id });
      if (res && res.ok === false) {
        failed = true;
        break;
      }
      sent++;
      restoredChats += frame.chats.length;
    } catch (e) {
      log(`Could not send restore frame ${frame.part}/${frame.total}: ${e.message}`);
      failed = true;
      break;
    }
  }
  if (sent > 0 && !failed) {
    transcripts.markTokenRestored(charKey, legacyCharKey, dbToken);
    log(`Restored ${restoredChats} chat(s) in ${sent} frame(s) for ${charKey} (tier=${tier}).`);
  }
  return { forgotten, restored: failed ? 0 : restoredChats, deferred: false };
}

// Returns true when the turn may proceed. A mismatched request is not acked,
// queued, or marked processed: the addon is asked to resend (same id for a
// manual ask), and the resend must not be deduplicated.
function resolveSyncRequest(req, { contextCache, downlink, log, saveCache, retryIds }) {
  const { matched } = resolveSync(req, contextCache);
  saveCache(contextCache);
  if (matched) return true;
  if (req.resyncRetry === true) {
    // Loop guard: never ask twice. Answer with the context we have.
    log(`Warning: the context of ${req.id} still does not match after a full resend. Answering with what the request carried.`);
    return true;
  }
  const manual = req.op !== 'sync' && req.proactive === undefined;
  const resync = Math.floor(Date.now() / 1000);
  if (manual) {
    // The Voice copy and the Rune Halo copy of one request may both arrive.
    if (retryIds.has(req.id)) return false;
    retryIds.add(req.id);
    if (retryIds.size > RESYNC_RETRY_IDS_MAX) retryIds.delete(retryIds.values().next().value);
  }
  const control = manual
    ? { kind: 'resync_retry', id: req.id, resync }
    : req.op === 'sync'
      ? { kind: 'resync', resync, id: req.id }
      : { kind: 'resync', resync, id: req.id, skipped: true };
  log(`Context out of sync for ${req.id}${req.op ? ` (${req.op})` : req.proactive !== undefined ? ' (tip)' : ''}. Asking the addon to resend everything.`);
  try {
    downlink.sendControl(control);
  } catch (e) {
    log(`Could not send ${control.kind}: ${e.message}`);
  }
  return false;
}

// Data saved under this character's old key moves to the new one (#48).
function moveLegacyCharKey(req, { contextCache, memory, log }) {
  const moved = migrateCharKey(req, { contextCache, memory });
  if (moved.notes || moved.sections) {
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    log(`Moved ${plural(moved.notes, 'memory note')} and ${plural(moved.sections, 'cached section')} from ${req.legacyCharKey} to ${req.charKey}.`);
  }
  return moved;
}

// Constructs a stateful turn dispatcher bound to its dependencies.
// Returns { submit(req), cancel(reqOrId, opts?), stop() }.
export function createTurnDispatcher({
  cfg,
  downlink,
  guides = null,
  almanac = guides?.almanac ?? null,
  system = null,
  contextCache,
  saveCache,
  memory = getCompanionMemory(),
  transcripts = getTranscriptStore(),
  usageLedger = getUsageLedger(),
  probeMonitor = null,
  askFn = ask,
  cancelTurnFn = cancelActiveTurn,
  closeSessionsFn = closeProviderSessions,
  forgetSessionFn = (chatId) => getAcpEngine().resetSession(chatId),
  progressOpts = null,
  log = () => {},
  onEvent = () => {},
}) {
  // Pair contextCache/saveCache defaults: caller-injected in-memory caches default
  // to a no-op saver so tests never overwrite env.dataDir/context-cache.json.
  const cache = contextCache !== undefined ? contextCache : loadContextCache();
  const persistCache = saveCache !== undefined
    ? saveCache
    : (contextCache !== undefined ? () => {} : saveContextCache);

  const knowledge = system == null ? loadKnowledge() : null;
  const resolveSystem = system != null
    ? (typeof system === 'function' ? system : () => system)
    : (req) => {
      const client = req.context?.client || null;
      const guide = guides?.current();
      // The game was patched after the guide: fetch a newer guide for next time
      // (this answer already tells the AI to double-check).
      if (guide && guideFreshness(guide, { client }).gameNewer) guides.onPatch();
      const topics = guides?.topics?.();
      return buildSystem(knowledge, req.assistant, {
        canSearch: canSearch(cfg),
        client,
        lang: req.lang,
        question: req.question,
        context: req.context,
        proactive: req.proactive,
        ...(guide ? { guide } : {}),
        ...(topics ? { topics } : {}),
      });
    };

  let queue = Promise.resolve();
  const queuedIds = new Set();
  const pendingTurns = new Map();
  const cancelledIds = new Set();
  const retryIds = new Set(); // ids already sent one resync_retry

  // A manual ask preempts every proactive tip on the companion (ADR-0016):
  // a queued one is dropped, an in-flight one is cancelled, and each is
  // answered skipped so the addon removes its pending Field Notes entry silently.
  const preemptProactive = () => {
    for (const rec of pendingTurns.values()) {
      if (!rec.proactive || rec.cancelled || rec.state === 'done') continue;
      rec.cancelled = true;
      rec.cancelledEmitted = true; // the tip is skipped, not shown as cancelled
      rec.preempted = true;
      downlink.markProcessed(rec.id);
      if (rec.state === 'active') {
        try { rec.emitter?.cancel(); } catch (e) { log(`Could not stop the tip's progress: ${e.message}`); }
        Promise.resolve()
          .then(() => cancelTurnFn(rec.chatId ? { sessionKey: rec.chatId } : {}))
          .catch((e) => log(`Could not cancel active turn: ${e.message}`));
        rec.controller.abort(Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' }));
      }
      log(`Tip ${rec.id} skipped: a manual question came in.`);
      try {
        downlink.sendReply({ id: rec.id, ok: false, text: '', skipped: true }, { lang: rec.lang });
      } catch (e) {
        log(`Could not send skipped reply: ${e.message}`);
      }
    }
  };

  const cancel = (reqOrId, opts = {}) => {
    const pkt = typeof reqOrId === 'string'
      ? { ...opts, id: reqOrId }
      : { ...opts, ...(reqOrId || {}) };
    const id = pkt.id;
    if (typeof id !== 'string' || !id) {
      return Promise.resolve({ id: id ?? null, cancelled: false });
    }
    if (pkt.downlink) downlink.syncCursor(pkt.downlink);
    if (cancelledIds.has(id)) {
      return Promise.resolve({ id, cancelled: true, duplicate: true });
    }
    cancelledIds.add(id);
    const rec = pendingTurns.get(id);
    if (rec?.preempted) return Promise.resolve({ id, cancelled: true, duplicate: true });
    if (rec && rec.state === 'queued') {
      rec.cancelled = true;
      rec.cancelledEmitted = true;
      downlink.markProcessed(id);
      try {
        downlink.sendControl({ kind: 'cancelled', id, hadPartial: false });
      } catch (e) {
        log(`Could not send cancelled control: ${e.message}`);
      }
      onEvent({ type: 'cancelled', id, hadPartial: false, queued: true });
      return Promise.resolve({ id, cancelled: true, hadPartial: false, wasQueued: true });
    }
    if (rec && rec.state === 'active') {
      rec.cancelled = true;
      const summary = rec.emitter ? rec.emitter.cancel() : { hadPartial: false };
      const hadPartial = Boolean(summary?.hadPartial);
      if (!rec.cancelledEmitted) {
        rec.cancelledEmitted = true;
        try {
          downlink.sendControl({ kind: 'cancelled', id, hadPartial });
        } catch (e) {
          log(`Could not send cancelled control: ${e.message}`);
        }
      }
      const sessionKey = rec.chatId
        || (pkt.chatId ? String(pkt.chatId) : null)
        || (pkt.chat?.id ? String(pkt.chat.id) : null);
      const cancelPromise = Promise.resolve()
        .then(() => cancelTurnFn(sessionKey ? { sessionKey } : {}))
        .catch((e) => {
          log(`Could not cancel active turn: ${e.message}`);
          return { cancelled: false };
        });
      const abortErr = Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' });
      rec.controller.abort(abortErr);
      return cancelPromise.then(() => ({ id, cancelled: true, hadPartial }));
    }
    if (!downlink.isProcessed(id)) {
      downlink.markProcessed(id);
      try {
        downlink.sendControl({ kind: 'cancelled', id, hadPartial: false });
      } catch (e) {
        log(`Could not send cancelled control: ${e.message}`);
      }
      onEvent({ type: 'cancelled', id, hadPartial: false });
    }
    return Promise.resolve({ id, cancelled: true, hadPartial: false });
  };

  const executeTurn = async (req, rec, { sentNow, resolvedBySync, moved }) => {
    if (rec.cancelled) {
      downlink.markProcessed(req.id);
      return null;
    }
    downlink.markProcessed(req.id);

    // Fill in any legacy `same` sections skipped when Context Sync Token was absent.
    const missing = resolvedBySync ? [] : resolveContext(req, cache);
    if (!resolvedBySync || moved.sections) persistCache(cache);
    if (missing.length) {
      log(`Missing from the cache: ${missing.join(', ')}. Asking the addon to resend everything.`);
      downlink.sendControl({ kind: 'resync', resync: Math.floor(Date.now() / 1000) });
    }

    const lang = playerLang({ lang: req.lang, client: req.context?.client });
    const ch = req.context?.character || {};
    const who = `${ch.name ?? '?'} (${ch.class ?? '?'} ${ch.level ?? '?'})` +
      (req.chat?.title ? ` · chat «${req.chat.title}»` : '');
    log(`Question from ${who}${req.assistant ? ` for ${req.assistant}` : ''}: ${req.question}`);
    if (req.context && typeof req.context === 'object') {
      log(`Sections sent: ${sentNow.filter((k) => k !== 'diagnostics').join(', ') || '(none)'}` +
        ` · unchanged: ${Object.keys(req.same || {}).join(', ') || '(none)'}`);
      // Why the addon could not read some sections: for the log, not for the AI.
      if (req.context.diagnostics) {
        log(`Sections with errors in the game: ${JSON.stringify(req.context.diagnostics)}`);
        delete req.context.diagnostics;
      }
    }
    onEvent({ type: 'question', id: req.id, who, question: req.question });

    const started = Date.now();
    const isProbe = Boolean((req.probeStart || req.probe) && probeMonitor);
    const isProactive = req.proactive !== undefined;
    const shouldRecordUsage = Boolean(usageLedger && !isProbe && cfg?.provider !== 'echo' && cfg?.preset !== 'echo');
    const shouldRecordTranscript = Boolean(transcripts && !isProbe && cfg?.provider !== 'echo' && cfg?.preset !== 'echo');

    const recordTurnTranscript = ({ status, answerText, summaryText = '', topic = null }) => {
      if (!shouldRecordTranscript) return;
      const chatId = req.chat?.id ? String(req.chat.id) : null;
      const charKey = resolveCharKey(req.context, req.charKey);
      if (!chatId || !charKey) return;
      const legacyCharKey = (typeof req.legacyCharKey === 'string' && req.legacyCharKey && req.legacyCharKey !== charKey)
        ? req.legacyCharKey
        : null;
      const topicIcon = topic ? iconForKind(topic, chatId) : null;
      transcripts.recordTurn({
        charKey,
        legacyCharKey,
        chatId,
        title: req.chat?.title || null,
        fieldNotes: isProactive || chatId.startsWith('fn:'),
        assistant: req.assistant || null,
        icon: req.chat?.iconManual === true ? req.chat.icon : null,
        iconAuto: (req.chat?.iconManual !== true && req.chat?.icon) ? req.chat.icon : null,
        iconManual: req.chat?.iconManual === true ? true : (req.chat?.iconManual === false ? false : null),
        topicIcon,
        message: {
          id: req.id,
          question: req.question || '',
          answer: answerText || '',
          summary: summaryText || '',
          status,
          t: Math.floor(started / 1000),
          ...(req.proactive ? { proactive: req.proactive } : {}),
        },
      });
    };

    const cleanSentSections = sentNow.filter((k) => k !== 'diagnostics');
    const recordTurnUsage = ({ outcome, res = null, error = null, errCode = null, replyChars = null }) => {
      if (!shouldRecordUsage) return;
      const ut = error?.usageTelemetry || null;
      const tel = res?.telemetry || null;
      const baseMeta = extractProviderMeta(cfg, { proactive: isProactive, canSearchFn: canSearch });
      const sessionMeta = tel?.session || (ut ? {
        isNew: typeof ut.isNewSession === 'boolean' ? ut.isNewSession : null,
        reused: typeof ut.reusedSession === 'boolean' ? ut.reusedSession : null,
        resumed: typeof ut.resumedSession === 'boolean' ? ut.resumedSession : null,
        turnIndex: ut.turnIndex ?? null,
        compactionSource: ut.compactionSource || null,
      } : null);
      usageLedger.record({
        kind: isProactive ? 'proactive' : 'manual',
        outcome,
        attempt: tel?.attempt ?? ut?.attempt ?? 1,
        turnId: req.id,
        chatId: req.chat?.id ? String(req.chat.id) : null,
        sessionId: tel?.sessionId ?? ut?.sessionId ?? null,
        charKey: resolveCharKey(req.context, req.charKey),
        versions: req.addonVersion ? { addonVersion: String(req.addonVersion) } : undefined,
        provider: {
          id: baseMeta.id,
          preset: baseMeta.preset,
          requestedModel: baseMeta.requestedModel,
          resolvedModel: res?.resolvedModel ?? ut?.resolvedModel ?? null,
          effort: tel?.effort ?? ut?.effort ?? baseMeta.effort,
          protocolGen: tel?.protocolGen ?? ut?.protocolGen ?? null,
          webSearchEnabled: tel?.webSearchEnabled ?? ut?.webSearchEnabled ?? baseMeta.webSearchEnabled,
        },
        usage: res ? (res.usage ?? null) : (ut?.usage ?? null),
        contextUsage: res ? (res.contextUsage ?? null) : (ut?.contextUsage ?? null),
        rawUsage: res ? (res.rawUsage ?? null) : (ut?.rawUsage ?? null),
        timing: { durationMs: tel?.durationMs ?? ut?.durationMs ?? Math.max(0, Date.now() - started) },
        replyChars: replyChars ?? ut?.replyChars ?? null,
        errCode,
        proactiveKind: req.proactive?.kind || null,
        session: sessionMeta,
        context: tel?.context ?? ut?.context ?? null,
        tools: tel?.tools ?? ut?.tools ?? null,
        extras: tel?.extras ?? ut?.extras ?? {},
      });
    };

    const emitter = createTurnProgressEmitter({
      id: req.id,
      downlink,
      req,
      ...(progressOpts || {}),
    });
    rec.state = 'active';
    rec.emitter = emitter;

    let answer;
    let afterDelivery = null;
    try {
      const sig = rec.controller.signal;
      const askOpts = {
        contextCache: cache,
        almanac,
        sentSections: cleanSentSections,
        usageLedger,
        onUpdate: emitter.onUpdate,
        signal: sig,
      };
      // Channel probe: answered by the app itself, not by the AI.
      const workPromise = req.probeStart && probeMonitor
        ? (probeMonitor.activate(), Promise.resolve({
          text: runInLang(lang, () => t('probeRecording')), model: 'channel probe',
        }))
        : req.probe && probeMonitor
        ? Promise.resolve(probeReport(req.probe, probeMonitor)).then((r) => ({ ...r, model: 'channel probe' }))
        : Promise.resolve(runInLang(lang, () => askFn(
          cfg,
          resolveSystem(req),
          buildMessages(req),
          req,
          askOpts,
        )));

      let res;
      if (sig.aborted) {
        workPromise.catch(() => {});
        throw sig.reason || Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' });
      }
      res = await new Promise((resolve, reject) => {
        const onAbort = () => {
          workPromise.catch(() => {});
          reject(sig.reason || Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' }));
        };
        sig.addEventListener('abort', onAbort, { once: true });
        workPromise.then(
          (val) => { sig.removeEventListener('abort', onAbort); resolve(val); },
          (err) => { sig.removeEventListener('abort', onAbort); reject(err); },
        );
      });

      if (rec.cancelled) {
        const summary = emitter.cancel();
        recordTurnUsage({ outcome: 'cancelled', res, errCode: 'cancelled' });
        if (!isProactive && summary.hadPartial && typeof summary.partial === 'string' && summary.partial.trim()) {
          recordTurnTranscript({ status: 'cancelled', answerText: summary.partial });
        }
        if (!rec.cancelledEmitted) {
          rec.cancelledEmitted = true;
          downlink.sendControl({ kind: 'cancelled', id: req.id, hadPartial: summary.hadPartial });
        }
        onEvent({ type: 'cancelled', id: req.id, who, question: req.question, hadPartial: summary.hadPartial });
        return { id: req.id, ok: false, cancelled: true, hadPartial: summary.hadPartial };
      }

      const summary = emitter.finish();
      const { text, model, usage } = res;
      afterDelivery = typeof res?.afterDelivery === 'function' ? res.afterDelivery : null;
      const split = splitSummary(text);
      const replyText = cleanAnswer(split.text) || runInLang(lang, () => t('emptyAnswer'));
      const isFirstTurn = !req.proactive && !(Array.isArray(req.history) && req.history.length > 0);
      const topic = isFirstTurn
        ? classifyChatTopic({
          question: req.question,
          answer: replyText,
          context: req.context,
          tools: res?.telemetry?.tools || null,
          almanacTopics: res?.telemetry?.context?.almanacTopics || null,
        })
        : null;
      answer = {
        id: req.id,
        ok: true,
        text: replyText,
        answer: replyText,
        summary: split.text ? split.summary : '',
        ...(topic ? { topic } : {}),
        model,
        ...(summary.sources.length > 0 ? { sources: summary.sources } : {}),
      };
      if (usage) answer.tokens = { i: usage.input, c: usage.cached, o: usage.output };
      recordTurnUsage({ outcome: 'ok', res, replyChars: answer.answer.length });
      recordTurnTranscript({
        status: 'done',
        answerText: answer.answer,
        summaryText: answer.summary || '',
        topic: answer.topic || null,
      });
      const spent = usage ? `, ${usage.input + usage.output} tokens (${usage.input} read, ${usage.cached} cached, ${usage.output} written)` : '';
      log(`Reply (${model}, ${((Date.now() - started) / 1000).toFixed(1)} s${spent}):\n${answer.answer}`);
    } catch (e) {
      if (rec.cancelled || e?.code === 'ACP_CANCELLED') {
        const summary = emitter.cancel();
        recordTurnUsage({ outcome: 'cancelled', error: e, errCode: 'cancelled' });
        if (!isProactive && summary.hadPartial && typeof summary.partial === 'string' && summary.partial.trim()) {
          recordTurnTranscript({ status: 'cancelled', answerText: summary.partial });
        }
        if (!rec.cancelledEmitted) {
          rec.cancelledEmitted = true;
          try {
            downlink.sendControl({ kind: 'cancelled', id: req.id, hadPartial: summary.hadPartial });
          } catch (sendErr) {
            log(`Could not send cancelled control: ${sendErr.message}`);
          }
        }
        log(`Turn cancelled (${req.id}).`);
        onEvent({ type: 'cancelled', id: req.id, who, question: req.question, hadPartial: summary.hadPartial });
        return { id: req.id, ok: false, cancelled: true, hadPartial: summary.hadPartial };
      }
      emitter.finish();
      const { errCode, detail } = normalizeErrorCode(e);
      const outcome = e?.code === 'ACP_TIMEOUT' || errCode === 'timeout' ? 'timeout' : 'error';
      recordTurnUsage({ outcome, error: e, errCode });
      const errText = `Error: ${e.message}`;
      answer = {
        id: req.id,
        ok: false,
        errCode,
        text: errText,
        answer: errText,
        ...(detail ? { detail } : {}),
      };
      log(`Error: ${e.message}`);
    } finally {
      rec.state = 'done';
      rec.emitter = null;
    }

    onEvent({ type: 'answer', id: req.id, who, question: req.question, ok: answer.ok, answer: plainAnswer(answer.answer), tokens: answer.tokens || null });

    downlink.sendReply({
      id: answer.id,
      ok: answer.ok,
      text: answer.text,
      ...(answer.errCode ? { errCode: answer.errCode } : {}),
      ...(answer.detail ? { detail: answer.detail } : {}),
      ...(answer.model ? { model: answer.model } : {}),
      ...(answer.tokens ? { tokens: answer.tokens } : {}),
      ...(answer.sources ? { sources: answer.sources } : {}),
      ...(answer.summary ? { summary: answer.summary } : {}),
      ...(answer.topic ? { topic: answer.topic } : {}),
    }, { lang });

    if (afterDelivery && answer.ok) {
      Promise.resolve()
        .then(() => afterDelivery())
        .catch((e) => log(`Auto-compaction background error: ${e.message}`));
    }
    return answer;
  };

  const submit = (req) => {
    if (req.cancel === true) return cancel(req);
    if (req.downlink) downlink.syncCursor(req.downlink);
    if (cancelledIds.has(req.id)) return Promise.resolve(null);
    if (downlink.isProcessed(req.id) || queuedIds.has(req.id)) return Promise.resolve(null);

    // Defensively synthesize the question for structured proactive requests
    // even when callers construct req directly without parseRequest.
    withProactiveQuestion(req);

    // Run legacy Character Key migration and Chat Restore before Context Sync
    // resolution so a wiped SavedVariables DB recovers on packet #1.
    const moved = moveLegacyCharKey(req, { contextCache: cache, memory, log });
    processForgetAndRestore(req, { transcripts, forgetSessionFn, downlink, log });

    // Quiet wipe-check hello: zero LLM cost, acks so the addon clears pendingForget (#54).
    if (req.op === 'hello') {
      downlink.markProcessed(req.id);
      try {
        downlink.sendControl({ kind: 'ack', id: req.id, op: 'hello' });
      } catch (e) {
        log(`Could not send hello ack: ${e.message}`);
      }
      return Promise.resolve({ id: req.id, ok: true, hello: true });
    }

    // Context Sync Token (ADR-0016): capture sentNow before resolveSync mutates req.context.
    const sentNow = Object.keys(req.context || {});
    let resolvedBySync = false;
    if (typeof req.sync === 'string') {
      if (!resolveSyncRequest(req, { contextCache: cache, downlink, log, saveCache: persistCache, retryIds })) {
        return Promise.resolve(null);
      }
      resolvedBySync = true;
    }

    // Ambient Sync: store context, ack once, never ask the AI (ADR-0016).
    if (req.op === 'sync') {
      downlink.markProcessed(req.id);
      const missing = resolvedBySync ? [] : resolveContext(req, cache);
      if (!resolvedBySync || moved.sections) persistCache(cache);
      if (missing.length) {
        log(`Missing from the cache: ${missing.join(', ')}. Asking the addon to resend everything.`);
        try {
          downlink.sendControl({ kind: 'resync', resync: Math.floor(Date.now() / 1000), id: req.id });
        } catch (e) {
          log(`Could not send resync: ${e.message}`);
        }
        return Promise.resolve(null);
      }
      try {
        downlink.sendControl({ kind: 'ack', id: req.id, op: 'sync' });
      } catch (e) {
        log(`Could not send ack: ${e.message}`);
      }
      log(`Ambient Sync stored: ${sentNow.filter((k) => k !== 'diagnostics').join(', ') || '(nothing new)'}` +
        ` · unchanged: ${Object.keys(req.same || {}).join(', ') || '(none)'}`);
      return Promise.resolve({ id: req.id, ok: true, sync: true });
    }

    // Reject unknown proactive kinds before CONTROL(ack) or queueing so no ack Slot is wasted.
    if (req.proactive !== undefined && !PROACTIVE_KINDS.includes(req.proactive?.kind)) {
      const lang = playerLang({ lang: req.lang, client: req.context?.client });
      downlink.markProcessed(req.id);
      log(`Proactive tip dropped (${req.proactive?.kind ?? '?'} is not a known moment).`);
      downlink.sendReply({ id: req.id, ok: false, text: '', skipped: true }, { lang });
      return Promise.resolve(null);
    }

    queuedIds.add(req.id);
    const { ctx, delta } = deriveAckContext(req, cache);
    const isAcp = cfg?.provider === 'antigravity' || cfg?.provider === 'claude-code';
    try {
      downlink.sendControl({
        kind: 'ack',
        id: req.id,
        ctx,
        delta,
        ...(isAcp ? { acp: true } : {}),
      });
    } catch (e) {
      log(`Could not send ack: ${e.message}`);
    }

    const rec = {
      id: req.id,
      chatId: req.chat?.id ? String(req.chat.id) : null,
      state: 'queued',
      cancelled: false,
      cancelledEmitted: false,
      preempted: false,
      controller: new AbortController(),
      emitter: null,
      proactive: req.proactive !== undefined,
      lang: playerLang({ lang: req.lang, client: req.context?.client }),
    };
    pendingTurns.set(req.id, rec);
    if (req.proactive === undefined) preemptProactive();

    queue = queue
      .then(() => executeTurn(req, rec, { sentNow, resolvedBySync, moved }))
      .catch((e) => log(`Error: ${e.message}`))
      .finally(() => {
        queuedIds.delete(req.id);
        if (pendingTurns.get(req.id) === rec) pendingTurns.delete(req.id);
      });
    return queue;
  };

  const stop = () => {
    try {
      Promise.resolve(closeSessionsFn()).catch(() => {});
    } catch {}
  };

  return { submit, cancel, stop };
}
