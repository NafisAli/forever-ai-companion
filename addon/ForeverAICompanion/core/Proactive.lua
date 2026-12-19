-- Proactive tips (Field Notes): the assistant speaks up on its own at key
-- moments (an even level, a new zone, a dungeon, a profession milestone,
-- unspent talent points) with a short, actionable tip.
--
-- The switches live in the game (Esc → Options → AddOns → Forever AI
-- Companion) and are saved in ns.db.proactive: Field Notes are opt-in (off
-- until the player turns them on). The game detects the moment and sends it
-- like any other turn (Core:Ask with silent = true, an empty question and the
-- structured moment in extra.proactive: the app words the question): the tip
-- lands in the character's Field Notes chat as a notification card. It goes
-- out over whichever uplink is configured (Voice, or a background Rune Halo
-- cast), see Core.
--
-- Safety rules, so a tip never gets in the way:
--   * each moment is asked once per character (the `seen` keys below, kept
--     only once the app acked the tip: a lost tip is retried once, then given
--     up for the session only);
--   * nothing in combat, dead, on a flight path, on a loading screen, with
--     the UI hidden (Alt+Z), in a cinematic, AFK or while the uplink runes
--     are being moved: the tip waits in a short queue and goes out when
--     things are quiet, and a cast under way is aborted and requeued;
--   * a tip that went stale (talent points spent, left the zone or the
--     dungeon) is dropped right before it would be sent;
--   * a cooldown between tips (set in the options), level-ups first;
--   * never while the player's own question is pending, and only while the
--     app is open and ready (a tip that waited too long is dropped);
--   * a session pause (not saved): /ai proactive pause, the Field Notes
--     header or the Tinker... menu. Ambient Sync respects it too.
local _, ns = ...
local L = ns.L

local Proactive = {}
ns.Proactive = Proactive
Proactive.inflight = {}   -- request id -> { item, at, prevSent }: tips on their way
Proactive.paused = false  -- the session pause (never saved)
Proactive.gaveUp = {}     -- key -> true: moments that failed twice this session (never saved, so a later session asks again)

local TICK = 2          -- seconds between checks of the queue
local SETTLE = 3        -- seconds after a loading screen before anything is sent
local ZONE_STAY = 20    -- seconds in a new zone before it counts (not just flying through)
local MAX_QUEUE = 3
local EXPIRE = 600      -- a tip that waited this long (seconds) is no longer relevant
local DEFAULT_COOLDOWN_MIN = 3
local DEFAULT_MAX_LEVEL = 60
local RETRY_DELAY = 15    -- seconds before the one retry of a tip that failed
local SKIP_DELAY = 5      -- seconds before a tip the app skipped (cache resync) goes again
local INFLIGHT_MAX = 240  -- a tip with no result at all for this long counts as failed

local KINDS = { "level", "zone", "dungeon", "profession", "talents" }
-- Lower goes first.
local PRIORITY = { level = 1, dungeon = 2, talents = 3, zone = 4, profession = 5 }
local MILESTONES = { 75, 150, 225, 300 }
local PILE_UP = 3       -- unspent talent points that are worth a reminder
-- Skill lines that are professions (the game's names, English, Spanish and German).
local PROFESSIONS = {}
for _, name in ipairs({
  "Alchemy", "Blacksmithing", "Enchanting", "Engineering", "Herbalism", "Leatherworking", "Mining",
  "Skinning", "Tailoring", "Cooking", "First Aid", "Fishing",
  "Alquimia", "Herrería", "Encantamiento", "Ingeniería", "Botánica", "Peletería", "Minería",
  "Desuello", "Sastrería", "Cocina", "Primeros auxilios", "Pesca",
  "Alchemie", "Schmiedekunst", "Verzauberkunst", "Ingenieurskunst", "Kräuterkunde", "Lederverarbeitung", "Bergbau",
  "Kürschnerei", "Schneiderei", "Kochkunst", "Erste Hilfe", "Angeln",
}) do PROFESSIONS[name:lower()] = true end
-- App states in which a tip would go nowhere: the queue is emptied.
local APP_DOWN = { closed = true, stuck = true, restart = true, ["need-ai"] = true, ["need-login"] = true, problem = true }

-- Pure rules ------------------------------------------------------------------

-- Whether reaching `level` deserves a tip: every `every` levels, from level 2
-- on, up to the level cap.
function Proactive.LevelDue(level, every, maxLevel)
  level, every = tonumber(level), tonumber(every) or 2
  if not level or level < 2 or level > (maxLevel or DEFAULT_MAX_LEVEL) then return false end
  return every <= 1 or level % every == 0
end

-- The highest profession milestone (75, 150...) a skill rank has reached.
function Proactive.Milestone(rank)
  local top
  for _, m in ipairs(MILESTONES) do
    if (tonumber(rank) or 0) >= m then top = m end
  end
  return top
end

function Proactive.IsProfession(name)
  return type(name) == "string" and PROFESSIONS[name:lower()] == true
end

-- The saved settings, checked (saved variables can be edited by hand).
function Proactive.Sanitize(raw)
  if type(raw) ~= "table" then return nil end
  local s = { enabled = raw.enabled == true }
  for _, k in ipairs(KINDS) do s[k] = raw[k] ~= false end
  local cooldown = tonumber(raw.cooldownMin)
  s.cooldownMin = cooldown and math.min(60, math.max(0, cooldown)) or DEFAULT_COOLDOWN_MIN
  local every = tonumber(raw.levelEvery)
  s.levelEvery = (every == 1 or every == 2 or every == 5 or every == 10) and every or 2
  return s
end

-- Settings ---------------------------------------------------------------------

-- Fills ns.db.proactive in place (the options panel holds that table). Field
-- Notes are opt-in: without saved settings they are off. Ambient Sync keeps
-- its own switch (see AmbientSync.lua), prepared here too.
function Proactive:EnsureSettings()
  if not ns.db then return nil end
  if ns.AmbientSync and ns.AmbientSync.EnsureSettings then ns.AmbientSync:EnsureSettings() end
  local current = ns.db.proactive
  local clean = self.Sanitize(type(current) == "table" and current or { enabled = false })
  -- 1.13.0 kept `/ai proactive off` apart from the options' master switch, so
  -- ticking it again did nothing. Now the command is that switch.
  if ns.db.proactiveOff then
    clean.enabled = false
    ns.db.proactiveOff = nil
  end
  if type(current) ~= "table" then
    ns.db.proactive = clean
    return clean
  end
  for k, v in pairs(clean) do current[k] = v end
  local extra = {}
  for k in pairs(current) do
    if clean[k] == nil then extra[#extra + 1] = k end
  end
  for _, k in ipairs(extra) do current[k] = nil end
  return current
end

-- Replaces all the settings at once (the tests use it to set a starting point).
function Proactive:SetSettings(raw)
  if not ns.db then return end
  local clean = self.Sanitize(raw)
  if not clean then return end
  ns.db.proactive = type(ns.db.proactive) == "table" and ns.db.proactive or {}
  local current = ns.db.proactive
  for k in pairs(current) do current[k] = nil end
  for k, v in pairs(clean) do current[k] = v end
end

-- Whether a moment (or any, with nil) may speak: the master switch (in the
-- options, or /ai proactive on|off) and that moment's own switch are on.
function Proactive:Enabled(kind)
  local s = ns.db and ns.db.proactive
  if not s or not s.enabled then return false end
  return kind == nil or s[kind] == true
end

-- Per character: what was already asked, and the skills known.
function Proactive:Store()
  local data = ns.Core:CharData()
  data.proactive = data.proactive or {}
  data.proactive.seen = data.proactive.seen or {}
  return data.proactive
end

-- The session pause: tips (and Ambient Sync) hold until it is lifted or the
-- game is closed. Never saved.
function Proactive:Paused()
  return self.paused == true
end

function Proactive:SetPaused(on)
  on = on and true or false
  if on == self.paused then return end
  self.paused = on
  -- A cast under way would still draw on screen: stop it (the tip goes back to the queue).
  if on then self:AbortCast("paused") end
  if ns.UI and ns.UI.Refresh then pcall(ns.UI.Refresh, ns.UI) end
end

-- Whether a moment is waiting in the queue or already on its way.
function Proactive:Queued(key)
  for _, item in ipairs(self.queue or {}) do
    if item.key == key then return true end
  end
  for _, flight in pairs(self.inflight) do
    if flight.item.key == key then return true end
  end
  return false
end

-- Too many: the oldest tip that is not a level-up goes first.
function Proactive:Trim()
  local queue = self.queue
  while #queue > MAX_QUEUE do
    local victim = 1
    for i, item in ipairs(queue) do
      if item.kind ~= "level" then victim = i break end
    end
    table.remove(queue, victim)
  end
end

-- `fields` are the moment's own fields of the wire request (extra.proactive,
-- besides kind, key and the player's level), `milestone` the Field Notes header
-- (built here, in the player's language) and `flags` stay in the game.
function Proactive:Enqueue(kind, key, fields, milestone, flags)
  if not self:Enabled(kind) or self:Store().seen[key] or self.gaveUp[key] or self:Queued(key) then return false end
  local item = { kind = kind, key = key, fields = fields or {}, milestone = milestone, at = GetTime() }
  for k, v in pairs(flags or {}) do item[k] = v end
  self.queue[#self.queue + 1] = item
  self:Trim()
  return true
end

-- Moments ------------------------------------------------------------------------

local function playerLevel()
  return UnitLevel and UnitLevel("player") or 0
end

local function maxLevel()
  return GetMaxPlayerLevel and GetMaxPlayerLevel() or DEFAULT_MAX_LEVEL
end

local function zoneName()
  local name = (GetRealZoneText and GetRealZoneText()) or (GetZoneText and GetZoneText())
  return name ~= "" and name or nil
end

local function instanceName()
  return (GetInstanceInfo and (GetInstanceInfo())) or zoneName()
end

function Proactive:OnLevelUp(level)
  level = tonumber(level) or playerLevel()
  local s = ns.db.proactive
  if not self:Enabled("level") or not self.LevelDue(level, s.levelEvery, maxLevel()) then return end
  self:Enqueue("level", "level:" .. level, { level = level }, string.format(L.MILESTONE_LEVEL, level))
end

-- A new zone that suits the character's level, once they stay in it.
function Proactive:CheckZone()
  if not self:Enabled("zone") then return end
  local name = zoneName()
  if not name or (IsInInstance and IsInInstance()) then return end
  local key = "zone:" .. name
  if self:Store().seen[key] or self:Queued(key) or self.verifying[key] then return end
  if not ns.ZoneLevels:Suits(name, playerLevel()) then return end
  self.verifying[key] = true
  C_Timer.After(ZONE_STAY, function()
    Proactive.verifying[key] = nil
    if zoneName() == name and not (UnitOnTaxi and UnitOnTaxi("player")) then
      Proactive:Enqueue("zone", key, { zone = name }, string.format(L.MILESTONE_ZONE, name))
    end
  end)
end

function Proactive:CheckInstance()
  local inInstance, kind = false, nil
  if IsInInstance then inInstance, kind = IsInInstance() end
  if not inInstance or (kind ~= "party" and kind ~= "raid") or not self:Enabled("dungeon") then return end
  local name = instanceName()
  if not name or name == "" then return end
  self:Enqueue("dungeon", "dungeon:" .. name, { instance = name }, string.format(L.MILESTONE_DUNGEON, name))
end

local function unspentPoints()
  local readers = {}
  if GetUnspentTalentPoints then readers[#readers + 1] = function() return GetUnspentTalentPoints() end end
  if UnitCharacterPoints then readers[#readers + 1] = function() return UnitCharacterPoints("player") end end
  for _, read in ipairs(readers) do
    local ok, n = pcall(read)
    if ok and tonumber(n) then return tonumber(n) end
  end
  return 0
end

-- A talent point was gained (the event's change is positive). From the first
-- talent level on there is a point at every level, so a tip on each one would
-- come on top of the level tips: only the character's first point gets a tip,
-- and after that only points left unspent for a while (PILE_UP or more).
function Proactive:OnPointsChanged(change)
  if (tonumber(change) or 0) <= 0 or not self:Enabled("talents") then return end
  C_Timer.After(1, function()
    local points, level = unspentPoints(), playerLevel()
    local store = Proactive:Store()
    if points > 0 and (not store.talentsAsked or points >= PILE_UP) then
      local milestone = points == 1 and L.MILESTONE_TALENTS_ONE or string.format(L.MILESTONE_TALENTS_MANY, points)
      local first = not store.talentsAsked
      if Proactive:Enqueue("talents", "talents:" .. level, { points = points }, milestone, { firstPoint = first }) then
        store.talentsAsked = true
      end
    end
  end)
end

-- name -> rank of the character's professions.
local function readProfessions()
  local count = (C_SkillInfo and C_SkillInfo.GetNumSkillLines) or GetNumSkillLines
  local info = (C_SkillInfo and C_SkillInfo.GetSkillLineInfo) or GetSkillLineInfo
  if not (count and info) then return nil end
  local out, any = {}, false
  for i = 1, tonumber(count()) or 0 do
    local r = { info(i) }
    local name, isHeader, rank
    if type(r[1]) == "table" then
      local t = r[1]
      name, isHeader = t.skillName or t.name or t.skillLineName, t.isHeader
      rank = t.skillRank or t.rank or t.skillLineRank
    else
      name, isHeader, rank = r[1], r[2], r[4]
    end
    if not isHeader and name then
      any = true
      if Proactive.IsProfession(name) and (tonumber(rank) or 0) > 0 then out[name] = tonumber(rank) end
    end
  end
  return any and out or nil
end

-- A profession crossed a milestone, or a new one was learned. The first scan
-- of a character only takes note of what it already has.
function Proactive:ScanSkills()
  if not self:Enabled("profession") then return end
  local skills = readProfessions()
  if not skills then return end
  local store = self:Store()
  local first = store.known == nil
  store.known = store.known or {}
  for name, rank in pairs(skills) do
    local top = self.Milestone(rank)
    if first or store.known[name] then
      -- Lower milestones are skipped: only the one reached now is worth a tip.
      for _, m in ipairs(MILESTONES) do
        local key = "profession:" .. name .. ":" .. m
        if top and m <= top and not store.seen[key] then
          if first or m < top then
            store.seen[key] = true -- already behind us: noted, never a tip
          else
            -- Skills are read again on every skill-up: a moment that is queued
            -- or on its way is not queued twice, and one the app did not take
            -- is asked again. It is marked as seen once the app acked it.
            self:Enqueue("profession", key, { skill = name, rank = rank }, string.format(L.MILESTONE_PROFESSION, name, rank))
          end
        end
      end
    else
      local key = "profession:" .. name .. ":new"
      self:Enqueue("profession", key, { skill = name, rank = rank, isNew = true }, string.format(L.MILESTONE_PROFESSION_NEW, name))
    end
    store.known[name] = true
  end
end

-- Sending -------------------------------------------------------------------------

-- Nothing may be drawn on screen now: combat, a loading screen, the UI hidden
-- (Alt+Z), a cinematic or movie, AFK, or the uplink runes being moved. A tip
-- or sync that is being cast gives up (and is requeued) when this turns false.
function Proactive:VisualQuiet()
  if self.loading or GetTime() < (self.readyAt or 0) then return false end
  if InCombatLockdown and InCombatLockdown() then return false end
  if UnitAffectingCombat and UnitAffectingCombat("player") then return false end
  if UIParent and not UIParent:IsShown() then return false end
  if InCinematic and InCinematic() then return false end
  if MovieFrame and MovieFrame:IsShown() then return false end
  if UnitIsAFK and UnitIsAFK("player") then return false end
  if ns.RuneHalo and ns.RuneHalo:IsMoveMode() then return false end
  return true
end

-- A tip or a sync may start now: nothing forbids drawing, the player is alive
-- and on the ground, and no cast or question of their own is under way.
function Proactive:Quiet()
  if not self:VisualQuiet() then return false end
  if UnitIsDeadOrGhost and UnitIsDeadOrGhost("player") then return false end
  if UnitOnTaxi and UnitOnTaxi("player") then return false end
  if ns.Core.working or ns.Uplink.busy or ns.Uplink.preparing or ns.Core:HasPending() then return false end
  return ns.Personas:Chosen() and true or false
end

-- Gives up the background work under way (a tip or a sync): Core reports it as
-- aborted and it goes back to its queue. That covers one still being collected
-- (no cast yet) and one being drawn; a cast that already finished playing draws
-- nothing and is left to its ack (see Uplink:AbortBackgroundDrawing).
function Proactive:AbortCast(reason)
  if ns.Core:PreemptBackgroundWork(reason) then return end
  if ns.Uplink and ns.Uplink.AbortBackgroundDrawing then ns.Uplink:AbortBackgroundDrawing(reason) end
end

-- Whether the app is open and ready, via one on-demand 2-poll drain (since
-- BACKGROUND_IDLE performs zero background polling). Returns true / false, and
-- nil while checking or waiting for the probe to finish.
function Proactive:AppReady()
  local live = ns.Live
  if not live then return false end
  if self.probingApp then return nil end
  if not self.appProbed then
    if live.PollNow then
      self.probingApp = true
      local done = false
      live:PollNow(function()
        done = true
        self.probingApp = false
        self.appProbed = true
      end)
      if not done then return nil end
    else
      self.appProbed = true
    end
  end
  local state = live:AppState()
  if state == "ready" then return true end
  if APP_DOWN[state] then return false end
  self.appProbed = nil
  return nil
end

-- Whether a queued tip no longer fits the moment (checked right before it is sent).
function Proactive:Stale(item)
  if item.kind == "talents" then
    local points = unspentPoints()
    return not (points > 0 and (item.firstPoint or points >= PILE_UP))
  elseif item.kind == "zone" then
    return zoneName() ~= item.fields.zone
  elseif item.kind == "dungeon" then
    return not (IsInInstance and IsInInstance()) or instanceName() ~= item.fields.instance
  end
  return false
end

-- The request's `proactive` table (see the Context Sync contract): the kind,
-- the key, the player's level and the moment's own fields, up to date.
local function wire(item)
  local p = { kind = item.kind, key = item.key, level = playerLevel() }
  for k, v in pairs(item.fields) do p[k] = v end
  if item.kind == "talents" then p.points = unspentPoints() end
  return p
end

-- Puts a tip that did not get through back in the queue, with its first
-- enqueue time (so it still expires on time).
function Proactive:Requeue(item, delay)
  if not self:Enabled(item.kind) or self:Store().seen[item.key] then return end
  item.notBefore = delay and GetTime() + delay or nil
  self.queue[#self.queue + 1] = item
  self:Trim()
end

-- What happened to a tip Core sent (see Core): "acked", "failed", "skipped" or
-- "aborted". Called at most once per request.
function Proactive:OnTipResult(id, key, result)
  local flight = self.inflight[id]
  if not flight then return end
  self.inflight[id] = nil
  local item = flight.item
  if result == "acked" then
    self:Store().seen[item.key] = true -- the app has it: never asked again
    return
  end
  -- Nothing was delivered: the cooldown does not start.
  self.lastSent = flight.prevSent
  if result == "failed" then
    item.failures = (item.failures or 0) + 1
    if item.failures > 1 then
      -- Tried twice: given up for this session, quietly, and not looped on. It is
      -- not marked as seen (that needs the app's ack): a moment lost while the app
      -- was unreachable is asked again next session.
      self.gaveUp[item.key] = true
    else
      self:Requeue(item, RETRY_DELAY)
    end
  elseif result == "skipped" then
    self:Requeue(item, SKIP_DELAY)
  else
    self:Requeue(item) -- aborted: it was never taken
  end
end

function Proactive:Tick()
  local queue = self.queue
  local now = GetTime()
  for i = #queue, 1, -1 do
    if now - queue[i].at > EXPIRE or not self:Enabled(queue[i].kind) then table.remove(queue, i) end
  end
  -- A tip the app never answered counts as failed (so it cannot block the rest).
  for id, flight in pairs(self.inflight) do
    if now - flight.at > INFLIGHT_MAX then self:OnTipResult(id, flight.item.key, "failed") end
  end
  local cooldown = (ns.db.proactive and ns.db.proactive.cooldownMin or DEFAULT_COOLDOWN_MIN) * 60
  if #queue == 0 or self.paused or next(self.inflight)
    or (self.lastSent and now - self.lastSent < cooldown) or not self:Quiet() then
    self.appProbed = nil
    return
  end
  -- The best tip for this moment: level-ups first; in an instance only the
  -- dungeon's own tip.
  local inInstance = IsInInstance and IsInInstance()
  local best
  for _, item in ipairs(queue) do
    if (item.kind == "dungeon" or not inInstance) and (item.notBefore or 0) <= now
      and (not best or PRIORITY[item.kind] < PRIORITY[best.kind]) then
      best = item
    end
  end
  if not best then return end
  local ready = self:AppReady()
  if ready == false then
    self.queue = {} -- the app is not there: these would only be stale later
    self.appProbed = nil
    return
  end
  if not ready then return end
  -- Right before it goes: a moment that has passed is dropped (not marked as seen).
  if self:Stale(best) then
    for i, item in ipairs(queue) do
      if item == best then table.remove(queue, i) break end
    end
    self.appProbed = nil
    return
  end
  local id = ns.Core:Ask("", { proactive = wire(best) }, nil, nil, { silent = true, milestone = best.milestone })
  if not id then return end
  for i, item in ipairs(queue) do
    if item == best then table.remove(queue, i) break end
  end
  self.inflight[id] = { item = best, at = now, prevSent = self.lastSent }
  self.lastSent = now
  self.appProbed = nil
end

-- Events ----------------------------------------------------------------------------

local EVENTS = {
  "PLAYER_LEAVING_WORLD", "PLAYER_ENTERING_WORLD", "ZONE_CHANGED_NEW_AREA", "PLAYER_LEVEL_UP",
  "SKILL_LINES_CHANGED", "CHARACTER_POINTS_CHANGED", "PLAYER_REGEN_DISABLED",
}

function Proactive:OnEvent(event, arg1)
  if event == "PLAYER_REGEN_DISABLED" then
    self:AbortCast("combat")
    return
  end
  if event == "PLAYER_LEAVING_WORLD" then
    self.loading = true
    self:AbortCast("loading")
    return
  end
  if event == "PLAYER_ENTERING_WORLD" then
    self.loading = false
    self.readyAt = GetTime() + SETTLE
    -- A brand-new character starts in a zone it never "entered".
    if playerLevel() <= 1 then self:CheckZone() end
    C_Timer.After(2, function() Proactive:CheckInstance() end)
    -- Skills are read once the login rush is over.
    self:ScanSkillsSoon()
  elseif event == "ZONE_CHANGED_NEW_AREA" then
    self:CheckZone()
    C_Timer.After(2, function() Proactive:CheckInstance() end)
  elseif event == "PLAYER_LEVEL_UP" then
    self:OnLevelUp(arg1)
  elseif event == "SKILL_LINES_CHANGED" then
    self:ScanSkillsSoon()
  elseif event == "CHARACTER_POINTS_CHANGED" then
    self:OnPointsChanged(arg1)
  end
end

-- Skill events come in bursts: read once it settles.
function Proactive:ScanSkillsSoon()
  if self.scanPending then return end
  self.scanPending = true
  C_Timer.After(2, function()
    Proactive.scanPending = nil
    pcall(Proactive.ScanSkills, Proactive)
  end)
end

function Proactive:Init()
  if ns.AmbientSync and ns.AmbientSync.Init then pcall(ns.AmbientSync.Init, ns.AmbientSync) end
  if self.frame then return end
  self.queue, self.verifying = {}, {}
  self.readyAt = GetTime() + SETTLE
  self.frame = CreateFrame("Frame")
  for _, e in ipairs(EVENTS) do pcall(self.frame.RegisterEvent, self.frame, e) end
  self.frame:SetScript("OnEvent", function(_, event, arg1)
    if ns.db then pcall(Proactive.OnEvent, Proactive, event, arg1) end
  end)
  C_Timer.NewTicker(TICK, function() pcall(Proactive.Tick, Proactive) end)
  self:EnsureSettings()
  -- A background burst gives up instead of replaying while nothing may be drawn.
  if ns.Uplink and ns.Uplink.SetQuietCheck then
    ns.Uplink:SetQuietCheck(function() return not Proactive:VisualQuiet() end)
  end
  -- Alt+Z and the uplink runes being moved cut a cast short too.
  if UIParent and UIParent.HookScript then
    UIParent:HookScript("OnHide", function() Proactive:AbortCast("hidden") end)
  end
  if ns.RuneHalo and ns.RuneHalo.OnMoveModeChanged then
    ns.RuneHalo:OnMoveModeChanged(function(on)
      if on then Proactive:AbortCast("movemode") end
    end)
  end
end

-- /ai proactive [on|off|pause|resume] (or /ia): what is going on, the master
-- switch of the options page (the same one, so either can undo the other) or
-- the session pause.
function Proactive:Command(arg)
  arg = type(arg) == "string" and arg:lower():match("^%s*(%S*)") or ""
  if arg == "pause" or arg == "resume" then
    self:SetPaused(arg == "pause")
    return arg == "pause" and L.PROACTIVE_NOW_PAUSED or L.PROACTIVE_NOW_RESUMED
  end
  if arg == "off" or arg == "on" then
    local s = self:EnsureSettings()
    s.enabled = arg == "on"
    if arg == "off" then self.queue = {} end
    return arg == "on" and L.PROACTIVE_NOW_ON or L.PROACTIVE_NOW_OFF
  end
  local s = ns.db.proactive
  local state = (s and (s.enabled and L.PROACTIVE_ON or L.PROACTIVE_OFF))
    or L.PROACTIVE_NO_SETTINGS
  local text = string.format(L.PROACTIVE_STATUS, state, #(self.queue or {}))
  if s and s.enabled then
    local on = {}
    for _, k in ipairs(KINDS) do
      if s[k] then on[#on + 1] = L["KIND_" .. k:upper()] end
    end
    text = text .. " " .. string.format(L.PROACTIVE_STATUS_KINDS, #on > 0 and table.concat(on, ", ") or "-")
  end
  if self.paused then text = text .. " " .. L.PROACTIVE_PAUSED end
  return text
end
