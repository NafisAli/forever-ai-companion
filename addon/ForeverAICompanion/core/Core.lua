local ADDON, ns = ...
local L = ns.L

local Core = {}
ns.Core = Core

local HISTORY_TURNS_SENT = 6      -- earlier Q&A of the same chat sent along
local HISTORY_ANSWER_CHARS = 600
local PENDING_TIMEOUT = 150       -- seconds (silent non-ACP / unacked fallback)
local ACP_INACTIVITY_TIMEOUT = 90 -- seconds after ack/progress on active ACP turns
local CANCEL_FALLBACK_TIMEOUT = 8 -- seconds before Stop locally unlocks

Core.PENDING_TIMEOUT = PENDING_TIMEOUT
Core.ACP_INACTIVITY_TIMEOUT = ACP_INACTIVITY_TIMEOUT
Core.CANCEL_FALLBACK_TIMEOUT = CANCEL_FALLBACK_TIMEOUT
Core.RETENTION_MODES = { sources = true, minimal = true, all = true }
Core.REPLY_LENGTHS = { short = true, balanced = true, detailed = true }

local function chat(msg)
  print("|cff2ee59dForever AI Next:|r " .. msg)
end

function Core:FindEntry(id)
  return ns.Chats:FindEntry(id)
end

function Core:ThoughtsEnabled()
  if ns.db and type(ns.db.prefs) == "table" and ns.db.prefs.thoughts == false then
    return false
  end
  return true
end

function Core:SetThoughtsEnabled(enabled)
  if not ns.db then return true end
  ns.db.prefs = ns.db.prefs or {}
  ns.db.prefs.thoughts = enabled and true or false
  return ns.db.prefs.thoughts
end

function Core:RetentionMode()
  local mode = ns.db and ns.db.retention
  if type(mode) == "string" and self.RETENTION_MODES[mode] then
    return mode
  end
  return "sources"
end

function Core:SetRetentionMode(mode)
  if not ns.db or not self.RETENTION_MODES[mode] then
    return self:RetentionMode()
  end
  ns.db.retention = mode
  return mode
end

function Core:ReplyLength()
  local len = ns.db and type(ns.db.prefs) == "table" and ns.db.prefs.replyLength
  if type(len) == "string" and self.REPLY_LENGTHS[len] then
    return len
  end
  return "balanced"
end

function Core:SetReplyLength(len)
  if not ns.db or not self.REPLY_LENGTHS[len] then
    return self:ReplyLength()
  end
  ns.db.prefs = ns.db.prefs or {}
  ns.db.prefs.replyLength = len
  return len
end

function Core:ApplyRetention(entry)
  if type(entry) ~= "table" then return end
  entry.cue = nil
  entry.cueArg = nil
  entry.cancelling = nil
  entry.cancelRequestedAt = nil
  entry.burstId = nil -- the burst is over: no need to keep its id in SavedVariables
  local mode = self:RetentionMode()
  if mode == "minimal" then
    entry.sources = nil
    entry.thought = nil
  elseif mode == "sources" then
    entry.thought = nil
  end
end

-- Truncates to at most maxChars UTF-8 characters so multi-byte sequences
-- (like the trailing ellipsis) are never sliced mid-codepoint.
local function truncateUtf8Chars(s, maxChars)
  if type(s) ~= "string" or maxChars <= 0 then return "" end
  local len = #s
  local i = 1
  local chars = 0
  while i <= len do
    if chars >= maxChars then
      return s:sub(1, i - 1)
    end
    local b = s:byte(i)
    local step = 1
    if b >= 240 then
      step = 4
    elseif b >= 224 then
      step = 3
    elseif b >= 192 then
      step = 2
    end
    i = i + step
    chars = chars + 1
  end
  return s
end

local function mergeSources(entry, incoming)
  if type(incoming) ~= "table" or #incoming == 0 then return end
  entry.sources = entry.sources or {}
  local seen = {}
  for _, s in ipairs(entry.sources) do seen[s] = true end
  for _, s in ipairs(incoming) do
    if type(s) == "string" and s ~= "" and not seen[s] then
      seen[s] = true
      entry.sources[#entry.sources + 1] = s
    end
  end
end

-- A question sent through the invisible voice with no CONTROL(ack) after this
-- long is also sent through the strip, as the same question (same id): the app
-- answers it once, whichever copy it got. Once CONTROL(ack) arrives, fallback
-- is suppressed while the AI thinks. The voice is only given up for the session
-- when no answer comes back at all (PENDING_TIMEOUT).
local VOICE_TIMEOUT = 8

function Core:HasUnackedPending()
  local unacked = false
  ns.Chats:EachEntry(function(e)
    if e.status == "pending" and not e.acked then unacked = true end
  end)
  return unacked
end

function Core:HasCancellingPending()
  local cancelling = false
  ns.Chats:EachEntry(function(e)
    if e.status == "pending" and e.cancelling then cancelling = true end
  end)
  return cancelling
end

function Core:HasPending()
  local now = time()
  local any = false
  local resend
  local expired = {}
  local cancelTimedOut = {}
  ns.Chats:EachEntry(function(e, c)
    if e.status ~= "pending" then return end
    if e.cancelling and (now - (e.cancelRequestedAt or now)) >= CANCEL_FALLBACK_TIMEOUT then
      cancelTimedOut[#cancelTimedOut + 1] = { entry = e, owner = c }
      return
    end
    local isActiveAcp = (e.hasProgress == true) or (e.acked == true and e.isAcp == true)
    local timeout = isActiveAcp and ACP_INACTIVITY_TIMEOUT or PENDING_TIMEOUT
    local baseTs = isActiveAcp and (e.lastActivityAt or e.t or now) or (e.t or now)
    if now - baseTs > timeout then
      -- A tip nobody answered is not worth an error in the chat: it is removed.
      -- It does not give up the voice either: unlike the player's own
      -- questions, a tip never gets the strip as a second chance, so one lost
      -- tip says nothing about the voice (and giving it up can leave a Mac
      -- without Screen Recording with no answers until /reload).
      if e.proactive then
        expired[#expired + 1] = e.id
        return
      end
      e.status = "error"
      e.phase = "error"
      e.errCode = "timeout"
      e.answer = L.NO_ANSWER
      e.timedOut = true -- an answer that still arrives is shown (see ApplyReply)
      self:ApplyRetention(e)
      ns.Uplink:Release(e.id, "timeout")
      -- Sent through the voice and nothing came back, not even after the strip:
      -- the voice isn't working this session.
      if e.viaVoice then ns.Voice.broken = true end
      ns.UI:Refresh()
      return
    end
    any = true
    if e.viaVoice and not e.proactive and not e.resent and not e.acked and not e.cancelling and not resend and not self.working and now - (e.t or now) > VOICE_TIMEOUT then
      e.resent = true
      resend = { entry = e, question = e.shown or e.question, chatId = c.id }
    end
  end)
  for _, item in ipairs(cancelTimedOut) do
    local hasPartial = type(item.entry.partial) == "string" and item.entry.partial ~= ""
    self:FinishCancelled(item.entry, item.owner, hasPartial)
  end
  for _, id in ipairs(expired) do
    ns.Uplink:Release(id, "timeout")
    ns.Chats:RemoveEntry(id)
  end
  if #expired > 0 then ns.UI:Refresh() end
  if resend then
    C_Timer.After(0, function() Core:Ask(resend.question, nil, resend.chatId, resend.entry) end)
  end
  return any
end

-- Earlier answered turns of a chat (before the question being asked now).
function Core:RecentTurns(chatData, n)
  local turns = {}
  local messages = chatData and chatData.messages or {}
  for i = #messages, 1, -1 do
    local e = messages[i]
    if e.status == "done" then
      table.insert(turns, 1, { q = e.question, a = (e.answer or ""):sub(1, HISTORY_ANSWER_CHARS) })
      if #turns >= n then break end
    end
  end
  return turns
end

-- Sections that change on almost every question are always sent in full.
local ALWAYS_SEND = { localTime = true, serverTime = true, diagnostics = true }

-- Work allowed per frame while preparing a question, in milliseconds.
-- Spreading the work over several frames is what keeps the game from stuttering.
Core.BUDGET_MS = 4

local floor = math.floor
local function now()
  return debugprofilestop and debugprofilestop() or GetTime() * 1000
end

-- Pauses the preparation until the next frame once this frame's budget is used.
-- Only valid inside the preparation coroutine.
function Core.step()
  if now() > (Core.deadline or 0) then coroutine.yield() end
end

-- Copies of a list of tables without some keys (cached data is never modified).
local function without(list, keys, keep)
  if type(list) ~= "table" then return list end
  local out = {}
  for _, item in ipairs(list) do
    if type(item) == "table" then
      if not keep or keep(item) then
        local copy = {}
        for k, v in pairs(item) do copy[k] = v end
        for _, k in ipairs(keys) do copy[k] = nil end
        out[#out + 1] = copy
      end
    else
      out[#out + 1] = item
    end
  end
  return out
end

-- Successive reductions if a request does not fit. Each one replaces whole
-- sections with smaller copies.
-- Known recipes without the ones that no longer give skill, and without reagents.
local function slimRecipes(list)
  if type(list) ~= "table" then return list end
  local out = {}
  for _, p in ipairs(list) do
    local copy = {}
    for k, v in pairs(p) do copy[k] = v end
    copy.recipes = without(p.recipes, { "reagents" }, function(r) return r.difficulty ~= "grey" end)
    out[#out + 1] = copy
  end
  return out
end

-- Open windows with shorter lists: vendor and loot items without their stats,
-- and at most 25 vendor items / 30 trainer services.
local function slimScreen(screen)
  if type(screen) ~= "table" then return screen end
  local out = {}
  for k, v in pairs(screen) do out[k] = v end
  local function first(list, n)
    if type(list) ~= "table" then return list end
    local cut = {}
    for i = 1, math.min(#list, n) do cut[i] = list[i] end
    return cut
  end
  if type(screen.merchant) == "table" then
    local m = {}
    for k, v in pairs(screen.merchant) do m[k] = v end
    m.items = first(without(screen.merchant.items, { "stats", "effects" }), 25)
    out.merchant = m
  end
  if type(screen.trainer) == "table" then
    local t = {}
    for k, v in pairs(screen.trainer) do t[k] = v end
    t.services = first(screen.trainer.services, 30)
    out.trainer = t
  end
  out.loot = without(screen.loot, { "stats", "effects" })
  if type(screen.auction) == "table" then
    local a = {}
    for k, v in pairs(screen.auction) do a[k] = v end
    a.results = first(screen.auction.results, 15)
    a.myAuctions = first(screen.auction.myAuctions, 15)
    out.auction = a
  end
  if type(screen.flightMap) == "table" then
    out.flightMap = { from = screen.flightMap.from, destinations = without(screen.flightMap.destinations, { "stops" }) }
  end
  return out
end

local TRIMS = {
  function(ctx) ctx.bank = nil end,
  function(ctx) ctx.knownRecipes = slimRecipes(ctx.knownRecipes) end,
  function(ctx) ctx.screen = slimScreen(ctx.screen) end,
  function(ctx, req) req.history = nil end,
  function(ctx) ctx.quests = without(ctx.quests, { "rewardItems", "rewardChoices" }) end,
  function(ctx)
    ctx.inventory = without(ctx.inventory, { "stats", "effects" }, function(it) return it.quality ~= "poor" end)
  end,
  function(ctx)
    ctx.spells, ctx.currencies, ctx.reputations = nil, nil, nil
    ctx.actionBars, ctx.spellsNotOnBars, ctx.stable, ctx.auctionPrices = nil, nil, nil, nil
  end,
  function(ctx) ctx.quests = without(ctx.quests, { "goal", "nextStep" }) end,
  function(ctx)
    ctx.gear = without(ctx.gear, { "stats", "effects" })
    ctx.quests = without(ctx.quests, { "objectives" })
  end,
  function(ctx) ctx.knownRecipes = nil end,
  function(ctx) ctx.quests, ctx.professions, ctx.inventory = nil, nil, nil end,
}

-- Request JSON from sections that are (mostly) already encoded.
local function assemble(req, ctx, encoded, step)
  local keys = {}
  for k in pairs(ctx) do keys[#keys + 1] = k end
  table.sort(keys)
  local parts = {}
  for _, k in ipairs(keys) do
    parts[#parts + 1] = '"' .. k .. '":' .. (encoded[k] or ns.Json.Encode(ctx[k]))
    step()
  end
  local head = ns.Json.Encode(req) -- everything except the context
  return head:sub(1, -2) .. ',"context":{' .. table.concat(parts, ",") .. "}}"
end

-- Gathers the character data and turns it into the bytes to draw.
-- Only what changed is sent: sections whose hash the companion already
-- confirmed (it answered a request that carried them) go as { name = hash }
-- in `same`, and the companion fills them in from its cache.
-- maxBytes: size limit for channels without the screen's limits (voice).
-- extra: more context for this question only (e.g. the items linked in it).
function Core:BuildFrame(req, step, maxBytes, extra)
  local fits = maxBytes and function(len) return len <= maxBytes end
    or function(len) return ns.Uplink:Fits(len) end
  local t0 = now()
  local snap, meta, errors = ns.Collect:Gather(step)
  for k, v in pairs(extra or {}) do snap[k] = v end
  local t1 = now()
  local acked = self:CharData().acked or {}
  local ctx, encoded, hashes, same = {}, {}, {}, {}
  for k, v in pairs(snap) do
    local m = meta[k]
    if m and not ALWAYS_SEND[k] and acked[k] == m.hash then
      same[k] = m.hash
    else
      ctx[k] = v
      if m then encoded[k], hashes[k] = m.json, m.hash end
    end
  end
  if next(errors) then ctx.diagnostics = errors end
  req.hashes, req.same = hashes, same

  local frame, json
  for level = 0, #TRIMS do
    if level > 0 then
      local before = {}
      for k, v in pairs(ctx) do before[k] = v end
      TRIMS[level](ctx, req)
      -- Trimmed sections are re-encoded and not cached by the companion.
      for k, v in pairs(before) do
        if ctx[k] ~= v then encoded[k], hashes[k] = nil, nil end
      end
    end
    json = assemble(req, ctx, encoded, step)
    frame = ns.Uplink.Frame(json, step)
    if fits(#frame) then
      self.lastEncode = {
        level = level, bytes = #frame, json = #json,
        collectMs = floor(t1 - t0), encodeMs = floor(now() - t1),
      }
      return frame
    end
    step()
  end
  self.lastEncode = { failed = string.format(L.FRAME_TOO_BIG, #frame, #json) }
  return nil, self.lastEncode.failed
end


-- Per-character data remembered between sessions. Until the character key
-- is known, a scratch table that is not saved.
function Core:CharData()
  if not ns.db then return nil end
  local key = ns.CharKey.Current()
  if not key then return {} end
  ns.db.chars = ns.db.chars or {}
  ns.db.chars[key] = ns.db.chars[key] or {}
  return ns.db.chars[key]
end

function Core:RememberBank()
  local items = ns.Collect.ContainerItems(ns.Collect.BankBags(), false)
  if items and #items > 0 then
    self:CharData().bank = { seenAt = date("%Y-%m-%d %H:%M"), items = items }
  end
end

function Core:RememberFlightPaths()
  local data = self:CharData()
  data.flightPaths = data.flightPaths or {}
  if C_TaxiMap and C_TaxiMap.GetAllTaxiNodes then
    local mapID = (GetTaxiMapID and GetTaxiMapID()) or (C_Map and C_Map.GetBestMapForUnit("player"))
    local unreachable = Enum and Enum.FlightPathState and Enum.FlightPathState.Unreachable
    for _, node in ipairs(C_TaxiMap.GetAllTaxiNodes(mapID) or {}) do
      if node.name and node.state ~= unreachable then data.flightPaths[node.name] = true end
    end
  elseif NumTaxiNodes and TaxiNodeName then
    for i = 1, NumTaxiNodes() do
      if TaxiNodeGetType(i) ~= "NONE" then data.flightPaths[TaxiNodeName(i)] = true end
    end
  end
end

-- The open profession window's recipes, remembered per character and
-- profession (the game only lists them while the window is open).
-- kind: "craft" for the classic enchanting-style window.
function Core:RememberRecipes(kind)
  local p = ns.Collect:Recipes(kind)
  if not p or not p.profession or #p.recipes == 0 then return end
  p.seenAt = date("%Y-%m-%d %H:%M")
  local data = self:CharData()
  data.recipes = data.recipes or {}
  data.recipes[p.profession] = p
end

-- What Beast Training teaches and the pet already knows, remembered (the
-- game only lists it while the window is open).
function Core:RememberBeastTraining(kind)
  local b = ns.Collect:BeastTraining(kind)
  if not b then return false end
  b.seenAt = date("%Y-%m-%d %H:%M")
  self:CharData().beastTraining = b
  return true
end

-- Auction prices seen, per realm and faction (each has its own auction house):
-- itemId -> { name, unit = cheapest buyout per item in copper, seenAt }.
local MAX_PRICES = 1000
function Core:Prices()
  if not ns.db then return nil end
  local key = (GetRealmName and GetRealmName() or "?") .. "-" .. (UnitFactionGroup and UnitFactionGroup("player") or "?")
  ns.db.prices = ns.db.prices or {}
  ns.db.prices[key] = ns.db.prices[key] or {}
  return ns.db.prices[key]
end

function Core:RememberPrices()
  local prices = self:Prices()
  if not prices then return end
  local seenAt = date("%Y-%m-%d %H:%M")
  for _, p in ipairs(ns.Collect:AuctionPrices() or {}) do
    if p.itemId and p.unit and p.unit > 0 and p.name then
      prices[p.itemId] = { name = p.name, unit = math.floor(p.unit), seenAt = seenAt }
    end
  end
  -- Keep the most recent ones.
  local ids = {}
  for id in pairs(prices) do ids[#ids + 1] = id end
  if #ids > MAX_PRICES then
    table.sort(ids, function(a, b) return prices[a].seenAt > prices[b].seenAt end)
    for i = MAX_PRICES + 1, #ids do prices[ids[i]] = nil end
  end
end

function Core:RememberStable()
  local pets = ns.Collect:StablePets()
  if pets then self:CharData().stable = { seenAt = date("%Y-%m-%d %H:%M"), pets = pets } end
end

function Core:RememberTurnIn(questID)
  local title = C_QuestLog and C_QuestLog.GetTitleForQuestID and C_QuestLog.GetTitleForQuestID(questID)
  if not title then return end
  local data = self:CharData()
  data.turnedIn = data.turnedIn or {}
  table.insert(data.turnedIn, 1, title)
  while #data.turnedIn > 10 do table.remove(data.turnedIn) end
end

-- `extra`: additional request fields (used by the channel probe).
-- `chatId`: chat the question belongs to (default: the open one).
-- Returns the request id, or nil when nothing was sent.
-- again: a question already asked (its chat entry), sent once more through
-- the strip with the same id (see VOICE_TIMEOUT).
-- opts.silent: a proactive tip (see Proactive.lua): the window stays closed,
-- the question starts its own chat with no history, and nothing is said in
-- the window's status line.
function Core:Ask(question, extra, chatId, again, opts)
  local silent = opts and opts.silent
  -- Items (and spells, quests...) linked with shift-click go along with their
  -- full description; the question itself keeps just their "[Name]".
  local linked = ns.Collect:Links(question)
  local shown = linked and strtrim(question) or nil -- with the links, for the chat bubble
  question = strtrim(ns.Collect.Clean(question or "") or "")
  if question == "" then return end
  -- Asking in combat is allowed: the window then warns the player to keep an
  -- eye on the game (see Combat.lua).
  if not silent then ns.UI:Show() end
  if self.working or ns.Uplink.busy then
    if not silent then ns.UI:SetStatus(L.WAIT_PREVIOUS) end
    return
  end
  -- A tip drawn on screen (or waiting for its answer) gives way to the player.
  if not silent then ns.Uplink:PreemptBackground() end
  local function status(msg)
    if not silent then ns.UI:SetStatus(msg) end
  end

  -- Asking before choosing an assistant: keep the one of the character's faction.
  if not silent then
    if not ns.Personas:Chosen() then ns.Personas:Set(ns.Personas:Suggested().id) end
    ns.UI.choosing = false
  end

  -- The question belongs to the open chat (or to the given one, for resends).
  -- A tip only goes by the invisible voice, never the strip on screen.
  if silent and not ns.Voice:Available() then return end
  local chatData = ns.Chats:Get(chatId) or (silent and ns.Chats:FieldNotes(nil, true)) or (not silent and ns.Chats:Current())
  if not chatData then return end -- a tip before the character key is known
  local charKey = ns.CharKey.Current() or ns.CharKey.Legacy()
  local id = again and again.id or string.format("%d%04d", time(), math.random(0, 9999))
  local req = {
    v = 2,
    id = id,
    question = question,
    downlink = ns.Live:RequestFields(),
    charKey = charKey,
    legacyCharKey = ns.CharKey.ClaimedLegacy(ns.db, charKey), -- the companion moves its data from it
    assistant = ns.Personas:Current().id,
    lang = L.code,                  -- the app writes its error messages in this language
    history = silent and {} or self:RecentTurns(chatData, HISTORY_TURNS_SENT),
    prefs = {
      thoughts = self:ThoughtsEnabled(),
      replyLength = self:ReplyLength(),
      retention = self:RetentionMode(),
    },
  }
  for k, v in pairs(extra or {}) do req[k] = v end

  local entry = again or {
    id = id,
    question = question,
    shown = shown,
    status = "pending",
    phase = "sending",
    pseq = 0,
    t = time(),
    proactive = silent and req.proactive or nil,
    milestone = silent and ((opts and opts.milestone) or (ns.Chats and ns.Chats.MilestoneHeader and ns.Chats.MilestoneHeader({ question = question, proactive = req.proactive }))) or nil,
  }
  if again then
    entry.phase = "sending"
  else
    ns.Chats:AddMessage(chatData, entry)
  end
  req.chat = { id = chatData.id, title = chatData.title }

  local function fail(msg, errCode)
    Core.working = false
    ns.Uplink:CancelPrepare()
    if entry.cancelling then
      -- Stop released the burst while it was being prepared: the cancel is on its
      -- way and the entry ends as cancelled, not as a preparation error.
      status("")
      ns.UI:Refresh()
      return
    end
    entry.status = "error"
    entry.phase = "error"
    if errCode then entry.errCode = errCode end
    entry.answer = msg
    status("")
    -- A tip that could not be prepared is dropped, not shown as an error.
    if entry.proactive then ns.Chats:RemoveEntry(entry.id) end
    ns.UI:Refresh()
  end

  ns.UI:Refresh()
  status(L.PREPARING)
  self.working = true

  -- The preparation runs a few milliseconds per frame (see Core.step).
  -- Invisible voice channel when available; otherwise the strip on screen.
  local context = linked and { linkedItems = linked } or nil
  local co = coroutine.create(function()
    if not again and ns.Voice:Available() then
      local frame = Core:BuildFrame(req, Core.step, ns.Voice.MAX_FRAME_BYTES, context)
      if frame and ns.Voice:Send(frame, req.id, Core.step) then
        Core.lastChannel = "voice"
        return true, "voice"
      end
    end
    if silent then return false, "no voice" end
    Core.lastChannel = "strip"
    local frame, why = Core:BuildFrame(req, Core.step, nil, context)
    if not frame then return false, why end
    return ns.Uplink:Prepare(frame, Core.step, {
      id = id,
      -- The companion never confirmed the burst (ADR-0017): fail like CONTROL(failed).
      onFail = function() Core:FailUnreadable(id) end,
    })
  end)
  self.driver = self.driver or CreateFrame("Frame")
  local frames = 0
  self.driver:SetScript("OnUpdate", function(f)
    frames = frames + 1
    Core.deadline = now() + Core.BUDGET_MS
    local resumed, ok, err = coroutine.resume(co)
    if coroutine.status(co) ~= "dead" then return end
    f:SetScript("OnUpdate", nil)
    if not resumed then
      fail(string.format(L.PREP_ERROR, tostring(ok)))
      return
    end
    if not ok then
      local why = tostring(err)
      local errCode = (why == L.DOESNT_FIT or why:find("bytes")) and "too_big" or (why == L.SEND_IN_PROGRESS and "busy_sending" or nil)
      fail(string.format(L.PREP_FAILED, why), errCode)
      return
    end
    if Core.lastEncode then Core.lastEncode.frames = frames end
    entry.sent = req.hashes
    if err == "voice" then
      entry.viaVoice = true
      Core.working = false
      status(string.format(L.SENT_TO, ns.Personas:Current().name))
      ns.Live:OnSent()
      return
    end
    entry.burstId = ns.Uplink.last.burstId -- CONTROL(failed) names the burst (see ApplyControl)
    status(string.format(L.SENDING, ns.Uplink.last.bytes / 1024))
    ns.Uplink:Reveal(function(ok)
      Core.working = false
      if not ok then
        status("") -- stopped or aborted: whoever did it says what happened
        return
      end
      status(string.format(L.SENT_TO, ns.Personas:Current().name))
      ns.Live:OnSent()
    end)
  end)
  return id
end


function Core:OnAck(id, ctrl)
  if not id then return end
  ns.Uplink:Release(id, "ack") -- the companion has the burst: no more replays, the lock is free
  local entry = self:FindEntry(id)
  if entry and entry.status == "pending" then
    entry.acked = true
    entry.lastActivityAt = time()
    local hasPartial = type(entry.partial) == "string" and entry.partial ~= ""
    entry.phase = entry.cancelling and "cancelling" or (hasPartial and "streaming" or "queued")
    if type(ctrl) == "table" then
      if type(ctrl.ctx) == "table" then
        local ctxCopy = {}
        for _, cat in ipairs(ctrl.ctx) do
          if type(cat) == "string" and cat ~= "" then ctxCopy[#ctxCopy + 1] = cat end
        end
        entry.ctx = ctxCopy
      end
      if ctrl.delta ~= nil then entry.delta = ctrl.delta and true or false end
      if ctrl.acp ~= nil then entry.isAcp = ctrl.acp and true or false end
    end
    if entry.viaVoice then ns.Voice.broken = nil end
  end
  if ns.Live and ns.Live.OnAck then ns.Live:OnAck(id) end
  if ns.UI and ns.UI.RefreshStatusBar then ns.UI:RefreshStatusBar() end
end

function Core:ApplyProgress(ctrl)
  if type(ctrl) ~= "table" or not ctrl.id then return false end
  local entry = self:FindEntry(ctrl.id)
  if not entry or entry.status ~= "pending" then return false end

  local pseq = tonumber(ctrl.pseq)
  if not pseq or pseq <= (entry.pseq or 0) then return false end

  entry.pseq = pseq
  entry.acked = true
  ns.Uplink:Release(ctrl.id, "ack")
  entry.hasProgress = true
  entry.isAcp = true
  entry.lastActivityAt = time()
  if entry.viaVoice then ns.Voice.broken = nil end

  mergeSources(entry, ctrl.sources)

  if type(ctrl.replace) == "string" then
    entry.partial = ctrl.replace
  elseif type(ctrl.delta) == "string" then
    entry.partial = (entry.partial or "") .. ctrl.delta
  end

  if type(entry.partial) == "string" and entry.partial ~= "" then
    -- Hide active cue once streamed reply text begins appearing (ADR-0012).
    entry.cue = nil
    entry.cueArg = nil
    entry.phase = entry.cancelling and "cancelling" or "streaming"
  else
    if type(ctrl.cue) == "string" and ctrl.cue ~= "" then
      entry.cue = ctrl.cue
      entry.cueArg = (type(ctrl.arg) == "string" and ctrl.arg ~= "") and truncateUtf8Chars(ctrl.arg, 48) or nil
    end
    entry.phase = entry.cancelling and "cancelling" or (entry.cue == "streaming" and "streaming" or "working")
  end

  if self:ThoughtsEnabled() and type(ctrl.thought) == "string" and ctrl.thought ~= "" then
    entry.thought = truncateUtf8Chars(ctrl.thought, 160)
  end

  if ns.Live and ns.Live.OnProgress then ns.Live:OnProgress(ctrl.id) end
  if ns.UI and ns.UI.Refresh then ns.UI:Refresh() end
  if ns.Button and ns.Button.Update then ns.Button:Update() end
  return true
end

function Core:FinishCancelled(entry, owner, hadPartialHint)
  if type(entry) ~= "table" or entry.status ~= "pending" then return false end
  local hasPartial = type(entry.partial) == "string" and entry.partial ~= ""
  local copy = ns.Personas and ns.Personas.CancelledCopy and ns.Personas:CancelledCopy(hasPartial) or L.CANCELLED
  if hasPartial then
    entry.answer = entry.partial
    entry.cancelFooter = copy
  else
    entry.answer = copy
    entry.cancelFooter = nil
  end
  entry.partial = nil
  entry.status = "cancelled"
  entry.phase = "cancelled"
  entry.cancelled = true
  self:ApplyRetention(entry)
  ns.Uplink:Release(entry.id, "cancelled")
  if owner then owner.updated = time() end
  if ns.Live and ns.Live.OnAnswer then ns.Live:OnAnswer() end
  if ns.UI and ns.UI.SetStatus then ns.UI:SetStatus("") end
  if ns.UI and ns.UI.Refresh then ns.UI:Refresh() end
  if ns.Button and ns.Button.Update then ns.Button:Update() end
  return true
end

-- A question the companion could not read: the same entry error whether it
-- told us (CONTROL(failed)) or we gave up waiting for it.
local function failEntry(self, e, errCode, message)
  e.status = "error"
  e.phase = "error"
  e.errCode = (type(errCode) == "string" and errCode ~= "") and errCode or "unreadable"
  e.errDetail = message
  e.answer = (message or L.READ_FAILED) .. " " .. L.TRY_AGAIN
  self:ApplyRetention(e)
  ns.Uplink:Release(e.id, "failed")
end

-- Fail fast (ADR-0017): no ack, retransmit or failed after the blind replay.
-- Unlike CONTROL(failed) the answer may still be on its way: ApplyReply shows
-- it if it comes (same healing as a timeout, ADR-0009).
function Core:FailUnreadable(id)
  local e = self:FindEntry(id)
  if not e or e.status ~= "pending" then return false end
  failEntry(self, e, "unreadable")
  e.timedOut = true
  ns.Live:OnAnswer()
  ns.UI:SetStatus("")
  ns.UI:Refresh()
  if ns.Button then ns.Button:Update() end
  return true
end

function Core:CancelPending(id)
  local entry, owner
  if id then
    entry, owner = self:FindEntry(id)
  else
    local current = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)
    for i = #(current and current.messages or {}), 1, -1 do
      local m = current.messages[i]
      if m.status == "pending" then entry, owner = m, current break end
    end
  end
  if not entry or entry.status ~= "pending" then return false end

  if not entry.cancelling then
    entry.cancelling = true
    entry.phase = "cancelling"
    entry.cancelRequestedAt = time()
    -- Stop never waits for the send lock: let go of the question's burst first,
    -- then the cancel goes out.
    ns.Uplink:Release(entry.id, "cancelled")
    if ns.Uplink and ns.Uplink.SendCancel then
      ns.Uplink:SendCancel(entry.id, owner and owner.id, { both = not entry.acked })
    end
    if ns.Live and ns.Live.OnCancelSent then ns.Live:OnCancelSent() end

    local targetId = entry.id
    local function scheduleFallback(delay, fn)
      if ns.Live and ns.Live.After then
        ns.Live:After(delay, fn)
      elseif C_Timer and C_Timer.After then
        C_Timer.After(delay, fn)
      end
    end
    scheduleFallback(CANCEL_FALLBACK_TIMEOUT, function()
      local cur, curOwner = Core:FindEntry(targetId)
      if cur and cur.status == "pending" and cur.cancelling then
        local hasPartial = type(cur.partial) == "string" and cur.partial ~= ""
        Core:FinishCancelled(cur, curOwner, hasPartial)
      end
    end)

    if ns.UI and ns.UI.Refresh then ns.UI:Refresh() end
  end
  return true
end

local function applyResync(data, resync)
  local ts = tonumber(resync)
  if ts and ts > (data.resyncSeen or 0) then
    data.resyncSeen = ts
    data.acked = nil
  end
end

function Core:ApplyReply(reply)
  if type(reply) ~= "table" then return end
  ns.Uplink:Release(reply.id, "reply") -- an answer is the best ack there is
  local data = self:CharData()
  if reply.resync then applyResync(data, reply.resync) end

  local entry, owner = self:FindEntry(reply.id)
  -- Pending, or given up waiting: an answer that arrives late is still shown.
  if not entry or (entry.status ~= "pending" and not entry.timedOut) then
    return
  end

  entry.timedOut = nil
  entry.acked = true
  entry.partial = nil
  entry.cue = nil
  entry.cueArg = nil
  entry.cancelling = nil
  entry.cancelRequestedAt = nil
  -- It came back: the app got the question, so the voice works after all.
  if entry.viaVoice then ns.Voice.broken = nil end
  entry.status = reply.ok and "done" or "error"
  entry.phase = entry.status
  entry.answer = reply.text ~= nil and reply.text or reply.answer
  if reply.ok then
    entry.errCode = nil
    entry.errDetail = nil
  else
    if type(reply.errCode) == "string" and reply.errCode ~= "" then entry.errCode = reply.errCode end
    if type(reply.detail) == "string" and reply.detail ~= "" then entry.errDetail = reply.detail end
  end
  mergeSources(entry, reply.sources)
  self:ApplyRetention(entry)
  -- Tokens the answer used (read, of which cached, written), if the AI said.
  if type(reply.tokens) == "table" then
    entry.tokens = {
      i = tonumber(reply.tokens.i) or 0,
      c = tonumber(reply.tokens.c) or 0,
      o = tonumber(reply.tokens.o) or 0,
    }
  end

  -- The companion has now cached these sections: next time, skip them.
  data.acked = data.acked or {}
  for k, h in pairs(entry.sent or {}) do data.acked[k] = h end
  entry.sent = nil

  if entry.proactive and (reply.skipped or not reply.ok) then
    -- The app turned the tip down or the AI failed: nothing to show.
    ns.Chats:RemoveEntry(entry.id)
    ns.Live:OnAnswer()
    ns.UI:Refresh()
  else
    -- Chats with news the player is not looking at: mark and notify.
    owner.updated = time()
    local notify = nil
    if owner.id ~= ns.db.currentChat or not ns.UI:IsShown() then
      owner.unread = true
      notify = { entry = entry, chat = owner }
    end
    ns.Live:OnAnswer()
    ns.UI:SetStatus("")
    ns.UI:Refresh()
    if ns.Button then ns.Button:Update() end
    if notify and ns.Notify then
      ns.Notify:Show(notify.entry, notify.chat)
    elseif ns.Button and ns.Button.Celebrate then
      ns.Button:Celebrate() -- answer in the open chat: no card, just the hop
    end
  end

  -- The channel test waits for the app's answer before it starts.
  if ns.Probe and ns.Probe.OnAnswer then
    ns.Probe:OnAnswer(reply.id, reply.ok and true or false)
  end
end

function Core:ApplyControl(ctrl)
  if type(ctrl) ~= "table" then return false end
  local data = self:CharData()
  if ctrl.resync then applyResync(data, ctrl.resync) end

  if ctrl.kind == "ack" then
    if ctrl.id then self:OnAck(ctrl.id, ctrl) end
    return true
  elseif ctrl.kind == "progress" then
    return self:ApplyProgress(ctrl)
  elseif ctrl.kind == "cancelled" then
    if ctrl.id then
      ns.Uplink:Release(ctrl.id, "cancelled")
      local entry, owner = self:FindEntry(ctrl.id)
      if entry and entry.status == "pending" then
        return self:FinishCancelled(entry, owner, ctrl.hadPartial)
      end
    end
    return false
  elseif ctrl.kind == "failed" then
    -- The companion saw our burst but could not read it.
    local failed = 0
    local burstId = tonumber(ctrl.burstId)
    if burstId then
      -- A multi-Beat burst names itself: only the entry sent as that burst
      -- fails. A stale or background failure never fails an unrelated entry.
      ns.Chats:EachEntry(function(e)
        if e.status == "pending" and e.burstId == burstId then
          failEntry(self, e, ctrl.errCode, ctrl.message)
          failed = failed + 1
        end
      end)
      ns.Uplink:ReleaseBurst(burstId, "failed")
    else
      -- Unacknowledged pending questions sent shortly before it fail.
      local failedAt = tonumber(ctrl.failedAt)
      if failedAt then
        ns.Chats:EachEntry(function(e)
          -- (A question that only went through the voice was never drawn: not its failure.)
          local drawn = not e.viaVoice or e.burstId ~= nil
          if e.status == "pending" and not e.acked and drawn and e.t and e.t <= failedAt and e.t >= failedAt - 300 then
            failEntry(self, e, ctrl.errCode, ctrl.message)
            failed = failed + 1
          end
        end)
      end
    end
    if failed > 0 then
      ns.Live:OnAnswer()
      ns.UI:SetStatus("")
      ns.UI:Refresh()
      if ns.Button then ns.Button:Update() end
    end
  end
end

-- The character key is known (see CharKey.lua): data saved under the old
-- key moves to it, then the chats that belong to this character show.
function Core:OnCharacterKey(key)
  if not ns.db then return end
  ns.CharKey.Migrate(ns.db, key, ns.CharKey.Legacy())
  ns.Chats:InitCharacter()
  if ns.UI and ns.UI.Refresh then pcall(ns.UI.Refresh, ns.UI) end
  if ns.Button and ns.Button.Update then pcall(ns.Button.Update, ns.Button) end
end

-- Events ------------------------------------------------------------------

local events = CreateFrame("Frame")
for _, e in ipairs({ "ADDON_LOADED", "PLAYER_LOGIN", "PLAYER_LOGOUT", "BANKFRAME_OPENED", "BANKFRAME_CLOSED",
                     "PLAYERBANKSLOTS_CHANGED", "TAXIMAP_OPENED", "QUEST_TURNED_IN",
                     "TRADE_SKILL_SHOW", "TRADE_SKILL_UPDATE", "TRADE_SKILL_LIST_UPDATE",
                     "CRAFT_SHOW", "CRAFT_UPDATE", "TRAINER_SHOW", "TRAINER_UPDATE",
                     "PET_STABLE_SHOW", "PET_STABLE_UPDATE",
                     "AUCTION_HOUSE_BROWSE_RESULTS_UPDATED", "AUCTION_HOUSE_BROWSE_RESULTS_ADDED",
                     "COMMODITY_SEARCH_RESULTS_UPDATED", "ITEM_SEARCH_RESULTS_UPDATED",
                     "AUCTION_ITEM_LIST_UPDATE" }) do
  pcall(events.RegisterEvent, events, e)
end

-- Profession windows fire their update events in bursts: read once it settles.
-- "trainer" is Beast Training (a trainer window in WoW Forever).
local RECIPE_EVENTS = {
  TRADE_SKILL_SHOW = "trade", TRADE_SKILL_UPDATE = "trade", TRADE_SKILL_LIST_UPDATE = "trade",
  CRAFT_SHOW = "craft", CRAFT_UPDATE = "craft", TRAINER_SHOW = "trainer", TRAINER_UPDATE = "trainer",
  -- Auction results on screen: remember their prices.
  AUCTION_HOUSE_BROWSE_RESULTS_UPDATED = "prices", AUCTION_HOUSE_BROWSE_RESULTS_ADDED = "prices",
  COMMODITY_SEARCH_RESULTS_UPDATED = "prices", ITEM_SEARCH_RESULTS_UPDATED = "prices",
  AUCTION_ITEM_LIST_UPDATE = "prices",
}
local recipesPending = {}
local function rememberRecipesSoon(kind)
  if recipesPending[kind] then return end
  recipesPending[kind] = true
  C_Timer.After(0.5, function()
    recipesPending[kind] = nil
    if kind == "prices" then
      pcall(Core.RememberPrices, Core)
    elseif kind == "trainer" then
      pcall(Core.RememberBeastTraining, Core)
    elseif kind == "craft" then
      -- A classic craft window is either enchanting or Beast Training.
      local ok, isBeast = pcall(Core.RememberBeastTraining, Core, "craft")
      if not (ok and isBeast) then pcall(Core.RememberRecipes, Core, kind) end
    else
      pcall(Core.RememberRecipes, Core, kind)
    end
  end)
end

events:SetScript("OnEvent", function(_, event, arg1)
  if event == "ADDON_LOADED" and arg1 == ADDON then
    ForeverAICompanionNext_DB = ForeverAICompanionNext_DB or {}
    ns.db = ForeverAICompanionNext_DB
    if ns.Theme then pcall(ns.Theme.Init, ns.Theme) end
    if ns.RuneHalo then pcall(ns.RuneHalo.Init, ns.RuneHalo) end -- heals saved moverX/moverY
    ns.Chats:Init()
    if ns.Proactive then ns.Proactive:EnsureSettings() end
  elseif event == "PLAYER_LOGIN" then
    ns.CharKey:WhenReady(function(key) Core:OnCharacterKey(key) end)
    if ns.Theme then pcall(ns.Theme.Init, ns.Theme) end
    ns.Uplink:Init()
    ns.Live:Init()
    if ns.Bubble then pcall(ns.Bubble.Init, ns.Bubble) end
    if ns.Button then pcall(ns.Button.Init, ns.Button) end
    if ns.Proactive then pcall(ns.Proactive.Init, ns.Proactive) end
    -- Build the strip's textures in the background once the login rush is over.
    C_Timer.After(5, function() pcall(ns.Uplink.Warmup, ns.Uplink) end)
  elseif event == "PLAYER_LOGOUT" then
    if ns.Live and ns.Live.SavePendingReassembly then pcall(ns.Live.SavePendingReassembly, ns.Live) end
  elseif not ns.db then
    return
  elseif event == "BANKFRAME_OPENED" or event == "BANKFRAME_CLOSED" or event == "PLAYERBANKSLOTS_CHANGED" then
    -- Bank contents are only readable while it is open: remember them.
    if event ~= "BANKFRAME_CLOSED" or not Core.bankSaved then pcall(Core.RememberBank, Core) end
    Core.bankSaved = event ~= "BANKFRAME_CLOSED" and true or nil
  elseif event == "TAXIMAP_OPENED" then
    pcall(Core.RememberFlightPaths, Core)
  elseif event == "QUEST_TURNED_IN" then
    pcall(Core.RememberTurnIn, Core, arg1)
  elseif RECIPE_EVENTS[event] then
    rememberRecipesSoon(RECIPE_EVENTS[event])
  elseif event == "PET_STABLE_SHOW" or event == "PET_STABLE_UPDATE" then
    pcall(Core.RememberStable, Core)
  end
end)

-- Slash commands -------------------------------------------------------------

-- Subcommands work in English and Spanish, whatever the game's language.
local COMMANDS = {
  new = "new", nuevo = "new",
  data = "data", datos = "data",
  inbox = "inbox", buzon = "inbox", ["buzón"] = "inbox",
  status = "status", estado = "status",
  probe = "probe", probar = "probe", ["probar-canales"] = "probe",
  ["test-voice"] = "voice", ["probar-voz"] = "voice",
  button = "button", boton = "button", ["botón"] = "button",
  sound = "sound", sonido = "sound",
  assistant = "assistant", asistente = "assistant",
  proactive = "proactive", proactivo = "proactive",
  theme = "theme", tema = "theme",
  hud = "hud",
  ["move-uplink"] = "moveuplink",
  ["reset-uplink"] = "resetuplink",
  help = "help", ayuda = "help",
}
Core.COMMANDS = COMMANDS

-- Every command works with both: /ai is the English one (artificial
-- intelligence, shown to English and German players) and /ia the Spanish one
-- (inteligencia artificial, shown to Spanish players). Never add a command or
-- a text that only works with one of them.
SLASH_FOREVERAICOMPANION1 = "/ia"
SLASH_FOREVERAICOMPANION2 = "/azia"
SLASH_FOREVERAICOMPANION3 = "/ai"
SlashCmdList.FOREVERAICOMPANION = function(msg)
  msg = strtrim(msg or "")
  local lower = msg:lower()
  local word, rest = lower:match("^(%S+)%s*(.-)$")
  local cmd = COMMANDS[word or ""]
  if lower == "" then
    ns.UI:Toggle()
  elseif cmd == "data" and rest == "" then
    ns.UI:ShowContext()
  elseif cmd == "inbox" and rest == "" then
    ns.Live:PollNow()
  elseif cmd == "status" and rest == "" then
    local statusLine = ns.Live:Status()
    if ns.Theme and ns.Theme.StatusSummary then
      statusLine = statusLine .. " · " .. ns.Theme:StatusSummary()
    end
    chat(statusLine)
  elseif cmd == "hud" and rest == "" then
    if ns.Window then
      if ns.Window:IsCollapsed() then ns.Window:Expand() else ns.Window:Collapse() end
    end
  elseif cmd == "theme" then
    if rest == "" then
      if ns.Theme then
        chat(string.format(L.THEME_STATUS, ns.Theme:WantMode(), ns.Theme.mode or "blizzard") .. " · " .. L.THEME_USAGE)
      end
    elseif ns.Theme and ns.Theme.MODES[rest] then
      local _, needsReload = ns.Theme:SetWantMode(rest)
      if ns.Window and ns.Window.RefreshStatusBar then ns.Window:RefreshStatusBar() end
      chat(string.format(L.THEME_STATUS, rest, ns.Theme.mode or "blizzard"))
      if needsReload then ns.Theme:PromptReload(rest) end
    else
      chat(L.THEME_USAGE)
    end
  elseif cmd == "moveuplink" and rest == "" then
    if ns.RuneHalo then
      local on, why = ns.RuneHalo:ToggleMoveMode()
      chat(why == "dui" and L.UPLINK_MOVE_DUI or (on and L.UPLINK_MOVE_ON or L.UPLINK_MOVE_OFF))
    end
  elseif cmd == "resetuplink" and rest == "" then
    if ns.RuneHalo then
      ns.RuneHalo:Reset()
      chat(L.UPLINK_RESET)
    end
  elseif cmd == "probe" and rest == "" then
    ns.Probe:Run()
  elseif cmd == "probe" and (rest == "links" or rest == "enlaces") then
    if ns.Probe and ns.Probe.RunLinks then
      local summary = ns.Probe:RunLinks()
      if type(summary) == "string" and summary ~= "" then chat(summary) end
    end
  elseif cmd == "voice" and rest == "" then
    ns.Voice:Diagnose()
  elseif cmd == "button" and rest == "" then
    ns.Button:Toggle()
  elseif cmd == "button" and rest == "reset" then
    ns.Button:Reset()
    chat(L.BUTTON_RESET)
  elseif cmd == "sound" and rest == "" then
    chat(ns.Notify:ToggleSound() and L.SOUND_ON or L.SOUND_OFF)
  elseif cmd == "new" and rest == "" then
    ns.Chats:New()
    ns.UI:Show()
    ns.UI:Refresh()
  elseif cmd == "assistant" and rest == "" then
    ns.UI:ShowChooser()
  elseif cmd == "assistant" and (rest == "fizzi" or rest == "rizzik") then
    ns.Personas:Set(rest)
    chat(string.format(L.NOW_YOUR_ASSISTANT, ns.Personas:Current().name))
  elseif cmd == "proactive" and (rest == "" or rest == "on" or rest == "off") then
    chat(ns.Proactive:Command(rest))
  elseif cmd == "help" and rest == "" then
    chat(L.HELP)
  else
    Core:Ask(msg)
  end
end

function ForeverAICompanionNext_Toggle()
  ns.UI:Toggle()
end
