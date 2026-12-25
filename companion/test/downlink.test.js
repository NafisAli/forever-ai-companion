// Unit and fengari integration tests for:
//   - companion/src/downlink/state.js (atomic per-wowDir state, legacy flat migration)
//   - companion/src/downlink/pool.js (10x1000 Slot Pool, O(used) resetPool, rollover,
//     budget tier, cursor sync, serialized allocation)
//   - companion/src/watcher.js (pre-queue CONTROL(ack), CONTROL(resync), CONTROL(failed))
//   - addon/ForeverAICompanion/transport/Live.lua (5-state poller, nested paths, rollover)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_NAME, ADDON_SRC, DEFAULTS, wowPaths } from '../src/config.js';
import {
  BUCKET_SIZE,
  POOL_SIZE,
  computeBudgetTier,
  createDownlink,
  decodeSlotFont,
  ensurePool,
  isPoolReady,
  resetPool,
} from '../src/downlink/pool.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { loadState, normalizeStateKey, saveState, writeAtomic } from '../src/downlink/state.js';
import { startWatcher } from '../src/uplink/watcher.js';
import { runLua } from './helpers.js';

const tmp = (prefix = 'faic-dl-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- state.js ----------------------------------------------------------------

test('state.js persists per normalized wowDir atomically and ignores legacy flat keys', (t) => {
  const root = tmp('faic-state-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');

  // Legacy flat state from mailbox era: safely ignored on load.
  fs.writeFileSync(file, JSON.stringify({
    nextSig: 42,
    answers: [{ id: 'old', ok: true, answer: 'legacy' }],
    processed: ['old-id'],
  }));

  const wowA = path.join(root, 'WoW_A', '_forever_');
  const wowB = path.join(root, 'WoW_B', '_forever_');
  assert.deepEqual(loadState(wowA, file), {
    poolGen: 1,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  });

  saveState(wowA, { poolGen: 3, nextSlot: 17, processed: ['a1', 'a2'] }, file);
  saveState(wowB, { poolGen: 5, overflowGen: 2, nextSlot: 9, writtenSlots: [2, 2, 7], processed: ['b1'] }, file);

  // Case / trailing separator normalization on Windows.
  const wowAAlias = process.platform === 'win32' ? wowA.toUpperCase() + '\\' : wowA + '/';
  assert.equal(normalizeStateKey(wowAAlias), normalizeStateKey(wowA));
  assert.deepEqual(loadState(wowAAlias, file), {
    poolGen: 3,
    overflowGen: 0,
    nextSlot: 17,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: ['a1', 'a2'],
  });
  assert.deepEqual(loadState(wowB, file), {
    poolGen: 5,
    overflowGen: 2,
    nextSlot: 9,
    maxWrittenSlot: 7,
    writtenSlots: [2, 7],
    processed: ['b1'],
  });

  // Backward-compatible load of pre-upgrade v2 state.json missing overflowGen / writtenSlots / maxWrittenSlot.
  const preUpgradeWow = path.join(root, 'WoW_LegacyV2', '_forever_');
  const rawExisting = JSON.parse(fs.readFileSync(file, 'utf8'));
  rawExisting.wowDirs[normalizeStateKey(preUpgradeWow)] = { poolGen: 4, nextSlot: 11, processed: ['old-v2'] };
  fs.writeFileSync(file, JSON.stringify(rawExisting));
  assert.deepEqual(loadState(preUpgradeWow, file), {
    poolGen: 4,
    overflowGen: 0,
    nextSlot: 11,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: ['old-v2'],
  });

  // No legacy flat keys or answers array persisted, and no stray .tmp files left behind.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.nextSig, undefined);
  assert.equal(raw.answers, undefined);
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes('.tmp-')), []);

  // writeAtomic overwrites cleanly.
  const atomicTarget = path.join(root, 'sub', 'atomic.txt');
  writeAtomic(atomicTarget, 'first');
  writeAtomic(atomicTarget, 'second');
  assert.equal(fs.readFileSync(atomicTarget, 'utf8'), 'second');
});

// --- downlink.js -------------------------------------------------------------

test('downlink.js ensurePool is non-destructive and resetPool truncates only non-zero slots', (t) => {
  const root = tmp('faic-pool-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);

  assert.equal(isPoolReady(wowDir, { poolSize: 10 }), false);
  const first = ensurePool(wowDir, { poolSize: 10 });
  assert.equal(first.created, true);
  assert.equal(first.createdSlots, 10);
  assert.equal(first.sentinelCreated, true);
  assert.equal(isPoolReady(wowDir, { poolSize: 10 }), true);
  assert.equal(decodeSlotFont(fs.readFileSync(p.sentinelFont)).isSentinel, true);

  // Write a real frame to slot 1 and stamp an old mtime on empty slot 2.
  const writtenFrames = [];
  const dl = createDownlink({
    wowDir,
    stateFile,
    poolSize: 10,
    onFrameWritten: () => writtenFrames.push(Date.now()),
  });
  const res = dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.slots, [1]);
  assert.equal(writtenFrames.length, 1);
  assert.ok(fs.statSync(p.downlinkSlot(1)).size > 0);

  const oldDate = new Date(Date.now() - 120_000);
  fs.utimesSync(p.downlinkSlot(2), oldDate, oldDate);
  const mtimeBefore = fs.statSync(p.downlinkSlot(2)).mtimeMs;

  // ensurePool must NOT truncate live slot 1 or touch existing empty slot 2.
  const sizeBefore = fs.statSync(p.downlinkSlot(1)).size;
  const second = ensurePool(wowDir, { poolSize: 10 });
  assert.equal(second.created, false);
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, sizeBefore);
  assert.equal(fs.statSync(p.downlinkSlot(2)).mtimeMs, mtimeBefore);

  // Mark a processed request id; resetPool must preserve processed, truncate only
  // non-zero slot 1, leave empty slot 2 untouched, bump poolGen, and reset nextSlot = 1.
  dl.markProcessed('req-1');
  const reset = dl.resetPool();
  assert.equal(reset.truncatedCount, 1);
  assert.equal(reset.createdCount, 0);
  assert.equal(reset.poolGen, 2);
  assert.equal(reset.overflowGen, 0);
  assert.equal(reset.nextSlot, 1);
  assert.equal(reset.removedOverflowDirs, 0);
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(2)).mtimeMs, mtimeBefore, 'already-zero slot was not touched');
  assert.deepEqual(dl.getState(), {
    poolGen: 2,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: ['req-1'],
  });
});

test('10x1000 nested path math handles primary, overflow, bucket boundaries, and custom smaller poolSize', (t) => {
  assert.equal(POOL_SIZE, 10000);
  assert.equal(BUCKET_SIZE, 1000);
  const root = tmp('faic-nested-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);

  const rel = (abs) => path.relative(p.slotsDir, abs).replace(/\\/g, '/');
  assert.equal(rel(p.sentinelFont), 'sentinel.ttf');
  assert.equal(rel(p.sentinelFontFor(0)), 'sentinel.ttf');
  assert.equal(rel(p.sentinelFontFor(2)), 'g2/sentinel.ttf');
  assert.equal(rel(p.downlinkSlot(1)), '0/0001.ttf');
  assert.equal(rel(p.downlinkSlot(1000)), '0/1000.ttf');
  assert.equal(rel(p.downlinkSlot(1001)), '1/0001.ttf');
  assert.equal(rel(p.downlinkSlot(2000)), '1/1000.ttf');
  assert.equal(rel(p.downlinkSlot(9001)), '9/0001.ttf');
  assert.equal(rel(p.downlinkSlot(10000)), '9/1000.ttf');
  assert.equal(rel(p.downlinkSlot(1, 2)), 'g2/0/0001.ttf');
  assert.equal(rel(p.downlinkSlot(10000, 3)), 'g3/9/1000.ttf');

  // Custom smaller poolSize spanning 2 buckets (1005 -> buckets 0 and 1 only).
  const ensured = ensurePool(wowDir, { poolSize: 1005 });
  assert.equal(ensured.createdSlots, 1005);
  assert.equal(isPoolReady(wowDir, { poolSize: 1005 }), true);
  assert.equal(fs.existsSync(p.slotBucketDir(0)), true);
  assert.equal(fs.existsSync(p.slotBucketDir(1)), true);
  assert.equal(fs.existsSync(p.slotBucketDir(2)), false);
  assert.equal(fs.existsSync(p.downlinkSlot(1005)), true);
  assert.equal(fs.existsSync(p.downlinkSlot(1006)), false);
});

test('resetPool is O(used), preserves untouched slot mtimes, and removes overflow folders', (t) => {
  const root = tmp('faic-oused-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);

  ensurePool(wowDir, { poolSize: 2000 });
  const dl = createDownlink({ wowDir, stateFile, poolSize: 2000 });

  // Write 3 slots across buckets 0 and 1.
  dl.sendControl({ kind: 'status', state: 'ready' });
  dl.sendControl({ kind: 'ack', id: 'q1' });
  dl.syncCursor({ gen: 1, overflowGen: 0, nextSlot: 1500 });
  dl.sendControl({ kind: 'ack', id: 'q2' });
  assert.deepEqual(dl.getState().writtenSlots, [1, 2, 1500]);
  assert.equal(dl.getState().maxWrittenSlot, 1500);

  // Create fake overflow folders g2 and g3 that must be deleted on WoW exit.
  ensurePool(wowDir, { poolSize: 5, overflowGen: 2 });
  ensurePool(wowDir, { poolSize: 5, overflowGen: 3 });
  assert.equal(fs.existsSync(p.slotGenDir(2)), true);
  assert.equal(fs.existsSync(p.slotGenDir(3)), true);

  // Stamp old mtime on untouched slots across both buckets.
  const oldDate = new Date(Date.now() - 180_000);
  fs.utimesSync(p.downlinkSlot(3), oldDate, oldDate);
  fs.utimesSync(p.downlinkSlot(2000), oldDate, oldDate);
  const mtime3 = fs.statSync(p.downlinkSlot(3)).mtimeMs;
  const mtime2000 = fs.statSync(p.downlinkSlot(2000)).mtimeMs;

  // Spy on fs.statSync during resetPool to verify O(used), NOT O(N).
  const origStatSync = fs.statSync;
  let statCalls = 0;
  fs.statSync = (...args) => {
    statCalls++;
    return origStatSync(...args);
  };
  let reset;
  try {
    reset = dl.resetPool();
  } finally {
    fs.statSync = origStatSync;
  }

  assert.ok(statCalls <= 10, `expected O(used) statSync calls <= 10, got ${statCalls}`);
  assert.equal(reset.truncatedCount, 3);
  assert.equal(reset.removedOverflowDirs, 2);
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(2)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(1500)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(3)).mtimeMs, mtime3, 'untouched bucket-0 slot not touched');
  assert.equal(fs.statSync(p.downlinkSlot(2000)).mtimeMs, mtime2000, 'untouched bucket-1 slot not touched');
  assert.equal(fs.existsSync(p.slotGenDir(2)), false);
  assert.equal(fs.existsSync(p.slotGenDir(3)), false);
  assert.equal(dl.getState().overflowGen, 0);
  assert.equal(dl.getState().maxWrittenSlot, 0);
  assert.deepEqual(dl.getState().writtenSlots, []);
});

test('resetPool sweeps orphaned non-empty prefix slots and advances poolGen past disk gen', (t) => {
  const root = tmp('faic-orphan-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const oldStateFile = path.join(root, 'old-state.json');
  const freshStateFile = path.join(root, 'fresh-state.json');
  const p = wowPaths(wowDir);

  ensurePool(wowDir, { poolSize: 100 });
  saveState(wowDir, {
    poolGen: 29,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  }, oldStateFile);

  // Previous profile / state wrote slots 1..4 at gen 29.
  const oldDl = createDownlink({ wowDir, stateFile: oldStateFile, poolSize: 100 });
  for (let i = 0; i < 4; i++) {
    oldDl.sendControl({ kind: 'status', state: 'ready', detail: `slot-${i + 1}` });
  }
  assert.ok(fs.statSync(p.downlinkSlot(1)).size > 0);
  assert.ok(fs.statSync(p.downlinkSlot(4)).size > 0);

  // Case 1: Fresh state.json (poolGen = 1, writtenSlots = []) resets the pool.
  const freshDl = createDownlink({ wowDir, stateFile: freshStateFile, poolSize: 100 });
  const r1 = freshDl.resetPool();
  assert.equal(r1.truncatedCount, 4);
  assert.equal(r1.poolGen, 30, 'poolGen must advance strictly above orphaned disk gen 29');
  for (let s = 1; s <= 4; s++) {
    assert.equal(fs.statSync(p.downlinkSlot(s)).size, 0, `orphaned slot ${s} truncated`);
  }

  // Case 2: Mixed state — slot 1 overwritten at gen 7 while slots 2..4 still carry gen 29.
  saveState(wowDir, {
    poolGen: 29,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  }, oldStateFile);
  const oldDl2 = createDownlink({ wowDir, stateFile: oldStateFile, poolSize: 100 });
  for (let i = 0; i < 4; i++) {
    oldDl2.sendControl({ kind: 'status', state: 'ready', detail: `again-${i + 1}` });
  }
  const mixedStateFile = path.join(root, 'mixed-state.json');
  saveState(wowDir, {
    poolGen: 7,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  }, mixedStateFile);
  const mixedDl = createDownlink({ wowDir, stateFile: mixedStateFile, poolSize: 100 });
  mixedDl.sendControl({ kind: 'status', state: 'ready', detail: 'slot1-gen7' });
  const r2 = mixedDl.resetPool();
  assert.equal(r2.truncatedCount, 4);
  assert.equal(r2.poolGen, 30, 'poolGen must detect higher gen 29 on trailing orphaned slot');
  for (let s = 1; s <= 4; s++) {
    assert.equal(fs.statSync(p.downlinkSlot(s)).size, 0, `mixed slot ${s} truncated`);
  }

  // Case 3: Gapped orphans — slots 1..2 already truncated by an older build while slots 3..5 still carry gen 29.
  saveState(wowDir, {
    poolGen: 29,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  }, oldStateFile);
  const oldDl3 = createDownlink({ wowDir, stateFile: oldStateFile, poolSize: 100 });
  for (let i = 0; i < 5; i++) {
    oldDl3.sendControl({ kind: 'status', state: 'ready', detail: `gap-${i + 1}` });
  }
  fs.truncateSync(p.downlinkSlot(1), 0);
  fs.truncateSync(p.downlinkSlot(2), 0);
  const gappedStateFile = path.join(root, 'gapped-state.json');
  saveState(wowDir, {
    poolGen: 8,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  }, gappedStateFile);
  const gappedDl = createDownlink({ wowDir, stateFile: gappedStateFile, poolSize: 100 });
  const r3 = gappedDl.resetPool();
  assert.equal(r3.truncatedCount, 3, 'all 3 gapped orphaned slots truncated');
  assert.equal(r3.poolGen, 30, 'poolGen advances strictly above gen 29 found on gapped slots');
  for (let s = 1; s <= 5; s++) {
    assert.equal(fs.statSync(p.downlinkSlot(s)).size, 0, `gapped slot ${s} truncated`);
  }
});

test('getBudgetTier() computes >30%, 10-30%, <=10% thresholds and stamps CONTROL(status/ack)', (t) => {
  assert.equal(computeBudgetTier(1, 101), 'full');
  assert.equal(computeBudgetTier(70, 101), 'full');       // 31 / 100 = 31%
  assert.equal(computeBudgetTier(71, 101), 'phase-only'); // 30 / 100 = 30%
  assert.equal(computeBudgetTier(90, 101), 'phase-only'); // 11 / 100 = 11%
  assert.equal(computeBudgetTier(91, 101), 'final-only'); // 10 / 100 = 10%
  assert.equal(computeBudgetTier(101, 101), 'final-only');
  assert.equal(computeBudgetTier(102, 101), 'final-only');

  assert.equal(computeBudgetTier(1, 10000), 'full');
  assert.equal(computeBudgetTier(7000, 10000), 'full');
  assert.equal(computeBudgetTier(7001, 10000), 'phase-only');
  assert.equal(computeBudgetTier(9000, 10000), 'phase-only');
  assert.equal(computeBudgetTier(9001, 10000), 'final-only');

  const root = tmp('faic-tier-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 101 });
  const dl = createDownlink({ wowDir, stateFile, poolSize: 101, now: () => 1700000000 });

  assert.equal(dl.getBudgetTier(), 'full');
  dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(decodeSlotFont(fs.readFileSync(p.downlinkSlot(1))).payload.tier, 'full');

  dl.syncCursor({ gen: 1, nextSlot: 71 });
  assert.equal(dl.getBudgetTier(), 'phase-only');
  dl.sendControl({ kind: 'ack', id: 'q-phase' });
  assert.equal(decodeSlotFont(fs.readFileSync(p.downlinkSlot(71))).payload.tier, 'phase-only');

  dl.syncCursor({ gen: 1, nextSlot: 91 });
  assert.equal(dl.getBudgetTier(), 'final-only');
  // final-only tier skips CONTROL(progress) without consuming a slot.
  const skippedProg = dl.sendControl({ kind: 'progress', id: 'q-final', pseq: 1, cue: 'thinking' });
  assert.equal(skippedProg.ok, false);
  assert.equal(skippedProg.skipped, true);
  assert.equal(skippedProg.tier, 'final-only');
  assert.equal(skippedProg.written, 0);
  assert.equal(dl.getState().nextSlot, 91);

  dl.sendControl({ kind: 'ack', id: 'q-final' });
  assert.equal(decodeSlotFont(fs.readFileSync(p.downlinkSlot(91))).payload.tier, 'final-only');
});

test('pool.js stamps gen, syncs (gen, overflowGen) cursor, rolls over to g2/g3 on /reload, and fails closed if overflow creation fails', (t) => {
  const root = tmp('faic-exhaust-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);

  // Case 1: reserve slot exhaustion triggers /reload rollover to slots/g2/.
  ensurePool(wowDir, { poolSize: 5 });
  const dl = createDownlink({ wowDir, stateFile, poolSize: 5, now: () => 1700000000 });
  assert.equal(dl.syncCursor({ gen: 99, overflowGen: 0, nextSlot: 4 }).nextSlot, 1, 'mismatched gen ignored');
  assert.equal(dl.syncCursor({ gen: 1, overflowGen: 2, nextSlot: 4 }).nextSlot, 1, 'mismatched overflowGen ignored');
  assert.equal(dl.syncCursor({ gen: 1, overflowGen: 0, nextSlot: 4 }).nextSlot, 4, 'matching cursor fast-forwards');

  const r4 = dl.sendControl({ kind: 'ack', id: 'q1' });
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.slots, [4]);
  const f4 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(4)));
  assert.equal(f4.type, FRAME_TYPE.CONTROL);
  assert.equal(f4.payload.kind, 'ack');
  assert.equal(f4.payload.gen, 1);
  assert.equal(f4.payload.id, 'q1');
  assert.equal(f4.payload.tier, 'phase-only');

  // Slot 5 is the reserve slot: pre-creates slots/g2/, emits reload-pool in primary slot 5, transitions state.
  const r5 = dl.sendReply({ id: 'q1', ok: true, text: 'hello' }, { lang: 'en' });
  assert.equal(r5.ok, false);
  assert.equal(r5.exhausted, true);
  assert.equal(r5.rolledOver, true);
  assert.equal(r5.overflowGen, 2);
  assert.deepEqual(r5.slots, [5]);
  assert.equal(isPoolReady(wowDir, { poolSize: 5, overflowGen: 2 }), true);
  assert.equal(dl.isExhausted(), false);
  assert.deepEqual(dl.getState(), {
    poolGen: 2,
    overflowGen: 2,
    nextSlot: 1,
    maxWrittenSlot: 5,
    writtenSlots: [4, 5],
    processed: [],
  });

  const f5 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(5)));
  assert.equal(f5.type, FRAME_TYPE.CONTROL);
  assert.equal(f5.payload.kind, 'status');
  assert.equal(f5.payload.state, 'reload-pool');
  assert.equal(f5.payload.errCode, 'slots_exhausted');
  assert.equal(f5.payload.overflowGen, 2);
  assert.equal(f5.payload.gen, 1);
  assert.match(f5.payload.detail, /\/reload/);

  // Writes in overflow generation g2 target slots/g2/0/... and ignore stale overflowGen=0 cursor.
  assert.equal(dl.syncCursor({ gen: 2, overflowGen: 0, nextSlot: 4 }).nextSlot, 1);
  const g2Write = dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(g2Write.ok, true);
  assert.equal(decodeSlotFont(fs.readFileSync(p.downlinkSlot(1, 2))).payload.gen, 2);

  // Case 2: multi-chunk REPLY colliding with reserve slot in g2 writes ZERO partial reply chunks and rolls over to g3.
  dl.syncCursor({ gen: 2, overflowGen: 2, nextSlot: 3 }); // only slots 3 and 4 free before reserve slot 5
  const huge = crypto.randomBytes(15000).toString('base64');
  const multi = dl.sendReply({ id: 'q-big', ok: true, text: huge }, { lang: 'en' });
  assert.equal(multi.ok, false);
  assert.equal(multi.exhausted, true);
  assert.equal(multi.rolledOver, true);
  assert.equal(multi.overflowGen, 3);
  assert.equal(multi.written, 1);
  assert.deepEqual(multi.slots, [3]);
  assert.equal(dl.getState().overflowGen, 3);
  assert.equal(dl.getState().poolGen, 3);
  assert.equal(dl.getState().nextSlot, 1);
  assert.equal(isPoolReady(wowDir, { poolSize: 5, overflowGen: 3 }), true);

  const terminalG2 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(3, 2)));
  assert.equal(terminalG2.type, FRAME_TYPE.CONTROL);
  assert.equal(terminalG2.payload.kind, 'status');
  assert.equal(terminalG2.payload.state, 'reload-pool');
  assert.equal(terminalG2.payload.overflowGen, 3);
  assert.equal(fs.statSync(p.downlinkSlot(4, 2)).size, 0, 'zero partial chunks written');
  assert.equal(fs.statSync(p.downlinkSlot(5, 2)).size, 0, 'zero partial chunks written');

  // Exiting WoW cleans primary slots 4 & 5 and removes g2/ & g3/.
  const resetAfterOverflow = dl.resetPool();
  assert.equal(resetAfterOverflow.truncatedCount, 2);
  assert.equal(resetAfterOverflow.removedOverflowDirs, 2);
  assert.equal(fs.statSync(p.downlinkSlot(4)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(5)).size, 0);
  assert.equal(fs.existsSync(p.slotGenDir(2)), false);
  assert.equal(fs.existsSync(p.slotGenDir(3)), false);

  // Case 3: if creating overflow directory fails, fail closed with state: "restart" and nextSlot = poolSize + 1.
  fs.writeFileSync(p.slotGenDir(2), 'blocked');
  dl.syncCursor({ gen: 4, overflowGen: 0, nextSlot: 5 });
  const failClosed = dl.sendReply({ id: 'q-fail', ok: true, text: 'blocked' }, { lang: 'en' });
  assert.equal(failClosed.ok, false);
  assert.equal(failClosed.exhausted, true);
  assert.equal(failClosed.rolledOver, false);
  assert.deepEqual(failClosed.slots, [5]);
  assert.equal(dl.getState().nextSlot, 6);
  assert.equal(dl.isExhausted(), true);

  const fRestart = decodeSlotFont(fs.readFileSync(p.downlinkSlot(5)));
  assert.equal(fRestart.type, FRAME_TYPE.CONTROL);
  assert.equal(fRestart.payload.kind, 'status');
  assert.equal(fRestart.payload.state, 'restart');
  assert.equal(fRestart.payload.errCode, 'slots_exhausted');
  assert.match(fRestart.payload.detail, /Restart WoW/);

  const noOp = dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(noOp.exhausted, true);
  assert.equal(noOp.written, 0);
});

test('watcher.js emits CONTROL(ack) immediately inside enqueue() before earlier queued turns finish', async (t) => {
  const root = tmp('faic-watch-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 20 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 20 });
  const cfg = { ...DEFAULTS, wowDir, provider: 'echo', pollMs: 60000 };
  const watcher = startWatcher({ cfg, wowDir, downlink: dl, screenReader: false, voiceInbox: false, log: () => {} });
  t.after(() => watcher.stop());

  // Enqueue two requests back-to-back synchronously: BOTH acks must be written
  // to disk immediately before the async queue finishes processing request 1.
  const p1 = watcher.enqueue({
    id: 'req-1',
    question: 'first',
    context: { character: { name: 'Sharp' }, gear: [{ slot: 'head' }] },
    downlink: { gen: 1, nextSlot: 1 },
  });
  const p2 = watcher.enqueue({
    id: 'req-2',
    question: 'second',
    same: { gear: 'h1' },
    context: { quests: [{ id: 1 }] },
    downlink: { gen: 1, nextSlot: 1 },
  });

  const ack1 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(1)));
  const ack2 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(2)));
  assert.equal(ack1.type, FRAME_TYPE.CONTROL);
  assert.equal(ack1.payload.kind, 'ack');
  assert.equal(ack1.payload.id, 'req-1');
  assert.deepEqual(ack1.payload.ctx, ['character', 'gear']);
  assert.equal(ack1.payload.delta, false);
  assert.equal(ack2.type, FRAME_TYPE.CONTROL);
  assert.equal(ack2.payload.kind, 'ack');
  assert.equal(ack2.payload.id, 'req-2');
  assert.deepEqual(ack2.payload.ctx, ['gear', 'quests']);
  assert.equal(ack2.payload.delta, true);

  await Promise.all([p1, p2]);
  const rep1 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(3)));
  const rep2 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(4)));
  assert.equal(rep1.type, FRAME_TYPE.REPLY);
  assert.equal(rep1.payload.id, 'req-1');
  assert.equal(rep2.type, FRAME_TYPE.REPLY);
  assert.equal(rep2.payload.id, 'req-2');
});

// --- Live.lua (fengari with injectable slotReader / sentinelProbe / clock) ---

const LIVE_FILES = [
  'core/Locale.lua', 'core/Json.lua', 'transport/DownlinkCodec.lua', 'transport/Live.lua',
  'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua', 'ui/Theme.lua', 'ui/Window.lua', 'core/Core.lua',
];

const LIVE_PRELUDE = `
  local function noop() end
  local function newRegion(kind, parent)
    local r = { kind = kind, parent = parent, shown = false, scripts = {} }
    return setmetatable(r, { __index = function(t, k)
      if k == "Show" then return function(self) self.shown = true; if self.scripts.OnShow then self.scripts.OnShow(self) end end end
      if k == "Hide" then return function(self) self.shown = false; if self.scripts.OnHide then self.scripts.OnHide(self) end end end
      if k == "IsShown" then return function(self) return self.shown end end
      if k == "SetShown" then return function(self, v) if v then self:Show() else self:Hide() end end end
      if k == "SetText" then return function(self, v) self.textValue = v end end
      if k == "GetText" then return function(self) return self.textValue or "" end end
      if k == "SetScript" then return function(self, name, fn) self.scripts[name] = fn end end
      if k == "HookScript" then return function(self, name, fn)
        local prev = self.scripts[name]
        self.scripts[name] = function(...) if prev then prev(...) end fn(...) end
      end end
      if k == "CreateTexture" then return function(self) return newRegion("Texture", self) end end
      if k == "CreateFontString" then return function(self) return newRegion("FontString", self) end end
      if k == "GetStringWidth" or k == "GetUnboundedStringWidth" then return function() return 100 end end
      if k == "GetStringHeight" then return function() return 10 end end
      if k == "GetVerticalScrollRange" then return function() return 0 end end
      if k == "GetWidth" then return function() return 800 end end
      if k == "GetHeight" then return function() return 600 end end
      return noop
    end })
  end
  CreateFrame = function(kind, name, parent)
    local f = newRegion(kind, parent)
    if name then _G[name] = f end
    return f
  end
  CreateFont = function() return newRegion("Font") end
  WorldFrame = newRegion("Frame")
  UIParent = newRegion("Frame")
  UISpecialFrames = {}
  tinsert = table.insert
  SlashCmdList = {}
  GetLocale = function() return "enUS" end
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  date = os.date
  print = function() end
  UnitName = function() return "Sharp" end
  GetRealmName = function() return "Forever" end
  UnitFactionGroup = function() return "Alliance" end
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  GetPhysicalScreenSize = function() return 1920, 1080 end
  GetAddOnMetadata = function() return "1.13.1" end

  NOW = 1000
  EPOCH = 1700000000
  GetTime = function() return NOW end
  time = function() return math.floor(EPOCH) end

  -- Deterministic virtual timer queue.
  TIMERS = {}
  C_Timer = {
    After = function(delay, fn)
      TIMERS[#TIMERS + 1] = { at = NOW + delay, delay = delay, fn = fn }
    end,
    NewTicker = function() end,
  }
  function ADVANCE(dt)
    local target = NOW + dt
    while true do
      local bestIdx, bestAt = nil, nil
      for i, t in ipairs(TIMERS) do
        if t.at <= target + 1e-9 and (not bestAt or t.at < bestAt) then
          bestIdx, bestAt = i, t.at
        end
      end
      if not bestIdx then break end
      local job = table.remove(TIMERS, bestIdx)
      local step = math.max(0, job.at - NOW)
      NOW = job.at
      EPOCH = EPOCH + step
      job.fn()
    end
    local rem = math.max(0, target - NOW)
    NOW = target
    EPOCH = EPOCH + rem
  end
`;

const LIVE_HARNESS = `
  local noop = function() end
  ns.Uplink = { CanSend = function() return true end, Init = noop, Warmup = noop, PreemptBackground = noop, Release = noop, ReleaseBurst = noop, CancelPrepare = noop, ActiveBurst = noop, OnRetransmit = noop }
  ns.Voice = { Find = function() return nil end, Available = function() return false end }
  ns.Collect = { Gather = function() return {}, {}, {} end, Links = function() return nil end, Clean = function(_, s) return s end }
  ns.db = ForeverAICompanion_DB or {}
  ns.Chats:Init()
  ns.Personas:Set("fizzi")

  SLOTS = {}
  SLOTS_BY_GEN = {}
  POLL_LOG = {}
  SENTINEL_OK = true
  SENTINEL_BY_GEN = nil

  ns.Live:SetHooks({
    sentinelProbe = function(fontPath)
      if SENTINEL_BY_GEN then
        local og = tonumber(fontPath:match("\\\\slots\\\\g(%d+)\\\\sentinel%.ttf$")) or 0
        return SENTINEL_BY_GEN[og] and true or false
      end
      return SENTINEL_OK
    end,
    slotReader = function(fontPath, cb)
      local ogStr, bucketStr, inBucketStr = fontPath:match("\\\\slots\\\\g(%d+)\\\\(%d+)\\\\(%d+)%.ttf$")
      local og = tonumber(ogStr) or 0
      if not bucketStr then
        bucketStr, inBucketStr = fontPath:match("\\\\slots\\\\(%d+)\\\\(%d+)%.ttf$")
      end
      local n = (tonumber(bucketStr) or 0) * ns.Live.BUCKET_SIZE + (tonumber(inBucketStr) or 0)
      POLL_LOG[#POLL_LOG + 1] = { slot = n, overflowGen = og, path = fontPath, at = NOW, state = ns.Live.pollState }
      ns.DownlinkCodec.fontStringCount = (ns.DownlinkCodec.fontStringCount or 0) + 1
      local bucketTable = (og >= 2 and SLOTS_BY_GEN[og]) or (og == 0 and SLOTS) or nil
      local entry = bucketTable and bucketTable[n] or nil
      if not entry then
        cb({ status = "empty" })
      elseif type(entry) == "function" then
        cb(entry(n))
      else
        cb(entry)
      end
    end,
    clock = {
      getTime = function() return NOW end,
      epoch = function() return EPOCH end,
      after = function(d, fn) C_Timer.After(d, fn) end,
    },
  })
`;

test('Live.lua 5-state poller: BACKGROUND_IDLE 0 polling, BURST_DRAIN multi-chunk, WINDOW_OPEN_IDLE 3 s, AWAITING_ACK 0.25 s -> AWAITING_REPLY 0.5/1.0 s', () => {
  const out = runLua(LIVE_HARNESS + `
    -- Startup drain finds status=ready in Slot 1, then settles to BACKGROUND_IDLE with 0 polling.
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 4, ts = EPOCH, state = "ready" } } }
    ns.Live:Init()
    ADVANCE(1)
    local afterStart = ns.Live:AppState() .. "|" .. ns.Live.pollState .. "|" .. ns.db.nextSlot .. "|" .. tostring(ns.db.poolGen)
    local pollsBeforeIdle = #POLL_LOG
    ADVANCE(60) -- 60 s in BACKGROUND_IDLE: zero polls!
    local pollsAfterIdle = #POLL_LOG

    -- Open window: immediate 2-poll (0 ms + 0.25 s), then 3 s cadence.
    ns.UI:Show()
    ADVANCE(0.3)
    local openState = ns.Live.pollState
    local pollsOnShow = #POLL_LOG - pollsAfterIdle
    ADVANCE(6.1) -- 2 ticks at 3 s
    local pollsDuringOpen = #POLL_LOG - pollsAfterIdle - pollsOnShow
    ns.UI.frame:Hide()
    local pollsAfterHideMark = #POLL_LOG
    ADVANCE(30)
    local pollsAfterHide = #POLL_LOG - pollsAfterHideMark

    -- Simulate pending request: AWAITING_ACK (0.25 s), then CONTROL(ack) -> AWAITING_REPLY (0.5 s for 30 s, then 1.0 s).
    local chat = ns.Chats:Current()
    local entry = { id = "q1", question = "hi", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, entry)
    ns.Live:OnSent()
    local ackState = ns.Live.pollState
    local beforeAckPolls = #POLL_LOG
    ADVANCE(1.01) -- 4 polls at 0.25 s
    local ackPolls = #POLL_LOG - beforeAckPolls

    -- Deliver CONTROL(ack) in Slot 2 -> transitions to AWAITING_REPLY.
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "ack", gen = 4, ts = EPOCH, id = "q1" } } }
    ADVANCE(0.5)
    local replyStateFast = ns.Live.pollState
    local beforeFast = #POLL_LOG
    ADVANCE(2.01) -- ~4 polls at 0.5 s
    local fastPolls = #POLL_LOG - beforeFast

    -- After 30 s, AWAITING_REPLY slows to 1.0 s.
    ADVANCE(31)
    local beforeSlow = #POLL_LOG
    ADVANCE(4.01) -- ~4 polls at 1.0 s
    local slowPolls = #POLL_LOG - beforeSlow

    -- Multi-chunk REPLY in Slots 3 and 4 drains via BURST_DRAIN (0 ms + 0.25 s follow-up) and delivers full text.
    SLOTS[3] = { status = "ok", frame = { type = 1, seq = 0, fin = false, messageId = 3,
      payload = { id = "q1", gen = 4, text = "Hello " } } }
    SLOTS[4] = { status = "ok", frame = { type = 1, seq = 1, fin = true, messageId = 3,
      payload = { id = "q1", ok = true, text = "Azeroth!" } } }
    ADVANCE(1.35)
    local answer = entry.status .. ":" .. tostring(entry.answer) .. ":" .. ns.db.nextSlot .. ":" .. ns.Live.pollState

    RESULT = table.concat({
      afterStart, tostring(pollsAfterIdle - pollsBeforeIdle), openState, tostring(pollsOnShow),
      tostring(pollsDuringOpen), tostring(pollsAfterHide), ackState, tostring(ackPolls),
      replyStateFast, tostring(fastPolls), tostring(slowPolls), answer,
    }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [
    afterStart, idlePolls, openState, pollsOnShow, pollsDuringOpen, pollsAfterHide,
    ackState, ackPolls, replyStateFast, fastPolls, slowPolls, answer,
  ] = out.split('#');
  assert.equal(afterStart, 'ready|BACKGROUND_IDLE|2|4');
  assert.equal(idlePolls, '0', 'BACKGROUND_IDLE performs zero polling');
  assert.equal(openState, 'WINDOW_OPEN_IDLE');
  assert.equal(pollsOnShow, '2', 'immediate 2-empty-poll drain on UI:OnShow (cold FontString:SetFont safety)');
  assert.equal(pollsDuringOpen, '2', '3 s cadence while window open');
  assert.equal(pollsAfterHide, '0', 'hiding window stops idle polling');
  assert.equal(ackState, 'AWAITING_ACK');
  assert.equal(Number(ackPolls), 4, '0.25 s cadence during AWAITING_ACK');
  assert.equal(replyStateFast, 'AWAITING_REPLY');
  assert.equal(Number(fastPolls), 4, '0.5 s cadence during first 30 s of AWAITING_REPLY');
  assert.equal(Number(slowPolls), 4, '1.0 s cadence after 30 s of AWAITING_REPLY');
  assert.equal(answer, 'done:Hello Azeroth!:5:BACKGROUND_IDLE');
});

test('Live.lua Slot-1 poolGen sync across /reload vs pool reset (empty or new gen)', () => {
  const out = runLua(LIVE_HARNESS + `
    -- Case 1: /reload with same poolGen = 7, cursor at nextSlot = 5 -> preserves nextSlot = 5 and drains Slot 5.
    ns.db.poolGen = 7
    ns.db.nextSlot = 5
    ns.db.lastFrameTs = EPOCH - 60
    ns.db.lastAppState = "ready"
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 7, ts = EPOCH - 300, state = "ready" } } }
    SLOTS[5] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 5,
      payload = { kind = "status", gen = 7, ts = EPOCH, state = "need-ai", detail = "Pick an AI" } } }
    ns.Live:Init()
    ADVANCE(1)
    local sameGen = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen) .. ":" .. ns.Live:AppState() .. ":" .. tostring(ns.Live:AppDetail())

    -- Case 2: WoW restarted after resetPool (Slot 1 is empty after 2 probes 0 ms + 0.15 s) -> resets nextSlot = 1.
    SLOTS = {}
    ns.db.poolGen = 7
    ns.db.nextSlot = 12
    ns.Live:Init()
    ADVANCE(0.5)
    local emptyReset = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen)

    -- Case 3: New poolGen = 8 already written to Slot 1 -> resets to 1, dispatches Slot 1, burst-drains Slot 2.
    ns.db.poolGen = 7
    ns.db.nextSlot = 12
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 10,
      payload = { kind = "status", gen = 8, ts = EPOCH, state = "ready" } } }
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 11,
      payload = { kind = "status", gen = 8, ts = EPOCH, state = "need-login" } } }
    ns.Live:Init()
    ADVANCE(1)
    local newGen = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen) .. ":" .. ns.Live:AppState()

    RESULT = table.concat({ sameGen, emptyReset, newGen }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [sameGen, emptyReset, newGen] = out.split('#');
  assert.equal(sameGen, '6:7:need-ai:Pick an AI');
  assert.equal(emptyReset, '1:nil');
  assert.equal(newGen, '3:8:need-login');
});

test('Live.lua Sentinel failure, 15 s grace / 11 min STALE, unknown control kind, poisoned slot, exhaustion & /ai status', () => {
  const out = runLua(LIVE_HARNESS + `
    -- 1. Sentinel Font failure -> retries 3x (0s, +0.35s, +0.7s) then enters restart, 0 slot reads.
    SENTINEL_OK = false
    ns.Live:Init()
    ADVANCE(20)
    local sentinelFail = ns.Live:AppState() .. ":" .. #POLL_LOG

    -- 1b. Cold sentinel fails on attempt #1, succeeds on attempt #2 (+0.35 s) -> boots cleanly (no restart).
    local coldCalls = 0
    ns.Live:SetHooks({
      sentinelProbe = function()
        coldCalls = coldCalls + 1
        return coldCalls >= 2
      end,
    })
    SLOTS = {
      [1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 10,
        payload = { kind = "status", gen = 9, ts = EPOCH, state = "ready" } } },
    }
    ns.db.nextSlot = 1
    ns.Live:Init()
    ADVANCE(1)
    assert(ns.Live:AppState() == "ready" and coldCalls == 2, "cold sentinel retry must recover into ready")
    ns.Live:SetHooks({
      sentinelProbe = function(fontPath)
        if SENTINEL_BY_GEN then
          local og = tonumber(fontPath:match("\\\\slots\\\\g(%d+)\\\\sentinel%.ttf$")) or 0
          return SENTINEL_BY_GEN[og] and true or false
        end
        return SENTINEL_OK
      end,
    })

    -- 2. Fresh login with an old frame (> 11 min old) stays checking, then goes closed after 15 s grace.
    SENTINEL_OK = true
    POLL_LOG = {}
    SLOTS = {
      [1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
        payload = { kind = "status", gen = 1, ts = EPOCH - 900, state = "ready" } } },
    }
    ns.db.nextSlot = 1
    ns.Live:Init()
    ADVANCE(5)
    local duringGrace = ns.Live:AppState() .. ":" .. ns.db.nextSlot
    ADVANCE(11)
    local afterGrace = ns.Live:AppState()

    -- 3. Fresh frame -> ready; unknown CONTROL kind refreshes lastFrameTs and advances nextSlot;
    --    exceeding STALE (660 s) -> stuck; clean closed -> closed (never stuck).
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local freshReady = ns.Live:AppState()
    ADVANCE(600) -- 10 min: still ready
    SLOTS[3] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 3,
      payload = { kind = "future-kind", gen = 1, ts = EPOCH } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local afterUnknown = ns.Live:AppState() .. ":" .. ns.db.nextSlot
    ADVANCE(661) -- > 11 min without a frame -> stuck
    local becameStuck = ns.Live:AppState()

    -- Clean closed stays closed even after > 11 min.
    SLOTS[4] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 4,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "closed" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local cleanClosed = ns.Live:AppState()
    ADVANCE(800)
    local stillClosed = ns.Live:AppState()

    -- 4. Poisoned slot advances nextSlot past cached slot and reads the following frame.
    SLOTS[5] = { status = "error", err = "bad_checksum" }
    SLOTS[6] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 6,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local afterPoison = ns.Live:AppState() .. ":" .. ns.db.nextSlot .. ":" .. tostring(ns.Live.lastError)

    -- /ai status prints nextSlot, poolGen, AppState, and session FontString count.
    local statusText = ns.Live:Status()

    -- 5. Reserve slot exhaustion / nextSlot > 10000 stops polling and surfaces restart WoW detail.
    ns.db.nextSlot = 10000
    SLOTS[10000] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 99,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "restart", detail = "Restart WoW now" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local pollsAtStop = #POLL_LOG
    ns.UI:Show()
    ns.Live:PollNow()
    ADVANCE(20)
    local pollsAfterStop = #POLL_LOG - pollsAtStop
    local tipTitle, tipText = ns.UI:AppStatusHelp()

    RESULT = table.concat({
      sentinelFail, duringGrace, afterGrace, freshReady, afterUnknown,
      becameStuck, cleanClosed, stillClosed, afterPoison, statusText,
      ns.Live:AppState() .. ":" .. pollsAfterStop .. ":" .. tostring(tipTitle) .. ":" .. tostring(tipText),
    }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [
    sentinelFail, duringGrace, afterGrace, freshReady, afterUnknown,
    becameStuck, cleanClosed, stillClosed, afterPoison, statusText, exhausted,
  ] = out.split('#');
  assert.equal(sentinelFail, 'restart:0');
  assert.equal(duringGrace, 'checking:2', 'old frame drained but ignored for liveness');
  assert.equal(afterGrace, 'closed', '15 s grace expires to closed');
  assert.equal(freshReady, 'ready');
  assert.equal(afterUnknown, 'ready:4', 'unknown control kind refreshes lastFrameTs and advances cursor');
  assert.equal(becameStuck, 'stuck', '> 11 min without frame transitions to stuck');
  assert.equal(cleanClosed, 'closed');
  assert.equal(stillClosed, 'closed', 'clean closed never turns into stuck');
  assert.equal(afterPoison, 'ready:7:bad_checksum', 'poisoned slot skipped without retrying in place');
  assert.match(statusText, /app=ready, slot=7\/10000, gen=1, fonts=\d+/);
  assert.equal(exhausted, 'restart:0:Restart WoW to finish setting up Forever AI Companion Next:Restart WoW now');
});

test('Live.lua + UI.lua: NO_SIGNAL appears after 10 s without ack and is suppressed once CONTROL(ack) arrives', () => {
  const out = runLua(LIVE_HARNESS + `
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:Init()
    ADVANCE(1)
    ns.UI:Show()

    local chat = ns.Chats:Current()
    local entry = { id = "q-ack", question = "test", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, entry)
    ns.Live:OnSent()

    ADVANCE(5)
    ns.UI:RefreshStatusBar()
    local at5 = ns.UI.channel.textValue or ""

    ADVANCE(6) -- 11 s without ack -> NO_SIGNAL
    ns.UI:RefreshStatusBar()
    local at11 = ns.UI.channel.textValue or ""

    -- CONTROL(ack) arrives -> NO_SIGNAL suppressed even after 30 s more waiting!
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "ack", gen = 1, ts = EPOCH, id = "q-ack" } } }
    ADVANCE(1)
    ADVANCE(30)
    ns.UI:RefreshStatusBar()
    local afterAck = ns.UI.channel.textValue or ""

    RESULT = table.concat({ at5, at11, afterAck }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [at5, at11, afterAck] = out.split('#');
  assert.doesNotMatch(at5, /No signal/);
  assert.match(at11, /No signal/);
  assert.doesNotMatch(afterAck, /No signal/);
});

test('Live.lua 10x1000 nested paths, overflowGen /reload rollover, WoW-restart fallback, and BudgetTier()', () => {
  const out = runLua(LIVE_HARNESS + `
    -- 1) Nested SlotPath / SentinelPath resolution across buckets and overflow generations.
    assert(ns.Live.POOL_SIZE == 10000 and ns.Live.BUCKET_SIZE == 1000)
    local p1 = ns.Live:SlotPath(1)
    local p1000 = ns.Live:SlotPath(1000)
    local p1001 = ns.Live:SlotPath(1001)
    local p10000 = ns.Live:SlotPath(10000)
    local pg2_1 = ns.Live:SlotPath(1, 2)
    local s0 = ns.Live:SentinelPath(0)
    local s2 = ns.Live:SentinelPath(2)

    -- 2) BudgetTier() derives from nextSlot locally and honors CONTROL(status/ack) tier overrides.
    ns.db.nextSlot = 1
    ns.Live:Init()
    local tierLocalFull = ns.Live:BudgetTier()
    ns.db.nextSlot = 7001
    local tierLocalPhase = ns.Live:BudgetTier()
    ns.db.nextSlot = 9001
    local tierLocalFinal = ns.Live:BudgetTier()

    ns.Live:DispatchFrame({ type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready", tier = "phase-only" } })
    local tierFromStatus = ns.Live:BudgetTier()
    ns.Live:DispatchFrame({ type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "ack", gen = 1, ts = EPOCH, id = "q1", tier = "final-only" } })
    local tierFromAck = ns.Live:BudgetTier()

    -- 3) Slot 10,000 receives CONTROL(status, state = "reload-pool", overflowGen = 2) -> stops poller and records db.overflowGen = 2.
    ns.db.nextSlot = 10000
    SLOTS[10000] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 3,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "reload-pool", overflowGen = 2, detail = "Type /reload in WoW" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local reloadState = ns.Live:AppState() .. ":" .. tostring(ns.db.overflowGen) .. ":" .. tostring(ns.db.nextSlot) .. ":" .. tostring(ns.db.poolGen) .. ":" .. tostring(ns.Live:IsStopped())
    local tipTitle, tipText = ns.UI:AppStatusHelp()
    local pollsAtStop = #POLL_LOG
    ns.Live:PollNow()
    ADVANCE(10)
    local pollsWhileReloadPending = #POLL_LOG - pollsAtStop

    -- 4) /reload with g2 present: probes slots\\g2\\sentinel.ttf, drains slots\\g2\\0\\0001.ttf, and stamps RequestFields().overflowGen = 2.
    SENTINEL_BY_GEN = { [0] = true, [2] = true }
    SLOTS_BY_GEN = {
      [2] = {
        [1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 4,
          payload = { kind = "status", gen = 2, ts = EPOCH, state = "ready", tier = "full" } } },
      },
    }
    local g2PollStart = #POLL_LOG
    ns.Live:Init()
    ADVANCE(1)
    local reqFieldsG2 = ns.Live:RequestFields()
    local afterReload = ns.Live:AppState() .. ":" .. tostring(reqFieldsG2.gen) .. ":" .. tostring(reqFieldsG2.overflowGen) .. ":" .. tostring(reqFieldsG2.nextSlot) .. ":" .. tostring(ns.Live:BudgetTier())
    local statusG2 = ns.Live:Status()
    local lastG2Path = POLL_LOG[g2PollStart + 1].path

    -- 5) WoW restarted after resetPool() deleted slots/g2/: g2 sentinel fails -> falls back to overflowGen = 0, nextSlot = 1, probes primary sentinel.ttf!
    SENTINEL_BY_GEN = { [0] = true, [2] = false }
    SLOTS = {
      [1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 5,
        payload = { kind = "status", gen = 3, ts = EPOCH, state = "ready", tier = "full" } } },
    }
    ns.db.overflowGen = 2
    ns.db.nextSlot = 45
    ns.db.poolGen = 2
    ns.Live:Init()
    ADVANCE(1)
    local reqFieldsReset = ns.Live:RequestFields()
    local afterRestartFallback = ns.Live:AppState() .. ":" .. tostring(reqFieldsReset.gen) .. ":" .. tostring(reqFieldsReset.overflowGen) .. ":" .. tostring(reqFieldsReset.nextSlot)

    RESULT = table.concat({
      p1, p1000, p1001, p10000, pg2_1, s0, s2,
      tierLocalFull, tierLocalPhase, tierLocalFinal, tierFromStatus, tierFromAck,
      reloadState, tostring(tipTitle), tostring(tipText), tostring(pollsWhileReloadPending),
      afterReload, statusG2, lastG2Path, afterRestartFallback,
    }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [
    p1, p1000, p1001, p10000, pg2_1, s0, s2,
    tierLocalFull, tierLocalPhase, tierLocalFinal, tierFromStatus, tierFromAck,
    reloadState, tipTitle, tipText, pollsWhileReloadPending,
    afterReload, statusG2, lastG2Path, afterRestartFallback,
  ] = out.split('#');

  assert.match(p1, /\\slots\\0\\0001\.ttf$/);
  assert.match(p1000, /\\slots\\0\\1000\.ttf$/);
  assert.match(p1001, /\\slots\\1\\0001\.ttf$/);
  assert.match(p10000, /\\slots\\9\\1000\.ttf$/);
  assert.match(pg2_1, /\\slots\\g2\\0\\0001\.ttf$/);
  assert.match(s0, /\\slots\\sentinel\.ttf$/);
  assert.match(s2, /\\slots\\g2\\sentinel\.ttf$/);

  assert.equal(tierLocalFull, 'full');
  assert.equal(tierLocalPhase, 'phase-only');
  assert.equal(tierLocalFinal, 'final-only');
  assert.equal(tierFromStatus, 'phase-only');
  assert.equal(tierFromAck, 'final-only');

  assert.equal(reloadState, 'reload-pool:2:1:nil:true');
  assert.match(tipTitle, /\/reload/);
  assert.equal(tipText, 'Type /reload in WoW');
  assert.equal(pollsWhileReloadPending, '0');

  assert.equal(afterReload, 'ready:2:2:2:full');
  assert.match(statusG2, /gen=2\/g2/);
  assert.match(lastG2Path, /\\slots\\g2\\0\\0001\.ttf$/);
  assert.equal(afterRestartFallback, 'ready:3:0:2');
});

test('ForeverAICompanion.toc loads ui/*, transport/DownlinkCodec.lua and transport/Live.lua cleanly in exact .toc order', () => {
  const tocText = fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8');
  assert.match(tocText, /^## OptionalDeps:\s*DaylightUI$/m);
  // The addon and the app release together: the .toc carries the app's version.
  const appVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(tocText.match(/^## Version:\s*(\S+)\s*$/m)?.[1], appVersion);
  const tocFiles = tocText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.replace(/\\/g, '/'));

  assert.ok(tocFiles.includes('transport/DownlinkCodec.lua'));
  assert.ok(tocFiles.includes('transport/Live.lua'));
  assert.ok(tocFiles.includes('ui/Theme.lua'));
  assert.ok(tocFiles.includes('ui/RichText.lua'));
  assert.ok(tocFiles.includes('ui/EffortDraw.lua'));
  assert.ok(tocFiles.includes('ui/Effort.lua'));
  assert.ok(tocFiles.includes('ui/Window.lua'));
  assert.ok(tocFiles.includes('ui/Bubble.lua'));
  assert.ok(tocFiles.includes('ui/Button.lua'));
  assert.ok(tocFiles.includes('ui/Options.lua'));
  assert.ok(tocFiles.indexOf('ui/Theme.lua') < tocFiles.indexOf('ui/RichText.lua'));
  assert.ok(tocFiles.indexOf('ui/RichText.lua') < tocFiles.indexOf('ui/EffortDraw.lua'));
  assert.ok(tocFiles.indexOf('ui/EffortDraw.lua') < tocFiles.indexOf('ui/Effort.lua'));
  assert.ok(tocFiles.indexOf('ui/Effort.lua') < tocFiles.indexOf('ui/Window.lua'));
  assert.ok(tocFiles.indexOf('ui/Theme.lua') < tocFiles.indexOf('ui/Bubble.lua'));
  assert.ok(tocFiles.indexOf('ui/Theme.lua') < tocFiles.indexOf('ui/Button.lua'));
  assert.ok(tocFiles.indexOf('ui/Theme.lua') < tocFiles.indexOf('ui/Options.lua'));
  for (const stale of ['DownlinkCodec.lua', 'Live.lua', 'UI.lua', 'Button.lua', 'Notify.lua', 'Options.lua']) {
    assert.ok(!tocFiles.includes(stale), `stale root .toc entry removed: ${stale}`);
  }

  const out = runLua(`
    assert(ns.DownlinkCodec and ns.DownlinkCodec.FONT_SIZE == 120)
    assert(ns.Live and ns.Live.POOL_SIZE == 10000 and ns.Live.BUCKET_SIZE == 1000)
    assert(ns.Theme and ns.RichText and ns.Window == ns.UI and ns.Bubble == ns.Notify and ns.Button and ns.Options)
    RESULT = "ok"
  `, {}, tocFiles, LIVE_PRELUDE);
  assert.equal(out, 'ok');
});

test('the addon carries its version in Lua, equal to the .toc version (a /reload reloads Lua, not .toc metadata)', () => {
  const tocText = fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8');
  const tocVersion = tocText.match(/^## Version:\s*(\S+)\s*$/m)?.[1];
  const luaVersion = runLua('RESULT = tostring(ns.ADDON_VERSION)', {}, LIVE_FILES, LIVE_PRELUDE);
  assert.equal(luaVersion, tocVersion);
});

test('Live.CompareVersions compares X.Y.Z numerically, ignores the edition suffix, and gives nil for anything else', () => {
  const cases = [
    ['2.0.0', '2.0.0', '0'],
    ['2.0.0-next', '2.0.0', '0'],
    ['2.0.0', '2.0.0-next', '0'],
    ['2.0.10', '2.0.9', '1'],
    ['2.0.9-next', '2.0.10', '-1'],
    ['2.1.0', '2.0.99', '1'],
    ['1.13.1', '2.0.0', '-1'],
    ['10.0.0', '9.9.9', '1'],
    ['2.0', '2.0.0', 'nil'],
    ['', '2.0.0', 'nil'],
    ['abc', '2.0.0', 'nil'],
    ['2.0.0', 'v2.0.0', 'nil'],
    ['2.0.0.1', '2.0.0', 'nil'],
  ];
  const lua = cases.map(([a, b]) => `out[#out + 1] = tostring(ns.Live.CompareVersions("${a}", "${b}"))`).join('\n');
  const out = runLua(`
    local out = {}
    ${lua}
    out[#out + 1] = tostring(ns.Live.CompareVersions(nil, "2.0.0"))
    out[#out + 1] = tostring(ns.Live.CompareVersions(2, "2.0.0"))
    RESULT = table.concat(out, ",")
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  assert.equal(out, [...cases.map((c) => c[2]), 'nil', 'nil'].join(','));
});

// Version-mismatch notice: driven by CONTROL(status) frames, observed as chat lines.
const VERSION_HARNESS = LIVE_HARNESS + `
  CHAT = {}
  print = function(msg) CHAT[#CHAT + 1] = tostring(msg) end
  local M, m, p = ns.ADDON_VERSION:match("^(%d+)%.(%d+)%.(%d+)$")
  NEWER = M .. "." .. m .. "." .. (tonumber(p) + 1) .. "-next"
  NEWER2 = M .. "." .. (tonumber(m) + 1) .. ".0-next"
  OLDER = "0.0.0-next"
  local msgId = 0
  function STATUS(fields)
    msgId = msgId + 1
    local payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" }
    for k, v in pairs(fields or {}) do payload[k] = v end
    ns.Live:DispatchFrame({ type = 2, seq = 0, fin = true, messageId = msgId, payload = payload })
  end
`;

test('a newer companion version shows one notice in chat that points to /reload', () => {
  const out = runLua(VERSION_HARNESS + `
    STATUS({ version = NEWER })
    RESULT = table.concat(CHAT, "\\n")
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  const lines = out.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, out);
  assert.match(lines[0], /^\|cff2ee59dForever AI Next:\|r /);
  assert.match(lines[0], /Fizzi/);
  assert.match(lines[0], /\/reload/);
  assert.doesNotMatch(lines[0], /\d+\.\d+\.\d+/, 'version numbers stay in /ai status (ADR-0012)');
});

test('an older companion version shows one notice that points to updating the app, never to /reload', () => {
  const out = runLua(VERSION_HARNESS + `
    ns.Personas:Set("rizzik")
    STATUS({ version = OLDER })
    RESULT = table.concat(CHAT, "\\n")
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  const lines = out.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, out);
  assert.match(lines[0], /Rizzik/);
  assert.match(lines[0], /Update the companion app/);
  assert.doesNotMatch(lines[0], /\/reload/);
});

test('the version notice shows once per pair of versions: keepalives stay quiet, a new pair speaks once more', () => {
  const out = runLua(VERSION_HARNESS + `
    local counts = {}
    STATUS({ version = NEWER })
    STATUS({ version = NEWER })                      -- keepalive
    STATUS({ version = NEWER, state = "need-login" }) -- status change, same versions
    counts[#counts + 1] = #CHAT
    STATUS({ version = NEWER2 })                     -- the companion updated again
    STATUS({ version = NEWER2 })
    counts[#counts + 1] = #CHAT
    STATUS({ version = NEWER, state = "closed" })   -- back to a pair already told
    counts[#counts + 1] = #CHAT
    RESULT = table.concat(counts, ",")
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  assert.equal(out, '1,2,2');
});

test('a matching, missing, empty or unreadable companion version shows no notice and raises no error', () => {
  const out = runLua(VERSION_HARNESS + `
    STATUS({ version = ns.ADDON_VERSION .. "-next" })
    STATUS({ version = ns.ADDON_VERSION })
    STATUS({})
    STATUS({ version = "" })
    STATUS({ version = "banana" })
    STATUS({ version = 7 })
    STATUS({ version = { 2, 0, 0 } })
    STATUS({ version = NEWER, ts = EPOCH - 3600 })   -- stale frame from an earlier session
    RESULT = #CHAT .. ":" .. ns.Live:AppState()
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  assert.equal(out, '0:ready');
});

test('/ai status shows the addon version and the companion version, marking a mismatch', () => {
  const out = runLua(VERSION_HARNESS + `
    GetAddOnMetadata = function() return "0.0.1" end -- stale .toc metadata after a /reload
    STATUS({ version = ns.ADDON_VERSION .. "-next" })
    local same = ns.Live:Status()
    STATUS({ version = NEWER })
    local differ = ns.Live:Status()
    RESULT = ns.ADDON_VERSION .. "\\n" .. NEWER .. "\\n" .. same .. "\\n" .. differ
  `, {}, LIVE_FILES, LIVE_PRELUDE);
  const [addon, newer, same, differ] = out.split('\n');
  assert.ok(same.startsWith(`version ${addon} · companion ${addon}-next · `), same);
  assert.doesNotMatch(same, /mismatch/);
  assert.ok(differ.startsWith(`version ${addon} · companion ${newer} (mismatch) · `), differ);
  assert.doesNotMatch(differ, /0\.0\.1/);
});
