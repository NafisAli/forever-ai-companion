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
  effort: getEffort = () => null,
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
  let lastStatus = null; // { state, detail, provider, effortKey } | null
  let lastFrameAt = 0;
  let lastError = null;
  let polling = false;
  let stopped = false;

  const syncWowDir = (dl) => {
    if (dl.wowDir === lastWowDir) return;
    lastWowDir = dl.wowDir;
    lastStatus = null;
    lastFrameAt = 0;
  };

  const readStatus = () => {
    const state = getReason() || 'ready';
    const detail = getDetail() || null;
    const provider = getProvider?.() || null;
    const effort = getEffort?.() || null;
    const effortKey = effort ? JSON.stringify(effort) : null;
    return { state, detail, provider, effort, effortKey };
  };

  const hasChanged = (s) => (
    !lastStatus
    || s.state !== lastStatus.state
    || s.detail !== lastStatus.detail
    || s.provider !== lastStatus.provider
    || s.effortKey !== lastStatus.effortKey
  );

  const emitStatus = (dl, s) => {
    const ctrl = {
      kind: 'status',
      state: s.state,
      ...(s.detail ? { detail: s.detail } : {}),
      ...(s.provider ? { provider: s.provider } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
      ...(version ? { version } : {}),
    };
    dl.sendControl(ctrl);
    lastStatus = { state: s.state, detail: s.detail, provider: s.provider, effortKey: s.effortKey };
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
        lastStatus = null;
        return;
      }

      syncWowDir(dl);

      if (!running) {
        const wasRunning = wowRunning === true;
        const startupClosed = wowRunning === null && resetOnStartup;
        wowRunning = false;
        lastStatus = null;
        if (wasRunning || startupClosed) {
          dl.resetPool();
        }
        return;
      }

      const justStarted = wowRunning !== true;
      wowRunning = true;
      const s = readStatus();
      const keepaliveDue = !lastFrameAt || (now() - lastFrameAt >= keepaliveMs);
      if (justStarted || hasChanged(s) || keepaliveDue) {
        emitStatus(dl, s);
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
      syncWowDir(dl);
      const s = readStatus();
      if (hasChanged(s)) {
        emitStatus(dl, s);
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
