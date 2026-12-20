-- Unified non-nesting {{kind:...}} reply parser, addon-built hyperlink
-- renderer, waypoint click router (TomTom -> native UiMapPoint + SuperTrack),
-- and copy-only macro extractor (ADR-0006, ADR-0010, #27, #42).
-- Background (dated snapshot): docs/research/rich-reply-primitives.md.
-- Lua 5.1 compatible (no goto, bit32, or stdlib utf8).
local ADDON, ns = ...
local ADDON_ID = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"
local L = ns.L or {}

local RichText = {}
ns.RichText = RichText
RichText.ADDON_ID = ADDON_ID

local MAX_MACROS = 3
local MAX_MACRO_CHARS = 255
local MAX_BOLD_CHARS = 80
local MAX_HEADING_CHARS = 60
local MAX_STORED_MACROS = 200

RichText.pendingItems = {}
RichText.failedItems = {}
RichText.pendingSpells = {}
RichText.failedSpells = {}
RichText.pendingQuests = {}
RichText.failedQuests = {}
RichText.macros = {}
RichText.macroOrder = {}
RichText.macroByKey = {}
RichText.macroSeq = 0
RichText.wayMeta = {}
RichText.waitingData = nil
RichText.refreshQueued = nil

local function arg1(a, b)
  if a == RichText then return b end
  return a
end

local function trim(s)
  return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function escape(s)
  return (tostring(s or ""):gsub("|", "||"))
end

local function normName(s)
  return (tostring(s or ""):lower():gsub("%s+", " "):gsub("^ ", ""):gsub(" $", ""))
end

local function sameName(a, b)
  return normName(a) == normName(b)
end

local function sameSpellName(realName, tokenName)
  if sameName(realName, tokenName) then return true end
  local base = tostring(tokenName or ""):gsub("%s*%([^()]*%)$", "")
  return base ~= "" and sameName(realName, base)
end

-- Counts UTF-8 codepoints without relying on Lua 5.3's utf8 library.
local function utf8Len(s)
  local n = 0
  for i = 1, #s do
    local b = s:byte(i)
    if b < 128 or b >= 192 then n = n + 1 end
  end
  return n
end

local function themeTokens()
  if ns.Theme and not ns.Theme.initialized and type(ns.Theme.Init) == "function" then
    pcall(ns.Theme.Init, ns.Theme)
  end
  local tok = ns.Theme and ns.Theme.tokens
  local daylight = ns.Theme and type(ns.Theme.IsDaylight) == "function" and ns.Theme:IsDaylight()
  return {
    bold = (tok and tok.richBoldHex) or "ffd200",
    heading = (tok and tok.richHeadingHex) or "ffd200",
    way = (tok and tok.richWayHex) or "ffff00",
    quest = (tok and tok.richQuestHex) or "ffff00",
    action = (tok and tok.richActionHex) or (daylight and "7fb4e6" or "ffd200"),
    macroBody = (tok and tok.richMacroBodyHex) or (daylight and "c8d8e8" or "d8d4c8"),
  }
end

local function formatLink(linkType, display, ...)
  if LinkUtil and type(LinkUtil.FormatLink) == "function" then
    local ok, link = pcall(LinkUtil.FormatLink, linkType, display, ...)
    if ok and type(link) == "string" and link ~= "" then return link end
  end
  local parts = { tostring(linkType) }
  local n = select("#", ...)
  for i = 1, n do
    parts[#parts + 1] = tostring(select(i, ...))
  end
  return "|H" .. table.concat(parts, ":") .. "|h" .. tostring(display) .. "|h"
end

local function fmtCoord(n)
  local r = math.floor(n * 10 + 0.5) / 10
  if r == math.floor(r) then
    return string.format("%d", math.floor(r))
  end
  return string.format("%.1f", r)
end

local function markWaiting()
  RichText.waitingData = true
  if ns.Window then ns.Window.waitingItems = true end
end

local function queueRefresh()
  if not RichText.waitingData or RichText.refreshQueued then return end
  RichText.refreshQueued = true
  local function flush()
    RichText.refreshQueued = nil
    RichText.waitingData = nil
    if ns.Window then
      ns.Window.waitingItems = nil
      if ns.Window.IsShown and ns.Window:IsShown() then
        if ns.Window.IsCollapsed and ns.Window:IsCollapsed() then
          if ns.Window.RefreshHUD then ns.Window:RefreshHUD() end
        elseif ns.Window.RefreshConversation then
          ns.Window:RefreshConversation(true)
        end
      end
    end
  end
  if C_Timer and C_Timer.After then
    C_Timer.After(0.3, flush)
  else
    flush()
  end
end

function RichText.ResetCaches()
  RichText.pendingItems = {}
  RichText.failedItems = {}
  RichText.pendingSpells = {}
  RichText.failedSpells = {}
  RichText.pendingQuests = {}
  RichText.failedQuests = {}
  RichText.mapIndex = nil
  RichText.macros = {}
  RichText.macroOrder = {}
  RichText.macroByKey = {}
  RichText.macroSeq = 0
  RichText.wayMeta = {}
  RichText.waitingData = nil
  RichText.refreshQueued = nil
end

-- Zone-name -> uiMapID resolution (lazy, cached per session per #27 §9) --------

local function playerContinentId()
  if not (C_Map and C_Map.GetBestMapForUnit and C_Map.GetMapInfo) then return nil end
  local ok, mapID = pcall(C_Map.GetBestMapForUnit, "player")
  if not ok or not mapID then return nil end
  local continentType = Enum and Enum.UIMapType and Enum.UIMapType.Continent or 2
  local curId = mapID
  for _ = 1, 8 do
    local okInfo, info = pcall(C_Map.GetMapInfo, curId)
    if not okInfo or not info then break end
    if info.mapType == continentType then return info.mapID or curId end
    if not info.parentMapID or info.parentMapID <= 0 or info.parentMapID == curId then break end
    curId = info.parentMapID
  end
  return nil
end

local function findRootMapId()
  if not (C_Map and C_Map.GetMapInfo) then return nil end
  local worldType = Enum and Enum.UIMapType and Enum.UIMapType.World or 1
  local cosmicType = Enum and Enum.UIMapType and Enum.UIMapType.Cosmic or 0
  if C_Map.GetBestMapForUnit then
    local ok, curId = pcall(C_Map.GetBestMapForUnit, "player")
    if ok and curId then
      local lastGood = curId
      for _ = 1, 10 do
        local okInfo, info = pcall(C_Map.GetMapInfo, curId)
        if not okInfo or not info then break end
        lastGood = info.mapID or curId
        if info.mapType == worldType or info.mapType == cosmicType then
          return lastGood
        end
        if not info.parentMapID or info.parentMapID <= 0 or info.parentMapID == curId then
          return lastGood
        end
        curId = info.parentMapID
      end
      return lastGood
    end
  end
  for _, candidate in ipairs({ 946, 947 }) do
    local okInfo, info = pcall(C_Map.GetMapInfo, candidate)
    if okInfo and info then return info.mapID or candidate end
  end
  return nil
end

local function buildMapIndex()
  if RichText.mapIndex then return RichText.mapIndex end
  if not (C_Map and C_Map.GetMapChildrenInfo) then return nil end
  local rootId = findRootMapId()
  if not rootId then return nil end
  local ok, children = pcall(C_Map.GetMapChildrenInfo, rootId, nil, true)
  if not ok or type(children) ~= "table" or #children == 0 then return nil end

  local index = {}
  local function addEntry(info)
    if type(info) ~= "table" or not info.mapID or type(info.name) ~= "string" or info.name == "" then return end
    local key = normName(info.name)
    index[key] = index[key] or {}
    for _, existing in ipairs(index[key]) do
      if existing.mapID == info.mapID then return end
    end
    index[key][#index[key] + 1] = {
      mapID = info.mapID,
      mapType = info.mapType,
      parentMapID = info.parentMapID,
      name = info.name,
    }
  end

  if C_Map.GetMapInfo then
    local okRoot, rootInfo = pcall(C_Map.GetMapInfo, rootId)
    if okRoot and rootInfo then addEntry(rootInfo) end
  end
  for _, child in ipairs(children) do
    addEntry(child)
  end

  if next(index) then
    RichText.mapIndex = index
    return index
  end
  return nil
end

local function resolveMap(mapSpec)
  mapSpec = trim(mapSpec)
  if mapSpec == "" then return nil, nil end
  if mapSpec:match("^%d+$") then
    local id = tonumber(mapSpec)
    if id and C_Map and C_Map.GetMapInfo then
      local ok, info = pcall(C_Map.GetMapInfo, id)
      if ok and type(info) == "table" then
        return id, info.name
      end
    end
    return nil, nil
  end

  local index = buildMapIndex()
  if not index then return nil, nil end
  local matches = index[normName(mapSpec)]
  if not matches or #matches == 0 then return nil, nil end
  if #matches == 1 then
    return matches[1].mapID, matches[1].name
  end

  local zoneType = Enum and Enum.UIMapType and Enum.UIMapType.Zone or 3
  local zones = {}
  for _, m in ipairs(matches) do
    if m.mapType == zoneType then zones[#zones + 1] = m end
  end
  if #zones == 1 then
    return zones[1].mapID, zones[1].name
  end

  local pool = (#zones > 0) and zones or matches
  local contId = playerContinentId()
  if contId then
    local onCont = {}
    for _, m in ipairs(pool) do
      if m.parentMapID == contId then onCont[#onCont + 1] = m end
    end
    if #onCont == 1 then
      return onCont[1].mapID, onCont[1].name
    end
  end
  -- Ambiguous map name: degrade safely to plain text.
  return nil, nil
end

-- Primitive renderers ---------------------------------------------------------

local function renderItem(body)
  local idStr, name = body:match("^(%d+)|([^|{}\n]+)$")
  if not idStr then return nil end
  local id = tonumber(idStr)
  local trimmed = trim(name)
  if not id or #idStr > 10 or trimmed == "" or utf8Len(trimmed) > 80 then return nil end

  local fallback = escape(name)
  if RichText.failedItems[id] then return fallback end
  if C_Item and type(C_Item.DoesItemExistByID) == "function" then
    local okExist, exists = pcall(C_Item.DoesItemExistByID, id)
    if okExist and exists == false then
      RichText.failedItems[id] = true
      return fallback
    end
  end

  local getItemInfo = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  if type(getItemInfo) ~= "function" then return fallback end
  local ok, realName, link = pcall(getItemInfo, id)
  if not ok then return fallback end
  if not realName then
    if C_Item and type(C_Item.RequestLoadItemDataByID) == "function" then
      pcall(C_Item.RequestLoadItemDataByID, id)
    end
    RichText.pendingItems[id] = true
    markWaiting()
    return fallback
  end
  if sameName(realName, name) and type(link) == "string" and link ~= "" then
    return link
  end
  return fallback
end

local function buildSpellLink(spellID, realName)
  if C_Spell and type(C_Spell.GetSpellLink) == "function" then
    local ok, link = pcall(C_Spell.GetSpellLink, spellID)
    if ok and type(link) == "string" and link ~= "" then return link end
  end
  return "|cff71d5ff" .. formatLink("spell", "[" .. escape(realName) .. "]", spellID) .. "|r"
end

local function renderSpell(body)
  if not C_Spell then
    -- Fallback when C_Spell is absent (degrade to name)
    local _, nameOnly = body:match("^(%d+)|([^|{}\n]+)$")
    if nameOnly then return escape(nameOnly) end
    if body:find("|", 1, true) then return nil end
    return escape(body)
  end

  local idStr, name = body:match("^(%d+)|([^|{}\n]+)$")
  if idStr then
    local id = tonumber(idStr)
    local trimmed = trim(name)
    if not id or #idStr > 10 or trimmed == "" or utf8Len(trimmed) > 80 then return nil end
    local fallback = escape(name)
    if RichText.failedSpells[id] then return fallback end
    if type(C_Spell.DoesSpellExist) == "function" then
      local okEx, exists = pcall(C_Spell.DoesSpellExist, id)
      if okEx and exists == false then
        RichText.failedSpells[id] = true
        return fallback
      end
    end
    local realName
    if type(C_Spell.GetSpellName) == "function" then
      local ok, res = pcall(C_Spell.GetSpellName, id)
      if ok then realName = res end
    end
    if not realName and type(C_Spell.GetSpellInfo) == "function" then
      local ok, info = pcall(C_Spell.GetSpellInfo, id)
      if ok and type(info) == "table" then realName = info.name end
    end
    if not realName or realName == "" then
      if type(C_Spell.RequestLoadSpellData) == "function" then
        pcall(C_Spell.RequestLoadSpellData, id)
      end
      RichText.pendingSpells[id] = true
      markWaiting()
      return fallback
    end
    if sameSpellName(realName, name) then
      return buildSpellLink(id, realName)
    end
    return fallback
  end

  -- Name-only form {{spell:Name}}
  if body:find("|", 1, true) then return nil end
  local trimmed = trim(body)
  if trimmed == "" or utf8Len(trimmed) > 80 then return nil end
  local fallback = escape(body)
  if type(C_Spell.GetSpellInfo) == "function" then
    local queryName = trimmed:gsub("%s*%([^()]*%)$", "")
    local ok, info = pcall(C_Spell.GetSpellInfo, trimmed)
    if (not ok or type(info) ~= "table" or not info.spellID) and queryName ~= "" and queryName ~= trimmed then
      ok, info = pcall(C_Spell.GetSpellInfo, queryName)
    end
    if ok and type(info) == "table" and type(info.spellID) == "number" and info.spellID > 0 and sameSpellName(info.name, trimmed) then
      return buildSpellLink(info.spellID, info.name)
    end
  end
  return fallback
end

local function renderQuest(body)
  local idStr, title = body:match("^(%d+)|([^|{}\n]+)$")
  if not idStr then return nil end
  local id = tonumber(idStr)
  local trimmed = trim(title)
  if not id or #idStr > 10 or trimmed == "" or utf8Len(trimmed) > 80 then return nil end
  local fallback = escape(title)
  if RichText.failedQuests[id] then return fallback end

  local realTitle
  if C_QuestLog and type(C_QuestLog.GetTitleForQuestID) == "function" then
    local ok, t = pcall(C_QuestLog.GetTitleForQuestID, id)
    if ok and type(t) == "string" and t ~= "" then realTitle = t end
  end
  if not realTitle then
    if C_QuestLog and type(C_QuestLog.RequestLoadQuestByID) == "function" then
      pcall(C_QuestLog.RequestLoadQuestByID, id)
    end
    RichText.pendingQuests[id] = true
    markWaiting()
    return fallback
  end
  if not sameName(realTitle, title) then
    return fallback
  end

  if type(GetQuestLink) == "function" then
    local ok, link = pcall(GetQuestLink, id)
    if ok and type(link) == "string" and link ~= "" then return link end
  end
  local tok = themeTokens()
  return "|cff" .. tok.quest .. formatLink("quest", "[" .. escape(realTitle) .. "]", id, -1) .. "|r"
end

local function parseWayBody(body)
  local parts = {}
  local pos = 1
  while true do
    local idx = body:find("|", pos, true)
    if not idx then
      parts[#parts + 1] = body:sub(pos)
      break
    end
    parts[#parts + 1] = body:sub(pos, idx - 1)
    pos = idx + 1
  end

  local mapSpec, xStr, yStr, label
  if #parts == 1 then
    mapSpec, xStr, yStr = parts[1]:match("^([^:|]+):([%d%.]+):([%d%.]+)$")
  elseif #parts == 2 then
    local m, xs, ys = parts[1]:match("^([^:|]+):([%d%.]+):([%d%.]+)$")
    if m then
      mapSpec, xStr, yStr, label = m, xs, ys, parts[2]
    else
      mapSpec = parts[1]
      xStr, yStr = parts[2]:match("^%s*([%d%.]+)%s*,%s*([%d%.]+)%s*$")
    end
  elseif #parts == 3 then
    mapSpec = parts[1]
    xStr, yStr = parts[2]:match("^%s*([%d%.]+)%s*,%s*([%d%.]+)%s*$")
    label = parts[3]
  else
    return nil
  end

  mapSpec = mapSpec and trim(mapSpec)
  if not mapSpec or mapSpec == "" or not xStr or not yStr then return nil end
  if not xStr:match("^%d+%.?%d*$") or not yStr:match("^%d+%.?%d*$") then return nil end
  local x, y = tonumber(xStr), tonumber(yStr)
  if not x or not y then return nil end
  if label ~= nil then
    label = trim(label)
    if label == "" then label = nil end
  end
  return {
    mapSpec = mapSpec,
    x = x,
    y = y,
    invalid = (x <= 0 or x > 100 or y <= 0 or y > 100),
    coordStr = fmtCoord(x) .. ", " .. fmtCoord(y),
    label = label,
  }
end

local function wayPlainText(parsed, resolvedZone)
  if parsed.label then
    return parsed.label .. " (" .. parsed.coordStr .. ")"
  end
  if resolvedZone and resolvedZone ~= "" then
    return resolvedZone .. " (" .. parsed.coordStr .. ")"
  end
  if not parsed.mapSpec:match("^%d+$") then
    return parsed.mapSpec .. " (" .. parsed.coordStr .. ")"
  end
  return parsed.coordStr
end

local function renderWay(body)
  local parsed = parseWayBody(body)
  if not parsed then return nil end
  local fallback = escape(wayPlainText(parsed, nil))
  if parsed.invalid then return fallback end

  local mapId, resolvedZone = resolveMap(parsed.mapSpec)
  if not mapId then return fallback end

  local hasTomTom = type(_G.TomTom) == "table" and type(_G.TomTom.AddWaypoint) == "function"
  if not hasTomTom and C_Map and type(C_Map.CanSetUserWaypointOnMap) == "function" then
    local okCan, can = pcall(C_Map.CanSetUserWaypointOnMap, mapId)
    if okCan and can == false then return fallback end
  end

  local xScaled = math.floor(parsed.x * 100 + 0.5)
  local yScaled = math.floor(parsed.y * 100 + 0.5)
  local display = wayPlainText(parsed, resolvedZone)
  local key = tostring(mapId) .. ":" .. tostring(xScaled) .. ":" .. tostring(yScaled)
  RichText.wayMeta[key] = {
    title = parsed.label or resolvedZone or parsed.coordStr,
    display = display,
    coordStr = parsed.coordStr,
  }
  local tok = themeTokens()
  return "|cff" .. tok.way .. formatLink("addon", "[" .. escape(display) .. "]", ADDON_ID, "way", mapId, xScaled, yScaled) .. "|r"
end

-- Macro registry & validation -------------------------------------------------

local function registerMacro(label, body)
  local key = (label or "") .. "\0" .. body
  local existingId = RichText.macroByKey[key]
  if existingId and RichText.macros[existingId] then
    return existingId
  end
  RichText.macroSeq = RichText.macroSeq + 1
  local id = RichText.macroSeq
  RichText.macros[id] = { id = id, label = label, body = body }
  RichText.macroByKey[key] = id
  RichText.macroOrder[#RichText.macroOrder + 1] = { id = id, key = key }
  while #RichText.macroOrder > MAX_STORED_MACROS do
    local old = table.remove(RichText.macroOrder, 1)
    RichText.macros[old.id] = nil
    RichText.macroByKey[old.key] = nil
  end
  return id
end

local function isValidMacroBody(body)
  if type(body) ~= "string" or body == "" or #body > MAX_MACRO_CHARS then return false end
  if body:find("|", 1, true) then return false end
  if body:find("{{", 1, true) or body:find("}}", 1, true) then return false end
  local count = 0
  for line in (body .. "\n"):gmatch("([^\n]*)\n") do
    local first = trim(line):sub(1, 1)
    if first ~= "/" and first ~= "#" then return false end
    count = count + 1
  end
  return count > 0
end

local function parseMacroOpenLine(trimmedLine)
  if trimmedLine == "{{macro}}" then
    return true, nil
  end
  local sep, lbl = trimmedLine:match("^{{macro([:|])([^{}|\n]+)}}$")
  if sep then
    lbl = trim(lbl)
    return true, (lbl ~= "" and lbl or nil)
  end
  return false, nil
end

local function renderMacroBlock(label, body, isValid)
  if not isValid then
    return escape(body)
  end
  local id = registerMacro(label, body)
  local tok = themeTokens()
  local title = escape(label or L.COPY_MACRO or "Macro")
  local copyWord = escape(L.RICH_MACRO_COPY_LINK or L.COPY_MACRO or "Copy macro")
  local copyLink = "|cff" .. tok.action .. formatLink("addon", "[" .. copyWord .. "]", ADDON_ID, "copy", id) .. "|r"
  return "|cff" .. tok.bold .. title .. "|r  " .. copyLink .. "\n|cff" .. tok.macroBody .. escape(body) .. "|r"
end

local function plainMacroBlock(label, body)
  if label and label ~= "" then
    return label .. ":\n" .. body
  end
  return body
end

-- Nested / unknown degradation helpers ----------------------------------------

local function findBalancedEnd(s, startPos)
  local depth = 0
  local i = startPos
  while i <= #s - 1 do
    local pair = s:sub(i, i + 1)
    if pair == "{{" then
      depth = depth + 1
      i = i + 2
    elseif pair == "}}" then
      depth = depth - 1
      if depth == 0 then return i end
      i = i + 2
    else
      i = i + 1
    end
  end
  return nil
end

local function lastPipeField(s)
  local lastPipe = s:match("^.*()|")
  return lastPipe and s:sub(lastPipe + 1) or s
end

local function flattenTokens(s)
  local out = {}
  local pos = 1
  while pos <= #s do
    local a = s:find("{{", pos, true)
    if not a then
      out[#out + 1] = s:sub(pos)
      break
    end
    if a > pos then out[#out + 1] = s:sub(pos, a - 1) end
    local closePos = findBalancedEnd(s, a)
    if not closePos then
      out[#out + 1] = "{{"
      pos = a + 2
    else
      local inner = s:sub(a + 2, closePos - 1)
      local _, rest = inner:match("^(%a+):(.*)$")
      local body = rest or inner
      out[#out + 1] = lastPipeField(flattenTokens(body))
      pos = closePos + 2
    end
  end
  return table.concat(out)
end

-- Single-line inline token scanner --------------------------------------------

local function parseSingleLineMacro(body)
  local label, mBody
  local bar = body:find("|", 1, true)
  if bar then
    local left = trim(body:sub(1, bar - 1))
    local right = trim(body:sub(bar + 1))
    if left:sub(1, 1) == "/" or left:sub(1, 1) == "#" then
      mBody = trim(body)
    else
      label = left ~= "" and left or nil
      mBody = right
    end
  else
    mBody = trim(body)
  end
  return label, mBody
end

local function formatLine(line, macroState)
  local trimmedLine = trim(line)
  local tok = themeTokens()
  local out = {}
  local pos = 1

  while pos <= #line do
    local a = line:find("{{", pos, true)
    if not a then
      out[#out + 1] = escape(line:sub(pos))
      break
    end
    if a > pos then
      out[#out + 1] = escape(line:sub(pos, a - 1))
    end

    local closePos = findBalancedEnd(line, a)
    if not closePos then
      out[#out + 1] = "{{"
      pos = a + 2
    else
      local rawToken = line:sub(a, closePos + 1)
      local inner = line:sub(a + 2, closePos - 1)
      local hasInnerBraces = inner:find("{{", 1, true) ~= nil or inner:find("{", 1, true) ~= nil or inner:find("}", 1, true) ~= nil
      local kind, sep, body = inner:match("^(%a+)([:|])(.*)$")

      if hasInnerBraces then
        -- Unwrap outer b/h cleanly so inner valid tokens survive; flatten other nested tokens.
        if kind and sep == ":" and (kind == "b" or kind == "h") then
          out[#out + 1] = formatLine(body, macroState)
        else
          out[#out + 1] = escape(flattenTokens(rawToken))
        end
        pos = closePos + 2
      elseif not kind then
        out[#out + 1] = escape(lastPipeField(inner))
        pos = closePos + 2
      elseif sep == "|" then
        if kind == "macro" then
          local mBody = trim(body)
          local valid = macroState.count < MAX_MACROS and isValidMacroBody(mBody)
          if valid then macroState.count = macroState.count + 1 end
          out[#out + 1] = renderMacroBlock(nil, mBody, valid)
        else
          out[#out + 1] = escape(lastPipeField(inner))
        end
        pos = closePos + 2
      elseif kind == "item" then
        out[#out + 1] = renderItem(body) or escape(lastPipeField(body))
        pos = closePos + 2
      elseif kind == "spell" then
        out[#out + 1] = renderSpell(body) or escape(lastPipeField(body))
        pos = closePos + 2
      elseif kind == "quest" then
        out[#out + 1] = renderQuest(body) or escape(lastPipeField(body))
        pos = closePos + 2
      elseif kind == "way" then
        out[#out + 1] = renderWay(body) or escape(lastPipeField(body))
        pos = closePos + 2
      elseif kind == "b" then
        local t = trim(body)
        if t ~= "" and not body:find("|", 1, true) and utf8Len(t) <= MAX_BOLD_CHARS then
          out[#out + 1] = "|cff" .. tok.bold .. escape(body) .. "|r"
        else
          out[#out + 1] = escape(lastPipeField(body))
        end
        pos = closePos + 2
      elseif kind == "h" then
        local t = trim(body)
        if trimmedLine == rawToken and t ~= "" and not body:find("|", 1, true) and utf8Len(t) <= MAX_HEADING_CHARS then
          out[#out + 1] = "|cff" .. tok.heading .. escape(body) .. "|r"
        else
          out[#out + 1] = escape(lastPipeField(body))
        end
        pos = closePos + 2
      elseif kind == "macro" then
        local label, mBody = parseSingleLineMacro(body)
        local valid = macroState.count < MAX_MACROS and isValidMacroBody(mBody)
        if valid then macroState.count = macroState.count + 1 end
        out[#out + 1] = renderMacroBlock(label, mBody, valid)
        pos = closePos + 2
      else
        out[#out + 1] = escape(lastPipeField(body))
        pos = closePos + 2
      end
    end
  end

  return table.concat(out)
end

local function plainLine(line)
  local out = {}
  local pos = 1

  while pos <= #line do
    local a = line:find("{{", pos, true)
    if not a then
      out[#out + 1] = line:sub(pos)
      break
    end
    if a > pos then
      out[#out + 1] = line:sub(pos, a - 1)
    end

    local closePos = findBalancedEnd(line, a)
    if not closePos then
      out[#out + 1] = "{{"
      pos = a + 2
    else
      local rawToken = line:sub(a, closePos + 1)
      local inner = line:sub(a + 2, closePos - 1)
      local hasInnerBraces = inner:find("{{", 1, true) ~= nil or inner:find("{", 1, true) ~= nil or inner:find("}", 1, true) ~= nil
      local kind, sep, body = inner:match("^(%a+)([:|])(.*)$")

      if hasInnerBraces then
        if kind and sep == ":" and (kind == "b" or kind == "h") then
          out[#out + 1] = plainLine(body)
        else
          out[#out + 1] = flattenTokens(rawToken)
        end
        pos = closePos + 2
      elseif not kind then
        out[#out + 1] = lastPipeField(inner)
        pos = closePos + 2
      elseif sep == "|" then
        if kind == "macro" then
          out[#out + 1] = trim(body)
        else
          out[#out + 1] = lastPipeField(inner)
        end
        pos = closePos + 2
      elseif kind == "item" or kind == "quest" then
        local idStr, name = body:match("^(%d+)|([^|{}\n]+)$")
        if idStr and #idStr <= 10 and trim(name) ~= "" then
          out[#out + 1] = "[" .. name .. "]"
        else
          out[#out + 1] = lastPipeField(body)
        end
        pos = closePos + 2
      elseif kind == "spell" then
        local idStr, name = body:match("^(%d+)|([^|{}\n]+)$")
        if idStr and #idStr <= 10 and trim(name) ~= "" then
          out[#out + 1] = "[" .. name .. "]"
        elseif not body:find("|", 1, true) and trim(body) ~= "" then
          out[#out + 1] = "[" .. body .. "]"
        else
          out[#out + 1] = lastPipeField(body)
        end
        pos = closePos + 2
      elseif kind == "way" then
        local parsed = parseWayBody(body)
        out[#out + 1] = parsed and wayPlainText(parsed, nil) or lastPipeField(body)
        pos = closePos + 2
      elseif kind == "b" or kind == "h" then
        if not body:find("|", 1, true) then
          out[#out + 1] = body
        else
          out[#out + 1] = lastPipeField(body)
        end
        pos = closePos + 2
      elseif kind == "macro" then
        local label, mBody = parseSingleLineMacro(body)
        if label and label ~= "" and mBody ~= "" then
          out[#out + 1] = label .. ": " .. mBody
        else
          out[#out + 1] = mBody
        end
        pos = closePos + 2
      else
        out[#out + 1] = lastPipeField(body)
        pos = closePos + 2
      end
    end
  end

  return table.concat(out)
end

-- Splits normalized text into lines and pairs multiline {{macro...}}...{{/macro}} blocks.
local function splitLines(s)
  s = tostring(s or ""):gsub("\r\n", "\n"):gsub("\r", "\n")
  local lines = {}
  local pos = 1
  while true do
    local idx = s:find("\n", pos, true)
    if not idx then
      lines[#lines + 1] = s:sub(pos)
      break
    end
    lines[#lines + 1] = s:sub(pos, idx - 1)
    pos = idx + 1
  end
  return lines
end

local function findClosingMacro(lines, startIdx)
  for j = startIdx + 1, #lines do
    local t = trim(lines[j])
    if t == "{{/macro}}" then return j end
    local isOpen = parseMacroOpenLine(t)
    if isOpen then return nil end
  end
  return nil
end

function RichText.Format(a, b)
  local s = arg1(a, b)
  local lines = splitLines(s)
  local out = {}
  local macroState = { count = 0 }
  local i = 1
  while i <= #lines do
    local t = trim(lines[i])
    local isOpen, label = parseMacroOpenLine(t)
    local closeIdx = isOpen and findClosingMacro(lines, i) or nil
    if closeIdx then
      local bodyLines = {}
      for k = i + 1, closeIdx - 1 do
        bodyLines[#bodyLines + 1] = lines[k]
      end
      local body = trim(table.concat(bodyLines, "\n"))
      local valid = macroState.count < MAX_MACROS and isValidMacroBody(body)
      if valid then macroState.count = macroState.count + 1 end
      out[#out + 1] = renderMacroBlock(label, body, valid)
      i = closeIdx + 1
    else
      out[#out + 1] = formatLine(lines[i], macroState)
      i = i + 1
    end
  end
  return table.concat(out, "\n")
end

function RichText.Plain(a, b)
  local s = arg1(a, b)
  local lines = splitLines(s)
  local out = {}
  local i = 1
  while i <= #lines do
    local t = trim(lines[i])
    local isOpen, label = parseMacroOpenLine(t)
    local closeIdx = isOpen and findClosingMacro(lines, i) or nil
    if closeIdx then
      local bodyLines = {}
      for k = i + 1, closeIdx - 1 do
        bodyLines[#bodyLines + 1] = lines[k]
      end
      local body = trim(table.concat(bodyLines, "\n"))
      out[#out + 1] = plainMacroBlock(label, body)
      i = closeIdx + 1
    else
      out[#out + 1] = plainLine(lines[i])
      i = i + 1
    end
  end
  return table.concat(out, "\n")
end

function RichText.ExtractMacros(a, b)
  local s = arg1(a, b)
  local lines = splitLines(s)
  local macros = {}
  local i = 1
  while i <= #lines do
    local t = trim(lines[i])
    local isOpen, label = parseMacroOpenLine(t)
    local closeIdx = isOpen and findClosingMacro(lines, i) or nil
    if closeIdx then
      if #macros < MAX_MACROS then
        local bodyLines = {}
        for k = i + 1, closeIdx - 1 do
          bodyLines[#bodyLines + 1] = lines[k]
        end
        local body = trim(table.concat(bodyLines, "\n"))
        if isValidMacroBody(body) then
          local id = registerMacro(label, body)
          macros[#macros + 1] = { id = id, label = label, body = body }
        end
      end
      i = closeIdx + 1
    else
      local line = lines[i]
      local pos = 1
      while pos <= #line do
        local startPos = line:find("{{", pos, true)
        if not startPos then break end
        local closePos = findBalancedEnd(line, startPos)
        if not closePos then
          pos = startPos + 2
        else
          local inner = line:sub(startPos + 2, closePos - 1)
          local hasInner = inner:find("{", 1, true) ~= nil or inner:find("}", 1, true) ~= nil
          local kind, sep, body = inner:match("^(%a+)([:|])(.*)$")
          if not hasInner and kind == "macro" and #macros < MAX_MACROS then
            local mLabel, mBody
            if sep == "|" then
              mLabel, mBody = nil, trim(body)
            else
              mLabel, mBody = parseSingleLineMacro(body)
            end
            if isValidMacroBody(mBody) then
              local id = registerMacro(mLabel, mBody)
              macros[#macros + 1] = { id = id, label = mLabel, body = mBody }
            end
          end
          pos = closePos + 2
        end
      end
      i = i + 1
    end
  end
  return macros
end

-- Waypoint click router & local link handler ----------------------------------

local function setStatus(msg)
  if ns.Window and type(ns.Window.SetStatus) == "function" then
    pcall(ns.Window.SetStatus, ns.Window, msg)
  end
end

local function maybeShiftInsertWaypointLink()
  local shifted = (type(IsModifiedClick) == "function" and IsModifiedClick("CHATLINK"))
    or (type(IsShiftKeyDown) == "function" and IsShiftKeyDown())
  if not shifted then return end
  local activeEdit = type(ChatEdit_GetActiveWindow) == "function" and ChatEdit_GetActiveWindow() or nil
  if not activeEdit then return end -- Never call ChatFrame_OpenChat from addon code.
  if C_Map and type(C_Map.GetUserWaypointHyperlink) == "function" then
    local ok, pinLink = pcall(C_Map.GetUserWaypointHyperlink)
    if ok and type(pinLink) == "string" and pinLink ~= "" then
      if ChatFrameUtil and type(ChatFrameUtil.InsertLink) == "function" then
        pcall(ChatFrameUtil.InsertLink, pinLink)
      elseif type(ChatEdit_InsertLink) == "function" then
        pcall(ChatEdit_InsertLink, pinLink)
      end
    end
  end
end

function RichText.SetWaypoint(selfOrMapId, a, b, c, d)
  local mapId, x01, y01, label
  if selfOrMapId == RichText then
    mapId, x01, y01, label = a, b, c, d
  else
    mapId, x01, y01, label = selfOrMapId, a, b, c
  end
  mapId = tonumber(mapId)
  x01 = tonumber(x01)
  y01 = tonumber(y01)
  if not mapId or not x01 or not y01 then return false, "invalid" end

  if type(_G.TomTom) == "table" and type(_G.TomTom.AddWaypoint) == "function" then
    local ok = pcall(_G.TomTom.AddWaypoint, _G.TomTom, mapId, x01, y01, {
      title = label,
      from = ADDON_ID,
      persistent = false,
      minimap = true,
      world = true,
      crazy = true,
    })
    if ok then
      setStatus(string.format(L.RICH_WAYPOINT_TOMTOM or "TomTom waypoint set: %s", label or ""))
      return true, "tomtom"
    end
  end

  if C_Map and type(C_Map.CanSetUserWaypointOnMap) == "function" then
    local okCan, can = pcall(C_Map.CanSetUserWaypointOnMap, mapId)
    if okCan and can == false then
      setStatus(L.RICH_WAYPOINT_UNSUPPORTED or "Can't pin that here.")
      return false, "unsupported"
    end
  end

  if not (UiMapPoint and type(UiMapPoint.CreateFromCoordinates) == "function" and C_Map and type(C_Map.SetUserWaypoint) == "function") then
    return false, "no_api"
  end

  local function applyNative()
    local okPt, pt = pcall(UiMapPoint.CreateFromCoordinates, mapId, x01, y01)
    if not okPt or not pt then return false, "point_failed" end
    local okSet, wasSet = pcall(C_Map.SetUserWaypoint, pt)
    if not okSet or wasSet == false then
      setStatus(L.RICH_WAYPOINT_UNSUPPORTED or "Can't pin that here.")
      return false, "unsupported"
    end
    if C_SuperTrack and type(C_SuperTrack.SetSuperTrackedUserWaypoint) == "function" then
      pcall(C_SuperTrack.SetSuperTrackedUserWaypoint, true)
    end
    maybeShiftInsertWaypointLink()
    setStatus(string.format(L.RICH_WAYPOINT_SET or "Map pin set: %s", label or ""))
    return true, "native"
  end

  local mapShown = type(_G.WorldMapFrame) == "table"
    and type(_G.WorldMapFrame.IsShown) == "function"
    and _G.WorldMapFrame:IsShown() == true
  -- Defer off click stack when WorldMapFrame is open to avoid USER_WAYPOINT_UPDATED synchronous taint.
  if mapShown and C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(0, applyNative)
    return true, "native-deferred"
  end

  return applyNative()
end

function RichText.HandleLink(selfOrLink, a, b, c, d)
  local link, linkText
  if selfOrLink == RichText then
    link, linkText = a, b
  else
    link, linkText = selfOrLink, a
  end
  if type(link) ~= "string" then return false end
  local prefix = "addon:" .. ADDON_ID .. ":"
  if link:sub(1, #prefix) ~= prefix then return false end
  local rest = link:sub(#prefix + 1)

  local mapStr, xsStr, ysStr = rest:match("^way:(%d+):(%d+):(%d+)$")
  if mapStr then
    local mapId = tonumber(mapStr)
    local xScaled = tonumber(xsStr)
    local yScaled = tonumber(ysStr)
    local key = mapStr .. ":" .. xsStr .. ":" .. ysStr
    local meta = RichText.wayMeta[key]
    local label = (meta and meta.title)
      or (type(linkText) == "string" and linkText:gsub("^%[", ""):gsub("%]$", ""))
      or nil
    RichText:SetWaypoint(mapId, xScaled / 10000, yScaled / 10000, label)
    return true
  end

  local copyIdStr = rest:match("^copy:(%d+)$")
  if copyIdStr then
    local m = RichText.macros[tonumber(copyIdStr)]
    if m and ns.Window and type(ns.Window.ShowCopy) == "function" then
      local heading = m.label and string.format(L.COPY_MACRO_HEADING or "Copy macro: %s", m.label)
        or (L.COPY_MACRO or "Copy macro")
      ns.Window:ShowCopy(m.body, heading)
    end
    return true
  end

  -- The chat-frame echo's [open] / [reply] links (#58).
  local kind, chatId = rest:match("^(%a+):([%w_%-]+)$")
  if (kind == "open" or kind == "reply") and ns.Window and type(ns.Window.OpenChat) == "function" then
    pcall(ns.Window.OpenChat, ns.Window, chatId, kind == "reply")
    return true
  end

  return true
end

function RichText.ShowTooltip(selfOrOwner, a, b, c)
  local owner, link
  if selfOrOwner == RichText then
    owner, link = a, b
  else
    owner, link = selfOrOwner, a
  end
  if not GameTooltip or type(link) ~= "string" then return false end
  local prefix = "addon:" .. ADDON_ID .. ":"
  if link:sub(1, #prefix) ~= prefix then return false end
  local rest = link:sub(#prefix + 1)

  local mapStr, xsStr, ysStr = rest:match("^way:(%d+):(%d+):(%d+)$")
  if mapStr then
    local meta = RichText.wayMeta[mapStr .. ":" .. xsStr .. ":" .. ysStr]
    local hasTomTom = type(_G.TomTom) == "table" and type(_G.TomTom.AddWaypoint) == "function"
    GameTooltip:SetOwner(owner, "ANCHOR_CURSOR")
    GameTooltip:AddLine((meta and meta.display) or "Waypoint")
    GameTooltip:AddLine(hasTomTom and (L.RICH_WAYPOINT_TIP_TOMTOM or "Click to set a TomTom waypoint.")
      or (L.RICH_WAYPOINT_TIP_NATIVE or "Click to set a map pin."), 1, 1, 1, true)
    GameTooltip:Show()
    return true
  end

  local copyIdStr = rest:match("^copy:(%d+)$")
  if copyIdStr then
    local m = RichText.macros[tonumber(copyIdStr)]
    GameTooltip:SetOwner(owner, "ANCHOR_CURSOR")
    GameTooltip:AddLine((m and m.label) or (L.COPY_MACRO or "Copy macro"))
    GameTooltip:AddLine(L.RICH_MACRO_COPY_TIP or "Click to open the copy box (Ctrl+C). Macros are never created or run automatically.", 1, 1, 1, true)
    GameTooltip:Show()
    return true
  end

  if GameTooltip.Hide then GameTooltip:Hide() end
  return true
end

local function onSetItemRef(a, b, c, d, e)
  if a == RichText then
    RichText:HandleLink(b, c, d, e)
  else
    RichText:HandleLink(a, b, c, d)
  end
end

function RichText:RegisterLinkHandler()
  if EventRegistry and type(EventRegistry.RegisterCallback) == "function" then
    if self.registeredRegistry ~= EventRegistry then
      local ok = pcall(EventRegistry.RegisterCallback, EventRegistry, "SetItemRef", onSetItemRef, RichText)
      if ok then
        self.registeredRegistry = EventRegistry
        return true
      end
    else
      return true
    end
  end
  if type(hooksecurefunc) == "function" and type(_G.SetItemRef) == "function" then
    if self.hookedSetItemRef ~= _G.SetItemRef then
      local ok = pcall(hooksecurefunc, "SetItemRef", function(link, text, button, frame)
        RichText:HandleLink(link, text, button, frame)
      end)
      if ok then
        self.hookedSetItemRef = _G.SetItemRef
        return true
      end
    else
      return true
    end
  end
  return false
end

RichText:RegisterLinkHandler()

-- Async data-load watcher -----------------------------------------------------

local dataEvents = CreateFrame and CreateFrame("Frame")
if dataEvents then
  for _, ev in ipairs({ "GET_ITEM_INFO_RECEIVED", "ITEM_DATA_LOAD_RESULT", "SPELL_DATA_LOAD_RESULT", "QUEST_DATA_LOAD_RESULT" }) do
    pcall(dataEvents.RegisterEvent, dataEvents, ev)
  end
  dataEvents:SetScript("OnEvent", function(_, event, arg1, arg2)
    if event == "GET_ITEM_INFO_RECEIVED" then
      local id = tonumber(arg1)
      if id then RichText.pendingItems[id] = nil end
      queueRefresh()
    elseif event == "ITEM_DATA_LOAD_RESULT" then
      local id = tonumber(arg1)
      if id then
        RichText.pendingItems[id] = nil
        if arg2 == false then RichText.failedItems[id] = true end
      end
      if arg2 ~= false then queueRefresh() end
    elseif event == "SPELL_DATA_LOAD_RESULT" then
      local id = tonumber(arg1)
      if id then
        RichText.pendingSpells[id] = nil
        if arg2 == false then RichText.failedSpells[id] = true end
      end
      if arg2 ~= false then queueRefresh() end
    elseif event == "QUEST_DATA_LOAD_RESULT" then
      local id = tonumber(arg1)
      if id then
        RichText.pendingQuests[id] = nil
        if arg2 == false then RichText.failedQuests[id] = true end
      end
      if arg2 ~= false then queueRefresh() end
    end
  end)
end
