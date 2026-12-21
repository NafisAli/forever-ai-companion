// Tests for SavedVariables-wipe Chat Restore (#54, ADR-0020):
//   - companion/src/context/transcripts.js (store, caps, guard, migration, packing)
//   - companion/src/context/topic.js (iconForKind matches Chats.IconForKind)
//   - companion/src/uplink/watcher.js (op="hello", forget tombstones, budget tiers, pre-sync restore)
//   - addon/ForeverAICompanion/ (Chats.lua, Live.lua, Core.lua, Personas.lua, Locale.lua)
//   - real Metric Font .ttf Downlink round-trip + ACP session re-binding (no rollover)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_CHATS_PER_CHAR,
  MAX_FORGOTTEN_PER_CHAR,
  MAX_MESSAGES_PER_CHAT,
  MAX_MSG_CHARS,
  RESTORE_MAX_RAW_BYTES,
  RESTORE_MAX_WIRE_BYTES,
  createTranscriptStore,
  getTranscriptStore,
  packRestoreFrames,
} from '../src/context/transcripts.js';
import { iconForKind } from '../src/context/topic.js';
import { createDownlink, decodeSlotFont } from '../src/downlink/pool.js';
import { FRAME_TYPE, SOFT_WIRE_CAP, encodeFrames } from '../src/downlink/frame.js';
import { contextSyncToken } from '../src/context/cache.js';
import { handleRequest, parseRequest, startWatcher } from '../src/uplink/watcher.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { runLua } from './helpers.js';

const tmp = (prefix = 'faic-restore-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeMockDownlink({ tier = 'full', failAt = Infinity } = {}) {
  const controls = [];
  const replies = [];
  const processed = new Set();
  return {
    controls,
    replies,
    processed,
    syncCursor() {},
    getBudgetTier: () => tier,
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    sendControl(ctrl) {
      if (controls.length >= failAt) {
        return { ok: false, exhausted: true, written: 0, slots: [] };
      }
      // Verify every emitted CONTROL frame fits the real wire encoder.
      encodeFrames(FRAME_TYPE.CONTROL, { ts: 1700000000, gen: 1, ...ctrl }, { messageId: controls.length + 1, gen: 1 });
      controls.push(ctrl);
      return { ok: true, exhausted: false, written: 1, slots: [controls.length] };
    },
    sendReply(payload) {
      replies.push(payload);
      return { ok: true, exhausted: false, written: 1, slots: [1] };
    },
  };
}

test('default transcript store is blocked under NODE_TEST_CONTEXT and explicit file persists atomically', (t) => {
  const def = getTranscriptStore();
  assert.equal(def.recordTurn({
    charKey: 'Test-Forever',
    chatId: 'c1',
    message: { id: 'm1', question: 'q', answer: 'a', status: 'done', t: 10 },
  }), false);
  assert.equal(def.shouldRestore('Test-Forever', null, 'db-1', true), false);

  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcripts.json');
  const store = createTranscriptStore({ file, now: () => 100 });

  assert.equal(store.recordTurn({
    charKey: 'Jaina-Proudmoore',
    chatId: 'c-fish',
    title: 'Fishing spot',
    assistant: 'fizzi',
    iconAuto: 'Interface\\Icons\\Trade_Fishing',
    message: { id: 'm1', question: 'Where to fish?', answer: 'Ratchet.', summary: 'Fish at Ratchet', status: 'done', t: 101 },
  }), true);
  // Topic refinement updates auto icon; manual icon locks against overwrite.
  store.recordTurn({
    charKey: 'Jaina-Proudmoore',
    chatId: 'c-fish',
    topicIcon: 'Interface\\Icons\\INV_Misc_Fish_02',
    message: { id: 'm2', question: 'Best lure?', answer: 'Aquadynamic.', status: 'done', t: 102 },
  });
  store.recordTurn({
    charKey: 'Jaina-Proudmoore',
    chatId: 'c-fish',
    icon: 'Interface\\Icons\\INV_Misc_Coin_01',
    message: { id: 'm3', question: 'Profit?', answer: 'Steady.', status: 'done', t: 103 },
  });
  store.recordTurn({
    charKey: 'Jaina-Proudmoore',
    chatId: 'c-fish',
    topicIcon: 'Interface\\Icons\\Trade_Fishing',
    message: { id: 'm4', question: 'Still fishing?', answer: 'Yes.', status: 'done', t: 104 },
  });

  // Reload fresh instance from disk to verify atomic persistence.
  const reloaded = createTranscriptStore({ file });
  const bundle = reloaded.getRestoreBundle('Jaina-Proudmoore', null);
  assert.equal(bundle.assistant, 'fizzi');
  assert.equal(bundle.chats.length, 1);
  assert.equal(bundle.chats[0].icon, 'Interface\\Icons\\INV_Misc_Coin_01');
  assert.equal(bundle.chats[0].iconAuto, 'Interface\\Icons\\INV_Misc_Fish_02');
  assert.equal(bundle.chats[0].iconManual, true);
  assert.equal(bundle.chats[0].messages.length, 4);
  assert.equal(bundle.chats[0].messages[0].summary, 'Fish at Ratchet');
});

test('transcript store enforces chat, message, char, and forgotten caps plus legacyCharKey migration', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcripts.json');
  const store = createTranscriptStore({ file });

  // Seed legacy bucket with Field Notes + one regular chat.
  store.recordTurn({
    charKey: 'Thrall-Forever',
    chatId: 'fn:Thrall-Forever',
    fieldNotes: true,
    assistant: 'rizzik',
    message: { id: 'fn1', question: 'Level 20', answer: 'Run RFC.', status: 'done', t: 50, proactive: { kind: 'level', key: 'level:20' } },
  });
  store.recordTurn({
    charKey: 'Thrall-Forever',
    chatId: 'c-old',
    title: 'Old chat',
    message: { id: 'o1', question: 'Hi', answer: 'Hey', status: 'done', t: 60 },
  });

  // Migrate to new CharKey on first write.
  store.recordTurn({
    charKey: 'Thrall-Doomhammer',
    legacyCharKey: 'Thrall-Forever',
    chatId: 'c-new',
    title: 'New chat',
    message: { id: 'n1', question: 'q'.repeat(MAX_MSG_CHARS + 500), answer: 'a'.repeat(MAX_MSG_CHARS + 500), status: 'done', t: 70 },
  });
  const migrated = store.getRestoreBundle('Thrall-Doomhammer', null, { maxChats: 60 });
  assert.equal(migrated.assistant, 'rizzik');
  assert.equal(migrated.chats[0].fieldNotes, true);
  assert.equal(migrated.chats.some((c) => c.id === 'c-old'), true);
  const newChat = migrated.chats.find((c) => c.id === 'c-new');
  assert.equal(newChat.messages[0].question.length, MAX_MSG_CHARS);
  assert.equal(newChat.messages[0].answer.length, MAX_MSG_CHARS);

  // Exceed MAX_MESSAGES_PER_CHAT and assert BEFORE chat-cap eviction removes c-cap.
  for (let i = 0; i < MAX_MESSAGES_PER_CHAT + 10; i++) {
    store.recordTurn({
      charKey: 'Thrall-Doomhammer',
      chatId: 'c-cap',
      message: { id: `m-${i}`, question: `Q${i}`, answer: `A${i}`, status: 'done', t: 100 + i },
    });
  }
  const beforeBulk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(beforeBulk.characters['Thrall-Doomhammer'].chats['c-cap'], 'c-cap must exist before chat-cap eviction');
  assert.equal(beforeBulk.characters['Thrall-Doomhammer'].chats['c-cap'].messages.length, MAX_MESSAGES_PER_CHAT);

  // Exceed MAX_CHATS_PER_CHAR; Field Notes must survive pruning.
  for (let i = 0; i < MAX_CHATS_PER_CHAR + 8; i++) {
    store.recordTurn({
      charKey: 'Thrall-Doomhammer',
      chatId: `c-bulk-${i}`,
      title: `Bulk ${i}`,
      message: { id: `b-${i}`, question: `BQ${i}`, answer: `BA${i}`, status: 'done', t: 200 + i },
    });
  }
  const capped = store.getRestoreBundle('Thrall-Doomhammer', null, { maxChats: 100 });
  assert.equal(capped.chats.length, MAX_CHATS_PER_CHAR);
  assert.equal(capped.chats[0].id, 'fn:Thrall-Forever');

  // Verify iconManual=false clears manual lock (Reset to automatic) and trunc avoids lone surrogates.
  store.recordTurn({
    charKey: 'Thrall-Doomhammer',
    chatId: 'c-emoji',
    icon: 'Interface\\Icons\\INV_Misc_Coin_01',
    message: { id: 'e1', question: 'Emoji ' + '😀'.repeat(MAX_MSG_CHARS), answer: 'ok', status: 'done', t: 900 },
  });
  const emojiBefore = store.getRestoreBundle('Thrall-Doomhammer', null).chats.find((c) => c.id === 'c-emoji');
  assert.equal(emojiBefore.iconManual, true);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiBefore.messages[0].question), false, 'no lone surrogates');
  store.recordTurn({
    charKey: 'Thrall-Doomhammer',
    chatId: 'c-emoji',
    iconManual: false,
    topicIcon: 'Interface\\Icons\\Trade_Fishing',
    message: { id: 'e2', question: 'After reset', answer: 'ok', status: 'done', t: 901 },
  });
  const emojiAfter = store.getRestoreBundle('Thrall-Doomhammer', null).chats.find((c) => c.id === 'c-emoji');
  assert.equal(emojiAfter.iconManual, undefined);
  assert.equal(emojiAfter.icon, 'Interface\\Icons\\Trade_Fishing');

  // Exceed MAX_FORGOTTEN_PER_CHAR; fn: IDs are never tombstoned.
  const manyIds = ['fn:Thrall-Forever', ...Array.from({ length: MAX_FORGOTTEN_PER_CHAR + 25 }, (_, i) => `c-del-${i}`)];
  store.recordForget('Thrall-Doomhammer', manyIds);
  const rawAfter = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rawAfter.characters['Thrall-Doomhammer'].forgotten.length, MAX_FORGOTTEN_PER_CHAR);
  assert.equal(rawAfter.characters['Thrall-Doomhammer'].forgotten.includes('fn:Thrall-Forever'), false);
});

test('iconForKind in Node matches Chats.IconForKind in Lua byte-for-byte', () => {
  const sampleKinds = ['fishing', 'cooking', 'dungeon', 'gold', 'profession', 'quest', 'lore'];
  const sampleIds = ['c1700001234', 'c9876543210', 'c-αβγ', 'chat_test_42'];
  const pairs = [];
  for (const k of sampleKinds) {
    for (const id of sampleIds) pairs.push({ k, id, node: iconForKind(k, id) });
  }
  const script = `
    local out = {}
    for _, item in ipairs({
      ${pairs.map((p) => `{ ${JSON.stringify(p.k)}, ${JSON.stringify(p.id)} }`).join(',\n      ')}
    }) do
      out[#out + 1] = ns.Chats.IconForKind(item[1], item[2]) or ""
    end
    RESULT = table.concat(out, "\\n")
  `;
  const luaOut = runLua(script, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Chats.lua']).split('\n');
  assert.deepEqual(luaOut, pairs.map((p) => p.node));
});

test('packRestoreFrames respects raw and LZW wire caps even on high-entropy payloads', () => {
  const highEntropy = (seed, len) => crypto.createHash('sha512').update(String(seed)).digest('hex').repeat(Math.ceil(len / 128)).slice(0, len)
    .split('').map((ch, i) => String.fromCharCode(33 + ((ch.charCodeAt(0) * 13 + seed * 7 + i * 31) % 90))).join('');

  // Build 1 oversized single-message chat + several dense chats with pseudo-random bytes.
  const bundle = {
    assistant: 'fizzi',
    chats: [
      {
        id: 'c-huge',
        title: 'Huge entropy',
        created: 1,
        updated: 500,
        messages: [
          { id: 'm1', question: highEntropy(1, 1800), answer: highEntropy(2, 1800), status: 'done', t: 10 },
          { id: 'm2', question: highEntropy(3, 1800), answer: highEntropy(4, 1800), status: 'done', t: 11 },
          { id: 'm3', question: highEntropy(5, 1800), answer: highEntropy(6, 1800), status: 'done', t: 12 },
        ],
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `c-rnd-${i}`,
        title: `Random ${i}`,
        created: 1,
        updated: 400 - i,
        messages: [
          { id: `rm-${i}-1`, question: highEntropy(100 + i * 2, 1900), answer: highEntropy(101 + i * 2, 1900), status: 'done', t: 20 + i },
          { id: `rm-${i}-2`, question: highEntropy(200 + i * 2, 1900), answer: highEntropy(201 + i * 2, 1900), status: 'done', t: 30 + i },
        ],
      })),
    ],
  };

  const frames = packRestoreFrames(bundle, { dbToken: 'db-wire-test', maxSlots: 16 });
  assert.ok(frames.length >= 1 && frames.length <= 16);
  for (let i = 0; i < frames.length; i++) {
    assert.equal(frames[i].part, i + 1);
    assert.equal(frames[i].total, frames.length);
    const body = { ts: 1999999999, gen: 999999, ...frames[i] };
    assert.ok(Buffer.byteLength(JSON.stringify(body), 'utf8') <= RESTORE_MAX_RAW_BYTES);
    const [wire] = encodeFrames(FRAME_TYPE.CONTROL, body, { messageId: i + 1, gen: 1 });
    assert.ok(wire.meta.wireLen <= SOFT_WIRE_CAP, `frame ${i + 1} wireLen=${wire.meta.wireLen}`);
    assert.ok(RESTORE_MAX_WIRE_BYTES < SOFT_WIRE_CAP);
  }
});

test('watcher detection matrix: upgrade, new char, wipe, repeat token, forget+session purge, and budget tiers', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcripts = createTranscriptStore({ file: path.join(dir, 'transcripts.json') });
  const forgottenSessions = [];
  const forgetSessionFn = (id) => forgottenSessions.push(id);

  // Seed 10 chats for Arthas.
  for (let i = 1; i <= 10; i++) {
    transcripts.recordTurn({
      charKey: 'Arthas-Menethil',
      chatId: `c-${i}`,
      title: `Chat ${i}`,
      assistant: 'fizzi',
      message: { id: `m-${i}`, question: `Q${i}`, answer: `A${i}`, status: 'done', t: 100 + i },
    });
  }

  // 1. parseRequest accepts op="hello" without question.
  const helloParsed = parseRequest(Buffer.from(JSON.stringify({ id: 'h-1', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-a', dbFresh: true })));
  assert.equal(helloParsed.op, 'hello');
  assert.equal(helloParsed.question, '');

  // 2. Upgrade (dbFresh=false) -> no restore.
  const dlUpgrade = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'h-up', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-up', dbFresh: false },
    { cfg: { provider: 'claude-code' }, downlink: dlUpgrade, system: 'sys', transcripts, forgetSessionFn },
  );
  assert.deepEqual(dlUpgrade.controls.map((c) => c.kind), ['ack']);

  // 3. Brand-new character (0 stored chats) -> no restore.
  const dlAlt = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'h-alt', op: 'hello', charKey: 'BrandNew-Alt', dbToken: 'db-alt', dbFresh: true },
    { cfg: { provider: 'claude-code' }, downlink: dlAlt, system: 'sys', transcripts, forgetSessionFn },
  );
  assert.deepEqual(dlAlt.controls.map((c) => c.kind), ['ack']);

  // 4. final-only budget tier defers WITHOUT marking token restored.
  const dlFinal = makeMockDownlink({ tier: 'final-only' });
  await handleRequest(
    { id: 'h-fin', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-1', dbFresh: true },
    { cfg: { provider: 'claude-code' }, downlink: dlFinal, system: 'sys', transcripts, forgetSessionFn },
  );
  assert.deepEqual(dlFinal.controls.map((c) => c.kind), ['ack']);
  assert.equal(transcripts.shouldRestore('Arthas-Menethil', null, 'db-wipe-1', true), true);

  // 5. phase-only budget tier caps restore to <= 6 chats and <= 4 frames.
  const dlPhase = makeMockDownlink({ tier: 'phase-only' });
  await handleRequest(
    { id: 'h-ph', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-1', dbFresh: true },
    { cfg: { provider: 'claude-code' }, downlink: dlPhase, system: 'sys', transcripts, forgetSessionFn },
  );
  const phaseRestores = dlPhase.controls.filter((c) => c.kind === 'restore');
  assert.ok(phaseRestores.length >= 1 && phaseRestores.length <= 4);
  const phaseChatCount = phaseRestores.reduce((sum, f) => sum + f.chats.length, 0);
  assert.equal(phaseChatCount, 6);
  assert.equal(transcripts.shouldRestore('Arthas-Menethil', null, 'db-wipe-1', true), false);

  // 6. Repeat dbToken never re-restores.
  const dlDup = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'h-dup', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-1', dbFresh: true },
    { cfg: { provider: 'claude-code' }, downlink: dlDup, system: 'sys', transcripts, forgetSessionFn },
  );
  assert.deepEqual(dlDup.controls.map((c) => c.kind), ['ack']);

  // 7. Partial mid-bundle failure (failAt: 1 with >=2 frames) does NOT mark token restored.
  const dlFail = makeMockDownlink({ tier: 'full', failAt: 1 });
  const bigStore = createTranscriptStore({ file: path.join(dir, 'big-transcripts.json') });
  for (let i = 1; i <= 12; i++) {
    bigStore.recordTurn({
      charKey: 'Arthas-Menethil',
      chatId: `c-big-${i}`,
      title: `Big ${i}`,
      assistant: 'fizzi',
      message: { id: `bm-${i}`, question: `Q${i} ` + 'x'.repeat(1800), answer: crypto.createHash('sha512').update(String(i)).digest('hex').repeat(12), status: 'done', t: 100 + i },
    });
  }
  await handleRequest(
    { id: 'h-fail', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-fail', dbFresh: true },
    { cfg: { provider: 'claude-code' }, downlink: dlFail, system: 'sys', transcripts: bigStore, forgetSessionFn },
  );
  assert.equal(dlFail.controls.filter((c) => c.kind === 'restore').length, 1, 'part 1 emitted before mid-bundle failure');
  assert.equal(bigStore.shouldRestore('Arthas-Menethil', null, 'db-wipe-fail', true), true, 'token must stay unrestored after mid-bundle failure');

  // 7b. legacyCharKey + forget on a fresh charKey must NOT shadow legacy chats or create phantom empty legacy bucket.
  const legFile = path.join(dir, 'legacy-forget.json');
  const legStore = createTranscriptStore({ file: legFile });
  legStore.recordTurn({
    charKey: 'Legacy-Old',
    chatId: 'c-leg-keep',
    title: 'Keep me',
    assistant: 'fizzi',
    message: { id: 'lk1', question: 'Keep?', answer: 'Yes', status: 'done', t: 10 },
  });
  legStore.recordTurn({
    charKey: 'Legacy-Old',
    chatId: 'c-leg-drop',
    title: 'Drop me',
    assistant: 'fizzi',
    message: { id: 'ld1', question: 'Drop?', answer: 'Yes', status: 'done', t: 11 },
  });
  const dlLeg = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'h-leg', op: 'hello', charKey: 'Legacy-New', legacyCharKey: 'Legacy-Old', dbToken: 'db-leg-1', dbFresh: true, forget: ['c-leg-drop'] },
    { cfg: { provider: 'claude-code' }, downlink: dlLeg, system: 'sys', transcripts: legStore, forgetSessionFn },
  );
  const legRestored = dlLeg.controls.filter((c) => c.kind === 'restore').flatMap((f) => f.chats.map((c) => c.id));
  assert.deepEqual(legRestored, ['c-leg-keep']);
  const legRaw = JSON.parse(fs.readFileSync(legFile, 'utf8'));
  assert.equal(legRaw.characters['Legacy-Old'], undefined, 'migrated legacy bucket removed with no phantom bucket');
  assert.equal(dlLeg.controls.find((c) => c.kind === 'restore').id, 'h-leg', 'CONTROL(restore) carries req.id');

  // 8. Deleted-chat tombstone prevents restore AND calls forgetSessionFn.
  const dlForget = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'h-fgt', op: 'hello', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-2', dbFresh: true, forget: ['c-10', 'c-9', 'fn:Arthas-Menethil'] },
    { cfg: { provider: 'claude-code' }, downlink: dlForget, system: 'sys', transcripts, forgetSessionFn },
  );
  assert.deepEqual(forgottenSessions, ['c-leg-drop', 'c-10', 'c-9']);
  const restoredIds = dlForget.controls.filter((c) => c.kind === 'restore').flatMap((f) => f.chats.map((c) => c.id));
  assert.equal(restoredIds.includes('c-10'), false);
  assert.equal(restoredIds.includes('c-9'), false);
  assert.equal(restoredIds.length, 8);
});

test('watcher sync with stale contextCache still restores immediately on packet #1 and records done/partial turns', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcripts = createTranscriptStore({ file: path.join(dir, 'transcripts.json') });
  const dl = makeMockDownlink({ tier: 'full' });
  let askCount = 0;

  let cancelTurnStarted;
  const turnStarted = new Promise((r) => { cancelTurnStarted = r; });
  let releaseCancelTurn;
  const cancelGate = new Promise((r) => { releaseCancelTurn = r; });

  const watcher = startWatcher({
    cfg: { provider: 'claude-code', pollMs: 60000 },
    wowDir: dir,
    downlink: dl,
    screenReader: false,
    voiceInbox: false,
    transcripts,
    forgetSessionFn: () => {},
    usageLedger: null,
    askFn: async (_cfg, _sys, _msgs, req, opts) => {
      askCount++;
      if (req.id === 'q-cancel') {
        opts.onUpdate?.({ type: 'text_delta', text: 'Partial wisdom before stop' });
        cancelTurnStarted();
        await cancelGate;
        throw Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' });
      }
      return { text: 'Hit the fishing trainer near Stormwind canals.\n[[summary: Train fishing in Stormwind]]', model: 'claude' };
    },
  });
  t.after(() => watcher.stop());

  // Complete a first turn -> recorded with topicIcon.
  await watcher.enqueue({
    id: 'q-1',
    question: 'Where is the fishing trainer?',
    charKey: 'Varian-Wrynn',
    assistant: 'fizzi',
    chat: { id: 'c-first', title: 'Fishing' },
    context: { character: { name: 'Varian', class: 'Warrior', level: 10 } },
    hashes: {},
    sync: contextSyncToken({}),
  });
  assert.equal(askCount, 1);
  const stored1 = transcripts.getRestoreBundle('Varian-Wrynn', null);
  assert.equal(stored1.chats.length, 1);
  assert.equal(stored1.chats[0].messages[0].status, 'done');
  assert.equal(stored1.chats[0].icon, iconForKind('fishing', 'c-first'));

  // Echo provider turns are excluded.
  const dlEcho = makeMockDownlink({ tier: 'full' });
  await handleRequest(
    { id: 'q-echo', question: 'echo test', charKey: 'Varian-Wrynn', chat: { id: 'c-echo' }, context: { character: { name: 'Varian' } } },
    { cfg: { provider: 'echo' }, downlink: dlEcho, system: 'sys', transcripts, usageLedger: null, askFn: async () => ({ text: 'echoed', model: 'echo' }) },
  );
  assert.equal(transcripts.getRestoreBundle('Varian-Wrynn', null).chats.some((c) => c.id === 'c-echo'), false);

  // Stale contextCache triggers resync on op="sync", yet CONTROL(restore) still emits on packet #1.
  dl.controls.length = 0;
  await watcher.enqueue({
    id: 's-wipe',
    op: 'sync',
    charKey: 'Varian-Wrynn',
    dbToken: 'db-fresh-sync',
    dbFresh: true,
    context: { character: { name: 'Varian', level: 10 } },
    sync: 'deadbeef', // mismatch forces resync
  });
  assert.equal(dl.controls[0].kind, 'restore', 'restore must run before resolveSyncRequest resync');
  assert.equal(dl.controls[1].kind, 'resync');

  // Cancelled turn with partial reply records status='cancelled' with partial text.
  const cancelTurn = watcher.enqueue({
    id: 'q-cancel',
    question: 'Explain engineering recipes',
    charKey: 'Varian-Wrynn',
    assistant: 'fizzi',
    chat: { id: 'c-cancel', title: 'Engineering' },
    context: { character: { name: 'Varian', level: 10 } },
    hashes: {},
    sync: contextSyncToken({}),
  });
  await turnStarted;
  await watcher.enqueue({ id: 'q-cancel', cancel: true });
  releaseCancelTurn();
  await cancelTurn;
  const afterCancel = transcripts.getRestoreBundle('Varian-Wrynn', null);
  const cancelledChat = afterCancel.chats.find((c) => c.id === 'c-cancel');
  assert.ok(cancelledChat);
  assert.equal(cancelledChat.messages[0].status, 'cancelled');
  assert.match(cancelledChat.messages[0].answer, /Partial wisdom/);
});

test('end-to-end Metric Font .ttf Downlink -> Lua Live/Core/Chats wipe restore, icons, persona, seenVersion, forget, and single diegetic notice', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wowDir = path.join(dir, 'WoW');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns', 'ForeverAICompanionNext', 'slots', '0'), { recursive: true });
  const dl = createDownlink({ wowDir, stateFile: path.join(dir, 'state.json'), now: () => 1700000000 });

  const store = createTranscriptStore({ file: path.join(dir, 'transcripts.json') });
  store.recordTurn({
    charKey: 'Sylvanas-Windrunner',
    chatId: 'fn:Sylvanas-Windrunner',
    fieldNotes: true,
    assistant: 'rizzik',
    message: { id: 'fn-1', question: 'Entered Undercity', answer: 'Check the bank.', status: 'done', t: 1700000001, proactive: { kind: 'zone', key: 'zone:Undercity' } },
  });
  store.recordTurn({
    charKey: 'Sylvanas-Windrunner',
    chatId: 'c-manual',
    title: 'Macro tips',
    assistant: 'rizzik',
    icon: 'Interface\\Icons\\INV_Misc_Gear_01',
    message: { id: 'mm-1', question: 'Best macro?', answer: 'Startattack.', status: 'done', t: 1700000002 },
  });
  store.recordTurn({
    charKey: 'Sylvanas-Windrunner',
    chatId: 'c-auto',
    title: 'Cooking',
    assistant: 'rizzik',
    topicIcon: 'Interface\\Icons\\INV_Misc_Food_15',
    message: { id: 'ma-1', question: 'Best food?', answer: 'Sagefish.', status: 'done', t: 1700000003 },
  });

  const bundle = store.getRestoreBundle('Sylvanas-Windrunner', null);
  // Force multiple frames by setting a small maxRawBytes so multi-part announcement deduplication is proven.
  const frames = packRestoreFrames(bundle, { dbToken: 'db-lua-e2e', maxRawBytes: 480, maxWireBytes: 480 });
  assert.ok(frames.length >= 2, `expected multi-part bundle, got ${frames.length}`);

  const decodedPayloads = frames.map((f) => {
    const res = dl.sendControl(f);
    assert.equal(res.ok, true);
    const slotBuf = fs.readFileSync(dl.paths.downlinkSlot(res.slots[0]));
    const decoded = decodeSlotFont(slotBuf);
    assert.equal(decoded.type, FRAME_TYPE.CONTROL);
    assert.equal(decoded.payload.kind, 'restore');
    return decoded.payload;
  });

  const jsonPayloads = decodedPayloads.map((p) => JSON.stringify(p));
  const script = `
    local printed = {}
    print = function(msg) printed[#printed + 1] = tostring(msg) end
    local whatsNewShown = 0
    ns.db = { chats = {}, prefs = {} }
    ns.Chats:Init()
    local initialToken = ns.db.dbToken
    local initialFresh = ns.db.dbFresh
    -- Simulate an untouched default empty chat created before restore arrives.
    local emptyDefault = ns.Chats:New()
    assert(emptyDefault and #emptyDefault.messages == 0)
    -- Replace dbToken with the token carried in the real .ttf frames.
    ns.db.dbToken = "db-lua-e2e"
    ns.db.forgotten = { "c-deleted" }
    ns.db.pendingForget = { "c-pending-del", "c-newer-del" }
    ns.Core.inflightForget["req-1"] = { "c-pending-del" }
    ns.Core.inflightForget["req-2"] = { "c-newer-del" }

    -- Simulate an existing post-wipe Field Notes entry before restore arrives (#12 merge).
    local fnPre = ns.Chats:FieldNotes("Sylvanas-Windrunner", true)
    fnPre.messages[#fnPre.messages + 1] = { id = "fn-post", question = "Post-wipe tip", answer = "Keep going.", status = "done", t = 1700000010 }

    -- Stub UI & Live clock so Live:DispatchFrame runs cleanly.
    ns.UI = { Show = function() end, Hide = function() end, IsShown = function() return false end,
      Refresh = function() end, SetStatus = function() end, RefreshStatusBar = function() end,
      ApplyPersona = function() end }
    ns.Window = {
      ShowWhatsNew = function() whatsNewShown = whatsNewShown + 1 end,
      WhatsNewBlocked = function() return false end,
    }
    ns.WhatsNew = { { version = ns.ADDON_VERSION, lines = { "test" } } }
    ns.Live:SetHooks({ clock = { getTime = function() return 10 end, epoch = function() return 1700000005 end, after = function() end } })
    ns.Live.app = { state = "checking" }

    -- 1. Mismatched dbToken frame is ignored.
    ns.Live:DispatchFrame({ type = 2, payload = { kind = "restore", dbToken = "wrong-token", part = 1, total = 1, chats = { { id = "c-bad", title = "Bad", messages = { { id = "x", question = "q", answer = "a" } } } } } })
    assert(ns.Chats:Get("c-bad") == nil, "mismatched dbToken must be ignored")

    -- 2. Forged forgotten chat inside valid frame is ignored, and part < total keeps dbFresh=true.
    ns.Live:DispatchFrame({ type = 2, payload = { kind = "restore", id = "req-1", dbToken = "db-lua-e2e", part = 1, total = 99, chats = { { id = "c-deleted", title = "Deleted", messages = { { id = "x", question = "q", answer = "a" } } } } } })
    assert(ns.Chats:Get("c-deleted") == nil, "forgotten chat must not revive")
    assert(ns.db.dbFresh == true, "part < total must keep dbFresh=true until final frame arrives")
    assert(#ns.db.pendingForget == 1 and ns.db.pendingForget[1] == "c-newer-del", "CONTROL(restore) must ack only matching req.id and preserve unrelated pendingForget")

    -- 3. Dispatch real decoded .ttf CONTROL(restore) frames through Live:DispatchFrame.
    for _, raw in ipairs({ ${jsonPayloads.map((j) => JSON.stringify(j)).join(', ')} }) do
      local framePayload = ns.Json.Decode(raw)
      ns.Live:DispatchFrame({ type = 2, payload = framePayload })
    end

    -- 4. Duplicate final frame must NOT print a second notice.
    ns.Live:DispatchFrame({ type = 2, payload = ns.Json.Decode(${JSON.stringify(jsonPayloads[jsonPayloads.length - 1])}) })

    -- 5. Verify AutoShowWhatsNew does NOT fire after restore.
    ns.Window.AutoShowWhatsNew = function(self)
      if ns.db.prefs.seenVersion == ns.ADDON_VERSION then return end
      whatsNewShown = whatsNewShown + 1
    end
    ns.Window:AutoShowWhatsNew()

    -- 6. User delete appends to forgotten & pendingForget, while automatic DropOldest does not.
    local evictedCandidate = { id = "c-evict-me", title = "Oldest", created = 1, updated = 1, messages = { { id = "ev1", question = "q", status = "done", t = 1 } } }
    table.insert(ns.db.chats, evictedCandidate)
    assert(ns.Chats:DropOldest("c-manual") == true, "DropOldest should evict c-evict-me")
    local hasEvictedForgotten = false
    for _, fid in ipairs(ns.db.forgotten or {}) do if fid == "c-evict-me" then hasEvictedForgotten = true end end
    assert(not hasEvictedForgotten, "DropOldest must not create a forgotten tombstone")

    -- 7. FinishSync("failed") clears inflightForget for that sync id.
    ns.Core.syncs["sync-fail-1"] = { id = "sync-fail-1", t = time() }
    ns.Core.inflightForget["sync-fail-1"] = { "c-newer-del" }
    ns.Core:FinishSync("sync-fail-1", "failed")
    assert(ns.Core.inflightForget["sync-fail-1"] == nil, "FinishSync failed must clear inflightForget")

    ns.Chats:Delete("c-auto")
    local hasAutoForgotten = false
    for _, fid in ipairs(ns.db.forgotten or {}) do if fid == "c-auto" then hasAutoForgotten = true end end

    local fn = ns.Chats:Get("fn:Sylvanas-Windrunner")
    local manual = ns.Chats:Get("c-manual")
    RESULT = table.concat({
      tostring(initialToken:match("^db%-") ~= nil),
      tostring(initialFresh),
      tostring(ns.db.dbFresh),
      tostring(ns.Personas:Current().id),
      tostring(ns.Chats:Get(emptyDefault.id) == nil),
      tostring(fn ~= nil and fn.fieldNotes == true and #fn.messages == 2 and fn.messages[1].id == "fn-1" and fn.messages[2].id == "fn-post"),
      tostring(manual ~= nil and manual.icon == "Interface\\\\Icons\\\\INV_Misc_Gear_01" and manual.iconManual == true),
      tostring(ns.db.prefs.seenVersion == ns.ADDON_VERSION and whatsNewShown == 0),
      tostring(ns.db.pendingForget and #ns.db.pendingForget == 2 and ns.db.pendingForget[1] == "c-newer-del" and ns.db.pendingForget[2] == "c-auto"),
      tostring(hasAutoForgotten),
      tostring(#printed),
      printed[1] or "",
      tostring(ns.Live.app.state),
    }, "\t")
  `;

  const out = runLua(
    script,
    {},
    [
      'core/Locale.lua',
      'core/Json.lua',
      'core/CharKey.lua',
      'core/Personas.lua',
      'core/Chats.lua',
      'transport/Uplink.lua',
      'transport/Live.lua',
      'core/Core.lua',
    ],
    `
      unpack = unpack or table.unpack
      strtrim = function(s) return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", "")) end
      time = function() return 1700000005 end
      GetTime = function() return 10 end
      GetLocale = function() return "enUS" end
      UnitName = function() return "Sylvanas" end
      UnitFactionGroup = function() return "Horde" end
      GetRealmName = function() return "Windrunner" end
      C_Timer = { After = function() end, NewTicker = function() return { Cancel = function() end } end }
      CreateFrame = function()
        return { RegisterEvent = function() end, SetScript = function() end }
      end
      SlashCmdList = {}
    `,
  );

  const [
    hasToken, initialFresh, dbFreshAfter, personaId, droppedEmpty, hasFn, hasManual,
    noWhatsNew, forgetUpdated, autoForgotten, printCount, notice, liveState,
  ] = out.split('\t');

  assert.equal(hasToken, 'true');
  assert.equal(initialFresh, 'true');
  assert.equal(dbFreshAfter, 'nil');
  assert.equal(personaId, 'rizzik');
  assert.equal(droppedEmpty, 'true');
  assert.equal(hasFn, 'true');
  assert.equal(hasManual, 'true');
  assert.equal(noWhatsNew, 'true');
  assert.equal(forgetUpdated, 'true');
  assert.equal(autoForgotten, 'true');
  assert.equal(printCount, '1', `expected single restore notice, got ${printCount}: ${notice}`);
  assert.match(notice, /ledger/i);
  assert.doesNotMatch(notice, /\b(?:JSON|MCP|ACP|LLM|API|SavedVariables|dbToken|\.ttf)\b/i);
  assert.equal(liveState, 'ready');
});

test('ACP session re-binding keeps existing session on restored chatId + assistant and resetSession purges forgotten chat', async () => {
  const dir = tmp();
  const storeFile = path.join(dir, 'acp-sessions.json');
  const scriptPath = path.join(dir, 'fake-agent.mjs');
  fs.writeFileSync(scriptPath, `
    import readline from 'node:readline';
    let sessionSeq = 0;
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('close', () => process.exit(0));
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + (++sessionSeq) } });
      } else if (msg.method === 'session/load') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
      } else if (msg.method === 'session/prompt') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });
  `);

  const engine = createAcpEngine({ storeFile });
  try {
    const turn1 = await engine.prompt({
      provider: 'claude-code',
      sessionKey: 'c-restored-1',
      bin: process.execPath,
      args: [scriptPath],
      cwd: dir,
      shell: false,
      anchoredPrefix: 'fizzi-prefix-v1',
      prompt: 'First question',
    });
    assert.equal(turn1.sessionId, 'sess-1');

    // Matching restored chatId + assistant persona anchoredPrefix reuses sess-1 (zero rollover).
    const turn2 = await engine.prompt({
      provider: 'claude-code',
      sessionKey: 'c-restored-1',
      bin: process.execPath,
      args: [scriptPath],
      cwd: dir,
      shell: false,
      anchoredPrefix: 'fizzi-prefix-v1',
      prompt: 'Follow-up after wipe restore',
    });
    assert.equal(turn2.sessionId, 'sess-1');
    assert.equal(turn2.reusedSession, true);

    // resetSession invoked via forget tombstone removes the session from disk.
    engine.resetSession('c-restored-1');
    const persisted = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    assert.equal(Object.values(persisted.sessions).some((s) => s.chatId === 'c-restored-1'), false);
  } finally {
    await engine.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
