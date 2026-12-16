// Receives Forever AI Companion requests from the game, asks the AI, and delivers the
// answer back to the addon over Metric Font (.ttf) Downlink frames.
//
// Requests arrive via:
//  - the silent voice (voice-inbox.js)
//  - the Pixel Strip read straight from the screen (screen-reader.js)
//  - screenshots in WoW's Screenshots folder (older addon versions)
import fs from 'node:fs';
import path from 'node:path';
import { PROACTIVE_KINDS, wowPaths } from './config.js';
import { decodeImage } from './image.js';
import { GridUnreadableError, decodeGrid } from './grid.js';
import { createDownlink } from './downlink/pool.js';
import { buildMessages, buildSystem, cleanAnswer, loadKnowledge, plainAnswer, playerLang } from './prompt.js';
import { guideFreshness } from './guide.js';
import { ask, canSearch, closeProviderSessions } from './providers/index.js';
import { loadContextCache, resolveContext, saveContextCache } from './context-cache.js';
import { startScreenReader } from './screen-reader.js';
import { probeReport, startProbeMonitor } from './probe.js';
import { startVoiceInbox } from './voice-inbox.js';
import { runInLang, t } from './i18n.js';

const SCREENSHOT_RE = /^WoWScrnShot_.*\.(png|tga|jpe?g)$/i;

export function parseRequest(payload) {
  const req = JSON.parse(payload.toString('utf8'));
  if (!req || typeof req.id !== 'string' || typeof req.question !== 'string') {
    throw new Error('Request without id or question');
  }
  return req;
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
}) {
  if (downlink.isProcessed(req.id)) return null;
  downlink.markProcessed(req.id);

  if (req.downlink) {
    downlink.syncCursor(req.downlink);
  }

  // Fill in the sections the addon skipped because they did not change.
  const sentNow = Object.keys(req.context || {});
  const missing = resolveContext(req, contextCache);
  saveCache(contextCache);
  if (missing.length) {
    log(`Missing from the cache: ${missing.join(', ')}. Asking the addon to resend everything.`);
    downlink.sendControl({ kind: 'resync', resync: Math.floor(Date.now() / 1000) });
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
    log(`Secciones enviadas: ${sentNow.filter((k) => k !== 'diagnostics').join(', ') || '(ninguna)'}` +
      ` · sin cambios: ${Object.keys(req.same || {}).join(', ') || '(ninguna)'}`);
    // Why the addon could not read some sections: for the log, not for the AI.
    if (req.context.diagnostics) {
      log(`Sections with errors in the game: ${JSON.stringify(req.context.diagnostics)}`);
      delete req.context.diagnostics;
    }
  }
  onEvent({ type: 'question', id: req.id, who, question: req.question });
  const started = Date.now();
  let answer;
  let afterDelivery = null;
  try {
    // Channel probe: answered by the app itself, not by the AI. The addon
    // first asks the app to start watching the game's files (probeStart).
    const res = req.probeStart && probeMonitor
      ? (probeMonitor.activate(), {
        text: runInLang(lang, () => t('probeRecording')), model: 'prueba de canales',
      })
      : req.probe && probeMonitor
      ? { ...(await probeReport(req.probe, probeMonitor)), model: 'prueba de canales' }
      : await runInLang(lang, () => ask(cfg, typeof system === 'function' ? system(req) : system, buildMessages(req), req, { contextCache, almanac }));
    const { text, model, usage } = res;
    afterDelivery = typeof res?.afterDelivery === 'function' ? res.afterDelivery : null;
    const replyText = cleanAnswer(text) || runInLang(lang, () => t('emptyAnswer'));
    answer = { id: req.id, ok: true, text: replyText, answer: replyText, model };
    // Tokens the answer used, shown in the game under the answer.
    if (usage) answer.tokens = { i: usage.input, c: usage.cached, o: usage.output };
    const spent = usage ? `, ${usage.input + usage.output} tokens (${usage.input} read, ${usage.cached} cached, ${usage.output} written)` : '';
    log(`Respuesta (${model}, ${((Date.now() - started) / 1000).toFixed(1)} s${spent}):\n${answer.answer}`);
  } catch (e) {
    const errText = `Error: ${e.message}`;
    answer = { id: req.id, ok: false, text: errText, answer: errText };
    log(`Error: ${e.message}`);
  }
  onEvent({ type: 'answer', id: req.id, who, question: req.question, ok: answer.ok, answer: plainAnswer(answer.answer), tokens: answer.tokens || null });

  downlink.sendReply({
    id: answer.id,
    ok: answer.ok,
    text: answer.text,
    ...(answer.model ? { model: answer.model } : {}),
    ...(answer.tokens ? { tokens: answer.tokens } : {}),
  }, { lang });
  if (afterDelivery) {
    Promise.resolve()
      .then(() => afterDelivery())
      .catch((e) => log(`Auto-compaction background error: ${e.message}`));
  }
  return answer;
}

// Starts listening. Returns { stop(), enqueue() }.
// guides: { current() -> newest Forever guide, onPatch() -> look for a newer one }.
export function startWatcher({ cfg, wowDir, downlink: injectedDownlink = null, log = () => {}, onEvent = () => {}, screenReader = true, voiceInbox = true, guides = null }) {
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
  let queue = Promise.resolve();
  const queuedIds = new Set();
  const enqueue = (req) => {
    if (req.downlink) downlink.syncCursor(req.downlink);
    if (!downlink.isProcessed(req.id) && !queuedIds.has(req.id)) {
      queuedIds.add(req.id);
      try {
        downlink.sendControl({ kind: 'ack', id: req.id });
      } catch (e) {
        log(`Could not send ack: ${e.message}`);
      }
    }
    queue = queue
      .then(() => handleRequest(req, {
        cfg, downlink, system, log, onEvent, contextCache, saveCache: saveContextCache, probeMonitor, almanac: guides?.almanac || null,
      }))
      .catch((e) => log(`Error: ${e.message}`))
      .finally(() => queuedIds.delete(req.id));
    return queue;
  };

  // A request we saw but could not read: tell the addon so the question
  // shows an error instead of "thinking..." forever.
  const reportFailure = (message) => {
    const failedAt = Math.floor(Date.now() / 1000);
    try {
      downlink.sendControl({ kind: 'failed', failedAt, message });
    } catch (e) {
      log(`Could not report read failure: ${e.message}`);
    }
    onEvent({ type: 'problem', message });
  };

  // Strip read from the screen.
  const doneSeqs = new Set();
  const reader = screenReader
    ? startScreenReader({
      log,
      onFrame: (img) => {
        if (doneSeqs.has(img.seq)) return;
        let payload;
        try {
          payload = decodeGrid(img);
        } catch (e) {
          if (e instanceof GridUnreadableError && img.attempt >= 3) {
            doneSeqs.add(img.seq);
            log(`Franja ilegible: ${e.message}`);
            reportFailure(t('unreadableScreen'));
          }
          return;
        }
        if (!payload) return;
        doneSeqs.add(img.seq);
        try {
          enqueue(parseRequest(payload));
        } catch (e) {
          log(`Invalid request: ${e.message}`);
        }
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
          log(`Captura ${name}: ${e.message}`);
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
      if (reader) reader.stop();
      probeMonitor.stop();
      if (voice) voice.stop();
      closeProviderSessions().catch(() => {});
    },
  };
}
