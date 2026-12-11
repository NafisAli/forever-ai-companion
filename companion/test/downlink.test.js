// Unit and fengari integration tests for:
//   - companion/src/state.js (atomic per-wowDir state, legacy flat migration)
//   - companion/src/downlink.js (Slot Pool ensurePool/resetPool, cursor sync,
//     serialized allocation, reserve-slot 2000 fail-closed exhaustion)
//   - companion/src/watcher.js (pre-queue CONTROL(ack), CONTROL(resync), CONTROL(failed))
//   - addon/ForeverAICompanion/Live.lua (5-state poller, 8 s fallback, 10 s NO_SIGNAL
//     suppressed by ack, Slot-1 poolGen sync, Sentinel Font restart, 15 s grace /
//     11 min STALE, poisoned-slot advance, exhaustion stop, /ai status)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, wowPaths } from '../src/config.js';
import { POOL_SIZE, createDownlink, decodeSlotFont, ensurePool, isPoolReady, resetPool } from '../src/downlink.js';
import { FRAME_TYPE } from '../src/downlink-frame.js';
import { loadState, normalizeStateKey, saveState, writeAtomic } from '../src/state.js';
import { startWatcher } from '../src/watcher.js';
import { runLua } from './helpers.js';

const tmp = (prefix = 'faic-dl-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- state.js ----------------------------------------------------------------

test('state.js persists per normalized wowDir atomically and ignores legacy flat keys', (t) => {
  const root = tmp('faic-state-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');

  // Legacy flat state from mailbox era: safely ignored on load.
  fs.writeFileSync(file, JSON.stringify({
    nextSig: 42,
    answers: [{ id: 'old', ok: true, answer: 'legacy' }],
    processed: ['old-id'],
  }));

  const wowA = path.join(root, 'WoW_A', '_forever_');
  const wowB = path.join(root, 'WoW_B', '_forever_');
  assert.deepEqual(loadState(wowA, file), { poolGen: 1, nextSlot: 1, processed: [] });

  saveState(wowA, { poolGen: 3, nextSlot: 17, processed: ['a1', 'a2'] }, file);
  saveState(wowB, { poolGen: 5, nextSlot: 9, processed: ['b1'] }, file);

  // Case / trailing separator normalization on Windows.
  const wowAAlias = process.platform === 'win32' ? wowA.toUpperCase() + '\\' : wowA + '/';
  assert.equal(normalizeStateKey(wowAAlias), normalizeStateKey(wowA));
  assert.deepEqual(loadState(wowAAlias, file), { poolGen: 3, nextSlot: 17, processed: ['a1', 'a2'] });
  assert.deepEqual(loadState(wowB, file), { poolGen: 5, nextSlot: 9, processed: ['b1'] });

  // No legacy flat keys or answers array persisted, and no stray .tmp files left behind.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.nextSig, undefined);
  assert.equal(raw.answers, undefined);
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes('.tmp-')), []);

  // writeAtomic overwrites cleanly.
  const atomicTarget = path.join(root, 'sub', 'atomic.txt');
  writeAtomic(atomicTarget, 'first');
  writeAtomic(atomicTarget, 'second');
  assert.equal(fs.readFileSync(atomicTarget, 'utf8'), 'second');
});

// --- downlink.js -------------------------------------------------------------

test('downlink.js ensurePool is non-destructive and resetPool truncates only non-zero slots', (t) => {
  const root = tmp('faic-pool-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);

  assert.equal(isPoolReady(wowDir, { poolSize: 10 }), false);
  const first = ensurePool(wowDir, { poolSize: 10 });
  assert.equal(first.created, true);
  assert.equal(first.createdSlots, 10);
  assert.equal(first.sentinelCreated, true);
  assert.equal(isPoolReady(wowDir, { poolSize: 10 }), true);
  assert.equal(decodeSlotFont(fs.readFileSync(p.sentinelFont)).isSentinel, true);

  // Write a real frame to slot 1 and stamp an old mtime on empty slot 2.
  const writtenFrames = [];
  const dl = createDownlink({
    wowDir,
    stateFile,
    poolSize: 10,
    onFrameWritten: () => writtenFrames.push(Date.now()),
  });
  const res = dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.slots, [1]);
  assert.equal(writtenFrames.length, 1);
  assert.ok(fs.statSync(p.downlinkSlot(1)).size > 0);

  const oldDate = new Date(Date.now() - 120_000);
  fs.utimesSync(p.downlinkSlot(2), oldDate, oldDate);
  const mtimeBefore = fs.statSync(p.downlinkSlot(2)).mtimeMs;

  // ensurePool must NOT truncate live slot 1 or touch existing empty slot 2.
  const sizeBefore = fs.statSync(p.downlinkSlot(1)).size;
  const second = ensurePool(wowDir, { poolSize: 10 });
  assert.equal(second.created, false);
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, sizeBefore);
  assert.equal(fs.statSync(p.downlinkSlot(2)).mtimeMs, mtimeBefore);

  // Mark a processed request id; resetPool must preserve processed, truncate only
  // non-zero slot 1, leave empty slot 2 untouched, bump poolGen, and reset nextSlot = 1.
  dl.markProcessed('req-1');
  const reset = dl.resetPool();
  assert.equal(reset.truncatedCount, 1);
  assert.equal(reset.createdCount, 0);
  assert.equal(reset.poolGen, 2);
  assert.equal(reset.nextSlot, 1);
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(2)).mtimeMs, mtimeBefore, 'already-zero slot was not touched');
  assert.deepEqual(dl.getState(), { poolGen: 2, nextSlot: 1, processed: ['req-1'] });
});

test('downlink.js stamps gen, syncs cursor, and fails closed at reserve slot (single and multi-chunk collision)', (t) => {
  const root = tmp('faic-exhaust-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);

  // Case 1: exact reserve slot exhaustion (poolSize = 5).
  ensurePool(wowDir, { poolSize: 5 });
  const dl = createDownlink({ wowDir, stateFile, poolSize: 5, now: () => 1700000000 });
  assert.equal(dl.syncCursor({ gen: 99, nextSlot: 4 }).nextSlot, 1, 'mismatched gen ignored');
  assert.equal(dl.syncCursor({ gen: 1, nextSlot: 4 }).nextSlot, 4, 'same gen fast-forwards');

  const r4 = dl.sendControl({ kind: 'ack', id: 'q1' });
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.slots, [4]);
  const f4 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(4)));
  assert.equal(f4.type, FRAME_TYPE.CONTROL);
  assert.equal(f4.payload.kind, 'ack');
  assert.equal(f4.payload.gen, 1);
  assert.equal(f4.payload.id, 'q1');

  // Slot 5 is the reserve slot (equivalent to 2000): fail closed with terminal restart CONTROL.
  const r5 = dl.sendReply({ id: 'q1', ok: true, text: 'hello' }, { lang: 'es' });
  assert.equal(r5.ok, false);
  assert.equal(r5.exhausted, true);
  assert.deepEqual(r5.slots, [5]);
  assert.equal(dl.getState().nextSlot, 6);
  assert.equal(dl.isExhausted(), true);

  const f5 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(5)));
  assert.equal(f5.type, FRAME_TYPE.CONTROL);
  assert.equal(f5.payload.kind, 'status');
  assert.equal(f5.payload.state, 'restart');
  assert.match(f5.payload.detail, /Reinicia WoW/);

  // Further writes are no-ops until resetPool().
  const r6 = dl.sendControl({ kind: 'status', state: 'ready' });
  assert.equal(r6.exhausted, true);
  assert.equal(r6.written, 0);

  // Case 2: multi-chunk REPLY colliding with reserve slot writes ZERO partial reply chunks.
  dl.resetPool(); // poolGen = 2, nextSlot = 1
  dl.syncCursor({ gen: 2, nextSlot: 3 }); // only slots 3 and 4 free before reserve slot 5
  // High-entropy payload needing >= 3 chunks (each capped at 6,000 wire bytes).
  const huge = crypto.randomBytes(15000).toString('base64');
  const multi = dl.sendReply({ id: 'q-big', ok: true, text: huge }, { lang: 'en' });
  assert.equal(multi.ok, false);
  assert.equal(multi.exhausted, true);
  assert.equal(multi.written, 1);
  assert.equal(dl.getState().nextSlot, 6);

  // Slot 3 carries the single terminal CONTROL(status, state: "restart") (not a partial REPLY chunk),
  // and slots 4 & 5 remain 0 bytes.
  const terminal = decodeSlotFont(fs.readFileSync(p.downlinkSlot(3)));
  assert.equal(terminal.type, FRAME_TYPE.CONTROL);
  assert.equal(terminal.payload.kind, 'status');
  assert.equal(terminal.payload.state, 'restart');
  assert.match(terminal.payload.detail, /Restart WoW/);
  assert.equal(fs.statSync(p.downlinkSlot(4)).size, 0, 'zero partial chunks written');
  assert.equal(fs.statSync(p.downlinkSlot(5)).size, 0, 'zero partial chunks written');
});

test('watcher.js emits CONTROL(ack) immediately inside enqueue() before earlier queued turns finish', async (t) => {
  const root = tmp('faic-watch-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  const p = wowPaths(wowDir);
  ensurePool(wowDir, { poolSize: 20 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 20 });
  const cfg = { ...DEFAULTS, wowDir, provider: 'echo', pollMs: 60000 };
  const watcher = startWatcher({ cfg, wowDir, downlink: dl, screenReader: false, voiceInbox: false, log: () => {} });
  t.after(() => watcher.stop());

  // Enqueue two requests back-to-back synchronously: BOTH acks must be written
  // to disk immediately before the async queue finishes processing request 1.
  const p1 = watcher.enqueue({ id: 'req-1', question: 'first', downlink: { gen: 1, nextSlot: 1 } });
  const p2 = watcher.enqueue({ id: 'req-2', question: 'second', downlink: { gen: 1, nextSlot: 1 } });

  const ack1 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(1)));
  const ack2 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(2)));
  assert.equal(ack1.type, FRAME_TYPE.CONTROL);
  assert.equal(ack1.payload.kind, 'ack');
  assert.equal(ack1.payload.id, 'req-1');
  assert.equal(ack2.type, FRAME_TYPE.CONTROL);
  assert.equal(ack2.payload.kind, 'ack');
  assert.equal(ack2.payload.id, 'req-2');

  await Promise.all([p1, p2]);
  const rep1 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(3)));
  const rep2 = decodeSlotFont(fs.readFileSync(p.downlinkSlot(4)));
  assert.equal(rep1.type, FRAME_TYPE.REPLY);
  assert.equal(rep1.payload.id, 'req-1');
  assert.equal(rep2.type, FRAME_TYPE.REPLY);
  assert.equal(rep2.payload.id, 'req-2');
});

// --- Live.lua (fengari with injectable slotReader / sentinelProbe / clock) ---

const LIVE_FILES = [
  'Locale.lua', 'Json.lua', 'DownlinkCodec.lua', 'Live.lua',
  'Chats.lua', 'Personas.lua', 'UI.lua', 'Core.lua',
];

const LIVE_PRELUDE = `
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
      if k == "GetStringHeight" then return function() return 10 end end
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
  WorldFrame = newRegion("Frame")
  UIParent = newRegion("Frame")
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

  -- Deterministic virtual timer queue.
  TIMERS = {}
  C_Timer = {
    After = function(delay, fn)
      TIMERS[#TIMERS + 1] = { at = NOW + delay, delay = delay, fn = fn }
    end,
    NewTicker = function() end,
  }
  function ADVANCE(dt)
    local target = NOW + dt
    while true do
      local bestIdx, bestAt = nil, nil
      for i, t in ipairs(TIMERS) do
        if t.at <= target + 1e-9 and (not bestAt or t.at < bestAt) then
          bestIdx, bestAt = i, t.at
        end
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

const LIVE_HARNESS = `
  ns.Uplink = { busy = false, Init = function() end, Warmup = function() end }
  ns.Voice = { Find = function() return nil end, Available = function() return false end }
  ns.Collect = { Gather = function() return {}, {}, {} end, Links = function() return nil end, Clean = function(_, s) return s end }
  ns.db = ForeverAICompanion_DB or {}
  ns.Chats:Init()
  ns.Personas:Set("fizzi")

  SLOTS = {}
  POLL_LOG = {}
  SENTINEL_OK = true

  ns.Live:SetHooks({
    sentinelProbe = function() return SENTINEL_OK end,
    slotReader = function(fontPath, cb)
      local n = tonumber(fontPath:match("(%d+)%.ttf$"))
      POLL_LOG[#POLL_LOG + 1] = { slot = n, at = NOW, state = ns.Live.pollState }
      ns.DownlinkCodec.fontStringCount = (ns.DownlinkCodec.fontStringCount or 0) + 1
      local entry = SLOTS[n]
      if not entry then
        cb({ status = "empty" })
      elseif type(entry) == "function" then
        cb(entry(n))
      else
        cb(entry)
      end
    end,
    clock = {
      getTime = function() return NOW end,
      epoch = function() return EPOCH end,
      after = function(d, fn) C_Timer.After(d, fn) end,
    },
  })
`;

test('Live.lua 5-state poller: BACKGROUND_IDLE 0 polling, BURST_DRAIN multi-chunk, WINDOW_OPEN_IDLE 3 s, AWAITING_ACK 0.25 s -> AWAITING_REPLY 0.5/1.0 s', () => {
  const out = runLua(LIVE_HARNESS + `
    -- Startup drain finds status=ready in Slot 1, then settles to BACKGROUND_IDLE with 0 polling.
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 4, ts = EPOCH, state = "ready" } } }
    ns.Live:Init()
    ADVANCE(1)
    local afterStart = ns.Live:AppState() .. "|" .. ns.Live.pollState .. "|" .. ns.db.nextSlot .. "|" .. tostring(ns.db.poolGen)
    local pollsBeforeIdle = #POLL_LOG
    ADVANCE(60) -- 60 s in BACKGROUND_IDLE: zero polls!
    local pollsAfterIdle = #POLL_LOG

    -- Open window: immediate 2-poll (0 ms + 0.1 s), then 3 s cadence.
    ns.UI:Show()
    ADVANCE(0.2)
    local openState = ns.Live.pollState
    local pollsOnShow = #POLL_LOG - pollsAfterIdle
    ADVANCE(6.1) -- 2 ticks at 3 s
    local pollsDuringOpen = #POLL_LOG - pollsAfterIdle - pollsOnShow
    ns.UI.frame:Hide()
    local pollsAfterHideMark = #POLL_LOG
    ADVANCE(30)
    local pollsAfterHide = #POLL_LOG - pollsAfterHideMark

    -- Simulate pending request: AWAITING_ACK (0.25 s), then CONTROL(ack) -> AWAITING_REPLY (0.5 s for 30 s, then 1.0 s).
    local chat = ns.Chats:Current()
    local entry = { id = "q1", question = "hi", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, entry)
    ns.Live:OnSent()
    local ackState = ns.Live.pollState
    local beforeAckPolls = #POLL_LOG
    ADVANCE(1.01) -- 4 polls at 0.25 s
    local ackPolls = #POLL_LOG - beforeAckPolls

    -- Deliver CONTROL(ack) in Slot 2 -> transitions to AWAITING_REPLY.
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "ack", gen = 4, ts = EPOCH, id = "q1" } } }
    ADVANCE(0.5)
    local replyStateFast = ns.Live.pollState
    local beforeFast = #POLL_LOG
    ADVANCE(2.01) -- ~4 polls at 0.5 s
    local fastPolls = #POLL_LOG - beforeFast

    -- After 30 s, AWAITING_REPLY slows to 1.0 s.
    ADVANCE(31)
    local beforeSlow = #POLL_LOG
    ADVANCE(4.01) -- ~4 polls at 1.0 s
    local slowPolls = #POLL_LOG - beforeSlow

    -- Multi-chunk REPLY in Slots 3 and 4 drains via BURST_DRAIN (~0.1 s) and delivers full text.
    SLOTS[3] = { status = "ok", frame = { type = 1, seq = 0, fin = false, messageId = 3,
      payload = { id = "q1", gen = 4, text = "Hello " } } }
    SLOTS[4] = { status = "ok", frame = { type = 1, seq = 1, fin = true, messageId = 3,
      payload = { id = "q1", ok = true, text = "Azeroth!" } } }
    ADVANCE(1.2)
    local answer = entry.status .. ":" .. tostring(entry.answer) .. ":" .. ns.db.nextSlot .. ":" .. ns.Live.pollState

    RESULT = table.concat({
      afterStart, tostring(pollsAfterIdle - pollsBeforeIdle), openState, tostring(pollsOnShow),
      tostring(pollsDuringOpen), tostring(pollsAfterHide), ackState, tostring(ackPolls),
      replyStateFast, tostring(fastPolls), tostring(slowPolls), answer,
    }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [
    afterStart, idlePolls, openState, pollsOnShow, pollsDuringOpen, pollsAfterHide,
    ackState, ackPolls, replyStateFast, fastPolls, slowPolls, answer,
  ] = out.split('#');
  assert.equal(afterStart, 'ready|BACKGROUND_IDLE|2|4');
  assert.equal(idlePolls, '0', 'BACKGROUND_IDLE performs zero polling');
  assert.equal(openState, 'WINDOW_OPEN_IDLE');
  assert.equal(pollsOnShow, '2', 'immediate 2-poll drain on UI:OnShow');
  assert.equal(pollsDuringOpen, '2', '3 s cadence while window open');
  assert.equal(pollsAfterHide, '0', 'hiding window stops idle polling');
  assert.equal(ackState, 'AWAITING_ACK');
  assert.equal(Number(ackPolls), 4, '0.25 s cadence during AWAITING_ACK');
  assert.equal(replyStateFast, 'AWAITING_REPLY');
  assert.equal(Number(fastPolls), 4, '0.5 s cadence during first 30 s of AWAITING_REPLY');
  assert.equal(Number(slowPolls), 4, '1.0 s cadence after 30 s of AWAITING_REPLY');
  assert.equal(answer, 'done:Hello Azeroth!:5:BACKGROUND_IDLE');
});

test('Live.lua Slot-1 poolGen sync across /reload vs pool reset (empty or new gen)', () => {
  const out = runLua(LIVE_HARNESS + `
    -- Case 1: /reload with same poolGen = 7, cursor at nextSlot = 5 -> preserves nextSlot = 5 and drains Slot 5.
    ns.db.poolGen = 7
    ns.db.nextSlot = 5
    ns.db.lastFrameTs = EPOCH - 60
    ns.db.lastAppState = "ready"
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 7, ts = EPOCH - 300, state = "ready" } } }
    SLOTS[5] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 5,
      payload = { kind = "status", gen = 7, ts = EPOCH, state = "need-ai", detail = "Pick an AI" } } }
    ns.Live:Init()
    ADVANCE(1)
    local sameGen = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen) .. ":" .. ns.Live:AppState() .. ":" .. tostring(ns.Live:AppDetail())

    -- Case 2: WoW restarted after resetPool (Slot 1 is empty after 2 probes 0 ms + 0.15 s) -> resets nextSlot = 1.
    SLOTS = {}
    ns.db.poolGen = 7
    ns.db.nextSlot = 12
    ns.Live:Init()
    ADVANCE(0.5)
    local emptyReset = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen)

    -- Case 3: New poolGen = 8 already written to Slot 1 -> resets to 1, dispatches Slot 1, burst-drains Slot 2.
    ns.db.poolGen = 7
    ns.db.nextSlot = 12
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 10,
      payload = { kind = "status", gen = 8, ts = EPOCH, state = "ready" } } }
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 11,
      payload = { kind = "status", gen = 8, ts = EPOCH, state = "need-login" } } }
    ns.Live:Init()
    ADVANCE(1)
    local newGen = ns.db.nextSlot .. ":" .. tostring(ns.db.poolGen) .. ":" .. ns.Live:AppState()

    RESULT = table.concat({ sameGen, emptyReset, newGen }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [sameGen, emptyReset, newGen] = out.split('#');
  assert.equal(sameGen, '6:7:need-ai:Pick an AI');
  assert.equal(emptyReset, '1:nil');
  assert.equal(newGen, '3:8:need-login');
});

test('Live.lua Sentinel failure, 15 s grace / 11 min STALE, unknown control kind, poisoned slot, exhaustion & /ai status', () => {
  const out = runLua(LIVE_HARNESS + `
    -- 1. Sentinel Font failure -> restart immediately, 0 slot reads.
    SENTINEL_OK = false
    ns.Live:Init()
    ADVANCE(20)
    local sentinelFail = ns.Live:AppState() .. ":" .. #POLL_LOG

    -- 2. Fresh login with an old frame (> 11 min old) stays checking, then goes closed after 15 s grace.
    SENTINEL_OK = true
    POLL_LOG = {}
    SLOTS = {
      [1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
        payload = { kind = "status", gen = 1, ts = EPOCH - 900, state = "ready" } } },
    }
    ns.db.nextSlot = 1
    ns.Live:Init()
    ADVANCE(5)
    local duringGrace = ns.Live:AppState() .. ":" .. ns.db.nextSlot
    ADVANCE(11)
    local afterGrace = ns.Live:AppState()

    -- 3. Fresh frame -> ready; unknown CONTROL kind refreshes lastFrameTs and advances nextSlot;
    --    exceeding STALE (660 s) -> stuck; clean closed -> closed (never stuck).
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local freshReady = ns.Live:AppState()
    ADVANCE(600) -- 10 min: still ready
    SLOTS[3] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 3,
      payload = { kind = "future-kind", gen = 1, ts = EPOCH } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local afterUnknown = ns.Live:AppState() .. ":" .. ns.db.nextSlot
    ADVANCE(661) -- > 11 min without a frame -> stuck
    local becameStuck = ns.Live:AppState()

    -- Clean closed stays closed even after > 11 min.
    SLOTS[4] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 4,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "closed" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local cleanClosed = ns.Live:AppState()
    ADVANCE(800)
    local stillClosed = ns.Live:AppState()

    -- 4. Poisoned slot advances nextSlot past cached slot and reads the following frame.
    SLOTS[5] = { status = "error", err = "bad_checksum" }
    SLOTS[6] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 6,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local afterPoison = ns.Live:AppState() .. ":" .. ns.db.nextSlot .. ":" .. tostring(ns.Live.lastError)

    -- /ai status prints nextSlot, poolGen, AppState, and session FontString count.
    local statusText = ns.Live:Status()

    -- 5. Reserve slot exhaustion / nextSlot > 2000 stops polling and surfaces restart WoW detail.
    ns.db.nextSlot = 2000
    SLOTS[2000] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 99,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "restart", detail = "Restart WoW now" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local pollsAtStop = #POLL_LOG
    ns.UI:Show()
    ns.Live:PollNow()
    ADVANCE(20)
    local pollsAfterStop = #POLL_LOG - pollsAtStop
    local tipTitle, tipText = ns.UI:AppStatusHelp()

    RESULT = table.concat({
      sentinelFail, duringGrace, afterGrace, freshReady, afterUnknown,
      becameStuck, cleanClosed, stillClosed, afterPoison, statusText,
      ns.Live:AppState() .. ":" .. pollsAfterStop .. ":" .. tostring(tipTitle) .. ":" .. tostring(tipText),
    }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [
    sentinelFail, duringGrace, afterGrace, freshReady, afterUnknown,
    becameStuck, cleanClosed, stillClosed, afterPoison, statusText, exhausted,
  ] = out.split('#');
  assert.equal(sentinelFail, 'restart:0');
  assert.equal(duringGrace, 'checking:2', 'old frame drained but ignored for liveness');
  assert.equal(afterGrace, 'closed', '15 s grace expires to closed');
  assert.equal(freshReady, 'ready');
  assert.equal(afterUnknown, 'ready:4', 'unknown control kind refreshes lastFrameTs and advances cursor');
  assert.equal(becameStuck, 'stuck', '> 11 min without frame transitions to stuck');
  assert.equal(cleanClosed, 'closed');
  assert.equal(stillClosed, 'closed', 'clean closed never turns into stuck');
  assert.equal(afterPoison, 'ready:7:bad_checksum', 'poisoned slot skipped without retrying in place');
  assert.match(statusText, /app=ready, slot=7\/2000, gen=1, fonts=\d+/);
  assert.equal(exhausted, 'restart:0:Restart WoW to finish setting up Forever AI Companion Next:Restart WoW now');
});

test('Live.lua + UI.lua: NO_SIGNAL appears after 10 s without ack and is suppressed once CONTROL(ack) arrives', () => {
  const out = runLua(LIVE_HARNESS + `
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "ready" } } }
    ns.Live:Init()
    ADVANCE(1)
    ns.UI:Show()

    local chat = ns.Chats:Current()
    local entry = { id = "q-ack", question = "test", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, entry)
    ns.Live:OnSent()

    ADVANCE(5)
    ns.UI:RefreshStatusBar()
    local at5 = ns.UI.channel.textValue or ""

    ADVANCE(6) -- 11 s without ack -> NO_SIGNAL
    ns.UI:RefreshStatusBar()
    local at11 = ns.UI.channel.textValue or ""

    -- CONTROL(ack) arrives -> NO_SIGNAL suppressed even after 30 s more waiting!
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "ack", gen = 1, ts = EPOCH, id = "q-ack" } } }
    ADVANCE(1)
    ADVANCE(30)
    ns.UI:RefreshStatusBar()
    local afterAck = ns.UI.channel.textValue or ""

    RESULT = table.concat({ at5, at11, afterAck }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [at5, at11, afterAck] = out.split('#');
  assert.doesNotMatch(at5, /No signal/);
  assert.match(at11, /No signal/);
  assert.doesNotMatch(afterAck, /No signal/);
});
