-- /ia probe (probar-canales): tries every "invisible" way the game might have to hand
-- data to the companion app, and lets the app measure which ones work here.
--
-- Each probe writes a marker "FAIC-PROBE-<token>" somewhere the WoW client
-- may save to disk (a custom CVar, a macro, the chat log) and
-- reports what the text-to-speech API offers. The companion app watches those
-- files; after WAIT seconds the addon undoes its changes and sends the results
-- through the normal channel, and the app answers with the verdict.
--
-- The app only watches those files while a test is running, so the test
-- first asks it to start recording and runs the probes once it has answered.
local ADDON, ns = ...

local Probe = {}
ns.Probe = Probe

local WAIT = 25
local START_TIMEOUT = 60 -- seconds to wait for the app to start recording
local MACRO = "FAICPROBE"
local PREFIX = "FAICPROBE"

local function try(fn, ...)
  if type(fn) ~= "function" then return false, ns.L.PROBE_NO_API end
  local ok, err = pcall(fn, ...)
  if ok then return true end
  return false, tostring(err):gsub("^.-:%d+: ", ""):sub(1, 80)
end

local function api(path)
  local v = _G
  for part in path:gmatch("[^%.]+") do
    v = type(v) == "table" and v[part] or nil
  end
  return v
end

function Probe:Run()
  local L = ns.L
  if self.running then
    ns.UI:SetStatus(L.PROBE_RUNNING)
    return
  end
  if InCombatLockdown() or UnitAffectingCombat("player") then
    ns.UI:SetStatus("|cffff6060" .. L.PROBE_COMBAT .. "|r")
    return
  end
  if ns.Core.working or ns.Uplink.busy then
    ns.UI:SetStatus(L.WAIT_PREVIOUS)
    return
  end
  local token = tostring(time()) .. tostring(math.random(1000, 9999))
  local id = ns.Core:Ask(L.PROBE_START_QUESTION, { probeStart = token })
  if not id then return end
  self.running = true
  self.waiting = { id = id, token = token }
  ns.UI:SetStatus(string.format(L.PROBE_STARTED, WAIT))
  local waiting = self.waiting
  C_Timer.After(START_TIMEOUT, function()
    if Probe.waiting ~= waiting then return end
    Probe.waiting = nil
    Probe.running = false
    ns.UI:SetStatus("|cffff6060" .. L.PROBE_NO_APP .. "|r")
  end)
end

-- Core:ApplyReply calls this for every answer that arrives: the app's answer
-- to the start request means it is recording.
function Probe:OnAnswer(id, ok)
  local w = self.waiting
  if not w or w.id ~= id then return end
  self.waiting = nil
  if not ok then
    self.running = false
    return
  end
  self:Start(w.token)
end

function Probe:Start(token)
  local L = ns.L
  ns.UI:SetStatus(string.format(L.PROBE_STARTED, WAIT))
  local marker = "FAIC-PROBE-" .. token
  local r = { token = token, actions = {}, results = {} }
  local function did(name, ok, err)
    r.actions[name] = time()
    r.results[name] = ok and "ok" or (err or L.PROBE_FAILED)
  end

  -- 1. Custom CVar (Config.wtf).
  try(RegisterCVar, "faicProbe", "")
  local setCVar = api("C_CVar.SetCVar") or SetCVar
  did("cvar", try(setCVar, "faicProbe", marker))

  -- 2. A macro (macros-cache.txt).
  local body = "-- " .. marker
  local index = GetMacroIndexByName and GetMacroIndexByName(MACRO) or 0
  if index and index > 0 then
    did("macro", try(EditMacro, index, MACRO, nil, body))
  else
    did("macro", try(CreateMacro, MACRO, "INV_MISC_QUESTIONMARK", body, false))
  end

  -- 4. Chat log: an addon message whispered to ourselves, with logging on.
  if LoggingChat then
    r.chatLoggingBefore = LoggingChat() and true or false
    try(LoggingChat, true)
  end
  local register = api("C_ChatInfo.RegisterAddonMessagePrefix") or RegisterAddonMessagePrefix
  local send = api("C_ChatInfo.SendAddonMessage") or SendAddonMessage
  try(register, PREFIX)
  did("chat", try(send, PREFIX, marker, "WHISPER", UnitName("player")))

  -- 5. Text to speech: which voices the game offers, and whether it speaks.
  local voices = {}
  local getVoices = api("C_VoiceChat.GetTtsVoices")
  if getVoices then
    local ok, list = pcall(getVoices)
    for _, v in ipairs(ok and list or {}) do
      voices[#voices + 1] = { id = v.voiceID, name = v.name }
    end
  end
  r.ttsVoices = voices
  local speak = api("C_VoiceChat.SpeakText")
  if speak and voices[1] then
    -- Volume 0: nothing is heard. Two known signatures across game versions.
    local ok, err = try(speak, voices[1].id, "ForeverAICompanion", 0, 0, false)
    if not ok then ok, err = try(speak, voices[1].id, "ForeverAICompanion", 1, 0, 0) end
    did("tts", ok, err)
  else
    did("tts", false, speak and L.PROBE_NO_VOICES or L.PROBE_NO_API)
  end

  -- 6. Taskbar icon flash (a 1-bit signal).
  r.flashClientIcon = FlashClientIcon and true or false

  C_Timer.After(WAIT, function()
    -- Undo everything.
    local idx = GetMacroIndexByName and GetMacroIndexByName(MACRO) or 0
    if idx and idx > 0 then try(DeleteMacro, idx) end
    try(setCVar, "faicProbe", "")
    if LoggingChat and r.chatLoggingBefore ~= nil then try(LoggingChat, r.chatLoggingBefore) end
    Probe.running = false
    ns.Core:Ask(L.PROBE_QUESTION, { probe = r })
  end)
end

-- Live client diagnostic for /ai probe links (#27, #42).
-- Purely client-side (no companion round-trip, never creates macros).
function Probe:RunLinks()
  local L = ns.L or {}
  local report = {
    timestamp = date and date("%Y-%m-%d %H:%M:%S") or tostring(time and time() or 0),
    addonId = (ns.RichText and ns.RichText.ADDON_ID) or ((type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"),
    worldMapShown = (type(_G.WorldMapFrame) == "table" and type(_G.WorldMapFrame.IsShown) == "function" and _G.WorldMapFrame:IsShown() == true) or false,
  }

  local itemRes = {
    hasCItem = type(C_Item) == "table",
    hasGetItemInfo = type((C_Item and C_Item.GetItemInfo) or GetItemInfo) == "function",
    hasRequestLoad = type(C_Item and C_Item.RequestLoadItemDataByID) == "function",
    hasDoesExist = type(C_Item and C_Item.DoesItemExistByID) == "function",
    itemId = 6948,
  }
  if itemRes.hasDoesExist then
    local ok, ex = pcall(C_Item.DoesItemExistByID, 6948)
    if ok then itemRes.exists = ex and true or false end
  end
  local getItemInfo = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  if type(getItemInfo) == "function" then
    local ok, name, link = pcall(getItemInfo, 6948)
    if ok and type(name) == "string" and name ~= "" then
      itemRes.name = name
      itemRes.hasLink = type(link) == "string" and link ~= ""
      if ns.RichText and type(ns.RichText.Format) == "function" then
        itemRes.richRendered = ns.RichText.Format("{{item:6948|" .. name .. "}}")
      end
    elseif itemRes.hasRequestLoad then
      pcall(C_Item.RequestLoadItemDataByID, 6948)
      itemRes.requestedLoad = true
    end
  end

  local spellRes = {
    hasCSpell = type(C_Spell) == "table",
    hasGetSpellName = type(C_Spell and C_Spell.GetSpellName) == "function",
    hasGetSpellLink = type(C_Spell and C_Spell.GetSpellLink) == "function",
    hasGetSpellInfo = type(C_Spell and C_Spell.GetSpellInfo) == "function",
    hasRequestLoad = type(C_Spell and C_Spell.RequestLoadSpellData) == "function",
    hasDoesExist = type(C_Spell and C_Spell.DoesSpellExist) == "function",
  }
  local probeSpellId, probeSpellName = 6603, nil
  if C_SpellBook and C_SpellBook.GetNumSpellBookSkillLines and C_SpellBook.GetSpellBookSkillLineInfo and C_SpellBook.GetSpellBookItemInfo then
    local okLines, nLines = pcall(C_SpellBook.GetNumSpellBookSkillLines)
    local bank = Enum and Enum.SpellBookSpellBank and Enum.SpellBookSpellBank.Player or 0
    local FUTURE = Enum and Enum.SpellBookItemType and Enum.SpellBookItemType.FutureSpell
    if okLines and type(nLines) == "number" then
      for li = 1, nLines do
        local okL, line = pcall(C_SpellBook.GetSpellBookSkillLineInfo, li)
        if okL and type(line) == "table" and not line.offSpecID and not line.shouldHide then
          for j = (line.itemIndexOffset or 0) + 1, (line.itemIndexOffset or 0) + (line.numSpellBookItems or 0) do
            local okI, info = pcall(C_SpellBook.GetSpellBookItemInfo, j, bank)
            if okI and type(info) == "table" and info.name and (not FUTURE or info.itemType ~= FUTURE) then
              local sid = tonumber(info.spellID) or tonumber(info.actionID)
              if sid and sid > 0 then
                probeSpellId, probeSpellName = sid, info.name
                break
              end
            end
          end
        end
        if probeSpellName then break end
      end
    end
  end
  spellRes.spellId = probeSpellId
  if spellRes.hasGetSpellName then
    local ok, nm = pcall(C_Spell.GetSpellName, probeSpellId)
    if ok and type(nm) == "string" and nm ~= "" then
      probeSpellName = probeSpellName or nm
      spellRes.byIdName = nm
      spellRes.byIdOk = true
    elseif spellRes.hasRequestLoad then
      pcall(C_Spell.RequestLoadSpellData, probeSpellId)
      spellRes.requestedLoad = true
    end
  end
  if spellRes.hasGetSpellLink then
    local ok, lnk = pcall(C_Spell.GetSpellLink, probeSpellId)
    spellRes.hasLink = ok and type(lnk) == "string" and lnk ~= "" or false
  end
  if spellRes.hasGetSpellInfo and probeSpellName then
    local ok, info = pcall(C_Spell.GetSpellInfo, probeSpellName)
    spellRes.byNameLearnedOk = ok and type(info) == "table" and type(info.spellID) == "number"
  end
  if spellRes.hasGetSpellInfo then
    local unlearned = (probeSpellName == "Pyroblast") and "Shield Slam" or "Pyroblast"
    local ok, info = pcall(C_Spell.GetSpellInfo, unlearned)
    spellRes.byNameUnlearnedOk = ok and type(info) == "table" and type(info.spellID) == "number"
  end

  local questRes = {
    hasGetQuestLink = type(GetQuestLink) == "function",
    hasGetTitle = type(C_QuestLog and C_QuestLog.GetTitleForQuestID) == "function",
    hasRequestLoad = type(C_QuestLog and C_QuestLog.RequestLoadQuestByID) == "function",
  }
  local loggedId
  local inLog = {}
  if C_QuestLog and C_QuestLog.GetNumQuestLogEntries and C_QuestLog.GetInfo then
    local okN, nQ = pcall(C_QuestLog.GetNumQuestLogEntries)
    if okN and type(nQ) == "number" then
      for i = 1, nQ do
        local okInfo, info = pcall(C_QuestLog.GetInfo, i)
        if okInfo and type(info) == "table" and not info.isHeader and info.questID and info.questID > 0 then
          inLog[info.questID] = true
          if not loggedId then loggedId = info.questID end
        end
      end
    end
  end
  if loggedId then
    questRes.loggedQuestId = loggedId
    if questRes.hasGetTitle then
      local ok, t = pcall(C_QuestLog.GetTitleForQuestID, loggedId)
      questRes.loggedTitleOk = ok and type(t) == "string" and t ~= ""
    end
    if questRes.hasGetQuestLink then
      local ok, lnk = pcall(GetQuestLink, loggedId)
      questRes.loggedLinkOk = ok and type(lnk) == "string" and lnk ~= ""
    end
  end
  local unloggedId = not inLog[7] and 7 or 999999
  questRes.unloggedQuestId = unloggedId
  if questRes.hasGetQuestLink then
    local ok, lnk = pcall(GetQuestLink, unloggedId)
    questRes.unloggedLinkOk = ok and type(lnk) == "string" and lnk ~= ""
  end
  if questRes.hasGetTitle then
    local ok, t = pcall(C_QuestLog.GetTitleForQuestID, unloggedId)
    if ok and type(t) == "string" and t ~= "" then
      questRes.unloggedTitle = t
    elseif questRes.hasRequestLoad then
      pcall(C_QuestLog.RequestLoadQuestByID, unloggedId)
      questRes.requestedLoad = true
    end
  end

  local wayRes = {
    hasLinkUtil = type(LinkUtil and LinkUtil.FormatLink) == "function",
    hasEventRegistry = type(EventRegistry and EventRegistry.RegisterCallback) == "function",
    hasTomTom = type(_G.TomTom) == "table" and type(_G.TomTom.AddWaypoint) == "function",
    hasUiMapPoint = type(UiMapPoint and UiMapPoint.CreateFromCoordinates) == "function",
    hasCanSetWaypoint = type(C_Map and C_Map.CanSetUserWaypointOnMap) == "function",
    hasSetUserWaypoint = type(C_Map and C_Map.SetUserWaypoint) == "function",
    hasSuperTrack = type(C_SuperTrack and C_SuperTrack.SetSuperTrackedUserWaypoint) == "function",
  }
  local mapId
  if C_Map and C_Map.GetBestMapForUnit then
    local ok, m = pcall(C_Map.GetBestMapForUnit, "player")
    if ok and type(m) == "number" and m > 0 then mapId = m end
  end
  mapId = mapId or 1429
  wayRes.mapId = mapId
  if wayRes.hasCanSetWaypoint then
    local ok, can = pcall(C_Map.CanSetUserWaypointOnMap, mapId)
    if ok then wayRes.canSetOnMap = can and true or false end
  end

  local function runWaypointTest()
    if not (wayRes.hasUiMapPoint and wayRes.hasSetUserWaypoint) then
      wayRes.setOk = false
      return
    end
    local hadPrev, prevPt, prevSuper = false, nil, false
    if C_Map.HasUserWaypoint and C_Map.GetUserWaypoint then
      local okHas, h = pcall(C_Map.HasUserWaypoint)
      if okHas and h then
        hadPrev = true
        local okPrev, pt = pcall(C_Map.GetUserWaypoint)
        if okPrev then prevPt = pt end
      end
    end
    if C_SuperTrack and C_SuperTrack.IsSuperTrackingUserWaypoint then
      local okSup, s = pcall(C_SuperTrack.IsSuperTrackingUserWaypoint)
      if okSup and s then prevSuper = true end
    end

    local okPt, pt = pcall(UiMapPoint.CreateFromCoordinates, mapId, 0.5, 0.5)
    if okPt and pt then
      local okSet, wasSet = pcall(C_Map.SetUserWaypoint, pt)
      wayRes.setOk = okSet and (wasSet ~= false) or false
      if wayRes.setOk then
        if C_Map.GetUserWaypointHyperlink then
          local okLnk, lnk = pcall(C_Map.GetUserWaypointHyperlink)
          wayRes.hyperlinkOk = okLnk and type(lnk) == "string" and lnk ~= ""
        end
        if wayRes.hasSuperTrack then
          local okST = pcall(C_SuperTrack.SetSuperTrackedUserWaypoint, true)
          wayRes.superTrackOk = okST and true or false
        end
      end
    else
      wayRes.setOk = false
    end

    if hadPrev and prevPt then
      pcall(C_Map.SetUserWaypoint, prevPt)
      if C_SuperTrack and C_SuperTrack.SetSuperTrackedUserWaypoint then
        pcall(C_SuperTrack.SetSuperTrackedUserWaypoint, prevSuper)
      end
    elseif C_Map.ClearUserWaypoint then
      pcall(C_Map.ClearUserWaypoint)
    end
  end

  if wayRes.canSetOnMap == false then
    wayRes.setOk = false
  elseif report.worldMapShown and C_Timer and type(C_Timer.After) == "function" then
    wayRes.deferredForOpenMap = true
    C_Timer.After(0, runWaypointTest)
  else
    runWaypointTest()
  end

  report.item = itemRes
  report.spell = spellRes
  report.quest = questRes
  report.waypoint = wayRes
  self.lastLinksReport = report
  if ns.db then ns.db.lastLinksProbe = report end

  local itemStatus = itemRes.hasLink and "ok" or (itemRes.requestedLoad and "loading" or "missing")
  local spellStatus = spellRes.byIdOk and (spellRes.hasLink and "ok" or "no-link") or (spellRes.requestedLoad and "loading" or "missing")
  local questStatus = (questRes.loggedTitleOk or questRes.unloggedTitle) and "ok" or (questRes.requestedLoad and "loading" or "missing")
  local wayStatus = wayRes.deferredForOpenMap and "deferred" or (wayRes.setOk and "ok" or "unavailable")
  local summary = string.format(
    L.PROBE_LINKS_SUMMARY or "Links probe: item=%s · spell=%s · quest=%s · way=%s (tomtom=%s, mapOpen=%s) — saved to SavedVariables.",
    itemStatus,
    spellStatus,
    questStatus,
    wayStatus,
    tostring(wayRes.hasTomTom),
    tostring(report.worldMapShown)
  )
  local ui = ns.Window or ns.UI
  if ui and type(ui.SetStatus) == "function" then
    pcall(ui.SetStatus, ui, summary)
  end
  return summary, report
end
