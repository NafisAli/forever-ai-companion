-- Companion -> game Metric Font (.ttf) Downlink transport (zero /reload).
--
-- Pure fresh-FontString .ttf self-signaling over a 10x1000 nested sequential
-- Slot Pool (Interface\AddOns\ForeverAICompanionNext\slots\0\0001.ttf..
-- 9\1000.ttf, or overflow slots\g<k>\0\0001.ttf.. after /reload rollover)
-- carrying both REPLY frames (type = 1) and Control Frames (type = 2: status,
-- ack, progress, cancelled, failed, resync), plus a static Sentinel Font
-- (sentinel.ttf) probed once on login.
--
-- Five-state poller keeps non-GC'd FontString creation minimal while working
-- identically when muted, under audio Error 13, and in active combat:
--   AWAITING_ACK     : first poll 0.10 s after a send (OnSent), then 0.25 s, until
--                      CONTROL(ack) / CONTROL(cancelled) arrives
--   AWAITING_REPLY   : 0.5 s for first 30 s after last activity, then 1.0 s until REPLY FIN = 1
--   BURST_DRAIN      : 0 ms kick + 0.1 s follow-up across filled slots; exits
--                      after 1 empty poll (ADR-0009)
--   WINDOW_OPEN_IDLE : immediate drain on UI:OnShow, then 3.0 s while shown
--   BACKGROUND_IDLE  : 0 polling (startup drain + on-demand Proactive / /ai inbox)
local ADDON, ns = ...
local ADDON_FOLDER = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"

local Live = {}
ns.Live = Live

-- This addon's version, kept equal to the .toc "## Version:" (a test checks).
-- Compared with the companion's version from Lua, not from .toc metadata: a
-- /reload reloads Lua files but WoW keeps the .toc it read at startup.
ns.ADDON_VERSION = "2.2.1"

local function parseVersion(v)
  if type(v) ~= "string" then return nil end
  local major, minor, patch, rest = v:match("^(%d+)%.(%d+)%.(%d+)(.*)$")
  if not major or (rest ~= "" and rest:sub(1, 1) ~= "-") then return nil end
  return { tonumber(major), tonumber(minor), tonumber(patch) }
end

-- Compares two "X.Y.Z" versions, ignoring an edition suffix ("2.0.0-next"):
-- -1 when a is older, 0 when equal, 1 when newer; nil when either is not X.Y.Z.
function Live.CompareVersions(a, b)
  local pa, pb = parseVersion(a), parseVersion(b)
  if not pa or not pb then return nil end
  for i = 1, 3 do
    if pa[i] ~= pb[i] then return pa[i] < pb[i] and -1 or 1 end
  end
  return 0
end

Live.POOL_SIZE = 10000
Live.BUCKET_SIZE = 1000
Live.SLOTS_ROOT = "Interface\\AddOns\\" .. ADDON_FOLDER .. "\\slots"
Live.SLOT_PATH = Live.SLOTS_ROOT .. "\\%d\\%04d.ttf"
Live.SENTINEL_PATH = Live.SLOTS_ROOT .. "\\sentinel.ttf"

Live.CADENCE_FIRST_ACK = 0.10
Live.CADENCE_AWAITING_ACK = 0.25
Live.CADENCE_AWAITING_REPLY_FAST = 0.5
Live.CADENCE_AWAITING_REPLY_SLOW = 1.0
Live.REPLY_FAST_WINDOW = 30
Live.CADENCE_BURST_FOLLOWUP = 0.25
Live.CADENCE_WINDOW_IDLE = 3.0
Live.SLOT1_PROBE_DELAY = 0.30
Live.SENTINEL_RETRY_DELAY = 0.35
Live.SENTINEL_MAX_ATTEMPTS = 3

Live.STALE = 660        -- 11 min (2 x 5 min keepalive + 60 s grace)
Live.LOGIN_GRACE = 15   -- 15 s startup grace window before "checking" -> "closed"

local VALID_LIVE_STATES = {
  ready = true,
  ["need-ai"] = true,
  ["need-login"] = true,
  problem = true,
}

local function trimString(s)
  if type(s) ~= "string" then return nil end
  local clean = s:match("^%s*(.-)%s*$")
  if clean == "" then return nil end
  return clean
end

local function normalizeEffort(raw)
  if type(raw) ~= "table" then return nil end
  local model = trimString(raw.model)
  if not model or type(raw.levels) ~= "table" then return nil end
  local levels = {}
  local ids = {}
  for _, lvl in ipairs(raw.levels) do
    if type(lvl) == "table" then
      local id = trimString(lvl.id)
      local name = trimString(lvl.name)
      if id and name and not ids[id] then
        ids[id] = true
        local entry = { id = id, name = name }
        local desc = trimString(lvl.desc)
        if desc then entry.desc = desc end
        levels[#levels + 1] = entry
      end
    end
  end
  if #levels == 0 then return nil end
  local out = { model = model, levels = levels }
  local def = trimString(raw.default)
  if def and ids[def] then
    out.default = def
  end
  return out
end

-- Injectable test seam (fengari unit tests):
--   slotReader(fontPath, cb) -> calls cb({ status = "empty"|"ok"|"error", frame?, err? })
--   sentinelProbe(fontPath)  -> returns boolean
--   clock = { getTime = fn, epoch = fn, after = fn }
function Live:SetHooks(opts)
  opts = opts or {}
  if opts.slotReader ~= nil then self.slotReader = opts.slotReader end
  if opts.sentinelProbe ~= nil then self.sentinelProbe = opts.sentinelProbe end
  if opts.clock ~= nil then self.clock = opts.clock end
end

function Live:Now()
  if self.clock and self.clock.getTime then return self.clock.getTime() end
  return GetTime and GetTime() or 0
end

function Live:Epoch()
  if self.clock and self.clock.epoch then return self.clock.epoch() end
  return time and time() or 0
end

function Live:After(delay, fn)
  if self.clock and self.clock.after then
    self.clock.after(delay, fn)
    return
  end
  if C_Timer and C_Timer.After then
    C_Timer.After(delay, fn)
  end
end

function Live:OverflowGen(overflowGen)
  local og = overflowGen
  if og == nil then og = ns.db and ns.db.overflowGen end
  og = tonumber(og)
  if og and og >= 2 then return math.floor(og) end
  return 0
end

function Live:SlotDir(overflowGen)
  local og = self:OverflowGen(overflowGen)
  if og >= 2 then
    return self.SLOTS_ROOT .. "\\g" .. og
  end
  return self.SLOTS_ROOT
end

function Live:SentinelPath(overflowGen)
  return self:SlotDir(overflowGen) .. "\\sentinel.ttf"
end

function Live:SlotPath(index, overflowGen)
  local idx = (index or 1) - 1
  if idx < 0 then idx = 0 end
  local bucket = math.floor(idx / self.BUCKET_SIZE)
  local inBucket = (idx % self.BUCKET_SIZE) + 1
  return string.format("%s\\%d\\%04d.ttf", self:SlotDir(overflowGen), bucket, inBucket)
end

function Live:ReadSlot(fontPath, cb)
  if self.slotReader then
    self.slotReader(fontPath, cb)
    return
  end
  if ns.DownlinkCodec and ns.DownlinkCodec.ReadSlotAsync then
    ns.DownlinkCodec:ReadSlotAsync(fontPath, cb)
    return
  end
  cb({ status = "empty" })
end

function Live:ProbeSentinel(overflowGen)
  local path = self:SentinelPath(overflowGen)
  if self.sentinelProbe then
    return self.sentinelProbe(path) and true or false
  end
  if ns.DownlinkCodec and ns.DownlinkCodec.TryLoadFont then
    local fs = ns.DownlinkCodec:TryLoadFont(path)
    if fs then
      if ns.DownlinkCodec.ReleaseFontString then
        ns.DownlinkCodec:ReleaseFontString(fs)
      end
      return true
    end
    return false
  end
  return false
end

function Live:FontStringCount()
  return (ns.DownlinkCodec and ns.DownlinkCodec.fontStringCount) or 0
end

function Live:CancelTimer()
  self.timerToken = (self.timerToken or 0) + 1
end

function Live:Schedule(delay)
  if self:IsStopped() then return end
  self.timerToken = (self.timerToken or 0) + 1
  local tok = self.timerToken
  self:After(delay, function()
    if self.timerToken ~= tok then return end
    self:RunPoll()
  end)
end

-- BURST_DRAIN coalescing (ADR-0017): one drain sweep is one run of polls until
-- the Downlink goes quiet. CONTROL(retransmit) frames drained in it are not
-- applied one by one: at the end of the sweep only the highest round per burst
-- is, and not at all when an ack, progress, cancelled, failed or REPLY for that
-- burst (or its request id) drained in the same sweep.
function Live:NoteSweep()
  self.sweep = self.sweep or { retransmit = {}, terminal = {} }
  return self.sweep
end

function Live:NoteTerminal(payload)
  local terminal = self:NoteSweep().terminal
  terminal[#terminal + 1] = { id = payload.id, burstId = tonumber(payload.burstId) }
end

function Live:NoteRetransmit(payload)
  local burstId, round = tonumber(payload.burstId), tonumber(payload.round)
  if not burstId or not round then return end
  local pending = self:NoteSweep().retransmit
  local best = pending[burstId]
  if not best or round > tonumber(best.round) then pending[burstId] = payload end
end

function Live:ApplySweep()
  local sweep = self.sweep
  if not sweep then return end
  self.sweep = nil
  local active = ns.Uplink:ActiveBurst()
  local ctrl = active and sweep.retransmit[active.burstId]
  if not ctrl then return end
  for _, t in ipairs(sweep.terminal) do
    if t.burstId == active.burstId or (t.id ~= nil and t.id == active.id) then return end
  end
  ns.Uplink:OnRetransmit(ctrl)
end

function Live:FlushDrainCallbacks()
  self:ApplySweep()
  local cbs = self.drainCallbacks
  if not cbs or #cbs == 0 then return end
  self.drainCallbacks = {}
  local state = self:AppState()
  for _, cb in ipairs(cbs) do
    pcall(cb, state)
  end
end

function Live:SetAppState(state, detail, provider, version, tier)
  local app = self.app or { state = "checking" }
  self.app = app
  local beforeState = app.state
  local beforeDetail = app.detail
  app.state = state
  app.detail = detail
  if provider ~= nil then app.provider = provider end
  if version ~= nil then app.version = version end
  if type(tier) == "string" and tier ~= "" then app.tier = tier end
  if ns.db and state ~= "checking" and state ~= "restart" and state ~= "reload-pool" then
    ns.db.lastAppState = state
    ns.db.lastAppDetail = detail
  end
  if (app.state ~= beforeState or app.detail ~= beforeDetail) and ns.UI and ns.UI.RefreshStatusBar then
    ns.UI:RefreshStatusBar()
  end
  if app.state == "ready" and beforeState ~= "ready" and ns.Core and ns.Core.OnAppReady then
    pcall(ns.Core.OnAppReady, ns.Core)
  end
end

-- The companion reports its version in CONTROL(status). When it differs from
-- this addon's, the player is told once per UI session for that pair of
-- versions what to do: /reload when the companion is newer (it has already
-- written the newer addon files), update the companion when it is older.
function Live:NoteCompanionVersion(version)
  if type(version) ~= "string" or version == "" then return end
  self.companionVersion = version
  local cmp = Live.CompareVersions(version, ns.ADDON_VERSION)
  if not cmp or cmp == 0 then return end
  self.versionNoticesShown = self.versionNoticesShown or {}
  local pair = version .. "|" .. tostring(ns.ADDON_VERSION)
  if self.versionNoticesShown[pair] then return end
  if not (ns.Personas and ns.Core and ns.Core.Chat) then return end
  self.versionNoticesShown[pair] = true
  local p = ns.Personas:Current()
  local headline, recovery = ns.Personas:VersionCopy(cmp > 0)
  ns.Core:Chat(p.nameColor .. p.name .. "|r: " .. headline .. " " .. recovery)
end

function Live:BudgetTier()
  if self.app and type(self.app.tier) == "string" and self.app.tier ~= "" then
    return self.app.tier
  end
  local nextSlot = (ns.db and ns.db.nextSlot) or 1
  local usable = math.max(1, self.POOL_SIZE - 1)
  local remaining = math.max(0, self.POOL_SIZE - nextSlot)
  if remaining * 10 > usable * 3 then return "full" end
  if remaining * 10 > usable then return "phase-only" end
  return "final-only"
end

function Live:EvaluateLiveness()
  local app = self.app
  if not app then return end
  if app.state == "restart" or app.state == "reload-pool" or app.state == "closed" then return end
  local epoch = self:Epoch()
  local now = self:Now()
  if self.hasFreshFrame and self.lastFrameTs then
    if epoch - self.lastFrameTs > self.STALE then
      self:SetAppState("stuck", nil)
    end
  elseif app.state == "checking" and self.loginAt and (now - self.loginAt) >= self.LOGIN_GRACE then
    self:SetAppState("closed", nil)
  end
end

-- "checking" | "ready" | "closed" | "stuck" | "need-ai" | "need-login" | "problem" | "reload-pool" | "restart"
function Live:AppState()
  self:EvaluateLiveness()
  return (self.app and self.app.state) or "checking"
end

function Live:AppDetail()
  return self.app and self.app.detail or nil
end

function Live:SetEffort(raw)
  local normalized = normalizeEffort(raw)
  self.effort = normalized
  if ns.db then
    ns.db.effort = normalized
  end
  if ns.Effort and ns.Effort.OnCatalogChanged then
    pcall(ns.Effort.OnCatalogChanged, ns.Effort)
  end
  return normalized
end

function Live:Effort()
  if ns.db then
    if ns.db.effort == nil then
      self.effort = nil
      return nil
    end
    if self.effort == ns.db.effort then
      return self.effort
    end
    self.effort = normalizeEffort(ns.db.effort)
    ns.db.effort = self.effort
    return self.effort
  end
  return self.effort
end

function Live:IsStopped()
  if self.stopped then return true end
  if self.app and (self.app.state == "restart" or self.app.state == "reload-pool") then return true end
  if ns.db and (ns.db.nextSlot or 1) > self.POOL_SIZE then return true end
  return false
end

function Live:TriggerReloadPool(overflowGen, detail)
  local db = ns.db
  local nextOg = tonumber(overflowGen)
  if not nextOg or nextOg < 2 then
    local cur = self:OverflowGen()
    nextOg = cur >= 2 and (cur + 1) or 2
  else
    nextOg = math.floor(nextOg)
  end
  if db then
    db.overflowGen = nextOg
    db.nextSlot = 1
    db.poolGen = nil
    db.lastFrameTs = nil
    db.lastAppState = nil
    db.lastAppDetail = nil
  end
  local msg = detail or (ns.L and ns.L.SLOTS_RELOAD_REQUIRED) or "Type /reload in WoW to continue."
  self.stopped = true
  self:CancelTimer()
  self.pollState = "BACKGROUND_IDLE"
  self:SetAppState("reload-pool", msg, nil, nil, "final-only")
  if ns.UI and ns.UI.SetStatus then
    ns.UI:SetStatus("|cffffc040" .. msg .. "|r")
  end
end

function Live:TriggerExhausted(detail)
  local msg = detail or (ns.L and ns.L.SLOTS_EXHAUSTED) or "Restart WoW to continue."
  self.stopped = true
  self:CancelTimer()
  self.pollState = "BACKGROUND_IDLE"
  self:SetAppState("restart", msg, nil, nil, "final-only")
  if ns.UI and ns.UI.SetStatus then
    ns.UI:SetStatus("|cffff6060" .. msg .. "|r")
  end
end

function Live:ComputeSteadyState()
  if self:IsStopped() then return "BACKGROUND_IDLE", nil end
  local hasPending = ns.Core and ns.Core.HasPending and ns.Core:HasPending() or false
  local hasUnacked = ns.Core and ns.Core.HasUnackedPending and ns.Core:HasUnackedPending() or false
  local hasCancelling = ns.Core and ns.Core.HasCancellingPending and ns.Core:HasCancellingPending() or false
  if hasUnacked or hasCancelling then
    return "AWAITING_ACK", self.CADENCE_AWAITING_ACK
  end
  if hasPending then
    local base = self.lastActivityAt or self.ackAt or self.sentAt or self:Now()
    local cadence = (self:Now() - base) < self.REPLY_FAST_WINDOW
      and self.CADENCE_AWAITING_REPLY_FAST
      or self.CADENCE_AWAITING_REPLY_SLOW
    return "AWAITING_REPLY", cadence
  end
  if ns.UI and ns.UI.IsShown and ns.UI:IsShown() then
    return "WINDOW_OPEN_IDLE", self.CADENCE_WINDOW_IDLE
  end
  return "BACKGROUND_IDLE", nil
end

function Live:SavePendingReassembly()
  if not ns.db then return end
  if self.reassembler and self.reassembler.ExportPending then
    ns.db.reassemblerPending = self.reassembler:ExportPending()
  else
    ns.db.reassemblerPending = nil
  end
end

function Live:TransitionToSteady()
  local nextState, delay = self:ComputeSteadyState()
  self.pollState = nextState
  self.burstEmpty = 0
  if delay then
    self:Schedule(delay)
  else
    self:CancelTimer()
  end
end

function Live:EnterBurstDrain(immediate)
  if self:IsStopped() then
    self:FlushDrainCallbacks()
    return
  end
  self.pollState = "BURST_DRAIN"
  self.burstEmpty = 0
  if not self.reading then
    self:Schedule(immediate and 0 or self.CADENCE_BURST_FOLLOWUP)
  end
end

-- Dispatches one verified Downlink Frame (REPLY or CONTROL) and advances nextSlot.
function Live:DispatchFrame(frame)
  if type(frame) ~= "table" then return end
  local db = ns.db
  local payload = frame.payload
  local typeReply = ns.DownlinkCodec and ns.DownlinkCodec.TYPE_REPLY or 1
  local typeControl = ns.DownlinkCodec and ns.DownlinkCodec.TYPE_CONTROL or 2

  if type(payload) == "table" and payload.gen ~= nil then
    if frame.type == typeControl or frame.seq == 0 then
      db.poolGen = payload.gen
    end
  end

  db.nextSlot = (db.nextSlot or 1) + 1

  if frame.type == typeControl and type(payload) == "table" then
    local epoch = self:Epoch()
    local ts = tonumber(payload.ts)
    local isFresh = (not ts) or ((epoch - ts) <= self.STALE)
    if isFresh then
      self.hasFreshFrame = true
      self.lastFrameTs = ts or epoch
      db.lastFrameTs = self.lastFrameTs
    end

    local kind = payload.kind
    if kind == "status" then
      if isFresh then self:NoteCompanionVersion(payload.version) end
      local st = payload.state
      if st == "reload-pool" then
        self:TriggerReloadPool(payload.overflowGen, payload.detail)
      elseif st == "restart" then
        self:TriggerExhausted(payload.detail)
      elseif st == "closed" then
        self.hasFreshFrame = false
        self:SetAppState("closed", payload.detail, payload.provider, payload.version, payload.tier)
      elseif isFresh and VALID_LIVE_STATES[st] then
        self:SetEffort(payload.effort)
        self:SetAppState(st, payload.detail, payload.provider, payload.version, payload.tier)
      elseif isFresh and type(payload.tier) == "string" and payload.tier ~= "" and self.app then
        self.app.tier = payload.tier
      end
    elseif kind == "retransmit" then
      if isFresh then self:NoteRetransmit(payload) end
    elseif kind == "ack" then
      self:NoteTerminal(payload)
      if isFresh then
        self.lastActivityAt = self:Now()
        if type(payload.tier) == "string" and payload.tier ~= "" then
          self.app = self.app or { state = "checking" }
          self.app.tier = payload.tier
        end
        if self.app and (self.app.state == "checking" or self.app.state == "closed" or self.app.state == "stuck") then
          self:SetAppState("ready", nil)
        end
      end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    elseif kind == "progress" then
      self:NoteTerminal(payload)
      if isFresh then
        self.lastActivityAt = self:Now()
        if type(payload.tier) == "string" and payload.tier ~= "" then
          self.app = self.app or { state = "checking" }
          self.app.tier = payload.tier
        end
        if self.app and (self.app.state == "checking" or self.app.state == "closed" or self.app.state == "stuck") then
          self:SetAppState("ready", nil)
        end
      end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    elseif kind == "cancelled" then
      self:NoteTerminal(payload)
      if isFresh and self.app and (self.app.state == "checking" or self.app.state == "closed" or self.app.state == "stuck") then
        self:SetAppState("ready", nil)
      end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    elseif kind == "failed" then
      self:NoteTerminal(payload)
      if isFresh and self.app and (self.app.state == "checking" or self.app.state == "stuck") then
        self:SetAppState("ready", nil)
      end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    elseif kind == "resync" or kind == "resync_retry" then
      -- With an id it answers one request: no retransmit round is owed for it any more.
      if payload.id ~= nil then self:NoteTerminal(payload) end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    elseif kind == "restore" then
      if isFresh then
        self.lastActivityAt = self:Now()
        if self.app and (self.app.state == "checking" or self.app.state == "closed" or self.app.state == "stuck") then
          self:SetAppState("ready", nil)
        end
      end
      if ns.Core and ns.Core.ApplyControl then ns.Core:ApplyControl(payload) end
    end
    -- Unknown Control Frame kinds are safely ignored while keeping lastFrameTs & nextSlot updated.
  elseif frame.type == typeReply then
    local epoch = self:Epoch()
    self.hasFreshFrame = true
    self.lastFrameTs = epoch
    db.lastFrameTs = epoch
    if self.app and (self.app.state == "checking" or self.app.state == "closed" or self.app.state == "stuck") then
      self:SetAppState("ready", nil)
    end
    if self.reassembler then
      local res = self.reassembler:Push(frame)
      self:SavePendingReassembly()
      if res.status == "complete" then
        self:NoteTerminal(res.reply)
        if ns.Core and ns.Core.ApplyReply then ns.Core:ApplyReply(res.reply) end
      elseif res.status == "error" then
        self.lastError = res.err or "reassembly_error"
      end
    end
  end

  if not self.stopped and (db.nextSlot or 1) > self.POOL_SIZE then
    self:TriggerExhausted()
  end
end

function Live:RunPoll()
  self:EvaluateLiveness()
  if ns.Core and ns.Core.HasPending then ns.Core:HasPending() end
  if ns.UI and ns.UI.IsShown and ns.UI:IsShown() and ns.UI.RefreshStatusBar then
    ns.UI:RefreshStatusBar()
  end

  if self:IsStopped() then
    self:CancelTimer()
    self:FlushDrainCallbacks()
    return
  end
  if self.reading then return end

  local db = ns.db
  local slot = db.nextSlot or 1
  if slot > self.POOL_SIZE then
    self:TriggerExhausted()
    self:FlushDrainCallbacks()
    return
  end

  self.reading = true
  self:ReadSlot(self:SlotPath(slot), function(res)
    self.reading = false
    if self:IsStopped() then
      self:FlushDrainCallbacks()
      return
    end

    if res and res.status == "ok" and res.frame then
      self.burstEmpty = 0
      self:DispatchFrame(res.frame)
      if self:IsStopped() then
        self:FlushDrainCallbacks()
      else
        self:EnterBurstDrain(true)
      end
      return
    end

    if res and res.status == "error" then
      -- Poisoned slot: log diagnostic, drop partial reassembly, and advance past
      -- the cached slot (never retry in place).
      self.lastError = res.err or "slot_error"
      self.poisonedSlots = (self.poisonedSlots or 0) + 1
      if self.reassembler then
        self.reassembler:AbortPending(res.err)
        self:SavePendingReassembly()
      end
      db.nextSlot = (db.nextSlot or 1) + 1
      if db.nextSlot > self.POOL_SIZE then
        self:TriggerExhausted()
        self:FlushDrainCallbacks()
      else
        self:EnterBurstDrain(true)
      end
      return
    end

    -- Slot is empty: exit BURST_DRAIN after 2 consecutive empty polls (0 ms + 0.25 s)
    -- so WoW 1.60.1's async cold FontString:SetFont() load (~0.2-0.3 s) completes
    -- on attempt #2 without dropping out of burst drain.
    if self.pollState == "BURST_DRAIN" and (self.burstEmpty or 0) < 1 then
      self.burstEmpty = (self.burstEmpty or 0) + 1
      self:Schedule(self.CADENCE_BURST_FOLLOWUP)
      return
    end
    self:TransitionToSteady()
    self:FlushDrainCallbacks()
  end)
end

-- Startup Slot-1 poolGen Downlink Cursor sync (2-poll probe: 0 ms + 0.15 s).
function Live:HandleSlot1ProbeFrame(frame)
  local db = ns.db
  local frameGen = frame and frame.payload and frame.payload.gen
  if frameGen ~= nil and frameGen ~= db.poolGen then
    -- Pool was reset under a new generation: reset cursor to Slot 1, dispatch
    -- Slot 1 immediately, and burst-drain forward.
    db.nextSlot = 1
    db.poolGen = frameGen
    db.lastFrameTs = nil
    db.lastAppState = nil
    db.lastAppDetail = nil
    db.reassemblerPending = nil
    if self.reassembler then self.reassembler:AbortPending("pool_reset") end
    self.stopped = false
    self:DispatchFrame(frame)
    if not self:IsStopped() then
      self:EnterBurstDrain(true)
    end
    return
  end

  -- Same generation (/reload or alt relog): preserve db.nextSlot and burst-drain.
  if db.lastFrameTs and (self:Epoch() - db.lastFrameTs) <= self.STALE
    and db.lastAppState and db.lastAppState ~= "checking" and db.lastAppState ~= "restart" and db.lastAppState ~= "reload-pool"
  then
    self.lastFrameTs = db.lastFrameTs
    self.hasFreshFrame = db.lastAppState ~= "closed"
    self:SetAppState(db.lastAppState, db.lastAppDetail)
  end
  if (db.nextSlot or 1) > self.POOL_SIZE then
    self:TriggerExhausted()
    return
  end
  self:EnterBurstDrain(true)
end

function Live:RunSlot1StartupProbe(initToken)
  local db = ns.db
  local path1 = self:SlotPath(1)
  local function probe(attempt)
    if self.initToken ~= initToken or self:IsStopped() then return end
    self.reading = true
    self:ReadSlot(path1, function(res)
      self.reading = false
      if self.initToken ~= initToken or self:IsStopped() then return end
      if res and res.status == "ok" and res.frame then
        self:HandleSlot1ProbeFrame(res.frame)
        return
      end
      if res and res.status == "empty" then
        if attempt == 1 then
          self:After(self.SLOT1_PROBE_DELAY, function() probe(2) end)
          return
        end
        -- Slot 1 empty after 2 polls: pool was reset while WoW was closed.
        db.nextSlot = 1
        db.poolGen = nil
        db.lastFrameTs = nil
        db.lastAppState = nil
        db.lastAppDetail = nil
        db.reassemblerPending = nil
        if self.reassembler then self.reassembler:AbortPending("pool_reset") end
        self.stopped = false
        self:TransitionToSteady()
        self:FlushDrainCallbacks()
        return
      end
      -- Corrupt Slot 1: log diagnostic and proceed with existing cursor.
      self.lastError = (res and res.err) or "slot1_error"
      if (db.nextSlot or 1) > self.POOL_SIZE then
        self:TriggerExhausted()
      else
        self:EnterBurstDrain(true)
      end
    end)
  end
  self:After(0, function() probe(1) end)
end

function Live:Init()
  local db = ns.db
  db.nextSlot = db.nextSlot or 1
  db.overflowGen = self:OverflowGen()
  self.initToken = (self.initToken or 0) + 1
  local initToken = self.initToken

  self:CancelTimer()
  self.stopped = false
  self.reading = false
  self.burstEmpty = 0
  self.pollState = "BACKGROUND_IDLE"
  self.loginAt = self:Now()
  self.lastFrameTs = nil
  self.hasFreshFrame = false
  self.sentAt = nil
  self.ackAt = nil
  self.lastActivityAt = nil
  self.lastError = nil
  self.poisonedSlots = 0
  self.drainCallbacks = {}
  self.sweep = nil
  self.app = { state = "checking", detail = nil, provider = nil, version = nil, tier = nil }
  self.effort = normalizeEffort(db.effort)
  db.effort = self.effort
  if ns.DownlinkCodec and ns.DownlinkCodec.NewReassembler then
    self.reassembler = ns.DownlinkCodec.NewReassembler({ now = function() return self:Now() end })
    if db.nextSlot > 1 and db.reassemblerPending then
      self.reassembler:ImportPending(db.reassemblerPending)
    end
  end

  local function beginPolling()
    self:After(self.LOGIN_GRACE, function()
      if self.initToken == initToken then self:EvaluateLiveness() end
    end)

    if db.nextSlot > 1 then
      self:RunSlot1StartupProbe(initToken)
    else
      self:EnterBurstDrain(true)
    end
  end

  local function probeStartupSentinel(attempt)
    if self.initToken ~= initToken then return end
    local sentinelOk = self:ProbeSentinel(db.overflowGen)
    if not sentinelOk and db.overflowGen >= 2 then
      sentinelOk = self:ProbeSentinel(0)
      if sentinelOk then
        -- WoW was restarted and resetPool() removed slots/g<k>/: fall back to primary pool.
        db.overflowGen = 0
        db.nextSlot = 1
        db.poolGen = nil
        db.lastFrameTs = nil
        db.lastAppState = nil
        db.lastAppDetail = nil
        db.reassemblerPending = nil
        if self.reassembler then self.reassembler:AbortPending("pool_reset") end
      end
    end
    if sentinelOk then
      beginPolling()
      return
    end
    -- On a fresh Wow.exe launch, FontString:SetFont() loads cold sentinel.ttf
    -- asynchronously (~0.2-0.3 s): retry before declaring "restart" required.
    if attempt < (self.SENTINEL_MAX_ATTEMPTS or 3) then
      self:After(self.SENTINEL_RETRY_DELAY or 0.35, function()
        probeStartupSentinel(attempt + 1)
      end)
      return
    end
    self.stopped = true
    self:SetAppState("restart", nil)
  end

  probeStartupSentinel(1)
end

-- Downlink Cursor carried on every Uplink request.
function Live:RequestFields()
  local db = ns.db
  return {
    gen = db and db.poolGen or nil,
    overflowGen = self:OverflowGen(),
    nextSlot = (db and db.nextSlot) or 1,
  }
end

function Live:OnSent()
  if self:IsStopped() then return end
  self.sentAt = self:Now()
  if self.pollState ~= "BURST_DRAIN" then
    self.pollState = "AWAITING_ACK"
    if not self.reading then
      self:Schedule(self.CADENCE_FIRST_ACK)
    end
  end
end

function Live:OnAck()
  if self:IsStopped() then return end
  self.ackAt = self:Now()
  self.lastActivityAt = self.ackAt
  if self.pollState == "AWAITING_ACK" then
    self:TransitionToSteady()
  end
end

function Live:OnProgress()
  if self:IsStopped() then return end
  self.lastActivityAt = self:Now()
  if self.pollState == "AWAITING_ACK" then
    self:TransitionToSteady()
  end
end

function Live:OnCancelSent()
  if self:IsStopped() then return end
  self.sentAt = self:Now()
  if self.pollState ~= "BURST_DRAIN" then
    self.pollState = "AWAITING_ACK"
    if not self.reading then
      self:Schedule(self.CADENCE_AWAITING_ACK)
    end
  end
end

function Live:OnAnswer()
  if self:IsStopped() then return end
  if self.pollState ~= "BURST_DRAIN" then
    self:TransitionToSteady()
  end
end

function Live:OnWindowShow()
  if self:IsStopped() then return end
  self:PollNow()
end

function Live:OnWindowHide()
  if self.pollState == "WINDOW_OPEN_IDLE" then
    self:TransitionToSteady()
  end
end

-- On-demand 1-empty-poll drain (used by /ai inbox, UI:OnShow, and Proactive:AppReady).
function Live:PollNow(cb)
  if cb then
    self.drainCallbacks = self.drainCallbacks or {}
    self.drainCallbacks[#self.drainCallbacks + 1] = cb
  end
  if self:IsStopped() then
    self:FlushDrainCallbacks()
    return
  end
  self:EnterBurstDrain(true)
end

function Live:Status()
  local L = ns.L
  local db = ns.db or {}
  local companion = self.companionVersion
  local cmp = Live.CompareVersions(companion, ns.ADDON_VERSION)
  local version = ns.ADDON_VERSION .. " · " .. string.format(L.STATUS_COMPANION, companion or "-")
    .. ((cmp and cmp ~= 0) and L.STATUS_VERSION_MISMATCH or "")
  local og = self:OverflowGen()
  local genStr = tostring(db.poolGen or "-") .. (og >= 2 and ("/g" .. og) or "")
  local s = string.format(
    L.STATUS_BASE,
    version,
    self:AppState(),
    db.nextSlot or 1,
    self.POOL_SIZE,
    genStr,
    self:FontStringCount()
  )
  local p = ns.Personas:Current()
  s = s .. string.format(L.STATUS_ASSISTANT, p.name, ns.Personas.PortraitName(p))
  local channel = ns.Uplink.lastChannel
  channel = channel == "voice" and L.CHANNEL_VOICE or channel == "strip" and L.CHANNEL_STRIP or "-"
  s = s .. string.format(L.STATUS_CHANNEL, channel,
    ns.Voice:Find() and L.INSTALLED or L.NOT_INSTALLED)
  local enc = ns.Core.lastEncode
  if enc then
    s = s .. (enc.failed and (L.STATUS_PREP_FAILED .. enc.failed)
      or string.format(L.STATUS_PREP,
        enc.level, enc.bytes, tostring(enc.collectMs), tostring(enc.encodeMs), tostring(enc.frames)))
  end
  local ok, w, h = pcall(GetPhysicalScreenSize)
  if ok and w then s = s .. string.format(L.STATUS_SCREEN, w, h) end
  local last = ns.Uplink.last
  if last then
    s = s .. string.format(L.STATUS_BURST, last.bytes, last.beats, last.burstId)
  end
  return s
end
