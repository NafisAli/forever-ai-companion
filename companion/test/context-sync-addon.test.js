// Track 9 (#44), addon Core: Context Sync Token, ack/gone bookkeeping, resync
// controls, tips and Ambient Sync over the Voice Uplink or a background Rune
// Halo cast, silent failure hygiene. The wire contract is
// companion/test/fixtures/context-sync/README.md (sections 1-3 and 7).
//
// Real core/Core.lua, transport/Live.lua and transport/Uplink.lua under
// fengari; the renderer is the fake from fake-runehalo.js, the collector's
// Gather is replaced by scripted sections, and ns.Proactive / ns.AmbientSync
// are recorders (the real ones belong to the other Track 9 agents).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLua } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/context-sync/vectors.json'), 'utf8'));

import { HARNESS, LUA_FILES, PRELUDE, SECTIONS_LUA, run } from './context-sync-harness.js';

// Reference token in JS (the contract's rule), independent of the Lua code.
function adler32(buf) {
  let a = 1; let b = 0;
  for (const byte of buf) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  return [b, a];
}
function referenceToken(skipped) {
  const canonical = Object.keys(skipped).sort().map((k) => `${k}=${skipped[k]};`).join('');
  const [b, a] = adler32(Buffer.from(canonical, 'latin1'));
  return b.toString(16).padStart(4, '0') + a.toString(16).padStart(4, '0');
}


// --- 1. The token ----------------------------------------------------------------------

test('Core.SyncToken reproduces every vector (hashes >= 2^31 included)', () => {
  for (const c of vectors.tokens) {
    const lua = Object.entries(c.skipped).map(([k, v]) => `[${JSON.stringify(k)}] = ${v}`).join(', ');
    const out = runLua(`RESULT = ns.Core.SyncToken({ ${lua} })`, {}, LUA_FILES, PRELUDE);
    assert.equal(out, c.sync, `vector ${JSON.stringify(c.skipped)}`);
    assert.equal(referenceToken(c.skipped), c.sync, 'the JS reference agrees with the fixture');
  }
});

test('the token is written without %d / %08x (Lua 5.1 safe)', () => {
  const src = fs.readFileSync(path.join(here, '../../addon/ForeverAICompanion/core/Core.lua'), 'utf8');
  const fn = src.slice(src.indexOf('function Core.SyncToken'), src.indexOf('function Core.SyncToken') + 700);
  assert.match(fn, /%\.0f/);
  assert.match(fn, /%04x%04x/);
  assert.doesNotMatch(fn, /%08x|%d/);
});

// WoW's Lua 5.1 on Windows refuses string.format("%d", n) for n >= 2^31 (32-bit
// long); fengari does not, so the prelude makes it refuse too. Live, Json.Encode
// turned every such section hash in req.hashes into null, the companion stored
// null, and every warm request after a full one came back "Context out of sync".
const WOW_INT32_FORMAT = `
  local realFormat = string.format
  string.format = function(fmt, ...)
    local args = { ... }
    local i = 0
    for spec in fmt:gmatch("%%[-+ #0]*%d*%.?%d*(%a)") do
      i = i + 1
      local v = args[i]
      if (spec == "d" or spec == "i") and type(v) == "number" and (v >= 2147483648 or v < -2147483648) then
        error("bad argument #" .. (i + 1) .. " to 'format' (number has no integer representation)")
      end
    end
    return realFormat(fmt, ...)
  end
`;

test('Json.Encode writes integers >= 2^31 in full under WoW\'s 32-bit %d (section hashes reach the companion)', () => {
  const out = runLua(
    'RESULT = ns.Json.Encode({ big = 4123456789, edge = 2147483648, small = 1682148254, neg = -2147483649, money = 81 })',
    {}, ['core/Json.lua'], WOW_INT32_FORMAT,
  );
  assert.deepEqual(JSON.parse(out), { big: 4123456789, edge: 2147483648, small: 1682148254, neg: -2147483649, money: 81 });
});

// --- 2. sync / gone on the wire, `same` gone ----------------------------------------------

test('a turn sends sync (8 hex) and gone, never same; the token covers exactly the skipped sections', () => {
  const { r, sent } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    -- bank is no longer collected, gear changes, character and quests stay
    SECTIONS.bank = nil
    SECTION("gear", { head = "Better helm" })
    local id2 = ns.Core:Ask("second"); PUMP()
    FINISH({ id1 = id1, id2 = id2 })
  `);
  const [first, second] = sent.map((s) => s.req);
  assert.equal(first.same, undefined);
  assert.equal(first.sync, '00000001', 'nothing acked yet: nothing skipped');
  assert.equal(first.gone, undefined, 'omitted when empty');
  assert.ok(first.context.character && first.context.bank);
  assert.equal(second.same, undefined, 'req.same is no longer sent');
  assert.match(second.sync, /^[0-9a-f]{8}$/);
  assert.deepEqual(second.gone, ['bank']);
  assert.deepEqual(Object.keys(second.context).sort(), ['gear', 'localTime'], 'only what changed (and ALWAYS_SEND) goes');
  const skipped = { character: first.hashes.character, quests: first.hashes.quests };
  assert.equal(second.sync, referenceToken(skipped));
  assert.ok(!('localTime' in skipped) && !second.hashes.localTime, 'ALWAYS_SEND sections are never skipped');
});

test('gone is sorted and omitted when empty; a trimmed section counts as gone', () => {
  const { sent } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    SECTION("zone", { name = "Westfall" })
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    SECTIONS.zone, SECTIONS.bank, SECTIONS.gear = nil, nil, nil
    ns.Core:Ask("second"); PUMP()
    FINISH({})
  `);
  assert.deepEqual(sent[1].req.gone, ['bank', 'gear', 'zone']);
});

// --- 3. ack / REPLY bookkeeping ----------------------------------------------------------

test('CONTROL(ack) and REPLY both merge the sent hashes and delete the gone keys, idempotently', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    local data = ns.Core:CharData()
    local r = { afterAck1 = tostring(data.acked.bank ~= nil and data.acked.gear ~= nil) }
    -- Second turn: bank is gone, answered by a REPLY alone first (no ack seen).
    SECTIONS.bank = nil
    local id2 = ns.Core:Ask("second"); PUMP()
    ns.Core:ApplyReply({ id = id2, ok = true, text = "ok" })
    r.replyDeletesGone = tostring(data.acked.bank == nil) .. "/" .. tostring(data.acked.character ~= nil)
    -- A late ack after the REPLY changes nothing.
    local before = ns.Json.Encode(data.acked)
    ns.Core:ApplyControl({ kind = "ack", id = id2 })
    r.idempotent = tostring(ns.Json.Encode(data.acked) == before)
    -- Third turn: ack first, REPLY later.
    SECTIONS.quests = nil
    local id3 = ns.Core:Ask("third"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id3 })
    r.ackDeletesGone = tostring(data.acked.quests == nil)
    ns.Core:ApplyReply({ id = id3, ok = true, text = "ok" })
    r.afterReply = tostring(data.acked.quests == nil) .. "/" .. tostring(ns.Chats:FindEntry(id3).sent == nil)
    FINISH(r)
  `);
  assert.equal(r.afterAck1, 'true');
  assert.equal(r.replyDeletesGone, 'true/true');
  assert.equal(r.idempotent, 'true');
  assert.equal(r.ackDeletesGone, 'true');
  assert.equal(r.afterReply, 'true/true');
});

// --- 4. resync_retry -----------------------------------------------------------------------

for (const voice of [true, false]) {
  test(`CONTROL(resync_retry) resends the same entry, same id, once, with full context (${voice ? 'voice' : 'Rune Halo'}), transparently`, () => {
    const { r, sent } = run(`
      SETUP({ voice = ${voice} })
      ${SECTIONS_LUA}
      local id1 = ns.Core:Ask("first"); PUMP()
      if not ${voice} then FAKE:Finish(true) end
      ns.Core:ApplyControl({ kind = "ack", id = id1 })
      local id2 = ns.Core:Ask("second"); PUMP()
      if not ${voice} then FAKE:Finish(true) end
      local entry = ns.Chats:FindEntry(id2)
      local statusBefore = #STATUS
      local sentBefore = #SENT
      local data = ns.Core:CharData()
      local r = { skippedBefore = tostring(data.acked ~= nil) }
      -- The companion could not match the token.
      ns.Core:ApplyControl({ kind = "resync_retry", id = id2, resync = EPOCH + 1 })
      PUMP()
      if not ${voice} then FAKE:Finish(true) end
      r.cleared = tostring(data.acked == nil or next(data.acked) == nil)
      r.resent = #SENT - sentBefore
      r.entry = entry.status .. "/" .. tostring(entry.errCode) .. "/" .. #MANUALS() .. "/" .. tostring(ns.Chats:FindEntry(id2) == entry)
      r.status = #STATUS - statusBefore
      -- A second one for the same entry is ignored.
      ns.Core:ApplyControl({ kind = "resync_retry", id = id2, resync = EPOCH + 2 })
      PUMP()
      r.loopGuard = #SENT - sentBefore
      r.entryAfter = entry.status
      -- And a resync_retry for an unknown id does nothing.
      ns.Core:ApplyControl({ kind = "resync_retry", id = "nope", resync = EPOCH + 3 })
      PUMP()
      r.unknown = #SENT - sentBefore
      FINISH(r)
    `);
    assert.equal(r.cleared, 'true');
    assert.equal(r.resent, '1');
    assert.equal(r.entry, 'pending/nil/2/true', 'same entry, still pending, no error, no new chat entry');
    assert.equal(r.status, '0', 'no new status text');
    assert.equal(r.loopGuard, '1', 'a second resync_retry for a resent entry is ignored');
    assert.equal(r.unknown, '1');
    assert.equal(r.entryAfter, 'pending');
    const [, second, resend] = sent.map((s) => s);
    assert.equal(resend.id, second.id, 'same id');
    assert.equal(resend.via, voice ? 'voice' : 'halo');
    assert.equal(resend.req.id, second.req.id);
    assert.equal(resend.req.resyncRetry, true);
    assert.equal(resend.req.sync, '00000001', 'full context: nothing skipped');
    assert.ok(resend.req.context.character && resend.req.context.gear && resend.req.context.bank);
    assert.equal(resend.req.question, 'second');
    assert.equal(second.req.resyncRetry, undefined);
  });
}

test('a resync_retry resend that cannot start yet is not shown to the player', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id = ns.Core:Ask("q"); PUMP()
    local shownBefore = #STATUS
    local canSend = ns.Uplink.CanSend
    ns.Uplink.CanSend = function() return false end -- another send is under way for a moment
    ns.Core:ApplyControl({ kind = "resync_retry", id = id, resync = EPOCH + 1 })
    local r = { status = #STATUS - shownBefore }
    ns.Uplink.CanSend = canSend
    FINISH(r)
  `);
  assert.equal(r.status, '0');
});

test('Live routes CONTROL(resync_retry) to Core', () => {
  const { r, sent } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    local id2 = ns.Core:Ask("second"); PUMP()
    ns.Live:DispatchFrame(CONTROL({ kind = "resync_retry", id = id2, resync = EPOCH + 1 }))
    PUMP()
    FINISH({ sent = #SENT })
  `);
  assert.equal(r.sent, '3');
  assert.equal(sent[2].req.resyncRetry, true);
});

// --- 5. resync with an id --------------------------------------------------------------------

test('CONTROL(resync, skipped) removes a tip silently and reports "skipped"; a sync reports "resync"; no id keeps today\'s behaviour', () => {
  const { r, tips, syncs } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    local data = ns.Core:CharData()
    local tip = TIP("level:12"); PUMP()
    local entryThere = #TIPS()
    ns.Core:ApplyControl({ kind = "resync", id = tip, resync = EPOCH + 5, skipped = true })
    local r = { tipEntries = entryThere .. "/" .. #TIPS(), cleared = tostring(data.acked == nil) }
    -- Ambient Sync
    local q2 = ns.Core:Ask("q2"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = q2 })
    local syncId = ns.Core:Sync("test")
    PUMP()
    ns.Core:ApplyControl({ kind = "resync", id = syncId, resync = EPOCH + 9 })
    r.syncId = tostring(syncId ~= nil)
    -- A resync with no id: just clears acked, as before.
    data.acked = { character = 1 }
    ns.Core:ApplyControl({ kind = "resync", resync = EPOCH + 20 })
    r.plain = tostring(data.acked == nil)
    FINISH(r)
  `);
  assert.equal(r.tipEntries, '1/0');
  assert.equal(r.cleared, 'true');
  assert.equal(tips.length, 1);
  assert.match(tips[0], /^\d+:level:12:skipped$/);
  assert.match(syncs[0], /^\d+:resync$/);
  assert.equal(r.plain, 'true');
});

// --- 6. Tips over the Rune Halo ----------------------------------------------------------------

test('without the voice a tip goes as a background Rune Halo cast with its structured proactive and an empty question; abort reports "aborted"', () => {
  const { r, sent, tips } = run(`
    SETUP({ voice = false })
    ${SECTIONS_LUA}
    local id = TIP("level:12"); PUMP()
    local r = { id = tostring(id ~= nil), active = tostring(ns.Uplink:ActiveBurst().background) .. "/" .. ns.Uplink:ActiveBurst().id,
      busy = tostring(ns.Uplink.busy), entries = #TIPS(), pending = tostring(ns.Core:HasPending()) }
    FAKE:Finish(true)
    r.working = tostring(ns.Uplink.job ~= nil)
    -- The player is busy: Proactive aborts the cast.
    ns.Uplink:AbortBackground("combat")
    r.after = #TIPS() .. "/" .. tostring(ns.Core:HasPending())
    r.statusCalls = #STATUS
    r.lastUplinkAt = tostring(ns.Uplink.lastUplinkAt ~= nil)
    FINISH(r)
  `);
  assert.equal(r.id, 'true');
  assert.equal(r.active, `true/${sent[0].id}`);
  assert.equal(r.busy, 'false', 'a background cast never holds the manual lock');
  assert.equal(r.entries, '1');
  assert.equal(r.pending, 'true');
  assert.equal(r.working, 'false');
  assert.equal(r.after, '0/false', 'the aborted tip is gone and no longer pending');
  assert.equal(r.statusCalls, '0', 'a tip says nothing in the window');
  assert.equal(r.lastUplinkAt, 'true');
  assert.equal(sent[0].via, 'halo');
  assert.equal(sent[0].background, true);
  assert.equal(sent[0].req.question, '');
  assert.deepEqual(sent[0].req.proactive, { kind: 'level', key: 'level:12', level: 12 });
  assert.deepEqual(tips, [`${sent[0].id}:level:12:aborted`]);
});

test('the first ack (or REPLY) of a tip reports "acked", once per id', () => {
  const { tips } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local a = TIP("level:12"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = a })
    ns.Core:ApplyControl({ kind = "ack", id = a })
    ns.Core:ApplyReply({ id = a, ok = true, text = "Well done" })
    ns.Core:ApplyControl({ kind = "failed", id = a })
    FINISH({})
  `);
  assert.equal(tips.length, 1);
  assert.match(tips[0], /^\d+:level:12:acked$/);
});

test('a tip answered by REPLY alone also reports "acked"', () => {
  const { tips } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local a = TIP("level:13"); PUMP()
    ns.Core:ApplyReply({ id = a, ok = true, text = "Well done" })
    FINISH({})
  `);
  assert.deepEqual(tips.map((t) => t.split(':').slice(1).join(':')), ['level:13:acked']);
});

test('the 8 s VOICE_TIMEOUT fallback re-sends a tip with the same id as a background Rune Halo cast', () => {
  const { r, sent, tips } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id = TIP("level:12"); PUMP()
    local entry = ns.Chats:FindEntry(id)
    local r = { via = tostring(entry.viaVoice) }
    EPOCH = EPOCH + 9
    ns.Core:HasPending()
    ADVANCE(0.1)
    PUMP()
    r.resent = tostring(entry.resent)
    r.entries = #TIPS()
    r.same = tostring(ns.Chats:FindEntry(id) == entry)
    r.active = tostring(ns.Uplink:ActiveBurst() ~= nil and ns.Uplink:ActiveBurst().background) .. "/" .. tostring(ns.Uplink:ActiveBurst() and ns.Uplink:ActiveBurst().id == id)
    -- Only once, and an ack suppresses it.
    EPOCH = EPOCH + 9
    ns.Core:HasPending(); ADVANCE(0.1); PUMP()
    r.once = #SENT
    FINISH(r)
  `);
  assert.equal(r.via, 'true');
  assert.equal(r.resent, 'true');
  assert.equal(r.entries, '1');
  assert.equal(r.same, 'true');
  assert.equal(r.once, '2');
  assert.equal(r.active, 'true/true');
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[0].via, sent[1].via], ['voice', 'halo']);
  assert.equal(sent[0].req.id, sent[1].req.id, 'the same req.id');
  assert.equal(sent[1].background, true);
  assert.deepEqual(sent[1].req.proactive, sent[0].req.proactive);
  assert.deepEqual(tips, []);
});

test('a tip acked within 8 s is not re-sent through the Rune Halo', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id = TIP("level:12"); PUMP()
    ns.Core:OnAck(id)
    EPOCH = EPOCH + 20
    ns.Core:HasPending(); ADVANCE(0.1); PUMP()
    FINISH({ sent = #SENT })
  `);
  assert.equal(r.sent, '1');
});

// --- 7. Manual preemption at every stage ---------------------------------------------------------

for (const stage of [{ name: 'collecting (BuildFrame)', frames: 1 }, { name: 'building the Beats', frames: 6 }, { name: 'playing', frames: 'play' }]) {
  test(`a manual ask preempts a tip that is still ${stage.name}: aborted, entry removed, the manual ask proceeds`, () => {
    const { r, tips, sent } = run(`
      SETUP({ voice = false, fake = { capacity = function() return 120 end } })
      ${SECTIONS_LUA}
      local tipId = TIP("level:12")
      local frames = ${JSON.stringify(stage.frames)}
      if frames == "play" then
        PUMP()
      else
        PUMP(frames)
      end
      local r = { working = tostring(ns.Uplink.job ~= nil), preparing = tostring(ns.Uplink.preparing), tipEntries = #TIPS() }
      local manual = ns.Core:Ask("what now")
      r.manual = tostring(manual ~= nil)
      r.tipAfter = #TIPS()
      r.warned = tostring(STATUS[1] == ns.L.WAIT_PREVIOUS)
      PUMP()
      r.active = tostring(ns.Uplink:ActiveBurst() ~= nil and ns.Uplink:ActiveBurst().id == manual) .. "/" .. tostring(ns.Uplink:ActiveBurst() and ns.Uplink:ActiveBurst().background)
      r.entry = ns.Chats:FindEntry(manual).status
      r.playing = tostring(FAKE.playing)
      FINISH(r)
    `);
    assert.equal(r.working, 'true', 'the tip is still being worked on');
    assert.equal(r.tipEntries, '1');
    assert.equal(r.manual, 'true');
    assert.equal(r.tipAfter, '0');
    assert.equal(r.warned, 'false', 'no "wait, still sending the previous question"');
    assert.equal(r.active, 'true/false');
    assert.equal(r.entry, 'pending');
    assert.equal(r.playing, 'true');
    assert.equal(tips.length, 1);
    assert.match(tips[0], /^\d+:level:12:aborted$/);
    assert.ok(sent.at(-1).req.question === 'what now');
  });
}

test('a manual ask is never blocked by a pending tip or sync', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local tip = TIP("level:12"); PUMP()
    local sync = ns.Core:Sync("x")
    local r = { syncRefusedWhileTip = tostring(sync == nil) }
    ns.Core:ApplyControl({ kind = "ack", id = tip })
    sync = ns.Core:Sync("x"); PUMP()
    r.pending = tostring(ns.Core:HasPending())
    local manual = ns.Core:Ask("a real question"); PUMP()
    r.manual = tostring(manual ~= nil) .. "/" .. tostring(STATUS[1] == ns.L.WAIT_PREVIOUS)
    FINISH(r)
  `);
  assert.equal(r.syncRefusedWhileTip, 'true', 'a sync does not start over an unacked tip');
  assert.equal(r.pending, 'true');
  assert.equal(r.manual, 'true/false');
});

// --- 8. Core:Sync ------------------------------------------------------------------------------

test('Core:Sync builds a bare sync request, keeps no UI, and reports "acked" once after merging acked', () => {
  const { r, sent, syncs } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local id1 = ns.Core:Ask("first"); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = id1 })
    ns.Core:ApplyReply({ id = id1, ok = true, text = "ok" })
    SECTIONS.bank = nil
    SECTION("gear", { head = "Better helm" })
    local chats = #ns.db.chats
    local entries = #TIPS() + #MANUALS()
    local statusBefore = #STATUS
    local id, why = ns.Core:Sync("scheduled")
    local r = { started = tostring(id ~= nil), why = tostring(why), working = tostring(ns.Uplink.job ~= nil) }
    PUMP()
    r.pending = tostring(ns.Core:HasPending())
    r.chats = #ns.db.chats - chats
    r.entries = #TIPS() + #MANUALS() - entries
    r.status = #STATUS - statusBefore
    local data = ns.Core:CharData()
    r.beforeAck = tostring(data.acked.bank ~= nil)
    ns.Core:ApplyControl({ kind = "ack", id = id, op = "sync" })
    ns.Core:ApplyControl({ kind = "ack", id = id, op = "sync" })
    r.afterAck = tostring(data.acked.bank == nil) .. "/" .. tostring(data.acked.gear ~= nil)
    r.pendingAfter = tostring(ns.Core:HasPending())
    r.uplinkAt = tostring(ns.Uplink.lastUplinkAt ~= nil)
    r.syncId = id
    FINISH(r)
  `);
  const req = sent[1].req;
  assert.equal(req.op, 'sync');
  assert.equal(req.v, 2);
  assert.equal(req.charKey, 'Sharp-Forever');
  assert.equal(req.id, r.syncId);
  for (const absent of ['question', 'chat', 'history', 'prefs', 'same', 'assistant']) assert.equal(req[absent], undefined, absent);
  assert.ok(req.downlink && req.lang);
  assert.deepEqual(req.gone, ['bank']);
  assert.match(req.sync, /^[0-9a-f]{8}$/);
  assert.ok(req.context.gear && !req.context.character, 'only changed sections');
  assert.ok(req.hashes.gear);
  assert.equal(r.pending, 'true', 'counted until its result');
  assert.equal(r.chats, '0', 'no chat');
  assert.equal(r.entries, '0', 'no chat entry');
  assert.equal(r.status, '0', 'no status text');
  assert.equal(r.beforeAck, 'true');
  assert.equal(r.afterAck, 'true/true');
  assert.equal(r.pendingAfter, 'false');
  assert.deepEqual(syncs, [`${r.syncId}:acked`]);
});

test('Core:Sync reports "failed" on CONTROL(failed) by id and by burstId, on timeout and on a prepare failure; "aborted" when the cast is aborted', () => {
  const { r, syncs } = run(`
    SETUP({ voice = false })
    ${SECTIONS_LUA}
    local out = {}
    -- by id
    local a = ns.Core:Sync("a"); PUMP(); FAKE:Finish(true)
    ns.Core:ApplyControl({ kind = "failed", id = a, errCode = "unreadable" })
    -- by burst id
    local b = ns.Core:Sync("b"); PUMP(); FAKE:Finish(true)
    local burst = ns.Uplink:ActiveBurst().burstId
    ns.Core:ApplyControl({ kind = "failed", burstId = burst, errCode = "unreadable" })
    out.burst = tostring(ns.Uplink:ActiveBurst() == nil)
    -- timeout
    local c = ns.Core:Sync("c"); PUMP(); FAKE:Finish(true)
    EPOCH = EPOCH + 30; ns.Core:HasPending()
    out.notYet = tostring(ns.Core:HasPending())
    EPOCH = EPOCH + 40; out.timedOut = tostring(ns.Core:HasPending())
    ns.Core:ApplyControl({ kind = "ack", id = c }) -- too late: already reported
    -- aborted
    local d = ns.Core:Sync("d"); PUMP(); FAKE:Finish(true)
    ns.Uplink:AbortBackground("combat")
    out.abortedPending = tostring(ns.Core:HasPending())
    -- prepare failure
    GATHER_ERROR = "collector exploded"
    local e = ns.Core:Sync("e"); PUMP()
    GATHER_ERROR = nil
    out.prepareFailed = tostring(ns.Core:HasPending()) .. "/" .. tostring(ns.Uplink.job ~= nil)
    out.ids = JS({ a, b, c, d, e })
    out.status = #STATUS
    FINISH(out)
  `);
  const [a, b, c, d, e] = r.ids.split(',');
  assert.deepEqual(syncs, [`${a}:failed`, `${b}:failed`, `${c}:failed`, `${d}:aborted`, `${e}:failed`]);
  assert.equal(r.burst, 'true');
  assert.equal(r.notYet, 'true');
  assert.equal(r.timedOut, 'false');
  assert.equal(r.abortedPending, 'false');
  assert.equal(r.prepareFailed, 'false/false');
  assert.equal(r.status, '0');
});

test('Core:Sync refuses without a character key and while a manual ask or another background send is in progress', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local r = {}
    local key = ns.CharKey.Current
    ns.CharKey.Current = function() return nil end
    local id, why = ns.Core:Sync("x")
    r.noKey = tostring(id) .. "/" .. tostring(why ~= nil)
    ns.CharKey.Current = key
    local manual = ns.Core:Ask("busy"); -- preparing
    id, why = ns.Core:Sync("x")
    r.manualPreparing = tostring(id) .. "/" .. tostring(why ~= nil)
    PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = manual })
    local first = ns.Core:Sync("x")
    id, why = ns.Core:Sync("again") -- the first is still being prepared
    r.second = tostring(first ~= nil) .. "/" .. tostring(id) .. "/" .. tostring(why ~= nil)
    PUMP()
    id = ns.Core:Sync("again") -- awaiting its ack
    r.awaiting = tostring(id)
    FINISH(r)
  `);
  assert.equal(r.noKey, 'nil/true');
  assert.equal(r.manualPreparing, 'nil/true');
  assert.equal(r.second, 'true/nil/true');
  assert.equal(r.awaiting, 'nil');
});

// --- 9. CheckDirty and lastUplinkAt ------------------------------------------------------------

test('CheckDirty compares collected hashes with acked within the frame budget, calls back once', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local calls, got = 0, {}
    local function check(names)
      calls, got = 0, {}
      assert(ns.Core:CheckDirty(names, function(dirty, ackedEmpty) calls = calls + 1; got = { dirty = JS(dirty), empty = tostring(ackedEmpty) } end))
      local frames = PUMP()
      return frames
    end
    local r = {}
    r.frames = check(nil) > 1 and "spread" or "single"
    r.fresh = got.dirty .. "/" .. got.empty .. "/" .. calls
    local id = ns.Core:Ask("first"); PUMP(); ns.Core:ApplyControl({ kind = "ack", id = id })
    check(nil)
    r.clean = got.dirty .. "/" .. got.empty .. "/" .. calls
    SECTION("gear", { head = "Better helm" })
    SECTION("zone", { name = "Westfall" })
    check(nil)
    r.dirty = got.dirty .. "/" .. got.empty
    check({ "quests", "zone" })
    r.named = got.dirty
    check({ "quests", "character" })
    r.namedClean = got.dirty .. "|"
    ns.Core:CharData().acked = nil
    check({ "quests" })
    r.empty = got.dirty .. "/" .. got.empty
    -- Not while a turn is being prepared.
    ns.Core:Ask("busy")
    r.busy = tostring(ns.Core:CheckDirty(nil, function() calls = 99 end))
    FINISH(r)
  `);
  assert.equal(r.frames, 'spread');
  assert.equal(r.fresh, 'bank,character,gear,quests/true/1', 'every section except ALWAYS_SEND, sorted');
  assert.equal(r.clean, '/false/1');
  assert.equal(r.dirty, 'gear,zone/false');
  assert.equal(r.named, 'zone');
  assert.equal(r.namedClean, '|');
  assert.equal(r.empty, 'quests/true');
  assert.equal(r.busy, 'false');
});

test('lastUplinkAt is the time of the last manual, tip or sync request actually sent', () => {
  const { r } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local r = { none = tostring(ns.Uplink.lastUplinkAt) }
    NOW = 2000; local id = ns.Core:Ask("first"); PUMP()
    r.manual = tostring(ns.Uplink.lastUplinkAt)
    ns.Core:ApplyControl({ kind = "ack", id = id })
    NOW = 2100; local tip = TIP("level:12"); PUMP()
    r.tip = tostring(ns.Uplink.lastUplinkAt)
    ns.Core:ApplyControl({ kind = "ack", id = tip })
    NOW = 2200; ns.Core:Sync("x"); PUMP()
    r.sync = tostring(ns.Uplink.lastUplinkAt)
    FINISH(r)
  `);
  assert.equal(r.none, 'nil');
  assert.equal(Number(r.manual), 2000);
  assert.equal(Number(r.tip), 2100);
  assert.equal(Number(r.sync), 2200);
});

// --- 10. Silent failure hygiene ---------------------------------------------------------------

test('a failed tip leaves no error text, bubble, toast or status line, and reports "failed" once', () => {
  const { r, tips } = run(`
    SETUP({ voice = false })
    ${SECTIONS_LUA}
    local notified = 0
    ns.Notify = { Show = function() notified = notified + 1 end }
    local out, ids = {}, {}
    local function tip(key) local id = TIP(key); PUMP(); FAKE:Finish(true); ids[#ids + 1] = id; return id end
    local function clean(label)
      local e = #TIPS()
      out[label] = e .. "/" .. tostring(ns.Core:HasPending())
    end
    -- CONTROL(failed) by burst id
    tip("k:1"); ns.Core:ApplyControl({ kind = "failed", burstId = ns.Uplink:ActiveBurst().burstId, errCode = "unreadable", message = "boom" }); clean("burst")
    -- CONTROL(failed) by id
    local b = tip("k:2"); ns.Core:ApplyControl({ kind = "failed", id = b, errCode = "unreadable" }); clean("id")
    -- the legacy failedAt fallback
    tip("k:3"); ns.Core:ApplyControl({ kind = "failed", failedAt = EPOCH + 1, errCode = "unreadable" }); clean("legacy")
    -- a timeout
    local d = tip("k:4"); ns.Chats:FindEntry(d).t = EPOCH - 200; ns.Core:HasPending(); clean("timeout")
    -- unreadable (the fail-fast)
    local e = tip("k:5"); ns.Core:FailUnreadable(e); clean("unreadable")
    -- a prepare failure
    GATHER_ERROR = "collector exploded"; TIP("k:6"); PUMP(); GATHER_ERROR = nil; clean("prepare")
    -- no answer text anywhere in Field Notes
    local texts = 0
    for _, c in ipairs(ns.db.chats) do for _, m in ipairs(c.messages) do if m.answer then texts = texts + 1 end end end
    out.texts = texts
    out.notified = notified
    out.status = #STATUS
    out.voice = tostring(ns.Voice.broken)
    FINISH(out)
  `);
  for (const label of ['burst', 'id', 'legacy', 'timeout', 'unreadable', 'prepare']) assert.equal(r[label], '0/false', label);
  assert.equal(r.texts, '0');
  assert.equal(r.notified, '0');
  assert.equal(r.status, '0');
  assert.equal(r.voice, 'nil');
  assert.deepEqual(tips.map((t) => t.split(':').slice(1).join(':')), ['k:1:failed', 'k:2:failed', 'k:3:failed', 'k:4:failed', 'k:5:failed', 'k:6:failed']);
});

test('a failed or timed-out tip over the voice is silent too, and HasPending ignores an aborted tip', () => {
  const { r, tips } = run(`
    SETUP({ voice = true })
    ${SECTIONS_LUA}
    local out = {}
    local a = TIP("k:1"); PUMP()
    ns.Core:ApplyControl({ kind = "failed", id = a, errCode = "unreadable", message = "boom" })
    out.failed = #TIPS() .. "/" .. tostring(ns.Core:HasPending())
    local b = TIP("k:2"); PUMP()
    ns.Chats:FindEntry(b).t = EPOCH - 200
    ns.Core:HasPending()
    out.timeout = #TIPS() .. "/" .. tostring(ns.Core:HasPending())
    -- A REPLY that says the tip failed: removed without a trace (existing behaviour)
    local c = TIP("k:3"); PUMP()
    ns.Core:ApplyReply({ id = c, ok = false, text = "", errCode = "x" })
    out.reply = #TIPS()
    FINISH(out)
  `);
  assert.equal(r.failed, '0/false');
  assert.equal(r.timeout, '0/false');
  assert.equal(r.reply, '0');
  assert.deepEqual(tips.map((t) => t.split(':').slice(1).join(':')), ['k:1:failed', 'k:2:failed', 'k:3:acked']);
});

test('a manual failure still writes its error (the hygiene is for tips and syncs only)', () => {
  const { r } = run(`
    SETUP({ voice = false })
    ${SECTIONS_LUA}
    local id = ns.Core:Ask("q"); PUMP(); FAKE:Finish(true)
    local burst = ns.Uplink:ActiveBurst().burstId
    ns.Core:ApplyControl({ kind = "failed", burstId = burst, errCode = "unreadable", message = "boom" })
    local e = ns.Chats:FindEntry(id)
    FINISH({ status = e.status, answer = tostring(e.answer ~= nil) })
  `);
  assert.equal(r.status, 'error');
  assert.equal(r.answer, 'true');
});

// --- 11. Slash routing ----------------------------------------------------------------------------

test('/ai proactive and /ai ambient go to their modules and print the reply', () => {
  const { r } = run(`
    SETUP({ voice = true })
    local say = SlashCmdList.FOREVERAICOMPANION
    for _, m in ipairs({ "proactive", "proactive on", "proactive off", "proactive pause", "proactive resume", "ambient", "ambient on", "ambient off", "ambient now" }) do say(m) end
    local printed = 0
    for _, p in ipairs(PRINTED) do if p:find("proactive reply") or p:find("ambient reply") then printed = printed + 1 end end
    local asked = #SENT + #(ns.Chats:Current() and ns.Chats:Current().messages or {})
    FINISH({ seen = table.concat(COMMANDS_SEEN, ","), printed = printed, asked = asked })
  `);
  assert.equal(r.seen, 'proactive:,proactive:on,proactive:off,proactive:pause,proactive:resume,ambient:,ambient:on,ambient:off,ambient:now');
  assert.equal(r.printed, '9');
  assert.equal(r.asked, '0', 'none of them was sent to the AI as a question');
});

test('/ai ambient with extra words stays a question, like the other commands', () => {
  const { r } = run(`
    SETUP({ voice = true })
    SlashCmdList.FOREVERAICOMPANION("ambient sync of my bank")
    FINISH({ seen = table.concat(COMMANDS_SEEN, ","), messages = #MANUALS() })
  `);
  assert.equal(r.seen, '');
  assert.equal(r.messages, '1');
});
