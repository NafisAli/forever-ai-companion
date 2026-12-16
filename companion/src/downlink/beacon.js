// App -> game liveness & status lifecycle over Metric Font Control Frames.
// Polls isWowRunningAsync() every 10 s while idle:
//   - While WoW is closed: emits 0 keepalive frames; resets the Slot Pool on
//     startup (if closed) and on every running -> closed transition.
//   - On closed -> running (or startup while running), on any status/detail
//     transition, and on clean shutdown: emits CONTROL(status) immediately.
//   - While WoW runs idle: emits a keepalive CONTROL(status) every 5 min
//     (300 s), resetting the timer whenever downlink/pool.js writes any frame.
import { isWowRunningAsync } from '../detect.js';

export const WOW_POLL_MS = 10_000;
export const KEEPALIVE_MS = 5 * 60 * 1000;
export const REASONS = ['need-ai', 'need-login', 'problem'];

export function startBeacon({
  downlink: getDownlink,
  reason: getReason = () => null,
  detail: getDetail = () => null,
  provider: getProvider = () => null,
  version = null,
  isWowRunning = isWowRunningAsync,
  log = () => {},
  pollMs = WOW_POLL_MS,
  keepaliveMs = KEEPALIVE_MS,
  now = () => Date.now(),
  resetOnStartup = true,
} = {}) {
  let wowRunning = null; // null = not polled yet, true/false after first poll
  let lastWowDir = null;
  let lastState = null;
  let lastDetail = null;
  let lastFrameAt = 0;
  let lastError = null;
  let polling = false;
  let stopped = false;

  const emitStatus = (dl, state, detail) => {
    const provider = getProvider?.() || null;
    const ctrl = {
      kind: 'status',
      state,
      ...(detail ? { detail } : {}),
      ...(provider ? { provider } : {}),
      ...(version ? { version } : {}),
    };
    dl.sendControl(ctrl);
    lastState = state;
    lastDetail = detail || null;
    lastFrameAt = now();
    lastError = null;
  };

  const poll = async () => {
    if (stopped || polling) return;
    polling = true;
    try {
      const running = Boolean(await isWowRunning());
      if (stopped) return;
      const dl = getDownlink?.() || null;
      if (!dl || !dl.isReady()) {
        wowRunning = running;
        lastState = null;
        lastDetail = null;
        return;
      }

      if (dl.wowDir !== lastWowDir) {
        lastWowDir = dl.wowDir;
        lastState = null;
        lastDetail = null;
        lastFrameAt = 0;
      }

      if (!running) {
        const wasRunning = wowRunning === true;
        const startupClosed = wowRunning === null && resetOnStartup;
        wowRunning = false;
        lastState = null;
        lastDetail = null;
        if (wasRunning || startupClosed) {
          dl.resetPool();
        }
        return;
      }

      const justStarted = wowRunning !== true;
      wowRunning = true;
      const state = getReason() || 'ready';
      const detail = getDetail() || null;
      const changed = state !== lastState || detail !== lastDetail;
      const keepaliveDue = !lastFrameAt || (now() - lastFrameAt >= keepaliveMs);
      if (justStarted || changed || keepaliveDue) {
        emitStatus(dl, state, detail);
      }
    } catch (e) {
      if (e.message !== lastError) log(`Could not update Downlink status for the game: ${e.message}`);
      lastError = e.message;
    } finally {
      polling = false;
    }
  };

  const refresh = () => {
    if (stopped || wowRunning !== true) return;
    try {
      const dl = getDownlink?.() || null;
      if (!dl || !dl.isReady()) return;
      const state = getReason() || 'ready';
      const detail = getDetail() || null;
      if (state !== lastState || detail !== lastDetail) {
        emitStatus(dl, state, detail);
      }
    } catch (e) {
      if (e.message !== lastError) log(`Could not update Downlink status for the game: ${e.message}`);
      lastError = e.message;
    }
  };

  const onExit = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (wowRunning === true) {
      try {
        const dl = getDownlink?.() || null;
        if (dl && dl.isReady()) {
          dl.sendControl({
            kind: 'status',
            state: 'closed',
            ...(version ? { version } : {}),
          });
        }
      } catch {
        /* folder gone or exhausted */
      }
    }
  };

  const timer = setInterval(() => { poll(); }, pollMs);
  timer.unref?.();
  process.on('exit', onExit);
  poll();

  return {
    poll,
    refresh,
    noteFrameWritten() {
      lastFrameAt = now();
    },
    isWowRunning() {
      return wowRunning;
    },
    stop() {
      process.off('exit', onExit);
      onExit();
    },
  };
}
