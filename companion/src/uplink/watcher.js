// Uplink transport adapter: ingests Forever AI Companion requests from the game
// and hands them to the turn dispatcher (src/turns/dispatcher.js).
//
// Requests arrive via:
//  - the silent Voice Uplink (voice-inbox.js)
//  - the Rune Halo (or legacy Visual Uplink strip) read from the screen (screen-reader.js);
//    multi-Beat bursts are reassembled and repaired by retransmit.js
//  - screenshots in WoW's Screenshots folder (older addon versions)
import fs from 'node:fs';
import path from 'node:path';
import { wowPaths } from '../config.js';
import { decodeImage } from './image.js';
import { GridUnreadableError, decodeGrid, parseFrame } from './grid.js';
import { parseBeat } from './rune-halo.js';
import { createRetransmit } from './retransmit.js';
import { createDownlink } from '../downlink/pool.js';
import { withProactiveQuestion } from '../context/proactive.js';
import { startScreenReader } from './screen-reader.js';
import { startProbeMonitor } from './probe.js';
import { startVoiceInbox } from './voice-inbox.js';
import { createTurnDispatcher } from '../turns/dispatcher.js';
import { t } from '../i18n.js';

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

// Reads one screenshot. Returns the parsed request or null if it is a normal screenshot.
export function readRequest(file) {
  if (/\.jpe?g$/i.test(file)) return null;
  const payload = decodeGrid(decodeImage(fs.readFileSync(file), file));
  return payload ? parseRequest(payload) : null;
}

// Starts listening on configured Uplink transports. Returns { enqueue(req), stop() }.
export function startWatcher({
  cfg,
  wowDir,
  downlink: injectedDownlink = null,
  dispatcher: injectedDispatcher = null,
  log = () => {},
  onEvent = () => {},
  screenReader = true,
  voiceInbox = true,
  guides = null,
  almanac,
  system,
  contextCache,
  saveCache,
  memory,
  askFn,
  cancelTurnFn,
  closeSessionsFn,
  progressOpts = null,
  startScreenReaderFn = startScreenReader,
  startVoiceInboxFn = startVoiceInbox,
  retransmitOpts = null,
  usageLedger,
  transcripts,
  forgetSessionFn,
}) {
  const paths = wowPaths(wowDir);
  fs.mkdirSync(paths.screenshots, { recursive: true });
  const downlink = injectedDownlink || createDownlink({ wowDir, log });
  // Idle until the addon starts a channel test (see probe.js).
  const probeMonitor = startProbeMonitor({ wowDir, log });
  const ownsDispatcher = !injectedDispatcher;
  const dispatcher = injectedDispatcher || createTurnDispatcher({
    cfg,
    downlink,
    guides,
    ...(almanac !== undefined ? { almanac } : {}),
    ...(system !== undefined ? { system } : {}),
    ...(contextCache !== undefined ? { contextCache } : {}),
    ...(saveCache !== undefined ? { saveCache } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(usageLedger !== undefined ? { usageLedger } : {}),
    ...(transcripts !== undefined ? { transcripts } : {}),
    probeMonitor,
    ...(askFn !== undefined ? { askFn } : {}),
    ...(cancelTurnFn !== undefined ? { cancelTurnFn } : {}),
    ...(closeSessionsFn !== undefined ? { closeSessionsFn } : {}),
    ...(forgetSessionFn !== undefined ? { forgetSessionFn } : {}),
    progressOpts,
    log,
    onEvent,
  });

  const enqueue = (req) => dispatcher.submit(req);

  // A request we saw but could not read: tell the addon so the question
  // shows an error instead of "thinking..." forever. `burstId` scopes it to one
  // multi-Beat burst (absent when no Beat header was ever decoded). A `background` burst
  // (a tip, Ambient Sync) is no question of the player's: only the addon hears about it.
  const reportFailure = (message, errCode = 'unreadable', { burstId, background = false, failedAt = Math.floor(Date.now() / 1000) } = {}) => {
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
    if (!background) onEvent({ type: 'problem', errCode, message });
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
    onComplete: (whole, { burstId, count, background, rounds }) => {
      // What /ai status calls "last send", so a live test can be read from the log alone.
      log(`Burst ${burstId}: ${whole.length} bytes in ${count} Beats${rounds ? ` after ${rounds} retransmit round(s)` : ''}.`);
      let payload;
      try {
        payload = parseFrame(whole);
      } catch (e) {
        log(`Invalid request: reassembled burst ${burstId} is corrupt (${e.message})`);
        reportFailure(t('unreadableUplink'), 'unreadable', { burstId, background });
        return;
      }
      submit(payload, 'request');
    },
    onFailed: (info) => {
      // The addon stops a background burst partway on purpose (combat, loading, Alt+Z, Move Mode),
      // so missing Beats say nothing about the runes being covered.
      log(info.background
        ? `Background burst ${info.burstId} stopped after ${info.got} of ${info.count} Beats.`
        : `Unreadable Uplink${info.burstId ? ` (burst ${info.burstId})` : ''}: giving up.`);
      reportFailure(info.message, info.errCode, info);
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

  // Invisible channel: the silent Windows/macOS Voice Uplink.
  const voice = voiceInbox
    ? startVoiceInboxFn({
      log,
      onPayload: (payload) => submit(payload, 'voice request'),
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
      if (ownsDispatcher) dispatcher.stop();
    },
  };
}
