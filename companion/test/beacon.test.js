// Companion status & lifecycle beacon over Metric Font Control Frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEEPALIVE_MS, startBeacon } from '../src/downlink/beacon.js';
import { wowPaths } from '../src/config.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'faic-beacon-'));

function readWrittenSlots(wowDir, max = 20) {
  const p = wowPaths(wowDir);
  const out = [];
  for (let i = 1; i <= max; i++) {
    const file = p.downlinkSlot(i);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) continue;
    out.push({ slot: i, frame: decodeSlotFont(fs.readFileSync(file)) });
  }
  return out;
}

test('beacon emits 0 frames while WoW is closed and resets pool on startup & running -> closed', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  ensurePool(wowDir, { poolSize: 20 });

  // Simulate leftover non-zero slot from a previous crashed session.
  let beaconRef = null;
  const dl = createDownlink({
    wowDir,
    stateFile,
    poolSize: 20,
    onFrameWritten: () => beaconRef?.noteFrameWritten(),
  });
  dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(dl.getState().poolGen, 1);
  assert.equal(dl.getState().nextSlot, 2);

  let wowRunning = false;
  let nowMs = 1_000_000;
  let reason = 'need-ai';
  let detail = null;

  beaconRef = startBeacon({
    downlink: () => dl,
    reason: () => reason,
    detail: () => detail,
    provider: () => 'claude',
    version: '1.13.1',
    isWowRunning: async () => wowRunning,
    pollMs: 600_000,
    keepaliveMs: KEEPALIVE_MS,
    now: () => nowMs,
  });
  t.after(() => beaconRef.stop());

  // Wait for initial startup poll while WoW is closed: resets pool, emits 0 frames.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dl.getState().poolGen, 2, 'startup while closed resets pool');
  assert.equal(dl.getState().nextSlot, 1);
  assert.deepEqual(readWrittenSlots(wowDir), []);

  // Advance 20 minutes while WoW stays closed: still 0 frames!
  nowMs += 20 * 60 * 1000;
  await beaconRef.poll();
  assert.deepEqual(readWrittenSlots(wowDir), []);

  // WoW starts (closed -> running): emits CONTROL(status) immediately.
  wowRunning = true;
  await beaconRef.poll();
  let written = readWrittenSlots(wowDir);
  assert.equal(written.length, 1);
  assert.equal(written[0].frame.type, FRAME_TYPE.CONTROL);
  assert.equal(written[0].frame.payload.kind, 'status');
  assert.equal(written[0].frame.payload.state, 'need-ai');
  assert.equal(written[0].frame.payload.gen, 2);
  assert.equal(written[0].frame.payload.provider, 'claude');

  // Status transition via refresh(): emits immediately without waiting for poll.
  reason = 'problem';
  detail = 'API unreachable';
  beaconRef.refresh();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 2);
  assert.equal(written[1].frame.payload.state, 'problem');
  assert.equal(written[1].frame.payload.detail, 'API unreachable');

  // Transition back to ready.
  reason = null;
  detail = null;
  beaconRef.refresh();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 3);
  assert.equal(written[2].frame.payload.state, 'ready');

  // 4 min idle: no keepalive yet.
  nowMs += 4 * 60 * 1000;
  await beaconRef.poll();
  assert.equal(readWrittenSlots(wowDir).length, 3);

  // Activity (any frame written via downlink.js) resets the 5 min keepalive timer.
  dl.sendControl({ kind: 'ack', id: 'q1' });
  assert.equal(readWrittenSlots(wowDir).length, 4);
  nowMs += 4 * 60 * 1000;
  await beaconRef.poll();
  assert.equal(readWrittenSlots(wowDir).length, 4, 'keepalive timer reset by onFrameWritten');

  // After full 5 min idle with no frames: keepalive CONTROL(status) emitted.
  nowMs += 2 * 60 * 1000;
  await beaconRef.poll();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 5);
  assert.equal(written[4].frame.payload.kind, 'status');
  assert.equal(written[4].frame.payload.state, 'ready');

  // WoW exits (running -> closed): resets pool, bumps poolGen -> 3, truncates slots to 0.
  wowRunning = false;
  await beaconRef.poll();
  assert.equal(dl.getState().poolGen, 3);
  assert.equal(dl.getState().nextSlot, 1);
  assert.deepEqual(readWrittenSlots(wowDir), []);
});

test('beacon stop emits clean CONTROL(status, state: "closed") when WoW is running and nothing when closed', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  ensurePool(wowDir, { poolSize: 20 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 20 });
  const b = startBeacon({
    downlink: () => dl,
    reason: () => null,
    isWowRunning: async () => true,
    pollMs: 600_000,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readWrittenSlots(wowDir).length, 1);

  b.stop();
  const written = readWrittenSlots(wowDir);
  assert.equal(written.length, 2);
  assert.equal(written[1].frame.payload.kind, 'status');
  assert.equal(written[1].frame.payload.state, 'closed');

  // Stopping again is idempotent.
  b.stop();
  assert.equal(readWrittenSlots(wowDir).length, 2);
});

test('beacon does nothing when no game folder or pool is not ready', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const dl = createDownlink({ wowDir, stateFile: path.join(root, 'state.json'), poolSize: 10 });

  const none = startBeacon({ downlink: () => null, isWowRunning: async () => true, pollMs: 600_000 });
  const unready = startBeacon({ downlink: () => dl, isWowRunning: async () => true, pollMs: 600_000 });
  await new Promise((r) => setTimeout(r, 20));
  none.stop();
  unready.stop();
  assert.equal(fs.existsSync(wowPaths(wowDir).slotsDir), false);
});
