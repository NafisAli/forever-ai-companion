// Selective-retransmit state machine (ADR-0017; contract section 5 in
// test/fixtures/rune-halo/README.md). Pure: clock and timers are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetransmit } from '../src/uplink/retransmit.js';

const T0 = 1766160000000;
const ID = 42435;

// Fake clock: advance(ms) fires due timers in order (timers may arm more timers).
function harness(opts = {}) {
  let time = T0;
  let nextHandle = 1;
  const timers = new Map(); // handle -> { at, fn }
  const controls = [];
  const completed = [];
  const failed = [];
  const logs = [];
  const rt = createRetransmit({
    now: () => time,
    setTimer: (fn, ms) => { const h = nextHandle++; timers.set(h, { at: time + ms, fn }); return h; },
    clearTimer: (h) => { timers.delete(h); },
    sendControl: (c) => controls.push(c),
    onComplete: (b) => completed.push(b),
    onFailed: (i) => failed.push(i),
    log: (m) => logs.push(m),
    ...opts,
  });
  const advance = (ms) => {
    const end = time + ms;
    for (;;) {
      let best = null;
      for (const [h, tm] of timers) if (tm.at <= end && (!best || tm.at < best.tm.at)) best = { h, tm };
      if (!best) break;
      timers.delete(best.h);
      time = Math.max(time, best.tm.at);
      best.tm.fn();
    }
    time = end;
  };
  // A Beat whose chunk is the 1-byte value `index` (easy to check on reassembly).
  const beat = (index, count, burstId = ID) => rt.onBeat({ burstId, index, count, chunk: Buffer.from([index]) });
  return { rt, advance, controls, completed, failed, logs, beat, timers: () => timers.size, now: () => time };
}

test('an in-order burst completes with the chunks concatenated, nothing else emitted', () => {
  const h = harness();
  for (let i = 0; i < 3; i++) h.beat(i, 3);
  assert.equal(h.completed.length, 1);
  assert.deepEqual([...h.completed[0]], [0, 1, 2]);
  h.advance(60000);
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.failed, []);
  assert.equal(h.timers(), 0, 'no timer left behind');
});

test('out-of-order arrival reassembles in index order', () => {
  const h = harness();
  h.beat(1, 3); h.beat(2, 3); h.beat(0, 3);
  assert.deepEqual([...h.completed[0]], [0, 1, 2]);
});

test('chunks of different sizes concatenate to the original bytes', () => {
  const h = harness();
  h.rt.onBeat({ burstId: ID, index: 0, count: 2, chunk: Buffer.from('hello ') });
  h.rt.onBeat({ burstId: ID, index: 1, count: 2, chunk: Buffer.from('world') });
  assert.equal(h.completed[0].toString(), 'hello world');
});

test('a Beat header with count 1 completes immediately', () => {
  const h = harness();
  h.beat(0, 1);
  assert.deepEqual([...h.completed[0]], [0]);
});

test('a completed burst reports its Beat count, retransmit rounds and whether it was background', () => {
  const infos = [];
  const h = harness({ onComplete: (_, info) => infos.push(info) });
  h.beat(0, 3); h.beat(1, 3); h.beat(2, 3);
  for (const index of [0, 1, 3, 2]) h.rt.onBeat({ burstId: 7, index, count: 4, background: true, chunk: Buffer.from([index]) });
  assert.deepEqual(infos, [
    { burstId: ID, count: 3, background: false, rounds: 0 },
    { burstId: 7, count: 4, background: true, rounds: 1 },
  ]);
});

test('a burst that fails says how many of its Beats arrived and whether it was background', () => {
  for (const background of [false, true]) {
    const h = harness();
    for (const index of [0, 2]) h.rt.onBeat({ burstId: ID, index, count: 5, background, chunk: Buffer.from([index]) });
    h.advance(60000);
    assert.deepEqual(h.controls.map((c) => c.round), [1, 2], 'background bursts get the same two rounds');
    assert.equal(h.failed.length, 1);
    const { burstId, got, count, background: reported } = h.failed[0];
    assert.deepEqual({ burstId, got, count, reported }, { burstId: ID, got: 2, count: 5, reported: background });
  }
});

test('final expected Beat arriving with a gap fires the NACK immediately (0 ms)', () => {
  const h = harness();
  h.beat(0, 4); h.beat(1, 4);
  assert.deepEqual(h.controls, []);
  h.beat(3, 4);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [2] }]);
  assert.equal(h.completed.length, 0);
});

test('tail NACK lists every missing index ascending', () => {
  const h = harness();
  h.beat(0, 5); h.beat(4, 5);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [1, 2, 3] }]);
});

test('a first Beat that is already the last still NACKs immediately for everything before it', () => {
  const h = harness();
  h.beat(2, 3);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [0, 1] }]);
});

test('interior drops: 3 consecutive lost Beats of a 14-Beat burst never NACK early', () => {
  const h = harness();
  for (let i = 0; i <= 4; i++) { h.beat(i, 14); h.advance(360); }
  // Beats 5, 6, 7 are lost; the next one lands 1440 ms after Beat 4.
  h.advance(1080);
  assert.deepEqual(h.controls, [], 'a 1440 ms gap must not NACK with 9 Beats still expected');
  for (let i = 8; i <= 12; i++) { h.beat(i, 14); h.advance(360); }
  assert.deepEqual(h.controls, []);
  h.beat(13, 14);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [5, 6, 7] }]);
});

test('interior deadline is max(750, remaining x 360 + 500) ms from the last Beat', () => {
  // Beat 4 of 14: 9 expected after it -> 3740 ms.
  let h = harness();
  for (let i = 0; i <= 4; i++) h.beat(i, 14);
  h.advance(3739);
  assert.deepEqual(h.controls, []);
  h.advance(1);
  assert.equal(h.controls.length, 1);
  assert.deepEqual(h.controls[0].missing, [5, 6, 7, 8, 9, 10, 11, 12, 13]);

  // Beat 12 of 14: 1 after it -> max(750, 860) = 860 ms.
  h = harness();
  for (let i = 0; i <= 12; i++) h.beat(i, 14);
  h.advance(859);
  assert.deepEqual(h.controls, []);
  h.advance(1);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [13] }]);

  // Beat 0 of 3: 2 after it -> max(750, 1220) = 1220 ms.
  h = harness();
  h.beat(0, 3);
  h.advance(1219);
  assert.deepEqual(h.controls, []);
  h.advance(1);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [1, 2] }]);
});

test('the deadline re-arms on every Beat', () => {
  const h = harness();
  h.beat(0, 3);
  h.advance(900);
  h.beat(1, 3); // remaining 1 -> 860 ms from now
  h.advance(859);
  assert.deepEqual(h.controls, []);
  h.advance(1);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [2] }]);
});

test('after sending round 1 the wait is max(750, missing x 360 + 500) + 1000 ms, then round 2 goes out', () => {
  const h = harness();
  h.beat(0, 4); h.beat(3, 4); // round 1 missing [1,2]
  assert.equal(h.controls.length, 1);
  // max(750, 2*360+500) + 1000 = 2220
  h.advance(2219);
  assert.equal(h.controls.length, 1);
  h.advance(1);
  assert.equal(h.controls.length, 2);
  assert.deepEqual(h.controls[1], { kind: 'retransmit', burstId: ID, round: 2, missing: [1, 2] });
  assert.deepEqual(h.failed, []);
});

test('a single missing Beat waits max(750, 860) + 1000 = 1860 ms after a round', () => {
  const h = harness();
  h.beat(0, 3); h.beat(2, 3);
  h.advance(1859);
  assert.equal(h.controls.length, 1);
  h.advance(1);
  assert.equal(h.controls.length, 2);
  assert.equal(h.controls[1].round, 2);
});

test('after round 2 expires the burst is discarded and failed is emitted with its burstId', () => {
  const h = harness();
  h.beat(0, 3); h.beat(2, 3); // round 1, missing [1]
  h.advance(1860);            // round 2
  assert.equal(h.controls.length, 2);
  h.advance(1859);
  assert.deepEqual(h.failed, []);
  h.advance(1);
  assert.equal(h.failed.length, 1);
  const f = h.failed[0];
  assert.equal(f.kind, 'failed');
  assert.equal(f.burstId, ID);
  assert.equal(f.errCode, 'unreadable');
  assert.equal(f.failedAt, Math.floor(h.now() / 1000));
  assert.equal(typeof f.message, 'string');
  assert.ok(f.message.length > 0);
  assert.equal(h.controls.length, 2, 'never a third round');
  assert.equal(h.timers(), 0);
  h.advance(60000);
  assert.equal(h.failed.length, 1);
  assert.equal(h.completed.length, 0);
});

test('Beats of a retransmit round re-arm against that round\'s missing list and can complete it', () => {
  const h = harness();
  h.beat(0, 5); h.beat(4, 5); // round 1, missing [1,2,3]
  h.advance(500);
  h.beat(1, 5);               // 2 expected after it -> 1220 ms
  h.advance(1219);
  assert.equal(h.controls.length, 1);
  h.beat(2, 5);               // 1 expected after it -> 860 ms
  h.beat(3, 5);
  assert.equal(h.completed.length, 1);
  assert.deepEqual([...h.completed[0]], [0, 1, 2, 3, 4]);
  h.advance(60000);
  assert.equal(h.controls.length, 1);
  assert.deepEqual(h.failed, []);
});

test('last expected Beat of round 1 arriving while another is still missing fires round 2 immediately', () => {
  const h = harness();
  h.beat(0, 5); h.beat(4, 5); // round 1, missing [1,2,3]
  h.beat(1, 5);
  h.beat(3, 5);               // last expected entry; 2 is still missing
  assert.equal(h.controls.length, 2);
  assert.deepEqual(h.controls[1], { kind: 'retransmit', burstId: ID, round: 2, missing: [2] });
});

test('last expected Beat of round 2 arriving with a gap fails immediately', () => {
  const h = harness();
  h.beat(0, 5); h.beat(4, 5); // round 1, missing [1,2,3]
  h.advance(3000);            // quiet: round 2, same missing set
  assert.equal(h.controls.length, 2);
  h.beat(1, 5); h.beat(3, 5); // 2 never arrives
  assert.equal(h.failed.length, 1);
  assert.equal(h.failed[0].burstId, ID);
  assert.equal(h.timers(), 0);
});

test('unreadable (attempt >= 3) with no active burst fails after 750 ms without a burstId', () => {
  const h = harness();
  h.rt.onUnreadable();
  h.advance(749);
  assert.deepEqual(h.failed, []);
  h.advance(1);
  assert.equal(h.failed.length, 1);
  assert.equal(h.failed[0].kind, 'failed');
  assert.equal(h.failed[0].errCode, 'unreadable');
  assert.ok(!('burstId' in h.failed[0]), 'no burstId when no Beat header was ever decoded');
  assert.equal(h.failed[0].failedAt, Math.floor(h.now() / 1000));
  assert.deepEqual(h.controls, []);
});

test('a valid Beat within the 750 ms cancels the deferred failure', () => {
  const h = harness();
  h.rt.onUnreadable();
  h.advance(500);
  h.beat(0, 2); h.beat(1, 2); // a whole burst: nothing is left to fail
  h.advance(60000);
  assert.equal(h.completed.length, 1);
  assert.deepEqual(h.failed, []);
});

test('a Beat that cancels the deferral hands over to its own burst deadlines (burstId-scoped, not the 750 ms failure)', () => {
  const h = harness();
  h.rt.onUnreadable();
  h.advance(500);
  h.beat(1, 3);               // 1 expected after it: 860 ms
  h.advance(860);
  assert.deepEqual(h.failed, []);
  assert.equal(h.controls.length, 1);
  assert.deepEqual(h.controls[0].missing, [0, 2]);
});

test('a complete single frame within the 750 ms cancels the deferred failure', () => {
  const h = harness();
  h.rt.onUnreadable();
  h.advance(500);
  h.rt.onSingleFrame();
  h.advance(60000);
  assert.deepEqual(h.failed, []);
  assert.deepEqual(h.controls, []);
});

test('repeated unreadable frames produce one deferred failure', () => {
  const h = harness();
  h.rt.onUnreadable(); h.advance(200); h.rt.onUnreadable(); h.advance(200); h.rt.onUnreadable();
  h.advance(60000);
  assert.equal(h.failed.length, 1);
});

test('unreadable frames are ignored while a multi-Beat burst is active', () => {
  const h = harness();
  h.beat(0, 4);
  h.rt.onUnreadable();
  h.advance(749);
  assert.deepEqual(h.failed, [], 'the burst deadline covers it, not a 750 ms failure');
  assert.deepEqual(h.controls, []);
  h.advance(60000);
  // The burst's own deadlines run their course: round 1, round 2, then failed with a burstId.
  assert.equal(h.controls.length, 2);
  assert.equal(h.failed.length, 1);
  assert.equal(h.failed[0].burstId, ID);
});

test('unreadable after a burst has completed or failed behaves as a fresh unreadable', () => {
  const h = harness();
  h.beat(0, 2); h.beat(1, 2);
  h.rt.onUnreadable();
  h.advance(750);
  assert.equal(h.failed.length, 1);
  assert.ok(!('burstId' in h.failed[0]));
});

test('a Beat with a different burstId silently discards the active partial burst', () => {
  const h = harness();
  h.beat(0, 3, 111);
  h.advance(300);
  h.beat(0, 2, 222);
  h.advance(60000);
  // Only burst 222 ever speaks: its own two rounds, then failed.
  assert.ok(h.controls.every((c) => c.burstId === 222), JSON.stringify(h.controls));
  assert.equal(h.failed.length, 1);
  assert.equal(h.failed[0].burstId, 222);
});

test('the superseding burst can complete and nothing is emitted for the old one', () => {
  const h = harness();
  h.beat(0, 3, 111); h.beat(1, 3, 111);
  h.beat(0, 2, 222); h.beat(1, 2, 222);
  assert.equal(h.completed.length, 1);
  assert.deepEqual([...h.completed[0]], [0, 1]);
  h.advance(60000);
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.failed, []);
});

test('a complete single frame (incl. Cancel) silently discards the active partial burst', () => {
  const h = harness();
  h.beat(0, 3); h.beat(1, 3);
  h.rt.onSingleFrame();
  h.advance(60000);
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.failed, []);
  assert.deepEqual(h.completed, []);
  assert.equal(h.timers(), 0);
});

test('superseding during a retransmit round also cancels the round\'s wait', () => {
  const h = harness();
  h.beat(0, 3); h.beat(2, 3); // round 1 sent
  h.rt.onSingleFrame();
  h.advance(60000);
  assert.equal(h.controls.length, 1, 'no round 2, no failed for the discarded burst');
  assert.deepEqual(h.failed, []);
});

test('duplicate Beats are harmless', () => {
  const h = harness();
  h.beat(0, 3); h.beat(0, 3); h.beat(1, 3); h.beat(1, 3);
  assert.deepEqual(h.controls, []);
  assert.equal(h.completed.length, 0);
  h.beat(2, 3); h.beat(2, 3);
  assert.equal(h.completed.length, 1);
  assert.deepEqual([...h.completed[0]], [0, 1, 2]);
});

test('a duplicate of an already received Beat never triggers or delays a NACK', () => {
  const h = harness();
  h.beat(0, 3); h.beat(2, 3); // round 1 for [1]
  assert.equal(h.controls.length, 1);
  h.beat(2, 3);               // late duplicate of the tail
  h.beat(0, 3);
  assert.equal(h.controls.length, 1, 'duplicate must not fire another round');
  h.advance(1859);
  assert.equal(h.controls.length, 1, 'duplicate must not move the round deadline');
  h.advance(1);
  assert.equal(h.controls.length, 2);
});

test('a late duplicate Beat after completion does not re-complete or start a retransmit', () => {
  const h = harness();
  h.beat(0, 3); h.beat(1, 3); h.beat(2, 3);
  assert.equal(h.completed.length, 1);
  h.beat(0, 3); // blind replay starts
  h.advance(60000);
  h.beat(2, 3);
  h.advance(60000);
  assert.equal(h.completed.length, 1);
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.failed, []);
  assert.equal(h.timers(), 0);
});

test('a full blind replay of a completed burst stays ignored in its entirety', () => {
  const h = harness();
  for (let i = 0; i < 4; i++) h.beat(i, 4);
  for (let i = 0; i < 4; i++) h.beat(i, 4);
  h.advance(60000);
  assert.equal(h.completed.length, 1);
  assert.deepEqual(h.controls, []);
});

test('a late duplicate of a completed burst does not disturb a newer active burst', () => {
  const h = harness();
  h.beat(0, 2, 111); h.beat(1, 2, 111); // completes
  h.beat(0, 3, 222);                    // new burst, partial
  h.beat(1, 2, 111);                    // late duplicate of the finished one
  h.beat(1, 3, 222); h.beat(2, 3, 222);
  assert.equal(h.completed.length, 2);
  assert.deepEqual([...h.completed[1]], [0, 1, 2]);
});

test('late Beats of an older closed burst stay ignored after a newer burst completed too', () => {
  const h = harness();
  for (let i = 0; i < 3; i++) h.beat(i, 3, 111);   // burst 111 completes
  for (let i = 0; i < 3; i++) h.beat(i, 3, 222);   // burst 222 completes
  assert.equal(h.completed.length, 2);
  h.beat(0, 3, 111);                                // blind replay of 111 arrives late
  h.beat(2, 3, 111);
  h.advance(60000);
  assert.equal(h.completed.length, 2, 'not completed again');
  assert.deepEqual(h.controls, [], 'no round-0 burst, so no retransmit');
  assert.deepEqual(h.failed, []);
});

test('late Beats of a burst that FAILED never restart it or emit a second failed', () => {
  const h = harness();
  h.beat(0, 3);
  h.advance(60000); // round 1, round 2, then failed
  assert.equal(h.failed.length, 1);
  const controls = h.controls.length;
  h.beat(0, 3); h.beat(2, 3); // the addon's blind replay of the same burst
  h.advance(60000);
  assert.equal(h.failed.length, 1, 'exactly one failed for the burst');
  assert.equal(h.controls.length, controls, 'and no new round');
  assert.equal(h.timers(), 0);
});

test('the closed-burst memory is a small ring: the oldest id is forgotten after 8 newer ones', () => {
  const h = harness();
  for (let id = 1; id <= 9; id++) for (let i = 0; i < 2; i++) h.beat(i, 2, id);
  assert.equal(h.completed.length, 9);
  h.beat(0, 2, 9); h.beat(1, 2, 9);  // still remembered
  assert.equal(h.completed.length, 9);
  h.beat(0, 2, 1); h.beat(1, 2, 1);  // forgotten: counts as a new burst (ids wrap after 65535 casts)
  assert.equal(h.completed.length, 10);
});

test('after a completion a new burstId starts a fresh burst', () => {
  const h = harness();
  h.beat(0, 2, 111); h.beat(1, 2, 111);
  h.beat(0, 3, 222); h.beat(2, 3, 222);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: 222, round: 1, missing: [1] }]);
});

test('a Beat claiming a different count under the same burstId is a different burst (Adler-checked, so not corruption)', () => {
  const h = harness();
  h.beat(0, 3);
  h.beat(1, 5); // supersedes silently; burst now has 5 Beats
  h.beat(4, 5);
  assert.deepEqual(h.controls, [{ kind: 'retransmit', burstId: ID, round: 1, missing: [0, 2, 3] }]);
});

test('dispose() clears every timer', () => {
  const h = harness();
  h.beat(0, 3);
  h.rt.onUnreadable(); // ignored: burst active
  h.rt.dispose();
  assert.equal(h.timers(), 0);
  h.advance(60000);
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.failed, []);
});

test('failMessage is used for failures', () => {
  const h = harness({ failMessage: () => 'covered' });
  h.rt.onUnreadable();
  h.advance(750);
  assert.equal(h.failed[0].message, 'covered');
});
