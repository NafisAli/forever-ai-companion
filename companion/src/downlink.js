// Companion -> game Metric Font (.ttf) Downlink owner.
// Sole serialized owner of poolGen / nextSlot allocation, Slot Pool filesystem
// operations (Interface/AddOns/ForeverAICompanion/slots/), and Downlink Frame
// writes for both watcher.js and beacon.js.
import fs from 'node:fs';
import { wowPaths } from './config.js';
import { adler32, lzwDecompress } from './codec.js';
import {
  FLAG_COMPRESSED,
  FLAG_FIN,
  FRAME_TYPE,
  HEADER_SIZE,
  MAGIC,
  PROTOCOL_VERSION,
  TRAILER_SIZE,
  buildSentinelFont,
  encodeFrames,
  validateMetricFont,
} from './downlink-frame.js';
import { runInLang, t } from './i18n.js';
import { loadState, saveState, stateFile as defaultStateFile, writeAtomic } from './state.js';

export const POOL_SIZE = 2000;
const EMPTY = Buffer.alloc(0);

// Decodes a written Metric Font .ttf slot back into its verified frame header + JSON payload.
export function decodeSlotFont(ttfBuf) {
  const font = validateMetricFont(ttfBuf);
  if (font.isSentinel) return { isSentinel: true, font };
  const bytes = font.bytes;
  if (bytes.length < HEADER_SIZE + TRAILER_SIZE) {
    throw new Error('Downlink frame too short');
  }
  if (bytes.toString('ascii', 0, 4) !== MAGIC) {
    throw new Error('Invalid Downlink magic');
  }
  const version = bytes.readUInt8(4);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported Downlink version: ${version}`);
  }
  const type = bytes.readUInt8(5);
  const flags = bytes.readUInt8(6);
  const compressed = (flags & FLAG_COMPRESSED) !== 0;
  const fin = (flags & FLAG_FIN) !== 0;
  const messageId = bytes.readUInt32BE(7);
  const seq = bytes.readUInt16BE(11);
  const wireLen = bytes.readUInt16BE(13);
  const rawLen = bytes.readUInt16BE(15);
  const bodyEnd = HEADER_SIZE + wireLen;
  if (bytes.length < bodyEnd + TRAILER_SIZE) {
    throw new Error('Truncated Downlink frame');
  }
  const expectedCrc = bytes.readUInt32BE(bodyEnd);
  const actualCrc = adler32(bytes.subarray(0, bodyEnd));
  if (actualCrc !== expectedCrc) {
    throw new Error('Downlink Adler-32 checksum mismatch');
  }
  const wirePayload = bytes.subarray(HEADER_SIZE, bodyEnd);
  const rawBuf = compressed ? lzwDecompress(wirePayload, rawLen) : wirePayload;
  if (rawBuf.length !== rawLen) {
    throw new Error('Downlink decompressed length mismatch');
  }
  const payload = JSON.parse(rawBuf.toString('utf8'));
  return {
    isSentinel: false,
    version,
    type,
    flags,
    compressed,
    fin,
    messageId,
    seq,
    wireLen,
    rawLen,
    payload,
  };
}

function ensureSentinel(sentinelPath) {
  try {
    if (fs.statSync(sentinelPath).size > 0) return false;
  } catch {
    // Missing: write below.
  }
  writeAtomic(sentinelPath, buildSentinelFont());
  return true;
}

// True when the Slot Pool has both the static Sentinel Font and the final slot stub.
export function isPoolReady(wowDir, { poolSize = POOL_SIZE } = {}) {
  const p = wowPaths(wowDir);
  try {
    return fs.statSync(p.sentinelFont).size > 0 && fs.existsSync(p.downlinkSlot(poolSize));
  } catch {
    return false;
  }
}

// Non-destructive pool creation: creates slots/, any missing 0001..2000.ttf
// stubs, and sentinel.ttf without ever truncating existing slots while WoW runs.
export function ensurePool(wowDir, { poolSize = POOL_SIZE } = {}) {
  const p = wowPaths(wowDir);
  const existedBefore = fs.existsSync(p.slotsDir);
  fs.mkdirSync(p.slotsDir, { recursive: true });
  let createdSlots = 0;
  for (let i = 1; i <= poolSize; i++) {
    const file = p.downlinkSlot(i);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, EMPTY);
      createdSlots++;
    }
  }
  const sentinelCreated = ensureSentinel(p.sentinelFont);
  return {
    created: !existedBefore || createdSlots > 0 || sentinelCreated,
    createdSlots,
    sentinelCreated,
  };
}

// Between-session pool reset (ONLY called when WoW is closed): truncates only
// non-zero slots back to 0 bytes, ensures all stubs + sentinel.ttf exist, bumps
// poolGen, resets nextSlot = 1, and persists atomically.
export function resetPool(wowDir, { stateFile = defaultStateFile(), poolSize = POOL_SIZE, log = () => {} } = {}) {
  const p = wowPaths(wowDir);
  fs.mkdirSync(p.slotsDir, { recursive: true });
  let truncatedCount = 0;
  let createdCount = 0;
  for (let i = 1; i <= poolSize; i++) {
    const file = p.downlinkSlot(i);
    let st = null;
    try { st = fs.statSync(file); } catch { /* missing */ }
    if (!st) {
      fs.writeFileSync(file, EMPTY);
      createdCount++;
    } else if (st.size > 0) {
      fs.truncateSync(file, 0);
      truncatedCount++;
    }
  }
  const sentinelCreated = ensureSentinel(p.sentinelFont);
  const prev = loadState(wowDir, stateFile);
  const next = saveState(wowDir, {
    poolGen: prev.poolGen + 1,
    nextSlot: 1,
    processed: prev.processed,
  }, stateFile);
  log(`Downlink slot pool reset (gen ${next.poolGen}, truncated ${truncatedCount}, created ${createdCount}).`);
  return {
    poolGen: next.poolGen,
    nextSlot: next.nextSlot,
    truncatedCount,
    createdCount,
    sentinelCreated,
  };
}

// Creates a serialized Downlink writer for one WoW folder.
export function createDownlink({
  wowDir,
  stateFile = defaultStateFile(),
  poolSize = POOL_SIZE,
  onFrameWritten = () => {},
  log = () => {},
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (!wowDir) throw new Error('createDownlink requires wowDir');
  const paths = wowPaths(wowDir);
  let state = loadState(wowDir, stateFile);
  let messageId = 1;

  const nextMessageId = () => {
    const id = messageId;
    messageId = messageId >= 0xFFFFFFFF ? 1 : messageId + 1;
    return id;
  };

  const persist = () => {
    state = saveState(wowDir, state, stateFile);
    return state;
  };

  const exhaustionDetail = (lang, override) => {
    if (override) return override;
    return lang ? runInLang(lang, () => t('slotsExhausted')) : t('slotsExhausted');
  };

  // Reserve Slot `poolSize` (2000) fail-closed exhaustion handler: writes a single
  // terminal CONTROL(status, state: "restart") frame and advances nextSlot past poolSize.
  const emitExhaustion = ({ lang, detail } = {}) => {
    const targetSlot = state.nextSlot <= poolSize ? state.nextSlot : poolSize;
    const notice = exhaustionDetail(lang, detail);
    const [frame] = encodeFrames(
      FRAME_TYPE.CONTROL,
      {
        kind: 'status',
        gen: state.poolGen,
        ts: now(),
        state: 'restart',
        detail: notice,
      },
      { messageId: nextMessageId(), gen: state.poolGen },
    );
    writeAtomic(paths.downlinkSlot(targetSlot), frame.ttf);
    state.nextSlot = poolSize + 1;
    persist();
    onFrameWritten();
    log(`Downlink slot pool exhausted at slot ${targetSlot}/${poolSize} (gen ${state.poolGen}); restart WoW required.`);
    return { ok: false, exhausted: true, written: 1, slots: [targetSlot] };
  };

  return {
    wowDir,
    poolSize,
    paths,

    getState() {
      return {
        poolGen: state.poolGen,
        nextSlot: state.nextSlot,
        processed: [...state.processed],
      };
    },

    isReady() {
      return isPoolReady(wowDir, { poolSize });
    },

    isExhausted() {
      return state.nextSlot > poolSize;
    },

    ensurePool() {
      return ensurePool(wowDir, { poolSize });
    },

    resetPool() {
      const res = resetPool(wowDir, { stateFile, poolSize, log });
      state = loadState(wowDir, stateFile);
      return res;
    },

    isProcessed(id) {
      return state.processed.includes(id);
    },

    markProcessed(id) {
      if (!state.processed.includes(id)) {
        state.processed.push(id);
        persist();
      }
    },

    // Fast-forwards nextSlot when the addon reports a cursor in the same poolGen.
    syncCursor(cursor) {
      if (!cursor || typeof cursor !== 'object') return this.getState();
      const gen = Number(cursor.gen);
      const slot = Number(cursor.nextSlot);
      if (Number.isInteger(gen) && gen === state.poolGen && Number.isInteger(slot) && slot > state.nextSlot) {
        state.nextSlot = Math.min(poolSize + 1, slot);
        persist();
      }
      return this.getState();
    },

    sendControl(ctrl, { lang } = {}) {
      if (!ctrl || typeof ctrl !== 'object' || typeof ctrl.kind !== 'string') {
        throw new TypeError('sendControl requires an object with string kind');
      }
      if (state.nextSlot > poolSize) {
        return { ok: false, exhausted: true, written: 0, slots: [] };
      }
      if (state.nextSlot === poolSize) {
        return emitExhaustion({
          lang,
          detail: ctrl.kind === 'status' && ctrl.state === 'restart' ? ctrl.detail : undefined,
        });
      }
      const body = { ts: now(), ...ctrl, gen: state.poolGen };
      const [frame] = encodeFrames(FRAME_TYPE.CONTROL, body, {
        messageId: nextMessageId(),
        gen: state.poolGen,
      });
      const slot = state.nextSlot;
      writeAtomic(paths.downlinkSlot(slot), frame.ttf);
      state.nextSlot = slot + 1;
      persist();
      onFrameWritten();
      return { ok: true, exhausted: false, written: 1, slots: [slot] };
    },

    sendReply(payload, { lang } = {}) {
      if (!payload || typeof payload !== 'object') {
        throw new TypeError('sendReply requires a payload object');
      }
      if (state.nextSlot > poolSize) {
        return { ok: false, exhausted: true, written: 0, slots: [] };
      }
      const frames = encodeFrames(FRAME_TYPE.REPLY, payload, {
        messageId: nextMessageId(),
        gen: state.poolGen,
      });
      const needed = frames.length;
      if (state.nextSlot >= poolSize || state.nextSlot + needed - 1 >= poolSize) {
        return emitExhaustion({ lang });
      }
      const slots = [];
      for (let i = 0; i < needed; i++) {
        const slot = state.nextSlot + i;
        writeAtomic(paths.downlinkSlot(slot), frames[i].ttf);
        slots.push(slot);
      }
      state.nextSlot += needed;
      persist();
      onFrameWritten();
      return { ok: true, exhausted: false, written: needed, slots };
    },
  };
}
