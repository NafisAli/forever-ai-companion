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
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { parseRequest } from '../src/uplink/watcher.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { runLua } from './helpers.js';
import { run as runHarness } from './context-sync-harness.js';
import { runUiLua } from './wow-ui-harness.js';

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

test('turn dispatcher offered Chat Restore matrix: check/send, tiers, exclude have/fnHave, retry not blocked by restoredTokens, no auto-restore on ask/tip/sync', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcripts = createTranscriptStore({ file: path.join(dir, 'transcripts.json') });
  const forgottenSessions = [];
  const forgetSessionFn = (id) => forgottenSessions.push(id);

  // Seed 20 chats + Field Notes for Arthas.
  transcripts.recordTurn({
    charKey: 'Arthas-Menethil',
    chatId: 'fn:Arthas-Menethil',
    fieldNotes: true,
    assistant: 'rizzik',
    message: { id: 'fn-old-1', question: 'Level 10', answer: 'Train skills.', status: 'done', t: 50, proactive: { kind: 'level', key: 'level:10' } },
  });
  transcripts.recordTurn({
    charKey: 'Arthas-Menethil',
    chatId: 'fn:Arthas-Menethil',
    fieldNotes: true,
    assistant: 'rizzik',
    message: { id: 'fn-post-1', question: 'Level 12', answer: 'Post-wipe tip.', status: 'done', t: 150, proactive: { kind: 'level', key: 'level:12' } },
  });
  for (let i = 1; i <= 19; i++) {
    transcripts.recordTurn({
      charKey: 'Arthas-Menethil',
      chatId: `c-${i}`,
      title: `Chat ${i}`,
      assistant: 'rizzik',
      message: { id: `m-${i}`, question: `Q${i}`, answer: `A${i}`, status: 'done', t: 100 + i },
    });
  }

  // 1. parseRequest accepts op="hello" without question.
  const helloParsed = parseRequest(Buffer.from(JSON.stringify({ id: 'h-1', op: 'hello', restore: 'check', charKey: 'Arthas-Menethil', dbToken: 'db-a' })));
  assert.equal(helloParsed.op, 'hello');
  assert.equal(helloParsed.restore, 'check');
  assert.equal(helloParsed.question, '');

  const submitWith = (downlink, req, extra = {}) => createTurnDispatcher({
    cfg: { provider: 'claude-code' },
    downlink,
    system: 'sys',
    contextCache: {},
    transcripts,
    usageLedger: null,
    forgetSessionFn,
    askFn: async () => ({ text: 'Answer.', model: 'claude' }),
    ...extra,
  }).submit(req);

  // 2. Question, proactive tip, and Ambient Sync NEVER trigger CONTROL(restore), even with dbFresh=true.
  const dlAsk = makeMockDownlink({ tier: 'full' });
  await submitWith(dlAsk, {
    id: 'ask-after-wipe',
    question: 'Where to go?',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-0',
    dbFresh: true,
    chat: { id: 'c-post-ask', title: 'Post wipe ask' },
    context: { character: { name: 'Arthas', level: 12 } },
    hashes: {},
    sync: contextSyncToken({}),
  });
  assert.equal(dlAsk.controls.some((c) => c.kind === 'restore'), false, 'question must never restore');

  const dlTip = makeMockDownlink({ tier: 'full' });
  await submitWith(dlTip, {
    id: 'tip-after-wipe',
    proactive: { kind: 'level', key: 'level:14', level: 14 },
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-0',
    dbFresh: true,
    chat: { id: 'fn:Arthas-Menethil', title: 'Field Notes' },
    context: { character: { name: 'Arthas', level: 14 } },
    hashes: {},
    sync: contextSyncToken({}),
  });
  assert.equal(dlTip.controls.some((c) => c.kind === 'restore'), false, 'tip must never restore');

  const dlSync = makeMockDownlink({ tier: 'full' });
  await submitWith(dlSync, {
    id: 'sync-after-wipe',
    op: 'sync',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-0',
    dbFresh: true,
    forget: ['c-19'],
    context: { character: { name: 'Arthas', level: 14 } },
    hashes: {},
    sync: contextSyncToken({}),
  });
  assert.equal(dlSync.controls.some((c) => c.kind === 'restore'), false, 'Ambient Sync must never restore');
  assert.deepEqual(forgottenSessions, ['c-19'], 'Ambient Sync still carries forget tombstones');

  // 3. Brand-new character (0 stored chats) -> restore="none", count=0, no restore frames.
  const dlAlt = makeMockDownlink({ tier: 'full' });
  await submitWith(dlAlt, { id: 'h-alt', op: 'hello', restore: 'check', charKey: 'BrandNew-Alt', dbToken: 'db-alt' });
  assert.deepEqual(dlAlt.controls, [{ kind: 'ack', id: 'h-alt', op: 'hello', restore: 'none', count: 0 }]);

  // 4. final-only budget tier -> restore="deferred", no restore frames.
  const dlFinal = makeMockDownlink({ tier: 'final-only' });
  await submitWith(dlFinal, { id: 'h-fin', op: 'hello', restore: 'check', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-1' });
  assert.deepEqual(dlFinal.controls, [{ kind: 'ack', id: 'h-fin', op: 'hello', restore: 'deferred' }]);

  // 5. check at full tier: caps at 16 chats, excludes have & fnHave, sends NO CONTROL(restore).
  const dlCheckFull = makeMockDownlink({ tier: 'full' });
  await submitWith(dlCheckFull, {
    id: 'h-chk-full',
    op: 'hello',
    restore: 'check',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-1',
    have: ['c-post-ask'],
    fnHave: ['fn-post-1', 'tip-after-wipe'],
  });
  assert.deepEqual(dlCheckFull.controls, [{ kind: 'ack', id: 'h-chk-full', op: 'hello', restore: 'available', count: 16 }]);

  // 6. check at phase-only tier: caps at 6 chats, and send delivers exact count (6) without assistant field.
  const dlCheckPhase = makeMockDownlink({ tier: 'phase-only' });
  await submitWith(dlCheckPhase, {
    id: 'h-chk-ph',
    op: 'hello',
    restore: 'check',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-1',
    have: ['c-post-ask'],
    fnHave: ['fn-post-1', 'tip-after-wipe'],
  });
  assert.deepEqual(dlCheckPhase.controls, [{ kind: 'ack', id: 'h-chk-ph', op: 'hello', restore: 'available', count: 6 }]);

  const dlSendPhase = makeMockDownlink({ tier: 'phase-only' });
  await submitWith(dlSendPhase, {
    id: 'h-snd-ph',
    op: 'hello',
    restore: 'send',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-1',
    have: ['c-post-ask'],
    fnHave: ['fn-post-1', 'tip-after-wipe'],
  });
  const phaseRestores = dlSendPhase.controls.filter((c) => c.kind === 'restore');
  const phaseAck = dlSendPhase.controls.find((c) => c.kind === 'ack');
  assert.ok(phaseRestores.length >= 1 && phaseRestores.length <= 4);
  assert.equal(phaseRestores.reduce((sum, f) => sum + f.chats.length, 0), 6);
  assert.equal(phaseRestores.every((f) => f.assistant === undefined), true, 'old assistant is not sent in CONTROL(restore)');
  const fnChat = phaseRestores.flatMap((f) => f.chats).find((c) => c.id === 'fn:Arthas-Menethil');
  assert.ok(fnChat, 'Field Notes included because fn-old-1 is not in fnHave');
  assert.deepEqual(fnChat.messages.map((m) => m.id), ['fn-old-1'], 'post-wipe Field Notes entries excluded');
  assert.equal(phaseAck.restore, 'sent');
  assert.equal(phaseAck.count, 6);

  // 7. restoredTokens MUST NOT block Try again (even if markTokenRestored was called or send already succeeded).
  transcripts.markTokenRestored('Arthas-Menethil', null, 'db-wipe-1');
  const alreadyIds = phaseRestores.flatMap((f) => f.chats.filter((c) => !c.fieldNotes).map((c) => c.id));
  const dlRetry = makeMockDownlink({ tier: 'full' });
  await submitWith(dlRetry, {
    id: 'h-retry',
    op: 'hello',
    restore: 'send',
    charKey: 'Arthas-Menethil',
    dbToken: 'db-wipe-1',
    have: ['c-post-ask', ...alreadyIds],
    fnHave: ['fn-old-1', 'fn-post-1', 'tip-after-wipe'],
  });
  const retryChats = dlRetry.controls.filter((c) => c.kind === 'restore').flatMap((f) => f.chats);
  assert.ok(retryChats.length > 0, 'Try again must send remaining chats even if dbToken is in restoredTokens');
  assert.equal(retryChats.some((c) => alreadyIds.includes(c.id)), false, 'already arrived chats are omitted on retry');
  assert.equal(retryChats.some((c) => c.id === 'fn:Arthas-Menethil'), false, 'Field Notes with all messages already in fnHave is omitted');
  assert.equal(dlRetry.controls.find((c) => c.kind === 'ack').restore, 'sent');

  // 8. Partial mid-bundle failure (failAt: 1 with >=2 frames) sends restore="failed" if possible and never blocks retry.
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
  const dlFail = makeMockDownlink({ tier: 'full', failAt: 1 });
  const failRes = await submitWith(dlFail, { id: 'h-fail', op: 'hello', restore: 'send', charKey: 'Arthas-Menethil', dbToken: 'db-wipe-fail' }, { transcripts: bigStore });
  assert.equal(dlFail.controls.filter((c) => c.kind === 'restore').length, 1, 'part 1 emitted before mid-bundle failure');
  assert.equal(failRes.restore, 'failed');

  // 9. legacyCharKey + forget on check & send purges deleted chat and preserves legacy chats.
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
  const dlLegCheck = makeMockDownlink({ tier: 'full' });
  await submitWith(
    dlLegCheck,
    { id: 'h-leg-chk', op: 'hello', restore: 'check', charKey: 'Legacy-New', legacyCharKey: 'Legacy-Old', dbToken: 'db-leg-1', forget: ['c-leg-drop'] },
    { transcripts: legStore },
  );
  assert.deepEqual(dlLegCheck.controls, [{ kind: 'ack', id: 'h-leg-chk', op: 'hello', restore: 'available', count: 1 }]);
  const dlLegSend = makeMockDownlink({ tier: 'full' });
  await submitWith(
    dlLegSend,
    { id: 'h-leg-snd', op: 'hello', restore: 'send', charKey: 'Legacy-New', legacyCharKey: 'Legacy-Old', dbToken: 'db-leg-1' },
    { transcripts: legStore },
  );
  const legRestored = dlLegSend.controls.filter((c) => c.kind === 'restore').flatMap((f) => f.chats.map((c) => c.id));
  assert.deepEqual(legRestored, ['c-leg-keep']);
  const legRaw = JSON.parse(fs.readFileSync(legFile, 'utf8'));
  assert.equal(legRaw.characters['Legacy-Old'], undefined, 'migrated legacy bucket removed with no phantom bucket');
  assert.equal(dlLegSend.controls.find((c) => c.kind === 'restore').id, 'h-leg-snd', 'CONTROL(restore) carries req.id');
  assert.ok(forgottenSessions.includes('c-leg-drop'));
});

test('turn dispatcher sync with stale contextCache still restores immediately on packet #1 and records done/partial turns', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcripts = createTranscriptStore({ file: path.join(dir, 'transcripts.json') });
  const dl = makeMockDownlink({ tier: 'full' });
  let askCount = 0;

  let cancelTurnStarted;
  const turnStarted = new Promise((r) => { cancelTurnStarted = r; });
  let releaseCancelTurn;
  const cancelGate = new Promise((r) => { releaseCancelTurn = r; });

  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'claude-code' },
    downlink: dl,
    contextCache: {},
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
  t.after(() => dispatcher.stop());

  // Complete a first turn -> recorded with topicIcon.
  await dispatcher.submit({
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
  await createTurnDispatcher({
    cfg: { provider: 'echo' },
    downlink: dlEcho,
    system: 'sys',
    contextCache: {},
    transcripts,
    usageLedger: null,
    askFn: async () => ({ text: 'echoed', model: 'echo' }),
  }).submit({ id: 'q-echo', question: 'echo test', charKey: 'Varian-Wrynn', chat: { id: 'c-echo' }, context: { character: { name: 'Varian' } } });
  assert.equal(transcripts.getRestoreBundle('Varian-Wrynn', null).chats.some((c) => c.id === 'c-echo'), false);

  // Stale contextCache triggers resync on op="sync" and does NOT restore automatically (#98).
  dl.controls.length = 0;
  await dispatcher.submit({
    id: 's-wipe',
    op: 'sync',
    charKey: 'Varian-Wrynn',
    dbToken: 'db-fresh-sync',
    dbFresh: true,
    context: { character: { name: 'Varian', level: 10 } },
    sync: 'deadbeef', // mismatch forces resync
  });
  assert.deepEqual(dl.controls.map((c) => c.kind), ['resync'], 'Ambient Sync must not restore automatically');

  // Cancelled turn with partial reply records status='cancelled' with partial text.
  const cancelTurn = dispatcher.submit({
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
  await dispatcher.submit({ id: 'q-cancel', cancel: true });
  releaseCancelTurn();
  await cancelTurn;
  const afterCancel = transcripts.getRestoreBundle('Varian-Wrynn', null);
  const cancelledChat = afterCancel.chats.find((c) => c.id === 'c-cancel');
  assert.ok(cancelledChat);
  assert.equal(cancelledChat.messages[0].status, 'cancelled');
  assert.match(cancelledChat.messages[0].answer, /Partial wisdom/);
});

test('end-to-end Metric Font .ttf Downlink -> Lua Live/Core/Chats accepted restore, icons, chosen assistant stays, seenVersion, forget, and single diegetic notice', (t) => {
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
    assert.equal(decoded.payload.assistant, undefined);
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

    -- Player picks Fizzi (different from pre-wipe Rizzik!): chosen assistant must stay Fizzi.
    ns.Personas:Set("fizzi")
    assert(ns.Core:CharData().restore == "open", "first assistant pick opens per-character restore check")

    -- 0. Unsolicited CONTROL(restore) before the player clicks Restore chats is ignored.
    ns.Live:DispatchFrame({ type = 2, payload = { kind = "restore", dbToken = "db-lua-e2e", part = 1, total = 1, chats = { { id = "c-early", title = "Early", messages = { { id = "x", question = "q", answer = "a" } } } } } })
    assert(ns.Chats:Get("c-early") == nil, "must not import before player accepts")

    -- Player accepts Restore chats.
    ns.Core.restore.phase = "restoring"
    ns.Core.restore.accepted = true

    -- 1. Mismatched dbToken frame is ignored.
    ns.Live:DispatchFrame({ type = 2, payload = { kind = "restore", dbToken = "wrong-token", part = 1, total = 1, chats = { { id = "c-bad", title = "Bad", messages = { { id = "x", question = "q", answer = "a" } } } } } })
    assert(ns.Chats:Get("c-bad") == nil, "mismatched dbToken must be ignored")

    -- 2. Forged forgotten chat inside valid frame is ignored, and part < total keeps CharData().restore == "open".
    ns.Live:DispatchFrame({ type = 2, payload = { kind = "restore", id = "req-1", dbToken = "db-lua-e2e", part = 1, total = 99, chats = { { id = "c-deleted", title = "Deleted", messages = { { id = "x", question = "q", answer = "a" } } } } } })
    assert(ns.Chats:Get("c-deleted") == nil, "forgotten chat must not revive")
    assert(ns.Core:CharData().restore == "open", "part < total must keep restore open until every part arrives")
    assert(#ns.db.pendingForget == 1 and ns.db.pendingForget[1] == "c-newer-del", "CONTROL(restore) must ack only matching req.id and preserve unrelated pendingForget")

    -- Reset received tracking for the real multi-part bundle.
    ns.Core.restore.received = {}
    ns.Core.restore.total = nil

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
      tostring(ns.Core:CharData().restore),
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
    hasToken, initialFresh, restoreAfter, personaId, droppedEmpty, hasFn, hasManual,
    noWhatsNew, forgetUpdated, autoForgotten, printCount, notice, liveState,
  ] = out.split('\t');

  assert.equal(hasToken, 'true');
  assert.equal(initialFresh, 'nil', 'dbFresh is no longer set');
  assert.equal(restoreAfter, 'done');
  assert.equal(personaId, 'fizzi', 'player chosen assistant stays Fizzi');
  assert.equal(droppedEmpty, 'true');
  assert.equal(hasFn, 'true');
  assert.equal(hasManual, 'true');
  assert.equal(noWhatsNew, 'true');
  assert.equal(forgetUpdated, 'true');
  assert.equal(autoForgotten, 'true');
  assert.equal(printCount, '1', `expected single restore notice, got ${printCount}: ${notice}`);
  assert.match(notice, /workshop/i, 'notice uses chosen assistant Fizzi voice');
  assert.doesNotMatch(notice, /\b(?:JSON|MCP|ACP|LLM|API|SavedVariables|dbToken|\.ttf|sync)\b/i);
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

// --- #98: Offered Chat Restore addon + UI acceptance tests ------------------------------------------

const RESTORE_HARNESS_EXTRA = `
  function WIPE_SETUP(opts)
    opts = opts or {}
    SETUP({ voice = opts.voice ~= false, ready = opts.ready ~= false })
    -- SETUP sets persona "fizzi" by default; clear it to simulate a real wipe.
    ns.db = { chats = {}, prefs = {}, personas = {}, chars = {} }
    ns.Chats:Init()
    ns.Live.app = { state = opts.appState or "ready" }
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core.characterReady = false
    ns.Core.loading = false
    ns.Proactive = ns.Proactive or {
      paused = false,
      Paused = function(self) return self.paused == true end,
      SetPaused = function(self, on) self.paused = on and true or false end,
      Quiet = function() return ns.Personas:Chosen() and not (InCombatLockdown and InCombatLockdown()) and not (UnitIsAFK and UnitIsAFK("player")) end,
      AppReady = function() return ns.Live:AppState() == "ready" end,
    }
    ns.AmbientSync = ns.AmbientSync or {
      enabled = opts.ambient ~= false,
      Enabled = function(self) return self.enabled == true end,
    }
    ns.AmbientSync.enabled = (opts.ambient ~= false)
    ns.Proactive.paused = (opts.paused == true)
    ns.Core:OnCharacterKey(ns.CharKey.Current())
  end
`;

test('after a simulated wipe with no assistant chosen, nothing is sent with Ambient Sync on or off; upgrades and switches send none', () => {
  for (const ambient of [true, false]) {
    const { r, sent } = runHarness(`
      WIPE_SETUP({ voice = true, ambient = ${ambient} })
      ADVANCE(180); PUMP()
      FINISH({ chosen = tostring(ns.Personas:Chosen()), restore = tostring(ns.Core:CharData().restore) })
    `, undefined, RESTORE_HARNESS_EXTRA);
    assert.equal(sent.length, 0, `nothing sent when no assistant chosen (ambient=${ambient})`);
    assert.equal(r.chosen, 'false');
    assert.equal(r.restore, 'nil');
  }

  // Existing character that already has an assistant (upgrade from 2.2.x) or switches assistant sends NO hello.
  const { r: up, sent: upSent } = runHarness(`
    WIPE_SETUP({ voice = true })
    ns.db.personas[ns.CharKey.Current()] = "fizzi"
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(20); PUMP()
    -- Switching assistants later must not send a hello either.
    ns.Personas:Set("rizzik")
    ADVANCE(20); PUMP()
    FINISH({ cur = ns.Personas:Current().id, restore = tostring(ns.Core:CharData().restore) })
  `, undefined, RESTORE_HARNESS_EXTRA);
  assert.equal(upSent.length, 0);
  assert.equal(up.cur, 'rizzik');
  assert.equal(up.restore, 'nil');
});

test('every route to a first assistant sends one hello (with Ambient Sync on, off, and paused); /ai <question> goes first', () => {
  const routes = [
    { name: 'chooser', lua: 'ns.Window:PickPersona("fizzi")', ambient: true, paused: false },
    { name: 'options', lua: 'ns.Personas:Set("rizzik")', ambient: false, paused: false },
    { name: 'slash-assistant', lua: 'SlashCmdList.FOREVERAICOMPANION("assistant fizzi")', ambient: true, paused: true },
    { name: 'slash-question', lua: 'SlashCmdList.FOREVERAICOMPANION("Where is Hogger?")', ambient: false, paused: false },
  ];

  for (const route of routes) {
    const { r, sent } = runHarness(`
      WIPE_SETUP({ voice = true, ambient = ${route.ambient}, paused = ${route.paused} })
      ${route.lua}
      PUMP()
      ADVANCE(1); PUMP()
      -- Verify switching assistants right after does not trigger a second hello.
      local beforeCount = #SPOKEN
      ns.Personas:Set(ns.Personas:Current().id == "fizzi" and "rizzik" or "fizzi")
      ADVANCE(2); PUMP()
      FINISH({ restore = tostring(ns.Core:CharData().restore), helloInFlight = tostring(ns.Core.hello ~= nil), extra = #SPOKEN - beforeCount })
    `, undefined, RESTORE_HARNESS_EXTRA);

    assert.equal(r.restore, 'open', route.name);
    assert.equal(r.helloInFlight, 'true', route.name);
    assert.equal(r.extra, '0', `${route.name}: switching assistants must not send another hello`);

    if (route.name === 'slash-question') {
      assert.equal(sent.length, 2, 'question first, then one hello');
      assert.equal(sent[0].req.question, 'Where is Hogger?', 'question goes first');
      assert.equal(sent[1].req.op, 'hello', 'hello goes second');
      assert.equal(sent[1].req.restore, 'check');
      assert.ok(Array.isArray(sent[1].req.have) && sent[1].req.have.length === 1, 'new post-wipe chat from /ai <question> is excluded via req.have');
    } else {
      assert.equal(sent.length, 1, `${route.name}: exactly one hello`);
      assert.equal(sent[0].req.op, 'hello', route.name);
      assert.equal(sent[0].req.restore, 'check', route.name);
    }
  }
});

test('new character (none) settles permanently; final-only (deferred) shows no popup and re-checks next login', () => {
  const { r, sent } = runHarness(`
    WIPE_SETUP({ voice = true })
    ns.Personas:Set("fizzi")
    ADVANCE(0.5); PUMP()
    local id1 = ns.Core.hello.id
    -- Companion says none -> settles permanently.
    ns.Core:ApplyControl({ kind = "ack", id = id1, op = "hello", restore = "none", count = 0 })
    local afterNone = ns.Core:CharData().restore
    local popupShownNone = (ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown()) and true or false
    -- Simulate next login: must NOT check again.
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(30); PUMP()

    -- Now simulate a second character getting final-only ("deferred").
    UnitName = function() return "Jaina" end
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ns.Personas:Set("fizzi")
    ADVANCE(0.5); PUMP()
    local id2 = ns.Core.hello.id
    ns.Core:ApplyControl({ kind = "ack", id = id2, op = "hello", restore = "deferred" })
    local afterDef = ns.Core:CharData().restore
    local phaseDef = ns.Core.restore.phase
    local popupShownDef = (ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown()) and true or false
    -- Next login for Jaina MUST check again.
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(0.5); PUMP()
    local rechecked = ns.Core.hello ~= nil
    FINISH({
      afterNone = afterNone, popupShownNone = tostring(popupShownNone),
      afterDef = afterDef, phaseDef = phaseDef, popupShownDef = tostring(popupShownDef),
      rechecked = tostring(rechecked),
    })
  `, undefined, RESTORE_HARNESS_EXTRA);

  assert.equal(r.afterNone, 'done');
  assert.equal(r.popupShownNone, 'false');
  assert.equal(r.afterDef, 'open');
  assert.equal(r.phaseDef, 'deferred');
  assert.equal(r.popupShownDef, 'false');
  assert.equal(r.rechecked, 'true');
  assert.equal(sent.length, 3, '1 for Sharp (none) + 1 for Jaina (deferred) + 1 for Jaina next login');
});

test('two characters after a wipe get independent popups; Start fresh settles without deleting companion copy; closing/relog keeps offer open with post-wipe chats excluded', () => {
  const { r, sent } = runHarness(`
    WIPE_SETUP({ voice = true })
    ns.Window:Show()

    -- Character A: Sharp-Forever -> picks Fizzi -> offered 3 chats -> clicks Restore chats.
    ns.Personas:Set("fizzi")
    ADVANCE(0.5); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = ns.Core.hello.id, op = "hello", restore = "available", count = 3 })
    local charAOffer = tostring(ns.Window.restoreFrame and ns.Window.restoreFrame:IsShown())
    ns.Window.restoreFrame.primaryBtn:Click()
    PUMP()
    local sendIdA = ns.Core.hello.id
    ns.Core:ApplyControl({
      kind = "restore", id = sendIdA, dbToken = ns.db.dbToken, part = 1, total = 1,
      chats = {
        { id = "ca-1", title = "A1", messages = { { id = "ma1", question = "q1", answer = "a1" } } },
        { id = "ca-2", title = "A2", messages = { { id = "ma2", question = "q2", answer = "a2" } } },
        { id = "ca-3", title = "A3", messages = { { id = "ma3", question = "q3", answer = "a3" } } },
      },
    })
    local charADone = ns.Core:CharData().restore

    -- Character B: Thrall-Forever -> logs in, nothing sent until assistant picked.
    UnitName = function() return "Thrall" end
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(20); PUMP()
    local charBSentBeforePick = #SPOKEN

    -- Thrall picks Rizzik -> offered 2 chats -> closes popup (dismisses for this session).
    ns.Personas:Set("rizzik")
    ADVANCE(0.5); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = ns.Core.hello.id, op = "hello", restore = "available", count = 2 })
    local charBOffer1 = tostring(ns.Window.restoreFrame and ns.Window.restoreFrame:IsShown())
    ns.Window:DismissRestorePrompt()
    local charBAfterDismiss = ns.Core:CharData().restore
    local charBHidden = tostring(not ns.Window.restoreFrame:IsShown())

    -- Thrall chats in the meantime (new post-wipe chat created).
    local newChat = ns.Chats:New()
    ns.Chats:AddMessage(newChat, { id = "post-m1", question = "Post wipe question", answer = "Post wipe answer", status = "done", t = 200 })

    -- Simulate /reload / relog for Thrall: offer returns and req.have includes newChat.id!
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(0.5); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = ns.Core.hello.id, op = "hello", restore = "available", count = 2 })
    local charBOffer2 = tostring(ns.Window.restoreFrame and ns.Window.restoreFrame:IsShown())

    -- Thrall clicks Start fresh -> settles, restores nothing, not offered at next login.
    ns.Window.restoreFrame.secondaryBtn:Click()
    local charBAfterFresh = ns.Core:CharData().restore
    local charBFreshHidden = tostring(not ns.Window.restoreFrame:IsShown())
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(20); PUMP()
    local charBRelogHello = tostring(ns.Core.hello ~= nil)

    FINISH({
      charAOffer = charAOffer, charADone = charADone,
      charBSentBeforePick = charBSentBeforePick,
      charBOffer1 = charBOffer1, charBAfterDismiss = charBAfterDismiss, charBHidden = charBHidden,
      charBOffer2 = charBOffer2, charBAfterFresh = charBAfterFresh, charBFreshHidden = charBFreshHidden,
      charBRelogHello = charBRelogHello, newChatId = newChat.id,
    })
  `, undefined, RESTORE_HARNESS_EXTRA);

  assert.equal(r.charAOffer, 'true');
  assert.equal(r.charADone, 'done');
  assert.equal(r.charBSentBeforePick, '2', 'only Char A check + send; zero sent for Char B before pick');
  assert.equal(r.charBOffer1, 'true');
  assert.equal(r.charBAfterDismiss, 'open', 'closing popup keeps check open');
  assert.equal(r.charBHidden, 'true');
  assert.equal(r.charBOffer2, 'true', 'offer returns after reload/relog');
  assert.equal(r.charBAfterFresh, 'done', 'Start fresh settles check');
  assert.equal(r.charBFreshHidden, 'true');
  assert.equal(r.charBRelogHello, 'false', 'Start fresh is not offered again at next login');

  // Verify Thrall's post-reload check carried newChatId in req.have.
  const thrallRelogCheck = sent[3].req;
  assert.equal(thrallRelogCheck.op, 'hello');
  assert.equal(thrallRelogCheck.restore, 'check');
  assert.ok(Array.isArray(thrallRelogCheck.have) && thrallRelogCheck.have.includes(r.newChatId));
});

test('partial restore keeps arrived chats, stalls after 45s with Try again, and completes without duplicates', () => {
  const { r, sent } = runHarness(`
    WIPE_SETUP({ voice = true })
    ns.Window:Show()
    ns.Personas:Set("fizzi")
    ADVANCE(0.5); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = ns.Core.hello.id, op = "hello", restore = "available", count = 3 })
    ns.Window.restoreFrame.primaryBtn:Click()
    PUMP()
    local sendId1 = ns.Core.hello.id
    local workingShown = tostring(ns.Window.restoreFrame:IsShown() and not ns.Window.restoreFrame.primaryBtn:IsShown())

    -- Only part 1 of 2 arrives (2 chats).
    ns.Core:ApplyControl({
      kind = "restore", id = sendId1, dbToken = ns.db.dbToken, part = 1, total = 2,
      chats = {
        { id = "cp-1", title = "Part1 A", messages = { { id = "pm1", question = "q1", answer = "a1" } } },
        { id = "cp-2", title = "Part1 B", messages = { { id = "pm2", question = "q2", answer = "a2" } } },
      },
    })
    local afterPart1Restore = ns.Core:CharData().restore

    -- 44 seconds: still waiting, not stalled yet.
    ADVANCE(44)
    local phaseAt44 = ns.Core.restore.phase

    -- 45+ seconds with no new part -> stalls, keeps cp-1 & cp-2, offers Try again.
    ADVANCE(2)
    local phaseAt46 = ns.Core.restore.phase
    local retryLabel = ns.Window.restoreFrame.primaryBtn:GetText()
    local bodyStalled = ns.Window.restoreFrame.body:GetText()
    local keptPart1 = tostring(ns.Chats:Get("cp-1") ~= nil and ns.Chats:Get("cp-2") ~= nil)

    -- Click Try again -> sends hello(send) with have=["cp-1","cp-2"].
    ns.Window.restoreFrame.primaryBtn:Click()
    PUMP()
    local sendId2 = ns.Core.hello.id

    -- Even if companion resends cp-2 alongside cp-3, zero duplicates are created.
    ns.Core:ApplyControl({
      kind = "restore", id = sendId2, dbToken = ns.db.dbToken, part = 1, total = 1,
      chats = {
        { id = "cp-2", title = "Part1 B", messages = { { id = "pm2", question = "q2", answer = "a2" } } },
        { id = "cp-3", title = "Part2 C", messages = { { id = "pm3", question = "q3", answer = "a3" } } },
      },
    })
    local finalRestore = ns.Core:CharData().restore
    local finalClosed = tostring(not ns.Window.restoreFrame:IsShown())
    local countChats = #ns.db.chats
    FINISH({
      workingShown = workingShown, afterPart1Restore = afterPart1Restore,
      phaseAt44 = phaseAt44, phaseAt46 = phaseAt46, retryLabel = retryLabel,
      bodyStalled = bodyStalled, keptPart1 = keptPart1,
      finalRestore = finalRestore, finalClosed = finalClosed, countChats = countChats,
    })
  `, undefined, RESTORE_HARNESS_EXTRA);

  assert.equal(r.workingShown, 'true');
  assert.equal(r.afterPart1Restore, 'open');
  assert.equal(r.phaseAt44, 'restoring');
  assert.equal(r.phaseAt46, 'stalled');
  assert.equal(r.retryLabel, 'Try again');
  assert.match(r.bodyStalled, /didn't come through/i);
  assert.equal(r.keptPart1, 'true');
  assert.equal(r.finalRestore, 'done');
  assert.equal(r.finalClosed, 'true');
  assert.equal(r.countChats, '3', '3 unique chats, zero duplicates');

  const retryReq = sent[2].req;
  assert.equal(retryReq.op, 'hello');
  assert.equal(retryReq.restore, 'send');
  assert.deepEqual([...retryReq.have].sort(), ['cp-1', 'cp-2']);
});

test('hello answer is read while Companion Window is closed; closed app adds no polling and resumes when ready', () => {
  const { r, sent } = runHarness(`
    WIPE_SETUP({ voice = true, appState = "closed" })
    -- Companion Window stays closed.
    local slotPolls = 0
    local queuedFrame = nil
    ns.Live:SetHooks({
      slotReader = function(_, cb)
        slotPolls = slotPolls + 1
        if queuedFrame then
          local f = queuedFrame
          queuedFrame = nil
          cb({ status = "ok", frame = f })
        else
          cb({ status = "empty" })
        end
      end,
      clock = {
        getTime = function() return NOW end,
        epoch = function() return math.floor(EPOCH) end,
        after = function(delay, fn) C_Timer.After(delay, fn) end,
      },
    })
    ns.Live.stopped = false
    ns.Live.pollState = "BACKGROUND_IDLE"

    -- Pick assistant via /ai assistant while window is closed and app is closed.
    SlashCmdList.FOREVERAICOMPANION("assistant fizzi")
    ADVANCE(60); PUMP()
    local pollsWhileAppClosed = slotPolls
    local triesWhileAppClosed = ns.Core.restore.tries
    local sentWhileAppClosed = #SPOKEN

    -- App becomes ready: check resumes automatically without opening the window!
    ns.Live:SetAppState("ready", nil)
    ADVANCE(0.05); PUMP()
    local helloId = ns.Core.hello and ns.Core.hello.id
    local stateWhileWaiting = ns.Live:ComputeSteadyState()

    -- Companion writes CONTROL(ack) into next Slot while window is STILL closed.
    queuedFrame = { type = 2, payload = { kind = "ack", id = helloId, op = "hello", restore = "available", count = 4, ts = math.floor(EPOCH), gen = 1 } }
    ADVANCE(1)
    local phaseAfterClosedPoll = ns.Core.restore.phase
    local countAfterClosedPoll = ns.Core.restore.count
    local stateAfterAck = ns.Live:ComputeSteadyState()
    local popupWhileClosed = tostring(ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown())

    -- Opening the Companion Window now shows the waiting popup.
    ns.Window:Show()
    local popupWhenOpen = tostring(ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown())

    FINISH({
      pollsWhileAppClosed = pollsWhileAppClosed,
      triesWhileAppClosed = triesWhileAppClosed,
      sentWhileAppClosed = sentWhileAppClosed,
      stateWhileWaiting = stateWhileWaiting,
      phaseAfterClosedPoll = phaseAfterClosedPoll,
      countAfterClosedPoll = countAfterClosedPoll,
      stateAfterAck = stateAfterAck,
      popupWhileClosed = popupWhileClosed,
      popupWhenOpen = popupWhenOpen,
    })
  `, undefined, RESTORE_HARNESS_EXTRA);

  assert.equal(r.pollsWhileAppClosed, '0', 'must not add polling while app and window are closed');
  assert.equal(r.triesWhileAppClosed, '0');
  assert.equal(r.sentWhileAppClosed, '0');
  assert.equal(r.stateWhileWaiting, 'AWAITING_ACK', 'Live polls Slots while hello awaits its ack');
  assert.equal(r.phaseAfterClosedPoll, 'offer', 'answer read while Companion Window is closed');
  assert.equal(r.countAfterClosedPoll, '4');
  assert.equal(r.stateAfterAck, 'BACKGROUND_IDLE', 'returns to idle once acked with window closed');
  assert.equal(r.popupWhileClosed, 'false');
  assert.equal(r.popupWhenOpen, 'true');
  assert.equal(sent.length, 1);
});

test('combat, AFK, loading screen, and unknown app status delay hello without costing tries; 3 unconfirmed tries stop silently until next login', () => {
  const { r, sent } = runHarness(`
    WIPE_SETUP({ voice = true, appState = "checking" })
    local combat, afk = false, false
    InCombatLockdown = function() return combat end
    UnitAffectingCombat = function() return combat end
    UnitIsAFK = function() return afk end

    -- 1. Unknown app status ("checking"): delays without costing a try.
    ns.Personas:Set("fizzi")
    ADVANCE(30); PUMP()
    local triesChecking = ns.Core.restore.tries
    local sentChecking = #SPOKEN

    -- 2. App ready, but in combat: delays without costing a try.
    combat = true
    ns.Live:SetAppState("ready", nil)
    ADVANCE(30); PUMP()
    local triesCombat = ns.Core.restore.tries
    local sentCombat = #SPOKEN

    -- 3. Out of combat, but AFK: delays without costing a try.
    combat = false; afk = true
    ADVANCE(30); PUMP()
    local triesAfk = ns.Core.restore.tries
    local sentAfk = #SPOKEN

    -- 4. Not AFK, but on a loading screen: delays without costing a try.
    afk = false; ns.Core.loading = true
    ADVANCE(30); PUMP()
    local triesLoading = ns.Core.restore.tries
    local sentLoading = #SPOKEN

    -- 5. All clear: sends 3 unconfirmed tries (each times out after 10s, retry after 6s) then stops silently.
    PRINTED = {}
    ns.Core.loading = false
    for _ = 1, 30 do
      ADVANCE(4)
      PUMP()
    end
    local finalTries = ns.Core.restore.tries
    local finalPhase = ns.Core.restore.phase
    local finalDbState = ns.Core:CharData().restore
    local printCount = #PRINTED

    FINISH({
      triesChecking = triesChecking, sentChecking = sentChecking,
      triesCombat = triesCombat, sentCombat = sentCombat,
      triesAfk = triesAfk, sentAfk = sentAfk,
      triesLoading = triesLoading, sentLoading = sentLoading,
      finalTries = finalTries, finalPhase = finalPhase,
      finalDbState = finalDbState, printCount = printCount,
    })
  `, undefined, RESTORE_HARNESS_EXTRA);

  assert.equal(r.triesChecking, '0');
  assert.equal(r.sentChecking, '0');
  assert.equal(r.triesCombat, '0');
  assert.equal(r.sentCombat, '0');
  assert.equal(r.triesAfk, '0');
  assert.equal(r.sentAfk, '0');
  assert.equal(r.triesLoading, '0');
  assert.equal(r.sentLoading, '0');
  assert.equal(r.finalTries, '3');
  assert.equal(r.finalPhase, 'gave_up');
  assert.equal(r.finalDbState, 'open', 'stays open for next login');
  assert.equal(r.printCount, '0', 'stops without a message');
  assert.equal(sent.length, 3, 'exactly 3 sent tries, then stops');
});

test('restore popup waits for window & combat, coordinates with What\'s New, supports Esc, uses assistant voice with zero "sync", in both Theme Modes', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { chats = {}, prefs = {}, personas = {}, chars = {} }
      ns.Theme:Init(true)
      ns.Chats:Init()
      ns.Live.app = { state = "ready" }
      ns.Core:ResetRestoreSession(ns.CharKey.Current())
      ns.Core:OnCharacterKey(ns.CharKey.Current())
      ns.Personas:Set("fizzi")

      -- Offer 5 earlier chats while Companion Window is closed.
      ns.Core.restore.phase = "offer"
      ns.Core.restore.count = 5
      ns.Window:MaybeShowRestorePrompt()
      local whenClosed = ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown()

      -- Open window while in combat -> popup waits.
      INCOMBAT = true
      ns.Window:SetCombat(true)
      ns.Window:Show()
      local whenCombat = ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown()

      -- Leave combat -> popup appears (expanding window out of combat).
      INCOMBAT = false
      ns.Window:SetCombat(false)
      ns.Window:Expand()
      local whenClear = ns.Window.restoreFrame ~= nil and ns.Window.restoreFrame:IsShown()
      local fizziTitle = ns.Window.restoreFrame.title:GetText()
      local fizziBody = ns.Window.restoreFrame.body:GetText()
      local btn1 = ns.Window.restoreFrame.primaryBtn.text and ns.Window.restoreFrame.primaryBtn.text:GetText() or ns.Window.restoreFrame.primaryBtn:GetText()
      local btn2 = ns.Window.restoreFrame.secondaryBtn.text and ns.Window.restoreFrame.secondaryBtn.text:GetText() or ns.Window.restoreFrame.secondaryBtn:GetText()

      -- What's New is blocked while Restore popup is shown.
      local wnBlocked = ns.Window:WhatsNewBlocked()

      -- Enter combat -> popup hides programmatically (NOT dismissed), returns when combat ends.
      INCOMBAT = true
      ns.Window:SetCombat(true)
      local hiddenInCombat = not ns.Window.restoreFrame:IsShown()
      local dismissedByCombat = ns.Core.restore.dismissed
      INCOMBAT = false
      ns.Window:SetCombat(false)
      local returnedAfterCombat = ns.Window.restoreFrame:IsShown()

      -- Switch to Rizzik -> popup updates to Rizzik's voice.
      ns.Personas:Set("rizzik")
      local rizzikTitle = ns.Window.restoreFrame.title:GetText()
      local rizzikBody = ns.Window.restoreFrame.body:GetText()

      -- Manual What's New hides restore popup so they never overlap; closing What's New brings it back.
      ns.Window:ShowWhatsNew()
      local wnOpenRestoreHidden = ns.Window.whatsNewFrame:IsShown() and not ns.Window.restoreFrame:IsShown()
      ns.Window.whatsNewFrame:Hide()
      local returnedAfterWn = ns.Window.restoreFrame:IsShown()

      -- Esc closes the Restore popup first (marking dismissed, keeping restore="open"), leaving Companion Window open.
      local esc1 = SIMULATE_ESC()
      local afterEsc = (not ns.Window.restoreFrame:IsShown()) and ns.Window.frame:IsShown() and ns.Core.restore.dismissed and (ns.Core:CharData().restore == "open")

      -- Gather all restore player-facing copy across both personas to assert zero "sync" / jargon.
      local allCopy = {}
      for _, pid in ipairs(ns.Personas.ORDER) do
        ns.Personas:Set(pid)
        local t1, b1 = ns.Personas:RestoreOfferCopy(1)
        local t2, b2 = ns.Personas:RestoreOfferCopy(5)
        local t3, b3 = ns.Personas:RestoreWorkingCopy()
        local t4, b4 = ns.Personas:RestoreStalledCopy()
        allCopy[#allCopy + 1] = table.concat({ t1, b1, t2, b2, t3, b3, t4, b4 }, " | ")
      end

      -- Also verify the real Options page Assistant choice button opens the restore check on a fresh character.
      UnitName = function() return "OptionsAlt" end
      ns.Core:ResetRestoreSession(ns.CharKey.Current())
      ns.Core:OnCharacterKey(ns.CharKey.Current())
      local panel = ns.Options:BuildPanel()
      local optBtn
      for _, row in ipairs(panel.rows or {}) do
        if row.kind == "choice" and row.text and row.text:GetText() == ns.L.OPT_ASSISTANT then
          optBtn = row.button
          break
        end
      end
      assert(optBtn ~= nil, "Options assistant choice button must exist")
      local beforeOpt = ns.Core:CharData().restore
      optBtn:Click()
      local afterOpt = ns.Core:CharData().restore
      local optChosen = ns.Personas:Chosen()

      RESULT = table.concat({
        ns.Theme.mode,
        tostring(whenClosed),
        tostring(whenCombat),
        tostring(whenClear),
        fizziTitle,
        fizziBody,
        btn1,
        btn2,
        tostring(wnBlocked),
        tostring(hiddenInCombat),
        tostring(dismissedByCombat),
        tostring(returnedAfterCombat),
        rizzikTitle,
        rizzikBody,
        tostring(wnOpenRestoreHidden),
        tostring(returnedAfterWn),
        tostring(esc1 and afterEsc),
        table.concat(allCopy, " || "),
        tostring(beforeOpt == nil and afterOpt == "open" and optChosen == true),
      }, "\t")
    `, { daylight });

    const [
      mode, whenClosed, whenCombat, whenClear,
      fizziTitle, fizziBody, btn1, btn2,
      wnBlocked, hiddenInCombat, dismissedByCombat, returnedAfterCombat,
      rizzikTitle, rizzikBody, wnOpenRestoreHidden, returnedAfterWn, escClosed, allCopy, optionsRouteOk,
    ] = out.split('\t');

    const tag = daylight ? 'daylight' : 'blizzard';
    assert.equal(mode, tag);
    assert.equal(whenClosed, 'false', `${tag}: waits for window to open`);
    assert.equal(whenCombat, 'false', `${tag}: waits for combat to end`);
    assert.equal(whenClear, 'true', `${tag}: shows when window open and out of combat`);
    assert.match(fizziTitle, /workshop/i, `${tag}: Fizzi title`);
    assert.match(fizziBody, /5 earlier chats/i, `${tag}: exact count shown`);
    assert.equal(btn1, 'Restore chats', `${tag}: primary button label`);
    assert.equal(btn2, 'Start fresh', `${tag}: secondary button label`);
    assert.equal(wnBlocked, 'true', `${tag}: What's New blocked while restore popup shown`);
    assert.equal(hiddenInCombat, 'true', `${tag}: hides during combat`);
    assert.equal(dismissedByCombat, 'false', `${tag}: combat does not dismiss`);
    assert.equal(returnedAfterCombat, 'true', `${tag}: returns after combat`);
    assert.match(rizzikTitle, /ledger/i, `${tag}: Rizzik title`);
    assert.match(rizzikBody, /5 earlier chats/i, `${tag}: Rizzik exact count`);
    assert.equal(wnOpenRestoreHidden, 'true', `${tag}: What's New never overlaps restore popup`);
    assert.equal(returnedAfterWn, 'true', `${tag}: restore popup returns after What's New closes`);
    assert.equal(escClosed, 'true', `${tag}: Esc dismisses restore popup before Companion Window`);
    assert.doesNotMatch(allCopy, /\bsync/i, `${tag}: player-facing restore copy must not say "sync"`);
    assert.doesNotMatch(allCopy, /\b(?:JSON|MCP|ACP|LLM|API|SavedVariables|dbToken|\.ttf)\b/i, `${tag}: zero dev jargon`);
    assert.equal(optionsRouteOk, 'true', `${tag}: Options page Assistant button opens restore check`);
  }
});
