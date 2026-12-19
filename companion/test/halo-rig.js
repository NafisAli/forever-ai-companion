// Shared watcher rig for the Rune Halo tests (halo-watcher.test.js, halo-e2e.test.js).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, env, wowPaths } from '../src/config.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { startWatcher } from '../src/uplink/watcher.js';

// Everything a watcher test needs: a real downlink pool in a temp dir, a fake
// screen reader to push frames through, and a fake clock for the retransmit timers.
export function rig(t, { askFn } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-halo-'));
  // The watcher keeps its context cache (and the companion's other files) in env.dataDir:
  // keep it out of the real one.
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(root, 'data');
  fs.mkdirSync(env.dataDir, { recursive: true });
  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 60 });
  const dl = createDownlink({ wowDir, stateFile: path.join(root, 'state.json'), poolSize: 60 });

  let time = 1766160000000;
  const timers = new Map();
  let nextHandle = 1;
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

  let reader = null;
  const logs = [];
  const events = [];
  const asked = [];
  const ask = askFn || (async (cfg, sys, msgs, req) => { asked.push(req.id); return { text: `answer ${req.id}`, model: 'test' }; });
  const startOne = () => startWatcher({
    cfg: { ...DEFAULTS, wowDir, provider: 'echo', pollMs: 60000 },
    wowDir,
    downlink: dl,
    voiceInbox: false,
    log: (m) => logs.push(m),
    onEvent: (e) => events.push(e),
    askFn: ask,
    progressOpts: { phaseFloorMs: 0, steadyTickMs: 0 },
    startScreenReaderFn: (opts) => { reader = opts; return { stop() {} }; },
    retransmitOpts: {
      now: () => time,
      setTimer: (fn, ms) => { const h = nextHandle++; timers.set(h, { at: time + ms, fn }); return h; },
      clearTimer: (h) => { timers.delete(h); },
    },
  });
  let watcher = startOne();
  t.after(() => watcher.stop());
  assert.ok(reader, 'the watcher started the (fake) screen reader');
  // The companion app restarting (its Downlink state stays on disk). `wipeCache`: and its
  // saved context cache is gone (a reinstall, a deleted data folder).
  const restart = ({ wipeCache = false } = {}) => {
    watcher.stop();
    if (wipeCache) fs.rmSync(path.join(env.dataDir, 'context-cache.json'), { force: true });
    watcher = startOne();
  };

  let seq = 0;
  const feed = (img, { attempt = 1, seq: s = ++seq } = {}) => reader.onFrame({ ...img, seq: s, attempt });
  const downlinkFrames = () => {
    const out = [];
    for (let s = 1; s < dl.getState().nextSlot; s++) out.push(decodeSlotFont(fs.readFileSync(p.downlinkSlot(s))));
    return out;
  };
  const pickCtl = ({ gen, ts, ...rest }) => rest; // the pool adds gen/ts
  const controls = (kind) => downlinkFrames().filter((f) => f.type === FRAME_TYPE.CONTROL && (!kind || f.payload.kind === kind)).map((f) => pickCtl(f.payload));
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const invalid = () => logs.filter((m) => m.startsWith('Invalid request')).length;
  return { feed, advance, controls, downlinkFrames, settle, asked, logs, events, invalid, restart };
}
