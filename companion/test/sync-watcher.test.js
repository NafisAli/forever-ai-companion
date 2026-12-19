// Context Sync at the watcher (Track 9, #44; contract §2, §3, §6 in
// test/fixtures/context-sync/README.md): sync resolution before ack and queue,
// mismatch controls and loop guards, the op:"sync" short-circuit, structured
// proactive requests, manual preemption and id deduplication.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, env, wowPaths } from '../src/config.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { contextSyncToken } from '../src/context/cache.js';
import { parseRequest, startWatcher } from '../src/uplink/watcher.js';

const CHAR = 'Sharp-Forever';
const settle = () => new Promise((r) => setTimeout(r, 30));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function rig(t, { askFn, cancelTurnFn } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-sync-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(root, 'data');
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 60 });
  const dl = createDownlink({ wowDir, stateFile: path.join(root, 'state.json'), poolSize: 60 });
  const logs = [];
  const events = [];
  const asked = [];
  const cancels = [];
  const watcher = startWatcher({
    cfg: { ...DEFAULTS, wowDir, provider: 'echo', pollMs: 60000 },
    wowDir,
    downlink: dl,
    screenReader: false,
    voiceInbox: false,
    log: (m) => logs.push(m),
    onEvent: (e) => events.push(e),
    askFn: async (cfg, sys, msgs, req, opts) => {
      asked.push(req);
      if (askFn) return askFn(cfg, sys, msgs, req, opts);
      return { text: `answer ${req.id}`, model: 'test' };
    },
    cancelTurnFn: cancelTurnFn || (async (o) => { cancels.push(o); return { cancelled: true }; }),
    progressOpts: { phaseFloorMs: 0, steadyTickMs: 0 },
  });
  t.after(() => {
    watcher.stop();
    env.dataDir = prevDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const frames = () => {
    const out = [];
    for (let s = 1; s < dl.getState().nextSlot; s++) out.push(decodeSlotFont(fs.readFileSync(p.downlinkSlot(s))));
    return out;
  };
  const controls = (kind) => frames()
    .filter((f) => f.type === FRAME_TYPE.CONTROL && (!kind || f.payload.kind === kind))
    .map((f) => { const { gen, ts, ...rest } = f.payload; return rest; });
  const replies = () => frames().filter((f) => f.type === FRAME_TYPE.REPLY).map((f) => f.payload);
  const cacheFile = path.join(env.dataDir, 'context-cache.json');
  return {
    enqueue: (req) => watcher.enqueue(req),
    asked, cancels, logs, events, controls, replies, dl,
    slots: () => dl.getState().nextSlot - 1,
    savedCache: () => JSON.parse(fs.readFileSync(cacheFile, 'utf8')),
  };
}

const FULL = { character: { name: 'Sharp' }, gear: { head: 'x' }, quests: [1] };
const HASH = { character: 11, gear: 22, quests: 33 };
const req = (id, extra = {}) => ({
  v: 2, id, charKey: CHAR, question: 'q', lang: 'en', sync: '00000001', context: {}, hashes: {}, ...extra,
});
// First request after a cleared cache: everything is sent.
const full = (id, extra = {}) => req(id, { context: { ...FULL }, hashes: { ...HASH }, ...extra });
// A later request that skips `names` (already acked by the companion) and sends only localTime.
const skipping = (id, names, extra = {}) => req(id, {
  context: { localTime: 'now' },
  sync: contextSyncToken(Object.fromEntries(names.map((n) => [n, HASH[n]]))),
  ...extra,
});
const ALL = Object.keys(HASH);
const tipOf = (kind, key, extra = {}) => ({ question: '', proactive: { kind, key, ...extra } });
const seeded = async (t, opts) => {
  const r = rig(t, opts);
  await r.enqueue(full('seed'));
  return r;
};
const shape = (ctl) => ({ ...ctl, resync: typeof ctl.resync });

test('a matching sync completes the context from the cache and derives same for downstream code', async (t) => {
  const r = await seeded(t);
  await r.enqueue(skipping('m1', ['character', 'gear'], { context: { localTime: 'now', quests: [1, 2] }, hashes: { quests: 44 } }));
  const turn = r.asked.find((q) => q.id === 'm1');
  assert.deepEqual(turn.context.character, FULL.character);
  assert.deepEqual(turn.context.gear, FULL.gear);
  assert.deepEqual(turn.same, { character: 11, gear: 22 });
  assert.deepEqual(turn.context.quests, [1, 2]);
  assert.ok(r.logs.some((m) => m.includes('unchanged: character, gear')), r.logs.join('\n'));
  const ack = r.controls('ack').find((c) => c.id === 'm1');
  assert.equal(ack.delta, true);
  assert.ok(ack.ctx.length > 0, 'the ack reports the cached sections');
  assert.equal(r.controls('resync_retry').length + r.controls('resync').length, 0);
});

test('legacy same still works untouched when the request carries no sync', async (t) => {
  const r = await seeded(t);
  await r.enqueue({ v: 2, id: 'l1', charKey: CHAR, question: 'q', context: {}, same: { character: 11 } });
  assert.deepEqual(r.asked.find((q) => q.id === 'l1').context.character, FULL.character);
  assert.equal(r.controls('resync').length, 0);
});

test('a manual mismatch emits resync_retry, is not acked, queued, or marked processed', async (t) => {
  const r = await seeded(t);
  const before = r.asked.length;
  await r.enqueue(skipping('x1', ['character'], { sync: 'deadbeef' }));
  assert.equal(r.asked.length, before, 'no LLM call');
  const ctls = r.controls('resync_retry');
  assert.equal(ctls.length, 1);
  assert.deepEqual(shape(ctls[0]), { kind: 'resync_retry', id: 'x1', resync: 'number' });
  assert.ok(Math.abs(ctls[0].resync - Date.now() / 1000) < 60, 'unix seconds');
  assert.equal(r.controls('ack').filter((c) => c.id === 'x1').length, 0);
  assert.equal(r.dl.isProcessed('x1'), false);
  // The addon resends the same id with full context and resyncRetry: not deduplicated.
  await r.enqueue(full('x1', { resyncRetry: true }));
  assert.equal(r.asked.filter((q) => q.id === 'x1').length, 1);
  assert.equal(r.controls('ack').filter((c) => c.id === 'x1').length, 1);
  assert.equal(r.replies().filter((p) => p.id === 'x1').length, 1);
  assert.equal(r.controls('resync_retry').length, 1);
});

test('a mismatch persists the unsynced marks', async (t) => {
  const r = await seeded(t);
  await r.enqueue(skipping('x2', ['character'], { sync: 'deadbeef' }));
  const saved = r.savedCache()[CHAR];
  for (const name of Object.keys(HASH)) assert.equal(saved[name].synced, false, name);
});

test('a resyncRetry request never triggers another resync_retry: it answers with what it has', async (t) => {
  const r = await seeded(t);
  await r.enqueue(skipping('x3', ['character'], { sync: 'deadbeef', resyncRetry: true }));
  assert.equal(r.controls('resync_retry').length, 0);
  assert.equal(r.controls('resync').length, 0);
  assert.equal(r.asked.filter((q) => q.id === 'x3').length, 1);
  assert.ok(r.logs.some((m) => /warning/i.test(m) && m.includes('x3')), r.logs.join('\n'));
  assert.equal(r.savedCache()[CHAR].character.synced, false);
});

test('at most one resync_retry per request id, even if the Voice and Halo copies both arrive', async (t) => {
  const r = await seeded(t);
  await r.enqueue(skipping('x4', ['character'], { sync: 'deadbeef' }));
  await r.enqueue(skipping('x4', ['character'], { sync: 'deadbeef' }));
  assert.equal(r.controls('resync_retry').filter((c) => c.id === 'x4').length, 1);
  assert.equal(r.asked.filter((q) => q.id === 'x4').length, 0);
});

test('a proactive mismatch emits resync with skipped, and no reply', async (t) => {
  const r = await seeded(t);
  const before = r.slots();
  await r.enqueue(skipping('p1', ['character'], { sync: 'deadbeef', ...tipOf('level', 'level:18', { level: 18 }) }));
  const ctls = r.controls('resync');
  assert.equal(ctls.length, 1);
  assert.deepEqual(shape(ctls[0]), { kind: 'resync', resync: 'number', id: 'p1', skipped: true });
  assert.equal(r.slots() - before, 1);
  assert.equal(r.dl.isProcessed('p1'), false);
  assert.equal(r.controls('resync_retry').length, 0);
});

test('an Ambient Sync mismatch emits a plain resync', async (t) => {
  const r = await seeded(t);
  await r.enqueue(skipping('s1', ['character'], { sync: 'deadbeef', op: 'sync', question: undefined }));
  const ctls = r.controls('resync');
  assert.equal(ctls.length, 1);
  assert.deepEqual(shape(ctls[0]), { kind: 'resync', resync: 'number', id: 's1' });
  assert.equal(r.dl.isProcessed('s1'), false);
  assert.equal(r.asked.length, 1, 'only the seed turn asked');
});

test('op:"sync" stores the context, acks once and never asks the AI', async (t) => {
  const r = rig(t);
  const before = r.slots();
  const sync = { v: 2, id: 'a1', op: 'sync', charKey: CHAR, lang: 'en', sync: '00000001', context: { ...FULL }, hashes: { ...HASH } };
  await r.enqueue(sync);
  await settle();
  assert.equal(r.asked.length, 0, 'zero LLM calls');
  assert.equal(r.slots() - before, 1, 'exactly one Downlink Slot');
  assert.deepEqual(r.controls(), [{ kind: 'ack', id: 'a1', op: 'sync', tier: 'full' }]);
  assert.equal(r.replies().length, 0);
  assert.equal(r.events.filter((e) => e.type === 'question' || e.type === 'answer').length, 0);
  assert.deepEqual(r.savedCache()[CHAR].character.value, FULL.character);
  assert.equal(r.dl.isProcessed('a1'), true);
  // A repeated copy (Voice + Halo) is ignored and spends nothing.
  await r.enqueue(sync);
  assert.equal(r.slots() - before, 1);
  // The next manual turn finds the synced sections in the cache.
  await r.enqueue(skipping('after', ALL));
  assert.deepEqual(r.asked[0].context.quests, FULL.quests);
});

test('parseRequest accepts an empty question for proactive and op:"sync", and still needs one otherwise', () => {
  const raw = (o) => Buffer.from(JSON.stringify(o));
  assert.equal(parseRequest(raw({ id: 'a', question: '', proactive: { kind: 'level', key: 'level:5', level: 5 } })).proactive.kind, 'level');
  assert.equal(parseRequest(raw({ id: 'a', proactive: { kind: 'zone', key: 'zone:Westfall', zone: 'Westfall' } })).proactive.kind, 'zone');
  assert.equal(parseRequest(raw({ id: 'a', op: 'sync', sync: '00000001' })).op, 'sync');
  assert.throws(() => parseRequest(raw({ id: 'a' })));
  assert.throws(() => parseRequest(raw({ id: 'a', question: 3 })));
  const q = parseRequest(raw({ id: 'a', question: '', proactive: { kind: 'zone', key: 'zone:Westfall', zone: 'Westfall', level: 12 } })).question;
  assert.match(q, /Westfall/, 'the synthesized question reaches the turn');
});

test('an empty-question proactive request is answered with the synthesized question', async (t) => {
  const r = rig(t);
  const wire = full('t1', tipOf('dungeon', 'dungeon:Deadmines', { instance: 'The Deadmines', level: 18 }));
  await r.enqueue(parseRequest(Buffer.from(JSON.stringify(wire))));
  assert.match(r.asked[0].question, /The Deadmines/);
  assert.ok(r.logs.some((m) => m.startsWith('Question from') && m.includes('The Deadmines')), r.logs.join('\n'));
  assert.equal(r.replies()[0].ok, true);
});

test('a proactive request handed straight to the watcher also gets its question synthesized', async (t) => {
  const r = rig(t);
  await r.enqueue(full('t3', tipOf('level', 'level:18', { level: 18 })));
  assert.match(r.asked[0].question, /level 18/);
});

test('an unknown proactive kind is still dropped with a skipped reply', async (t) => {
  const r = rig(t);
  await r.enqueue(full('t2', tipOf('weather', 'w')));
  assert.equal(r.asked.length, 0);
  assert.deepEqual(r.replies().map(({ id, ok, skipped }) => ({ id, ok, skipped })), [{ id: 't2', ok: false, skipped: true }]);
});

test('a manual ask drops queued proactive turns and answers each one skipped', async (t) => {
  const gate = deferred();
  const r = rig(t, { askFn: async (cfg, sys, msgs, q) => { if (q.id === 'busy') await gate.promise; return { text: `answer ${q.id}`, model: 'test' }; } });
  const busy = r.enqueue(full('busy'));
  const tip1 = r.enqueue(full('tip1', tipOf('level', 'level:5', { level: 5 })));
  const tip2 = r.enqueue(full('tip2', tipOf('zone', 'zone:Westfall', { zone: 'Westfall' })));
  await settle();
  assert.deepEqual(r.asked.map((q) => q.id), ['busy']);
  const manual = r.enqueue(skipping('manual', ALL));
  await settle();
  const skipped = r.replies().filter((p) => p.skipped);
  assert.deepEqual(skipped.map((p) => p.id).sort(), ['tip1', 'tip2']);
  for (const p of skipped) assert.deepEqual({ ok: p.ok, text: p.text }, { ok: false, text: '' });
  gate.resolve();
  await Promise.all([busy, tip1, tip2, manual]);
  assert.deepEqual(r.asked.map((q) => q.id), ['busy', 'manual'], 'the tips never ran');
  assert.deepEqual(r.replies().filter((p) => p.id.startsWith('tip')).map((p) => p.skipped), [true, true], 'and are never answered later');
  assert.equal(r.dl.isProcessed('tip1'), true, 'a resend of a preempted tip is deduplicated');
});

test('a manual ask cancels an in-flight proactive turn, which is never answered', async (t) => {
  const never = deferred();
  const r = rig(t, {
    askFn: async (cfg, sys, msgs, q) => {
      if (q.proactive) { await never.promise; return { text: 'late tip answer', model: 'test' }; }
      return { text: `answer ${q.id}`, model: 'test' };
    },
  });
  const tip = r.enqueue(full('tipA', { ...tipOf('level', 'level:5', { level: 5 }), chat: { id: 'fn' } }));
  await settle();
  assert.deepEqual(r.asked.map((q) => q.id), ['tipA']);
  const manual = r.enqueue(skipping('man', ALL, { chat: { id: 'fn' } }));
  await settle();
  assert.deepEqual(r.cancels, [{ sessionKey: 'fn' }], 'the existing cancel path ran');
  never.resolve(); // even if the provider answers late
  await Promise.all([tip, manual]);
  const forTip = r.replies().filter((p) => p.id === 'tipA');
  assert.deepEqual(forTip.map(({ ok, text, skipped }) => ({ ok, text, skipped })), [{ ok: false, text: '', skipped: true }]);
  assert.equal(r.replies().find((p) => p.id === 'man').ok, true);
  assert.equal(r.controls('cancelled').filter((c) => c.id === 'tipA').length, 0, 'tips are skipped silently, not cancelled in the UI');
});

test('manual asks do not preempt other manual turns, and tips do not preempt each other', async (t) => {
  const gate = deferred();
  const r = rig(t, { askFn: async (cfg, sys, msgs, q) => { if (q.id === 'busy') await gate.promise; return { text: 'ok', model: 'test' }; } });
  const busy = r.enqueue(full('busy'));
  const m2 = r.enqueue(skipping('m2', ALL));
  const tip = r.enqueue(skipping('tipB', ALL, tipOf('level', 'level:5', { level: 5 })));
  const tip2 = r.enqueue(skipping('tipC', ALL, tipOf('level', 'level:6', { level: 6 })));
  await settle();
  gate.resolve();
  await Promise.all([busy, m2, tip, tip2]);
  assert.deepEqual(r.asked.map((q) => q.id), ['busy', 'm2', 'tipB', 'tipC']);
  assert.equal(r.replies().filter((p) => p.skipped).length, 0);
});

test('a proactive tip resent through the Halo with the same id is deduplicated', async (t) => {
  const r = rig(t);
  const tip = () => full('dup1', tipOf('level', 'level:5', { level: 5 }));
  await r.enqueue(tip());
  const slots = r.slots();
  await r.enqueue(tip());
  await settle();
  assert.equal(r.asked.length, 1);
  assert.equal(r.controls('ack').filter((c) => c.id === 'dup1').length, 1);
  assert.equal(r.slots(), slots, 'no slot spent on the duplicate');
});

test('a duplicate that arrives while the first copy is still queued does not run twice', async (t) => {
  const gate = deferred();
  const r = rig(t, { askFn: async (cfg, sys, msgs, q) => { if (q.id === 'busy') await gate.promise; return { text: 'ok', model: 'test' }; } });
  const busy = r.enqueue(full('busy'));
  const a = r.enqueue(skipping('dup2', ALL));
  const b = r.enqueue(skipping('dup2', ALL));
  gate.resolve();
  await Promise.all([busy, a, b]);
  assert.equal(r.asked.filter((q) => q.id === 'dup2').length, 1);
  assert.equal(r.controls('ack').filter((c) => c.id === 'dup2').length, 1);
});
