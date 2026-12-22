// Track 8 (#43), addon side: the Rune Halo burst protocol in Uplink.lua, Live.lua
// and Core.lua, tested under fengari against a fake `ns.RuneHalo`
// (fake-runehalo.js). The wire contract is companion/test/fixtures/rune-halo/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLua } from './helpers.js';
import { FAKE_RUNEHALO } from './fake-runehalo.js';
import { parseFrame } from '../src/uplink/grid.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/rune-halo/vectors.json'), 'utf8'));

const LUA_FILES = [
  'core/Locale.lua', 'core/Json.lua', 'core/Collect.lua', 'transport/Uplink.lua', 'transport/Voice.lua',
  'transport/DownlinkCodec.lua', 'transport/Live.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua',
  'ui/Theme.lua', 'ui/Window.lua', 'core/Core.lua',
];

const HARNESS = `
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
  FRAMES = {}
  CreateFrame = function(kind, name, parent)
    local f = newRegion(kind, parent)
    FRAMES[#FRAMES + 1] = f
    if name then _G[name] = f end
    return f
  end
  CreateFont = function() return newRegion("Font") end
  WorldFrame = newRegion("Frame"); WorldFrame.h = 768
  UIParent = newRegion("Frame"); UIParent.h = 768; UIParent.shown = true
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

  -- Live: scripted Downlink slots (SLOT_QUEUE) on the fake clock, app "ready".
  SLOT_QUEUE = {}
  SLOT_READS = {}
  function SETUP(opts)
    opts = opts or {}
    ns.db = {}
    ns.Chats:Init()
    ns.Personas:Set("fizzi")
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb)
        SLOT_READS[#SLOT_READS + 1] = NOW
        local f = table.remove(SLOT_QUEUE, 1)
        if f then cb({ status = "ok", frame = f }) else cb({ status = "empty" }) end
      end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })
    ns.Live:Init()
    ns.Live:SetAppState("ready")
    ADVANCE(5) -- settle the startup poll
    SLOT_READS = {}
    ns.Uplink:Init()
    FAKE = INSTALL_FAKE_RUNEHALO(opts.fake)
    FAIL = {}
    return FAKE
  end
  function CONTROL(payload)
    payload.ts = EPOCH
    return { type = 2, seq = 0, fin = true, messageId = 1, payload = payload }
  end
  -- Incompressible request bytes of about n bytes; 1200 B is a 4-Beat burst at 359 B/Beat.
  function PAYLOAD(n)
    local t, s = {}, 12345
    for i = 1, n do s = (s * 1103515245 + 12345) % 2147483648; t[i] = string.char(33 + math.floor(s / 65536) % 90) end
    return table.concat(t)
  end
  -- Prepares and plays a cast; returns the entry added to the chat.
  function ENTRY(id, burstId)
    local e = { id = id, question = "q " .. id, status = "pending", phase = "sending", pseq = 0, t = EPOCH, burstId = burstId }
    ns.Chats:AddMessage(ns.Chats:Current(), e)
    return e
  end
  function CAST(id, n, opts)
    opts = opts or {}
    opts.id = id
    if not opts.background and opts.onFail == nil then
      opts.onFail = function(code) FAIL[#FAIL + 1] = code; ns.Core:FailUnreadable(id, code) end
    end
    local frame = ns.Uplink.Frame(PAYLOAD(n))
    local ok, err = ns.Uplink:Prepare(frame, nil, opts)
    assert(ok, tostring(err))
    ns.Uplink:Reveal(opts.reveal)
    return ns.Uplink:ActiveBurst()
  end
  function KV(t)
    local keys = {}
    for k in pairs(t) do keys[#keys + 1] = k end
    table.sort(keys)
    local out = {}
    for _, k in ipairs(keys) do out[#out + 1] = k .. "=" .. tostring(t[k]) end
    return table.concat(out, ";")
  end
  function JS(list) return table.concat(list, ",") end
`;

const PRELUDE = HARNESS + FAKE_RUNEHALO;

function run(script) {
  return runLua(script, {}, LUA_FILES, PRELUDE);
}

function kv(out) {
  const result = {};
  for (const part of out.split(';')) {
    const i = part.indexOf('=');
    result[part.slice(0, i)] = part.slice(i + 1);
  }
  return result;
}

// --- Framing (contract section 1) ------------------------------------------------

const HEXLIB = `
  local function hex(s) return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end)) end
`;

for (const c of vectors.cases) {
  test(`golden vectors: ${c.name} frames split byte-for-byte at burstId 0xA5C3`, () => {
    const caps = c.beats.map((b) => b.frameHex.length / 2);
    const out = runLua(`
      ${HEXLIB}
      local CAPS = { ${caps.join(',')} }
      local fake = INSTALL_FAKE_RUNEHALO({ capacity = function(j) return CAPS[j + 1] or CAPS[#CAPS] end })
      local single = ns.Uplink.Frame(TEXT)
      ns.Uplink.lastBurstId = 0xA5C2
      assert(ns.Uplink:Prepare(single, nil, { id = "g" }))
      local frames = {}
      for i, b in ipairs(fake.builds) do frames[i] = hex(b.frame) end
      local forced = ns.Uplink.Frame(TEXT, nil, true)
      RESULT = KV({
        single = hex(single),
        frames = table.concat(frames, ","),
        js = JS((function() local js = {}; for i, b in ipairs(fake.builds) do js[i] = b.j end; return js end)()),
        burstId = ns.Uplink:ActiveBurst().burstId,
        beats = ns.Uplink.last.beats,
        bytes = ns.Uplink.last.bytes,
        forcedV1 = forced:byte(5),
      })
    `, { TEXT: c.text }, ['core/Locale.lua', 'core/Json.lua', 'transport/Uplink.lua'], `${HARNESS}${FAKE_RUNEHALO}`);
    const r = kv(out);
    assert.equal(r.single, c.singleFrameHex, 'Uplink.Frame(text) equals singleFrameHex');
    assert.equal(r.frames, c.beats.map((b) => b.frameHex).join(','));
    assert.equal(r.js, c.beats.map((_, i) => i).join(','));
    assert.equal(r.burstId, String(0xa5c3));
    assert.equal(r.beats, String(c.beats.length));
    assert.equal(r.bytes, String(c.singleFrameHex.length / 2));
    assert.equal(r.forcedV1, '1', 'forceV1 never compresses');
  });
}

test('a one-Beat frame is the single frame itself, no header; a multi-Beat chunk reassembles byte-identical', () => {
  const out = run(`
    SETUP({ fake = { capacity = function() return 359 end } })
    local small = ns.Uplink.Frame("{\\"id\\":\\"x\\",\\"cancel\\":true}")
    assert(ns.Uplink:Prepare(small, nil, { id = "s", onFail = function() end }))
    local one = FAKE.builds[1].frame == small and #FAKE.builds == 1
    ns.Uplink:Release("s", "ack")
    FAKE.builds = {}
    local big = ns.Uplink.Frame(PAYLOAD(1200))
    assert(ns.Uplink:Prepare(big, nil, { id = "b", onFail = function() end }))
    local frames = {}
    for i, b in ipairs(FAKE.builds) do frames[i] = b.frame end
    RESULT = KV({ one = tostring(one), beats = #frames, same = tostring(FAKE.Reassemble(frames) == big),
      v1 = tostring(frames[1]:byte(5) == 1), hdr = frames[1]:byte(9) .. "," .. frames[1]:byte(10) .. "," .. frames[2]:byte(13) .. "," .. frames[2]:byte(14) })
  `);
  const r = kv(out);
  assert.equal(r.one, 'true');
  assert.equal(r.beats, '4');
  assert.equal(r.same, 'true');
  assert.equal(r.v1, 'true');
  assert.equal(r.hdr, '30,66,1,4', '0x1E 0x42 ... index count');
});

test('every Beat of a background cast carries the background tag; a one-Beat one is still the bare frame', () => {
  const out = run(`
    SETUP({ fake = { capacity = function() return 359 end } })
    local function tags(frame, background)
      FAKE.builds = {}
      assert(ns.Uplink:Prepare(frame, nil, { id = "x", background = background, onFail = function() end, onAbort = function() end }))
      local list = {}
      for i, b in ipairs(FAKE.builds) do list[i] = b.frame:byte(10) end
      local bare = #FAKE.builds == 1 and FAKE.builds[1].frame == frame
      ns.Uplink:Release("x", "ack")
      return bare and "bare" or table.concat(list, ",")
    end
    local big, small = ns.Uplink.Frame(PAYLOAD(1200)), ns.Uplink.Frame("{}")
    RESULT = KV({ background = tags(big, true), manual = tags(big, false), small = tags(small, true) })
  `);
  assert.deepEqual(kv(out), { background: '98,98,98,98', manual: '66,66,66,66', small: 'bare' });
});

test('Fits: at most 255 Beats and MAX_FRAME_BYTES', () => {
  const out = run(`
    SETUP({ fake = { capacity = function() return 30 end } }) -- 12-byte chunks
    local r = {
      cap = tostring(ns.Uplink:Fits(255 * 12)),
      over = tostring(ns.Uplink:Fits(255 * 12 + 1)),
    }
    FAKE.capacity = function() return 359 end
    r.max = tostring(ns.Uplink:Fits(ns.Uplink.MAX_FRAME_BYTES))
    r.tooBig = tostring(ns.Uplink:Fits(ns.Uplink.MAX_FRAME_BYTES + 1))
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { cap: 'true', max: 'true', over: 'false', tooBig: 'false' });
});

test('burstId: random seed once per load (1..65535), +1 per cast, 65535 wraps to 1', () => {
  const out = runLua(`
    local first = ns.Uplink.lastBurstId
    local ids = {}
    local function cast()
      assert(ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(1200)), nil, { id = "c" .. #ids, onFail = function() end }))
      ids[#ids + 1] = ns.Uplink:ActiveBurst().burstId
      ns.Uplink:Release(nil, "ack")
    end
    FAKE = INSTALL_FAKE_RUNEHALO()
    cast(); cast()
    ns.Uplink.lastBurstId = 65534
    cast(); cast(); cast()
    RESULT = KV({ seed = first, seedArgs = SEEDARGS, ids = JS(ids) })
  `, {}, ['core/Locale.lua', 'core/Json.lua', 'transport/Uplink.lua'],
  `math.random = function(a, b) SEEDARGS = a .. "," .. b; return 777 end\n${HARNESS}${FAKE_RUNEHALO}`);
  const r = kv(out);
  assert.equal(r.seedArgs, '1,65535');
  assert.equal(r.seed, '777');
  assert.equal(r.ids, '778,779,65535,1,2');
});

// --- Retention and replay (contract section 5) -----------------------------------

test('retention is released on ack, failed, reply, cancel and a superseding cast', () => {
  const out = run(`
    SETUP()
    local r = {}
    local function fresh(id)
      local e = ENTRY(id)
      local ab = CAST(id, 1200)
      e.burstId = ab.burstId
      FAKE:Finish(true)
      return e
    end
    local function state() return tostring(ns.Uplink:ActiveBurst() == nil) .. "/" .. tostring(ns.Uplink.busy) end

    fresh("a1"); ns.Core:ApplyControl({ kind = "ack", id = "a1" })
    r.ack = state()
    local e = fresh("f1"); ns.Core:ApplyControl({ kind = "failed", burstId = e.burstId, errCode = "unreadable", failedAt = EPOCH })
    r.failed = state() .. "/" .. e.status
    fresh("r1"); ns.Core:ApplyReply({ id = "r1", ok = true, text = "hi" })
    r.reply = state()
    fresh("c1"); ns.Core:CancelPending("c1")
    r.cancel = tostring(ns.Uplink:ActiveBurst() == nil)
    FAKE:Finish(true) -- the Cancel strip itself
    r.cancelSent = FAKE.plays[#FAKE.plays].list[1].j .. "/" .. #FAKE.plays[#FAKE.plays].list

    -- A manual burst nobody answered keeps its Beats after the lock is released
    -- (the app is not ready), and a new cast replaces them.
    ns.Uplink:Release(nil, "ack")
    ns.Live:SetAppState("closed")
    fresh("m1"); local old = ns.Uplink:ActiveBurst().burstId
    ADVANCE(3.1)
    r.keptAfterLock = ns.Uplink:ActiveBurst().id .. "/" .. tostring(ns.Uplink.busy)
    CAST("m2", 1200)
    r.superseded = ns.Uplink:ActiveBurst().id
    local plays = #FAKE.plays
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = old, round = 1, missing = { 0 } })
    r.staleIgnored = tostring(#FAKE.plays == plays)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.ack, 'true/false');
  assert.equal(r.failed, 'true/false/error');
  assert.equal(r.reply, 'true/false');
  assert.equal(r.cancel, 'true');
  assert.equal(r.cancelSent, '0/1', 'Stop still sends a one-Beat out-of-band cancel');
  assert.equal(r.keptAfterLock, 'm1/false');
  assert.equal(r.superseded, 'm2');
  assert.equal(r.staleIgnored, 'true');
});

test('a superseded background burst fires onAbort("superseded")', () => {
  const out = run(`
    SETUP()
    local aborted = {}
    local function bg(id) CAST(id, 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = id .. ":" .. reason end }); FAKE:Finish(true) end
    bg("one"); bg("two")
    RESULT = KV({ aborted = JS(aborted), active = ns.Uplink:ActiveBurst().id })
  `);
  assert.deepEqual(kv(out), { aborted: 'one:superseded', active: 'two' });
});

test('the Stop cancel is the single frame of the cancel request', () => {
  const out = run(`
    SETUP()
    ENTRY("c1")
    CAST("c1", 1200)
    ns.Core:CancelPending("c1")
    RESULT = KV({ hex = (FAKE.plays[#FAKE.plays].list[1].frame:gsub(".", function(c) return string.format("%02x", c:byte()) end)) })
  `);
  const req = JSON.parse(parseFrame(Buffer.from(kv(out).hex, 'hex')).toString('utf8'));
  assert.equal(req.id, 'c1');
  assert.equal(req.cancel, true);
});

test('retransmit replays only the missing Beats, each round once, with the same built Beats', () => {
  const out = run(`
    SETUP()
    local ab = CAST("s1", 1200)
    FAKE:Finish(true)
    local initial = FAKE.plays[1].list
    local r = { builds = #FAKE.builds }
    local function retransmit(round, missing, burstId)
      return ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = burstId or ab.burstId, round = round, missing = missing })
    end
    r.first = tostring(retransmit(1, { 1, 3 }))
    r.js1 = JS(FAKE.plays[2].js)
    r.same = tostring(FAKE.plays[2].list[1] == initial[2] and FAKE.plays[2].list[2] == initial[4])
    FAKE:Finish(true)
    local plays = #FAKE.plays
    r.again = tostring(retransmit(1, { 0, 1, 2, 3 }))
    r.lower = tostring(retransmit(0, { 0 }))
    r.wrongBurst = tostring(retransmit(2, { 0 }, ab.burstId + 1))
    r.ignored = tostring(#FAKE.plays == plays)
    r.second = tostring(retransmit(2, { 2 }))
    r.js2 = JS(FAKE.plays[#FAKE.plays].js)
    FAKE:Finish(true)
    r.third = tostring(retransmit(2, { 0 }))
    r.noReencode = tostring(#FAKE.builds == r.builds)
    -- A retransmit that lands while the Beats are still playing waits for the end.
    ns.Uplink:Release(nil, "ack")
    local ab2 = CAST("s2", 1200)
    local before = #FAKE.plays
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab2.burstId, round = 1, missing = { 2 } })
    r.queued = tostring(#FAKE.plays == before)
    FAKE:Finish(true)
    r.afterQueued = #FAKE.plays - before .. "/" .. JS(FAKE.plays[#FAKE.plays].js)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.first, 'true');
  assert.equal(r.js1, '1,3');
  assert.equal(r.same, 'true');
  assert.equal(r.again, 'false');
  assert.equal(r.lower, 'false');
  assert.equal(r.wrongBurst, 'false');
  assert.equal(r.ignored, 'true');
  assert.equal(r.second, 'true');
  assert.equal(r.js2, '2');
  assert.equal(r.third, 'false');
  assert.equal(r.noReencode, 'true');
  assert.equal(r.queued, 'true');
  assert.equal(r.afterQueued, '1/2');
});

test('a retransmit only replays valid, ascending, unique indices of the burst', () => {
  const out = run(`
    SETUP()
    local ab = CAST("s1", 1200)
    FAKE:Finish(true)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 3, 1, 1, 9, -1, 2 } })
    local js = JS(FAKE.plays[2].js)
    FAKE:Finish(true)
    local empty = ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 2, missing = { 9 } })
    RESULT = KV({ js = js, empty = tostring(empty) })
  `);
  assert.deepEqual(kv(out), { empty: 'false', js: '1,2,3' });
});

// --- Live: polling cadence and BURST_DRAIN coalescing -----------------------------

test('Live:OnSent polls AWAITING_ACK first after 0.10 s, then every 0.25 s', () => {
  const out = run(`
    SETUP()
    ENTRY("p1") -- pending and unacked
    local t0 = NOW
    ns.Live:OnSent()
    ADVANCE(0.8)
    local rel = {}
    for i, t in ipairs(SLOT_READS) do rel[i] = string.format("%.2f", t - t0) end
    RESULT = KV({ reads = JS(rel), state = ns.Live.pollState })
  `);
  const r = kv(out);
  assert.equal(r.reads, '0.10,0.35,0.60');
  assert.equal(r.state, 'AWAITING_ACK');
});

const COALESCE = `
  local ab
  local function start()
    SETUP()
    ENTRY("q1")
    ab = CAST("q1", 1200)
    FAKE:Finish(true)
  end
  local function ctrl(kind, extra)
    local p = { kind = kind, id = "q1", burstId = ab.burstId }
    for k, v in pairs(extra or {}) do p[k] = v end
    return CONTROL(p)
  end
  local function drain()
    ns.Live:EnterBurstDrain(true)
    ADVANCE(1)
  end
`;

test('BURST_DRAIN applies only the highest retransmit round of a sweep (and a later sweep applies its own)', () => {
  const out = run(`
    ${COALESCE}
    start()
    local r = {}
    SLOT_QUEUE = { ctrl("retransmit", { round = 1, missing = { 0, 1, 2 } }), ctrl("retransmit", { round = 2, missing = { 2 } }), CONTROL({ kind = "future-thing" }) }
    drain()
    r.plays = #FAKE.plays
    r.js = JS(FAKE.plays[#FAKE.plays].js)
    FAKE:Finish(true)
    -- Round order does not matter inside a sweep: the highest round wins.
    ns.Uplink:Release(nil, "ack")
    ENTRY("q2")
    ab = CAST("q2", 1200)
    FAKE:Finish(true)
    SLOT_QUEUE = { ctrl("retransmit", { id = "q2", round = 2, missing = { 3 } }), ctrl("retransmit", { id = "q2", round = 1, missing = { 0 } }) }
    drain()
    r.reordered = JS(FAKE.plays[#FAKE.plays].js)
    FAKE:Finish(true)
    r.sweepA = #FAKE.plays
    -- A later sweep with an already applied round does nothing.
    SLOT_QUEUE = { ctrl("retransmit", { id = "q2", round = 2, missing = { 1 } }) }
    drain()
    r.staleRound = tostring(#FAKE.plays == r.sweepA)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.plays, '2', 'initial play + exactly one replay');
  assert.equal(r.js, '2');
  assert.equal(r.reordered, '3');
  assert.equal(r.staleRound, 'true');
});

test('a retransmit round from a later sweep is applied on its own', () => {
  const out = run(`
    ${COALESCE}
    start()
    SLOT_QUEUE = { ctrl("retransmit", { round = 1, missing = { 0, 1 } }) }
    drain()
    FAKE:Finish(true)
    SLOT_QUEUE = { ctrl("retransmit", { round = 2, missing = { 1 } }) }
    drain()
    RESULT = KV({ plays = #FAKE.plays, js = JS(FAKE.plays[#FAKE.plays].js) })
  `);
  assert.deepEqual(kv(out), { js: '1', plays: '3' });
});

for (const [name, behind] of [
  ['ack', `ctrl("ack")`],
  ['failed', `ctrl("failed", { errCode = "unreadable", failedAt = EPOCH })`],
  ['REPLY', `{ type = 1, reply = { id = "q1", ok = true, text = "hi" } }`],
  ['progress', `ctrl("progress", { pseq = 1, cue = "thinking" })`],
]) {
  test(`a retransmit is dropped when ${name} for that burst drained in the same sweep`, () => {
    const out = run(`
      ${COALESCE}
      start()
      ns.Live.reassembler = {
        Push = function(_, f) return { status = "complete", reply = f.reply } end,
        ExportPending = function() return nil end, AbortPending = function() end,
      }
      local plays = #FAKE.plays
      SLOT_QUEUE = { ctrl("retransmit", { round = 1, missing = { 1 } }), ${behind} }
      drain()
      RESULT = KV({ replayed = tostring(#FAKE.plays ~= plays), active = tostring(ns.Uplink:ActiveBurst() == nil) })
    `);
    assert.deepEqual(kv(out), { active: 'true', replayed: 'false' });
  });
}

test('the retransmit is also dropped by a terminal that only matches the request id', () => {
  const out = run(`
    ${COALESCE}
    start()
    local plays = #FAKE.plays
    -- Keep retention alive on the Uplink side: only Live's own sweep check can drop it.
    ns.Uplink.Release = function() return false end
    SLOT_QUEUE = { ctrl("retransmit", { round = 1, missing = { 1 } }), CONTROL({ kind = "ack", id = "q1" }) }
    drain()
    RESULT = KV({ replayed = tostring(#FAKE.plays ~= plays) })
  `);
  assert.equal(kv(out).replayed, 'false');
});

// --- Core: failed matching --------------------------------------------------------

test('CONTROL(failed) matches the burstId first, ignores strangers, and keeps the failedAt fallback', () => {
  const out = run(`
    SETUP()
    local r = {}
    local n = 0
    local function pair()
      n = n + 1
      local a, b = ENTRY("a" .. n), ENTRY("b" .. n)
      a.burstId, b.burstId = 4242, 4343
      return a, b
    end
    local a, b = pair()
    ns.Core:ApplyControl({ kind = "failed", burstId = 4242, errCode = "unreadable", failedAt = EPOCH, message = "No luck" })
    r.match = a.status .. "/" .. tostring(a.errCode) .. "/" .. b.status
    local c, d = pair()
    ns.Core:ApplyControl({ kind = "failed", burstId = 9999, errCode = "unreadable", failedAt = EPOCH })
    r.stranger = c.status .. "/" .. d.status
    local e, f = pair()
    ns.Core:ApplyControl({ kind = "failed", errCode = "unreadable", failedAt = EPOCH })
    r.legacy = e.status .. "/" .. f.status
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.match, 'error/unreadable/pending');
  assert.equal(r.stranger, 'pending/pending', 'a stale or background failure never fails an unrelated chat entry');
  assert.equal(r.legacy, 'error/error');
});

test('a failed for the active burst releases the lock and the retention', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("f1")
    local ab = CAST("f1", 1200)
    e.burstId = ab.burstId
    FAKE:Finish(true)
    local before = tostring(ns.Uplink.busy)
    SLOT_QUEUE = { CONTROL({ kind = "failed", burstId = ab.burstId, errCode = "unreadable", failedAt = EPOCH }) }
    ns.Live:EnterBurstDrain(true); ADVANCE(1)
    RESULT = KV({ before = before, busy = tostring(ns.Uplink.busy), active = tostring(ns.Uplink:ActiveBurst() == nil), status = e.status })
  `);
  assert.deepEqual(kv(out), { active: 'true', before: 'true', busy: 'false', status: 'error' });
});

test('a burstId-less failed releases the lock of the entries it failed', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("f1")
    CAST("f1", 1200)
    FAKE:Finish(true)
    ns.Core:ApplyControl({ kind = "failed", errCode = "unreadable", failedAt = EPOCH })
    RESULT = KV({ busy = tostring(ns.Uplink.busy), active = tostring(ns.Uplink:ActiveBurst() == nil), status = e.status })
  `);
  assert.deepEqual(kv(out), { active: 'true', busy: 'false', status: 'error' });
});

// --- The send lock -----------------------------------------------------------------

test('a manual cast holds the send lock from Prepare until ack', () => {
  const out = run(`
    SETUP()
    local r = {}
    ENTRY("l1")
    assert(ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(1200)), nil, { id = "l1", onFail = function() end }))
    r.preparing = tostring(ns.Uplink.busy)
    ns.Uplink:Reveal()
    FAKE:Finish(true)
    r.afterPlay = tostring(ns.Uplink.busy) .. "/" .. tostring(ns.Uplink:IsBusy())
    local ok, why = ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(100)), nil, { id = "l2" })
    r.second = tostring(ok) .. "/" .. tostring(why == ns.L.SEND_IN_PROGRESS)
    ADVANCE(3.1) -- blind replay in flight keeps it
    FAKE:Finish(true)
    r.replay = tostring(ns.Uplink.busy)
    ns.Core:ApplyControl({ kind = "ack", id = "l1" })
    r.acked = tostring(ns.Uplink.busy) .. "/" .. tostring(ns.Uplink:IsBusy())
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.preparing, 'true');
  assert.equal(r.afterPlay, 'true/true');
  assert.equal(r.second, 'false/true');
  assert.equal(r.replay, 'true');
  assert.equal(r.acked, 'false/false');
});

test('Core:Ask refuses with WAIT_PREVIOUS while the lock is held', () => {
  const out = run(`
    SETUP()
    local said
    ns.UI.SetStatus = function(_, s) said = s end
    ENTRY("l1")
    CAST("l1", 1200)
    FAKE:Finish(true)
    ns.Core:Ask("another question")
    RESULT = KV({ said = tostring(said == ns.L.WAIT_PREVIOUS), plays = #FAKE.plays })
  `);
  assert.deepEqual(kv(out), { plays: '1', said: 'true' });
});

test('a manual cast preempts a held or playing background burst', () => {
  const out = run(`
    SETUP()
    local r = {}
    local aborted = {}
    local bg = CAST("bg1", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    r.bgBusy = tostring(ns.Uplink.busy)
    r.bgActive = tostring(ns.Uplink:ActiveBurst().background)
    -- playing: the manual Prepare stops it
    ENTRY("m1")
    assert(ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(100)), nil, { id = "m1", onFail = function() end }))
    r.playingStop = JS(FAKE.stops) .. "/" .. JS(aborted)
    r.active = ns.Uplink:ActiveBurst().id
    ns.Uplink:Release(nil, "ack")
    -- held (already played): preempting drops it too
    aborted = {}
    CAST("bg2", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    FAKE:Finish(true)
    r.heldBefore = tostring(ns.Uplink:ActiveBurst() ~= nil)
    ns.Uplink:PreemptBackground()
    r.heldAfter = tostring(ns.Uplink:ActiveBurst() == nil) .. "/" .. JS(aborted)
    -- a retransmit for the preempted burst is ignored
    local plays = #FAKE.plays
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = bg.burstId, round = 1, missing = { 0 } })
    r.noReplay = tostring(#FAKE.plays == plays)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.bgBusy, 'false', 'a background cast never holds the manual lock');
  assert.equal(r.bgActive, 'true');
  assert.equal(r.playingStop, 'preempted/preempted');
  assert.equal(r.active, 'm1');
  assert.equal(r.heldBefore, 'true');
  assert.equal(r.heldAfter, 'true/preempted');
  assert.equal(r.noReplay, 'true');
});

test('Core:Ask preempts a background burst before preparing its own cast', () => {
  const out = run(`
    SETUP()
    local aborted = {}
    CAST("bg1", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    FAKE:Finish(true)
    ns.Core:Ask("what now")
    RESULT = KV({ aborted = JS(aborted), active = tostring(ns.Uplink:ActiveBurst() == nil) })
  `);
  assert.deepEqual(kv(out), { aborted: 'preempted', active: 'true' });
});

test('Track 9 hooks: ActiveBurst, AbortBackground, quiet check, background never blind-replays', () => {
  const out = run(`
    SETUP()
    local r = {}
    r.none = tostring(ns.Uplink:ActiveBurst())
    local aborted = {}
    local bg = CAST("bg1", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    FAKE:Finish(true)
    local ab = ns.Uplink:ActiveBurst()
    r.active = tostring(ab.burstId == bg.burstId) .. "/" .. ab.id .. "/" .. tostring(ab.background)
    ADVANCE(20)
    r.noBlind = tostring(#FAKE.plays == 1) .. "/" .. #aborted .. "/" .. tostring(ns.Uplink.busy)
    -- retransmit replays while quiet is false
    ns.Uplink:SetQuietCheck(function() return false end)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = bg.burstId, round = 1, missing = { 1 } })
    r.replayed = JS(FAKE.plays[#FAKE.plays].js)
    FAKE:Finish(true)
    -- retransmit under quiet aborts instead
    ns.Uplink:SetQuietCheck(function() return true end)
    local plays = #FAKE.plays
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = bg.burstId, round = 2, missing = { 1 } })
    r.quiet = tostring(#FAKE.plays == plays) .. "/" .. JS(aborted) .. "/" .. tostring(ns.Uplink:ActiveBurst() == nil)
    -- (a background cast that is about to play gives up under quiet too: see the seams tests)
    ns.Uplink:SetQuietCheck(function() return false end)
    -- AbortBackground
    CAST("bg2", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    FAKE:Finish(true)
    ns.Uplink:AbortBackground("manual-test")
    r.abort = JS(aborted) .. "/" .. tostring(ns.Uplink:ActiveBurst() == nil)
    -- AbortBackground never touches a manual cast
    ENTRY("m1"); CAST("m1", 1200)
    r.manual = tostring(ns.Uplink:AbortBackground("x")) .. "/" .. tostring(ns.Uplink:ActiveBurst().id)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.none, 'nil');
  assert.equal(r.active, 'true/bg1/true');
  assert.equal(r.noBlind, 'true/0/false');
  assert.equal(r.replayed, '1');
  assert.equal(r.quiet, 'true/quiet/true');
  assert.equal(r.abort, 'quiet,manual-test/true');
  assert.equal(r.manual, 'false/m1');
});

// --- Blind replay and fail-fast (manual bursts only) ----------------------------------

test('blind replay once at 3.0 s, fail-fast with timeout 4.0 s later, and a late REPLY still heals', () => {
  const out = run(`
    SETUP()
    local r = {}
    local e = ENTRY("b1")
    local ab = CAST("b1", 1200)
    e.burstId = ab.burstId
    local initial = FAKE.plays[1].list
    FAKE:Finish(true)
    ADVANCE(2.99)
    r.early = #FAKE.plays
    ADVANCE(0.02)
    r.replays = #FAKE.plays
    r.all = JS(FAKE.plays[2].js)
    r.same = tostring(FAKE.plays[2].list[1] == initial[1] and FAKE.plays[2].list[4] == initial[4])
    r.sameBurst = tostring(ns.Uplink:ActiveBurst().burstId == ab.burstId and ns.Uplink:ActiveBurst().id == "b1")
    r.builds = #FAKE.builds
    FAKE:Finish(true) -- the replay ends
    ADVANCE(3.9)
    r.beforeFail = e.status .. "/" .. #FAIL
    ADVANCE(0.2)
    r.failed = e.status .. "/" .. tostring(e.errCode) .. "/" .. tostring(e.timedOut) .. "/" .. JS(FAIL)
    r.released = tostring(ns.Uplink.busy) .. "/" .. tostring(ns.Uplink:ActiveBurst() == nil)
    ADVANCE(20)
    r.once = #FAKE.plays
    ns.Core:ApplyReply({ id = "b1", ok = true, text = "Here you go" })
    r.healed = e.status .. "/" .. tostring(e.answer) .. "/" .. tostring(e.errCode)
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.early, '1');
  assert.equal(r.replays, '2');
  assert.equal(r.all, '0,1,2,3');
  assert.equal(r.same, 'true');
  assert.equal(r.sameBurst, 'true');
  assert.equal(r.builds, '4', 'nothing is re-encoded');
  assert.equal(r.beforeFail, 'pending/0');
  assert.equal(r.failed, 'error/timeout/true/timeout', 'nothing confirmed the burst: the app may be closed, so not the runes message');
  assert.equal(r.released, 'false/true');
  assert.equal(r.once, '2', 'exactly one blind replay');
  assert.equal(r.healed, 'done/Here you go/nil');
});

test('an ack within the 3.0 s window cancels the blind replay; so do a retransmit and a failed', () => {
  const out = run(`
    SETUP()
    local r = {}
    ENTRY("a1"); CAST("a1", 1200); FAKE:Finish(true)
    ADVANCE(1); ns.Core:ApplyControl({ kind = "ack", id = "a1" }); ADVANCE(10)
    r.ack = #FAKE.plays
    ENTRY("a2"); local ab = CAST("a2", 1200); FAKE:Finish(true)
    ADVANCE(1)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 2 } })
    FAKE:Finish(true)
    r.retransmit = #FAKE.plays - 2
    ns.Uplink:Release(nil, "ack")
    local e = ENTRY("a3"); local ab3 = CAST("a3", 1200); e.burstId = ab3.burstId; FAKE:Finish(true)
    ADVANCE(1)
    ns.Core:ApplyControl({ kind = "failed", burstId = ab3.burstId, errCode = "unreadable", failedAt = EPOCH })
    local plays = #FAKE.plays
    ADVANCE(20)
    r.failed = tostring(#FAKE.plays == plays) .. "/" .. #FAIL
    RESULT = KV(r)
  `);
  const r = kv(out);
  assert.equal(r.ack, '1');
  assert.equal(r.retransmit, '1', 'only the retransmit replay, no blind replay in its place');
  assert.equal(r.failed, 'true/0');
});

for (const [name, setup] of [
  ['the app is not ready', 'ns.Live:SetAppState("closed")'],
  ['the UI is hidden (Alt+Z)', 'UIParent:Hide()'],
  ['Move Mode is on', 'FAKE:SetMoveMode(true)'],
]) {
  test(`no blind replay while ${name}: the existing timeout behaviour stays`, () => {
    const out = run(`
      SETUP()
      local e = ENTRY("n1")
      CAST("n1", 1200)
      FAKE:Finish(true)
      ${setup}
      ADVANCE(3.5)
      local r = { plays = #FAKE.plays, status = e.status, fails = #FAIL, busy = tostring(ns.Uplink.busy) }
      ADVANCE(30)
      r.later = #FAKE.plays .. "/" .. e.status .. "/" .. #FAIL
      RESULT = KV(r)
    `);
    const r = kv(out);
    assert.equal(r.plays, '1');
    assert.equal(r.status, 'pending');
    assert.equal(r.fails, '0');
    assert.equal(r.busy, 'false', 'the lock is let go instead of holding the player for the 150 s timeout');
    assert.equal(r.later, '1/pending/0');
  });
}

test('a one-shot cancel holds the lock only while it plays and never replays', () => {
  const out = run(`
    SETUP()
    local ok = ns.Uplink:Send(ns.Uplink.Frame("{\\"id\\":\\"x\\",\\"cancel\\":true}"), nil, { id = "cancel-x", oneshot = true })
    local during = tostring(ns.Uplink.busy)
    FAKE:Finish(true)
    ADVANCE(20)
    RESULT = KV({ ok = tostring(ok), plays = #FAKE.plays, during = during, busy = tostring(ns.Uplink.busy), active = tostring(ns.Uplink:ActiveBurst() == nil) })
  `);
  assert.deepEqual(kv(out), { active: 'true', busy: 'false', during: 'true', ok: 'true', plays: '1' });
});

// --- Manual retransmit aborted ------------------------------------------------------------

for (const [name, abort] of [
  ['Alt+Z', 'FAKE:Finish(false, "hidden")'],
  ['Move Mode', 'FAKE:SetMoveMode(true)'],
]) {
  test(`a manual retransmit replay aborted by ${name} fails with unreadable immediately`, () => {
    const out = run(`
      SETUP()
      local e = ENTRY("k1")
      local ab = CAST("k1", 1200)
      e.burstId = ab.burstId
      FAKE:Finish(true)
      ADVANCE(1)
      ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 1, 2 } })
      ${abort}
      RESULT = KV({ status = e.status, code = tostring(e.errCode), fails = JS(FAIL), timedOut = tostring(e.timedOut),
        busy = tostring(ns.Uplink.busy), active = tostring(ns.Uplink:ActiveBurst() == nil) })
    `);
    assert.deepEqual(kv(out), { active: 'true', busy: 'false', code: 'unreadable', fails: 'unreadable', status: 'error', timedOut: 'true' });
  });
}

test('a manual retransmit that cannot start (UI hidden) fails with unreadable', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("k1")
    local ab = CAST("k1", 1200)
    FAKE:Finish(true)
    FAKE.refuse = "hidden"
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 1 } })
    RESULT = KV({ status = e.status, code = tostring(e.errCode), busy = tostring(ns.Uplink.busy) })
  `);
  assert.deepEqual(kv(out), { busy: 'false', code: 'unreadable', status: 'error' });
});

test('a retransmit replay that ends well leaves recovery to the companion: no 4.0 s fail-fast, the lock stays held', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("k1")
    local ab = CAST("k1", 1200)
    e.burstId = ab.burstId
    FAKE:Finish(true)
    ADVANCE(1)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 1 } })
    FAKE:Finish(true)
    ADVANCE(30)
    local r = { status = e.status, fails = #FAIL, busy = tostring(ns.Uplink.busy), plays = #FAKE.plays }
    -- Round 2 still replays, and a CONTROL(failed) from the companion still ends it.
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 2, missing = { 1 } })
    FAKE:Finish(true)
    ADVANCE(30)
    r.round2 = #FAKE.plays .. "/" .. e.status
    ns.Core:ApplyControl({ kind = "failed", burstId = ab.burstId, errCode = "unreadable", failedAt = EPOCH })
    r.failed = e.status .. "/" .. tostring(ns.Uplink.busy)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { busy: 'true', failed: 'error/false', fails: '0', plays: '2', round2: '3/pending', status: 'pending' });
});

test('the 4.0 s fail-fast still follows a BLIND replay', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("k2")
    CAST("k2", 1200)
    FAKE:Finish(true)
    ADVANCE(3.1)
    FAKE:Finish(true)
    ADVANCE(3.9)
    local before = e.status
    ADVANCE(0.2)
    RESULT = KV({ before = before, after = e.status })
  `);
  assert.deepEqual(kv(out), { after: 'error', before: 'pending' });
});

test('a background burst aborted by Alt+Z fires onAbort with the reason, no unreadable', () => {
  const out = run(`
    SETUP()
    local aborted = {}
    local ab = CAST("bg", 1200, { background = true, onAbort = function(reason) aborted[#aborted + 1] = reason end })
    FAKE:Finish(true)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ab.burstId, round = 1, missing = { 1 } })
    FAKE:Finish(false, "hidden")
    RESULT = KV({ aborted = JS(aborted), fails = #FAIL, active = tostring(ns.Uplink:ActiveBurst() == nil) })
  `);
  assert.deepEqual(kv(out), { aborted: 'hidden', active: 'true', fails: '0' });
});

test('the first playback aborted by Move Mode fails fast and tells the send callback', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("k1")
    local got
    CAST("k1", 1200, { reveal = function(ok, reason) got = tostring(ok) .. "/" .. tostring(reason) end })
    FAKE:SetMoveMode(true)
    RESULT = KV({ got = got, status = e.status, code = tostring(e.errCode), busy = tostring(ns.Uplink.busy) })
  `);
  assert.deepEqual(kv(out), { busy: 'false', code: 'unreadable', got: 'false/movemode', status: 'error' });
});

// --- Releasing a cast that is still on screen ---------------------------------------------------

test('releasing a cast mid-playback still tells its send callback, so Core never stays "working"', () => {
  const out = run(`
    SETUP()
    ENTRY("w1")
    local got = {}
    CAST("w1", 1200, { reveal = function(ok, reason) got[#got + 1] = tostring(ok) .. "/" .. tostring(reason) end })
    ns.Uplink:Release("w1", "cancelled")
    RESULT = KV({ got = table.concat(got, ","), busy = tostring(ns.Uplink.busy), stops = JS(FAKE.stops) })
  `);
  assert.deepEqual(kv(out), { busy: 'false', got: 'false/cancelled', stops: 'cancelled' });
});

test('an ack that lands while the last Beat is still fading out tells the send callback exactly once', () => {
  const out = run(`
    SETUP()
    ENTRY("w2")
    local got = {}
    CAST("w2", 1200, { reveal = function(ok, reason) got[#got + 1] = tostring(ok) .. "/" .. tostring(reason) end })
    ns.Core:ApplyControl({ kind = "ack", id = "w2" })
    FAKE:Finish(true) -- the renderer has nothing left to report
    RESULT = KV({ got = table.concat(got, ","), busy = tostring(ns.Uplink.busy) })
  `);
  assert.deepEqual(kv(out), { busy: 'false', got: 'false/ack' });
});

// --- Review follow-ups (#43) ----------------------------------------------------------------------

test('a manual cast preempts a background cast that is still preparing: onAbort, no stuck flags, the old coroutine stays out', () => {
  const out = run(`
    SETUP()
    local aborted, r = {}, {}
    local bgResult
    local co = coroutine.create(function()
      bgResult = { ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(1200)), coroutine.yield, { id = "bg", background = true, onAbort = function(why) aborted[#aborted + 1] = why end }) }
    end)
    coroutine.resume(co)
    r.preparing = tostring(ns.Uplink.preparing)
    ENTRY("m1")
    local ok, err = ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(100)), nil, { id = "m1", onFail = function() end })
    r.manual = tostring(ok) .. "/" .. tostring(err)
    r.aborted = JS(aborted)
    local burstId = ns.Uplink:ActiveBurst().burstId
    -- the background preparation wakes up and finds its cast gone
    while coroutine.status(co) ~= "dead" do coroutine.resume(co) end
    r.bg = tostring(bgResult[1])
    r.after = ns.Uplink:ActiveBurst().id .. "/" .. tostring(ns.Uplink.preparing) .. "/" .. tostring(ns.Uplink.busy) .. "/" .. tostring(ns.Uplink.last.burstId == burstId)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { aborted: 'preempted', after: 'm1/false/true/true', bg: 'false', manual: 'true/nil', preparing: 'true' });
});

test('Core:Ask preempts a background cast that is preparing (it used to answer "sending in progress")', () => {
  const out = run(`
    SETUP()
    local aborted = {}
    local co = coroutine.create(function()
      ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(1200)), coroutine.yield, { id = "bg", background = true, onAbort = function(why) aborted[#aborted + 1] = why end })
    end)
    coroutine.resume(co)
    local id = ns.Core:Ask("what now")
    local guard = 0
    while ns.Uplink.driver.scripts.OnUpdate and guard < 400 do
      guard = guard + 1
      ns.Uplink.driver.scripts.OnUpdate(ns.Uplink.driver)
    end
    local e = ns.Chats:FindEntry(id)
    RESULT = KV({ aborted = JS(aborted), status = e.status, active = tostring(ns.Uplink:ActiveBurst() and ns.Uplink:ActiveBurst().id == id) })
  `);
  assert.deepEqual(kv(out), { aborted: 'preempted', active: 'true', status: 'pending' });
});

test('a background cast is refused while a manual burst is held or retained, and never retires it', () => {
  const out = run(`
    SETUP()
    local r = {}
    ENTRY("m1")
    local m = CAST("m1", 1200)
    FAKE:Finish(true)
    local ok = ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(100)), nil, { id = "bg", background = true, onAbort = function() end })
    r.held = tostring(ok) .. "/" .. tostring(ns.Uplink:ActiveBurst().id)
    -- The app is not listening: the lock is let go, the Beats stay for a late retransmit.
    ns.Live:SetAppState("closed")
    ADVANCE(3.1)
    r.lock = tostring(ns.Uplink.busy)
    ok = ns.Uplink:Prepare(ns.Uplink.Frame(PAYLOAD(100)), nil, { id = "bg2", background = true, onAbort = function() end })
    r.retained = tostring(ok) .. "/" .. tostring(ns.Uplink:ActiveBurst().id)
    local plays = #FAKE.plays
    ns.Live:SetAppState("ready")
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = m.burstId, round = 1, missing = { 0 } })
    r.lateRetransmit = tostring(#FAKE.plays == plays + 1)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { held: 'false/m1', lateRetransmit: 'true', lock: 'false', retained: 'false/m1' });
});

test('the legacy failedAt fallback never fails a voice-only entry (one that was not cast through the halo)', () => {
  const out = run(`
    SETUP()
    local voice, halo, resent = ENTRY("v1"), ENTRY("h1"), ENTRY("r1")
    voice.viaVoice = true
    halo.burstId = 4242
    resent.viaVoice, resent.resent, resent.burstId = true, true, 4343 -- resent through the halo
    ns.Core:ApplyControl({ kind = "failed", errCode = "unreadable", failedAt = EPOCH })
    RESULT = KV({ voice = voice.status, halo = halo.status, resent = resent.status })
  `);
  assert.deepEqual(kv(out), { halo: 'error', resent: 'error', voice: 'pending' });
});

test('a stale CONTROL(retransmit) is ignored like a stale ack, a fresh one still replays', () => {
  const out = run(`
    SETUP()
    ENTRY("q1")
    local ab = CAST("q1", 1200)
    FAKE:Finish(true)
    local r = { plays = #FAKE.plays }
    local stale = CONTROL({ kind = "retransmit", id = "q1", burstId = ab.burstId, round = 1, missing = { 0 } })
    stale.payload.ts = EPOCH - ns.Live.STALE - 10
    ns.Live:DispatchFrame(stale)
    ns.Live:ApplySweep()
    r.stale = tostring(#FAKE.plays == r.plays)
    ns.Live:DispatchFrame(CONTROL({ kind = "retransmit", id = "q1", burstId = ab.burstId, round = 1, missing = { 0 } }))
    ns.Live:ApplySweep()
    r.fresh = tostring(#FAKE.plays == r.plays + 1)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { fresh: 'true', plays: '1', stale: 'true' });
});

test('an entry no longer carries its burstId once it is answered, failed, cancelled or timed out', () => {
  const out = run(`
    SETUP()
    local r = {}
    local function pending(id) local e = ENTRY(id); e.burstId = 4242; return e end
    local a = pending("a")
    ns.Core:ApplyReply({ id = "a", ok = true, text = "hi" })
    r.reply = tostring(a.burstId)
    local b = pending("b")
    ns.Core:ApplyControl({ kind = "failed", burstId = 4242, errCode = "unreadable", failedAt = EPOCH })
    r.failed = tostring(b.burstId)
    local c = pending("c")
    ns.Core:FinishCancelled(c, nil, false)
    r.cancelled = tostring(c.burstId)
    local d = pending("d")
    ns.Core:FailUnreadable("d")
    r.unreadable = tostring(d.burstId)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { cancelled: 'nil', failed: 'nil', reply: 'nil', unreadable: 'nil' });
});

test('Stop while the question is still being prepared sends the cancel at once and ends the preparation quietly', () => {
  const out = run(`
    SETUP()
    local ms = 0
    debugprofilestop = function() ms = ms + 0.5; return ms end
    ns.Core.BUDGET_MS = 0 -- yield at every step
    local id = ns.Core:Ask("a question that takes a few frames to prepare")
    local frames = 0
    while not ns.Uplink.preparing and frames < 50 do frames = frames + 1; ns.Uplink.driver.scripts.OnUpdate(ns.Uplink.driver) end
    local r = { preparing = tostring(ns.Uplink.preparing) }
    ns.Core:CancelPending(id)
    r.cancelPlays = #FAKE.plays
    r.cancelBeats = FAKE.plays[#FAKE.plays] and #FAKE.plays[#FAKE.plays].list or 0
    FAKE:Finish(true)
    -- the abandoned preparation wakes up: it must not play, fail the entry or leave Core stuck
    for _ = 1, 200 do if ns.Uplink.job then ns.Uplink.driver.scripts.OnUpdate(ns.Uplink.driver) end end
    local e = ns.Chats:FindEntry(id)
    r.working = tostring(ns.Uplink.job ~= nil)
    r.status = e.status .. "/" .. tostring(e.cancelling)
    r.plays = #FAKE.plays
    r.busy = tostring(ns.Uplink.busy)
    RESULT = KV(r)
  `);
  assert.deepEqual(kv(out), { busy: 'false', cancelBeats: '1', cancelPlays: '1', plays: '1', preparing: 'true', status: 'pending/true', working: 'false' });
});

// --- Stop / Cancel ------------------------------------------------------------------------------

test('Stop mid-playback releases the lock, drops the retention and still sends the cancel', () => {
  const out = run(`
    SETUP()
    local e = ENTRY("s1")
    CAST("s1", 1200)
    local lockedWhilePlaying = tostring(ns.Uplink.busy)
    ns.Core:CancelPending("s1")
    RESULT = KV({
      locked = lockedWhilePlaying, stops = JS(FAKE.stops), plays = #FAKE.plays,
      cancelBeats = #FAKE.plays[#FAKE.plays].list, active = tostring(ns.Uplink:ActiveBurst() == nil),
      cancelling = tostring(e.cancelling), status = e.status,
    })
  `);
  const r = kv(out);
  assert.equal(r.locked, 'true');
  assert.equal(r.stops, 'cancelled');
  assert.equal(r.plays, '2');
  assert.equal(r.cancelBeats, '1');
  assert.equal(r.active, 'true');
  assert.equal(r.cancelling, 'true');
  assert.equal(r.status, 'pending');
});

test('Stop while the lock is held after playback also sends the cancel', () => {
  const out = run(`
    SETUP()
    ENTRY("s1")
    CAST("s1", 1200)
    FAKE:Finish(true)
    ns.Core:CancelPending("s1")
    RESULT = KV({ plays = #FAKE.plays, cancelBeats = #FAKE.plays[#FAKE.plays].list })
  `);
  assert.deepEqual(kv(out), { cancelBeats: '1', plays: '2' });
});
