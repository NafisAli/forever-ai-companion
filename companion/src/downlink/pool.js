// Companion -> game Metric Font (.ttf) Downlink owner.
// Sole serialized owner of poolGen / overflowGen / nextSlot allocation, Slot Pool
// filesystem operations (Interface/AddOns/ForeverAICompanionNext/slots/), and
// Downlink Frame writes for both watcher.js and beacon.js.
import fs from 'node:fs';
import path from 'node:path';
import { wowPaths } from '../config.js';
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
} from './frame.js';
import { runInLang, t } from '../i18n.js';
import { loadState, saveState, stateFile as defaultStateFile, writeAtomic } from './state.js';

export const POOL_SIZE = 10000;
export const BUCKET_SIZE = 1000;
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

export function computeBudgetTier(nextSlot, poolSize = POOL_SIZE) {
  const usable = Math.max(1, poolSize - 1);
  const remaining = Math.max(0, poolSize - nextSlot);
  if (remaining * 10 > usable * 3) return 'full';
  if (remaining * 10 > usable) return 'phase-only';
  return 'final-only';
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

// True when the Slot Pool (primary or overflow generation) has its static
// Sentinel Font and its first and final slot stubs.
export function isPoolReady(wowDir, { poolSize = POOL_SIZE, overflowGen = 0 } = {}) {
  const p = wowPaths(wowDir);
  try {
    return (
      fs.statSync(p.sentinelFontFor(overflowGen)).size > 0 &&
      fs.existsSync(p.downlinkSlot(1, overflowGen)) &&
      fs.existsSync(p.downlinkSlot(poolSize, overflowGen))
    );
  } catch {
    return false;
  }
}

// Non-destructive pool creation: creates slots/ (or slots/g<overflowGen>/),
// bucket folders 0..N, any missing 0001..1000.ttf stubs, and sentinel.ttf
// without ever truncating existing slots while WoW runs.
export function ensurePool(wowDir, { poolSize = POOL_SIZE, overflowGen = 0 } = {}) {
  const p = wowPaths(wowDir);
  const genDir = p.slotGenDir(overflowGen);
  const existedBefore = fs.existsSync(genDir);
  fs.mkdirSync(genDir, { recursive: true });
  const maxBucket = Math.floor((poolSize - 1) / BUCKET_SIZE);
  const bucketExisted = new Array(maxBucket + 1);
  for (let b = 0; b <= maxBucket; b++) {
    const bDir = p.slotBucketDir(b, overflowGen);
    const existed = fs.existsSync(bDir);
    bucketExisted[b] = existed;
    if (!existed) fs.mkdirSync(bDir, { recursive: true });
  }
  let createdSlots = 0;
  for (let i = 1; i <= poolSize; i++) {
    const bucket = Math.floor((i - 1) / BUCKET_SIZE);
    const file = p.downlinkSlot(i, overflowGen);
    if (!bucketExisted[bucket] || !fs.existsSync(file)) {
      fs.writeFileSync(file, EMPTY);
      createdSlots++;
    }
  }
  const sentinelCreated = ensureSentinel(p.sentinelFontFor(overflowGen));
  return {
    created: !existedBefore || createdSlots > 0 || sentinelCreated,
    createdSlots,
    sentinelCreated,
  };
}

function removeOverflowDirs(slotsDir) {
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(slotsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^g\d+$/i.test(entry.name)) {
        fs.rmSync(path.join(slotsDir, entry.name), { recursive: true, force: true });
        removed++;
      }
    }
  } catch {
    // Missing slotsDir: nothing to remove.
  }
  return removed;
}

// Between-session pool reset (ONLY called when WoW is closed):
//   - When the primary pool already exists, truncates ONLY the written primary
//     slots (O(used), no O(N) statSync loop across 10,000 files).
//   - Otherwise creates missing buckets/stubs cleanly.
//   - Deletes any slots/g<k>/ overflow directories, ensures sentinel.ttf, bumps
//     poolGen, resets overflowGen = 0, nextSlot = 1, maxWrittenSlot = 0,
//     writtenSlots = [], and persists atomically.
export function resetPool(wowDir, { stateFile = defaultStateFile(), poolSize = POOL_SIZE, log = () => {} } = {}) {
  const p = wowPaths(wowDir);
  const prev = loadState(wowDir, stateFile);

  const toClean = new Set();
  for (const s of prev.writtenSlots) {
    if (s >= 1 && s <= poolSize) toClean.add(s);
  }
  if (toClean.size === 0) {
    const bound = prev.maxWrittenSlot > 0
      ? Math.min(prev.maxWrittenSlot, poolSize)
      : (prev.overflowGen === 0 && prev.nextSlot > 1 ? Math.min(prev.nextSlot - 1, poolSize) : 0);
    for (let i = 1; i <= bound; i++) toClean.add(i);
  }

  // Sweep orphaned non-empty slots on disk that state.json does not know about
  // (e.g. wiped AppData, copied WoW folder, or dev<->packaged switch).
  const orphaned = new Set();
  const poolReady = isPoolReady(wowDir, { poolSize, overflowGen: 0 });
  if (toClean.size > 0) {
    // Normal WoW-exit path: stay O(used) plus a contiguous prefix check so any
    // trailing orphaned slots right after writtenSlots are also cleaned.
    for (let s = 1; s <= poolSize; s++) {
      if (toClean.has(s)) continue;
      let st = null;
      try { st = fs.statSync(p.downlinkSlot(s, 0)); } catch { /* missing */ }
      if (st && st.size > 0) {
        toClean.add(s);
        orphaned.add(s);
      } else {
        break;
      }
    }
  } else if (poolReady) {
    // State has no recorded writes (fresh/wiped state.json or startup reset
    // while WoW is closed): sweep primary buckets so neither contiguous nor
    // gapped orphaned slots can survive into the next WoW session.
    const bucketCount = Math.ceil(poolSize / BUCKET_SIZE);
    for (let b = 0; b < bucketCount; b++) {
      const dir = path.join(p.slotsDir, String(b));
      let names;
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const m = /^(\d{4})\.ttf$/i.exec(name);
        if (!m) continue;
        const slot = b * BUCKET_SIZE + Number(m[1]);
        if (slot < 1 || slot > poolSize) continue;
        let st = null;
        try { st = fs.statSync(path.join(dir, name)); } catch { continue; }
        if (st.size > 0) {
          toClean.add(slot);
          orphaned.add(slot);
        }
      }
    }
  }

  // Keep poolGen strictly above any frame generation already on disk so WoW's
  // Slot-1 startup probe always treats a post-reset pool as a new generation,
  // even when state.json was recreated from scratch.
  let diskMaxGen = 0;
  if (toClean.size > 0) {
    let minSlot = Infinity;
    let maxSlot = 0;
    for (const s of toClean) {
      if (s < minSlot) minSlot = s;
      if (s > maxSlot) maxSlot = s;
    }
    const probeSlots = minSlot === maxSlot ? [minSlot] : [minSlot, maxSlot];
    for (const slot of probeSlots) {
      try {
        const buf = fs.readFileSync(p.downlinkSlot(slot, 0));
        if (buf.length > 0) {
          const decoded = decodeSlotFont(buf);
          const g = Number(decoded?.payload?.gen);
          if (Number.isInteger(g) && g > diskMaxGen) diskMaxGen = g;
        }
      } catch { /* ignore unreadable/corrupt orphaned slot */ }
    }
  }

  let truncatedCount = 0;
  let createdCount = 0;
  let sentinelCreated = false;

  if (poolReady) {
    for (const slot of toClean) {
      const file = p.downlinkSlot(slot, 0);
      if (orphaned.has(slot)) {
        fs.truncateSync(file, 0);
        truncatedCount++;
        continue;
      }
      let st = null;
      try { st = fs.statSync(file); } catch { /* missing */ }
      if (!st) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, EMPTY);
        createdCount++;
      } else if (st.size > 0) {
        fs.truncateSync(file, 0);
        truncatedCount++;
      }
    }
    sentinelCreated = ensureSentinel(p.sentinelFontFor(0));
  } else {
    const ensured = ensurePool(wowDir, { poolSize, overflowGen: 0 });
    createdCount += ensured.createdSlots;
    sentinelCreated = ensured.sentinelCreated;
    for (const slot of toClean) {
      const file = p.downlinkSlot(slot, 0);
      if (orphaned.has(slot)) {
        fs.truncateSync(file, 0);
        truncatedCount++;
        continue;
      }
      let st = null;
      try { st = fs.statSync(file); } catch { /* missing */ }
      if (st && st.size > 0) {
        fs.truncateSync(file, 0);
        truncatedCount++;
      }
    }
  }

  const removedOverflowDirs = removeOverflowDirs(p.slotsDir);
  const next = saveState(wowDir, {
    poolGen: Math.max(prev.poolGen, diskMaxGen) + 1,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: prev.processed,
  }, stateFile);
  log(
    `Downlink slot pool reset (gen ${next.poolGen}, truncated ${truncatedCount}, ` +
    `created ${createdCount}, removedOverflow ${removedOverflowDirs}).`,
  );
  return {
    poolGen: next.poolGen,
    overflowGen: next.overflowGen,
    nextSlot: next.nextSlot,
    truncatedCount,
    createdCount,
    removedOverflowDirs,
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
  let writtenPrimarySet = new Set(state.writtenSlots);
  let messageId = 1;

  const nextMessageId = () => {
    const id = messageId;
    messageId = messageId >= 0xFFFFFFFF ? 1 : messageId + 1;
    return id;
  };

  const persist = () => {
    state = saveState(wowDir, state, stateFile);
    writtenPrimarySet = new Set(state.writtenSlots);
    return state;
  };

  const recordPrimaryWrite = (slotIndex) => {
    if (state.overflowGen !== 0) return;
    if (!writtenPrimarySet.has(slotIndex)) {
      writtenPrimarySet.add(slotIndex);
      state.writtenSlots.push(slotIndex);
    }
    if (slotIndex > state.maxWrittenSlot) {
      state.maxWrittenSlot = slotIndex;
    }
  };

  const localized = (key, lang, override) => {
    if (override) return override;
    return lang ? runInLang(lang, () => t(key)) : t(key);
  };

  // Reserve Slot `poolSize` (10,000) rollover / fail-closed exhaustion handler:
  // pre-creates `slots/g<nextOverflowGen>/`, writes CONTROL(status, state: "reload-pool")
  // into the current generation's reserve slot, and advances companion state to the
  // new overflow generation (`nextSlot = 1`). Falls back to `state: "restart"` and
  // `nextSlot = poolSize + 1` if creating the overflow directory fails.
  const emitExhaustion = ({ lang, detail } = {}) => {
    const currentGen = state.poolGen;
    const currentOverflowGen = state.overflowGen;
    const targetSlot = state.nextSlot <= poolSize ? state.nextSlot : poolSize;
    const nextOverflowGen = currentOverflowGen >= 2 ? currentOverflowGen + 1 : 2;

    try {
      ensurePool(wowDir, { poolSize, overflowGen: nextOverflowGen });
    } catch (err) {
      const notice = localized('slotsExhausted', lang, detail);
      const [frame] = encodeFrames(
        FRAME_TYPE.CONTROL,
        {
          kind: 'status',
          gen: currentGen,
          ts: now(),
          state: 'restart',
          errCode: 'slots_exhausted',
          tier: 'final-only',
          detail: notice,
        },
        { messageId: nextMessageId(), gen: currentGen },
      );
      writeAtomic(paths.downlinkSlot(targetSlot, currentOverflowGen), frame.ttf);
      recordPrimaryWrite(targetSlot);
      state.nextSlot = poolSize + 1;
      persist();
      onFrameWritten();
      log(
        `Downlink slot pool exhausted at slot ${targetSlot}/${poolSize} (gen ${currentGen}, ` +
        `overflow ${currentOverflowGen}); overflow rollover failed (${err.message}); restart WoW required.`,
      );
      return { ok: false, exhausted: true, rolledOver: false, written: 1, slots: [targetSlot] };
    }

    const notice = localized('slotsReloadRequired', lang, detail);
    const [frame] = encodeFrames(
      FRAME_TYPE.CONTROL,
      {
        kind: 'status',
        gen: currentGen,
        ts: now(),
        state: 'reload-pool',
        errCode: 'slots_exhausted',
        overflowGen: nextOverflowGen,
        tier: 'final-only',
        detail: notice,
      },
      { messageId: nextMessageId(), gen: currentGen },
    );
    writeAtomic(paths.downlinkSlot(targetSlot, currentOverflowGen), frame.ttf);
    recordPrimaryWrite(targetSlot);
    state.poolGen = currentGen + 1;
    state.overflowGen = nextOverflowGen;
    state.nextSlot = 1;
    persist();
    onFrameWritten();
    log(
      `Downlink slot pool rolled over at slot ${targetSlot}/${poolSize} (gen ${currentGen} -> ${state.poolGen}, ` +
      `overflow g${nextOverflowGen}); /reload required in WoW.`,
    );
    return {
      ok: false,
      exhausted: true,
      rolledOver: true,
      overflowGen: nextOverflowGen,
      poolGen: state.poolGen,
      written: 1,
      slots: [targetSlot],
    };
  };

  return {
    wowDir,
    poolSize,
    paths,

    getState() {
      return {
        poolGen: state.poolGen,
        overflowGen: state.overflowGen,
        nextSlot: state.nextSlot,
        maxWrittenSlot: state.maxWrittenSlot,
        writtenSlots: [...state.writtenSlots],
        processed: [...state.processed],
      };
    },

    getBudgetTier() {
      return computeBudgetTier(state.nextSlot, poolSize);
    },

    isReady() {
      return isPoolReady(wowDir, { poolSize, overflowGen: state.overflowGen });
    },

    isExhausted() {
      return state.nextSlot > poolSize;
    },

    ensurePool() {
      return ensurePool(wowDir, { poolSize, overflowGen: state.overflowGen });
    },

    resetPool() {
      const res = resetPool(wowDir, { stateFile, poolSize, log });
      state = loadState(wowDir, stateFile);
      writtenPrimarySet = new Set(state.writtenSlots);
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

    // Fast-forwards nextSlot when the addon reports a cursor matching BOTH poolGen and overflowGen.
    syncCursor(cursor) {
      if (!cursor || typeof cursor !== 'object') return this.getState();
      const gen = Number(cursor.gen);
      const rawOg = cursor.overflowGen;
      let cursorOg;
      if (rawOg === undefined || rawOg === null) {
        cursorOg = 0;
      } else {
        const parsed = Number(rawOg);
        if (!Number.isInteger(parsed) || (parsed !== 0 && parsed < 2)) {
          return this.getState();
        }
        cursorOg = parsed;
      }
      const slot = Number(cursor.nextSlot);
      if (
        Number.isInteger(gen) &&
        gen === state.poolGen &&
        cursorOg === state.overflowGen &&
        Number.isInteger(slot) &&
        slot > state.nextSlot
      ) {
        state.nextSlot = Math.min(poolSize + 1, slot);
        persist();
      }
      return this.getState();
    },

    sendControl(ctrl, { lang } = {}) {
      if (!ctrl || typeof ctrl !== 'object' || typeof ctrl.kind !== 'string') {
        throw new TypeError('sendControl requires an object with string kind');
      }
      if (ctrl.kind === 'progress' && computeBudgetTier(state.nextSlot, poolSize) === 'final-only') {
        return { ok: false, skipped: true, tier: 'final-only', exhausted: false, written: 0, slots: [] };
      }
      if (state.nextSlot > poolSize) {
        return { ok: false, exhausted: true, written: 0, slots: [] };
      }
      if (state.nextSlot === poolSize) {
        return emitExhaustion({
          lang,
          detail: ctrl.kind === 'status' && (ctrl.state === 'restart' || ctrl.state === 'reload-pool')
            ? ctrl.detail
            : undefined,
        });
      }
      const includeTier = (ctrl.kind === 'status' || ctrl.kind === 'ack') && ctrl.tier === undefined;
      const body = {
        ts: now(),
        ...(includeTier ? { tier: computeBudgetTier(state.nextSlot, poolSize) } : {}),
        ...ctrl,
        gen: state.poolGen,
      };
      const msgId = nextMessageId();
      const encodeControl = (payload) => encodeFrames(FRAME_TYPE.CONTROL, payload, {
        messageId: msgId,
        gen: state.poolGen,
      });
      let frame;
      try {
        [frame] = encodeControl(body);
      } catch (e) {
        if (body.kind !== 'status' || !body.effort || typeof body.effort !== 'object') throw e;
        // Very long descriptions or oversized effort metadata must never overflow one Slot:
        // drop level descriptions first, and drop effort only if even bare levels still don't fit.
        const bareLevels = Array.isArray(body.effort.levels)
          ? body.effort.levels.map(({ id, name }) => ({ id, name }))
          : [];
        const withoutDesc = { ...body, effort: { ...body.effort, levels: bareLevels } };
        try {
          [frame] = encodeControl(withoutDesc);
        } catch {
          const { effort: _droppedEffort, ...withoutEffort } = body;
          [frame] = encodeControl(withoutEffort);
        }
      }
      const slot = state.nextSlot;
      writeAtomic(paths.downlinkSlot(slot, state.overflowGen), frame.ttf);
      recordPrimaryWrite(slot);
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
      let frames;
      try {
        frames = encodeFrames(FRAME_TYPE.REPLY, payload, {
          messageId: nextMessageId(),
          gen: state.poolGen,
        });
      } catch (e) {
        // Terminal metadata too big: drop summary first, then topic only if still too big (#58, #57).
        if (payload.summary === undefined && payload.topic === undefined) throw e;
        if (payload.summary !== undefined) {
          const { summary: _droppedSummary, ...withoutSummary } = payload;
          try {
            frames = encodeFrames(FRAME_TYPE.REPLY, withoutSummary, {
              messageId: nextMessageId(),
              gen: state.poolGen,
            });
          } catch (e2) {
            if (withoutSummary.topic === undefined) throw e2;
            const { topic: _droppedTopic, ...rest } = withoutSummary;
            frames = encodeFrames(FRAME_TYPE.REPLY, rest, {
              messageId: nextMessageId(),
              gen: state.poolGen,
            });
          }
        } else {
          const { topic: _droppedTopic, ...rest } = payload;
          frames = encodeFrames(FRAME_TYPE.REPLY, rest, {
            messageId: nextMessageId(),
            gen: state.poolGen,
          });
        }
      }
      const needed = frames.length;
      if (state.nextSlot >= poolSize || state.nextSlot + needed - 1 >= poolSize) {
        return emitExhaustion({ lang });
      }
      const slots = [];
      for (let i = 0; i < needed; i++) {
        const slot = state.nextSlot + i;
        writeAtomic(paths.downlinkSlot(slot, state.overflowGen), frames[i].ttf);
        recordPrimaryWrite(slot);
        slots.push(slot);
      }
      state.nextSlot += needed;
      persist();
      onFrameWritten();
      return { ok: true, exhausted: false, written: needed, slots };
    },
  };
}
