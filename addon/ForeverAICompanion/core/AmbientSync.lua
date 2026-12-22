-- Ambient Sync: the addon quietly keeps the companion app's copy of the
-- character up to date between questions (Context Sync contract §3, ADR-0016).
-- A sync is an ordinary uplink request with no question: no AI call, no Field
-- Notes entry, no Companion Bubble. The companion only stores what changed and
-- acks, which advances `acked` and the Context Sync Token.
--
-- This file only decides WHEN (Core builds and sends the request):
--   * cold login: once after the login settle and once the character key is
--     known, if nothing was acked yet or anything changed;
--   * Tier-3 windows (bank, recipes, auction prices, stable, flight paths, Beast
--     Training): the game only lists them while their window is open, so 3 s
--     after the window closes or updates;
--   * dirty deltas (gear, quests, inventory, specialization, professions):
--     only when 5 minutes passed since the last uplink of any kind, looked at
--     once a minute at most.
-- A sync the app never acks (failed) or keeps asking to redo (resync) backs off
-- 60 s, 120 s, 240 s... up to 15 minutes, so an app that is "ready" but not
-- listening costs a handful of Halo casts, not one every minute and a half; an
-- ack starts the count again. An abort (combat, Alt+Z, a loading screen, a
-- manual ask) says nothing about the app: it waits the first 60 s and neither
-- escalates nor resets the count.
-- It waits (the trigger stays pending) while Proactive:Quiet() is false, the
-- session is paused, the app is down or the Downlink budget is spent, and never
-- has more than one sync in flight. Silent: it never writes into the chat.
local _, ns = ...
local L = ns.L

local AmbientSync = {}
ns.AmbientSync = AmbientSync

local TICK = 2             -- seconds between looks at what is due
local COLD_SETTLE = 10     -- seconds after login before the warm-up sync
local TIER3_DEBOUNCE = 3   -- seconds after a window closes or updates
local DELTA_AFTER = 300    -- seconds since the last uplink before changes are worth a sync
local DELTA_EVERY = 60     -- ... and how often they are looked at
local BACKOFF = 60         -- seconds before trying again after a failure or abort (the first wait)
local BACKOFF_MAX = 900    -- ... doubled by each consecutive failure or resync, up to 15 minutes
local BUSY_RETRY = 15      -- seconds before trying again when Core could not send
local INFLIGHT_MAX = 180   -- a sync with no result at all for this long counts as failed
local CHECK_MAX = 30       -- a dirty check that never answered is forgotten after this long

-- The sections only readable while their window is open (see Collect's `remembered`).
local TIER3 = { "bank", "knownRecipes", "auctionPrices", "stable", "knownFlightPaths", "beastTraining" }
-- The sections that change while playing.
local DELTAS = { "gear", "quests", "inventory", "specialization", "professions" }
-- The game's own close and update events of those windows (the ones Core and
-- Collect use to remember them), registered one by one: a client without one of
-- them just does not get it.
local TIER3_EVENTS = {
  "BANKFRAME_CLOSED", "PLAYERBANKSLOTS_CHANGED",
  "TRADE_SKILL_CLOSE", "TRADE_SKILL_UPDATE", "CRAFT_CLOSE", "CRAFT_UPDATE",
  "TRAINER_CLOSED", "TRAINER_UPDATE",
  "AUCTION_HOUSE_CLOSED", "AUCTION_HOUSE_BROWSE_RESULTS_UPDATED", "AUCTION_HOUSE_BROWSE_RESULTS_ADDED",
  "COMMODITY_SEARCH_RESULTS_UPDATED", "ITEM_SEARCH_RESULTS_UPDATED", "AUCTION_ITEM_LIST_UPDATE",
  "PET_STABLE_CLOSED", "PET_STABLE_UPDATE",
  "TAXIMAP_CLOSED",
}

-- Settings ---------------------------------------------------------------------

-- Fills ns.db.ambientSync in place (the options panel holds that table).
-- On unless the player switched it off.
function AmbientSync:EnsureSettings()
  if not ns.db then return nil end
  if type(ns.db.ambientSync) ~= "table" then ns.db.ambientSync = {} end
  local s = ns.db.ambientSync
  s.enabled = s.enabled ~= false
  return s
end

function AmbientSync:Enabled()
  local s = self:EnsureSettings()
  return s ~= nil and s.enabled == true
end

-- Scheduling ------------------------------------------------------------------

-- Which trigger is due now, and the sections to look at (nil: all of them).
function AmbientSync:Due(now)
  if self.resync then return "resync" end
  if self.manual then return "manual" end
  if self.cold and now >= self.coldAt then return "login" end
  if self.t3At and now - self.t3At >= TIER3_DEBOUNCE then return "window", TIER3 end
  local last = ns.Uplink.lastUplinkAt or self.startedAt
  if now - last >= DELTA_AFTER and now - (self.deltaAt or -DELTA_EVERY) >= DELTA_EVERY then
    return "changes", DELTAS
  end
end

-- A trigger whose sync was acked (or that found nothing to send) is done. A
-- full look covers the Tier-3 windows too, unless one happened since.
function AmbientSync:Satisfy(served)
  if served.full then
    self.cold, self.resync, self.manual = false, false, false
  end
  if (served.full or served.window) and self.t3Seq == served.t3 then self.t3At = nil end
end

-- Something is waiting for a quiet moment.
function AmbientSync:Pending()
  return (self.resync or self.manual or self.cold or self.t3At) and true or false
end

-- Looks at what changed (Core collects it within its frame budget), then
-- sends one sync if there is something to send.
function AmbientSync:Check(reason, names, now)
  self.checkSeq = (self.checkSeq or 0) + 1
  local seq = self.checkSeq
  self.checking = { seq = seq, at = now }
  if reason == "changes" then self.deltaAt = now end
  local served = { full = names == nil, window = reason == "window", t3 = self.t3Seq }
  local started, why = ns.Core:CheckDirty(names, function(dirty, ackedEmpty, aborted)
    if not self.checking or self.checking.seq ~= seq then return end
    self.checking = nil
    if aborted then
      -- An ask started and took the collector: this says nothing about what
      -- changed. Nothing is sent now, the trigger stays pending, and it is looked at
      -- again once things are quiet.
      self.retryAt = GetTime() + BUSY_RETRY
      return
    end
    local send = #dirty > 0 or (names == nil and ackedEmpty)
    if not send then
      self:Satisfy(served)
      return
    end
    local id = ns.Core:Sync(reason)
    if id then
      self.inflight = { id = id, at = GetTime(), served = served }
    else
      self.retryAt = GetTime() + BUSY_RETRY
    end
  end)
  if not started then
    -- Core was busy (a turn being prepared, another check): it will not call back.
    self.checking = nil
    self.retryAt = GetTime() + BUSY_RETRY
  end
end

function AmbientSync:Tick()
  local now = GetTime()
  local flight = self.inflight
  if flight and now - flight.at > INFLIGHT_MAX then self:OnSyncResult(flight.id, "failed") end
  if self.checking and now - self.checking.at > CHECK_MAX then self.checking = nil end
  if self.inflight or self.checking or now < (self.retryAt or 0) then return end
  if not self:Enabled() or (ns.Proactive and ns.Proactive:Paused()) then return end
  -- Everything is keyed by the character: wait until the key is known.
  if not (ns.CharKey and ns.CharKey.Current()) then return end
  -- ... and migrated: the key can be known a moment before Core:OnCharacterKey ran.
  if ns.Core.CharacterReady and not ns.Core:CharacterReady() then return end
  local reason, names = self:Due(now)
  if not reason then return end
  if not (ns.Proactive and ns.Proactive:Quiet()) then return end
  if ns.Live and ns.Live:BudgetTier() == "final-only" then return end
  if not ns.Proactive:AppReady() then return end
  self:Check(reason, names, now)
end

-- What happened to the sync Core sent (see Core): "acked", "failed",
-- "resync" or "aborted". Called at most once per request.
function AmbientSync:OnSyncResult(id, result)
  local flight = self.inflight
  if not flight or flight.id ~= id then return end
  self.inflight = nil
  if result == "acked" then
    self.backoff = nil
    self:Satisfy(flight.served)
    return
  end
  -- Still pending. After "resync" the companion lost what it had, and Core
  -- cleared `acked`: the next sync carries everything.
  if result == "resync" then self.resync = true end
  if result == "aborted" then
    self.retryAt = GetTime() + BACKOFF
    return
  end
  self.backoff = self.backoff or BACKOFF
  self.retryAt = GetTime() + self.backoff
  self.backoff = math.min(self.backoff * 2, BACKOFF_MAX)
end

-- Events ----------------------------------------------------------------------------

function AmbientSync:Init()
  if self.frame then return end
  self.startedAt = GetTime()
  -- The warm-up of this session, once the login rush is over.
  self.cold, self.coldAt = true, self.startedAt + COLD_SETTLE
  self.t3Seq = 0
  self:EnsureSettings()
  self.frame = CreateFrame("Frame")
  for _, e in ipairs(TIER3_EVENTS) do pcall(self.frame.RegisterEvent, self.frame, e) end
  self.frame:SetScript("OnEvent", function()
    AmbientSync.t3At = GetTime()
    AmbientSync.t3Seq = AmbientSync.t3Seq + 1
  end)
  C_Timer.NewTicker(TICK, function() pcall(AmbientSync.Tick, AmbientSync) end)
end

-- /ai ambient [on|off|now] (or /ia): what is going on, the switch of the
-- options page (the same one) or a sync as soon as it is quiet.
function AmbientSync:Command(arg)
  arg = type(arg) == "string" and arg:lower():match("^%s*(%S*)") or ""
  local s = self:EnsureSettings()
  if not s then return L.PROACTIVE_NO_SETTINGS end
  if arg == "on" or arg == "off" then
    s.enabled = arg == "on"
    return s.enabled and L.AMBIENT_NOW_ON or L.AMBIENT_NOW_OFF
  end
  if arg == "now" then
    if not s.enabled then return L.AMBIENT_NOW_TURN_ON end
    self.manual, self.retryAt = true, nil
    pcall(self.Tick, self)
    return L.AMBIENT_NOW_QUEUED
  end
  local text = string.format(L.AMBIENT_STATUS, s.enabled and L.AMBIENT_ON or L.AMBIENT_OFF)
  if s.enabled and self:Pending() then text = text .. " " .. L.AMBIENT_WAITING end
  if ns.Proactive and ns.Proactive:Paused() then text = text .. " " .. L.PROACTIVE_PAUSED end
  return text
end
