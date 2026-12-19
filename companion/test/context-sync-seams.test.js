// Track 9 (#44), integration audit of the addon seams (contract sections 7 and 8):
// the REAL core/Core.lua, core/Proactive.lua and core/AmbientSync.lua together,
// where context-sync-addon.test.js (recorders) and ambient-sync.test.js (a fake Core)
// each test one side of the seam.
//
// Every path that ends a tip or a sync must tell its owner:
//   * with the id Core:Ask / Core:Sync returned, never from inside that call;
//   * at most once per id;
//   * silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LUA_FILES, run as runHarness } from './context-sync-harness.js';

const FILES = [
  ...LUA_FILES.slice(0, -1),
  'core/ZoneLevels.lua', 'core/Proactive.lua', 'core/AmbientSync.lua', 'core/Core.lua',
];

const SEAMS = `
  UnitLevel = function() return 12 end
  UnitIsDeadOrGhost = function() return false end
  UnitOnTaxi = function() return false end

  KNOWN, VIOL, RES = {}, {}, {}
  local function wrapCall(name)
    local orig = ns.Core[name]
    ns.Core[name] = function(self, ...)
      local id, why = orig(self, ...)
      if id then KNOWN[id] = true end
      return id, why
    end
  end
  local function wrapResult(owner, fn, label, keyed)
    local orig = owner[fn]
    owner[fn] = function(self, id, ...)
      local args = { ... }
      local result = keyed and args[2] or args[1]
      RES[#RES + 1] = label .. ":" .. tostring(result)
      -- A result for an id the caller does not have yet.
      if not KNOWN[id] then VIOL[#VIOL + 1] = label .. ":" .. tostring(id) .. ":" .. tostring(result) end
      RESIDS[id] = (RESIDS[id] or 0) + 1
      return orig(self, id, ...)
    end
  end
  RESIDS = {}

  -- The real modules around the real Core (a real-character setup).
  function REAL(opts)
    opts = opts or {}
    math.randomseed(7)
    local fake = SETUP({ voice = opts.voice, real = true })
    ns.Core:OnCharacterKey(ns.CharKey.Current())     -- (the game does this once the key is known)
    ns.Proactive:SetSettings({ enabled = true, level = true, zone = true, dungeon = true, talents = true, profession = true, cooldownMin = 0 })
    ns.Proactive:EnsureSettings()
    ns.Proactive:Init()
    ns.Proactive.readyAt = 0
    ns.Live.PollNow = function(_, cb) if cb then cb("ready") end end
    ns.Live.AppState = function() return "ready" end
    KNOWN, VIOL, RES, RESIDS = {}, {}, {}, {}
    wrapCall("Ask"); wrapCall("Sync")
    wrapResult(ns.Proactive, "OnTipResult", "tip", true)
    wrapResult(ns.AmbientSync, "OnSyncResult", "sync", false)
    return fake
  end
  -- A queued level-up tip goes out on the next Tick; returns its request id.
  function SEND_TIP(key, level)
    key = key or "level:12"
    ns.Proactive:Enqueue("level", key, { level = level or 12 }, "milestone")
    ADVANCE(3)
    ns.Proactive:Tick()
    return next(ns.Proactive.inflight)
  end
  -- A renderer that takes a frame per Beat, like the real one on a busy screen.
  function SLOW_BEATS(fake)
    local build = fake.BuildBeat
    fake.BuildBeat = function(self, frame, j, step)
      local built = build(self, frame, j, step)
      coroutine.yield()
      return built
    end
  end
  -- Runs frames until a cast is being built (inside Uplink:Prepare), or n frames.
  function PUMP_UNTIL_PREPARING(n)
    for _ = 1, n or 200 do
      if ns.Uplink.preparing then return true end
      PUMP(1)
    end
    return false
  end
  function SEAMS_DONE(r)
    r.viol = table.concat(VIOL, ",")
    r.res = table.concat(RES, ",")
    local twice = {}
    for id, n in pairs(RESIDS) do if n > 1 then twice[#twice + 1] = id end end
    r.twice = table.concat(twice, ",")
    r.chat = #STATUS
    FINISH(r)
  end
`;

const run = (script) => runHarness(`${SEAMS}\n${script}`, FILES);
const lua = (script) => run(script).r;

// --- 1. every path reports once, with the id the caller already has --------------------

test('a tip that cannot be prepared reports "failed" after Ask returned, uses its one retry, and says nothing', () => {
  const r = lua(`
    REAL({ voice = false })
    ${'' /* the collector blows up */}
    GATHER_ERROR = "boom"
    local id = SEND_TIP()
    local before = tostring(id ~= nil) .. "/" .. #RES
    PUMP()
    local item = ns.Proactive.queue[1]
    local r = { before = before, after = #RES, entries = #TIPS(), failures = tostring(item and item.failures), seen = tostring(ns.Proactive:Store().seen["level:12"]),
      working = tostring(ns.Core.working), notBefore = tostring(item and item.notBefore - GetTime()) }
    SEAMS_DONE(r)
  `);
  assert.equal(r.before, 'true/0', 'nothing is reported inside Ask');
  assert.equal(r.res, 'tip:failed');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
  assert.equal(r.entries, '0');
  assert.equal(r.failures, '1');
  assert.equal(r.seen, 'nil');
  assert.equal(r.working, 'false');
  assert.equal(r.notBefore, '15', 'the one retry waits 15 s');
  assert.equal(r.chat, '0', 'no status line');
});

test('a tip sent by the voice: the ack commits seen once, and the REPLY after it adds nothing', () => {
  const r = lua(`
    REAL({ voice = true })
    local id = SEND_TIP(); PUMP()
    local r = { sent = #SENT, early = #RES, seen0 = tostring(ns.Proactive:Store().seen["level:12"]) }
    ns.Core:ApplyControl({ kind = "ack", id = id })
    r.seen1 = tostring(ns.Proactive:Store().seen["level:12"])
    ns.Core:ApplyReply({ id = id, ok = true, text = "Well done." })
    r.entries = #TIPS()
    SEAMS_DONE(r)
  `);
  assert.equal(r.sent, '1');
  assert.equal(r.early, '0');
  assert.equal(r.seen0, 'nil');
  assert.equal(r.seen1, 'true');
  assert.equal(r.res, 'tip:acked');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
  assert.equal(r.entries, '1', 'the answer stays in Field Notes');
});

test('a tip answered by a REPLY alone commits seen once', () => {
  const r = lua(`
    REAL({ voice = true })
    local id = SEND_TIP(); PUMP()
    ns.Core:ApplyReply({ id = id, ok = true, text = "Well done." })
    ns.Core:ApplyControl({ kind = "ack", id = id })
    local r = { seen = tostring(ns.Proactive:Store().seen["level:12"]) }
    SEAMS_DONE(r)
  `);
  assert.equal(r.res, 'tip:acked');
  assert.equal(r.seen, 'true');
  assert.equal(r.twice, '');
});

test('a background cast aborted by combat (mid-playback) reports "aborted" and requeues without burning the retry', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local id = SEND_TIP(); PUMP()
    local r = { playing = tostring(fake.playing), bg = tostring(ns.Uplink:ActiveBurst().background) }
    ns.Proactive:OnEvent("PLAYER_REGEN_DISABLED")
    local item = ns.Proactive.queue[1]
    r.queued = tostring(item ~= nil) .. "/" .. tostring(item and item.failures) .. "/" .. tostring(item and item.notBefore)
    r.entries, r.pending, r.working = #TIPS(), tostring(ns.Core:HasPending()), tostring(ns.Core.working)
    SEAMS_DONE(r)
  `);
  assert.equal(r.playing, 'true');
  assert.equal(r.bg, 'true');
  assert.equal(r.res, 'tip:aborted');
  assert.equal(r.queued, 'true/nil/nil');
  assert.equal(r.entries, '0');
  assert.equal(r.pending, 'false');
  assert.equal(r.working, 'false');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
});

test('a cast aborted while it is still being prepared reports "aborted" once, and the half-built tip ends quietly', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    SLOW_BEATS(fake)
    local id = SEND_TIP()
    PUMP_UNTIL_PREPARING()                          -- the Beats are being built
    local r = { preparing = tostring(ns.Uplink.preparing) }
    ns.Proactive:OnEvent("PLAYER_LEAVING_WORLD")
    PUMP()                                          -- the coroutine finds its cast gone
    r.working = tostring(ns.Core.working)
    r.entries = #TIPS()
    r.queued = #ns.Proactive.queue
    SEAMS_DONE(r)
  `);
  assert.equal(r.preparing, 'true');
  assert.equal(r.res, 'tip:aborted');
  assert.equal(r.twice, '');
  assert.equal(r.viol, '');
  assert.equal(r.working, 'false');
  assert.equal(r.entries, '0');
  assert.equal(r.queued, '1');
  assert.equal(r.chat, '0');
});

test('CONTROL(failed) for a tip reports "failed" once, by burstId, by id, and by the failedAt window', () => {
  for (const how of ['burst', 'id', 'window']) {
    const r = lua(`
      local fake = REAL({ voice = false })
      local id = SEND_TIP(); PUMP(); fake:Finish(true)
      local burst = ns.Uplink.last.burstId
      local ctrl = { kind = "failed", errCode = "unreadable", failedAt = time() }
      if "${how}" == "burst" then ctrl.burstId = burst elseif "${how}" == "id" then ctrl.id = id end
      ns.Core:ApplyControl(ctrl)
      local item = ns.Proactive.queue[1]
      local r = { entries = #TIPS(), failures = tostring(item and item.failures), seen = tostring(ns.Proactive:Store().seen["level:12"]) }
      SEAMS_DONE(r)
    `);
    assert.equal(r.res, 'tip:failed', how);
    assert.equal(r.entries, '0', how);
    assert.equal(r.failures, '1', how);
    assert.equal(r.seen, 'nil', how);
    assert.equal(r.viol, '', how);
    assert.equal(r.twice, '', how);
    assert.equal(r.chat, '0', how);
  }
});

test('a tip nobody answers: the voice copy is re-sent as a background cast with the same id, then times out as "failed" once', () => {
  const r = lua(`
    local fake = REAL({ voice = true })
    local id = SEND_TIP(); PUMP()
    ns.Core:HasPending()
    ADVANCE(9); ns.Core:HasPending(); ADVANCE(1)    -- VOICE_TIMEOUT: re-sent through the Rune Halo
    PUMP(); fake:Finish(true)
    local r = { resent = #SENT .. "/" .. tostring(SENT[2] and SENT[2].id == id) .. "/" .. tostring(SENT[2] and SENT[2].background), early = #RES }
    ADVANCE(150); ns.Core:HasPending()
    r.entries = #TIPS()
    SEAMS_DONE(r)
  `);
  assert.equal(r.resent, '2/true/true');
  assert.equal(r.early, '0');
  assert.equal(r.res, 'tip:failed');
  assert.equal(r.entries, '0');
  assert.equal(r.twice, '');
  assert.equal(r.viol, '');
});

test('CONTROL(resync, skipped) reports "skipped" and the tip goes again without burning its retry', () => {
  const r = lua(`
    REAL({ voice = true })
    local id = SEND_TIP(); PUMP()
    ns.Core:ApplyControl({ kind = "resync", id = id, resync = EPOCH + 1, skipped = true })
    local item = ns.Proactive.queue[1]
    local r = { failures = tostring(item and item.failures), wait = tostring(item and item.notBefore - GetTime()), dropped = #TIPS() }
    -- ...and the next attempt (a new id) goes out and is acked.
    ADVANCE(6); ns.Proactive:Tick(); PUMP()
    local id2 = next(ns.Proactive.inflight)
    r.second = tostring(id2 ~= nil and id2 ~= id)
    r.entries = #TIPS()
    ns.Core:ApplyControl({ kind = "ack", id = id2 })
    r.seen = tostring(ns.Proactive:Store().seen["level:12"])
    SEAMS_DONE(r)
  `);
  assert.equal(r.res, 'tip:skipped,tip:acked');
  assert.equal(r.failures, 'nil');
  assert.equal(r.wait, '5');
  assert.equal(r.dropped, '0', 'the skipped tip left Field Notes without a trace');
  assert.equal(r.entries, '1', 'only the second attempt is in Field Notes');
  assert.equal(r.second, 'true');
  assert.equal(r.seen, 'true');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
});

test('a manual ask preempts a tip that is still being prepared: the tip is "aborted" once, the player is not made to wait', () => {
  const r = lua(`
    REAL({ voice = false })
    local tip = SEND_TIP()
    PUMP(2)
    local manual = ns.Core:Ask("a real question")
    local r = { manual = tostring(manual ~= nil), waited = tostring(STATUS[1] == ns.L.WAIT_PREVIOUS), item = tostring(ns.Proactive.queue[1] ~= nil) }
    PUMP()
    r.sent = #SENT .. "/" .. tostring(SENT[1] and SENT[1].id == manual) .. "/" .. tostring(SENT[1] and SENT[1].background)
    r.tipEntries = #TIPS()
    SEAMS_DONE(r)
  `);
  assert.equal(r.manual, 'true');
  assert.equal(r.waited, 'false');
  assert.equal(r.res, 'tip:aborted');
  assert.equal(r.item, 'true', 'the tip goes back to the queue');
  assert.equal(r.sent, '1/true/false');
  assert.equal(r.tipEntries, '0');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
});

test('a manual ask preempts a tip being drawn on screen', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local tip = SEND_TIP(); PUMP()
    local r = { drawing = tostring(fake.playing) }
    local manual = ns.Core:Ask("a real question")
    r.manual = tostring(manual ~= nil) .. "/" .. tostring(STATUS[#STATUS] == ns.L.WAIT_PREVIOUS)
    r.tipEntries, r.queued = #TIPS(), #ns.Proactive.queue
    PUMP()
    SEAMS_DONE(r)
  `);
  assert.equal(r.drawing, 'true');
  assert.equal(r.manual, 'true/false');
  assert.equal(r.res, 'tip:aborted');
  assert.equal(r.tipEntries, '0');
  assert.equal(r.queued, '1');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
});

test('a tip the companion already acked is left to the companion when a manual ask comes: it answers REPLY skipped, silently', () => {
  const r = lua(`
    REAL({ voice = true })
    local t = SEND_TIP("level:14", 14); PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = t })
    local m = ns.Core:Ask("another question")
    local r = { manual = tostring(m ~= nil) .. "/" .. tostring(STATUS[#STATUS] == ns.L.WAIT_PREVIOUS) }
    ns.Core:ApplyReply({ id = t, ok = false, text = "", skipped = true })
    r.tipEntries = #TIPS()
    r.seen = tostring(ns.Proactive:Store().seen["level:14"])
    r.queued = #ns.Proactive.queue
    SEAMS_DONE(r)
  `);
  assert.equal(r.manual, 'true/false');
  assert.equal(r.tipEntries, '0', 'a skipped tip is removed silently');
  assert.equal(r.seen, 'true', 'its ack committed seen: not retried');
  assert.equal(r.queued, '0');
  assert.equal(r.res, 'tip:acked');
  assert.equal(r.twice, '');
});

// --- 2. Ambient Sync results ----------------------------------------------------------------

test('a sync that cannot be prepared reports "failed" once, after Sync returned, and is silent', () => {
  const r = lua(`
    REAL({ voice = false })
    GATHER_ERROR = "boom"
    local id = ns.Core:Sync("test")
    ns.AmbientSync.inflight = { id = id, at = GetTime(), served = {} }
    local r = { before = #RES }
    PUMP()
    r.working = tostring(ns.Core.working)
    r.inflight = tostring(ns.AmbientSync.inflight)
    SEAMS_DONE(r)
  `);
  assert.equal(r.before, '0');
  assert.equal(r.res, 'sync:failed');
  assert.equal(r.working, 'false');
  assert.equal(r.inflight, 'nil');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
  assert.equal(r.chat, '0');
});

test('a sync: ack reports "acked", the 45 s timeout "failed", resync "resync", an abort "aborted", each once', () => {
  const r = lua(`
    local fake = REAL({ voice = true })
    local function start()
      local id = ns.Core:Sync("test")
      ns.AmbientSync.inflight = { id = id, at = GetTime(), served = {} }
      PUMP()
      return id
    end
    local r = {}
    local a = start(); ns.Core:ApplyControl({ kind = "ack", id = a, op = "sync" })
    local b = start(); ADVANCE(46); ns.Core:HasPending()
    local c = start(); ns.Core:ApplyControl({ kind = "resync", id = c, resync = EPOCH + 1 })
    local d = start(); ns.Core:ApplyReply({ id = d, ok = true, text = "" })
    -- No voice: the cast is aborted mid-play.
    HAS_VOICE = false
    local e = start(); fake.playing = fake.playing; ns.Uplink:AbortBackground("combat")
    SEAMS_DONE(r)
  `);
  assert.equal(r.res, 'sync:acked,sync:failed,sync:resync,sync:acked,sync:aborted');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
  assert.equal(r.chat, '0');
});

test('a manual ask preempts a sync that is being prepared: "aborted" once, and the ask is not blocked', () => {
  const r = lua(`
    REAL({ voice = false })
    local id = ns.Core:Sync("test")
    ns.AmbientSync.inflight = { id = id, at = GetTime(), served = {} }
    PUMP(2)
    local manual = ns.Core:Ask("a real question")
    local r = { manual = tostring(manual ~= nil), waited = tostring(STATUS[1] == ns.L.WAIT_PREVIOUS) }
    PUMP()
    r.syncs = tostring(next(ns.Core.syncs))
    SEAMS_DONE(r)
  `);
  assert.equal(r.manual, 'true');
  assert.equal(r.waited, 'false');
  assert.equal(r.syncs, 'nil');
  assert.equal(r.res, 'sync:aborted');
  assert.equal(r.viol, '');
  assert.equal(r.twice, '');
});

// --- 3. CheckDirty and the scheduler -------------------------------------------------------------

test('a dirty check that ends early because an ask starts neither sends a sync nor wedges the scheduler', () => {
  const r = lua(`
    REAL({ voice = true })
    ${'' /* cold login: nothing acked yet, so a finished (even empty) check would send a sync */}
    local am = ns.AmbientSync
    am.cold, am.coldAt = true, 0
    am:Check("login", nil, GetTime())
    local r = { checking = tostring(am.checking ~= nil) }
    local manual = ns.Core:Ask("a real question")        -- starts while the check is still collecting
    r.syncs = tostring(next(ns.Core.syncs))
    r.inflight = tostring(am.inflight)
    r.checkingAfter = tostring(am.checking)
    PUMP()
    ns.Core:ApplyControl({ kind = "ack", id = manual })
    ns.Core:ApplyReply({ id = manual, ok = true, text = "Hello." })
    -- The login trigger is still due: once things are quiet it syncs.
    ADVANCE(70); am:Tick()
    PUMP()
    r.later = tostring(next(ns.Core.syncs) ~= nil)
    SEAMS_DONE(r)
  `);
  assert.equal(r.checking, 'true');
  assert.equal(r.syncs, 'nil', 'the aborted check did not start a sync');
  assert.equal(r.inflight, 'nil');
  assert.equal(r.checkingAfter, 'nil', 'the aborted check is forgotten');
  assert.equal(r.later, 'true', 'the cold-login sync still happens afterwards');
  assert.equal(r.res, '', 'the aborted check reported nothing: no sync was ever started for it');
  assert.equal(r.viol, '');
});

test('a tip that starts while a dirty check is collecting is not blocked by a sync the check started', () => {
  const r = lua(`
    REAL({ voice = true })
    local am = ns.AmbientSync
    am:Check("login", nil, GetTime())
    local id = SEND_TIP()
    local r = { tip = tostring(id ~= nil), syncs = tostring(next(ns.Core.syncs)) }
    PUMP()
    r.sent = #SENT
    SEAMS_DONE(r)
  `);
  assert.equal(r.tip, 'true');
  assert.equal(r.syncs, 'nil');
  assert.equal(r.sent, '1');
});

test('a dirty check Core refuses (busy) is retried later, not waited for', () => {
  const r = lua(`
    REAL({ voice = true })
    local am = ns.AmbientSync
    ns.Core.working = true                              -- a turn is being prepared
    local started = GetTime()
    am:Check("changes", { "gear" }, started)
    local r = { checking = tostring(am.checking), retry = tostring(am.retryAt and am.retryAt - started) }
    ns.Core.working = false
    SEAMS_DONE(r)
  `);
  assert.equal(r.checking, 'nil', 'no callback is coming, so nothing waits for it');
  assert.equal(r.retry, '15');
});

test('Core:Sync refusing while a tip is unacked backs the scheduler off 15 s, then it syncs once the tip is done', () => {
  const r = lua(`
    REAL({ voice = true })
    local am = ns.AmbientSync
    local tip = SEND_TIP(); PUMP()
    local sync, why = ns.Core:Sync("x")
    local r = { refused = tostring(sync) .. "/" .. tostring(why) }
    -- The scheduler's own look: Proactive:Quiet() is false while the tip is pending, so it waits.
    am.cold, am.coldAt = true, 0
    ns.AmbientSync.retryAt = nil
    am:Tick()
    r.waiting = tostring(am.checking) .. "/" .. tostring(next(ns.Core.syncs))
    ns.Core:ApplyControl({ kind = "ack", id = tip })
    ns.Core:ApplyReply({ id = tip, ok = true, text = "Well done." })
    ADVANCE(3); am:Tick(); PUMP()
    r.synced = tostring(next(ns.Core.syncs) ~= nil)
    SEAMS_DONE(r)
  `);
  assert.match(r.refused, /^nil\/busy$/);
  assert.equal(r.waiting, 'nil/nil');
  assert.equal(r.synced, 'true');
  assert.equal(r.viol, '');
});

// --- 4. start-up ----------------------------------------------------------------------------------

test('start-up: ADDON_LOADED creates both settings, PLAYER_LOGIN starts both modules, the cold sync waits for the character key and Core:OnCharacterKey', () => {
  const r = lua(`
    SETUP({ voice = true, real = true })
    math.randomseed(7)
    local logins = { "ADDON_LOADED", "PLAYER_LOGIN" }
    local function fire(event, arg)
      for _, f in ipairs(FRAMES) do if f.scripts.OnEvent then f.scripts.OnEvent(f, event, arg) end end
    end
    -- A fresh install: no saved variables at all.
    _G[ns.Core.dbName or "ForeverAICompanionNext_DB"] = nil
    ForeverAICompanionNext_DB = nil
    ns.db = nil
    fire("ADDON_LOADED", "ForeverAICompanionNext")
    ns.Personas:Set("fizzi")
    local r = { ambient = tostring(ns.db and ns.db.ambientSync and ns.db.ambientSync.enabled), proactive = tostring(ns.db and ns.db.proactive and ns.db.proactive.enabled) }
    -- The key is not known when the game logs in (first name only, no surname yet).
    local realUnitFullName = UnitFullName
    UnitName = function() return nil end
    UnitFullName = function() return nil end
    ns.Live.PollNow = function(_, cb) if cb then cb("ready") end end
    ns.Live.AppState = function() return "ready" end
    fire("PLAYER_LOGIN")
    r.init = tostring(ns.AmbientSync.frame ~= nil) .. "/" .. tostring(ns.Proactive.frame ~= nil)
    ns.Proactive.readyAt = 0
    ADVANCE(30)                                       -- past the 10 s settle
    ns.AmbientSync:Tick()
    r.nokey = tostring(next(ns.Core.syncs)) .. "/" .. tostring(ns.AmbientSync.checking)
    -- The key shows up, but Core:OnCharacterKey (migration, chats) has not run yet.
    UnitName = function() return "Sharp" end
    ns.AmbientSync:Tick()
    r.beforeMigration = tostring(next(ns.Core.syncs)) .. "/" .. tostring(ns.AmbientSync.checking)
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ns.AmbientSync:Tick(); PUMP()
    r.after = tostring(next(ns.Core.syncs) ~= nil)
    SEAMS_DONE(r)
  `);
  assert.equal(r.ambient, 'true');
  assert.equal(r.proactive, 'false', 'Field Notes stay opt-in');
  assert.equal(r.init, 'true/true');
  assert.equal(r.nokey, 'nil/nil');
  assert.equal(r.beforeMigration, 'nil/nil', 'nothing is synced under a key whose data has not been migrated yet');
  assert.equal(r.after, 'true');
});

test('Proactive:Quiet() is false for an unacked sync and for an acked tip until its REPLY, never for a manual ask', () => {
  const r = lua(`
    REAL({ voice = true })
    local r = { idle = tostring(ns.Proactive:Quiet()) }
    local tip = SEND_TIP(); PUMP()
    r.tipSent = tostring(ns.Proactive:Quiet())
    ns.Core:ApplyControl({ kind = "ack", id = tip })
    r.tipAcked = tostring(ns.Proactive:Quiet())
    ns.Core:ApplyReply({ id = tip, ok = true, text = "Well done." })
    r.tipAnswered = tostring(ns.Proactive:Quiet())
    local sync = ns.Core:Sync("x"); PUMP()
    r.sync = tostring(ns.Proactive:Quiet())
    local manual = ns.Core:Ask("manual while the sync waits"); PUMP()
    r.manual = tostring(manual ~= nil) .. "/" .. tostring(STATUS[#STATUS] == ns.L.WAIT_PREVIOUS)
    SEAMS_DONE(r)
  `);
  assert.equal(r.idle, 'true');
  assert.equal(r.tipSent, 'false');
  assert.equal(r.tipAcked, 'false');
  assert.equal(r.tipAnswered, 'true');
  assert.equal(r.sync, 'false');
  assert.equal(r.manual, 'true/false');
});

test('a tip and a sync cannot hold each other forever: the sync ends on its own clock and the tip goes', () => {
  const r = lua(`
    REAL({ voice = true })
    local sync = ns.Core:Sync("x"); PUMP()
    local tip = SEND_TIP()
    local r = { tipWhileSync = tostring(tip) }
    ADVANCE(50); ns.Core:HasPending()                    -- the sync's 45 s are up
    r.syncGone = tostring(next(ns.Core.syncs))
    local tip2 = SEND_TIP(); PUMP()
    r.tipAfter = tostring(tip2 ~= nil)
    ns.Core:ApplyControl({ kind = "ack", id = tip2 })
    ns.Core:ApplyReply({ id = tip2, ok = true, text = "Well done." })
    r.quiet = tostring(ns.Proactive:Quiet())
    SEAMS_DONE(r)
  `);
  assert.equal(r.tipWhileSync, 'nil');
  assert.equal(r.syncGone, 'nil');
  assert.equal(r.tipAfter, 'true');
  assert.equal(r.quiet, 'true');
});

test('the retransmit gate has the right polarity: it is true when a background burst should give up', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local r = { quiet = tostring(ns.Uplink.quietCheck()) }
    InCombatLockdown = function() return true end
    r.combat = tostring(ns.Uplink.quietCheck())
    InCombatLockdown = function() return false end
    ns.RuneHalo.moveMode = true
    r.move = tostring(ns.Uplink.quietCheck())
    ns.RuneHalo.moveMode = false
    -- A retransmit request for a tip cast gives up when it is not quiet, replays when it is.
    local id = SEND_TIP(); PUMP(); fake:Finish(true)
    local burst = ns.Uplink.last.burstId
    local plays = #fake.plays
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = burst, round = 1, missing = { 0 } })
    r.replayed = tostring(#fake.plays - plays)
    fake:Finish(true)
    InCombatLockdown = function() return true end
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = burst, round = 2, missing = { 0 } })
    r.gaveUp = tostring(#fake.plays - plays - 1) .. "/" .. tostring(ns.Uplink:ActiveBurst())
    SEAMS_DONE(r)
  `);
  assert.equal(r.quiet, 'false');
  assert.equal(r.combat, 'true');
  assert.equal(r.move, 'true');
  assert.equal(r.replayed, '1');
  assert.equal(r.gaveUp, '0/nil');
  assert.equal(r.res, 'tip:aborted');
});

test('/ai help lists the pause and the ambient switches', () => {
  const r = lua(`
    SETUP({ voice = false })
    RESULT = nil
    local help = ns.L.HELP
    local r = {
      pause = tostring(help:find("/ai proactive pause|resume", 1, true) ~= nil),
      ambient = tostring(help:find("/ai ambient [on|off|now]", 1, true) ~= nil),
    }
    FINISH(r)
  `);
  assert.equal(r.pause, 'true');
  assert.equal(r.ambient, 'true');
});

// --- 5. review fixes: nothing is drawn while it must not be (AC3, ADR-0016 section 3) ---------------

const INTERRUPTIONS = {
  combat: 'ns.Proactive:OnEvent("PLAYER_REGEN_DISABLED")',
  loading: 'ns.Proactive:OnEvent("PLAYER_LEAVING_WORLD")',
  hidden: 'UIParent:Hide()', // Alt+Z (Proactive:Init hooks UIParent's OnHide)
  movemode: 'ns.RuneHalo:SetMoveMode(true)',
};

test('a tip still being COLLECTED (no cast yet) when combat, a loading screen, Alt+Z or Move Mode starts is aborted, never drawn', () => {
  for (const [why, fire] of Object.entries(INTERRUPTIONS)) {
    const r = lua(`
      local fake = REAL({ voice = false })
      local id = SEND_TIP()
      PUMP(1)                                         -- collecting: no cast exists yet
      local r = { collecting = tostring(ns.Core.prep ~= nil and ns.Uplink.cast == nil and ns.Core.working) }
      ${fire}
      PUMP()
      r.plays, r.working, r.entries, r.sent = #fake.plays, tostring(ns.Core.working), #TIPS(), #SENT
      local item = ns.Proactive.queue[1]
      r.queued = tostring(item ~= nil) .. "/" .. tostring(item and item.failures) .. "/" .. tostring(item and item.notBefore)
      SEAMS_DONE(r)
    `);
    assert.equal(r.collecting, 'true', why);
    assert.equal(r.plays, '0', `${why}: nothing is drawn`);
    assert.equal(r.sent, '0', `${why}: nothing was cast`);
    assert.equal(r.res, 'tip:aborted', `${why}: reported once`);
    assert.equal(r.queued, 'true/nil/nil', `${why}: requeued without burning the retry`);
    assert.equal(r.working, 'false', why);
    assert.equal(r.entries, '0', why);
    assert.equal(r.twice, '', why);
    assert.equal(r.viol, '', why);
  }
});

test('a cast that is ready to be drawn gives up when it is no longer quiet, even if no event told Proactive', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    SEND_TIP()
    InCombatLockdown = function() return true end    -- (no PLAYER_REGEN_DISABLED reached us)
    PUMP()
    local r = { plays = #fake.plays, working = tostring(ns.Core.working), entries = #TIPS(), queued = #ns.Proactive.queue }
    SEAMS_DONE(r)
  `);
  assert.equal(r.plays, '0');
  assert.equal(r.res, 'tip:aborted');
  assert.equal(r.working, 'false');
  assert.equal(r.entries, '0');
  assert.equal(r.queued, '1');
  assert.equal(r.twice, '');
});

test('a manual ask is never gated by the quiet check', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    InCombatLockdown = function() return true end
    local id = ns.Core:Ask("a real question")
    PUMP()
    local r = { plays = #fake.plays, id = tostring(id ~= nil), working = tostring(ns.Core.working) }
    SEAMS_DONE(r)
  `);
  assert.equal(r.id, 'true');
  assert.equal(r.plays, '1');
  assert.equal(r.res, '');
});

test('the 8 s voice fallback waits for a quiet moment, then re-sends the same id as a background cast (no second request id)', () => {
  const r = lua(`
    local fake = REAL({ voice = true })
    local id = SEND_TIP(); PUMP()
    ns.Core:HasPending()
    InCombatLockdown = function() return true end    -- combat starts after the voice copy went (nothing to abort)
    ADVANCE(9); ns.Core:HasPending(); ADVANCE(1); ns.Core:HasPending()
    PUMP()
    local r = { plays = #fake.plays, sent = #SENT, early = #RES, entries = #TIPS(), queued = #ns.Proactive.queue }
    InCombatLockdown = function() return false end   -- quiet again: the copy goes now
    ns.Core:HasPending(); ADVANCE(1); PUMP()
    r.after = #SENT .. "/" .. tostring(SENT[2] and SENT[2].id == id) .. "/" .. tostring(SENT[2] and SENT[2].background)
    r.drawn = tostring(#fake.plays > 0)
    SEAMS_DONE(r)
  `);
  assert.equal(r.plays, '0', 'nothing is drawn while it is not quiet');
  assert.equal(r.sent, '1', 'only the voice copy went while it was not quiet');
  assert.equal(r.early, '0', 'the tip is neither aborted nor requeued: it keeps its id and waits');
  assert.equal(r.entries, '1');
  assert.equal(r.queued, '0');
  assert.equal(r.after, '2/true/true', 'once quiet, the same id goes as a background Rune Halo cast');
  assert.equal(r.drawn, 'true');
  assert.equal(r.res, '');
  assert.equal(r.twice, '');
  assert.equal(r.viol, '');
});

test('Ambient Sync: combat starting while the dirty check collects means no sync is sent, and the trigger stays pending', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local am = ns.AmbientSync
    am.cold, am.coldAt = true, 0
    am:Check("login", nil, GetTime())                  -- collecting
    InCombatLockdown = function() return true end
    PUMP()
    local r = { syncs = tostring(next(ns.Core.syncs)), inflight = tostring(am.inflight), plays = #fake.plays, sent = #SENT,
      cold = tostring(am.cold), retry = tostring(am.retryAt ~= nil), working = tostring(ns.Core.working and true or false) }
    SEAMS_DONE(r)
  `);
  assert.equal(r.syncs, 'nil');
  assert.equal(r.inflight, 'nil');
  assert.equal(r.plays, '0');
  assert.equal(r.sent, '0');
  assert.equal(r.cold, 'true', 'the login trigger is still due');
  assert.equal(r.retry, 'true', 'it backs off before looking again');
  assert.equal(r.working, 'false');
});

test('a sync being COLLECTED (no cast yet) when combat starts is aborted once, never drawn', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local id = ns.Core:Sync("test")
    ns.AmbientSync.inflight = { id = id, at = GetTime(), served = {} }
    PUMP(1)
    ns.Proactive:OnEvent("PLAYER_REGEN_DISABLED")
    PUMP()
    local r = { plays = #fake.plays, working = tostring(ns.Core.working), syncs = tostring(next(ns.Core.syncs)) }
    SEAMS_DONE(r)
  `);
  assert.equal(r.plays, '0');
  assert.equal(r.res, 'sync:aborted');
  assert.equal(r.working, 'false');
  assert.equal(r.syncs, 'nil');
  assert.equal(r.twice, '');
});

test('a background cast that has finished playing draws nothing, so combat and Alt+Z leave it to its ack (no second answer)', () => {
  for (const [why, fire] of Object.entries({ combat: INTERRUPTIONS.combat, hidden: INTERRUPTIONS.hidden })) {
    const r = lua(`
      local fake = REAL({ voice = false })
      local id = SEND_TIP(); PUMP(); fake:Finish(true)  -- played: waiting for the companion
      local r = { held = tostring(ns.Uplink:ActiveBurst() ~= nil), working = tostring(ns.Core.working) }
      ${fire}
      r.afterHeld = tostring(ns.Uplink:ActiveBurst() ~= nil)
      r.resBefore, r.queued, r.entries = #RES, #ns.Proactive.queue, #TIPS()
      ns.Core:ApplyControl({ kind = "ack", id = id })
      ns.Core:ApplyReply({ id = id, ok = true, text = "Well done." })
      r.seen = tostring(ns.Proactive:Store().seen["level:12"])
      SEAMS_DONE(r)
    `);
    assert.equal(r.held, 'true', why);
    assert.equal(r.afterHeld, 'true', `${why}: the held cast is not aborted`);
    assert.equal(r.resBefore, '0', `${why}: nothing was reported`);
    assert.equal(r.queued, '0', `${why}: not requeued (the companion probably has it)`);
    assert.equal(r.entries, '1', why);
    assert.equal(r.res, 'tip:acked', `${why}: it ends with its one ack`);
    assert.equal(r.seen, 'true', why);
    assert.equal(r.twice, '', why);
  }
});

test('a background cast that is replaying a retransmit IS drawing: combat aborts it', () => {
  const r = lua(`
    local fake = REAL({ voice = false })
    local id = SEND_TIP(); PUMP(); fake:Finish(true)
    ns.Uplink:OnRetransmit({ kind = "retransmit", burstId = ns.Uplink.last.burstId, round = 1, missing = { 0 } })
    local r = { replaying = tostring(fake.playing) }
    ns.Proactive:OnEvent("PLAYER_REGEN_DISABLED")
    r.after = tostring(ns.Uplink:ActiveBurst())
    SEAMS_DONE(r)
  `);
  assert.equal(r.replaying, 'true');
  assert.equal(r.after, 'nil');
  assert.equal(r.res, 'tip:aborted');
});

test('a dirty check whose collector errors calls back aborted, so it is not read as "nothing changed" (no sync on a cold login)', () => {
  const r = lua(`
    REAL({ voice = true })
    GATHER_ERROR = "boom"
    local r = {}
    ns.Core:CheckDirty(nil, function(dirty, ackedEmpty, aborted)
      r.cb = #dirty .. "/" .. tostring(ackedEmpty) .. "/" .. tostring(aborted)
    end)
    PUMP()
    -- And through the scheduler: a cold login (nothing acked) must not send a sync for it.
    local am = ns.AmbientSync
    am.cold, am.coldAt = true, 0
    am:Check("login", nil, GetTime())
    PUMP()
    r.syncs, r.inflight, r.cold, r.retry = tostring(next(ns.Core.syncs)), tostring(am.inflight), tostring(am.cold), tostring(am.retryAt ~= nil)
    SEAMS_DONE(r)
  `);
  assert.equal(r.cb, '0/true/true', 'told it ended early, not that nothing changed');
  assert.equal(r.syncs, 'nil');
  assert.equal(r.inflight, 'nil');
  assert.equal(r.cold, 'true', 'the login trigger stays pending');
  assert.equal(r.retry, 'true');
});
