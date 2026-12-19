// Ambient Sync (Track 9, #44): the addon's scheduler for zero-LLM context syncs,
// run with the real core/AmbientSync.lua and core/Proactive.lua and a fake Core.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';

const FILES = ['core/Locale.lua', 'core/ZoneLevels.lua', 'core/Proactive.lua', 'core/AmbientSync.lua'];

const STUBS = `
  NOW = 1000
  GetTime = function() return NOW end
  GetLocale = function() return "enUS" end
  C_Timer = { After = function(_, fn) fn() end, NewTicker = function(_, fn) TICKER = fn end }
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  UnitIsDeadOrGhost = function() return false end
  UnitOnTaxi = function() return false end
  UnitIsAFK = function() return false end
  UnitLevel = function() return 20 end
  FRAMES = {}
  CreateFrame = function()
    local f = { events = {} }
    f.RegisterEvent = function(self, e) self.events[e] = true end
    f.SetScript = function(self, name, fn) self[name] = fn end
    FRAMES[#FRAMES + 1] = f
    return f
  end
  function fire(event, ...)
    for _, f in ipairs(FRAMES) do
      if f.events[event] and f.OnEvent then f.OnEvent(f, event, ...) end
    end
  end
  STATE, BUDGET, KEY = "ready", "full", "Sharp-Fizzlewick"
  DIRTY, ACKED_EMPTY, HOLD_CHECK = {}, false, false
  CHECKS, SYNCS, PENDING_CB = {}, {}, nil
  SYNC_FAILS, CHECK_BUSY = false, false
`;

const SETUP = `
  ns.db = { chats = {}, proactive = ns.Proactive.Sanitize({ enabled = false }) }
  ns.CharKey = { Current = function() return KEY end }
  ns.Core = {
    working = false,
    HasPending = function() return false end,
    CharData = function() ns.db.char = ns.db.char or {}; return ns.db.char end,
    CheckDirty = function(_, names, cb)
      CHECKS[#CHECKS + 1] = names and table.concat(names, ",") or "*"
      if CHECK_BUSY then return false, "busy" end
      if HOLD_CHECK then PENDING_CB = cb else cb(DIRTY, ACKED_EMPTY) end
      return true
    end,
    Sync = function(_, reason)
      if SYNC_FAILS then return nil, "busy" end
      SYNCS[#SYNCS + 1] = reason
      ns.Core.lastUplinkAt = NOW
      return "sync" .. #SYNCS
    end,
  }
  ns.Core.PreemptBackgroundWork = function() return true end
  ns.Uplink = { busy = false, preparing = false, SetQuietCheck = function() end }
  ns.RuneHalo = { IsMoveMode = function() return false end, OnMoveModeChanged = function() end }
  ns.Personas = { Chosen = function() return true end }
  ns.Live = {
    PollNow = function(_, cb) if cb then cb(STATE) end end,
    AppState = function() return STATE end,
    BudgetTier = function() return BUDGET end,
  }
  UIParent = { IsShown = function() return true end, HookScript = function() end }
  ns.Proactive.readyAt = 0
  ns.AmbientSync:Init()
  local function tick(n) for _ = 1, n or 1 do NOW = NOW + 2; ns.AmbientSync:Tick() end end
  local function coldDone() ns.AmbientSync.cold = false end
  local function summary() return #CHECKS .. "/" .. #SYNCS end
`;
const run = (script) => runLua(SETUP + script, {}, FILES, STUBS);

test('Ambient Sync is on by default; a saved "off" stays off and bad data is repaired', () => {
  const out = runLua(`
    ns.db = {}
    local fresh = ns.AmbientSync:EnsureSettings()
    local a = tostring(fresh.enabled) .. tostring(ns.db.ambientSync == fresh)
    ns.db = { ambientSync = { enabled = false } }
    local b = tostring(ns.AmbientSync:Enabled())
    ns.db = { ambientSync = "junk" }
    local c = tostring(ns.AmbientSync:Enabled()) .. type(ns.db.ambientSync)
    ns.db = { ambientSync = { enabled = "yes" } }
    local d = tostring(ns.AmbientSync:Enabled())
    ns.db = {}
    ns.Proactive:EnsureSettings()                  -- the addon does this when it loads
    RESULT = table.concat({ a, b, c, d, tostring(ns.db.ambientSync.enabled) }, "|")
  `, {}, FILES, STUBS);
  assert.equal(out, 'truetrue|false|truetable|true|true');
});

test('cold login: waits for the settle and the character key, then sends if nothing was acked or something changed', () => {
  const out = run(`
    KEY = nil
    ACKED_EMPTY = true
    tick(4)                                        -- inside the settle
    local early = summary()
    tick(10)                                       -- settled, but no character key yet
    local nokey = summary()
    KEY = "Sharp-Fizzlewick"
    tick(1)
    local sent = summary() .. ":" .. SYNCS[1] .. ":" .. CHECKS[1]
    ns.AmbientSync:OnSyncResult("sync1", "acked")
    tick(10)
    RESULT = table.concat({ early, nokey, sent, summary() }, "|")
  `);
  assert.equal(out, '0/0|0/0|1/1:login:*|1/1');
});

// The scheduler's rule, with a scripted check: a login that finds the companion's copy
// acked and nothing dirty sends nothing. In the real game that is rare: the volatile
// sections (e.g. gear, quests, inventory) are dirty again after almost any ack, so in
// practice every login sends one sync. This test does not claim otherwise.
test('cold login, scheduler rule: a scripted check with nothing acked-empty and nothing dirty sends nothing, and does not ask again', () => {
  const out = run(`
    ACKED_EMPTY = false
    tick(10)
    local quiet = summary()
    tick(10)
    local once = summary()
    RESULT = quiet .. "|" .. once
  `);
  assert.equal(out, '1/0|1/0');
  const dirty = run(`
    DIRTY = { "gear" }
    tick(10)
    RESULT = summary()
  `);
  assert.equal(dirty, '1/1');
});

test('Tier-3 windows: a sync 3 s after the last close or update, over those sections only', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    fire("BANKFRAME_CLOSED")
    tick(1)                                        -- 2 s
    local early = summary()
    fire("PLAYERBANKSLOTS_CHANGED")                -- an update restarts the wait
    tick(1)
    local restarted = summary()
    tick(1)                                        -- 4 s since the last event
    local sent = summary() .. ":" .. SYNCS[1] .. ":" .. CHECKS[1]
    ns.AmbientSync:OnSyncResult("sync1", "acked")
    tick(5)
    RESULT = table.concat({ early, restarted, sent, summary() }, "|")
  `);
  assert.equal(out, '0/0|0/0|1/1:window:bank,knownRecipes,auctionPrices,stable,knownFlightPaths,beastTraining|1/1');
});

test('every Tier-3 window event starts the wait', () => {
  const events = ['BANKFRAME_CLOSED', 'TRADE_SKILL_CLOSE', 'CRAFT_CLOSE', 'TRAINER_CLOSED', 'AUCTION_HOUSE_CLOSED', 'PET_STABLE_CLOSED', 'TAXIMAP_CLOSED'];
  for (const e of events) {
    const out = run(`
      coldDone()
      DIRTY = { "knownRecipes" }
      fire("${e}")
      tick(3)
      RESULT = summary()
    `);
    assert.equal(out, '1/1', e);
  }
});

test('a Tier-3 window with nothing dirty sends nothing', () => {
  const out = run(`
    coldDone()
    fire("TAXIMAP_CLOSED")
    tick(4)
    local a = summary()
    tick(4)
    RESULT = a .. "|" .. summary()
  `);
  assert.equal(out, '1/0|1/0');
});

test('dirty deltas: only five minutes after the last uplink of any kind, checked at most once a minute', () => {
  const out = run(`
    coldDone()
    DIRTY = {}
    ns.Core.lastUplinkAt = NOW - 100
    tick(3)
    local recent = summary()
    ns.Core.lastUplinkAt = NOW - 298
    tick(1)                                        -- 300 s: due, nothing changed
    local checked = summary() .. ":" .. CHECKS[1]
    tick(20)                                       -- 40 s: not again yet
    local capped = summary()
    DIRTY = { "gear" }
    tick(11)                                       -- past 60 s: asked again, and sent
    local sent = summary() .. ":" .. SYNCS[1]
    tick(40)
    RESULT = table.concat({ recent, checked, capped, sent, summary() }, "|")
  `);
  assert.equal(out, '0/0|1/0:gear,quests,inventory,specialization,professions|1/0|2/1:changes|2/1');
});

test('the gates hold a trigger until they open: not quiet, paused, off, app down, budget spent', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    fire("BANKFRAME_CLOSED")
    local r = {}
    local function held(name, set)
      set(true)
      tick(5)
      r[#r + 1] = name .. "=" .. summary()
      set(false)
    end
    held("combat", function(on) InCombatLockdown = function() return on end end)
    held("down", function(on) STATE = on and "closed" or "ready" end)
    held("need-ai", function(on) STATE = on and "need-ai" or "ready" end)
    held("final", function(on) BUDGET = on and "final-only" or "full" end)
    held("paused", function(on) ns.Proactive:SetPaused(on) end)
    held("off", function(on) ns.db.ambientSync.enabled = not on end)
    held("afk", function(on) UnitIsAFK = function() return on end end)
    held("pending", function(on) ns.Core.HasPending = function() return on end end)
    tick(1)                                        -- everything open: the waiting trigger goes
    r[#r + 1] = "open=" .. summary() .. ":" .. SYNCS[1]
    RESULT = table.concat(r, ",")
  `);
  assert.equal(out, 'combat=0/0,down=0/0,need-ai=0/0,final=0/0,paused=0/0,off=0/0,afk=0/0,pending=0/0,open=1/1:window');
});

test('never more than one sync in flight, and a check in progress counts too', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    HOLD_CHECK = true
    fire("BANKFRAME_CLOSED"); tick(2)              -- the check is under way
    tick(3)
    local checking = #CHECKS .. "/" .. #SYNCS
    HOLD_CHECK = false
    PENDING_CB(DIRTY, false)
    local sent = #SYNCS
    fire("PET_STABLE_CLOSED"); tick(3)
    local flying = #CHECKS .. "/" .. #SYNCS
    ns.AmbientSync:OnSyncResult("sync1", "acked")
    tick(1)
    RESULT = table.concat({ checking, sent, flying, #SYNCS }, "|")
  `);
  assert.equal(out, '1/0|1|1/1|2');
});

test('results: acked clears, failed and aborted back off, resync asks for everything', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    local r = {}
    fire("BANKFRAME_CLOSED"); tick(2)
    ns.AmbientSync:OnSyncResult("sync1", "failed")
    tick(10)                                       -- 20 s: backing off
    r[#r + 1] = #SYNCS
    tick(20)                                       -- 60 s later: it is still pending, so it goes again
    r[#r + 1] = #SYNCS
    ns.AmbientSync:OnSyncResult("sync2", "aborted")
    tick(10)
    r[#r + 1] = #SYNCS
    tick(20)
    r[#r + 1] = #SYNCS
    ns.AmbientSync:OnSyncResult("sync3", "resync")  -- the companion lost its cache: send everything (the second failure of a kind: 2 min)
    ACKED_EMPTY = true; DIRTY = {}
    tick(65)
    r[#r + 1] = #SYNCS .. ":" .. SYNCS[4] .. ":" .. CHECKS[#CHECKS]
    ns.AmbientSync:OnSyncResult("sync4", "acked")
    tick(40)
    r[#r + 1] = #SYNCS
    RESULT = table.concat(r, "|")
  `);
  assert.equal(out, '1|2|2|3|4:resync:*|4');
});

test('the backoff doubles on failed and resync (60 s up to 15 min), aborts neither escalate nor reset it, and an ack resets it', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    local r = {}
    -- Ticks (2 s each) until the next sync starts: how long it backed off.
    local function nextSync()
      local n, waited = #SYNCS, 0
      while #SYNCS == n and waited < 2000 do tick(1); waited = waited + 2 end
      return waited
    end
    local function result(kind)
      ns.AmbientSync:OnSyncResult("sync" .. #SYNCS, kind)
      r[#r + 1] = nextSync()
    end
    fire("BANKFRAME_CLOSED"); tick(2)              -- sync1
    for _ = 1, 6 do result("failed") end           -- 60 120 240 480 900 900: capped at 15 min
    result("aborted"); result("aborted")           -- combat, Alt+Z, a manual ask: the base wait, no escalation
    result("failed")                               -- still at the cap: aborts did not reset it
    ns.AmbientSync:OnSyncResult("sync" .. #SYNCS, "acked")
    fire("BANKFRAME_CLOSED"); tick(2)              -- a new sync after the ack
    result("failed")                               -- reset: 60 again
    result("resync")                               -- escalates like a failure: 120
    result("failed")                               -- 240
    RESULT = table.concat(r, ",")
  `);
  assert.equal(out, '60,120,240,480,900,900,60,60,900,60,120,240');
});

test('a sync nobody answers is given up on, and a Core that cannot send is tried again later', () => {
  const out = run(`
    coldDone()
    DIRTY = { "bank" }
    SYNC_FAILS = true
    fire("BANKFRAME_CLOSED"); tick(2)
    local refused = #SYNCS .. "/" .. #CHECKS
    SYNC_FAILS = false
    tick(10)                                       -- backing off a few seconds
    local retried = #SYNCS
    NOW = NOW + 400                                -- no answer at all
    ns.AmbientSync:Tick()
    tick(35)
    RESULT = table.concat({ refused, retried, #SYNCS }, "|")
  `);
  assert.equal(out, '0/1|1|2');
});

test('/ai ambient: status, on, off and now (which waits for a quiet moment)', () => {
  const out = run(`
    coldDone()
    local r = {}
    r[#r + 1] = ns.AmbientSync:Command("")
    r[#r + 1] = ns.AmbientSync:Command("off")
    r[#r + 1] = tostring(ns.db.ambientSync.enabled)
    r[#r + 1] = ns.AmbientSync:Command("now")      -- off: says so
    r[#r + 1] = ns.AmbientSync:Command("on")
    r[#r + 1] = tostring(ns.db.ambientSync.enabled)
    ns.Proactive:SetPaused(true)
    r[#r + 1] = ns.AmbientSync:Command("status")
    ns.Proactive:SetPaused(false)
    ACKED_EMPTY = true
    InCombatLockdown = function() return true end
    r[#r + 1] = ns.AmbientSync:Command(" NOW ")
    tick(3)
    r[#r + 1] = #SYNCS
    InCombatLockdown = function() return false end
    tick(1)
    r[#r + 1] = #SYNCS .. ":" .. SYNCS[1]
    RESULT = table.concat(r, "|")
  `).split('|');
  assert.match(out[0], /^Ambient Sync is on/);
  assert.match(out[1], /off/i);
  assert.equal(out[2], 'false');
  assert.match(out[3], /off/i);
  assert.match(out[4], /on/i);
  assert.equal(out[5], 'true');
  assert.match(out[6], /paused/i);
  assert.match(out[7], /quiet/i);
  assert.equal(out[8], '0');
  assert.equal(out[9], '1:manual');
});
