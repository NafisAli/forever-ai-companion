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
Core.THOUGHT_TRAIL_MAX = 8
Core.RETENTION_MODES = { sources = true, minimal = true, all = true }
Core.ECHO_MODES = { summary = true, full = true, off = true }
Core.ECHO_FULL_CHARS = 400
Core.REPLY_LENGTHS = { short = true, balanced = true, detailed = true }

local function chat(msg)
  print("|cff2ee59dForever AI Next:|r " .. msg)
end

-- One line in WoW's chat, under the edition's name (for other modules).
function Core:Chat(msg)
  chat(msg)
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
  return "all"
end

function Core:SetRetentionMode(mode)
  if not ns.db or not self.RETENTION_MODES[mode] then
    return self:RetentionMode()
  end
  ns.db.retention = mode
  return mode
end

-- What a reply prints into the game chat when the player is not reading it (#58).
function Core:EchoMode()
  local mode = ns.db and ns.db.echo
  if type(mode) == "string" and self.ECHO_MODES[mode] then return mode end
  return "summary"
end

function Core:SetEchoMode(mode)
  if not ns.db or not self.ECHO_MODES[mode] then return self:EchoMode() end
  ns.db.echo = mode
  return mode
end

local ECHO_LINK_COLOR = "|cff71d5ff"

local function echoLink(kind, chatId, label)
  return ECHO_LINK_COLOR .. "|Haddon:" .. ((ns.RichText and ns.RichText.ADDON_ID) or ADDON) .. ":" .. kind .. ":" .. chatId .. "|h" .. label .. "|h|r"
end

-- The line to print for a finished reply, or nil when it should stay silent:
-- echo off, not an answer (error, tip), or the player is reading that chat.
function Core:EchoLine(entry, chat)
  if type(entry) ~= "table" or type(chat) ~= "table" then return nil end
  local mode = self:EchoMode()
  if mode == "off" then return nil end
  if entry.status ~= "done" or entry.proactive then return nil end
  if ns.UI and ns.UI.IsShown and ns.UI:IsShown() and not (ns.UI.IsCollapsed and ns.UI:IsCollapsed())
    and ns.db.currentChat == chat.id then
    return nil
  end
  local body
  if mode == "full" then
    body = ns.Window.PlainAnswer(entry.answer or ""):gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
    local cut = Core.TruncateUtf8Chars(body, self.ECHO_FULL_CHARS)
    if cut ~= body then body = (cut:gsub(" $", "")) .. "..." end
  else
    body = ns.Window.ReplySummary(entry)
  end
  if body == "" then return nil end
  local p = ns.Personas and ns.Personas:Current()
  local line = string.format(L.ECHO_WHISPER, (p and p.name) or "Fizzi", (body:gsub("|", "||")))
  local id = chat.id
  if type(id) == "string" and id:match("^[%w_%-]+$") then
    line = line .. " " .. echoLink("open", id, L.ECHO_OPEN) .. " " .. echoLink("reply", id, L.ECHO_REPLY)
  end
  return line
end

-- Prints it like a whisper from the persona. Plain AddMessage of our own
-- string: no CHAT_MSG_* event for other addons to react to, safe in combat.
function Core:EchoReply(entry, chat)
  local line = self:EchoLine(entry, chat)
  if not line then return false end
  local frame = _G.DEFAULT_CHAT_FRAME
  if not frame or type(frame.AddMessage) ~= "function" then return false end
  local info = _G.ChatTypeInfo and _G.ChatTypeInfo.WHISPER
  local r, g, b = 1, 0.5, 1
  if type(info) == "table" then r, g, b = info.r or r, info.g or g, info.b or b end
  return pcall(frame.AddMessage, frame, line, r, g, b)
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
  entry.resyncRetried = nil
  entry.resyncRetryAt = nil
  local mode = self:RetentionMode()
  if mode == "minimal" then
    entry.sources = nil
    entry.thought = nil
    entry.thoughts = nil
    entry.thoughtsOpen = nil
  elseif mode == "sources" then
    entry.thought = nil
    entry.thoughts = nil
    entry.thoughtsOpen = nil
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
Core.TruncateUtf8Chars = truncateUtf8Chars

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

-- Tips and Ambient Syncs (Track 9, ADR-0016) ---------------------------------------
-- They are automatic: whatever goes wrong with them is silent (no error text in
-- Field Notes, no bubble, no status line). Their owners are told once per
-- request id how it ended (see the contract, section 7).
local SYNC_TIMEOUT = 45 -- seconds an Ambient Sync may wait for its ack (contract: at most 60)
Core.SYNC_TIMEOUT = SYNC_TIMEOUT
Core.syncs = {}         -- id -> { id, t, sent, gone, burstId } while the sync awaits its ack

-- Two generations of reported ids: a result is delivered at most once per id.
local reportedNow, reportedOld, reportedCount = {}, {}, 0
local function isReported(id)
  return reportedNow[id] or reportedOld[id] or false
end
local function claimReport(id)
  if isReported(id) then return false end
  if reportedCount >= 256 then reportedOld, reportedNow, reportedCount = reportedNow, {}, 0 end
  reportedNow[id] = true
  reportedCount = reportedCount + 1
  return true
end

local function safeCall(fn, ...)
  local ok, err = pcall(fn, ...)
  if not ok and geterrorhandler then geterrorhandler()(err) end
end

local function fireTip(id, key, result)
  if ns.Proactive and ns.Proactive.OnTipResult then safeCall(ns.Proactive.OnTipResult, ns.Proactive, id, key, result) end
end

local function fireSync(id, result)
  if ns.AmbientSync and ns.AmbientSync.OnSyncResult then safeCall(ns.AmbientSync.OnSyncResult, ns.AmbientSync, id, result) end
end

-- Reports a tip's result unless it already had one.
local function tipResult(id, key, result)
  if not claimReport("tip:" .. tostring(id)) then return false end
  fireTip(id, key, result)
  return true
end

-- Merges what a request sent into the character's acked sections once the
-- companion has it (CONTROL(ack) or REPLY), and forgets the sections it said
-- are gone. Idempotent: the record is spent afterwards.
local function mergeAcked(data, rec)
  if type(rec) ~= "table" or (rec.sent == nil and rec.gone == nil) then return end
  data.acked = data.acked or {}
  for k, h in pairs(rec.sent or {}) do data.acked[k] = h end
  for _, k in ipairs(rec.gone or {}) do data.acked[k] = nil end
  rec.sent, rec.gone = nil, nil
end

-- A tip that did not make it leaves without a trace: its pending Field Notes entry
-- is removed, nothing is written or shown, and its owner hears how it ended.
function Core:DropTip(entry, result)
  if type(entry) ~= "table" then return false end
  local id = entry.id
  local key = entry.proactive and entry.proactive.key
  self.inflightForget[id] = nil
  local first = claimReport("tip:" .. tostring(id))
  ns.Uplink:Release(id, "dropped") -- (the claim above keeps its onAbort quiet)
  ns.Chats:RemoveEntry(id)
  if ns.Live and ns.Live.OnAnswer then ns.Live:OnAnswer() end
  if ns.UI and ns.UI.Refresh then ns.UI:Refresh() end
  if first then fireTip(id, key, result) end
  return true
end

-- The background cast of a tip was aborted or preempted before the companion had it.
function Core:TipAborted(entry)
  if isReported("tip:" .. tostring(entry.id)) then return end
  self:DropTip(entry, "aborted")
end

-- An Ambient Sync ended: forget its record and tell its owner (once).
function Core:FinishSync(id, result)
  local rec = self.syncs[id]
  if not rec then return false end
  self.syncs[id] = nil
  if result == "acked" then
    mergeAcked(self:CharData(), rec)
    self:AckPendingForget(id)
  else
    self.inflightForget[id] = nil
  end
  ns.Uplink:Release(id, result == "acked" and "ack" or "dropped")
  if claimReport("sync:" .. tostring(id)) then fireSync(id, result) end
  return true
end

-- Another automatic send still on its way (an unacked tip or sync): a new one
-- waits, so it never replaces a cast the companion may still ask Beats of.
function Core:BackgroundInFlight(exceptId)
  for id in pairs(self.syncs) do
    if id ~= exceptId then return true end
  end
  local found = false
  ns.Chats:EachEntry(function(e)
    if e.proactive and e.status == "pending" and not e.acked and e.id ~= exceptId then found = true end
  end)
  if found then return true end
  local active = ns.Uplink:ActiveBurst()
  return (active and active.background and active.id ~= exceptId) and true or false
end

function Core:HasUnackedPending()
  local unacked = next(self.syncs) ~= nil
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
      -- It does not give up the voice either: a lost tip says nothing about the
      -- voice (and giving it up can leave a Mac without Screen Recording with no
      -- answers until /reload).
      if e.proactive then
        expired[#expired + 1] = e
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
    -- (A tip is re-sent the same way: as a background Rune Halo cast, same id.)
    if e.viaVoice and not e.resent and not e.acked and not e.cancelling and not resend and not self.working and now - (e.resyncRetryAt or e.t or now) > VOICE_TIMEOUT then
      if e.proactive and ns.Uplink:BackgroundMustWait() then
        -- A tip's copy never starts drawing while nothing may be drawn (combat,
        -- Alt+Z...). It keeps its id and waits for the next quiet poll: a new
        -- id could get the tip answered twice if the voice copy lands late.
        -- (The tip's own timeouts still apply while it waits.)
      else
        e.resent = true
        resend = { entry = e, question = e.shown or e.question, chatId = c.id }
      end
    end
  end)
  for _, item in ipairs(cancelTimedOut) do
    local hasPartial = type(item.entry.partial) == "string" and item.entry.partial ~= ""
    self:FinishCancelled(item.entry, item.owner, hasPartial)
  end
  for _, e in ipairs(expired) do
    self:DropTip(e, "failed")
  end
  -- An Ambient Sync nobody acked is not worth waiting for.
  local lostSyncs = {}
  for id, rec in pairs(self.syncs) do
    if now - (rec.t or now) > SYNC_TIMEOUT then lostSyncs[#lostSyncs + 1] = id else any = true end
  end
  for _, id in ipairs(lostSyncs) do self:FinishSync(id, "failed") end
  if resend then
    local tip = resend.entry.proactive
    C_Timer.After(0, function()
      Core:Ask(resend.question, tip and { proactive = tip } or nil, resend.chatId, resend.entry, tip and { silent = true } or nil)
    end)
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

-- The Context Sync Token (contract section 1) over the sections a request skips
-- (name -> hash): the Adler-32 of "name=hash;" for each name in byte order, as 8
-- lowercase hex digits. Hashes can pass 2^31, so they are written with %.0f
-- and the result in two 16-bit halves: %d and %08x are unsafe in WoW's Lua 5.1.
function Core.SyncToken(skipped)
  local names = {}
  for name in pairs(skipped) do names[#names + 1] = name end
  -- (table.sort compares with strcoll, which in WoW's C locale is byte order, the
  -- companion's byte-wise sort too; section names are ASCII identifiers.)
  table.sort(names)
  local parts = {}
  for i, name in ipairs(names) do
    parts[i] = name .. "=" .. string.format("%.0f", skipped[name]) .. ";"
  end
  local text = table.concat(parts)
  local a, b = 1, 0 -- Adler-32, kept as its two 16-bit halves
  for i = 1, #text do
    a = (a + text:byte(i)) % 65521
    b = (b + a) % 65521
  end
  return string.format("%04x%04x", b, a)
end

-- Gathers the character data and turns it into the bytes to draw.
-- Only what changed is sent: sections whose hash the companion already
-- confirmed (it answered a request that carried them) are not sent, and the
-- companion fills them in from its cache. The request says which ones it
-- skipped with a token over their hashes (req.sync), and which sections it no
-- longer has (req.gone), so the companion can check its cache still matches.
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
  local ctx, encoded, hashes, skipped = {}, {}, {}, {}
  for k, v in pairs(snap) do
    local m = meta[k]
    if m and not ALWAYS_SEND[k] and acked[k] == m.hash then
      skipped[k] = m.hash
    else
      ctx[k] = v
      if m then encoded[k], hashes[k] = m.json, m.hash end
    end
  end
  if next(errors) then ctx.diagnostics = errors end
  req.hashes, req.sync = hashes, Core.SyncToken(skipped)

  -- Acked sections this request neither skips nor sends with a hash (no longer
  -- collected, or trimmed below): the companion must not count on them.
  local function setGone()
    local gone = {}
    for k in pairs(acked) do
      if not skipped[k] and not hashes[k] then gone[#gone + 1] = k end
    end
    table.sort(gone)
    req.gone = #gone > 0 and gone or nil
  end
  setGone()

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
      setGone()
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

-- Runs `co` (a preparation coroutine, see Core.step) a few milliseconds per
-- frame. onDone(resumed, ok, err, frames) runs once it has finished; onAbort is
-- what a manual ask calls to give up a background preparation (see
-- Core:PreemptBackgroundWork).
function Core:RunPrep(co, onDone, onAbort)
  local prep = { co = co, onAbort = onAbort }
  self.prep = prep
  self.driver = self.driver or CreateFrame("Frame")
  local frames = 0
  self.driver:SetScript("OnUpdate", function(f)
    if Core.prep ~= prep then f:SetScript("OnUpdate", nil) return end
    frames = frames + 1
    Core.deadline = now() + Core.BUDGET_MS
    local resumed, ok, err = coroutine.resume(co)
    if coroutine.status(co) ~= "dead" then return end
    f:SetScript("OnUpdate", nil)
    Core.prep = nil
    onDone(resumed, ok, err, frames)
  end)
end

-- A manual ask beats a tip or an Ambient Sync at every stage (ADR-0017): one that is
-- still being prepared is dropped (its coroutine is never resumed), one that is
-- being drawn is stopped. Either way its owner hears "aborted".
function Core:PreemptBackgroundWork(reason)
  if not (self.working and self.bgWork) then return false end
  local prep = self.prep
  self.prep = nil
  self.working, self.bgWork = false, false
  if prep then
    if self.driver then self.driver:SetScript("OnUpdate", nil) end
    if ns.Uplink.preparing then ns.Uplink:CancelPrepare(reason) end -- the half built cast
    if prep.onAbort then prep.onAbort(reason) end
  else
    ns.Uplink:AbortBackground(reason) -- playing: its Reveal callback lets go
  end
  return true
end

-- A check of what changed ends early when a turn is prepared: they share the collector.
function Core:AbortCheck()
  local check = self.check
  if not check then return end
  self.check = nil
  if self.checkDriver then self.checkDriver:SetScript("OnUpdate", nil) end
  check.finish({}, true) -- (empty, and told so: it is not a finding that nothing changed)
end

-- `extra`: additional request fields (used by the channel probe).
-- `chatId`: chat the question belongs to (default: the open one).
-- Returns the request id, or nil when the question was refused or nothing was sent.
-- again: a question already asked (its chat entry), sent once more with the same
-- id (see VOICE_TIMEOUT, and opts.resyncRetry below).
-- opts.silent: a proactive tip (see Proactive.lua): the window stays closed, the
-- question starts its own chat with no history, nothing is said in the window's
-- status line, and it goes by the invisible voice, or else as a background
-- Rune Halo cast that never holds the send lock and gives way to the player.
-- A tip may have no question at all: extra.proactive says what it is about.
-- opts.resyncRetry: the companion could not match this question's Context Sync
-- Token (CONTROL(resync_retry)): it is sent once more, as it was (same id, same
-- channel), with the full context, and the player is told nothing.
function Core:Ask(question, extra, chatId, again, opts)
  local silent = opts and opts.silent
  local retry = opts and opts.resyncRetry
  local quiet = silent or retry
  -- Items (and spells, quests...) linked with shift-click go along with their
  -- full description; the question itself keeps just their "[Name]".
  question = question or ""
  local linked = ns.Collect:Links(question)
  local shown = linked and strtrim(question) or nil -- with the links, for the chat bubble
  question = strtrim(ns.Collect.Clean(question) or "")
  if question == "" and not (silent and extra and extra.proactive) then return end
  -- Asking in combat is allowed: the window then warns the player to keep an
  -- eye on the game (see Combat.lua).
  if not quiet then ns.UI:Show() end
  -- The player's question gives way to nothing, but a tip or sync still being
  -- prepared (or drawn) gives way to it.
  if not silent then
    self:AbortCheck()
    self:PreemptBackgroundWork("preempted")
  end
  if self.working or ns.Uplink.busy then
    if not quiet then ns.UI:SetStatus(L.WAIT_PREVIOUS) end
    return
  end
  if silent then
    self:AbortCheck()
    if self:BackgroundInFlight(again and again.id) then return end
  end
  -- A tip drawn on screen (or waiting for its answer) gives way to the player.
  if not silent then ns.Uplink:PreemptBackground() end
  local function status(msg)
    if not quiet then ns.UI:SetStatus(msg) end
  end

  -- Asking before choosing an assistant: keep the one of the character's faction.
  if not quiet then
    if not ns.Personas:Chosen() then ns.Personas:Set(ns.Personas:Suggested().id) end
    ns.UI.choosing = false
  end

  -- The question belongs to the open chat (or to the given one, for resends).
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
  self:AttachRestoreFields(req)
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
    if not silent and not chatData.fieldNotes and not chatData.iconManual and not chatData.icon and ns.Chats.GuessIcon then
      ns.Chats:SetIcon(chatData.id, ns.Chats.GuessIcon(question, chatData.id), false)
    end
  end
  local chatIconManual
  if chatData.iconManual then
    chatIconManual = true
  elseif chatData.icon then
    chatIconManual = false
  end
  req.chat = {
    id = chatData.id,
    title = chatData.title,
    icon = chatData.icon,
    iconManual = chatIconManual,
  }

  local function fail(msg, errCode)
    Core.working, Core.bgWork = false, false
    Core.inflightForget[id] = nil
    -- A tip that could not be prepared is dropped, not shown as an error.
    if entry.proactive then
      Core:DropTip(entry, "failed")
      ns.Uplink:CancelPrepare()
      return
    end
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
    ns.UI:Refresh()
  end

  ns.UI:Refresh()
  status(L.PREPARING)
  self.working = true
  self.bgWork = silent and true or false

  -- The preparation runs a few milliseconds per frame (see Core.step).
  -- Invisible voice channel when available; otherwise the Rune Halo on screen.
  -- A tip that cannot use the voice goes as a background cast instead.
  local context = linked and { linkedItems = linked } or nil
  local co = coroutine.create(function()
    if (not again or (retry and again.viaVoice)) and ns.Voice:Available() then
      local frame = Core:BuildFrame(req, Core.step, ns.Voice.MAX_FRAME_BYTES, context)
      if frame and ns.Voice:Send(frame, req.id, Core.step) then
        Core.lastChannel = "voice"
        return true, "voice"
      end
    end
    Core.lastChannel = "strip"
    local frame, why = Core:BuildFrame(req, Core.step, nil, context)
    if not frame then return false, why end
    return ns.Uplink:Prepare(frame, Core.step, {
      id = id,
      background = silent and true or false,
      onAbort = silent and function()
        Core.inflightForget[id] = nil
        Core:TipAborted(entry)
      end or function()
        Core.inflightForget[id] = nil
      end,
      -- The companion never confirmed the burst (ADR-0017): fail like CONTROL(failed).
      onFail = (not silent) and function(errCode) Core:FailUnreadable(id, errCode) end or nil,
    })
  end)
  self:RunPrep(co, function(resumed, ok, err, frames)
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
    entry.sent, entry.gone = req.hashes, req.gone
    if err == "voice" then
      entry.viaVoice = true
      Core.working, Core.bgWork = false, false
      Core.lastUplinkAt = GetTime()
      status(string.format(L.SENT_TO, ns.Personas:Current().name))
      ns.Live:OnSent()
      return
    end
    entry.burstId = ns.Uplink.last.burstId -- CONTROL(failed) names the burst (see ApplyControl)
    status(string.format(L.SENDING, ns.Uplink.last.bytes / 1024))
    ns.Uplink:Reveal(function(ok)
      Core.working, Core.bgWork = false, false
      if not ok then
        Core.inflightForget[id] = nil
        status("") -- stopped or aborted: whoever did it says what happened
        return
      end
      Core.lastUplinkAt = GetTime()
      status(string.format(L.SENT_TO, ns.Personas:Current().name))
      ns.Live:OnSent()
    end)
  end, function()
    Core.inflightForget[id] = nil
    if silent then Core:TipAborted(entry) end
  end)
  return id
end

Core.inflightForget = {}

-- Attaches DB Token, dbFresh flag, and pending deleted-chat tombstones (#54, ADR-0020).
function Core:AttachRestoreFields(req)
  if not ns.db or type(req) ~= "table" then return end
  if type(ns.db.dbToken) == "string" and ns.db.dbToken ~= "" then
    req.dbToken = ns.db.dbToken
  end
  if ns.db.dbFresh == true then
    req.dbFresh = true
  end
  if type(ns.db.pendingForget) == "table" and #ns.db.pendingForget > 0 then
    local copy = {}
    for _, fid in ipairs(ns.db.pendingForget) do
      if type(fid) == "string" and fid ~= "" then copy[#copy + 1] = fid end
    end
    if #copy > 0 then
      req.forget = copy
      if req.id then self.inflightForget[req.id] = copy end
    end
  end
end

function Core:AckPendingForget(id)
  if not id then return end
  local sent = self.inflightForget[id]
  self.inflightForget[id] = nil
  if not sent or not ns.db or type(ns.db.pendingForget) ~= "table" then return end
  local drop = {}
  for _, fid in ipairs(sent) do drop[fid] = true end
  local keep = {}
  for _, fid in ipairs(ns.db.pendingForget) do
    if not drop[fid] then keep[#keep + 1] = fid end
  end
  ns.db.pendingForget = #keep > 0 and keep or nil
end

-- One-shot quiet hello after a fresh/wiped SavedVariables DB when Ambient Sync
-- is disabled or paused (#54). Zero AI cost; returns request id or nil, why.
-- Optional onFail() fires on async prep/reveal failure so callers can retry.
function Core:SendHello(onFail)
  if not ns.db then return nil, "no-db" end
  if ns.db.dbFresh ~= true then return nil, "not-fresh" end
  if self.helloSent then return nil, "already-sent" end
  local charKey = ns.CharKey.Current()
  if not charKey then return nil, "no-key" end
  if self.working or ns.Uplink.busy or (ns.Uplink.IsBusy and ns.Uplink:IsBusy()) or self:BackgroundInFlight() then return nil, "busy" end
  if ns.Uplink.BackgroundMustWait and ns.Uplink:BackgroundMustWait() then return nil, "quiet" end
  self:AbortCheck()

  local id = string.format("%d%04d", time(), math.random(0, 9999))
  local req = {
    v = 2,
    id = id,
    op = "hello",
    charKey = charKey,
    legacyCharKey = ns.CharKey.ClaimedLegacy(ns.db, charKey),
    downlink = ns.Live:RequestFields(),
    lang = L.code,
  }
  self:AttachRestoreFields(req)
  local json = ns.Json.Encode(req)
  self.working, self.bgWork = true, true

  local co = coroutine.create(function()
    if ns.Voice:Available() then
      local frame = ns.Uplink.Frame(json, Core.step)
      if frame and ns.Voice:Send(frame, id, Core.step) then
        Core.lastChannel = "voice"
        return true, "voice"
      end
    end
    Core.lastChannel = "strip"
    local frame = ns.Uplink.Frame(json, Core.step)
    if not frame then return false, "no-frame" end
    return ns.Uplink:Prepare(frame, Core.step, {
      id = id,
      background = true,
      onAbort = function() Core.inflightForget[id] = nil end,
    })
  end)
  self:RunPrep(co, function(resumed, ok, err)
    if not (resumed and ok) then
      Core.working, Core.bgWork = false, false
      Core.inflightForget[id] = nil
      ns.Uplink:CancelPrepare()
      if type(onFail) == "function" then onFail() end
      return
    end
    if err == "voice" then
      Core.working, Core.bgWork = false, false
      Core.helloSent = true
      Core.lastUplinkAt = GetTime()
      ns.Live:OnSent()
      return
    end
    ns.Uplink:Reveal(function(played)
      Core.working, Core.bgWork = false, false
      if not played then
        Core.inflightForget[id] = nil
        if type(onFail) == "function" then onFail() end
        return
      end
      Core.helloSent = true
      Core.lastUplinkAt = GetTime()
      ns.Live:OnSent()
    end)
  end, function()
    Core.inflightForget[id] = nil
  end)
  return id
end

-- Ambient Sync (contract section 3): tells the companion which sections changed
-- so it keeps its cache current while the player does nothing, at the cost of one
-- Downlink Slot and no AI call. It has no chat entry and no UI. Goes like a tip:
-- by the voice, or else as a background Rune Halo cast. The result reaches
-- ns.AmbientSync:OnSyncResult(id, "acked" | "failed" | "resync" | "aborted") once.
-- Returns the request id, or nil and why.
function Core:Sync(reason)
  if not ns.db then return nil, "no-db" end
  local charKey = ns.CharKey.Current()
  if not charKey then return nil, "no-key" end
  if self.working or ns.Uplink.busy or ns.Uplink:IsBusy() or self:BackgroundInFlight() then return nil, "busy" end
  -- It may have turned busy (combat, Alt+Z...) while the check collected: the caller backs off.
  if ns.Uplink:BackgroundMustWait() then return nil, "quiet" end
  self:AbortCheck()

  local id = string.format("%d%04d", time(), math.random(0, 9999))
  local req = {
    v = 2,
    id = id,
    op = "sync",
    charKey = charKey,
    legacyCharKey = ns.CharKey.ClaimedLegacy(ns.db, charKey),
    downlink = ns.Live:RequestFields(),
    lang = L.code,
  }
  self:AttachRestoreFields(req)
  local rec = { id = id, t = time(), reason = reason }
  self.syncs[id] = rec
  self.working, self.bgWork = true, true

  local co = coroutine.create(function()
    if ns.Voice:Available() then
      local frame = Core:BuildFrame(req, Core.step, ns.Voice.MAX_FRAME_BYTES)
      if frame and ns.Voice:Send(frame, id, Core.step) then
        Core.lastChannel = "voice"
        return true, "voice"
      end
    end
    Core.lastChannel = "strip"
    local frame, why = Core:BuildFrame(req, Core.step)
    if not frame then return false, why end
    return ns.Uplink:Prepare(frame, Core.step, {
      id = id,
      background = true,
      onAbort = function()
        Core.inflightForget[id] = nil
        Core:FinishSync(id, "aborted")
      end,
    })
  end)
  self:RunPrep(co, function(resumed, ok, err, frames)
    if not (resumed and ok) then
      Core.working, Core.bgWork = false, false
      Core.inflightForget[id] = nil
      Core:FinishSync(id, "failed") -- silently: nobody asked for a sync
      ns.Uplink:CancelPrepare()
      return
    end
    if Core.lastEncode then Core.lastEncode.frames = frames end
    rec.sent, rec.gone = req.hashes, req.gone
    if err == "voice" then
      Core.working, Core.bgWork = false, false
      Core.lastUplinkAt = GetTime()
      ns.Live:OnSent()
      return
    end
    rec.burstId = ns.Uplink.last.burstId
    ns.Uplink:Reveal(function(played)
      Core.working, Core.bgWork = false, false
      if not played then
        Core.inflightForget[id] = nil
        return
      end -- aborted: onAbort told the owner
      Core.lastUplinkAt = GetTime()
      ns.Live:OnSent()
    end)
  end, function()
    Core.inflightForget[id] = nil
    Core:FinishSync(id, "aborted")
  end)
  return id
end

-- Which of the character's sections changed since the companion last confirmed
-- them (or every one except the always-sent ones when `names` is nil), read within
-- the per-frame budget. cb(dirtyNames, ackedEmpty, aborted) runs once, in a later
-- frame. It runs early, with an empty list and aborted = true, when an ask starts
-- (they share the collector): that says nothing about what changed.
-- Returns false, "busy" (and never calls back) while a turn is being prepared or
-- another check runs: the caller tries again later.
function Core:CheckDirty(names, cb)
  if type(cb) ~= "function" then return false, "no-callback" end
  if self.working or self.check then return false, "busy" end
  local want
  if names then
    want = {}
    for _, name in ipairs(names) do want[name] = true end
  end
  local finished = false
  local function ackedEmpty()
    local data = Core:CharData()
    return next(data and data.acked or {}) == nil
  end
  local check = {}
  local function finish(dirty, aborted)
    if finished then return end
    finished = true
    if Core.check == check then Core.check = nil end
    if Core.checkDriver then Core.checkDriver:SetScript("OnUpdate", nil) end
    cb(dirty, ackedEmpty(), aborted and true or nil)
  end
  check.finish = finish
  self.check = check
  local co = coroutine.create(function()
    local snap, meta = ns.Collect:Gather(Core.step)
    local acked = Core:CharData().acked or {}
    local dirty = {}
    for k in pairs(snap) do
      local m = meta[k]
      if m and not ALWAYS_SEND[k] and (not want or want[k]) and acked[k] ~= m.hash then
        dirty[#dirty + 1] = k
      end
    end
    table.sort(dirty)
    return dirty
  end)
  self.checkDriver = self.checkDriver or CreateFrame("Frame")
  self.checkDriver:SetScript("OnUpdate", function(f)
    if Core.check ~= check then f:SetScript("OnUpdate", nil) return end
    Core.deadline = now() + Core.BUDGET_MS
    local resumed, result = coroutine.resume(co)
    if coroutine.status(co) ~= "dead" then return end
    -- A collector that errored found nothing out: it is told so, not as "nothing changed".
    finish(resumed and result or {}, not resumed)
  end)
  return true
end


function Core:OnAck(id, ctrl)
  if not id then return end
  self:AckPendingForget(id)
  ns.Uplink:Release(id, "ack") -- the companion has the burst: no more replays, the lock is free
  if self.syncs[id] then self:FinishSync(id, "acked") end
  local entry = self:FindEntry(id)
  if entry and (entry.status == "pending" or entry.timedOut) then
    -- The companion has the sections this request sent (and forgot the gone ones).
    mergeAcked(self:CharData(), entry)
    if entry.proactive then tipResult(id, entry.proactive.key, "acked") end
  end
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
    -- Thought Trail: keep the newest THOUGHT_TRAIL_MAX scrubbed thoughts, skipping consecutive repeats.
    local trail = type(entry.thoughts) == "table" and entry.thoughts or {}
    if trail[#trail] ~= entry.thought then
      trail[#trail + 1] = entry.thought
      while #trail > Core.THOUGHT_TRAIL_MAX do table.remove(trail, 1) end
    end
    entry.thoughts = trail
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
  if e.proactive then return self:DropTip(e, "failed") end -- (callers route tips; this keeps one from ever writing an error)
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
function Core:FailUnreadable(id, errCode)
  local e = self:FindEntry(id)
  if not e or e.status ~= "pending" then return false end
  if e.proactive then return self:DropTip(e, "failed") end
  failEntry(self, e, errCode == "timeout" and "timeout" or "unreadable")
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
  self:AckPendingForget(reply.id)
  ns.Uplink:Release(reply.id, "reply") -- an answer is the best ack there is
  local data = self:CharData()
  if reply.resync then applyResync(data, reply.resync) end
  if self.syncs[reply.id] then self:FinishSync(reply.id, "acked") end

  local entry, owner = self:FindEntry(reply.id)
  -- Pending, or given up waiting: an answer that arrives late is still shown.
  if not entry or (entry.status ~= "pending" and not entry.timedOut) then
    return
  end

  -- The companion has now cached these sections: next time, skip them (and drop
  -- the ones it was told are gone). The ack may have done it already.
  mergeAcked(data, entry)
  if entry.proactive then tipResult(entry.id, entry.proactive.key, "acked") end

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
  -- The short form of the reply (#58). None from an older companion: the UI derives it.
  entry.summary = nil
  if reply.ok and type(reply.summary) == "string" and reply.summary:match("%S") then
    local one = reply.summary:gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
    entry.summary = truncateUtf8Chars(one, 200)
  end
  if reply.ok then
    entry.errCode = nil
    entry.errDetail = nil
    if owner and not owner.fieldNotes and not owner.iconManual and type(reply.topic) == "string" and ns.Chats and ns.Chats.IconForKind then
      local tex = ns.Chats.IconForKind(reply.topic, owner.id)
      if tex then ns.Chats:SetIcon(owner.id, tex, false) end
    end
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
    self:EchoReply(entry, owner)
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
    -- The companion saw our burst but could not read it. A tip or an Ambient Sync
    -- it could not read just ends, silently (no error text, no status line).
    local failed = 0
    local tips, syncs, seenTip = {}, {}, {}
    local function failTip(e)
      if not seenTip[e.id] then seenTip[e.id] = true; tips[#tips + 1] = e end
    end
    local burstId = tonumber(ctrl.burstId)
    if burstId then
      -- A multi-Beat burst names itself: only the entry sent as that burst
      -- fails. A stale or background failure never fails an unrelated entry.
      ns.Chats:EachEntry(function(e)
        if e.status == "pending" and e.burstId == burstId then
          if e.proactive then
            failTip(e)
          else
            failEntry(self, e, ctrl.errCode, ctrl.message)
            failed = failed + 1
          end
        end
      end)
      for id, rec in pairs(self.syncs) do
        if rec.burstId == burstId then syncs[#syncs + 1] = id end
      end
    else
      -- Unacknowledged pending questions sent shortly before it fail.
      local failedAt = tonumber(ctrl.failedAt)
      if failedAt then
        ns.Chats:EachEntry(function(e)
          -- (A question that only went through the voice was never drawn: not its failure.)
          local drawn = not e.viaVoice or e.burstId ~= nil
          if e.status == "pending" and not e.acked and drawn and e.t and e.t <= failedAt and e.t >= failedAt - 300 then
            if e.proactive then
              failTip(e)
            else
              failEntry(self, e, ctrl.errCode, ctrl.message)
              failed = failed + 1
            end
          end
        end)
        for id, rec in pairs(self.syncs) do
          if rec.burstId and rec.t and rec.t <= failedAt and rec.t >= failedAt - 300 then syncs[#syncs + 1] = id end
        end
      end
    end
    -- It may also name the request.
    if ctrl.id then
      local e = self:FindEntry(ctrl.id)
      if e and e.proactive and e.status == "pending" then failTip(e) end
      if self.syncs[ctrl.id] then syncs[#syncs + 1] = ctrl.id end
    end
    -- (Before the cast is released: releasing it would report a tip or sync as aborted.)
    for _, e in ipairs(tips) do self:DropTip(e, "failed") end
    for _, id in ipairs(syncs) do self:FinishSync(id, "failed") end
    if burstId then ns.Uplink:ReleaseBurst(burstId, "failed") end
    if failed > 0 then
      ns.Live:OnAnswer()
      ns.UI:SetStatus("")
      ns.UI:Refresh()
      if ns.Button then ns.Button:Update() end
    end
  elseif ctrl.kind == "resync" then
    -- (The clearing of acked is done above.) With an id, it answers a tip or a sync.
    if ctrl.id then
      local e = self:FindEntry(ctrl.id)
      if e and e.proactive and ctrl.skipped and e.status == "pending" then
        self:DropTip(e, "skipped")
      elseif self.syncs[ctrl.id] then
        self:FinishSync(ctrl.id, "resync")
      end
    end
    return true
  elseif ctrl.kind == "resync_retry" then
    return self:ResyncRetry(ctrl)
  elseif ctrl.kind == "restore" then
    if not ns.db or type(ctrl.dbToken) ~= "string" or ctrl.dbToken == "" or ctrl.dbToken ~= ns.db.dbToken then
      return false
    end
    if ctrl.id then
      self:AckPendingForget(ctrl.id)
    end
    if (ctrl.assistant == "fizzi" or ctrl.assistant == "rizzik") and ns.Personas then
      if ns.CharKey and ns.CharKey.Current and ns.CharKey.Current() then
        if not ns.Personas:Chosen() then ns.Personas:Set(ctrl.assistant) end
      else
        self.pendingRestorePersona = ctrl.assistant
      end
    end
    local st = self.restoreState
    if not st or st.dbToken ~= ctrl.dbToken then
      st = { dbToken = ctrl.dbToken, imported = 0, announced = false }
      self.restoreState = st
    end
    local count = (ns.Chats and ns.Chats.ImportRestored) and ns.Chats:ImportRestored(ctrl) or 0
    st.imported = st.imported + count
    local part = tonumber(ctrl.part) or 1
    local total = tonumber(ctrl.total) or 1
    if part >= total then
      ns.db.dbFresh = nil
      ns.db.prefs = ns.db.prefs or {}
      if ns.db.prefs.seenVersion == nil and ns.ADDON_VERSION then
        ns.db.prefs.seenVersion = ns.ADDON_VERSION
      end
    end
    if ns.UI and ns.UI.Refresh then ns.UI:Refresh() end
    if ns.Button and ns.Button.Update then ns.Button:Update() end
    if part >= total and st.imported > 0 and not st.announced then
      st.announced = true
      local copy = (ns.Personas and ns.Personas.RestoredCopy)
        and ns.Personas:RestoredCopy(st.imported)
        or (st.imported == 1 and L.FIZZI_RESTORED_ONE or string.format(L.FIZZI_RESTORED_MANY, st.imported))
      chat(copy)
    end
    return true
  end
end

-- CONTROL(resync_retry): the companion could not match the Context Sync Token of
-- a question. Its cache is out of step, so acked is cleared and the same entry goes
-- once more with the same id and the full context, through the channel it first
-- used. The player is told nothing. A second one for the same entry is ignored
-- (the companion never sends it twice for a retried request either).
function Core:ResyncRetry(ctrl)
  if not ctrl.id then return false end
  local entry, owner = self:FindEntry(ctrl.id)
  if not entry or entry.status ~= "pending" or entry.acked or entry.proactive or entry.cancelling or entry.resyncRetried then
    return false
  end
  entry.resyncRetried = true
  entry.resyncRetryAt = time()
  -- This resend must carry everything, whatever the clock of the control says.
  self:CharData().acked = nil
  ns.Uplink:Release(entry.id, "resync_retry") -- a halo burst of the first send gives its lock back
  local text = entry.shown or entry.question
  local chatId = owner and owner.id
  local function resend(attempt)
    local current = self:FindEntry(entry.id)
    if current ~= entry or entry.status ~= "pending" or entry.acked then return end
    if not self:Ask(text, { resyncRetry = true }, chatId, entry, { resyncRetry = true }) and attempt < 4 then
      -- Something else was being prepared: try again in a moment.
      C_Timer.After(1, function() resend(attempt + 1) end)
    end
  end
  resend(1)
  return true
end

-- The character key is known (see CharKey.lua): data saved under the old
-- key moves to it, then the chats that belong to this character show.
function Core:OnCharacterKey(key)
  if not ns.db then return end
  ns.CharKey.Migrate(ns.db, key, ns.CharKey.Legacy())
  if self.pendingRestorePersona and ns.Personas and not ns.Personas:Chosen() then
    ns.Personas:Set(self.pendingRestorePersona)
    self.pendingRestorePersona = nil
  end
  ns.Chats:InitCharacter()
  self.characterReady = true -- keyed data is where it belongs now (see CharacterReady)
  if ns.db.dbFresh == true and not self.helloScheduled and C_Timer and C_Timer.After then
    self.helloScheduled = true
    local function attempt(tries)
      if not ns.db or ns.db.dbFresh ~= true or self.helloSent then return end
      local ambientOff = (ns.AmbientSync and ns.AmbientSync.Enabled and not ns.AmbientSync:Enabled())
        or (ns.Proactive and ns.Proactive.Paused and ns.Proactive:Paused())
      if not ambientOff then return end
      local retry = function()
        if tries < 3 then C_Timer.After(6, function() attempt(tries + 1) end) end
      end
      if ns.Proactive and ns.Proactive.AppReady and not ns.Proactive:AppReady() then
        retry()
        return
      end
      if not Core:SendHello(retry) then retry() end
    end
    C_Timer.After(4, function() attempt(1) end)
  end
  if ns.UI and ns.UI.Refresh then pcall(ns.UI.Refresh, ns.UI) end
  if ns.Button and ns.Button.Update then pcall(ns.Button.Update, ns.Button) end
end

-- Whether Core:OnCharacterKey has run: the character's data was migrated to its
-- key, so what is read from and written to CharData() is the real thing. The key
-- can show up a moment before that (CharKey:WhenReady polls), and work that reads
-- `acked` (Ambient Sync) must not start in between.
function Core:CharacterReady()
  return self.characterReady == true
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
    -- Once per addon update: the What's new dialog (waits out combat and turns).
    if ns.Window and ns.Window.AutoShowWhatsNew then
      C_Timer.After(8, function() pcall(ns.Window.AutoShowWhatsNew, ns.Window) end)
    end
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
  ambient = "ambient", ambiente = "ambient",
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
  elseif cmd == "proactive" and (rest == "" or rest == "on" or rest == "off" or rest == "pause" or rest == "resume") then
    if ns.Proactive and ns.Proactive.Command then
      local reply = ns.Proactive:Command(rest)
      if reply and reply ~= "" then chat(reply) end
    end
  elseif cmd == "ambient" and (rest == "" or rest == "on" or rest == "off" or rest == "now") then
    if ns.AmbientSync and ns.AmbientSync.Command then
      local reply = ns.AmbientSync:Command(rest)
      if reply and reply ~= "" then chat(reply) end
    end
  elseif cmd == "help" and rest == "" then
    chat(L.HELP)
  else
    Core:Ask(msg)
  end
end

function ForeverAICompanionNext_Toggle()
  ns.UI:Toggle()
end
