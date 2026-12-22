// Selective retransmit and dropped-Beat recovery (ADR-0017, contract section 5 in
// test/fixtures/rune-halo/README.md). A pure state machine: the watcher feeds it
// what the screen reader decoded, it decides when to ask the addon for missing
// Beats (CONTROL retransmit), when to give up (failed) and when a multi-Beat
// burst is whole. Time and timers are injected so tests run on a fake clock.
//
// One burst is active at a time. A Beat of another burstId, or any complete
// single frame (Cancel included), silently discards a partial burst.

const MAX_ROUNDS = 2;
const CLOSED_MEMORY = 8; // how many ended bursts keep their id
const QUIET_MIN_MS = 750;
const PER_BEAT_MS = 250;
const BASE_MS = 500;
const DELIVERY_MS = 1000; // Downlink delivery to the addon + its `pre`: an internal choice
const UNREADABLE_DEFER_MS = 750;

// How long the addon needs to play `n` Beats; also the patience we give a gap.
const playbackMs = (n) => Math.max(QUIET_MIN_MS, n * PER_BEAT_MS + BASE_MS);

export function createRetransmit({
  now = Date.now,
  // Real timers by default; they never keep the process alive on their own.
  setTimer = (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; },
  clearTimer = (h) => clearTimeout(h),
  sendControl = () => {},
  onComplete = () => {},
  onFailed = () => {},
  log = () => {},
  failMessage = () => 'The request could not be read.',
} = {}) {
  let burst = null; // { burstId, count, background, chunks: [], got, round, missing, timer }
  let unreadableTimer = null;
  // The last few bursts that completed or failed: their late or blind-replayed Beats are
  // ignored, so they never restart a burst or earn a second failed.
  const closedBurstIds = [];
  const close = (burstId) => {
    closedBurstIds.push(burstId);
    if (closedBurstIds.length > CLOSED_MEMORY) closedBurstIds.shift();
  };

  const stopTimer = (h) => { if (h != null) clearTimer(h); };
  const cancelUnreadable = () => { stopTimer(unreadableTimer); unreadableTimer = null; };
  const discard = () => {
    if (burst) stopTimer(burst.timer);
    burst = null;
  };

  const missingOf = (b) => {
    const out = [];
    for (let i = 0; i < b.count; i++) if (b.chunks[i] === undefined) out.push(i);
    return out;
  };

  const fail = (b) => {
    discard();
    close(b.burstId);
    log(`Burst ${b.burstId} incomplete after ${b.round} retransmit round(s): giving up.`);
    onFailed({
      kind: 'failed',
      burstId: b.burstId,
      background: b.background,
      got: b.got,
      count: b.count,
      errCode: 'unreadable',
      failedAt: Math.floor(now() / 1000),
      message: failMessage({ burstId: b.burstId }),
    });
  };

  // Ask for the Beats still missing, or give up after the last round.
  const advanceRound = (b) => {
    stopTimer(b.timer);
    b.timer = null;
    if (b.round >= MAX_ROUNDS) return fail(b);
    b.round++;
    b.missing = missingOf(b);
    log(`Burst ${b.burstId}: asking for Beats ${b.missing.join(', ')} (round ${b.round}).`);
    sendControl({ kind: 'retransmit', burstId: b.burstId, round: b.round, missing: b.missing });
    b.timer = setTimer(() => advanceRound(b), playbackMs(b.missing.length) + DELIVERY_MS);
  };

  const complete = (b) => {
    discard();
    close(b.burstId);
    onComplete(Buffer.concat(b.chunks), { burstId: b.burstId, count: b.count, background: b.background, rounds: b.round });
  };

  return {
    // A decoded Beat: { burstId, index, count, background, chunk }.
    onBeat({ burstId, index, count, background = false, chunk }) {
      cancelUnreadable();
      // Late duplicate (blind replay) of a burst that already ended: it was handled,
      // and it must not disturb a newer active burst either.
      if (closedBurstIds.includes(burstId)) return;
      if (burst && (burst.burstId !== burstId || burst.count !== count)) discard();
      if (!burst) burst = { burstId, count, background, chunks: new Array(count), got: 0, round: 0, missing: null, timer: null };
      const b = burst;
      if (b.chunks[index] !== undefined) return; // duplicate: neither fires nor delays anything
      b.chunks[index] = chunk;
      b.got++;
      if (b.got === b.count) return complete(b);

      // Expected order: 0..count-1 on round 0, the round's missing list after.
      const expected = b.round === 0 ? null : b.missing;
      const remaining = expected
        ? expected.filter((e) => e > index).length
        : count - 1 - index;
      stopTimer(b.timer);
      b.timer = null;
      if (remaining === 0) return advanceRound(b);
      b.timer = setTimer(() => advanceRound(b), playbackMs(remaining));
    },

    // A complete non-Beat frame (a request or Cancel) arrived.
    onSingleFrame() {
      cancelUnreadable();
      discard();
    },

    // A frame we gave up reading (GridUnreadableError, attempt >= 3).
    onUnreadable() {
      if (burst) return; // the burst deadlines cover it
      cancelUnreadable();
      unreadableTimer = setTimer(() => {
        unreadableTimer = null;
        onFailed({
          kind: 'failed',
          errCode: 'unreadable',
          failedAt: Math.floor(now() / 1000),
          message: failMessage({}),
        });
      }, UNREADABLE_DEFER_MS);
    },

    dispose() {
      cancelUnreadable();
      discard();
    },
  };
}
