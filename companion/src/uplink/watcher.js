// Receives Forever AI Companion requests from the game, asks the AI, and delivers the
// answer back to the addon over Metric Font (.ttf) Downlink frames.
//
// Requests arrive via:
//  - the silent voice (voice-inbox.js)
//  - the Rune Halo (or the older Pixel Strip) read straight from the screen (screen-reader.js);
//    multi-Beat bursts are reassembled and repaired by retransmit.js
//  - screenshots in WoW's Screenshots folder (older addon versions)
import fs from 'node:fs';
import path from 'node:path';
import { PROACTIVE_KINDS, wowPaths } from '../config.js';
import { decodeImage } from './image.js';
import { GridUnreadableError, decodeGrid, parseFrame } from './grid.js';
import { parseBeat } from './rune-halo.js';
import { createRetransmit } from './retransmit.js';
import { createDownlink } from '../downlink/pool.js';
import { createTurnProgressEmitter, deriveAckContext, normalizeErrorCode } from '../downlink/progress.js';
import { splitSummary } from '../context/summary.js';
import { classifyChatTopic, iconForKind } from '../context/topic.js';
import { getTranscriptStore, packRestoreFrames } from '../context/transcripts.js';
import { buildMessages, buildSystem, cleanAnswer, loadKnowledge, plainAnswer, playerLang } from '../prompt.js';
import { guideFreshness } from '../guide.js';
import { ask, canSearch, cancelActiveTurn, closeProviderSessions, getAcpEngine, getCompanionMemory } from '../providers/index.js';
import { resolveCharKey } from '../context/compactor.js';
import { extractProviderMeta, getUsageLedger } from '../usage/index.js';
import { migrateCharKey } from '../context/charkey.js';
import { loadContextCache, resolveContext, resolveSync, saveContextCache } from '../context-cache.js';
import { withProactiveQuestion } from '../context/proactive.js';
import { startScreenReader } from './screen-reader.js';
import { probeReport, startProbeMonitor } from './probe.js';
import { startVoiceInbox } from './voice-inbox.js';
import { runInLang, t } from '../i18n.js';

const SCREENSHOT_RE = /^WoWScrnShot_.*\.(png|tga|jpe?g)$/i;

export function parseRequest(payload) {
  const req = JSON.parse(payload.toString('utf8'));
  if (!req || typeof req.id !== 'string' || !req.id) {
    throw new Error('Request without id or question');
  }
  if (req.cancel === true) return req;
  if (typeof req.question !== 'string') {
    // A structured tip carries its subject in `proactive`; Ambient Sync and quiet hello have no question.
    if (req.proactive === undefined && req.op !== 'sync' && req.op !== 'hello') throw new Error('Request without id or question');
    req.question = '';
  }
  return withProactiveQuestion(req);
}

// Context Sync (contract §1-§2): a request with a Context Sync Token is
// resolved before it is acked or queued. The sections it sent are noted first,
// because resolving fills `req.context` from the cache.
const sentSections = new WeakMap();
const syncResolved = new WeakSet();
const restoreProcessed = new WeakSet();
const RESYNC_RETRY_IDS_MAX = 256;

// Processes deleted-chat tombstones, optional icon metadata, and SavedVariables-wipe
// Chat Restore (#54, ADR-0020). Runs once per request BEFORE resolveSyncRequest so a
// wiped DB recovers immediately even if context-cache.json still holds pre-wipe sections.
function processForgetAndRestore(req, { transcripts, forgetSessionFn, downlink, log }) {
  if (!req || !transcripts || restoreProcessed.has(req)) return { forgotten: 0, restored: 0, deferred: false };
  restoreProcessed.add(req);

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

// Returns true when the turn may go on. A mismatched request is not acked,
// queued or marked processed: the addon is asked to resend (the same id for a
// manual ask), and the resend must not be deduplicated.
function resolveSyncRequest(req, { contextCache, downlink, log, saveCache, retryIds }) {
  if (typeof req.sync !== 'string' || syncResolved.has(req)) return true;
  sentSections.set(req, Object.keys(req.context || {}));
  const { matched } = resolveSync(req, contextCache);
  saveCache(contextCache);
  if (matched) {
    syncResolved.add(req);
    return true;
  }
  if (req.resyncRetry === true) {
    // Loop guard: never ask twice. Answer with the context we have.
    log(`Warning: the context of ${req.id} still does not match after a full resend. Answering with what the request carried.`);
    syncResolved.add(req);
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

// Reads one screenshot. Returns the parsed request or null if it is a normal screenshot.
export function readRequest(file) {
  if (/\.jpe?g$/i.test(file)) return null;
  const payload = decodeGrid(decodeImage(fs.readFileSync(file), file));
  return payload ? parseRequest(payload) : null;
}

export async function handleRequest(req, {
  cfg, downlink, system, log = () => {}, onEvent = () => {},
  contextCache = {}, saveCache = () => {}, probeMonitor = null, almanac = null,
  askFn = ask, turnControl = null, progressOpts = null, memory = getCompanionMemory(),
  retryIds = new Set(), usageLedger = getUsageLedger(),
  transcripts = getTranscriptStore(),
  forgetSessionFn = (chatId) => getAcpEngine().resetSession(chatId),
}) {
  if (turnControl?.cancelled) {
    downlink.markProcessed(req.id);
    return { id: req.id, ok: false, cancelled: true };
  }
  if (downlink.isProcessed(req.id)) return null;

  if (req.downlink) {
    downlink.syncCursor(req.downlink);
  }

  const moved = moveLegacyCharKey(req, { contextCache, memory, log });
  processForgetAndRestore(req, { transcripts, forgetSessionFn, downlink, log });

  // Quiet wipe-check hello: zero LLM cost, acks so the addon clears pendingForget (#54).
  if (req.op === 'hello') {
    downlink.markProcessed(req.id);
    try {
      downlink.sendControl({ kind: 'ack', id: req.id, op: 'hello' });
    } catch (e) {
      log(`Could not send hello ack: ${e.message}`);
    }
    return { id: req.id, ok: true, hello: true };
  }

  // A Context Sync request is normally resolved at enqueue, before the ack.
  // One handed straight here is resolved now; a mismatch is not marked processed.
  if (!resolveSyncRequest(req, { contextCache, downlink, log, saveCache, retryIds })) return null;
  downlink.markProcessed(req.id);
  withProactiveQuestion(req);

  // Fill in the sections the addon skipped because they did not change.
  const sentNow = sentSections.get(req) || Object.keys(req.context || {});
  const resolvedBySync = syncResolved.has(req);
  const missing = resolvedBySync ? [] : resolveContext(req, contextCache);
  if (!resolvedBySync || moved.sections) saveCache(contextCache);
  if (missing.length) {
    log(`Missing from the cache: ${missing.join(', ')}. Asking the addon to resend everything.`);
    downlink.sendControl({ kind: 'resync', resync: Math.floor(Date.now() / 1000), ...(req.op === 'sync' ? { id: req.id } : {}) });
  }

  // Ambient Sync: the context is stored and nothing is asked (contract §3).
  if (req.op === 'sync') {
    if (missing.length) return null;
    try {
      downlink.sendControl({ kind: 'ack', id: req.id, op: 'sync' });
    } catch (e) {
      log(`Could not send ack: ${e.message}`);
    }
    log(`Ambient Sync stored: ${sentNow.filter((k) => k !== 'diagnostics').join(', ') || '(nothing new)'}` +
      ` · unchanged: ${Object.keys(req.same || {}).join(', ') || '(none)'}`);
    return { id: req.id, ok: true, sync: true };
  }

  const lang = playerLang({ lang: req.lang, client: req.context?.client });

  // Which moments are on is decided in the game (Options → AddOns). The app
  // only refuses a kind it does not know. The game removes a skipped tip.
  if (req.proactive !== undefined && !PROACTIVE_KINDS.includes(req.proactive?.kind)) {
    log(`Proactive tip dropped (${req.proactive?.kind ?? '?'} is not a known moment).`);
    downlink.sendReply({ id: req.id, ok: false, text: '', skipped: true }, { lang });
    return null;
  }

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
  turnControl?.onStart?.(emitter);
  let answer;
  let afterDelivery = null;
  try {
    // Channel probe: answered by the app itself, not by the AI. The addon
    // first asks the app to start watching the game's files (probeStart).
    const askOpts = {
      contextCache,
      almanac,
      sentSections: cleanSentSections,
      usageLedger,
      onUpdate: emitter.onUpdate,
      ...(turnControl?.signal ? { signal: turnControl.signal } : {}),
    };
    const workPromise = req.probeStart && probeMonitor
      ? (probeMonitor.activate(), Promise.resolve({
        text: runInLang(lang, () => t('probeRecording')), model: 'channel probe',
      }))
      : req.probe && probeMonitor
      ? Promise.resolve(probeReport(req.probe, probeMonitor)).then((r) => ({ ...r, model: 'channel probe' }))
      : Promise.resolve(runInLang(lang, () => askFn(
        cfg,
        typeof system === 'function' ? system(req) : system,
        buildMessages(req),
        req,
        askOpts,
      )));

    let res;
    if (turnControl?.signal) {
      const sig = turnControl.signal;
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
    } else {
      res = await workPromise;
    }

    if (turnControl?.cancelled) {
      const summary = emitter.cancel();
      recordTurnUsage({ outcome: 'cancelled', res, errCode: 'cancelled' });
      if (!isProactive && summary.hadPartial && typeof summary.partial === 'string' && summary.partial.trim()) {
        recordTurnTranscript({ status: 'cancelled', answerText: summary.partial });
      }
      if (!turnControl.cancelledEmitted) {
        turnControl.cancelledEmitted = true;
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
    // Tokens the answer used, shown in the game under the answer.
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
    if (turnControl?.cancelled || e?.code === 'ACP_CANCELLED') {
      const summary = emitter.cancel();
      recordTurnUsage({ outcome: 'cancelled', error: e, errCode: 'cancelled' });
      if (!isProactive && summary.hadPartial && typeof summary.partial === 'string' && summary.partial.trim()) {
        recordTurnTranscript({ status: 'cancelled', answerText: summary.partial });
      }
      if (!turnControl?.cancelledEmitted) {
        if (turnControl) turnControl.cancelledEmitted = true;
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
    turnControl?.onEnd?.();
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
}

// Starts listening. Returns { stop(), enqueue() }.
// guides: { current() -> newest Forever guide, onPatch() -> look for a newer one }.
export function startWatcher({
  cfg, wowDir, downlink: injectedDownlink = null, log = () => {}, onEvent = () => {},
  screenReader = true, voiceInbox = true, guides = null,
  askFn = ask, cancelTurnFn = cancelActiveTurn, progressOpts = null,
  startScreenReaderFn = startScreenReader, retransmitOpts = null,
  usageLedger = getUsageLedger(),
  transcripts = getTranscriptStore(),
  forgetSessionFn = (chatId) => getAcpEngine().resetSession(chatId),
}) {
  const paths = wowPaths(wowDir);
  fs.mkdirSync(paths.screenshots, { recursive: true });
  const downlink = injectedDownlink || createDownlink({ wowDir, log });
  // The personality depends on the assistant the player picked (req.assistant).
  const knowledge = loadKnowledge();
  const system = (req) => {
    const client = req.context?.client || null;
    const guide = guides?.current();
    // The game was patched after the guide: fetch a newer guide for next time
    // (this answer already tells the AI to double-check).
    if (guide && guideFreshness(guide, { client }).gameNewer) guides.onPatch();
    const topics = guides?.topics?.();
    return buildSystem(knowledge, req.assistant, {
      canSearch: canSearch(cfg), client, lang: req.lang,
      question: req.question, context: req.context, proactive: req.proactive, ...(guide ? { guide } : {}), ...(topics ? { topics } : {}),
    });
  };
  const contextCache = loadContextCache();
  // Idle until the addon starts a channel test (see probe.js).
  const probeMonitor = startProbeMonitor({ wowDir, log });

  // One request at a time, whatever the source.
  // CONTROL(ack) is emitted immediately on receipt, BEFORE awaiting earlier turns.
  // Out-of-band cancel requests preempt the serial queue immediately.
  let queue = Promise.resolve();
  const queuedIds = new Set();
  const pendingTurns = new Map();
  const cancelledIds = new Set();
  const retryIds = new Set(); // ids already sent one resync_retry
  const turnDeps = (turnControl) => ({
    cfg,
    downlink,
    system,
    log,
    onEvent,
    contextCache,
    saveCache: saveContextCache,
    probeMonitor,
    almanac: guides?.almanac || null,
    askFn,
    turnControl,
    progressOpts,
    retryIds,
    usageLedger,
    transcripts,
    forgetSessionFn,
  });

  // A manual ask preempts every proactive tip on the companion (contract §6):
  // a queued one is dropped, an in-flight one is cancelled, and each is
  // answered skipped so the addon removes its pending Field Notes entry
  // silently. A preempted tip is never answered afterwards.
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

  const enqueue = (req) => {
    if (req.downlink) downlink.syncCursor(req.downlink);

    if (req.cancel === true) {
      if (cancelledIds.has(req.id)) {
        return Promise.resolve({ id: req.id, cancelled: true, duplicate: true });
      }
      cancelledIds.add(req.id);
      const rec = pendingTurns.get(req.id);
      if (rec?.preempted) return Promise.resolve({ id: req.id, cancelled: true, duplicate: true });
      if (rec && rec.state === 'queued') {
        rec.cancelled = true;
        rec.cancelledEmitted = true;
        downlink.markProcessed(req.id);
        try {
          downlink.sendControl({ kind: 'cancelled', id: req.id, hadPartial: false });
        } catch (e) {
          log(`Could not send cancelled control: ${e.message}`);
        }
        onEvent({ type: 'cancelled', id: req.id, hadPartial: false, queued: true });
        return Promise.resolve({ id: req.id, cancelled: true, hadPartial: false, wasQueued: true });
      }
      if (rec && rec.state === 'active') {
        rec.cancelled = true;
        const summary = rec.emitter ? rec.emitter.cancel() : { hadPartial: false };
        const hadPartial = Boolean(summary?.hadPartial);
        if (!rec.cancelledEmitted) {
          rec.cancelledEmitted = true;
          try {
            downlink.sendControl({ kind: 'cancelled', id: req.id, hadPartial });
          } catch (e) {
            log(`Could not send cancelled control: ${e.message}`);
          }
        }
        const sessionKey = rec.chatId || (req.chatId ? String(req.chatId) : null) || (req.chat?.id ? String(req.chat.id) : null);
        const cancelPromise = Promise.resolve()
          .then(() => cancelTurnFn(sessionKey ? { sessionKey } : {}))
          .catch((e) => {
            log(`Could not cancel active turn: ${e.message}`);
            return { cancelled: false };
          });
        const abortErr = Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' });
        rec.controller.abort(abortErr);
        return cancelPromise.then(() => ({ id: req.id, cancelled: true, hadPartial }));
      }
      if (!downlink.isProcessed(req.id)) {
        downlink.markProcessed(req.id);
        try {
          downlink.sendControl({ kind: 'cancelled', id: req.id, hadPartial: false });
        } catch (e) {
          log(`Could not send cancelled control: ${e.message}`);
        }
        onEvent({ type: 'cancelled', id: req.id, hadPartial: false });
      }
      return Promise.resolve({ id: req.id, cancelled: true, hadPartial: false });
    }

    if (cancelledIds.has(req.id)) {
      return Promise.resolve(null);
    }

    let rec = pendingTurns.get(req.id);
    const fresh = !downlink.isProcessed(req.id) && !queuedIds.has(req.id);
    if ((req.op === 'sync' || req.op === 'hello') && !fresh) return Promise.resolve(null);
    if (fresh && req.op === 'hello') return handleRequest(req, turnDeps(null));
    if (fresh) {
      moveLegacyCharKey(req, { contextCache, memory: getCompanionMemory(), log });
      processForgetAndRestore(req, { transcripts, forgetSessionFn, downlink, log });
    }
    if (fresh && typeof req.sync === 'string') {
      // Resolve the Context Sync Token before the ack and the queue (contract §2).
      if (!resolveSyncRequest(req, { contextCache, downlink, log, saveCache: saveContextCache, retryIds })) {
        return Promise.resolve(null);
      }
    }
    // Ambient Sync: no turn at all, just the stored context and one ack.
    if (fresh && req.op === 'sync') return handleRequest(req, turnDeps(null));
    if (fresh) {
      queuedIds.add(req.id);
      const { ctx, delta } = deriveAckContext(req, contextCache);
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
      rec = {
        id: req.id,
        chatId: req.chat?.id ? String(req.chat.id) : null,
        state: 'queued',
        cancelled: false,
        cancelledEmitted: false,
        controller: new AbortController(),
        emitter: null,
        proactive: req.proactive !== undefined,
        lang: playerLang({ lang: req.lang, client: req.context?.client }),
      };
      pendingTurns.set(req.id, rec);
      if (req.proactive === undefined) preemptProactive();
    }

    const turnControl = rec
      ? {
        get cancelled() { return rec.cancelled; },
        get cancelledEmitted() { return rec.cancelledEmitted; },
        set cancelledEmitted(v) { rec.cancelledEmitted = v; },
        signal: rec.controller.signal,
        onStart(emitter) {
          rec.state = 'active';
          rec.emitter = emitter;
        },
        onEnd() {
          rec.state = 'done';
          rec.emitter = null;
        },
      }
      : null;

    queue = queue
      .then(() => {
        if (rec?.cancelled) {
          downlink.markProcessed(req.id);
          return null;
        }
        return handleRequest(req, turnDeps(turnControl));
      })
      .catch((e) => log(`Error: ${e.message}`))
      .finally(() => {
        queuedIds.delete(req.id);
        if (pendingTurns.get(req.id) === rec) pendingTurns.delete(req.id);
      });
    return queue;
  };

  // A request we saw but could not read: tell the addon so the question
  // shows an error instead of "thinking..." forever. `burstId` scopes it to one
  // multi-Beat burst (absent when no Beat header was ever decoded).
  const reportFailure = (message, errCode = 'unreadable', { burstId, failedAt = Math.floor(Date.now() / 1000) } = {}) => {
    try {
      downlink.sendControl({
        kind: 'failed',
        ...(burstId ? { burstId } : {}),
        errCode,
        failedAt,
        message,
      });
    } catch (e) {
      log(`Could not report read failure: ${e.message}`);
    }
    onEvent({ type: 'problem', errCode, message });
  };

  const submit = (payload, what) => {
    try {
      enqueue(parseRequest(payload));
    } catch (e) {
      log(`Invalid ${what}: ${e.message}`);
    }
  };

  // Multi-Beat Rune Halo bursts: reassembly, selective retransmit and the
  // single-active-burst rule live in retransmit.js (ADR-0017).
  const retransmit = createRetransmit({
    sendControl: (ctrl) => {
      try {
        downlink.sendControl(ctrl);
      } catch (e) {
        log(`Could not send ${ctrl.kind}: ${e.message}`);
      }
    },
    onComplete: (whole, { burstId, count, rounds }) => {
      // What /ai status calls "last send", so a live test can be read from the log alone.
      log(`Burst ${burstId}: ${whole.length} bytes in ${count} Beats${rounds ? ` after ${rounds} retransmit round(s)` : ''}.`);
      let payload;
      try {
        payload = parseFrame(whole);
      } catch (e) {
        log(`Invalid request: reassembled burst ${burstId} is corrupt (${e.message})`);
        reportFailure(t('unreadableUplink'), 'unreadable', { burstId });
        return;
      }
      submit(payload, 'request');
    },
    onFailed: (info) => {
      log(`Unreadable Uplink${info.burstId ? ` (burst ${info.burstId})` : ''}: giving up.`);
      reportFailure(info.message, info.errCode, { burstId: info.burstId, failedAt: info.failedAt });
    },
    failMessage: () => t('unreadableUplink'),
    log,
    ...(retransmitOpts || {}),
  });

  // Rune Halo (or legacy strip) read from the screen.
  const doneSeqs = new Set();
  const reader = screenReader
    ? startScreenReaderFn({
      log,
      onFrame: (img) => {
        if (doneSeqs.has(img.seq)) return;
        let payload;
        try {
          payload = decodeGrid(img);
        } catch (e) {
          if (e instanceof GridUnreadableError && img.attempt >= 3) {
            doneSeqs.add(img.seq);
            log(`Unreadable Uplink frame: ${e.message}`);
            retransmit.onUnreadable();
          }
          return;
        }
        if (!payload) return;
        doneSeqs.add(img.seq);
        const beat = parseBeat(payload);
        if (beat) {
          retransmit.onBeat(beat);
          return;
        }
        if (payload[0] === 0x1e) {
          // JSON never starts with 0x1E: a malformed Beat header. It says nothing about the active burst.
          log('Ignored a Beat with a malformed header.');
          return;
        }
        retransmit.onSingleFrame();
        log(`Single-frame request: ${payload.length} bytes.`);
        submit(payload, 'request');
      },
    })
    : null;

  // Invisible channel: the silent Windows/macOS voice.
  const voice = voiceInbox
    ? startVoiceInbox({
      log,
      onPayload: (payload) => {
        try {
          enqueue(parseRequest(payload));
        } catch (e) {
          log(`Invalid voice request: ${e.message}`);
        }
      },
    })
    : null;

  // Screenshots (older addon versions).
  const seen = new Set();
  const sizes = new Map();
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      for (const name of fs.readdirSync(paths.screenshots)) {
        if (!SCREENSHOT_RE.test(name) || seen.has(name)) continue;
        const file = path.join(paths.screenshots, name);
        let size;
        try { size = fs.statSync(file).size; } catch { continue; }
        if (size === 0 || sizes.get(name) !== size) { sizes.set(name, size); continue; }
        sizes.delete(name);
        let req;
        try {
          req = readRequest(file);
        } catch (e) {
          log(`Screenshot ${name}: ${e.message}`);
          seen.add(name);
          if (e instanceof GridUnreadableError) {
            fs.rmSync(file, { force: true });
            reportFailure(e.message);
          }
          continue;
        }
        if (!req) { seen.add(name); continue; }
        fs.rmSync(file, { force: true });
        await enqueue(req);
      }
    } catch (e) {
      log(`Error: ${e.message}`);
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(poll, cfg.pollMs);
  poll();

  return {
    enqueue,
    stop: () => {
      clearInterval(timer);
      retransmit.dispose();
      if (reader) reader.stop();
      probeMonitor.stop();
      if (voice) voice.stop();
      closeProviderSessions().catch(() => {});
    },
  };
}
