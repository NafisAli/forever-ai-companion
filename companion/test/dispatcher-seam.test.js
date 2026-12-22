// Focused seam tests for Track #91:
//  (a) startWatcher routes Uplink transports into an injected mock dispatcher
//      and respects stop() ownership.
//  (b) createTurnDispatcher uses injected memory for legacy Character Key
//      migration through submit(), isolates injected contextCache with a no-op
//      saveCache default, and rejects unknown proactive kinds before acking.
//  (c) direct cancel(id, opts) matches wire submit({ id, cancel: true, ... })
//      and duplicate req.id submissions short-circuit without waiting on queue.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, env, wowPaths } from '../src/config.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { CompanionMemory } from '../src/context/memory.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { startWatcher } from '../src/uplink/watcher.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockDownlink() {
  const processed = new Set();
  const controls = [];
  const replies = [];
  const cursors = [];
  return {
    controls,
    replies,
    cursors,
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    syncCursor: (cur) => cursors.push(cur),
    sendControl: (ctrl) => { controls.push(ctrl); return { ok: true }; },
    sendReply: (reply, opts) => { replies.push({ reply, opts }); return { ok: true }; },
    getBudgetTier: () => 'full',
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('startWatcher routes Rune Halo, Voice Uplink, screenshot, and enqueue to an injected dispatcher and does not stop it', async (t) => {
  const root = tmpDir('faic-seam-watch-');
  const wowDir = path.join(root, '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const submitted = [];
  const shotSeen = deferred();
  let dispatcherStopped = 0;
  const mockDispatcher = {
    submit: (req) => {
      submitted.push(req);
      if (req.id === 'shot-1') shotSeen.resolve(req);
      return Promise.resolve({ id: req.id, ok: true });
    },
    cancel: () => Promise.resolve({ cancelled: true }),
    stop: () => { dispatcherStopped++; },
  };

  let screenOpts = null;
  let voiceOpts = null;
  let screenStopped = 0;
  let voiceStopped = 0;

  const watcher = startWatcher({
    cfg: { ...DEFAULTS, wowDir, pollMs: 10 },
    wowDir,
    downlink: makeMockDownlink(),
    dispatcher: mockDispatcher,
    startScreenReaderFn: (opts) => { screenOpts = opts; return { stop: () => { screenStopped++; } }; },
    startVoiceInboxFn: (opts) => { voiceOpts = opts; return { stop: () => { voiceStopped++; } }; },
    log: () => {},
  });

  // 1. Direct enqueue delegates straight to dispatcher.submit.
  const direct = await watcher.enqueue({ id: 'enq-1', question: 'Direct' });
  assert.equal(direct.ok, true);
  assert.equal(submitted[0].id, 'enq-1');

  // 2. Voice Uplink payload parses and routes to dispatcher.submit.
  assert.ok(voiceOpts, 'voice inbox started');
  voiceOpts.onPayload(Buffer.from(JSON.stringify({ id: 'voice-1', question: 'From voice' }), 'utf8'));
  assert.equal(submitted[1].id, 'voice-1');
  assert.equal(submitted[1].question, 'From voice');

  // 3. Rune Halo single-frame Uplink decodes and routes to dispatcher.submit.
  assert.ok(screenOpts, 'screen reader started');
  const out = runLua(`
    local json = ns.Json.Encode({ v = 2, id = "halo-1", question = "From halo" })
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")
  `);
  const [W, H, ...cells] = out.split(',').map(Number);
  const grid = renderGrid(W, H, cells, { pitch: 6, noise: 0 });
  screenOpts.onFrame({ ...grid, seq: 1, attempt: 1 });
  assert.equal(submitted[2].id, 'halo-1');
  assert.equal(submitted[2].question, 'From halo');

  // 4. Screenshot in Screenshots/ decodes and routes on poll.
  const p = wowPaths(wowDir);
  const outShot = runLua(`
    local json = ns.Json.Encode({ v = 2, id = "shot-1", question = "From shot" })
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")
  `);
  const [Ws, Hs, ...cellsS] = outShot.split(',').map(Number);
  fs.writeFileSync(
    path.join(p.screenshots, 'WoWScrnShot_122226_120000.png'),
    encodePNG(renderGrid(Ws, Hs, cellsS, { pitch: 6, noise: 0 })),
  );
  const shotReq = await shotSeen.promise;
  assert.equal(shotReq.question, 'From shot');

  // watcher.stop() stops transports but must NOT stop a caller-injected dispatcher.
  watcher.stop();
  assert.equal(screenStopped, 1);
  assert.equal(voiceStopped, 1);
  assert.equal(dispatcherStopped, 0, 'caller-owned injected dispatcher must not be stopped by watcher.stop()');
});

test('startWatcher stops its own internally created dispatcher on stop()', (t) => {
  const root = tmpDir('faic-seam-own-');
  const wowDir = path.join(root, '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let closed = 0;
  const watcher = startWatcher({
    cfg: { ...DEFAULTS, wowDir, provider: 'echo', pollMs: 60000 },
    wowDir,
    downlink: makeMockDownlink(),
    screenReader: false,
    voiceInbox: false,
    contextCache: {},
    closeSessionsFn: () => { closed++; return Promise.resolve(); },
    log: () => {},
  });

  watcher.stop();
  assert.equal(closed, 1, 'watcher.stop() must stop a dispatcher that startWatcher constructed');
});

test('createTurnDispatcher migrates legacy Character Key with injected memory through submit() and keeps injected contextCache off disk', async (t) => {
  const root = tmpDir('faic-seam-mem-');
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(root, 'data');
  fs.mkdirSync(env.dataDir, { recursive: true });
  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const downlink = makeMockDownlink();
  const memory = new CompanionMemory({ filePath: null });
  memory._saveStore({
    memoryRev: 0,
    account: [],
    characters: {
      'Packetloss-': [{ id: 'm_1', text: 'Find Tailoring trainer', updatedAt: '2026-01-01T00:00:00Z' }],
    },
  });
  const contextCache = {
    'Packetloss-': { bank: { hash: 'h1', value: [{ name: 'Linen Cloth' }] } },
  };
  const logs = [];
  const dispatcher = createTurnDispatcher({
    cfg: { ...DEFAULTS, provider: 'echo' },
    downlink,
    system: '',
    contextCache,
    memory,
    transcripts: null,
    usageLedger: null,
    log: (m) => logs.push(m),
  });

  const req = {
    v: 2,
    id: 'k-seam-1',
    question: 'What is in my bank?',
    charKey: 'Packetloss-Protocol',
    legacyCharKey: 'Packetloss-',
    same: { bank: 'h1' },
    context: { character: { name: 'Packetloss', surname: 'Protocol', realm: '' } },
  };
  const ans = await dispatcher.submit(req);
  assert.equal(ans.ok, true);
  assert.deepEqual(req.context.bank, [{ name: 'Linen Cloth' }]);
  assert.equal(memory.list({ scope: 'character', charKey: 'Packetloss-Protocol' }).characters['Packetloss-Protocol'].length, 1);
  assert.equal(memory.list({ scope: 'character', charKey: 'Packetloss-' }).characters['Packetloss-'], undefined);
  assert.ok(logs.includes('Moved 1 memory note and 1 cached section from Packetloss- to Packetloss-Protocol.'), logs.join('\n'));
  assert.equal(
    fs.existsSync(path.join(env.dataDir, 'context-cache.json')),
    false,
    'injected contextCache without saveCache must default saveCache to a no-op',
  );
});

test('createTurnDispatcher rejects unknown proactive kinds before CONTROL(ack) and short-circuits duplicate req.id immediately', async (t) => {
  const root = tmpDir('faic-seam-dup-');
  const wowDir = path.join(root, '_forever_');
  ensurePool(wowDir, { poolSize: 20 });
  const p = wowPaths(wowDir);
  const downlink = createDownlink({ wowDir, stateFile: path.join(root, 'state.json'), poolSize: 20 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const gate = deferred();
  const asked = [];
  const dispatcher = createTurnDispatcher({
    cfg: { ...DEFAULTS, provider: 'openai' },
    downlink,
    system: '',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    askFn: async (_cfg, _sys, _msgs, req) => {
      asked.push(req.id);
      if (req.id === 'busy-1') await gate.promise;
      return { text: `ok ${req.id}`, model: 'test' };
    },
    progressOpts: { phaseFloorMs: 0, steadyTickMs: 0 },
    log: () => {},
  });

  // Unknown proactive kind: zero ack slot, single skipped REPLY slot, marked processed.
  const dropped = await dispatcher.submit({ id: 'bad-tip', question: '', proactive: { kind: 'not_a_kind' } });
  assert.equal(dropped, null);
  assert.equal(downlink.getState().nextSlot, 2, 'only one Downlink slot spent (no ack)');
  const slot1 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(1)));
  assert.equal(slot1.type, FRAME_TYPE.REPLY);
  assert.equal(slot1.payload.id, 'bad-tip');
  assert.equal(slot1.payload.skipped, true);
  assert.equal(downlink.isProcessed('bad-tip'), true);

  // Duplicate req.id while first copy is queued must resolve to null immediately without awaiting busy-1.
  const pBusy = dispatcher.submit({ id: 'busy-1', question: 'hold queue' });
  const pQueued = dispatcher.submit({ id: 'dup-q', question: 'first copy' });
  let dupResolvedBeforeGate = false;
  const dupRes = await dispatcher.submit({ id: 'dup-q', question: 'second copy' });
  dupResolvedBeforeGate = true;
  assert.equal(dupRes, null);
  assert.equal(dupResolvedBeforeGate, true);

  gate.resolve();
  await Promise.all([pBusy, pQueued]);
  assert.deepEqual(asked, ['busy-1', 'dup-q']);
});

test('direct cancel(id, opts) matches wire cancel packets for queued, active, duplicate, and unseen ids', async () => {
  const downlink = makeMockDownlink();
  const gate1 = deferred();
  const activeDirectStarted = deferred();
  const activeDirectRelease = deferred();
  const activeWireStarted = deferred();
  const activeWireRelease = deferred();
  const cancelCalls = [];
  const events = [];

  const dispatcher = createTurnDispatcher({
    cfg: { ...DEFAULTS, provider: 'claude-code' },
    downlink,
    system: '',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    askFn: async (_cfg, _sys, _msgs, req, opts) => {
      if (req.id === 'hold') {
        await gate1.promise;
        return { text: 'held done', model: 'test' };
      }
      if (req.id === 'act-direct') {
        opts.onUpdate?.({ type: 'text_delta', text: 'partial direct' });
        activeDirectStarted.resolve();
        await activeDirectRelease.promise;
        return { text: 'late', model: 'test' };
      }
      if (req.id === 'act-wire') {
        opts.onUpdate?.({ type: 'text_delta', text: 'partial wire' });
        activeWireStarted.resolve();
        await activeWireRelease.promise;
        return { text: 'late', model: 'test' };
      }
      return { text: 'ok', model: 'test' };
    },
    cancelTurnFn: async (filter) => { cancelCalls.push(filter); return { cancelled: true }; },
    progressOpts: { phaseFloorMs: 0, steadyTickMs: 0 },
    onEvent: (e) => events.push(e),
    log: () => {},
  });

  // 1. Queued cancel via direct cancel(id, opts) vs wire submit({ id, cancel: true }).
  const pHold = dispatcher.submit({ id: 'hold', question: 'first' });
  const pQDirect = dispatcher.submit({ id: 'q-direct', question: 'queued direct', chat: { id: 'c1' } });
  const pQWire = dispatcher.submit({ id: 'q-wire', question: 'queued wire', chat: { id: 'c1' } });

  const resQDirect = await dispatcher.cancel('q-direct', { chat: { id: 'c1' }, downlink: { gen: 1, nextSlot: 3 } });
  const resQWire = await dispatcher.submit({ id: 'q-wire', cancel: true, chat: { id: 'c1' }, downlink: { gen: 1, nextSlot: 4 } });
  assert.deepEqual(resQDirect, { id: 'q-direct', cancelled: true, hadPartial: false, wasQueued: true });
  assert.deepEqual(resQWire, { id: 'q-wire', cancelled: true, hadPartial: false, wasQueued: true });
  assert.deepEqual(downlink.cursors, [{ gen: 1, nextSlot: 3 }, { gen: 1, nextSlot: 4 }]);

  // Duplicate cancel returns duplicate: true for both paths.
  assert.deepEqual(await dispatcher.cancel('q-direct'), { id: 'q-direct', cancelled: true, duplicate: true });
  assert.deepEqual(await dispatcher.submit({ id: 'q-wire', cancel: true }), { id: 'q-wire', cancelled: true, duplicate: true });

  gate1.resolve();
  await Promise.all([pHold, pQDirect, pQWire]);

  // 2. Active cancel via direct cancel(id, opts) vs wire submit({ id, cancel: true }).
  const pActDirect = dispatcher.submit({ id: 'act-direct', question: 'streaming', chat: { id: 'c-act-1' } });
  await activeDirectStarted.promise;
  const resActDirect = await dispatcher.cancel('act-direct', { chatId: 'c-act-1' });
  assert.deepEqual(resActDirect, { id: 'act-direct', cancelled: true, hadPartial: true });
  activeDirectRelease.resolve();
  await pActDirect;

  const pActWire = dispatcher.submit({ id: 'act-wire', question: 'streaming', chat: { id: 'c-act-2' } });
  await activeWireStarted.promise;
  const resActWire = await dispatcher.submit({ id: 'act-wire', cancel: true, chat: { id: 'c-act-2' } });
  assert.deepEqual(resActWire, { id: 'act-wire', cancelled: true, hadPartial: true });
  activeWireRelease.resolve();
  await pActWire;
  assert.deepEqual(cancelCalls, [{ sessionKey: 'c-act-1' }, { sessionKey: 'c-act-2' }]);

  // 3. Unseen id cancel via direct cancel(id) vs wire submit({ id, cancel: true }).
  const resUnseenDirect = await dispatcher.cancel('unseen-direct');
  const resUnseenWire = await dispatcher.submit({ id: 'unseen-wire', cancel: true });
  assert.deepEqual(resUnseenDirect, { id: 'unseen-direct', cancelled: true, hadPartial: false });
  assert.deepEqual(resUnseenWire, { id: 'unseen-wire', cancelled: true, hadPartial: false });
  assert.equal(downlink.isProcessed('unseen-direct'), true);
  assert.equal(downlink.isProcessed('unseen-wire'), true);
  assert.equal(downlink.controls.filter((c) => c.kind === 'cancelled' && c.id === 'unseen-direct').length, 1);
  assert.equal(downlink.controls.filter((c) => c.kind === 'cancelled' && c.id === 'unseen-wire').length, 1);
  assert.equal(await dispatcher.submit({ id: 'unseen-direct', question: 'too late' }), null);
  assert.equal(await dispatcher.submit({ id: 'unseen-wire', question: 'too late' }), null);
});
