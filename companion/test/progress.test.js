// Comprehensive tests for issue #40:
//   - companion/src/downlink/progress.js (14 cues, priority, Thought Whisper scrubbing,
//     11 closed errCodes, coalescing cadence, budget-tier gating, proactive/compaction skip)
//   - companion/src/watcher.js (enriched CONTROL(ack), streaming CONTROL(progress),
//     out-of-band cancel preemption, normalized errCode on errors & CONTROL(failed))
//   - addon Lua (DownlinkCodec NewReassembler export/import, Live.lua 1-empty-poll
//     BURST_DRAIN & activity timeouts, Uplink:SendCancel ~80-120 B, Core.lua (id, pseq)
//     monotonicity, delta/replace/FIN, 8 s cancel unlock, /reload recovery, fallback, retention, UI bridge)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, wowPaths } from '../src/config.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import {
  CUE_CODES,
  CUE_PRIORITY,
  ERR_CODES,
  MAX_CUE_ARG_CHARS,
  MAX_THOUGHT_CHARS,
  PHASE_FLOOR_MS,
  STEADY_TICK_MS,
  createTurnProgressEmitter,
  deriveAckContext,
  mapToolActivityToCue,
  normalizeErrorCode,
  pickPriorityCue,
  scrubThoughtWhisper,
} from '../src/downlink/progress.js';
import { decodeGrid } from '../src/uplink/grid.js';
import { createAssembler } from '../src/uplink/voice-inbox.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { parseRequest } from '../src/uplink/watcher.js';
import { runLua } from './helpers.js';

const tmp = (prefix = 'faic-prog-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- 1. Companion progress.js unit tests -------------------------------------

test('closed cue and error vocabularies + strict 14-code priority ordering', () => {
  assert.equal(CUE_CODES.length, 14);
  assert.equal(ERR_CODES.length, 11);

  assert.deepEqual(
    pickPriorityCue([
      { cue: 'streaming' },
      { cue: 'thinking' },
      { cue: 'storage', arg: 'Bank' },
      { cue: 'guide', arg: 'Dual Spec' },
      { cue: 'window', arg: 'Vendor' },
      { cue: 'memory_save', arg: 'Raiding' },
      { cue: 'web_search', arg: 'Drowned City' },
      { cue: 'compacting' },
    ]),
    { cue: 'compacting' },
  );

  // Unknown cue codes are ignored safely; same-tier prefers later event.
  assert.deepEqual(
    pickPriorityCue([
      { cue: 'unknown_future_cue', arg: 'x' },
      { cue: 'storage', arg: 'Bags' },
      { cue: 'recipes', arg: 'Alchemy' },
      { cue: 'thinking' },
    ]),
    { cue: 'recipes', arg: 'Alchemy' },
  );

  // deriveAckContext summarizes received/cached categories and delta turns cleanly.
  const ackFirst = deriveAckContext({
    charKey: 'Sharp-Forever',
    context: {
      character: { name: 'Sharp' },
      gear: [{ slot: 'head' }],
      inventory: [{ name: 'Hearthstone' }],
      screen: {},
      target: { name: 'Hogger' },
      linkedItems: [{ name: 'Axe' }],
      pet: { name: 'Wolf' },
    },
  });
  assert.deepEqual(ackFirst, {
    ctx: ['character', 'gear', 'bags', 'target', 'linked', 'pet'],
    delta: false,
  });
  const ackDelta = deriveAckContext(
    {
      charKey: 'Sharp-Forever',
      same: { character: 'h1', quests: 'h2' },
      context: { position: { zone: 'Elwynn' }, screen: { merchant: { items: [] } } },
    },
    { 'Sharp-Forever': { character: { hash: 'h1', value: { name: 'Sharp' } }, quests: { hash: 'h2', value: [] } } },
  );
  assert.deepEqual(ackDelta, {
    ctx: ['character', 'position', 'screen'],
    delta: true,
  });

  // Verify strict tier inequalities from ADR-0012.
  assert.ok(CUE_PRIORITY.compacting > CUE_PRIORITY.web_search);
  assert.equal(CUE_PRIORITY.web_search, CUE_PRIORITY.web_read);
  assert.ok(CUE_PRIORITY.web_read > CUE_PRIORITY.memory_save);
  assert.equal(CUE_PRIORITY.memory_save, CUE_PRIORITY.memory_forget);
  assert.ok(CUE_PRIORITY.memory_forget > CUE_PRIORITY.window);
  assert.ok(CUE_PRIORITY.window > CUE_PRIORITY.storage);
  assert.equal(CUE_PRIORITY.storage, CUE_PRIORITY.memory_read);
  assert.ok(CUE_PRIORITY.memory_read > CUE_PRIORITY.thinking);
  assert.ok(CUE_PRIORITY.thinking > CUE_PRIORITY.streaming);
});

test('mapToolActivityToCue maps WoW MCP, memory, and web tools cleanly with <= 48 char args', () => {
  const longQuery = 'Very long blacksmithing schematics query for elemental sharpening stone in Molten Core';

  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { section: 'bank', query: 'Fire Protection' } }),
    { cue: 'storage', arg: 'Fire Protection', source: 'Bank' },
  );

  const rec = mapToolActivityToCue({ name: 'forever_ai_companion_wow:get_recipes', rawInput: { profession: longQuery } });
  assert.equal(rec.cue, 'recipes');
  assert.ok(rec.arg.length <= MAX_CUE_ARG_CHARS);
  assert.ok(rec.arg.endsWith('…'));

  assert.deepEqual(
    mapToolActivityToCue({ name: 'get_abilities', rawInput: { section: 'actionBars', query: 'Frostbolt' } }),
    { cue: 'abilities', arg: 'Frostbolt', source: 'Action bars' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'get_world_state', rawInput: { section: 'reputations', faction: 'Timbermaw Hold' } }),
    { cue: 'world', arg: 'Timbermaw Hold', source: 'Reputations' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'get_open_window', rawInput: { window: 'Merchant' } }),
    { cue: 'window', arg: 'Merchant', source: 'Open window: Merchant' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'search_forever_guide', rawInput: { query: 'Dual Spec' } }),
    { cue: 'guide', arg: 'Dual Spec', source: 'Forever Almanac: Dual Spec' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'get_memories', rawInput: { category: 'goal' } }),
    { cue: 'memory_read', arg: 'goal', source: 'Companion notes' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'save_memory', rawInput: { category: 'farming', note: 'Need Righteous Orb' } }),
    { cue: 'memory_save', arg: 'farming', source: 'Noted: Need Righteous Orb' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'forget_memory', rawInput: { reason: 'Already completed' } }),
    { cue: 'memory_forget', arg: 'Already completed', source: 'Forgot: Already completed' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'WebSearch', kind: 'search', rawInput: { query: 'The Drowned City drops' } }),
    { cue: 'web_search', arg: 'The Drowned City drops', source: 'Web: The Drowned City drops' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'WebFetch', kind: 'fetch', rawInput: { url: 'https://www.wowhead.com/forever/guide/drowned-city' } }),
    { cue: 'web_read', arg: 'wowhead.com', source: 'Web: wowhead.com' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ title: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { section: 'bank' } }),
    { cue: 'storage', source: 'Bank' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { scope: 'bank' } }),
    { cue: 'storage', source: 'Bank' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { scope: 'gear' } }),
    { cue: 'storage', source: 'Equipped gear' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_abilities', rawInput: { scope: 'actionBars' } }),
    { cue: 'abilities', arg: 'actionBars', source: 'Action bars' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_world_state', rawInput: { scope: 'quests' } }),
    { cue: 'world', arg: 'quests', source: 'Quest log' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ name: 'mcp__forever_ai_companion_wow__get_open_window', rawInput: { window: 'all' } }),
    { cue: 'window', source: 'Open game window' },
  );
  assert.deepEqual(
    mapToolActivityToCue({ title: 'WebFetch: https://wowhead.com/forever/drowned-city' }),
    { cue: 'web_read', arg: 'wowhead.com', source: 'Web: wowhead.com' },
  );
  assert.equal(mapToolActivityToCue({ name: 'bash', kind: 'execute' }), null);
});

test('scrubThoughtWhisper enforces ADR-0012 scrubbing, drops pure-meta chunks, and caps at <= 160 chars', () => {
  // Pure-meta chunks silently drop to null.
  assert.equal(scrubThoughtWhisper('The user is asking about their bank items.'), null);
  assert.equal(scrubThoughtWhisper('Let me call `get_storage` with {"section":"bank"} to check.'), null);
  assert.equal(scrubThoughtWhisper('According to my system prompt, I should check the JSON payload first.'), null);
  assert.equal(scrubThoughtWhisper('```json\n{"bank": [1, 2, 3]}\n```\nSee C:\\Users\\test\\context-cache.json and https://example.com/a'), null);

  // Mixed chunk drops meta sentences, strips paths/URLs/code/tool names, keeps genuine reasoning.
  const mixed = [
    'The user is asking about fire resistance.',
    'Let me call forever_ai_companion_wow `get_storage` on C:\\WoW\\cache.json.',
    'Wait—their shield has no fire resist and their helm durability is low before Molten Core.',
    'Check https://wowhead.com/forever/guide/mc for details.',
  ].join(' ');
  const scrubbed = scrubThoughtWhisper(mixed);
  assert.ok(scrubbed);
  assert.match(scrubbed, /shield has no fire resist/i);
  assert.doesNotMatch(scrubbed, /The user is asking|get_storage|forever_ai_companion_wow|C:\\|https?:|cache\.json/i);

  // Long thought truncates cleanly on word boundary <= 160 chars.
  const longThought = 'Their main hand weapon skill is lagging twenty points behind their current level cap so glancing blows will cost serious damage inside Blackrock Depths tonight and beyond.';
  const capped = scrubThoughtWhisper(longThought);
  assert.ok(capped.length <= MAX_THOUGHT_CHARS);
  assert.ok(capped.endsWith('…'));
});

test('normalizeErrorCode maps all 11 closed ERR_CODES cleanly without stack traces', () => {
  const cases = [
    [Object.assign(new Error('429 Too Many Requests\n    at fetch (C:\\src\\a.js:10:2)'), { status: 429 }), 'rate_limit'],
    [Object.assign(new Error('QUOTA_EXHAUSTED for this plan'), { isQuotaError: true }), 'quota'],
    [Object.assign(new Error('HTTP 401 unauthorized'), { status: 401 }), 'auth'],
    [Object.assign(new Error('The model is overloaded'), { status: 503 }), 'overloaded'],
    [Object.assign(new Error('The AI declined to answer that question.'), { stopReason: 'refusal' }), 'refused'],
    [Object.assign(new Error('agy took too long to answer.'), { code: 'ACP_TIMEOUT' }), 'timeout'],
    [Object.assign(new Error('Could not read strip'), { name: 'GridUnreadableError' }), 'unreadable'],
    [Object.assign(new Error('Request too large'), { code: 'TOO_BIG' }), 'too_big'],
    [Object.assign(new Error('A send is already in progress'), { code: 'BUSY_SENDING' }), 'busy_sending'],
    [Object.assign(new Error('All 10,000 message slots exhausted'), { code: 'SLOTS_EXHAUSTED' }), 'slots_exhausted'],
    [new Error('Unexpected socket boom\n    at C:\\app\\main.js:99:1'), 'unknown'],
  ];
  for (const [inputErr, expectedCode] of cases) {
    const out = normalizeErrorCode(inputErr);
    assert.equal(out.errCode, expectedCode);
    assert.ok(ERR_CODES.includes(out.errCode));
    if (out.detail) {
      assert.doesNotMatch(out.detail, /\s+at\s+\S+/);
      assert.doesNotMatch(out.detail, /C:\\/);
      assert.ok(out.detail.length <= 120);
    }
  }
});

test('TurnProgressEmitter enforces 0.75 s phase floor / 1.75 s steady tick, budget tiers, thoughts opt-out, and proactive/compaction skip', () => {
  let clock = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  let tier = 'full';
  const sent = [];

  const emitter = createTurnProgressEmitter({
    id: 'turn-1',
    downlink: {
      getBudgetTier: () => tier,
      sendControl: (ctrl) => { sent.push(ctrl); return { ok: true }; },
    },
    req: { prefs: { thoughts: true } },
    now: () => clock,
    setTimer: (fn, ms) => {
      const tid = nextTimerId++;
      timers.set(tid, { at: clock + ms, fn });
      return tid;
    },
    clearTimer: (tid) => timers.delete(tid),
  });

  const advance = (ms) => {
    clock += ms;
    for (const [tid, t] of [...timers.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= clock) {
        timers.delete(tid);
        t.fn();
      }
    }
  };

  // First thought emits immediately (t=1000).
  emitter.onUpdate({ type: 'thought_delta', text: 'Checking frost resistance gear before Naxxramas.' });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    kind: 'progress',
    id: 'turn-1',
    pseq: 1,
    cue: 'thinking',
    thought: 'Checking frost resistance gear before Naxxramas.',
  });

  // Phase change within 750 ms floor queues instead of emitting immediately.
  clock += 200; // 1200
  emitter.onUpdate({ type: 'tool_activity', name: 'get_storage', rawInput: { section: 'bank', query: 'Frost' } });
  emitter.onUpdate({ type: 'tool_activity', name: 'WebSearch', kind: 'search', rawInput: { query: 'Sapphiron Frost' } });
  assert.equal(sent.length, 1, 'coalesced under 0.75 s phase floor');

  // At 1000 + 750 = 1750 ms, coalesced priority cue (web_search > storage) + both sources emit!
  advance(PHASE_FLOOR_MS - 200);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].pseq, 2);
  assert.equal(sent[1].cue, 'web_search');
  assert.equal(sent[1].arg, 'Sapphiron Frost');
  assert.deepEqual(sent[1].sources, ['Bank', 'Web: Sapphiron Frost']);

  // Text streaming starts: 1750 + 750 = 2500 (phase change from web_search -> streaming).
  clock += 100; // 1850
  emitter.onUpdate({ type: 'text_delta', text: 'Grab ' });
  assert.equal(sent.length, 2);
  advance(PHASE_FLOOR_MS - 100); // 2500
  assert.equal(sent.length, 3);
  assert.equal(sent[2].cue, 'streaming');
  assert.equal(sent[2].delta, 'Grab ');
  assert.equal(sent[2].thought, undefined, 'thought hidden once streaming starts');

  // Steady-state streaming deltas coalesce on 1.75 s tick (not 0.75 s).
  clock += 500; // 3000
  emitter.onUpdate({ type: 'text_delta', text: 'two frost ' });
  clock += 500; // 3500 (1.0 s since 2500 < 1.75 s)
  emitter.onUpdate({ type: 'text_delta', text: 'rings.' });
  assert.equal(sent.length, 3, 'steady deltas wait for 1.75 s tick');
  advance(STEADY_TICK_MS - 1000); // 4250
  assert.equal(sent.length, 4);
  assert.equal(sent[3].delta, 'two frost rings.');

  // ACP v2 rewrite sends `replace` cleanly.
  clock += STEADY_TICK_MS;
  emitter.onUpdate({ type: 'text_replace', text: 'Wear two Frost Resist rings.' });
  assert.equal(sent.length, 5);
  assert.equal(sent[4].replace, 'Wear two Frost Resist rings.');

  // Budget tier = phase-only suppresses steady-tick deltas & thoughts, allows phase change.
  tier = 'phase-only';
  clock += STEADY_TICK_MS;
  emitter.onUpdate({ type: 'text_delta', text: ' More text.' });
  assert.equal(sent.length, 5, 'phase-only drops steady-tick delta');
  emitter.onUpdate({ type: 'compaction_update', status: 'started' });
  assert.equal(sent.length, 6);
  assert.equal(sent[5].cue, 'compacting');
  assert.equal(sent[5].delta, undefined);

  // Budget tier = final-only suppresses all CONTROL(progress) frames.
  tier = 'final-only';
  clock += STEADY_TICK_MS;
  emitter.onUpdate({ type: 'tool_activity', name: 'search_forever_guide', rawInput: { query: 'Naxx' } });
  assert.equal(sent.length, 6);

  // finish() closes emitter; later updates emit nothing.
  const summary = emitter.finish();
  assert.equal(summary.pseq, 6);
  assert.equal(summary.hadPartial, true);
  tier = 'full';
  emitter.onUpdate({ type: 'text_delta', text: 'late' });
  assert.equal(sent.length, 6);

  // req.prefs.thoughts = false suppresses thought upstream; proactive & background compaction skip all emissions.
  const noThoughtSent = [];
  const noThought = createTurnProgressEmitter({
    id: 'turn-no-thought',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { noThoughtSent.push(c); return { ok: true }; } },
    req: { prefs: { thoughts: false } },
  });
  noThought.onUpdate({ type: 'thought_delta', text: 'Secret armor calculation.' });
  assert.equal(noThoughtSent.length, 1);
  assert.equal(noThoughtSent[0].cue, 'thinking');
  assert.equal(noThoughtSent[0].thought, undefined, 'thoughts=false strictly omits thought upstream');
  noThought.finish();

  const proactiveSent = [];
  const proactiveEmitter = createTurnProgressEmitter({
    id: 'tip-1',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { proactiveSent.push(c); return { ok: true }; } },
    req: { proactive: { kind: 'level', key: 'level:12' } },
  });
  proactiveEmitter.onUpdate({ type: 'thought_delta', text: 'Level 12 tip.' });
  proactiveEmitter.onUpdate({ type: 'text_delta', text: 'Tip text' });
  assert.equal(proactiveSent.length, 0);

  // Suppression is per turn: a manual follow-up in the very same Field Notes chat streams normally (contract §6).
  const fnChat = { id: 'field-notes-Sharp', title: 'Field Notes' };
  const fnTipSent = [];
  const fnTip = createTurnProgressEmitter({
    id: 'fn-tip',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { fnTipSent.push(c); return { ok: true }; } },
    req: { chat: fnChat, proactive: { kind: 'zone', key: 'zone:Westfall' } },
  });
  fnTip.onUpdate({ type: 'text_delta', text: 'Tip text' });
  assert.equal(fnTipSent.length, 0);
  const fnManualSent = [];
  const fnManual = createTurnProgressEmitter({
    id: 'fn-manual',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { fnManualSent.push(c); return { ok: true }; } },
    req: { chat: fnChat },
  });
  fnManual.onUpdate({ type: 'text_delta', text: 'Follow-up text' });
  assert.equal(fnManualSent.length, 1);
  assert.equal(fnManualSent[0].cue, 'streaming');

  const bgCompSent = [];
  const bgComp = createTurnProgressEmitter({
    id: 'turn-bg',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { bgCompSent.push(c); return { ok: true }; } },
    req: {},
  });
  bgComp.onUpdate({ type: 'compaction_update', status: 'started', background: true });
  assert.equal(bgCompSent.length, 0);

  // Completed tool_activity after text streaming starts records its source without clobbering streaming cue.
  let postClock = 1000;
  const postSent = [];
  const postEmitter = createTurnProgressEmitter({
    id: 'turn-post-tool',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { postSent.push(c); return { ok: true }; } },
    now: () => postClock,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  postEmitter.onUpdate({ type: 'text_delta', text: 'Answer started.' });
  postClock += STEADY_TICK_MS;
  postEmitter.onUpdate({ type: 'tool_activity', status: 'completed', name: 'search_forever_guide', rawInput: { query: 'Naxx' } });
  const postSummary = postEmitter.finish();
  assert.equal(postSent.length, 1);
  assert.equal(postSent[0].cue, 'streaming');
  assert.deepEqual(postSummary.sources, ['Forever Almanac: Naxx']);
});

// --- 2. Companion watcher.js cancel preemption & progress integration -------

test('turn dispatcher streams CONTROL(progress), emits errCode on errors, and preempts queued & active turns on cancel', async (t) => {
  const root = tmp('faic-watch-prog-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 30 });

  // parseRequest accepts cancel packets without question.
  const parsedCancel = parseRequest(Buffer.from(JSON.stringify({ id: 'c1', cancel: true }), 'utf8'));
  assert.equal(parsedCancel.id, 'c1');
  assert.equal(parsedCancel.cancel, true);

  const dl = createDownlink({ wowDir, stateFile, poolSize: 30 });
  const cancelCalls = [];
  let releaseTurn1;
  let resolveTurn3;
  const events = [];
  let markTurn3Streaming;
  const turn3Streaming = new Promise((r) => { markTurn3Streaming = r; });

  const askFn = async (cfg, sys, msgs, req, opts) => {
    if (req.id === 'q1') {
      opts.onUpdate?.({ type: 'thought_delta', text: 'Inspecting your frost gear durability.' });
      opts.onUpdate?.({ type: 'text_delta', text: 'Partial answer...' });
      await new Promise((r) => { releaseTurn1 = r; });
      return { text: 'Full final answer.', model: 'test-model' };
    }
    if (req.id === 'q2') {
      throw new Error('should never execute cancelled queued turn');
    }
    if (req.id === 'q3') {
      opts.onUpdate?.({ type: 'text_delta', text: 'Streaming before stop.' });
      markTurn3Streaming();
      await new Promise((r) => { resolveTurn3 = r; });
      return { text: 'Late completion should be ignored', model: 'test-model' };
    }
    if (req.id === 'q4') {
      const e = new Error('Quota exceeded');
      e.isQuotaError = true;
      throw e;
    }
    return { text: 'ok', model: 'test-model' };
  };

  const cfg = { ...DEFAULTS, wowDir, provider: 'claude-code' };
  const dispatcher = createTurnDispatcher({
    cfg,
    downlink: dl,
    contextCache: {},
    log: () => {},
    onEvent: (ev) => events.push(ev),
    askFn,
    cancelTurnFn: async (filter) => {
      cancelCalls.push(filter);
      return { cancelled: true, recycled: false };
    },
    progressOpts: { phaseFloorMs: 0, steadyTickMs: 0 },
  });
  t.after(() => dispatcher.stop());

  // Submit q1 (starts) and q2 (queued). Cancel q2 ahead of serial queue!
  const p1 = dispatcher.submit({
    id: 'q1',
    question: 'Check frost gear',
    chat: { id: 'chat-a', title: 'Frost' },
    context: { character: { name: 'Sharp' }, gear: [{ slot: 'head' }] },
  });
  const p2 = dispatcher.submit({
    id: 'q2',
    question: 'Queued question',
    chat: { id: 'chat-a', title: 'Frost' },
  });

  // Cancel queued q2 synchronously while q1 is active.
  const c2 = await dispatcher.submit({ id: 'q2', cancel: true, chat: { id: 'chat-a' } });
  assert.equal(c2.cancelled, true);
  assert.equal(c2.wasQueued, true);

  // Release q1 so q1 completes and q2 is skipped.
  releaseTurn1();
  await Promise.all([p1, p2]);

  // Now start q3 (active), wait until it streams partial text, then cancel it out-of-band!
  const p3 = dispatcher.submit({ id: 'q3', question: 'Slow turn', chat: { id: 'chat-b' } });
  await turn3Streaming;
  const c3 = await dispatcher.submit({ id: 'q3', cancel: true, chat: { id: 'chat-b' } });
  assert.equal(c3.cancelled, true);
  assert.equal(c3.hadPartial, true);
  assert.equal(cancelCalls.length, 1);
  assert.deepEqual(cancelCalls[0], { sessionKey: 'chat-b' });
  await p3;
  // Late completion of aborted non-ACP askFn must not emit a REPLY!
  resolveTurn3();
  await new Promise((r) => setImmediate(r));

  // Submit q4 which throws quota error -> structured errCode: 'quota' on REPLY.
  await dispatcher.submit({ id: 'q4', question: 'Quota fail', chat: { id: 'chat-c' } });

  const frames = [];
  for (let s = 1; s < dl.getState().nextSlot; s++) {
    frames.push(decodeSlotFont(fs.readFileSync(p.downlinkSlot(s))));
  }

  assert.ok(frames.some((f) => f.type === FRAME_TYPE.CONTROL && f.payload.kind === 'ack' && f.payload.id === 'q1' && f.payload.acp === true));
  assert.ok(frames.some((f) => f.type === FRAME_TYPE.CONTROL && f.payload.kind === 'progress' && f.payload.id === 'q1' && f.payload.delta === 'Partial answer...'));
  assert.ok(frames.some((f) => f.type === FRAME_TYPE.REPLY && f.payload.id === 'q1' && f.payload.text === 'Full final answer.'));
  assert.ok(frames.some((f) => f.type === FRAME_TYPE.CONTROL && f.payload.kind === 'cancelled' && f.payload.id === 'q2' && f.payload.hadPartial === false));
  assert.ok(!frames.some((f) => f.type === FRAME_TYPE.REPLY && f.payload.id === 'q2'), 'queued cancelled turn must never run');
  assert.ok(frames.some((f) => f.type === FRAME_TYPE.CONTROL && f.payload.kind === 'cancelled' && f.payload.id === 'q3' && f.payload.hadPartial === true));
  assert.ok(!frames.some((f) => f.type === FRAME_TYPE.REPLY && f.payload.id === 'q3'), 'late completion after cancel must never send REPLY');
  const q4Reply = frames.find((f) => f.type === FRAME_TYPE.REPLY && f.payload.id === 'q4');
  assert.equal(q4Reply.payload.ok, false);
  assert.equal(q4Reply.payload.errCode, 'quota');
});

// --- 3. Fengari Lua tests ----------------------------------------------------

const LUA_FILES = [
  'core/Locale.lua', 'core/Json.lua', 'core/Collect.lua', 'transport/RuneHalo.lua', 'transport/Uplink.lua', 'transport/Voice.lua',
  'transport/DownlinkCodec.lua', 'transport/Live.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua', 'ui/Theme.lua', 'ui/Window.lua', 'core/Core.lua',
];

const LUA_HARNESS = `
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
      if k == "GetStringHeight" then return function() return 14 end end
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
  WorldFrame = newRegion("Frame"); WorldFrame.h = 768
  UIParent = newRegion("Frame"); UIParent.h = 768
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
  TIMERS = {}
  C_Timer = {
    After = function(delay, fn) TIMERS[#TIMERS + 1] = { at = NOW + delay, delay = delay, fn = fn } end,
    NewTicker = function() end,
  }
  function ADVANCE(dt)
    local target = NOW + dt
    while true do
      local bestIdx, bestAt = nil, nil
      for i, t in ipairs(TIMERS) do
        if t.at <= target + 1e-9 and (not bestAt or t.at < bestAt) then bestIdx, bestAt = i, t.at end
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

test('Lua (id, pseq) ordering, delta/replace/FIN, cue hiding, unknown cue/errCode fallback, and UI bridge', () => {
  const out = runLua(`
    ns.db = {}
    ns.Chats:Init()
    ns.Personas:Set("fizzi")
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb) cb({ status = "empty" }) end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })
    ns.Live:Init()
    ns.UI:Show()

    local chat = ns.Chats:Current()
    local e = { id = "q-stream", question = "Where next?", status = "pending", phase = "sending", pseq = 0, t = EPOCH }
    ns.Chats:AddMessage(chat, e)

    -- 1. CONTROL(ack) enriches ctx & delta.
    ns.Live:DispatchFrame({
      type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "ack", gen = 1, ts = EPOCH, id = "q-stream", ctx = { "character", "gear" }, delta = true, acp = true },
    })
    local afterAck = e.phase .. ":" .. tostring(e.delta) .. ":" .. table.concat(e.ctx, ",")

    -- 2. Unknown cue falls back gracefully to Personas:ThinkingText; known cue + thought renders cleanly.
    ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 1, cue = "future_cue", thought = "Checking Frost gear." })
    local unknownCueText = ns.UI.FormatPendingText(e, 0)
    ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 2, cue = "web_search", arg = "Drowned City", sources = { "Bank", "Web: Drowned City" }, thought = "Looking up dungeon." })
    local activeCueText = ns.UI.FormatPendingText(e, 2)

    -- 3. Stale/out-of-order pseq <= 2 is ignored!
    local ignoredStale = tostring(ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 2, cue = "thinking", delta = "STALE" }))
    local ignoredOlder = tostring(ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 1, delta = "OLDER" }))

    -- 4. Delta append hides active cue once partial is non-empty; replace overwrites cleanly.
    ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 3, cue = "streaming", delta = "Head to " })
    ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 4, cue = "streaming", delta = "Tanaris." })
    local afterDelta = tostring(e.cue) .. "|" .. tostring(e.partial) .. "|" .. tostring(ns.UI.bubbles[2].pending)
    ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 5, cue = "streaming", replace = "Head to Feralas instead." })
    local afterReplace = tostring(e.partial)

    -- 5. Authoritative final REPLY supersedes partial, keeps sources and the thought trail under the default "all" retention.
    ns.Core:ApplyReply({ id = "q-stream", ok = true, text = "Go to Dire Maul in Feralas." })
    local afterFin = e.status .. "|" .. e.answer .. "|" .. tostring(e.partial) .. "|" .. table.concat(e.sources or {}, ",") .. "|" .. tostring(e.thought)
    local lateProgress = tostring(ns.Core:ApplyControl({ kind = "progress", id = "q-stream", pseq = 6, delta = "LATE" }))

    -- 5b. UTF-8 safe 48-char cueArg and 160-char thought preservation (no mid-codepoint slicing on trailing ellipsis).
    local eUtf8 = { id = "q-utf8", question = "Utf8?", status = "pending", pseq = 0, t = EPOCH }
    ns.Chats:AddMessage(chat, eUtf8)
    local arg48 = string.rep("a", 47) .. "…"
    local thought160 = string.rep("b", 159) .. "…"
    ns.Core:ApplyControl({ kind = "progress", id = "q-utf8", pseq = 1, cue = "guide", arg = arg48, thought = thought160 })
    local utf8Kept = tostring(eUtf8.cueArg == arg48) .. ":" .. tostring(eUtf8.thought == thought160)

    -- 6. Unknown errCode falls back gracefully to unknown two-tier copy in UI; known errCode renders two-tier copy.
    local eErr = { id = "q-err", question = "Fail?", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, eErr)
    ns.Core:ApplyReply({ id = "q-err", ok = false, errCode = "future_error_code", text = "Error: boom" })
    local eQuota = { id = "q-quota", question = "Quota?", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, eQuota)
    ns.Core:ApplyReply({ id = "q-quota", ok = false, errCode = "quota", text = "Error: quota" })
    ns.UI:Refresh()
    local errBubble = ns.UI.bubbles[6].text.textValue or ""
    local quotaBubble = ns.UI.bubbles[8].text.textValue or ""
    local b2 = ns.UI.bubbles[2]
    local drawerBefore = tostring(b2.drawer.shown) .. ":" .. tostring(b2.drawerText.shown) .. ":" .. tostring(b2.drawer.label.textValue)
    b2.drawer.scripts.OnClick(b2.drawer)
    local b2Open = ns.UI.bubbles[2]
    local doneConsulted = drawerBefore .. ":" .. tostring(b2Open.drawerText.shown) .. ":" .. tostring(b2Open.drawerText.textValue or "")

    RESULT = table.concat({ afterAck, unknownCueText, activeCueText, ignoredStale, ignoredOlder, afterDelta, afterReplace, afterFin, lateProgress, utf8Kept, errBubble, quotaBubble, doneConsulted }, "#")
  `, {}, LUA_FILES, LUA_HARNESS);

  const [afterAck, unknownCueText, activeCueText, ignoredStale, ignoredOlder, afterDelta, afterReplace, afterFin, lateProgress, utf8Kept, errBubble, quotaBubble, doneConsulted] = out.split('#');
  assert.equal(afterAck, 'queued:true:character,gear');
  assert.match(unknownCueText, /Tuning the transmitter\.[\s\S]*Checking Frost gear\./);
  assert.match(activeCueText, /Checking dispatches on Drowned City\.\.\.[\s\S]*Looking up dungeon\./);
  assert.equal(ignoredStale, 'false');
  assert.equal(ignoredOlder, 'false');
  assert.equal(afterDelta, 'nil|Head to Tanaris.|false');
  assert.equal(afterReplace, 'Head to Feralas instead.');
  assert.equal(afterFin, 'done|Go to Dire Maul in Feralas.|nil|Bank,Web: Drowned City|Looking up dungeon.');
  assert.equal(lateProgress, 'false');
  assert.equal(utf8Kept, 'true:true');
  assert.match(errBubble, /Kaboom! Something sparked inside the communicator\./);
  assert.match(quotaBubble, /workshop meter just clicked empty[\s\S]*AI plan or credit limit is exhausted/i);
  assert.match(doneConsulted, /^true:false:Consulted \(2\):true:- Bank\n- Web: Drowned City$/);
});

test('Thought Trail: ApplyProgress keeps the newest 8 scrubbed thoughts, skips repeats, and honours the whisper toggle and retention', () => {
  const out = runLua(`
    ns.db = {}
    ns.Chats:Init()
    local chat = ns.Chats:Current()
    local function newEntry(id)
      local e = { id = id, question = "q", status = "pending", pseq = 0, t = EPOCH }
      ns.Chats:AddMessage(chat, e)
      return e
    end
    local unset = ns.Core:RetentionMode()

    local e = newEntry("q-trail")
    local seq = 0
    local function think(text)
      seq = seq + 1
      ns.Core:ApplyControl({ kind = "progress", id = "q-trail", pseq = seq, cue = "thinking", thought = text })
    end
    think("one"); think("one"); think("two"); think("one")
    local dedupe = table.concat(e.thoughts, ",")
    for i = 3, 12 do think("t" .. i) end
    local capped = #e.thoughts .. ":" .. e.thoughts[1] .. ":" .. e.thoughts[8]
    think(string.rep("x", 300))
    local longLen = #(e.thoughts[#e.thoughts]:gsub("[\\128-\\191]", ""))

    ns.Core:SetThoughtsEnabled(false)
    local off = newEntry("q-off")
    ns.Core:ApplyControl({ kind = "progress", id = "q-off", pseq = 1, cue = "thinking", thought = "hidden" })
    local offThoughts = tostring(off.thoughts)
    ns.Core:SetThoughtsEnabled(true)

    local function retained(mode)
      ns.Core:SetRetentionMode(mode)
      local m = newEntry("q-r-" .. mode)
      m.thoughts = { "a", "b" }; m.thoughtsOpen = true
      ns.Core:ApplyRetention(m)
      return tostring(m.thoughts and #m.thoughts or 0) .. "," .. tostring(m.thoughtsOpen)
    end
    RESULT = table.concat({ unset, dedupe, capped, longLen, offThoughts, retained("minimal"), retained("sources"), retained("all") }, "#")
  `, {}, LUA_FILES, LUA_HARNESS);
  const [unset, dedupe, capped, longLen, offThoughts, rMin, rSrc, rAll] = out.split('#');
  assert.equal(unset, 'all');
  assert.equal(dedupe, 'one,two,one');
  assert.equal(capped, '8:t5:t12');
  assert.equal(longLen, '160', 'long thought is capped at exactly 160 chars');
  assert.equal(offThoughts, 'nil');
  assert.equal(rMin, '0,nil');
  assert.equal(rSrc, '0,nil');
  assert.equal(rAll, '2,true');
});

test('Thought Trail: a done reply lays out a collapsed Thoughts drawer that toggles; none without thoughts; THOUGHTS_HEADER formats', () => {
  const out = runLua(`
    ns.db = {}
    ns.Chats:Init()
    ns.Core:SetRetentionMode("all")
    ns.Personas:Set("fizzi")
    ns.UI:Show()
    local chat = ns.Chats:Current()
    local a = { id = "q-a", question = "q?", status = "done", answer = "A", sources = { "Bank" }, thoughts = { "Checking bags.", "Comparing gear.", "|cffff0000x|r" }, t = EPOCH }
    local b = { id = "q-b", question = "q2?", status = "done", answer = "B", t = EPOCH }
    ns.Chats:AddMessage(chat, a)
    ns.Chats:AddMessage(chat, b)
    local cardH = {}
    local origPlace = ns.Window.PlaceCard
    ns.Window.PlaceCard = function(self, i, y, opts)
      local h = origPlace(self, i, y, opts)
      cardH[i] = h
      return h
    end
    ns.UI:Refresh()
    local ba = ns.UI.bubbles[2]
    local bb = ns.UI.bubbles[4]
    local hClosed = cardH[2]
    local before = tostring(ba.tDrawer.shown) .. ":" .. tostring(ba.tDrawerText.shown) .. ":" .. tostring(ba.tDrawer.label.textValue)
    local consulted = tostring(ba.drawer.shown) .. ":" .. tostring(ba.drawer.label.textValue)
    ba.tDrawer.scripts.OnClick(ba.tDrawer)
    ba.drawer.scripts.OnClick(ba.drawer)
    local after = ns.UI.bubbles[2]
    local hBoth = cardH[2]
    local growth = tostring(hBoth > hClosed + 30)
    local c = { id = "q-c", question = "q3?", status = "cancelled", answer = "part", cancelFooter = "Stopped.", thoughts = { "x1" }, t = EPOCH }
    ns.Chats:AddMessage(chat, c)
    ns.UI:Refresh()
    local cancelledDrawer = tostring(ns.UI.bubbles[6].tDrawer.shown) .. ":" .. tostring(ns.UI.bubbles[6].tDrawer.label.textValue)
    local opened = tostring(after.tDrawerText.shown) .. ":" .. tostring(after.tDrawerText.textValue)
    local noWhisper = tostring(after.whisper.shown)
    local none = tostring(bb.tDrawer.shown)
    ns.Core:SetThoughtsEnabled(false)
    ns.UI:Refresh()
    local toggledOff = tostring(ns.UI.bubbles[2].tDrawer.shown)
    RESULT = table.concat({ before, consulted, opened, noWhisper, none, toggledOff, growth, cancelledDrawer, string.format(ns.L.THOUGHTS_HEADER, 3) }, "#")
  `, {}, LUA_FILES, LUA_HARNESS);
  const [before, consulted, opened, noWhisper, none, toggledOff, growth, cancelledDrawer, hdr] = out.split('#');
  assert.equal(before, 'true:false:Thoughts (3)');
  assert.equal(growth, 'true', 'card height includes both open drawers');
  assert.equal(cancelledDrawer, 'true:Thoughts (1)');
  assert.equal(consulted, 'true:Consulted (1)');
  assert.equal(opened, 'true:- Checking bags.\n- Comparing gear.\n- ||cffff0000x||r');
  assert.notEqual(noWhisper, 'true');
  assert.equal(none, 'false');
  assert.equal(toggledOff, 'false');
  assert.equal(hdr, 'Thoughts (3)');
});

test('Lua SavedVariables /reload recovery: pending state + NewReassembler ExportPending/ImportPending across /reload', () => {
  const out = runLua(`
    ns.db = {}
    SLOTS = {}
    ns.Chats:Init()
    ns.Personas:Set("rizzik")
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(fontPath, cb)
        local b, i = fontPath:match("\\\\slots\\\\(%d+)\\\\(%d+)%.ttf$")
        local n = (tonumber(b) or 0) * 1000 + (tonumber(i) or 0)
        cb(SLOTS[n] or { status = "empty" })
      end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })

    -- Session 1: receive slot 1 (status), slot 2 (progress), slot 3 (chunk 0 of 2 REPLY), then /reload!
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1, payload = { kind = "status", gen = 5, ts = EPOCH, state = "ready" } } }
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2, payload = { kind = "progress", gen = 5, ts = EPOCH, id = "q-rel", pseq = 3, cue = "streaming", delta = "Preview...", sources = { "Bank" } } } }
    SLOTS[3] = { status = "ok", frame = { type = 1, seq = 0, fin = false, messageId = 99, payload = { id = "q-rel", gen = 5, text = "First half " } } }

    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, { id = "q-rel", question = "Bank?", status = "pending", pseq = 0, t = EPOCH })
    ns.Live:Init()
    ADVANCE(1)
    local beforeReload = ns.db.nextSlot .. ":" .. tostring(ns.Chats:FindEntry("q-rel").partial) .. ":" .. tostring(ns.Live.reassembler:PendingCount()) .. ":" .. tostring(ns.db.reassemblerPending ~= nil)

    -- Simulated /reload: re-initialize Live with the same SavedVariables db (Slot 1 carries same gen = 5, Slot 4 has chunk 1 FIN).
    SLOTS[4] = { status = "ok", frame = { type = 1, seq = 1, fin = true, messageId = 99, payload = { id = "q-rel", ok = true, text = "second half!" } } }
    ns.Live:Init()
    ADVANCE(1)
    local e = ns.Chats:FindEntry("q-rel")
    local afterReload = e.status .. ":" .. tostring(e.answer) .. ":" .. tostring(e.partial) .. ":" .. ns.db.nextSlot .. ":" .. tostring(ns.db.reassemblerPending)

    -- Pool reset (empty Slot 1) clears stale reassemblerPending cleanly.
    SLOTS = {}
    ns.db.nextSlot = 5
    ns.db.poolGen = 5
    ns.db.reassemblerPending = { ["77"] = { messageId = 77, id = "stale", parts = { "x" }, nextSeq = 1, age = 1 } }
    ns.Live:Init()
    ADVANCE(0.5)
    local clearedOnReset = tostring(ns.db.reassemblerPending) .. ":" .. tostring(ns.Live.reassembler:PendingCount())

    RESULT = beforeReload .. "#" .. afterReload .. "#" .. clearedOnReset
  `, {}, LUA_FILES, LUA_HARNESS);

  const [beforeReload, afterReload, clearedOnReset] = out.split('#');
  assert.equal(beforeReload, '4:Preview...:1:true');
  assert.equal(afterReload, 'done:First half second half!:nil:5:nil');
  assert.equal(clearedOnReset, 'nil:0');
});

test('Lua out-of-band cancel (~80-120 B Voice & Visual Uplink), partial footer, calm empty cancel, and 8 s fallback unlock', () => {
  const out = runLua(`
    SPOKEN = {}
    C_VoiceChat = {
      GetTtsVoices = function() return { { voiceID = 7, name = "ForeverAICompanionNext" } } end,
      SpeakText = function(_, text) SPOKEN[#SPOKEN + 1] = text; return true end,
    }
    ns.db = {}
    ns.Chats:Init()
    ns.Personas:Set("fizzi")
    ns.Uplink:Init()
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb) cb({ status = "empty" }) end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })
    ns.Live:Init()

    -- Verify Uplink:SendCancel sends compact payload without calling Collect:Gather.
    local gathered = false
    ns.Collect.Gather = function() gathered = true; return {}, {}, {} end
    local chat = ns.Chats:Current()
    local e1 = { id = "q-c1", question = "Slow?", status = "pending", acked = true, partial = "Streamed half.", pseq = 2, t = EPOCH }
    ns.Chats:AddMessage(chat, e1)
    ns.Core:CancelPending("q-c1")
    local cancellingState = e1.phase .. ":" .. tostring(e1.cancelling) .. ":" .. tostring(gathered) .. ":" .. ns.Uplink.lastCancel.bytes .. ":" .. #SPOKEN

    -- Companion confirms via CONTROL(cancelled) -> preserves partial + Fizzi interrupted footer.
    ns.Core:ApplyControl({ kind = "cancelled", id = "q-c1", hadPartial = true })
    local afterCtrl = e1.status .. ":" .. e1.answer .. ":" .. tostring(e1.cancelFooter)

    -- Second question cancelled before any streamed text when companion is unreachable -> 8 s local fallback unlock!
    local e2 = { id = "q-c2", question = "Offline?", status = "pending", acked = true, pseq = 0, t = EPOCH }
    ns.Chats:AddMessage(chat, e2)
    ns.Core:CancelPending("q-c2")
    ADVANCE(7.5)
    local at75 = e2.status
    ADVANCE(0.6) -- crosses 8 s CANCEL_FALLBACK_TIMEOUT
    local at81 = e2.status .. ":" .. tostring(e2.answer) .. ":" .. tostring(e2.cancelFooter)

    -- Verify UI Stop button on pending bubble triggers CancelPending and renders cancelled footer cleanly.
    ns.UI:Show()
    local eUi = { id = "q-ui-c", question = "Ui stop?", status = "pending", acked = true, partial = "Ui partial.", pseq = 1, t = time() }
    ns.Chats:AddMessage(chat, eUi)
    ns.UI:Refresh()
    local pendingBubble = ns.UI.bubbles[#chat.messages * 2]
    local stopLabel = pendingBubble.action.label.textValue or ""
    pendingBubble.action.scripts.OnClick(pendingBubble.action)
    ADVANCE(8.1)
    local cancelCard = ns.UI.bubbles[#chat.messages * 2]
    local uiAfterCancel = eUi.status .. ":" .. tostring(cancelCard.text.textValue or "") .. " " .. tostring(cancelCard.cancelNote and cancelCard.cancelNote.textValue or "")

    RESULT = table.concat({ cancellingState, afterCtrl, at75, at81, SPOKEN[1], stopLabel, uiAfterCancel }, "#")
  `, {}, LUA_FILES, LUA_HARNESS);

  const [cancellingState, afterCtrl, at75, at81, spokenLine, stopLabel, uiAfterCancel] = out.split('#');
  const [phase, cancelling, gathered, frameBytes, spokenCount] = cancellingState.split(':');
  assert.equal(phase, 'cancelling');
  assert.equal(cancelling, 'true');
  assert.equal(gathered, 'false', 'cancel never runs full character collection');
  assert.ok(Number(frameBytes) <= 160, `cancel frame stayed compact (${frameBytes} B)`);
  assert.equal(spokenCount, '1');
  assert.equal(afterCtrl, 'cancelled:Streamed half.:Stopped mid-thought — ask again anytime if you want the rest!');
  assert.equal(at75, 'pending');
  assert.equal(at81, 'cancelled:No worries — I stopped that question before finishing.:nil');
  assert.equal(stopLabel, 'Stop');
  assert.match(uiAfterCancel, /^cancelled:Ui partial\.[\s\S]*Stopped mid-thought/);

  // Verify the Voice Uplink cancel frame decodes cleanly through voice-inbox createAssembler & parseRequest.
  const asm = createAssembler();
  const decodedBuf = asm.add(spokenLine);
  assert.ok(decodedBuf);
  const parsed = parseRequest(decodedBuf);
  assert.equal(parsed.id, 'q-c1');
  assert.equal(parsed.cancel, true);
  assert.ok(parsed.downlink);
});

test('Lua activity-based timeouts (90 s ACP inactivity vs 150 s silent non-ACP) + prefs.thoughts & 3-mode retention', () => {
  const out = runLua(`
    ns.db = {}
    ns.Chats:Init()
    ns.Personas:Set("rizzik")
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb) cb({ status = "empty" }) end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })
    ns.Live:Init()

    local chat = ns.Chats:Current()
    -- 1. Active ACP turn stays alive past 150 s as long as progress refreshes lastActivityAt within 90 s.
    local acpEntry = { id = "q-acp", question = "Long turn", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, acpEntry)
    ns.Core:ApplyControl({ kind = "ack", id = "q-acp", acp = true })
    ADVANCE(80) -- EPOCH + 80
    ns.Core:ApplyControl({ kind = "progress", id = "q-acp", pseq = 1, cue = "web_search" })
    ADVANCE(80) -- total 160 s > 150 s, but only 80 s since progress!
    ns.Core:HasPending()
    local aliveAt160 = acpEntry.status
    ADVANCE(12) -- 92 s since last progress (> 90 s ACP_INACTIVITY_TIMEOUT) -> times out!
    ns.Core:HasPending()
    local deadAt92 = acpEntry.status .. ":" .. tostring(acpEntry.errCode)

    -- 2. Silent non-ACP turn uses 150 s timeout (survives 100 s after ack, fails at 151 s).
    local legEntry = { id = "q-leg", question = "Legacy turn", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, legEntry)
    ns.Core:ApplyControl({ kind = "ack", id = "q-leg", acp = false })
    ADVANCE(100)
    ns.Core:HasPending()
    local legAt100 = legEntry.status
    ADVANCE(52)
    ns.Core:HasPending()
    local legAt152 = legEntry.status .. ":" .. tostring(legEntry.errCode)

    -- 3. Thoughts toggle + 3-mode retention (unset default is "all" vs "minimal" vs "all").
    local defThoughts = tostring(ns.Core:ThoughtsEnabled())
    ns.Core:SetThoughtsEnabled(false)
    local offThoughts = tostring(ns.Core:ThoughtsEnabled())
    ns.Core:SetThoughtsEnabled(true)

    local function runWithRetention(mode)
      ns.Core:SetRetentionMode(mode)
      local m = { id = "q-" .. mode, question = "q", status = "pending", t = EPOCH }
      ns.Chats:AddMessage(chat, m)
      ns.Core:ApplyControl({ kind = "progress", id = m.id, pseq = 1, cue = "thinking", thought = "Whisper text", sources = { "Bank" } })
      ns.Core:ApplyReply({ id = m.id, ok = true, text = "Done." })
      return tostring(m.sources and #m.sources or 0) .. "," .. tostring(m.thought)
    end

    local rSources = runWithRetention("sources")
    local rMinimal = runWithRetention("minimal")
    local rAll = runWithRetention("all")

    RESULT = table.concat({ aliveAt160, deadAt92, legAt100, legAt152, defThoughts, offThoughts, rSources, rMinimal, rAll }, "#")
  `, {}, LUA_FILES, LUA_HARNESS);

  const [aliveAt160, deadAt92, legAt100, legAt152, defThoughts, offThoughts, rSources, rMinimal, rAll] = out.split('#');
  assert.equal(aliveAt160, 'pending');
  assert.equal(deadAt92, 'error:timeout');
  assert.equal(legAt100, 'pending');
  assert.equal(legAt152, 'error:timeout');
  assert.equal(defThoughts, 'true');
  assert.equal(offThoughts, 'false');
  assert.equal(rSources, '1,nil');
  assert.equal(rMinimal, '0,nil');
  assert.equal(rAll, '1,Whisper text');
});

test('Visual Uplink SendCancel decodes through decodeGrid + parseRequest cleanly', () => {
  const out = runLua(`
    ns.db = {}
    ns.Chats:Init()
    ns.Uplink:Init()
    local payload = ns.Uplink.CancelPayload("q-vis-1", "chat-vis")
    local json = ns.Json.Encode(payload)
    local frame = ns.Uplink.Frame(json)
    local W, H, cells = ns.Uplink.BuildGrid(frame, 240)
    RESULT = #frame .. "|" .. W .. "," .. H .. "," .. table.concat(cells, ",")
  `, {}, LUA_FILES, LUA_HARNESS);

  const [frameBytes, gridStr] = out.split('|');
  const [W, H, ...cells] = gridStr.split(',').map(Number);
  assert.ok(Number(frameBytes) <= 160, `Visual cancel frame compact (${frameBytes} B)`);

  const pitch = 6;
  const width = W * pitch + 20;
  const height = H * pitch + 20;
  const levels = [0, 85, 170, 255];
  const data = Buffer.alloc(width * height * 3, 200);
  for (let y = 0; y < H * pitch; y++) {
    for (let x = 0; x < W * pitch; x++) {
      const r = Math.floor(y / pitch);
      const c = Math.floor(x / pitch);
      const v = cells[r * W + c];
      const i = (y * width + x) * 3;
      data[i] = levels[(v >> 4) & 3];
      data[i + 1] = levels[(v >> 2) & 3];
      data[i + 2] = levels[v & 3];
    }
  }
  const rawBuf = decodeGrid({ width, height, channels: 3, data });
  assert.ok(rawBuf);
  const parsed = parseRequest(rawBuf);
  assert.equal(parsed.id, 'q-vis-1');
  assert.equal(parsed.cancel, true);
  assert.equal(parsed.chat.id, 'chat-vis');
});
