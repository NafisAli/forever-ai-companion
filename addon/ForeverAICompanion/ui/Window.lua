-- Lore-native Companion Window + Compact HUD (ADR-0010, ADR-0012).
-- Single frame tree that switches between the expanded Companion Window and
-- the collapsed Compact HUD through ns.Theme, replacing monolithic UI.lua.
-- Aliased to ns.UI for existing Core/Live/Button callers and tests.
local ADDON, ns = ...
local L = ns.L

local floor, max, min = math.floor, math.max, math.min

local Window = {}
ns.Window = Window
ns.UI = Window

local BACKDROP = BackdropTemplateMixin and "BackdropTemplate" or nil
local DEFAULTS = { width = 760, height = 500, fontSize = 13, sidebar = true }
local MIN_W, MIN_H = 580, 420
local SIDEBAR_DEFAULT_W = 228
local SIDEBAR_MIN_W = 180
local SIDEBAR_MAX_W = 360
local MAIN_MIN_W = 320
local LIST_SCROLL_LEFT = 6
local NEW_CHAT_INSET = 9
local W_HUD, H_HUD = 400, 118
local IDLE_SECONDS, IDLE_ALPHA = 8, 0.4
local MAX_CHIPS = 3
local ROW_H = 42
local AGE_REFRESH_SECONDS = 15
local AVATAR = 24

local function persona()
  return ns.Personas and ns.Personas:Current() or {
    id = "fizzi", name = "Fizzi", fullName = "Fizzi Sparkwrench",
    device = "Pocket Gnomish Communicator", role = "Gnomeregan inventor",
    nameColor = "|cff5fd8f5", placeholder = "Ask Fizzi something...",
    thinking = { "Calculating" }, colors = { accent = { 0.25, 0.8, 0.95, 1 }, user = { 0.09, 0.27, 0.34, 0.95 } },
  }
end

local function settings()
  ns.db = ns.db or {}
  ns.db.ui = ns.db.ui or {}
  local s = ns.db.ui
  for k, v in pairs(DEFAULTS) do
    if s[k] == nil then s[k] = v end
  end
  return s
end

-- Text & RichText formatting ---------------------------------------------------

local function escape(s)
  return (tostring(s or ""):gsub("|", "||"))
end

local function escapeThought(s)
  return escape((tostring(s or ""):gsub("[\r\n]+", " ")))
end

local function thoughtsEnabled()
  return not (ns.Core and ns.Core.ThoughtsEnabled) or ns.Core:ThoughtsEnabled()
end

local function withLinks(s)
  s = tostring(s or "")
  local out, pos = {}, 1
  while true do
    local a, b, data, shown = s:find("|H(.-)|h(.-)|h", pos)
    if not a then break end
    local before = s:sub(pos, a - 1)
    local color = before:match("|c%x%x%x%x%x%x%x%x$") or before:match("|cn[%w_]*:$") or ""
    before = before:sub(1, #before - #color)
    local after = b + 1
    if s:sub(after, after + 1) == "|r" then after = after + 2 end
    out[#out + 1] = escape(before)
    out[#out + 1] = color .. "|H" .. data .. "|h" .. shown:gsub("|", "") .. "|h" .. (color ~= "" and "|r" or "")
    pos = after
  end
  out[#out + 1] = escape(s:sub(pos))
  return table.concat(out)
end
Window.WithLinks = withLinks

local ITEM_TOKEN = "{{item:(%d+)|(.-)}}"

local function sameName(a, b)
  local function norm(v)
    return (tostring(v or ""):lower():gsub("%s+", " "):gsub("^ ", ""):gsub(" $", ""))
  end
  return norm(a) == norm(b)
end

local function answerItemLink(id, name)
  local getItemInfo = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  if not getItemInfo then return false end
  local ok, realName, link = pcall(getItemInfo, tonumber(id))
  if not ok then return false end
  if not realName then
    if C_Item and C_Item.RequestLoadItemDataByID then
      pcall(C_Item.RequestLoadItemDataByID, tonumber(id))
    end
    Window.waitingItems = true
    return nil
  end
  return sameName(realName, name) and link or false
end

local function renderItemsFallback(s)
  s = tostring(s or "")
  local out, pos = {}, 1
  while true do
    local a, b, id, name = s:find(ITEM_TOKEN, pos)
    if not a then break end
    out[#out + 1] = escape(s:sub(pos, a - 1))
    out[#out + 1] = answerItemLink(id, name) or escape(name)
    pos = b + 1
  end
  out[#out + 1] = escape(s:sub(pos))
  return table.concat(out)
end

-- Clean Track 7 RichText render hook while preserving {{item:...}} links out of the box.
function Window.RenderAnswer(s)
  if ns.RichText and type(ns.RichText.Format) == "function" then
    local ok, formatted = pcall(ns.RichText.Format, s)
    if ok and type(formatted) == "string" then return formatted end
    local okMethod, formattedMethod = pcall(ns.RichText.Format, ns.RichText, s)
    if okMethod and type(formattedMethod) == "string" then return formattedMethod end
  end
  return renderItemsFallback(s)
end

function Window.PlainAnswer(s)
  if ns.RichText and type(ns.RichText.Plain) == "function" then
    local ok, plain = pcall(ns.RichText.Plain, s)
    if ok and type(plain) == "string" then return plain end
    local okMethod, plainMethod = pcall(ns.RichText.Plain, ns.RichText, s)
    if okMethod and type(plainMethod) == "string" then return plainMethod end
  end
  return (tostring(s or ""):gsub(ITEM_TOKEN, "[%2]"))
end

function Window.FormatPendingText(entry, tick)
  local p = persona()
  if type(entry) == "table" and type(entry.partial) == "string" and entry.partial ~= "" then
    local out = Window.RenderAnswer(entry.partial)
    if entry.cancelling then
      out = out .. "\n\n|cff999999" .. escape(p.cancelling or L.CANCELLING) .. "|r"
    end
    return out
  end
  local line
  if type(entry) == "table" and entry.cancelling then
    line = escape(p.cancelling or L.CANCELLING)
  elseif type(entry) == "table" and ns.Personas and ns.Personas.CueText then
    line = escape(ns.Personas:CueText(entry.cue, entry.cueArg, tick))
  else
    line = escape(ns.Personas:ThinkingText(tick))
  end
  if type(entry) == "table" and not entry.cancelling and type(entry.thought) == "string" and entry.thought ~= "" then
    local showThoughts = not (ns.Core and ns.Core.ThoughtsEnabled) or ns.Core:ThoughtsEnabled()
    if showThoughts then
      line = line .. "\n|cff999999" .. escapeThought(entry.thought) .. "|r"
    end
  end
  return line
end

local function stamp(t)
  if not t then return "" end
  return date("%H:%M", floor(t))
end

local function dayGroup(t)
  t = t or 0
  local today = date("%Y-%m-%d")
  if date("%Y-%m-%d", t) == today then return L.TODAY end
  if date("%Y-%m-%d", t + 86400) == today then return L.YESTERDAY end
  if time() - t < 7 * 86400 then return L.THIS_WEEK end
  return L.OLDER
end

-- How long ago t was, as a chat-list row shows it: now, 7m, 2h, 3d.
function Window.RelativeAge(t, now)
  if not t then return "" end
  local d = floor((now or time()) - t)
  if d < 60 then return L.AGE_NOW end
  if d < 3600 then return string.format(L.AGE_MINUTES, floor(d / 60)) end
  if d < 86400 then return string.format(L.AGE_HOURS, floor(d / 3600)) end
  return string.format(L.AGE_DAYS, floor(d / 86400))
end

local SUMMARY_FALLBACK_CHARS = 140

local function utf8Len(s)
  return select(2, s:gsub("[^\128-\191]", ""))
end

-- A reply's short form (#58): the summary the companion sent, else the first
-- sentence(s) of the plain answer, up to 140 characters (the companion derives
-- it the same way, so an older companion and a legacy provider look alike).
function Window.ReplySummary(entry)
  if type(entry) ~= "table" then return "" end
  local s = entry.summary
  if type(s) == "string" and s:match("%S") then
    return (s:gsub("%s+", " "):gsub("^ ", ""):gsub(" $", ""))
  end
  if type(entry.answer) ~= "string" then return "" end
  local line
  for l in Window.PlainAnswer(entry.answer):gmatch("[^\n]+") do
    if l:match("%S") then line = l; break end
  end
  if not line then return "" end
  line = line:gsub("^%s*#+%s+", ""):gsub("^%s*[-*]%s+", ""):gsub("^%s*%d+%.%s+", "")
  line = line:gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
  local out = ""
  for raw in line:gmatch("[^%.!%?]+[%.!%?]*") do
    local sentence = raw:gsub("^ ", ""):gsub(" $", "")
    if sentence ~= "" then
      local nextText = out == "" and sentence or (out .. " " .. sentence)
      if utf8Len(nextText) > SUMMARY_FALLBACK_CHARS then break end
      out = nextText
    end
  end
  if out ~= "" then return out end
  if utf8Len(line) <= SUMMARY_FALLBACK_CHARS then return line end
  local cut = ns.Core.TruncateUtf8Chars(line, SUMMARY_FALLBACK_CHARS - 3)
  local sp = cut:match("^.*() ")
  if sp and sp > #cut / 2 then cut = cut:sub(1, sp - 1) end
  return (cut:gsub("[%s,;:%.%-]+$", "")) .. "..."
end

local PREVIEW_CHARS = 60
-- The list is not animated, so a running chat's cue shows one fixed variant (three dots).
local LIST_CUE_TICK = 2

-- One line, at most PREVIEW_CHARS characters, never cut inside a UTF-8 character.
local function oneLine(s)
  s = tostring(s or ""):gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
  local cut = ns.Core.TruncateUtf8Chars(s, PREVIEW_CHARS)
  if cut == s then return s end
  return (cut:gsub(" $", "")) .. "…"
end

-- The reply a row previews: its summary (#58).
local function replyText(entry)
  return Window.ReplySummary(entry)
end

-- The chat-list row's second line: the latest reply as plain text, or, with
-- no reply yet, the player's own question after "You: " (stored as plain
-- text: Core:Ask keeps links as their [name]). Unescaped.
function Window.ChatPreview(chat)
  local messages = type(chat) == "table" and chat.messages or nil
  local entry = messages and messages[#messages]
  if type(entry) ~= "table" then return "" end
  local reply = replyText(entry)
  if type(reply) == "string" and reply:match("%S") then
    local plain = oneLine(Window.PlainAnswer(reply))
    if plain ~= "" then return plain end
  end
  return string.format(L.CHAT_PREVIEW_YOU, oneLine(entry.question))
end

local function setPlayerPortrait(texture)
  if SetPortraitTexture then
    pcall(SetPortraitTexture, texture, "player")
  else
    texture:SetTexture("Interface\\Icons\\INV_Misc_QuestionMark")
  end
end

local function textHeight(fs, width, fallbackLines)
  if fs.SetWidth then fs:SetWidth(width) end
  local h = fs.GetStringHeight and fs:GetStringHeight() or 0
  if h and h > 10 then return h end
  return (fallbackLines or 1) * 14
end

-- App status mapping (zero transport names or raw diagnostics in normal UI) -----

local APP_LINE = {
  closed          = { "bad",  "APP_CLOSED",       "APP_CLOSED_TIP" },
  stuck           = { "bad",  "APP_STUCK",        "APP_STUCK_TIP" },
  ["need-ai"]     = { "bad",  "APP_NEED_AI",      "APP_NEED_AI_TIP" },
  ["need-login"]  = { "bad",  "APP_NEED_LOGIN",   "APP_NEED_LOGIN_TIP" },
  problem         = { "bad",  "APP_PROBLEM",      "APP_PROBLEM_TIP" },
  ["reload-pool"] = { "warn", "APP_RELOAD_POOL",  "APP_RELOAD_POOL_TIP" },
  restart         = { "warn", "APP_RESTART_GAME", "APP_RESTART_GAME_TIP" },
  checking        = { "off",  "APP_CHECKING",     nil },
}

function Window:AppStatusHelp()
  local state = ns.Live and ns.Live:AppState() or "checking"
  local detail = ns.Live and ns.Live.AppDetail and ns.Live:AppDetail() or nil
  local line = APP_LINE[state]
  if line then
    local baseTip = line[3] and L[line[3]] or nil
    if detail and detail ~= "" then
      if state == "restart" or state == "reload-pool" or not baseTip then
        return L[line[2]], detail
      end
      return L[line[2]], detail .. "\n\n" .. baseTip
    end
    return L[line[2]], baseTip
  end
  if state == "ready" then
    if detail and detail ~= "" then
      return L.APP_READY, detail .. "\n\n" .. L.APP_READY_TIP
    end
    return L.APP_READY, L.APP_READY_TIP
  end
  return L.APP_CHECKING, detail
end

function Window:RefreshStatusBar()
  if not self.frame then return end
  local T = ns.Theme
  local t = T.tokens
  local state = ns.Live and ns.Live:AppState() or "checking"
  local line = APP_LINE[state]
  local waitingNoAck = false
  if ns.Chats and ns.Chats.EachEntry then
    ns.Chats:EachEntry(function(e)
      if e.status == "pending" and not e.acked and time() - (e.t or time()) > 10 then
        waitingNoAck = true
      end
    end)
  end

  local dotColor = t.ok
  local bannerText = ""
  local showBanner = false
  local showReload = false

  if line then
    dotColor = t[line[1]] or t.warn
    bannerText = L[line[2]]
    showBanner = true
    showReload = (state == "reload-pool")
  elseif waitingNoAck then
    dotColor = t.warn
    bannerText = L.NO_SIGNAL
    showBanner = true
  elseif T:NeedsReload() then
    dotColor = t.warn
    bannerText = L.THEME_RELOAD_BANNER
    showBanner = true
    showReload = true
  elseif type(self.statusMessage) == "string" and self.statusMessage ~= "" then
    dotColor = t.ok
    bannerText = self.statusMessage
    showBanner = true
  end

  if type(self.subDot) == "table" then T.PaintColor(self.subDot, dotColor) end

  local sb = self.statusBanner
  if sb then
    if type(sb.dot) == "table" then T.PaintColor(sb.dot, dotColor) end
    sb.text:SetText(bannerText)
    T.Ink(sb.text, (line and line[1] == "bad") and t.bad or (showReload or waitingNoAck) and t.warn or t.text)
    if type(sb.reloadBtn) == "table" then sb.reloadBtn:SetShown(showReload) end
    sb:SetShown(showBanner and not self.collapsed)
    if self.scroll and self.main then
      self.scroll:ClearAllPoints()
      local topOffset = showBanner and -80 or -50
      local rightPad = -T:ScrollRightInset(self.scroll, 8)
      self.scroll:SetPoint("TOPLEFT", 6, topOffset)
      self.scroll:SetPoint("BOTTOMRIGHT", self.pillsRow, "TOPRIGHT", rightPad, 8)
    end
  elseif self.channel then
    self.channel:SetText(bannerText)
  end
end

-- Quick-Ask Chips (<= 3) & Display-only Context Pills --------------------------

local WINDOW_ICONS = {
  merchant = "Interface\\Icons\\INV_Misc_Coin_02",
  auction = "Interface\\Icons\\INV_Misc_Coin_01",
  trainer = "Interface\\Icons\\INV_Misc_Book_09",
  beastTraining = "Interface\\Icons\\Ability_Hunter_BeastCall",
  questOffer = "Interface\\Icons\\INV_Misc_Note_02",
  questReward = "Interface\\Icons\\INV_Misc_Gift_01",
  taxi = "Interface\\Icons\\Ability_Mount_Gryphon_01",
  loot = "Interface\\Icons\\INV_Misc_Bag_08",
}

local CAT_ICONS = {
  character = "Interface\\Icons\\INV_Misc_Head_Human_01",
  gear = "Interface\\Icons\\INV_Chest_Chain_04",
  quests = "Interface\\Icons\\INV_Misc_Note_01",
  bags = "Interface\\Icons\\INV_Misc_Bag_08",
  bank = "Interface\\Icons\\INV_Box_02",
  position = "Interface\\Icons\\INV_Misc_Map_01",
  target = "Interface\\Icons\\Ability_DualWield",
  professions = "Interface\\Icons\\Trade_Tailoring",
  abilities = "Interface\\Icons\\Spell_Nature_Lightning",
  pet = "Interface\\Icons\\Ability_Hunter_BeastTaming",
  group = "Interface\\Icons\\INV_Banner_02",
  world = "Interface\\Icons\\INV_Misc_Map_01",
}

function Window.Suggestions()
  local ok, openWin = pcall(function() return ns.Collect and ns.Collect:OpenWindow() end)
  local out, seen = {}, {}
  local function add(q)
    if type(q) == "string" and q ~= "" and not seen[q] and #out < MAX_CHIPS then
      seen[q] = true
      out[#out + 1] = q
    end
  end

  local title = nil
  local list = ok and openWin and L.CONTEXT_SUGGESTIONS and L.CONTEXT_SUGGESTIONS[openWin]
  if list then
    title = list.title
    for _, q in ipairs(list) do add(q) end
  end
  if #out < MAX_CHIPS and UnitExists and UnitExists("target") then
    local canAttack = UnitCanAttack and UnitCanAttack("player", "target")
    local targetName = UnitName and UnitName("target")
    if canAttack and type(targetName) == "string" and targetName ~= "" then
      add(string.format(L.QUICK_ASK_TARGET, targetName))
    end
  end
  for _, q in ipairs(L.SUGGESTIONS or {}) do
    add(q)
  end
  return out, title
end

function Window:CollectPills()
  local pills, seen = {}, {}
  local function add(key, label, icon)
    if not label or label == "" or seen[key] or #pills >= 5 then return end
    seen[key] = true
    pills[#pills + 1] = { key = key, label = label, icon = icon }
  end

  local okWin, openWin = pcall(function() return ns.Collect and ns.Collect:OpenWindow() end)
  if okWin and openWin then
    local winLabel = (L.CONTEXT_WINDOW_LABELS and L.CONTEXT_WINDOW_LABELS[openWin]) or openWin
    add("screen:" .. openWin, winLabel, WINDOW_ICONS[openWin] or CAT_ICONS.bags)
  end
  if UnitExists and UnitExists("target") and UnitName then
    local tName = UnitName("target")
    if type(tName) == "string" and tName ~= "" then
      add("target", tName, CAT_ICONS.target)
    end
  end

  local current = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)
  local latest = current and current.messages and current.messages[#current.messages]
  local catLabels = L.CONTEXT_PILL_LABELS or {}
  if latest and type(latest.ctx) == "table" and #latest.ctx > 0 then
    for _, cat in ipairs(latest.ctx) do
      if catLabels[cat] then
        add("cat:" .. cat, catLabels[cat], CAT_ICONS[cat] or CAT_ICONS.quests)
      end
    end
  else
    for _, cat in ipairs({ "gear", "quests", "bags" }) do
      if catLabels[cat] then
        add("cat:" .. cat, catLabels[cat], CAT_ICONS[cat])
      end
    end
  end
  return pills
end

function Window:RefreshContextArea()
  local f = self.frame
  if not f or self.collapsed then return end
  local T = ns.Theme

  -- Display-only Context Pills
  local pillsRow = self.pillsRow
  if pillsRow then
    if type(pillsRow.label) ~= "table" then
      pillsRow.label = T:CreateText(pillsRow, "tiny", T.tokens.label)
      pillsRow.label:SetPoint("LEFT", 0, 0)
      pillsRow.label:SetText(L.CONTEXT_TRAVELS)
    end
    local items = self:CollectPills()
    local labelW = pillsRow.label.GetStringWidth and pillsRow.label:GetStringWidth() or 46
    if labelW <= 0 then labelW = 46 end
    local x = labelW + 8
    local maxW = (pillsRow.GetWidth and pillsRow:GetWidth() or 480)
    if maxW <= 0 then maxW = 480 end
    self.pills = self.pills or {}
    for i, item in ipairs(items) do
      local pill = self.pills[i]
      if not pill then
        pill = T:CreatePill(pillsRow, item.label, item.icon)
        self.pills[i] = pill
      end
      if type(pill.text) == "table" and pill.text.SetText then pill.text:SetText(item.label) end
      if type(pill.icon) == "table" and item.icon then pill.icon:SetTexture(item.icon) end
      if pill.EnableMouse then pill:EnableMouse(false) end
      -- Not the DaylightUI chip's FitWidth(): it leaves no room for the icon.
      local pw = T:PillWidth(pill, item.label)
      pill:SetWidth(pw)
      pill:SetHeight(18)
      pill:ClearAllPoints()
      pill:SetPoint("LEFT", pillsRow, "LEFT", x, 0)
      if x + pw <= maxW then
        pill:Show()
        x = x + pw + 5
      else
        pill:Hide()
      end
    end
    for i = #items + 1, #self.pills do
      self.pills[i]:Hide()
    end
  end

  -- <= 3 Quick-Ask Chips
  local chipsRow = self.chipsRow
  if chipsRow then
    local questions = Window.Suggestions()
    local count = min(MAX_CHIPS, #questions)
    self.chips = self.chips or {}
    local x = 0
    local maxW = (chipsRow.GetWidth and chipsRow:GetWidth() or 480)
    if maxW <= 0 then maxW = 480 end
    -- Blizzard chips: as wide as their question, up to an equal share of the
    -- row (never under 210 px); a longer question is cut with "..." in the chip.
    local capW = math.max(210, floor((maxW - 6 * math.max(0, count - 1)) / math.max(1, count)))
    for i = 1, count do
      local q = questions[i]
      local chip = self.chips[i]
      if not chip then
        chip = T:CreateChip(chipsRow, q)
        self.chips[i] = chip
      end
      chip.question = q
      if type(chip.text) == "table" and chip.text.SetText then chip.text:SetText(q) end
      if type(chip.label) == "table" and chip.label.SetText then chip.label:SetText(q) end
      local cw = T:FitChip(chip, q, capW)
      chip:SetHeight(22)
      chip:ClearAllPoints()
      chip:SetPoint("LEFT", chipsRow, "LEFT", x, 0)
      chip:SetScript("OnClick", function(s)
        if s.question and ns.Core then ns.Core:Ask(s.question) end
      end)
      if x + cw <= maxW or i == 1 then
        chip:Show()
        x = x + cw + 6
      else
        chip:Hide()
      end
    end
    for i = count + 1, #self.chips do
      self.chips[i]:Hide()
    end
  end
end

local function scaledCursorX(frame)
  local scale = (frame and frame.GetEffectiveScale and frame:GetEffectiveScale()) or 1
  if scale <= 0 then scale = 1 end
  local cx = GetCursorPosition and GetCursorPosition() or 0
  return cx / scale
end

-- Build window + Compact HUD (single frame tree) -----------------------------

function Window:Build()
  if self.frame then return self.frame end
  local s = settings()
  local T = ns.Theme
  T:Init()
  T:EnsureFonts(s.fontSize)
  T:RefreshTokens()
  T:OnRefresh(function() Window:RepaintTheme() end)

  -- Never taller or wider than the screen: an old StartSizing jump could have
  -- saved a size whose grip ends up off-screen and unreachable.
  local function maxSize(frame)
    local k = (UIParent:GetEffectiveScale() or 1) / ((frame and frame:GetEffectiveScale()) or 1)
    if k <= 0 then k = 1 end
    return math.max(MIN_W, floor((UIParent:GetWidth() or 1920) * k)), math.max(MIN_H, floor((UIParent:GetHeight() or 1080) * k))
  end
  local function clampSize(frame, w, h)
    local maxW, maxH = maxSize(frame)
    return math.max(MIN_W, math.min(maxW, floor(tonumber(w) or DEFAULTS.width))),
      math.max(MIN_H, math.min(maxH, floor(tonumber(h) or DEFAULTS.height)))
  end

  local f = T:CreateWindowShell("ForeverAICompanionFrame", s.width, s.height, function() Window:Hide() end)
  self.frame = f
  s.width, s.height = clampSize(f, s.width, s.height)
  f:SetSize(s.width, s.height)
  if s.point then
    f:SetPoint(s.point, UIParent, s.relPoint or s.point, s.x or 0, s.y or 0)
  else
    f:SetPoint("CENTER", 0, 20)
  end
  f:SetFrameStrata("DIALOG")
  f:SetToplevel(true)
  f:SetClampedToScreen(true)
  f:SetMovable(true)
  f:SetResizable(true)
  do
    local maxW, maxH = maxSize(f)
    if f.SetResizeBounds then
      f:SetResizeBounds(MIN_W, MIN_H, maxW, maxH)
    else
      if f.SetMinResize then f:SetMinResize(MIN_W, MIN_H) end
      if f.SetMaxResize then f:SetMaxResize(maxW, maxH) end
    end
  end
  f:EnableMouse(true)
  f:RegisterForDrag("LeftButton")
  f:Hide()

  local function saveFullPosition()
    if Window.collapsed then return end
    local point, _, relPoint, x, y = f:GetPoint(1)
    s.point, s.relPoint, s.x, s.y = point, relPoint, x, y
    s.width, s.height = floor(f:GetWidth() or s.width), floor(f:GetHeight() or s.height)
  end
  f:SetScript("OnDragStart", function(self)
    if not Window.collapsed then self:StartMoving() end
  end)
  f:SetScript("OnDragStop", function(self)
    self:StopMovingOrSizing()
    saveFullPosition()
  end)

  -- DaylightUI's managed grip does its own drag and reports back here.
  function f.OnGripResized(w, h)
    if Window.collapsed then return end
    f:SetSize(clampSize(f, w, h))
    saveFullPosition()
    Window:ApplySidebarWidth(nil, true)
    Window:Refresh()
  end
  -- Right-click on the DaylightUI grip: default size, centered.
  function f.OnGripReset()
    if Window.collapsed then return end
    s.sidebarWidth = nil
    f:ClearAllPoints()
    f:SetPoint("CENTER", 0, 20)
    f:SetSize(clampSize(f, DEFAULTS.width, DEFAULTS.height))
    saveFullPosition()
    Window:ApplySidebarWidth(nil, true)
    Window:Refresh()
  end

  f:HookScript("OnSizeChanged", function()
    if Window.collapsed then return end
    Window:ApplySidebarWidth()
  end)

  if type(f.grip) == "table" and not f.grip.managed then
    f.grip:SetScript("OnMouseDown", function()
      if not Window.collapsed then f:StartSizing("BOTTOMRIGHT") end
    end)
    f.grip:SetScript("OnMouseUp", function()
      f:StopMovingOrSizing()
      saveFullPosition()
      Window:Refresh()
    end)
  end

  -- Status indicator dot beside subtitle (owned by Theme:CreateWindowShell).
  local subDot = f.subDot
  self.subDot = subDot

  local subHover = CreateFrame("Frame", nil, f)
  if type(f.sub) == "table" and type(subDot) == "table" then
    subHover:SetPoint("TOPLEFT", subDot, "TOPLEFT", -2, 2)
    subHover:SetPoint("BOTTOMRIGHT", f.sub, "BOTTOMRIGHT", 6, -2)
  else
    subHover:SetPoint("TOPLEFT", 62, -30)
    subHover:SetSize(220, 16)
  end
  subHover:EnableMouse(true)
  subHover:SetScript("OnEnter", function(owner)
    local title, tip = Window:AppStatusHelp()
    if not GameTooltip or not title then return end
    GameTooltip:SetOwner(owner, "ANCHOR_BOTTOM")
    GameTooltip:AddLine(title)
    if tip then GameTooltip:AddLine(tip, 1, 1, 1, true) end
    GameTooltip:Show()
  end)
  subHover:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)

  -- Header action buttons (Tinker..., HUD collapse, Chats toggle)
  local m = T:Metrics()
  f.collapseBtn = T:CreateToolButton(f, "collapse", L.HUD_COLLAPSE_TIP, function() Window:Collapse() end)
  f.tinkerBtn = T:CreateToolButton(f, "gear", L.TINKER_TIP, function(btn) Window:OpenTinker(btn) end)
  f.chatsBtn = T:CreateToolButton(f, "chats", L.CHATS_TIP, function() Window:SetSidebar(not s.sidebar) end)
  f.collapseBtn:SetPoint("TOPRIGHT", m.headerToolX, m.headerToolY)
  f.tinkerBtn:SetPoint("RIGHT", f.collapseBtn, "LEFT", m.headerToolGap, 0)
  f.chatsBtn:SetPoint("RIGHT", f.tinkerBtn, "LEFT", m.headerToolGap, 0)

  -- Body container (hidden in Compact HUD)
  local body = CreateFrame("Frame", nil, f)
  body:SetPoint("TOPLEFT", f.padL or 10, -(f.headerH or 58))
  body:SetPoint("BOTTOMRIGHT", f.padR or -10, f.padB or 10)
  body:SetFrameLevel((f:GetFrameLevel() or 1) + 3)
  self.body = body

  -- Sidebar
  local side = CreateFrame("Frame", nil, body, BACKDROP)
  side:SetPoint("TOPLEFT")
  side:SetPoint("BOTTOMLEFT")
  side:SetWidth(SIDEBAR_DEFAULT_W)
  T:CreateWell(side, "side")
  self.side = side

  local newChatBtn = T:CreateButton(side, L.NEW_CHAT_BUTTON, SIDEBAR_DEFAULT_W - NEW_CHAT_INSET * 2, 24, false)
  newChatBtn:SetPoint("TOPLEFT", side, "TOPLEFT", NEW_CHAT_INSET, -8)
  newChatBtn:SetPoint("TOPRIGHT", side, "TOPRIGHT", -NEW_CHAT_INSET, -8)
  newChatBtn:SetScript("OnClick", function()
    ns.Chats:New()
    Window.choosing = false
    Window:Refresh()
    if Window.input and Window.input.SetFocus then Window.input:SetFocus() end
  end)
  self.newChatBtn = newChatBtn

  local listScroll = T:CreateScroll(side, "ForeverAICompanionChatList")
  local sideRight = -T:ScrollRightInset(listScroll)
  listScroll:SetPoint("TOPLEFT", side, "TOPLEFT", LIST_SCROLL_LEFT, -38)
  listScroll:SetPoint("BOTTOMRIGHT", side, "BOTTOMRIGHT", sideRight, 8)
  listScroll:HookScript("OnSizeChanged", function() Window:RefreshList() end)
  self.listScroll = listScroll
  self.list = listScroll.child

  local gap = T:SidebarGap()
  local divider = T:CreateDivider(body, { tip = L.SIDEBAR_RESIZE_TIP })
  divider:SetPoint("TOP", side, "TOPRIGHT", gap / 2, 0)
  divider:SetPoint("BOTTOM", side, "BOTTOMRIGHT", gap / 2, 0)
  divider:SetScript("OnMouseDown", function(div, button)
    if Window.collapsed or not (Window.side and Window.side:IsShown()) then return end
    if button == "RightButton" then
      Window:ResetSidebarWidth()
      return
    end
    if button ~= "LeftButton" then return end
    local startW = Window.renderedSidebarW or Window:ClampSidebarWidth(Window:SavedSidebarWidth())
    Window.sidebarDrag = { startX = scaledCursorX(f), startW = startW, currentW = startW }
    if div.SetDragging then div:SetDragging(true) end
    div:SetScript("OnUpdate", function() Window:UpdateSidebarDrag() end)
  end)
  divider:SetScript("OnMouseUp", function(div, button)
    if button ~= "LeftButton" or not Window.sidebarDrag then return end
    Window:UpdateSidebarDrag()
    if not Window.sidebarDrag then return end
    local finalW = Window:ClampSidebarWidth(Window.sidebarDrag.currentW)
    Window.sidebarDrag = nil
    div:SetScript("OnUpdate", nil)
    if div.SetDragging then div:SetDragging(false) end
    settings().sidebarWidth = finalW
    Window:ApplySidebarWidth(finalW)
  end)
  divider:HookScript("OnHide", function() Window:CancelSidebarDrag() end)
  self.sidebarDivider = divider

  -- Main chat stage
  local main = CreateFrame("Frame", nil, body, BACKDROP)
  main:SetPoint("TOPLEFT", side, "TOPRIGHT", gap, 0)
  main:SetPoint("BOTTOMRIGHT")
  self.main = main

  local titleBtn = CreateFrame("Button", nil, main)
  titleBtn:SetPoint("TOPLEFT", 10, -8)
  titleBtn:SetPoint("TOPRIGHT", -96, -8)
  titleBtn:SetHeight(24)
  local chatTitle = T:CreateText(titleBtn, "head", T.tokens.title)
  chatTitle:SetPoint("LEFT")
  chatTitle:SetPoint("RIGHT")
  if chatTitle.SetWordWrap then chatTitle:SetWordWrap(false) end
  local titleHl = titleBtn:CreateTexture(nil, "HIGHLIGHT")
  titleHl:SetAllPoints()
  titleHl:SetColorTexture(1, 0.82, 0, 0.07)
  self.title, self.titleBtn = chatTitle, titleBtn

  local renameBox = T:CreateInlineEdit(main, { fontRole = "Title", maxLetters = 60 })
  renameBox:SetAllPoints(titleBtn)
  renameBox:Hide()
  local function finishRename(save)
    if save then ns.Chats:Rename(ns.db.currentChat, renameBox:GetText()) end
    renameBox:Hide()
    titleBtn:Show()
    Window:Refresh()
  end
  renameBox:SetScript("OnEnterPressed", function() finishRename(true) end)
  renameBox:SetScript("OnEscapePressed", function() finishRename(false) end)
  renameBox:SetScript("OnEditFocusLost", function() if renameBox:IsShown() then finishRename(true) end end)
  titleBtn:SetScript("OnClick", function()
    local cur = ns.Chats:Get(ns.db.currentChat)
    if not cur or cur.fieldNotes then return end
    titleBtn:Hide()
    renameBox:SetText(cur.title or "")
    renameBox:Show()
    renameBox:SetFocus()
    if renameBox.HighlightText then renameBox:HighlightText() end
  end)
  self.renameBox = renameBox

  local deleteChat = T:CreateButton(main, L.DELETE_CHAT, 84, 22, false)
  deleteChat:SetPoint("TOPRIGHT", -8, -8)
  deleteChat:SetScript("OnClick", function(btn) Window:ConfirmDelete(btn, ns.db.currentChat) end)
  self.deleteButton = deleteChat

  -- Field Notes have no Delete: the same spot holds the session pause (tips and
  -- Ambient Sync hold until resumed; never saved).
  local pauseNotes = T:CreateButton(main, L.FIELD_NOTES_PAUSE, 84, 22, false)
  pauseNotes:SetPoint("TOPRIGHT", -8, -8)
  pauseNotes:SetScript("OnClick", function()
    if ns.Proactive then ns.Proactive:SetPaused(not ns.Proactive:Paused()) end
  end)
  pauseNotes:SetScript("OnEnter", function(owner)
    if not GameTooltip or not ns.Proactive then return end
    GameTooltip:SetOwner(owner, "ANCHOR_BOTTOM")
    GameTooltip:AddLine(ns.Proactive:Paused() and L.FIELD_NOTES_RESUME_TIP or L.FIELD_NOTES_PAUSE_TIP, 1, 1, 1, true)
    GameTooltip:Show()
  end)
  pauseNotes:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  pauseNotes:Hide()
  self.pauseButton = pauseNotes

  local headerRule = main:CreateTexture(nil, "BORDER")
  headerRule:SetPoint("TOPLEFT", 6, -38)
  headerRule:SetPoint("TOPRIGHT", -6, -38)
  headerRule:SetHeight(1)
  T.PaintColor(headerRule, T.tokens.line)
  self.headerRule = headerRule

  -- Degraded / warning status banner (strictly hidden when healthy)
  local statusBanner = T:CreateStatusBanner(main)
  statusBanner:SetPoint("TOPLEFT", 6, -44)
  statusBanner:SetPoint("TOPRIGHT", -6, -44)
  statusBanner:SetScript("OnEnter", function(owner)
    local title, tip = Window:AppStatusHelp()
    if not GameTooltip or not title then return end
    GameTooltip:SetOwner(owner, "ANCHOR_BOTTOM")
    GameTooltip:AddLine(title)
    if tip then GameTooltip:AddLine(tip, 1, 1, 1, true) end
    GameTooltip:Show()
  end)
  statusBanner:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  self.statusBanner = statusBanner
  self.channel = statusBanner.text
  self.status = statusBanner.text

  -- Footer bottom-up: composer space (34 px), chipsRow (24 px), pillsRow (20 px)
  local chipsRow = CreateFrame("Frame", nil, main)
  chipsRow:SetPoint("BOTTOMLEFT", 8, 40)
  chipsRow:SetPoint("BOTTOMRIGHT", -8, 40)
  chipsRow:SetHeight(24)
  self.chipsRow = chipsRow

  local pillsRow = CreateFrame("Frame", nil, main)
  pillsRow:SetPoint("BOTTOMLEFT", chipsRow, "TOPLEFT", 0, 4)
  pillsRow:SetPoint("BOTTOMRIGHT", chipsRow, "TOPRIGHT", 0, 4)
  pillsRow:SetHeight(20)
  self.pillsRow = pillsRow

  local well = CreateFrame("Frame", nil, main, BACKDROP)
  well:SetPoint("TOPLEFT", 4, -44)
  well:SetPoint("BOTTOMRIGHT", pillsRow, "TOPRIGHT", 4, 6)
  T:CreateWell(well, "chat")
  self.well = well

  local scroll = T:CreateScroll(main, "ForeverAICompanionScroll")
  local scrollRight = -T:ScrollRightInset(scroll, 8)
  scroll:SetPoint("TOPLEFT", 6, -50)
  scroll:SetPoint("BOTTOMRIGHT", pillsRow, "TOPRIGHT", scrollRight, 8)
  scroll:HookScript("OnSizeChanged", function() Window:RefreshConversation(true) end)
  self.scroll = scroll
  self.content = scroll.child

  -- Shared composer + Send button parented to main frame `f` so HUD reuses them
  local p = persona()
  local composer, composerHolder = T:CreateComposer(f, p.placeholder, "ForeverAICompanionInput")
  composerHolder.onHeightChanged = function() Window:SyncHUDHeight() end
  local sendBtn = T:CreateButton(f, L.SEND, 68, 24, true)
  sendBtn:SetScript("OnClick", function() Window:Submit() end)
  composer:SetScript("OnEnterPressed", function(edit) Window:OnComposerEnter(edit) end)
  composer:SetScript("OnEscapePressed", function(edit) edit:ClearFocus() end)
  -- Every change, typed or inserted (shift-clicked links), is the open chat's draft.
  composer:HookScript("OnTextChanged", function(edit)
    -- The text before and after the latest change, to tell the newline Enter inserted from one already there.
    Window.composerBefore, Window.composerNow = Window.composerNow, edit:GetText()
    Window:KeepDraft()
  end)

  -- Shift-click item link insertion into composer
  local function insertLink(link)
    if type(link) == "string" and composer.HasFocus and composer:HasFocus() then
      composer:Insert(link)
    end
  end
  if hooksecurefunc then
    if ChatEdit_InsertLink then pcall(hooksecurefunc, "ChatEdit_InsertLink", insertLink) end
    if ChatFrameUtil and ChatFrameUtil.InsertLink then pcall(hooksecurefunc, ChatFrameUtil, "InsertLink", insertLink) end
  end

  f.composer = composer
  f.composerHolder = composerHolder
  f.sendBtn = sendBtn
  if ns.Effort and ns.Effort.CreateButton then
    f.effortBtn = ns.Effort:CreateButton(f)
  end
  self.input = composer
  self.placeholder = composer.placeholder

  -- Compact HUD elements on the SAME frame `f`
  local hudAnchor = CreateFrame("Frame", "ForeverAICompanionHUDAnchor", UIParent)
  hudAnchor:SetSize(W_HUD, H_HUD)
  hudAnchor:SetMovable(true)
  hudAnchor:SetClampedToScreen(true)
  local pt = s.hudPoint
  if type(pt) == "table" and pt[1] then
    hudAnchor:SetPoint(pt[1], UIParent, pt[2] or pt[1], pt[3] or 0, pt[4] or 190)
  else
    hudAnchor:SetPoint("BOTTOM", UIParent, "BOTTOM", 0, 190)
  end
  self.hudAnchor = hudAnchor
  T:RegisterMover(hudAnchor, "hud", L.HUD_MOVER_LABEL, { "BOTTOM", UIParent, "BOTTOM", 0, 190 })

  local hudSpin = T:CreateSpinner(f, 12)
  local hudCue = T:CreateText(f, "small", T.tokens.label)
  if hudCue.SetWordWrap then hudCue:SetWordWrap(false) end
  local hudLine = T:CreateText(f, "body", T.tokens.text)
  if hudLine.SetMaxLines then hudLine:SetMaxLines(2) end
  if hudLine.SetWordWrap then hudLine:SetWordWrap(true) end
  local hudStop = T:CreateButton(f, L.STOP, 54, 20, false)
  hudStop:SetScript("OnClick", function()
    if ns.Core then ns.Core:CancelPending() end
  end)
  local expandBtn = T:CreateToolButton(f, "expand", L.HUD_EXPAND_TIP, function() Window:Expand() end)

  -- Transparent, unprotected button over the reply line: click toggles the peek (#49).
  local hudHit = CreateFrame("Button", nil, f)
  hudHit:SetScript("OnClick", function() Window:TogglePeek() end)
  hudHit:SetScript("OnEnter", function(selfBtn)
    if GameTooltip and f.peekText and not (Window.peek and Window.peek:IsShown()) then
      GameTooltip:SetOwner(selfBtn, "ANCHOR_TOP")
      GameTooltip:SetText(L.HUD_PEEK_TIP)
      GameTooltip:Show()
    end
  end)
  hudHit:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)

  f.hudSpin, f.hudCue, f.hudLine, f.hudStop, f.expandBtn = hudSpin, hudCue, hudLine, hudStop, expandBtn
  f.hudHit = hudHit
  f.hudOnly = { hudSpin, hudCue, hudLine, hudStop, expandBtn, hudHit }
  f.fullOnly = {}
  for _, w in ipairs({ body, f.tinkerBtn, f.collapseBtn, f.chatsBtn, f.sub, subDot, subHover, rawget(f, "rule"), f.grip }) do
    if type(w) == "table" then f.fullOnly[#f.fullOnly + 1] = w end
  end
  if m.hideTitleInHud and type(f.titleFS) == "table" then
    f.fullOnly[#f.fullOnly + 1] = f.titleFS
  end

  for _, r in ipairs(f.hudOnly) do r:Hide() end

  -- Portrait interactions: chooser / move when expanded; expand / move HUD when collapsed
  local pb = f.portraitBtn
  if pb then
    if pb.RegisterForDrag then pb:RegisterForDrag("LeftButton") end
    pb:SetScript("OnDragStart", function()
      if Window.collapsed then
        hudAnchor:StartMoving()
      else
        f:StartMoving()
      end
    end)
    pb:SetScript("OnDragStop", function()
      if Window.collapsed then
        hudAnchor:StopMovingOrSizing()
        if not T:SaveMover("hud") then
          local p1, _, p2, x, y = hudAnchor:GetPoint(1)
          s.hudPoint = { p1, p2, x, y }
        end
      else
        f:StopMovingOrSizing()
        saveFullPosition()
      end
    end)
    pb:SetScript("OnClick", function()
      if Window.collapsed then
        Window:Expand()
      else
        Window:ShowChooser()
      end
    end)
    pb:SetScript("OnEnter", function(owner)
      if Window.collapsed then Window:Wake() end
      if not GameTooltip then return end
      local cur = persona()
      GameTooltip:SetOwner(owner, Window.collapsed and "ANCHOR_TOP" or "ANCHOR_BOTTOM")
      GameTooltip:AddLine(cur.fullName or cur.name)
      GameTooltip:AddLine(Window.collapsed and L.HUD_PORTRAIT_TIP_COLLAPSED or L.HUD_PORTRAIT_TIP_EXPANDED, 1, 1, 1, true)
      GameTooltip:Show()
    end)
    pb:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  end

  -- Shared Escape stand-in frame owned by ns.Theme
  self.esc = T:EnsureEscStandIn()

  -- Frame lifecycle hooks
  f:SetScript("OnShow", function()
    local cur = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)
    if cur then cur.unread = nil end
    if not Window.collapsed then T:PlayWindowSound(true) end
    if ns.Live and ns.Live.OnWindowShow then pcall(ns.Live.OnWindowShow, ns.Live) end
    Window:Refresh()
    if ns.Button and ns.Button.Update then ns.Button:Update() end
  end)
  f:SetScript("OnHide", function()
    local altZ = UIParent and UIParent.IsShown and UIParent:IsShown() == false
    if not altZ then
      if not Window.collapsed then T:PlayWindowSound(false) end
      T:CloseTransientPopovers()
      T:RemoveDismissible(f)
    end
    Window:CancelSidebarDrag()
    if ns.Live and ns.Live.OnWindowHide then pcall(ns.Live.OnWindowHide, ns.Live) end
  end)

  -- Safe pcall-wrapped OnUpdate driver (self-disables on first error)
  local elapsedAcc = 0
  self.animTick = 0
  f:SetScript("OnUpdate", function(selfFrame, elapsed)
    local ok, err = pcall(function()
      elapsed = elapsed or 0
      T:TickSpinners(elapsed)
      T:TickFades()
      elapsedAcc = elapsedAcc + elapsed
      if elapsedAcc >= 0.45 then
        elapsedAcc = 0
        Window.animTick = (Window.animTick or 0) + 1
        for _, b in ipairs(Window.bubbles or {}) do
          if b:IsShown() and b.pending and b.entry then
            Window:UpdatePendingCard(b, b.entry)
          end
        end
        if Window.collapsed and Window.frame and Window.frame:IsShown() then
          Window:RefreshHUD()
        end
        if not Window.collapsed and Window.side and Window.side:IsShown()
          and time() - (Window.agesAt or 0) >= AGE_REFRESH_SECONDS then
          Window:RefreshAges()
        end
        Window:RefreshStatusBar()
      end
      if Window.collapsed and selfFrame:IsShown() then
        local now = GetTime and GetTime() or 0
        local overPortrait = f.portraitBtn and f.portraitBtn.IsMouseOver and f.portraitBtn:IsMouseOver()
        if overPortrait then
          Window:Wake()
        elseif not Window.asleep then
          local overFrame = selfFrame.IsMouseOver and selfFrame:IsMouseOver()
          local hasFocus = f.composer and f.composer.HasFocus and f.composer:HasFocus()
          local peekOpen = Window.peek and Window.peek:IsShown()
          local effortOpen = ns.Effort and ns.Effort.IsOpen and ns.Effort:IsOpen()
          if overFrame or hasFocus or peekOpen or effortOpen or Window:HasPendingInCurrent() then
            Window.idleAt = now + IDLE_SECONDS
          elseif Window.idleAt and now > Window.idleAt then
            Window:Sleep()
          end
        end
      end
    end)
    if not ok then
      selfFrame:SetScript("OnUpdate", nil)
      Window.lastDriverError = tostring(err)
    end
  end)

  self.rows, self.headings, self.bubbles = {}, {}, {}
  self.pills, self.chips = {}, {}
  self.hudMouseSaved = {}
  self:ApplySidebarWidth(nil, true)
  self:SetSidebar(s.sidebar, true)
  self:LayoutFull()
  self:ApplyPersona(true)
  return f
end

function Window:BodyWidth()
  local f = self.frame
  local fw = (f and f.GetWidth and f:GetWidth()) or (ns.db and ns.db.ui and ns.db.ui.width) or DEFAULTS.width
  local padL = (f and type(f.padL) == "number") and f.padL or 10
  local padR = (f and type(f.padR) == "number") and f.padR or -10
  return max(0, fw - padL + padR)
end

function Window:SidebarMaxWidth()
  local gap = ns.Theme:SidebarGap()
  local avail = floor(self:BodyWidth() - gap - MAIN_MIN_W)
  return max(SIDEBAR_MIN_W, min(SIDEBAR_MAX_W, avail))
end

function Window:ClampSidebarWidth(w)
  local n = tonumber(w)
  if not n then n = SIDEBAR_DEFAULT_W end
  n = floor(n + 0.5)
  return max(SIDEBAR_MIN_W, min(self:SidebarMaxWidth(), n))
end

function Window:SavedSidebarWidth()
  local s = ns.db and ns.db.ui
  local w = type(s) == "table" and tonumber(s.sidebarWidth) or nil
  return w or SIDEBAR_DEFAULT_W
end

function Window:ApplySidebarWidth(overrideW, skipRefresh)
  if not self.side then return SIDEBAR_DEFAULT_W end
  local target = overrideW or (self.sidebarDrag and self.sidebarDrag.currentW) or self:SavedSidebarWidth()
  local w = self:ClampSidebarWidth(target)
  local prev = self.renderedSidebarW
  self.renderedSidebarW = w
  self.side:SetWidth(w)
  if self.newChatBtn and self.newChatBtn.SetWidth then
    self.newChatBtn:SetWidth(max(40, w - NEW_CHAT_INSET * 2))
  end
  if not skipRefresh and prev ~= w and self.frame and self.frame:IsShown() and not self.collapsed then
    if self.side:IsShown() then
      self:RefreshList()
      self:RefreshConversation(true)
    end
  end
  return w
end

function Window:SyncDividerVisibility()
  if not self.sidebarDivider then return end
  local shown = (not self.collapsed) and (settings().sidebar == true)
  self.sidebarDivider:SetShown(shown)
end

function Window:UpdateSidebarDrag()
  local drag = self.sidebarDrag
  if not drag then
    if self.sidebarDivider then self.sidebarDivider:SetScript("OnUpdate", nil) end
    return
  end
  if self.collapsed or not (self.frame and self.frame:IsShown()) or not (self.side and self.side:IsShown()) then
    self:CancelSidebarDrag()
    return
  end
  local wantW = self:ClampSidebarWidth(drag.startW + (scaledCursorX(self.frame) - drag.startX))
  if wantW ~= drag.currentW then
    drag.currentW = wantW
    self:ApplySidebarWidth(wantW)
  end
end

function Window:CancelSidebarDrag(skipRestore)
  local hadDrag = self.sidebarDrag ~= nil
  self.sidebarDrag = nil
  if self.sidebarDivider then
    self.sidebarDivider:SetScript("OnUpdate", nil)
    if hadDrag then
      if not skipRestore then self.sidebarDivider.hovered = false end
      if self.sidebarDivider.SetDragging then self.sidebarDivider:SetDragging(false) end
    end
  end
  if hadDrag and not skipRestore then
    self:ApplySidebarWidth(nil, true)
  end
end

function Window:ResetSidebarWidth()
  self:CancelSidebarDrag(true)
  settings().sidebarWidth = nil
  self:ApplySidebarWidth()
end

function Window:HasPendingInCurrent()
  local cur = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)
  for _, m in ipairs(cur and cur.messages or {}) do
    if m.status == "pending" then return true end
  end
  return false
end

function Window:ShouldShowEffortButton()
  local f = self.frame
  if not (f and type(f.effortBtn) == "table" and ns.Effort and ns.Effort.IsAvailable) then return false end
  if self.inCombat then return false end
  return ns.Effort:IsAvailable()
end

function Window:SyncEffortLayout()
  if not self.frame then return end
  if self.collapsed then
    self:LayoutHUD()
    if self.inCombat then self:ApplyCombatHUD() end
  else
    self:LayoutFull()
  end
  if ns.Effort and ns.Effort.Refresh then ns.Effort:Refresh() end
end

function Window:LayoutFull()
  local f = self.frame
  if not f then return end
  local m = ns.Theme:Metrics()
  local showEffort = self:ShouldShowEffortButton()
  f.sendBtn:ClearAllPoints()
  f.sendBtn:SetPoint("BOTTOMRIGHT", self.main, "BOTTOMRIGHT", -8, 8)
  local holder = f.composerHolder
  holder:ClearAllPoints()
  holder:SetPoint("BOTTOMLEFT", self.main, "BOTTOMLEFT", m.composerLeft, 8)
  if showEffort then
    f.effortBtn:ClearAllPoints()
    f.effortBtn:SetPoint("BOTTOMRIGHT", f.sendBtn, "BOTTOMLEFT", -6, 0)
    f.effortBtn:Show()
    holder:SetPoint("BOTTOMRIGHT", f.effortBtn, "BOTTOMLEFT", -6, 0)
  else
    if type(f.effortBtn) == "table" then f.effortBtn:Hide() end
    holder:SetPoint("BOTTOMRIGHT", f.sendBtn, "BOTTOMLEFT", -6, 0)
  end
  holder:SetMaxLines(5) -- the full window grows up to 5 lines (the HUD caps at 3)
  -- The footer rows (and, through them, the conversation) sit on the composer's top.
  self.chipsRow:ClearAllPoints()
  self.chipsRow:SetPoint("BOTTOMLEFT", holder, "TOPLEFT", m.chipsLeft, 8)
  self.chipsRow:SetPoint("BOTTOMRIGHT", holder, "TOPRIGHT", showEffort and 104 or 74, 8) -- out to the Send button's right edge
  if m.portraitFull and f.portraitBtn then
    f.portraitBtn:ClearAllPoints()
    f.portraitBtn:SetPoint("TOPLEFT", m.portraitFull.x, m.portraitFull.y)
    f.portraitBtn:SetSize(m.portraitFull.size, m.portraitFull.size)
  end
  if ns.Effort and ns.Effort.Refresh then ns.Effort:Refresh() end
end

function Window:LayoutHUD()
  local f = self.frame
  if not f then return end
  local m = ns.Theme:Metrics()
  local top = m.hudTop
  local left = m.hudLeft

  f.hudLeft, f.hudTop = left, top
  f.hudSpin:ClearAllPoints()
  f.hudSpin:SetPoint("TOPLEFT", f, "TOPLEFT", left, top)

  -- TOP*-only anchors on Compact HUD text (prevents vertical center pinning in 1.60.1).
  f.hudCue:ClearAllPoints()
  f.hudCue:SetPoint("TOPLEFT", f, "TOPLEFT", left + 16, top)
  f.hudCue:SetPoint("TOPRIGHT", f, "TOPRIGHT", m.hudCueRight, top)

  -- SetMaxLines(2) caps the drawn lines but not the FontString's height on
  -- 1.60.1 (a long reply measured 200 px), and the default vertical centring
  -- then drew the two lines below the HUD: give it a fixed 2-line box, top-aligned.
  f.hudLine:ClearAllPoints()
  f.hudLine:SetPoint("TOPLEFT", f, "TOPLEFT", left, top - 18)
  f.hudLine:SetPoint("TOPRIGHT", f, "TOPRIGHT", -12, top - 18)
  if f.hudLine.SetJustifyV then f.hudLine:SetJustifyV("TOP") end
  local _, lineSize = f.hudLine:GetFont()
  local lineH = math.ceil((tonumber(lineSize) or 13) * 2.5)
  f.hudLine:SetHeight(lineH)
  f.hudLineH = lineH

  -- Click target for the peek: the reply line below the cue / button row.
  f.hudHit:ClearAllPoints()
  -- Starts 24 px down so it clears the Stop / Expand buttons in both themes.
  f.hudHit:SetPoint("TOPLEFT", f, "TOPLEFT", left, top - 24)
  f.hudHit:SetPoint("TOPRIGHT", f, "TOPRIGHT", -12, top - 24)
  f.hudHit:SetHeight(math.max(1, lineH - 6))

  f.expandBtn:ClearAllPoints()
  f.expandBtn:SetPoint("TOPRIGHT", m.hudExpandX, m.hudExpandY)

  f.hudStop:ClearAllPoints()
  f.hudStop:SetPoint("TOPRIGHT", f.expandBtn, "TOPLEFT", -6, 0)

  local showEffort = self:ShouldShowEffortButton()
  f.sendBtn:ClearAllPoints()
  f.sendBtn:SetPoint("BOTTOMRIGHT", f, "BOTTOMRIGHT", -10, 10)
  f.composerHolder:ClearAllPoints()
  f.composerHolder:SetPoint("BOTTOMLEFT", f, "BOTTOMLEFT", 12, 10)
  if showEffort then
    f.effortBtn:ClearAllPoints()
    f.effortBtn:SetPoint("BOTTOMRIGHT", f.sendBtn, "BOTTOMLEFT", -6, 0)
    f.effortBtn:Show()
    f.composerHolder:SetPoint("BOTTOMRIGHT", f.effortBtn, "BOTTOMLEFT", -6, 0)
  else
    if type(f.effortBtn) == "table" then f.effortBtn:Hide() end
    f.composerHolder:SetPoint("BOTTOMRIGHT", f.sendBtn, "BOTTOMLEFT", -6, 0)
  end
  f.composerHolder:SetMaxLines(3) -- compact HUD grows cleanly up to 3 full lines (full width below portrait)

  if m.portraitHud and f.portraitBtn then
    f.portraitBtn:ClearAllPoints()
    f.portraitBtn:SetPoint("TOPLEFT", m.portraitHud.x, m.portraitHud.y)
    f.portraitBtn:SetSize(m.portraitHud.size, m.portraitHud.size)
  end
  self:SyncHUDHeight()
  if ns.Effort and ns.Effort.Refresh then ns.Effort:Refresh() end
end

-- Compact combat height: keeps the 2-line hudLine (with bottom padding) and portrait unclipped in both themes.
function Window:CombatHUDHeight()
  local f = self.frame
  local m = ns.Theme:Metrics()
  local top = (f and type(f.hudTop) == "number") and f.hudTop or m.hudTop
  local lineH = (f and type(f.hudLineH) == "number" and f.hudLineH > 0) and f.hudLineH or 33
  local padBottom = ((f and type(f.padB) == "number") and f.padB or m.hudPadBottomFallback) + 8
  local lineBottom = (-top) + 18 + lineH
  return max(m.hudCombatFloor, lineBottom + padBottom)
end

function Window:SyncHUDHeight()
  local f = self.frame
  if not f or not self.collapsed then return end
  local h
  if self.inCombat then
    h = self:CombatHUDHeight()
  else
    h = H_HUD
    if f.composerHolder and f.composerHolder:IsShown() then
      local ch = f.composerHolder:GetHeight() or 24
      if ch > 24 then h = H_HUD + (ch - 24) end
    end
  end
  if f:GetHeight() ~= h then
    f:SetHeight(h)
    self:RefreshPeek()
    if ns.Effort and ns.Effort.IsOpen and ns.Effort:IsOpen() then
      ns.Effort:PositionPanel()
    end
  end
end

function Window:RefreshHUD()
  local f = self.frame
  if not f or not self.collapsed then return end
  local T = ns.Theme.tokens
  local p = persona()
  local cur = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)
  local msgs = cur and cur.messages or {}
  local last = msgs[#msgs]

  local pending = last and last.status == "pending"
  local hasPartial = pending and type(last.partial) == "string" and last.partial ~= ""

  local showCue, showSpin, cueText = false, false, ""
  if pending and not hasPartial then
    showCue = true
    showSpin = true
    if last.cancelling then
      cueText = p.cancelling or L.CANCELLING
    elseif ns.Personas and ns.Personas.CueText then
      cueText = ns.Personas:CueText(last.cue, last.cueArg, self.animTick or 0)
    else
      cueText = ns.Personas:ThinkingText(self.animTick or 0)
    end
  elseif pending and hasPartial and last.cancelling then
    showCue = true
    showSpin = true
    cueText = p.cancelling or L.CANCELLING
  elseif self.inCombat then
    showCue = true
    cueText = (ns.Personas and ns.Personas.CombatHoldCopy and ns.Personas:CombatHoldCopy(p)) or p.combatHold or L.PERSONA_FALLBACK_COMBAT_HOLD
  end

  local hudLeft = type(f.hudLeft) == "number" and f.hudLeft or 64
  local hudTop = type(f.hudTop) == "number" and f.hudTop or -10
  f.hudSpin:SetShown(showSpin)
  f.hudCue:SetShown(showCue)
  f.hudCue:ClearAllPoints()
  f.hudCue:SetPoint("TOPLEFT", f, "TOPLEFT", hudLeft + (showSpin and 16 or 0), hudTop)
  f.hudCue:SetPoint("TOPRIGHT", f, "TOPRIGHT", ns.Theme:Metrics().hudCueRight, hudTop)
  if showCue then
    f.hudCue:SetText(cueText)
    ns.Theme.Ink(f.hudCue, T.label)
  end

  local showStop = pending and not last.proactive and not last.cancelling and not self.inCombat
  f.hudStop:SetShown(showStop and true or false)

  local lineText, lineInk, peekText = "", T.text, nil
  if pending then
    if hasPartial then
      lineText = Window.RenderAnswer(last.partial)
      peekText = lineText
    else
      lineText = L.YOU .. ": " .. (last.question or "")
      lineInk = T.label
    end
  else
    for i = #msgs, 1, -1 do
      local m = msgs[i]
      if m.status == "done" and type(m.answer) == "string" and m.answer ~= "" then
        local summary = Window.ReplySummary(m)
        peekText = Window.RenderAnswer(m.answer)
        lineText = summary ~= "" and summary or peekText
        break
      elseif m.status == "cancelled" and type(m.answer) == "string" and m.answer ~= "" then
        lineText = Window.RenderAnswer(m.answer)
        peekText = lineText
        lineInk = T.label
        break
      elseif m.status == "error" then
        if type(m.errCode) == "string" and ns.Personas and ns.Personas.ErrorCopy then
          local h = ns.Personas:ErrorCopy(m.errCode, m.errDetail)
          lineText = h
        else
          lineText = m.answer or L.SOMETHING_WRONG
        end
        lineInk = T.bad
        break
      end
    end
    if lineText == "" then
      local name = UnitName and UnitName("player") or nil
      lineText = name and string.format(p.hello, name) or p.helloNoName
      lineInk = T.label
    end
  end
  f.hudLine:SetText(lineText)
  ns.Theme.Ink(f.hudLine, lineInk)
  f.peekText = peekText or false
  self:RefreshPeek()
end

-- HUD peek (#49): a click on the HUD reply line opens a scrollable, themed panel
-- with the full reply. Plain unprotected frames parented to UIParent, so it
-- works in combat; nothing here reads unit or secret values.
local PEEK_MAX_LINES = 12
local PEEK_PAD = 10

function Window:BuildPeek()
  if self.peek then return self.peek end
  local T = ns.Theme
  local p = T:CreatePopoverShell("ForeverAICompanionPeek", {
    strata = "HIGH",
    clamped = true,
    transient = true,
  })

  local scroll = T:CreateScroll(p, "ForeverAICompanionPeekScroll")
  local rightPad = -T:ScrollRightInset(scroll, PEEK_PAD)
  scroll:SetPoint("TOPLEFT", PEEK_PAD, -PEEK_PAD)
  scroll:SetPoint("BOTTOMRIGHT", rightPad, PEEK_PAD)
  local child = CreateFrame("Frame", nil, scroll)
  child:SetSize(1, 1)
  scroll:SetScrollChild(child)
  if child.SetHyperlinksEnabled then
    pcall(child.SetHyperlinksEnabled, child, true)
    child:SetScript("OnHyperlinkClick", function(selfBox, link, linkText, button)
      if ns.RichText and type(ns.RichText.HandleLink) == "function" then
        local ok, handled = pcall(ns.RichText.HandleLink, ns.RichText, link, linkText, button, selfBox)
        if ok and handled then return end
      end
      if SetItemRef then pcall(SetItemRef, link, linkText, button, selfBox) end
    end)
    child:SetScript("OnHyperlinkEnter", function(selfBox, link, linkText)
      if not GameTooltip then return end
      if ns.RichText and type(ns.RichText.ShowTooltip) == "function" then
        local ok, handled = pcall(ns.RichText.ShowTooltip, ns.RichText, selfBox, link, linkText)
        if ok and handled then return end
      end
      GameTooltip:SetOwner(selfBox, "ANCHOR_CURSOR")
      if pcall(GameTooltip.SetHyperlink, GameTooltip, link) then GameTooltip:Show() else GameTooltip:Hide() end
    end)
    child:SetScript("OnHyperlinkLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  end
  local text = T:CreateText(child, "body", T.tokens.text)
  T:ApplyFont(text, "Body")
  text:SetPoint("TOPLEFT", 0, 0)
  text:SetJustifyH("LEFT")
  text:SetJustifyV("TOP")
  if text.SetSpacing then text:SetSpacing(3) end
  if text.SetWordWrap then text:SetWordWrap(true) end

  p.scroll, p.child, p.text = scroll, child, text
  p:HookScript("OnHide", function()
    if GameTooltip then GameTooltip:Hide() end
  end)
  self.peek = p
  return p
end

function Window:ClosePeek()
  if self.peek and self.peek:IsShown() then self.peek:Hide() end
end

function Window:TogglePeek()
  local f = self.frame
  if not (f and self.collapsed) then return end
  if self.peek and self.peek:IsShown() then
    self:ClosePeek()
    return
  end
  if not f.peekText then return end
  if ns.Effort and ns.Effort.Close then ns.Effort:Close() end
  ns.Theme:ShowDismissible(self:BuildPeek())
  self:RefreshPeek()
end

-- Fills the open peek with the HUD's current reply and places it above the HUD
-- (below it when it would leave the screen). A closed peek stays closed; a peek
-- with nothing to show, or on an expanded window, closes.
function Window:RefreshPeek()
  local p = self.peek
  if not (p and p:IsShown()) then return end
  local f = self.frame
  if not (f and self.collapsed and f.peekText) then
    self:ClosePeek()
    return
  end
  local T = ns.Theme
  local width = W_HUD
  local textW = width - PEEK_PAD * 2 - T:ScrollBarWidth(p.scroll)
  p.child:SetWidth(textW)
  p.text:SetWidth(textW)
  p.text:SetText(f.peekText)
  T.Ink(p.text, T.tokens.text)
  local _, size = p.text:GetFont()
  size = tonumber(size) or 13
  local ok, h = pcall(p.text.GetStringHeight, p.text)
  h = (ok and tonumber(h)) or size
  p.child:SetHeight(h + 4)
  local height = math.min(h, math.ceil((size + 3) * PEEK_MAX_LINES)) + PEEK_PAD * 2 + 4
  p:SetSize(width, height)
  p:ClearAllPoints()
  local top = f.GetTop and f:GetTop()
  local screenH = UIParent and UIParent.GetHeight and UIParent:GetHeight()
  local bottom = f.GetBottom and f:GetBottom()
  -- Above by default; below when it does not fit above, unless there is even less room below.
  local flip = false
  if top and screenH and top + height + 8 > screenH then
    flip = not (bottom and bottom < screenH - top)
  end
  if flip then
    p:SetPoint("TOP", f, "BOTTOM", 0, -6)
  else
    p:SetPoint("BOTTOM", f, "TOP", 0, 6)
  end
end

function Window:ApplyCombatHUD()
  local f = self.frame
  if not f or not self.collapsed then return end
  local fight = self.inCombat and true or false
  f.composerHolder:SetShown(not fight)
  f.sendBtn:SetShown(not fight)
  if fight then
    if type(f.effortBtn) == "table" then f.effortBtn:Hide() end
    if ns.Effort and ns.Effort.Close then ns.Effort:Close() end
    if f.composer.ClearFocus then f.composer:ClearFocus() end
  else
    self:LayoutHUD()
  end
  if f.hudHit then f.hudHit:Show() end
  self:SyncHUDHeight()
  self:RefreshHUD()
end

function Window:SetClickThrough(on)
  local f = self.frame
  if not f then return end
  local saved = self.hudMouseSaved
  if on then
    if self.clickThrough then return end
    self.clickThrough = true
    local keep = f.portraitBtn
    local function walk(fr)
      if fr ~= keep then
        if fr.IsMouseEnabled and fr.EnableMouse then
          saved[fr] = fr:IsMouseEnabled()
          fr:EnableMouse(false)
        end
        if fr.GetChildren then
          for _, child in ipairs({ fr:GetChildren() }) do
            walk(child)
          end
        end
      end
    end
    walk(f)
    if f.composer and f.composer.ClearFocus then f.composer:ClearFocus() end
  else
    if not self.clickThrough then return end
    self.clickThrough = false
    for fr, was in pairs(saved) do
      if fr.EnableMouse then fr:EnableMouse(was) end
    end
    for k in pairs(saved) do saved[k] = nil end
  end
end

function Window:Wake(force)
  if not self.collapsed or not self.frame then return end
  self.idleAt = (GetTime and GetTime() or 0) + IDLE_SECONDS
  if self.asleep or force then
    self.asleep = false
    self:SetClickThrough(false)
    ns.Theme:Fade(self.frame, 1, "FAST")
  end
end

function Window:Sleep()
  if not self.collapsed or not self.frame then return end
  self.asleep = true
  self:SetClickThrough(true)
  ns.Theme:Fade(self.frame, IDLE_ALPHA, "SLOW")
end

function Window:Collapse()
  local f = self.frame or self:Build()
  if self.collapsed then return end
  self:CancelSidebarDrag()
  ns.Theme:CloseTransientPopovers()
  self:HideRestorePrompt(true)
  if not f:IsShown() then f:Show() end
  local p1, _, p2, x, y = f:GetPoint(1)
  if p1 then self.fullPoint = { p1, p2, x, y } end
  self.collapsed = true
  self:SyncDividerVisibility()
  for _, r in ipairs(f.fullOnly or {}) do
    if type(r) == "table" and r.Hide then r:Hide() end
  end
  for _, r in ipairs(f.hudOnly or {}) do
    if type(r) == "table" and r.Show then r:Show() end
  end
  ns.Theme:RemoveDismissible(f)
  f:SetFrameStrata("MEDIUM")
  f:ClearAllPoints()
  f:SetPoint("BOTTOM", self.hudAnchor, "BOTTOM")
  f:SetSize(W_HUD, H_HUD)
  self:LayoutHUD()
  self:ApplyCombatHUD()
  self:Wake(true)
end

local function pushBaseWindow(f)
  ns.Theme:PushDismissible(f, {
    isBase = true,
    raise = false,
    isOpen = function(fr) return fr:IsShown() and not Window.collapsed end,
    onDismiss = function() Window:Hide() end,
  })
end

function Window:Expand(silent)
  local f = self.frame or self:Build()
  local was = self.collapsed
  local s = settings()
  self.collapsed = false
  self.combatCollapsed = false
  ns.Theme:CloseTransientPopovers()
  self:SetClickThrough(false)
  self.asleep = false
  if f.SetAlpha then f:SetAlpha(1) end
  for _, r in ipairs(f.hudOnly or {}) do
    if type(r) == "table" and r.Hide then r:Hide() end
  end
  for _, r in ipairs(f.fullOnly or {}) do
    if type(r) == "table" and r.Show then r:Show() end
  end
  f.composerHolder:Show()
  f.sendBtn:Show()
  f:SetFrameStrata("DIALOG")
  f:SetSize(s.width, s.height)
  if was and self.fullPoint and self.fullPoint[1] then
    f:ClearAllPoints()
    f:SetPoint(self.fullPoint[1], UIParent, self.fullPoint[2] or self.fullPoint[1], self.fullPoint[3] or 0, self.fullPoint[4] or 0)
  end
  self:ApplySidebarWidth(nil, true)
  self:SyncDividerVisibility()
  self:LayoutFull()
  if not silent then
    if not f:IsShown() then f:Show() end
    pushBaseWindow(f)
    self:Refresh()
    self:MaybeShowRestorePrompt()
  end
end

function Window:SetCombat(on)
  self.inCombat = on and true or false
  if self.inCombat then
    self:HideRestorePrompt(true)
    if ns.Effort and ns.Effort.Close then ns.Effort:Close() end
    if self.frame and self.frame:IsShown() and not self.collapsed then
      self.combatCollapsed = true
      self:Collapse()
    elseif self.frame and self.collapsed then
      self:ApplyCombatHUD()
      self:Wake(true)
    elseif self.frame and type(self.frame.effortBtn) == "table" then
      self:LayoutFull()
    end
  else
    if self.frame and self.collapsed then
      self:ApplyCombatHUD()
    end
    if self.combatCollapsed then
      self.combatCollapsed = false
      self:Expand()
    elseif self.frame and not self.collapsed then
      self:LayoutFull()
    end
    self:MaybeShowRestorePrompt()
    if ns.Bubble and ns.Bubble.Pump then
      ns.Bubble:Pump()
    end
  end
end

function Window:IsCollapsed()
  return self.collapsed == true
end

-- A click on a chat-frame echo's [open] / [reply] link (#58). Unknown chat ids
-- are ignored. In combat only the chat is selected (and the Compact HUD
-- repainted): the window never opens or takes keyboard focus there.
function Window:OpenChat(id, focusComposer)
  local chat = ns.Chats and ns.Chats:Get(id)
  if not chat then return false end
  ns.Chats:Select(id)
  local combat = self.inCombat or (InCombatLockdown and InCombatLockdown())
  if combat then
    self:Refresh()
    return true
  end
  self:Build()
  if self.collapsed then self:Expand() else self:Show() end
  if focusComposer and self.input and self.input.SetFocus then self.input:SetFocus() end
  return true
end

function Window:InCombat()
  return self.inCombat == true
end

-- Repaint / Persona / Sidebar / FontSize ---------------------------------------

function Window:RepaintTheme()
  if not self.frame then return end
  ns.Theme:RepaintWindowShell(self.frame, {
    side = self.side,
    headerRule = self.headerRule,
    welcomePortrait = type(self.welcome) == "table" and self.welcome.portrait or nil,
  })
  self:Refresh()
end

function Window:ApplyPersona(silent)
  if not self.frame then return end
  local p = persona()
  local T = ns.Theme
  T:RefreshTokens()
  if self.frame.portraitTex and ns.Personas and ns.Personas.SetPortrait then
    ns.Personas.SetPortrait(self.frame.portraitTex, p)
  end
  if type(self.frame.titleFS) == "table" and self.frame.titleFS.SetText then
    self.frame.titleFS:SetText(p.fullName or p.name)
  elseif self.frame.SetTitle then
    pcall(self.frame.SetTitle, self.frame, p.fullName or p.name)
  end
  if type(self.frame.sub) == "table" then
    self.frame.sub:SetText(p.device or p.role or "")
  end
  if type(self.placeholder) == "table" then
    self.placeholder:SetText(p.placeholder or "")
  end
  if type(self.welcome) == "table" then
    if type(self.welcome.portrait) == "table" and type(self.welcome.portrait.icon) == "table" then
      ns.Personas.SetPortrait(self.welcome.portrait.icon, p)
    end
    self.welcome.sub:SetText(p.sub or "")
  end
  if silent then
    T:RepaintWindowShell(self.frame, {
      welcomePortrait = type(self.welcome) == "table" and self.welcome.portrait or nil,
    })
  else
    self:RepaintTheme()
  end
  if self.restoreFrame and self.restoreFrame:IsShown() then
    self:UpdateRestorePrompt()
  end
end

function Window:SetSidebar(shown, silent)
  local s = settings()
  s.sidebar = shown and true or false
  if not s.sidebar then self:CancelSidebarDrag() end
  if self.side then self.side:SetShown(s.sidebar) end
  self:SyncDividerVisibility()
  if self.main and self.body then
    self.main:ClearAllPoints()
    self.main:SetPoint("TOPRIGHT", self.body, "TOPRIGHT", 0, 0)
    self.main:SetPoint("BOTTOMRIGHT", self.body, "BOTTOMRIGHT", 0, 0)
    if s.sidebar then
      self.main:SetPoint("TOPLEFT", self.side, "TOPRIGHT", ns.Theme:SidebarGap(), 0)
    else
      self.main:SetPoint("TOPLEFT", self.body, "TOPLEFT", 0, 0)
    end
  end
  if not silent then self:Refresh() end
end

function Window:SetFontSize(size)
  local clamped = ns.Theme:SetFontSize(size)
  if self.collapsed and self.frame then
    self:LayoutHUD()
    self:SyncHUDHeight()
  end
  self:Refresh()
  return clamped
end

function Window:ConfirmDelete(btn, chatId)
  local cur = ns.Chats:Get(chatId)
  if cur and cur.fieldNotes then return end
  if btn.confirmFor == chatId then
    btn.confirmFor = nil
    ns.Theme:SetButtonText(btn, L.DELETE_CHAT)
    ns.Chats:Delete(chatId)
    self:Refresh()
    return
  end
  btn.confirmFor = chatId
  ns.Theme:SetButtonText(btn, L.CONFIRM_DELETE)
  C_Timer.After(3, function()
    if btn.confirmFor == chatId then
      btn.confirmFor = nil
      ns.Theme:SetButtonText(btn, L.DELETE_CHAT)
    end
  end)
end

-- Flat Tinker... gear menu -----------------------------------------------------

local REPLY_CYCLE = { "short", "balanced", "detailed" }
local RETENTION_CYCLE = { "sources", "minimal", "all" }
local THEME_CYCLE = { "auto", "blizzard", "daylight" }
local SIZE_CYCLE = { 13, 15, 11 }

local function replyLengthLabel(v)
  if v == "short" then return L.REPLY_SHORT end
  if v == "detailed" then return L.REPLY_DETAILED end
  return L.REPLY_BALANCED
end

local function retentionLabel(v)
  if v == "minimal" then return L.RETENTION_MINIMAL end
  if v == "all" then return L.RETENTION_ALL end
  return L.RETENTION_SOURCES
end

local function textSizeLabel(sz)
  if sz >= 15 then return L.TEXT_LARGE end
  if sz <= 11 then return L.TEXT_SMALL end
  return L.TEXT_NORMAL
end

local function uplinkSizeLabel(v)
  if v == 2 then return L.UPLINK_SIZE_SMALL end
  if v == 3 then return L.UPLINK_SIZE_NORMAL end
  if v == 4 then return L.UPLINK_SIZE_LARGE end
  return L.UPLINK_SIZE_AUTO
end

local function nextInCycle(list, cur)
  for i, v in ipairs(list) do
    if v == cur then return list[(i % #list) + 1] end
  end
  return list[1]
end

function Window:TinkerItems()
  local s = settings()
  local T = ns.Theme
  local p = persona()
  local len = ns.Core and ns.Core.ReplyLength and ns.Core:ReplyLength() or "balanced"
  local thoughts = (not ns.Core or not ns.Core.ThoughtsEnabled or ns.Core:ThoughtsEnabled())
  local ret = ns.Core and ns.Core.RetentionMode and ns.Core:RetentionMode() or "all"
  local wantTheme = T:WantMode()
  local soundOn = (s.sound ~= false)

  local items = {
    { key = "companion", label = L.TINKER_COMPANION .. ": " .. p.name },
    { key = "replyLength", label = L.TINKER_REPLY_LENGTH .. ": " .. replyLengthLabel(len) },
    { key = "thoughts", label = L.TINKER_THOUGHTS .. ": " .. (thoughts and L.ON or L.OFF) },
    { key = "retention", label = L.TINKER_RETENTION .. ": " .. retentionLabel(ret) },
    { key = "theme", label = L.TINKER_THEME .. ": " .. T:ModeLabel(wantTheme) },
  }
  if ns.Effort and ns.Effort.CanChooseLook and ns.Effort:CanChooseLook() then
    items[#items + 1] = { key = "effortLook", label = L.TINKER_EFFORT_LOOK .. ": " .. ns.Effort:LookLabel(ns.Effort:CurrentLookId()) }
  end
  items[#items + 1] = { key = "textSize", label = L.TINKER_TEXT_SIZE .. ": " .. textSizeLabel(T:FontSize()) }
  items[#items + 1] = { key = "sound", label = L.TINKER_SOUND .. ": " .. (soundOn and L.ON or L.OFF) }
  items[#items + 1] = { key = "sidebar", label = s.sidebar and L.TINKER_SIDEBAR_HIDE or L.TINKER_SIDEBAR_SHOW }
  items[#items + 1] = { key = "hud", label = L.TINKER_HUD }
  if type(ns.WhatsNew) == "table" and #ns.WhatsNew > 0 then
    items[#items + 1] = { key = "whatsNew", label = L.TINKER_WHATS_NEW }
  end
  if ns.RuneHalo then
    items[#items + 1] = { key = "moveUplink", label = L.TINKER_MOVE_UPLINK .. ": " .. (ns.RuneHalo:IsMoveMode() and L.ON or L.OFF) }
  end
  if ns.RuneHalo and ns.RuneHalo.CycleSize then
    items[#items + 1] = { key = "uplinkSize", label = L.TINKER_UPLINK_SIZE .. ": " .. uplinkSizeLabel(ns.RuneHalo:GetSize()) }
  end
  if ns.Proactive then
    items[#items + 1] = { key = "pauseNotes", label = L.TINKER_PAUSE_NOTES .. ": " .. (ns.Proactive:Paused() and L.ON or L.OFF) }
  end
  if ns.Options and ns.Options.Open then
    items[#items + 1] = { key = "options", label = L.TINKER_OPTIONS }
  end
  return items
end

function Window:HandleTinker(key)
  local s = settings()
  local T = ns.Theme
  if key == "companion" then
    self:ShowChooser()
  elseif key == "replyLength" then
    local cur = ns.Core and ns.Core:ReplyLength() or "balanced"
    if ns.Core and ns.Core.SetReplyLength then
      ns.Core:SetReplyLength(nextInCycle(REPLY_CYCLE, cur))
    end
  elseif key == "thoughts" then
    if ns.Core and ns.Core.SetThoughtsEnabled then
      ns.Core:SetThoughtsEnabled(not ns.Core:ThoughtsEnabled())
      self:RefreshConversation(true)
    end
  elseif key == "retention" then
    local cur = ns.Core and ns.Core:RetentionMode() or "all"
    if ns.Core and ns.Core.SetRetentionMode then
      ns.Core:SetRetentionMode(nextInCycle(RETENTION_CYCLE, cur))
    end
  elseif key == "theme" then
    local nextTheme = nextInCycle(THEME_CYCLE, T:WantMode())
    local _, needsReload = T:SetWantMode(nextTheme)
    self:RefreshStatusBar()
    if needsReload then
      T:PromptReload(nextTheme)
    end
  elseif key == "effortLook" then
    if ns.Effort and ns.Effort.CycleLook then ns.Effort:CycleLook() end
  elseif key == "textSize" then
    self:SetFontSize(nextInCycle(SIZE_CYCLE, T:FontSize()))
  elseif key == "sound" then
    if ns.Bubble and ns.Bubble.ToggleSound then
      ns.Bubble:ToggleSound()
    else
      s.sound = (s.sound == false)
    end
  elseif key == "sidebar" then
    self:SetSidebar(not s.sidebar)
  elseif key == "hud" then
    self:Collapse()
  elseif key == "whatsNew" then
    self:ShowWhatsNew()
  elseif key == "moveUplink" then
    local _, why = ns.RuneHalo:ToggleMoveMode()
    if why == "dui" then print(L.UPLINK_MOVE_DUI) end
  elseif key == "uplinkSize" then
    if ns.RuneHalo and ns.RuneHalo.CycleSize then ns.RuneHalo:CycleSize() end
  elseif key == "pauseNotes" then
    if ns.Proactive then ns.Proactive:SetPaused(not ns.Proactive:Paused()) end
  elseif key == "options" then
    if ns.Options and ns.Options.Open then ns.Options:Open() end
  end
end

function Window:OpenTinker(owner)
  local items = self:TinkerItems()
  return ns.Theme:OpenMenu(owner, L.TINKER_TITLE, items, function(k)
    Window:HandleTinker(k)
  end)
end

-- Sidebar chat list ------------------------------------------------------------

function Window:Heading(i)
  local h = self.headings[i]
  if h then return h end
  h = ns.Theme:CreateText(self.list, "tiny", ns.Theme.tokens.off)
  self.headings[i] = h
  return h
end

function Window:Row(i)
  local row = self.rows[i]
  if row then return row end
  local T = ns.Theme
  local t = T.tokens
  row = CreateFrame("Button", nil, self.list)
  row:SetHeight(ROW_H - 2)

  local selected = row:CreateTexture(nil, "BACKGROUND")
  selected:SetAllPoints()
  row.selected = selected

  local bar = row:CreateTexture(nil, "ARTWORK")
  bar:SetPoint("TOPLEFT", 0, -2)
  bar:SetPoint("BOTTOMLEFT", 0, 2)
  bar:SetWidth(2)
  row.accentBar = bar

  T:StyleListRowHighlight(row)

  local face = row:CreateTexture(nil, "ARTWORK")
  face:SetSize(AVATAR, AVATAR)
  face:SetPoint("LEFT", 6, 0)
  T.MaskCircle(row, face)
  row.face = face

  -- How long ago the chat changed, top right; the delete button takes its place on hover.
  local age = T:CreateText(row, "tiny", t.label)
  age:SetPoint("TOPRIGHT", row, "TOPRIGHT", -6, -10)
  if age.SetWordWrap then age:SetWordWrap(false) end
  row.age = age

  local name = T:CreateText(row, "small", t.text)
  name:SetPoint("TOPLEFT", face, "TOPRIGHT", 7, -1)
  name:SetPoint("RIGHT", age, "LEFT", -4, 0)
  if name.SetWordWrap then name:SetWordWrap(false) end
  row.name = name

  local info = T:CreateText(row, "tiny", t.label)
  info:SetPoint("TOPLEFT", name, "BOTTOMLEFT", 0, -2)
  info:SetPoint("RIGHT", -20, 0)
  if info.SetWordWrap then info:SetWordWrap(false) end
  if info.SetMaxLines then info:SetMaxLines(1) end
  row.info = info

  local dot = row:CreateTexture(nil, "OVERLAY")
  dot:SetSize(8, 8)
  dot:SetPoint("BOTTOMRIGHT", face, "BOTTOMRIGHT", 2, -1)
  T.PaintColor(dot, t.ok)
  T.MaskCircle(row, dot)
  row.dot = dot

  local rule = row:CreateTexture(nil, "ARTWORK")
  rule:SetPoint("BOTTOMLEFT", 6, 0)
  rule:SetPoint("BOTTOMRIGHT", -6, 0)
  rule:SetHeight(1)
  T.PaintColor(rule, t.line)
  rule:Hide()
  row.pinRule = rule

  local x = CreateFrame("Button", nil, row)
  x:SetSize(14, 14)
  x:SetPoint("RIGHT", -4, 0)
  x:SetNormalTexture("Interface\\Buttons\\UI-GroupLoot-Pass-Up")
  x:SetHighlightTexture("Interface\\Buttons\\UI-GroupLoot-Pass-Up")
  x.confirm = false
  x:Hide()
  x:SetScript("OnClick", function(selfBtn)
    if row.isPinned then return end
    if selfBtn.confirm == true then
      ns.Chats:Delete(row.chatId)
      Window:Refresh()
      return
    end
    selfBtn.confirm = true
    row.info:SetText("|cffff6060" .. L.CLICK_AGAIN_DELETE .. "|r")
    C_Timer.After(3, function() selfBtn.confirm = false; Window:RefreshList() end)
  end)
  row.deleteBtn = x
  local function hover(on)
    if row.isPinned then x:Hide() else x:SetShown(on or x.confirm == true) end
    row.age:SetShown(not row.isPinned and not x:IsShown())
  end
  row.hover = hover
  row:SetScript("OnEnter", function() hover(true) end)
  row:SetScript("OnLeave", function() if not x:IsMouseOver() then hover(false) end end)
  x:HookScript("OnLeave", function() if not row:IsMouseOver() then hover(false) end end)

  row:RegisterForClicks("LeftButtonUp", "RightButtonUp")
  row:SetScript("OnClick", function(selfRow, button)
    if button == "RightButton" then
      if selfRow.isPinned then return end
      local chat = ns.Chats:Get(selfRow.chatId)
      if not chat then return end
      local items = {
        { key = "icon", label = L.CHAT_ICON_CHOOSE },
      }
      if chat.iconManual then
        items[#items + 1] = { key = "reset-icon", label = L.CHAT_ICON_RESET }
      end
      items[#items + 1] = { key = "rename", label = L.CHAT_ICON_RENAME }
      ns.Theme:OpenMenu(selfRow, chat.title, items, function(choice)
        if choice == "icon" then
          Window:OpenIconPicker(selfRow.chatId, selfRow)
        elseif choice == "reset-icon" then
          ns.Chats:ClearManualIcon(selfRow.chatId)
          Window:RefreshList()
        elseif choice == "rename" then
          local cur = ns.Chats:Get(selfRow.chatId)
          if not cur or cur.fieldNotes then return end
          Window:CloseIconPicker()
          Window.choosing = false
          ns.Chats:Select(cur.id)
          Window:Refresh()
          if Window.titleBtn and Window.renameBox then
            Window.titleBtn:Hide()
            Window.renameBox:SetText(cur.title or "")
            Window.renameBox:Show()
            Window.renameBox:SetFocus()
            if Window.renameBox.HighlightText then Window.renameBox:HighlightText() end
          end
        end
      end)
      return
    end
    Window:CloseIconPicker()
    ns.Chats:Select(selfRow.chatId)
    Window.choosing = false
    if Window.renameBox then Window.renameBox:Hide() end
    if Window.titleBtn then Window.titleBtn:Show() end
    Window:Refresh()
  end)
  self.rows[i] = row
  return row
end

function Window:ListViewportWidth()
  local sideW = (self.side and self.side.GetWidth and self.side:GetWidth()) or SIDEBAR_DEFAULT_W
  local inset = ns.Theme:ScrollRightInset(self.listScroll)
  return max(40, floor(sideW - LIST_SCROLL_LEFT - inset))
end

function Window:RefreshList()
  if not self.list then return end
  local width = self:ListViewportWidth()
  self.list:SetWidth(width)
  local T = ns.Theme
  local t = T.tokens
  local p = persona()
  local y, rowIndex, headIndex, lastGroup = 0, 0, 0, nil

  for _, c in ipairs(ns.Chats:All()) do
    if not c.fieldNotes then
      local group = dayGroup(c.updated)
      if group ~= lastGroup then
        lastGroup = group
        headIndex = headIndex + 1
        local h = self:Heading(headIndex)
        h:ClearAllPoints()
        h:SetPoint("TOPLEFT", 6, -(y + 6))
        h:SetText(group)
        T.Ink(h, t.off)
        h:Show()
        y = y + 22
      end
    end
    rowIndex = rowIndex + 1
    local row = self:Row(rowIndex)
    row:ClearAllPoints()
    row:SetPoint("TOPLEFT", 0, -y)
    row:SetWidth(width)
    row.chatId = c.id
    row.isPinned = (c.fieldNotes == true)

    if c.fieldNotes then
      row.face:SetTexture("Interface\\Icons\\INV_Misc_Note_01")
      if row.face.SetTexCoord then row.face:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
      row.deleteBtn:Hide()
      row.pinRule:Show()
    else
      local tex = c.icon and ns.Chats.ResolveIconTexture and ns.Chats.ResolveIconTexture(c.icon) or nil
      if tex then
        row.face:SetTexture(tex)
        if row.face.SetTexCoord then row.face:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
      else
        ns.Personas.SetPortrait(row.face, p)
      end
      row.pinRule:Hide()
    end

    row.name:SetText(escape(c.title))
    row.updated = c.updated
    row.age:SetText(row.isPinned and "" or Window.RelativeAge(c.updated))
    T.Ink(row.age, t.label)
    row.hover(row:IsMouseOver())
    local pending
    for _, m in ipairs(c.messages) do
      if m.status == "pending" then pending = m break end
    end

    if row.deleteBtn.confirm ~= true then
      if pending then
        local line = string.format(L.IS_TYPING, p.name)
        if type(pending.cue) == "string" and pending.cue ~= "" and not pending.cancelling and ns.Personas and ns.Personas.CueText then
          line = line .. " · " .. oneLine(ns.Personas:CueText(pending.cue, pending.cueArg, LIST_CUE_TICK))
        end
        row.info:SetText(escape(line))
        T.Ink(row.info, t.warn)
      elseif c.fieldNotes then
        local n = #c.messages
        local sub = n == 0 and L.FIELD_NOTES_EMPTY
          or string.format(n == 1 and L.FIELD_NOTES_COUNT_ONE or L.FIELD_NOTES_COUNT_MANY, n)
        row.info:SetText(sub)
        T.Ink(row.info, t.label)
      else
        row.info:SetText(escape(Window.ChatPreview(c)))
        T.Ink(row.info, t.label)
      end
    end

    local isCurrent = (c.id == (ns.db and ns.db.currentChat))
    T:StyleListRow(row, isCurrent)
    T.Ink(row.name, (isCurrent or c.fieldNotes) and t.title or t.text)
    row.dot:SetShown(c.unread and true or false)
    row:Show()
    y = y + ROW_H + (c.fieldNotes and 4 or 0)
  end

  for i = rowIndex + 1, #self.rows do self.rows[i]:Hide() end
  for i = headIndex + 1, #self.headings do self.headings[i]:Hide() end
  self.agesAt = time()
  self.list:SetHeight(max(10, y))
  if self.listScroll and self.listScroll.UpdateScrollChildRect then
    self.listScroll:UpdateScrollChildRect()
  end
  if self.listScroll and type(self.listScroll.bar) == "table" and type(self.listScroll.bar.Update) == "function" then
    pcall(self.listScroll.bar.Update)
  end
end

-- Moves the rows' ages on ("now" becomes "1m") while the list stays open.
function Window:RefreshAges()
  self.agesAt = time()
  for _, row in ipairs(self.rows or {}) do
    if row:IsShown() and not row.isPinned then
      row.age:SetText(Window.RelativeAge(row.updated))
    end
  end
end

-- Conversation message cards & Consulted Drawer --------------------------------

local function createDrawer(box, t)
  local T = ns.Theme
  local drawer = CreateFrame("Button", nil, box)
  drawer:SetHeight(16)
  local dIcon = drawer:CreateTexture(nil, "ARTWORK")
  dIcon:SetSize(12, 12)
  dIcon:SetPoint("LEFT", 0, 0)
  drawer.icon = dIcon
  local dLabel = T:CreateText(drawer, "tiny", t.label)
  dLabel:SetPoint("LEFT", dIcon, "RIGHT", 4, 0)
  drawer.label = dLabel
  drawer:SetScript("OnEnter", function() T.Ink(dLabel, T.tokens.accent) end)
  drawer:SetScript("OnLeave", function() T.Ink(dLabel, T.tokens.label) end)
  drawer:Hide()

  local drawerText = T:CreateText(box, "tiny", t.label)
  if drawerText.SetWordWrap then drawerText:SetWordWrap(true) end
  if drawerText.SetSpacing then drawerText:SetSpacing(2) end
  drawerText:Hide()
  return drawer, drawerText
end

function Window:Bubble(i)
  local b = self.bubbles[i]
  if b then return b end
  local T = ns.Theme
  local t = T.tokens

  b = CreateFrame("Frame", nil, self.content)
  local face = b:CreateTexture(nil, "ARTWORK")
  face:SetSize(AVATAR, AVATAR)
  face:SetPoint("TOPLEFT", 2, -2)
  T.MaskCircle(b, face)
  b.face = face

  local who = T:CreateText(b, "small", t.title)
  b.who = who

  local meta = T:CreateText(b, "tiny", t.off)
  b.meta = meta

  local box = CreateFrame("Frame", nil, b, BACKDROP)
  b.box = box
  if box.SetHyperlinksEnabled then
    pcall(box.SetHyperlinksEnabled, box, true)
    box:SetScript("OnHyperlinkClick", function(selfBox, link, linkText, button)
      if ns.RichText and type(ns.RichText.HandleLink) == "function" then
        local ok, handled = pcall(ns.RichText.HandleLink, ns.RichText, link, linkText, button, selfBox)
        if ok and handled then return end
      end
      if SetItemRef then pcall(SetItemRef, link, linkText, button, selfBox) end
    end)
    box:SetScript("OnHyperlinkEnter", function(selfBox, link, linkText)
      if not GameTooltip then return end
      if ns.RichText and type(ns.RichText.ShowTooltip) == "function" then
        local ok, handled = pcall(ns.RichText.ShowTooltip, ns.RichText, selfBox, link, linkText)
        if ok and handled then return end
      end
      GameTooltip:SetOwner(selfBox, "ANCHOR_CURSOR")
      if pcall(GameTooltip.SetHyperlink, GameTooltip, link) then GameTooltip:Show() else GameTooltip:Hide() end
    end)
    box:SetScript("OnHyperlinkLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  end

  local spin = T:CreateSpinner(box, 12)
  spin:Hide()
  b.spin = spin

  -- Activity Cue uses neutral ink (NEVER persona color).
  local cue = T:CreateText(box, "small", t.text)
  if cue.SetWordWrap then cue:SetWordWrap(true) end
  cue:Hide()
  b.cue = cue

  -- Thought Whisper: muted italic unquoted fragment.
  local whisper = T:CreateText(box, "small", t.label)
  T:ApplyFont(whisper, "Whisper")
  if whisper.SetWordWrap then whisper:SetWordWrap(true) end
  whisper.unquoted = true
  whisper:Hide()
  b.whisper = whisper

  local text = T:CreateText(box, "body", t.text)
  T:ApplyFont(text, "Body")
  text:SetJustifyH("LEFT")
  text:SetJustifyV("TOP")
  if text.SetSpacing then text:SetSpacing(3) end
  if text.SetWordWrap then text:SetWordWrap(true) end
  b.text = text
  b.macroBtns = {}

  local cancelNote = T:CreateText(box, "small", t.label)
  if cancelNote.SetWordWrap then cancelNote:SetWordWrap(true) end
  cancelNote:Hide()
  b.cancelNote = cancelNote

  -- Collapsible drawers: Consulted (sources) and Thoughts (Thought Trail)
  b.drawer, b.drawerText = createDrawer(box, t)
  b.tDrawer, b.tDrawerText = createDrawer(box, t)

  local action = CreateFrame("Button", nil, b)
  action:SetSize(64, 16)
  local aLabel = T:CreateText(action, "tiny", t.accent)
  aLabel:SetPoint("CENTER")
  action.label = aLabel
  action:SetScript("OnEnter", function() T.Ink(aLabel, T.tokens.title) end)
  action:SetScript("OnLeave", function() T.Ink(aLabel, T.tokens.accent) end)
  b.action = action

  self.bubbles[i] = b
  return b
end

function Window:UpdatePendingCard(b, entry)
  local p = persona()
  local T = ns.Theme.tokens
  local hasPartial = type(entry.partial) == "string" and entry.partial ~= ""
  local tick = self.animTick or 0
  if hasPartial then
    b.spin:Hide()
    b.cue:Hide()
    b.whisper:Hide()
    b.text:Show()
    b.text:SetText(Window.RenderAnswer(entry.partial))
    ns.Theme.Ink(b.text, T.text)
    if entry.cancelling then
      b.cancelNote:Show()
      b.cancelNote:SetText(p.cancelling or L.CANCELLING)
    else
      b.cancelNote:Hide()
    end
    return
  end

  b.text:Hide()
  b.cancelNote:Hide()
  b.tDrawer:Hide()
  b.tDrawerText:Hide()
  b.spin:Show()
  b.cue:Show()
  local cueLine
  if entry.cancelling then
    cueLine = p.cancelling or L.CANCELLING
  elseif ns.Personas and ns.Personas.CueText then
    cueLine = ns.Personas:CueText(entry.cue, entry.cueArg, tick)
  else
    cueLine = ns.Personas:ThinkingText(tick)
  end
  b.cue:SetText(cueLine)
  ns.Theme.Ink(b.cue, T.text) -- never persona color on Activity Cue

  local showThoughts = not entry.cancelling
    and type(entry.thought) == "string" and entry.thought ~= ""
    and (not (ns.Core and ns.Core.ThoughtsEnabled) or ns.Core:ThoughtsEnabled())
  if showThoughts then
    b.whisper:Show()
    b.whisper:SetText(escapeThought(entry.thought)) -- unquoted muted Thought Whisper
    ns.Theme.Ink(b.whisper, T.label)
  else
    b.whisper:Hide()
  end
end

function Window:PlaceCard(i, y, opts)
  local b = self:Bubble(i)
  local T = ns.Theme
  local tok = T.tokens
  local p = persona()
  local width = self.content:GetWidth()
  if not width or width < 100 then width = 420 end

  local kind = opts.kind
  local mine = (kind == "user")
  local isPendingTurn = (kind == "pending" or kind == "streaming")
  local maxW = floor(width * (mine and 0.70 or 0.84))
  local pad = 10
  local innerW = max(80, maxW - pad * 2)

  b.entry = opts.entry
  b.pending = (kind == "pending")

  -- Apply font size & ink (body/cue NEVER use persona color)
  T:ApplyFont(b.text, "Body")
  T:ApplyFont(b.whisper, "Whisper")
  T:StyleCard(b.box, opts.cardStyle or kind)

  -- Reset inner sections
  b.spin:Hide()
  b.cue:Hide()
  b.whisper:Hide()
  b.text:Hide()
  b.cancelNote:Hide()
  b.drawer:Hide()
  b.drawerText:Hide()
  b.tDrawer:Hide()
  b.tDrawerText:Hide()
  for _, mb in ipairs(b.macroBtns or {}) do mb:Hide() end

  local innerH = pad
  local widest = 60

  local function placeDrawer(drawer, drawerText, items, header, openKey, whisperStyle, isTop)
    local entry = opts.entry
    local isOpen = entry and entry[openKey] == true
    if not isTop then innerH = innerH + 2 end
    drawer:Show()
    drawer:ClearAllPoints()
    drawer:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
    drawer:SetWidth(innerW)
    drawer.label:SetText(string.format(header, #items))
    T.Ink(drawer.label, tok.label)
    T:StyleDrawerChevron(drawer.icon, isOpen)
    drawer:SetScript("OnClick", function()
      if entry then
        entry[openKey] = not entry[openKey]
        Window:RefreshConversation(true)
      end
    end)
    local lw = (drawer.label.GetStringWidth and drawer.label:GetStringWidth() or 70) + 18
    widest = max(widest, lw)

    if isOpen then
      innerH = innerH + 18
      drawerText:Show()
      drawerText:ClearAllPoints()
      drawerText:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad + 14, -innerH)
      drawerText:SetWidth(innerW - 14)
      if whisperStyle then
        T:ApplyFont(drawerText, "Whisper")
        local lines = {}
        for idx, item in ipairs(items) do lines[idx] = escapeThought(item) end
        drawerText:SetText("- " .. table.concat(lines, "\n- "))
      else
        drawerText:SetText("- " .. table.concat(items, "\n- "))
      end
      T.Ink(drawerText, tok.label)
      innerH = innerH + textHeight(drawerText, innerW - 14, #items) + (isTop and 6 or 4)
      widest = innerW
    else
      innerH = innerH + (isTop and 22 or 18)
    end
  end

  if isPendingTurn and opts.entry then
    local entry = opts.entry
    local hasPartial = type(entry.partial) == "string" and entry.partial ~= ""
    self:UpdatePendingCard(b, entry)

    if not hasPartial then
      b.spin:ClearAllPoints()
      b.spin:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH - 1)
      b.cue:ClearAllPoints()
      b.cue:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad + 16, -innerH)
      b.cue:SetWidth(innerW - 16)
      local cueH = textHeight(b.cue, innerW - 16, 1)
      innerH = innerH + cueH + 4
      widest = max(widest, min(innerW, (b.cue.GetStringWidth and b.cue:GetStringWidth() or innerW) + 18))

      if b.whisper:IsShown() then
        b.whisper:ClearAllPoints()
        b.whisper:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad + 16, -innerH)
        b.whisper:SetWidth(innerW - 16)
        local wH = textHeight(b.whisper, innerW - 16, 1)
        innerH = innerH + wH + 4
        widest = innerW
      end
    else
      if type(opts.thoughts) == "table" and #opts.thoughts > 0 then
        placeDrawer(b.tDrawer, b.tDrawerText, opts.thoughts, L.THOUGHTS_HEADER, "thoughtsOpen", true, true)
      end
      b.text:ClearAllPoints()
      b.text:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
      b.text:SetWidth(innerW)
      local tH = textHeight(b.text, innerW, 2)
      innerH = innerH + tH + 4
      widest = innerW
      if b.cancelNote:IsShown() then
        b.cancelNote:ClearAllPoints()
        b.cancelNote:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
        b.cancelNote:SetWidth(innerW)
        innerH = innerH + textHeight(b.cancelNote, innerW, 1) + 4
      end
    end
  else
    -- Thought Trail drawer at the top of the card, above the reply (done and cancelled cards).
    local trail = opts.thoughts
    if type(trail) == "table" and #trail > 0 then
      placeDrawer(b.tDrawer, b.tDrawerText, trail, L.THOUGHTS_HEADER, "thoughtsOpen", true, true)
    elseif type(opts.whisper) == "string" and opts.whisper ~= "" then
      -- Legacy single retained Thought Whisper fallback when no Thought Trail exists (retention == "all").
      b.whisper:Show()
      b.whisper:ClearAllPoints()
      b.whisper:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
      b.whisper:SetWidth(innerW)
      b.whisper:SetText(escapeThought(opts.whisper))
      T.Ink(b.whisper, tok.label)
      innerH = innerH + textHeight(b.whisper, innerW, 1) + 6
      widest = innerW
    end

    if type(opts.text) == "string" and opts.text ~= "" then
      b.text:Show()
      b.text:ClearAllPoints()
      b.text:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
      b.text:SetWidth(innerW)
      b.text:SetText(opts.text)
      T.Ink(b.text, kind == "cancelled" and tok.label or tok.text)
      local natW = (b.text.GetUnboundedStringWidth and b.text:GetUnboundedStringWidth()) or (b.text.GetStringWidth and b.text:GetStringWidth()) or innerW
      if natW <= 0 then natW = innerW end
      local tw = min(innerW, max(40, floor(natW + 2)))
      b.text:SetWidth(tw)
      widest = max(widest, tw)
      innerH = innerH + textHeight(b.text, tw, 1) + 4
    end

    local macros = opts.macros
    if type(macros) == "table" and #macros > 0 then
      b.macroBtns = b.macroBtns or {}
      for idx = 1, min(3, #macros) do
        local m = macros[idx]
        local btnLabel = (type(m.label) == "string" and m.label ~= "")
          and string.format(L.COPY_MACRO_NAMED or "Copy macro: %s", m.label)
          or (L.COPY_MACRO or "Copy macro")
        local btn = b.macroBtns[idx]
        if not btn then
          btn = T:CreateButton(b.box, btnLabel, 130, 20, false)
          b.macroBtns[idx] = btn
        else
          T:SetButtonText(btn, btnLabel)
        end
        local fs = type(btn.GetFontString) == "function" and btn:GetFontString() or nil
        local tw = (type(fs) == "table" and type(fs.GetStringWidth) == "function" and fs:GetStringWidth()) or (#btnLabel * 6)
        local btnW = min(innerW, max(96, floor(tw + 24)))
        if btn.SetSize then btn:SetSize(btnW, 20) end
        btn:ClearAllPoints()
        btn:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
        local macroBody = m.body
        local heading = (type(m.label) == "string" and m.label ~= "")
          and string.format(L.COPY_MACRO_HEADING or "Copy macro: %s", m.label)
          or (L.COPY_MACRO or "Copy macro")
        btn:SetScript("OnClick", function()
          Window:ShowCopy(macroBody, heading)
        end)
        btn:Show()
        widest = max(widest, btnW)
        innerH = innerH + 24
      end
    end

    if type(opts.cancelNote) == "string" and opts.cancelNote ~= "" then
      b.cancelNote:Show()
      b.cancelNote:ClearAllPoints()
      b.cancelNote:SetPoint("TOPLEFT", b.box, "TOPLEFT", pad, -innerH)
      b.cancelNote:SetWidth(innerW)
      b.cancelNote:SetText(opts.cancelNote)
      T.Ink(b.cancelNote, tok.label)
      innerH = innerH + textHeight(b.cancelNote, innerW, 1) + 4
      widest = innerW
    end

    local sources = opts.sources
    if type(sources) == "table" and #sources > 0 then
      placeDrawer(b.drawer, b.drawerText, sources, L.CONSULTED_HEADER, "drawerOpen")
    end
  end

  local boxH = max(30, innerH + pad - 2)
  local boxW = min(maxW, widest + pad * 2)
  local drawerW = max(60, boxW - pad * 2)
  if b.tDrawer:IsShown() then b.tDrawer:SetWidth(drawerW) end
  if b.drawer:IsShown() then b.drawer:SetWidth(drawerW) end

  b.face:ClearAllPoints()
  b.who:ClearAllPoints()
  b.meta:ClearAllPoints()
  b.box:ClearAllPoints()
  b.action:ClearAllPoints()

  if mine then
    setPlayerPortrait(b.face)
    b.face:SetPoint("TOPRIGHT", b, "TOPRIGHT", -2, -2)
    b.who:SetPoint("TOPRIGHT", b.face, "TOPLEFT", -8, 0)
    b.who:SetText(L.YOU)
    T.Ink(b.who, tok.title)
    b.meta:SetPoint("RIGHT", b.who, "LEFT", -6, 0)
    b.box:SetPoint("TOPRIGHT", b.face, "TOPLEFT", -6, -16)
    b.action:SetPoint("RIGHT", b.meta, "LEFT", -6, 0)
  else
    if opts.proactive then
      b.face:SetTexture("Interface\\Icons\\INV_Misc_Note_01")
      if b.face.SetTexCoord then b.face:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
    else
      ns.Personas.SetPortrait(b.face, p)
    end
    b.face:SetPoint("TOPLEFT", b, "TOPLEFT", 2, -2)
    b.who:SetPoint("TOPLEFT", b.face, "TOPRIGHT", 8, 0)
    b.who:SetText(opts.header or (p.nameColor .. p.name .. "|r"))
    if opts.proactive then T.Ink(b.who, tok.title) end
    b.meta:SetPoint("LEFT", b.who, "RIGHT", 6, 0)
    b.box:SetPoint("TOPLEFT", b.face, "TOPRIGHT", 6, -16)
    b.action:SetPoint("LEFT", b.meta, "RIGHT", 6, 0)
  end

  b.box:SetSize(boxW, boxH)
  b.meta:SetText(opts.meta or "")
  T.Ink(b.meta, tok.off)

  b.action:SetShown(opts.onAction ~= nil)
  if opts.onAction then
    b.action.label:SetText(opts.actionLabel or "")
    T.Ink(b.action.label, tok.accent)
    b.action:SetScript("OnClick", opts.onAction)
  end

  local totalH = 16 + boxH + 6
  b:SetSize(width - 4, totalH)
  b:ClearAllPoints()
  b:SetPoint("TOPLEFT", self.content, "TOPLEFT", 2, -y)
  b:Show()
  return totalH
end

-- Welcome & Assistant Chooser --------------------------------------------------

function Window:ShowWelcome(isFieldNotes)
  local T = ns.Theme
  local tok = T.tokens
  if not self.welcome then
    local w = CreateFrame("Frame", nil, self.content)
    local portrait = T:CreatePortrait(w, 64)
    portrait:SetPoint("TOP", 0, -10)
    portrait:SetScript("OnClick", function() Window:ShowChooser() end)
    w.portrait = portrait

    local hello = T:CreateText(w, "title", tok.title)
    hello:SetPoint("TOP", portrait, "BOTTOM", 0, -10)
    hello:SetJustifyH("CENTER")
    w.hello = hello

    local sub = T:CreateText(w, "body", tok.label)
    sub:SetPoint("TOP", hello, "BOTTOM", 0, -8)
    sub:SetJustifyH("CENTER")
    if sub.SetWordWrap then sub:SetWordWrap(true) end
    w.sub = sub

    local hint = T:CreateText(w, "small", tok.off)
    hint:SetPoint("TOP", sub, "BOTTOM", 0, -12)
    hint:SetJustifyH("CENTER")
    w.hint = hint
    self.welcome = w
  end

  local w = self.welcome
  local p = persona()
  local width = self.content:GetWidth()
  if not width or width < 200 then width = 420 end

  if isFieldNotes then
    w.hello:SetText(L.FIELD_NOTES)
    w.sub:SetText(L.FIELD_NOTES_EMPTY)
    w.hint:SetText("")
  else
    local name = UnitName and UnitName("player") or nil
    w.hello:SetText(name and string.format(p.hello, name) or p.helloNoName)
    w.sub:SetText(p.sub or "")
    w.hint:SetText(L.WELCOME_HINT)
  end
  w.sub:SetWidth(min(440, width - 32))
  T.Ink(w.hello, tok.title)
  T.Ink(w.sub, tok.label)
  T.Ink(w.hint, tok.off)

  w:ClearAllPoints()
  w:SetPoint("TOPLEFT")
  w:SetSize(width, 200)
  w:Show()
  return 200
end

function Window:ShowChooser()
  self.choosing = true
  self:Show()
  self:Refresh()
end

local CARD_H = 248

local function buildChooserCard(parent, p)
  local T = ns.Theme
  local tok = T.tokens
  local card = CreateFrame("Frame", nil, parent, BACKDROP)
  T:StyleCard(card, "chooser", p, false)

  local activeBadge = T:CreateText(card, "tiny", tok.ok)
  activeBadge:SetPoint("TOPRIGHT", -10, -10)
  activeBadge:SetJustifyH("RIGHT")
  activeBadge:SetText(L.ACTIVE_PERSONA)
  activeBadge:Hide()
  card.activeBadge = activeBadge

  local portrait = T:CreatePortrait(card, 64, { persona = p })
  portrait:SetPoint("TOP", 0, -12)
  portrait:SetScript("OnClick", function() Window:PickPersona(p.id) end)
  card.portrait = portrait

  local name = T:CreateText(card, "head", tok.title)
  name:SetPoint("TOP", 0, -82)
  name:SetJustifyH("CENTER")
  name:SetText(p.nameColor .. p.fullName .. "|r")
  card.name = name

  local role = T:CreateText(card, "small", tok.label)
  role:SetPoint("TOP", name, "BOTTOM", 0, -3)
  role:SetJustifyH("CENTER")
  role:SetText(p.role or "")
  card.role = role

  local pitch = T:CreateText(card, "small", tok.text)
  pitch:SetPoint("TOP", role, "BOTTOM", 0, -8)
  pitch:SetJustifyH("CENTER")
  if pitch.SetWordWrap then pitch:SetWordWrap(true) end
  pitch:SetText(p.pitch)
  card.pitch = pitch

  local sample = T:CreateText(card, "tiny", tok.label)
  sample:SetPoint("TOP", pitch, "BOTTOM", 0, -6)
  sample:SetJustifyH("CENTER")
  if sample.SetWordWrap then sample:SetWordWrap(true) end
  sample:SetText(p.sample)
  card.sample = sample

  local pick = T:CreateButton(card, string.format(L.PICK_PERSONA, p.name), 140, 24, true)
  pick:SetPoint("BOTTOM", 0, 12)
  pick:SetScript("OnClick", function() Window:PickPersona(p.id) end)
  card.pick = pick
  return card
end

function Window:PickPersona(id)
  self.choosing = false
  ns.Personas:Set(id)
  local p = persona()
  if PlaySound and SOUNDKIT then PlaySound(SOUNDKIT.IG_QUEST_LIST_SELECT or 875) end
  self:SetStatus(string.format(L.NOW_YOUR_ASSISTANT, p.name))
  self:Refresh()
  self:MaybeShowRestorePrompt()
  if self.input and self.input.SetFocus then self.input:SetFocus() end
end

function Window:LayoutChooser()
  local T = ns.Theme
  local tok = T.tokens
  if not self.chooser then
    local ch = CreateFrame("Frame", nil, self.content)
    local title = T:CreateText(ch, "title", tok.title)
    title:SetPoint("TOP", 0, -12)
    title:SetText(L.CHOOSER_TITLE)
    ch.title = title
    local sub = T:CreateText(ch, "small", tok.label)
    sub:SetPoint("TOP", title, "BOTTOM", 0, -6)
    sub:SetJustifyH("CENTER")
    if sub.SetWordWrap then sub:SetWordWrap(true) end
    sub:SetText(L.CHOOSER_SUB)
    ch.sub = sub
    ch.cards = {}
    ch.cardsById = {}
    local back = T:CreateButton(ch, L.BACK_TO_CHAT, 120, 22, false)
    back:SetScript("OnClick", function() Window.choosing = false; Window:Refresh(); Window:MaybeShowRestorePrompt() end)
    ch.back = back
    self.chooser = ch
  end
  local ch = self.chooser
  T.Ink(ch.title, tok.title)
  T.Ink(ch.sub, tok.label)
  local width = self.content:GetWidth()
  if not width or width < 200 then width = 440 end
  ch.sub:SetWidth(min(520, width - 24))
  local cols = width >= 440 and 2 or 1
  local cardW = floor((min(width, 600) - (cols - 1) * 12) / cols)
  local left = floor((width - (cardW * cols + (cols - 1) * 12)) / 2)
  local chosen = ns.Personas and ns.Personas:Chosen() or false
  local activeId = chosen and ns.Personas:Current().id or nil

  local ordered = {}
  for _, id in ipairs(ns.Personas.ORDER) do
    local p = ns.Personas.list[id]
    if p then
      local card = ch.cardsById[id]
      if not card then
        card = buildChooserCard(ch, p)
        ch.cardsById[id] = card
      end
      card.persona = p
      ordered[#ordered + 1] = card
    end
  end
  ch.cards = ordered

  for i, card in ipairs(ch.cards) do
    local col, rowN = (i - 1) % cols, floor((i - 1) / cols)
    local p = card.persona
    local isActive = (activeId ~= nil and p.id == activeId)
    card.isActive = isActive
    T:StyleCard(card, "chooser", p, isActive)
    card:SetSize(cardW, CARD_H)
    card:ClearAllPoints()
    card:SetPoint("TOPLEFT", ch, "TOPLEFT", left + col * (cardW + 12), -(72 + rowN * (CARD_H + 12)))
    card.name:SetWidth(cardW - 24)
    card.role:SetWidth(cardW - 24)
    card.pitch:SetWidth(cardW - 24)
    card.sample:SetWidth(cardW - 24)
    card.role:SetText(p.role or "")
    T.Ink(card.role, tok.label)
    T.Ink(card.pitch, tok.text)
    T.Ink(card.sample, tok.label)
    T.Ink(card.activeBadge, tok.ok)
    card.activeBadge:SetShown(isActive)
    T:SetButtonText(card.pick, isActive and L.CURRENT_PERSONA or string.format(L.PICK_PERSONA, p.name))
    card:Show()
  end
  local rows = math.ceil(#ch.cards / cols)
  local h = 72 + rows * (CARD_H + 12)
  ch.back:ClearAllPoints()
  ch.back:SetPoint("TOP", ch, "TOP", 0, -h)
  ch.back:SetShown(chosen)
  ch:ClearAllPoints()
  ch:SetPoint("TOPLEFT")
  ch:SetSize(width, h + 34)
  ch:Show()
  return h + 34
end

-- Refresh & Conversation rendering -------------------------------------------

function Window:RefreshConversation(keepScroll)
  if not self.frame or not self.frame:IsShown() then return end
  if self.collapsed then
    self:RefreshHUD()
    return
  end
  local width = max(200, (self.scroll:GetWidth() or 420) - 4)
  self.content:SetWidth(width)
  local current = ns.Chats and ns.Chats:Get(ns.db and ns.db.currentChat)

  if self.choosing or (ns.Personas and not ns.Personas:Chosen()) then
    if self.title then self.title:SetText(L.YOUR_ASSISTANT) end
    if self.deleteButton then self.deleteButton:Hide() end
    if self.pauseButton then self.pauseButton:Hide() end
    if self.welcome then self.welcome:Hide() end
    for i = 1, #self.bubbles do self.bubbles[i]:Hide() end
    self.content:SetHeight(max(10, self:LayoutChooser()))
    if type(self.scroll.bar) == "table" and type(self.scroll.bar.Update) == "function" then pcall(self.scroll.bar.Update) end
    if not keepScroll then self.scroll:SetVerticalScroll(0) end
    self:RefreshContextArea()
    return
  end
  if self.chooser then self.chooser:Hide() end

  if self.title then self.title:SetText(escape(current and current.title or ns.Chats.DEFAULT_TITLE)) end
  if self.deleteButton then
    self.deleteButton:SetShown(current ~= nil and not current.fieldNotes and #current.messages > 0)
  end
  if self.pauseButton then
    local show = ns.Proactive ~= nil and current ~= nil and current.fieldNotes == true
    self.pauseButton:SetShown(show)
    if show then ns.Theme:SetButtonText(self.pauseButton, ns.Proactive:Paused() and L.FIELD_NOTES_RESUME or L.FIELD_NOTES_PAUSE) end
  end

  local messages = current and current.messages or {}
  local p = persona()
  local y, n = 8, 0
  if #messages == 0 then
    y = y + self:ShowWelcome(current and current.fieldNotes)
  elseif self.welcome then
    self.welcome:Hide()
  end

  for _, e in ipairs(messages) do
    -- Only tips (and legacy tips migrated in, see Chats.lua) carry `proactive`. A
    -- question the player typed into Field Notes is shown like in any chat.
    local isProactive = e.proactive ~= nil
    if not isProactive then
      n = n + 1
      y = y + self:PlaceCard(n, y, {
        kind = "user",
        cardStyle = "user",
        text = e.shown and withLinks(e.shown) or escape(e.question),
        meta = stamp(e.t),
      }) + 6
    end

    n = n + 1
    local cardHeader = isProactive and ns.Chats.MilestoneHeader(e) or (p.nameColor .. p.name .. "|r")
    if e.status == "pending" then
      local hasPartial = type(e.partial) == "string" and e.partial ~= ""
      local trail = hasPartial and thoughtsEnabled() and type(e.thoughts) == "table" and #e.thoughts > 0 and e.thoughts or nil
      local stopFn = (not e.proactive and not e.cancelling) and function() ns.Core:CancelPending(e.id) end or nil
      y = y + self:PlaceCard(n, y, {
        kind = hasPartial and "streaming" or "pending",
        cardStyle = "ai",
        proactive = isProactive,
        header = cardHeader,
        meta = stamp(e.t),
        entry = e,
        thoughts = trail,
        actionLabel = e.cancelling and L.CANCELLING or L.STOP,
        onAction = stopFn,
      }) + 10
    elseif e.status == "done" then
      local answer = e.answer or ""
      local macros = (ns.RichText and type(ns.RichText.ExtractMacros) == "function") and ns.RichText.ExtractMacros(answer) or nil
      local thoughtsOn = thoughtsEnabled()
      local trail = thoughtsOn and type(e.thoughts) == "table" and #e.thoughts > 0 and e.thoughts or nil
      -- Old entries kept only the last thought: fall back to the single retained whisper line.
      local showRetainedThought = not trail and thoughtsOn
        and (ns.Core and ns.Core.RetentionMode and ns.Core:RetentionMode() == "all")
        and type(e.thought) == "string" and e.thought ~= ""
      y = y + self:PlaceCard(n, y, {
        kind = "ai",
        cardStyle = "ai",
        proactive = isProactive,
        header = cardHeader,
        text = Window.RenderAnswer(answer),
        macros = macros,
        whisper = showRetainedThought and e.thought or nil,
        sources = e.sources,
        thoughts = trail,
        meta = stamp(e.t),
        entry = e,
        actionLabel = L.COPY,
        onAction = function() Window:ShowCopy(Window.PlainAnswer(answer)) end,
      }) + 10
    elseif e.status == "cancelled" then
      local hasPartialFooter = type(e.cancelFooter) == "string" and e.cancelFooter ~= ""
      local trail = thoughtsEnabled() and type(e.thoughts) == "table" and #e.thoughts > 0 and e.thoughts or nil
      if hasPartialFooter then
        local answer = e.answer or ""
        local macros = (ns.RichText and type(ns.RichText.ExtractMacros) == "function") and ns.RichText.ExtractMacros(answer) or nil
        y = y + self:PlaceCard(n, y, {
          kind = "cancelled",
          cardStyle = "cancelled",
          proactive = isProactive,
          header = cardHeader,
          text = Window.RenderAnswer(answer),
          macros = macros,
          cancelNote = e.cancelFooter,
          sources = e.sources,
          thoughts = trail,
          meta = stamp(e.t),
          entry = e,
          actionLabel = L.COPY,
          onAction = function() Window:ShowCopy(Window.PlainAnswer(answer)) end,
        }) + 10
      else
        local copy = e.answer or (ns.Personas and ns.Personas.CancelledCopy and ns.Personas:CancelledCopy(false)) or L.CANCELLED
        y = y + self:PlaceCard(n, y, {
          kind = "cancelled",
          cardStyle = "cancelled",
          proactive = isProactive,
          header = cardHeader,
          text = escape(copy),
          thoughts = trail,
          meta = stamp(e.t),
          entry = e,
          actionLabel = (not isProactive) and L.RETRY or nil,
          onAction = (not isProactive) and function() Window:Retry(e, current) end or nil,
        }) + 10
      end
    else
      local errBody
      if type(e.errCode) == "string" and e.errCode ~= "" and ns.Personas and ns.Personas.ErrorCopy then
        local headline, recovery = ns.Personas:ErrorCopy(e.errCode, e.errDetail)
        errBody = escape(headline) .. "\n|cffffb8b0" .. escape(recovery) .. "|r"
      else
        errBody = escape(p.errorIntro or L.SOMETHING_WRONG) .. "\n|cffffb8b0" .. escape(e.answer or L.TRY_AGAIN) .. "|r"
      end
      y = y + self:PlaceCard(n, y, {
        kind = "error",
        cardStyle = "error",
        proactive = isProactive,
        header = cardHeader,
        text = errBody,
        meta = stamp(e.t),
        entry = e,
        actionLabel = (not isProactive) and L.RETRY or nil,
        onAction = (not isProactive) and function() Window:Retry(e, current) end or nil,
      }) + 10
    end
  end

  for i = n + 1, #self.bubbles do self.bubbles[i]:Hide() end
  self.content:SetHeight(max(10, y))
  if type(self.scroll.bar) == "table" and type(self.scroll.bar.Update) == "function" then pcall(self.scroll.bar.Update) end
  if not keepScroll then
    C_Timer.After(0, function()
      if Window.scroll and Window.scroll.SetVerticalScroll then
        Window.scroll:SetVerticalScroll(Window.scroll:GetVerticalScrollRange() or 0)
        if type(Window.scroll.bar) == "table" and type(Window.scroll.bar.Update) == "function" then pcall(Window.scroll.bar.Update) end
      end
    end)
  end
  self:RefreshContextArea()
end

function Window:Retry(entry, chatData)
  if not ns.Uplink:CanSend() then
    self:SetStatus(L.WAIT_OTHER)
    return
  end
  for i, m in ipairs(chatData.messages) do
    if m == entry then table.remove(chatData.messages, i) break end
  end
  ns.Core:Ask(entry.shown or entry.question, nil, chatData.id)
end

-- The composer holds the unsent draft of one chat (self.draftChatId). Each
-- change to its text is kept on that chat (see Chats:SetDraft), so a
-- half-written question stays with its chat across chat switches and /reload.
function Window:KeepDraft()
  if not self.input or not ns.Chats then return end
  ns.Chats:SetDraft(self.draftChatId, self.input:GetText())
end

-- When the open chat changed (picked, new, deleted, merged...), the composer
-- shows that chat's draft. Never creates a chat.
function Window:SyncDraft()
  if not self.input or not ns.Chats or not ns.db or ns.db.currentChat == self.draftChatId then return end
  self.draftChatId = ns.db.currentChat
  local chat = ns.Chats:Get(self.draftChatId)
  self.input:SetText(chat and chat.draft or "")
  if self.input.scroll then self.input.scroll:SetVerticalScroll(0) end -- no stale offset from the last chat's long draft
end

function Window:Refresh()
  if not self.frame or not self.frame:IsShown() then return end
  self:SyncDraft()
  if self.collapsed then
    self:RefreshHUD()
    self:RefreshStatusBar()
    if ns.Effort and ns.Effort.Refresh then ns.Effort:Refresh() end
    return
  end
  self:ApplySidebarWidth(nil, true)
  if self.side and self.side:IsShown() then self:RefreshList() end
  self:RefreshConversation()
  self:RefreshStatusBar()
  if ns.Effort and ns.Effort.Refresh then ns.Effort:Refresh() end
end

-- Enter sends, Shift+Enter keeps a newline. A multi-line box inserts a newline
-- itself on Enter: take back the one it just put before the cursor (only if the
-- client did insert it) so the question has no stray trailing newline.
function Window:OnComposerEnter(edit)
  if IsShiftKeyDown and IsShiftKeyDown() then
    -- On WoW 1.x, hooking OnEnterPressed suppresses the default newline insert:
    -- insert "\n" ourselves unless the client already inserted one.
    local text = edit:GetText() or ""
    local pos = edit.GetCursorPosition and edit:GetCursorPosition() or #text
    local alreadyInserted = pos >= 1 and pos <= #text and text:sub(pos, pos) == "\n"
      and text == self.composerNow
      and (text:sub(1, pos - 1) .. text:sub(pos + 1)) == (self.composerBefore or "")
    if not alreadyInserted and edit.Insert then
      edit:Insert("\n")
    end
    return
  end
  local text = edit:GetText() or ""
  local pos = edit.GetCursorPosition and edit:GetCursorPosition() or #text
  if type(pos) ~= "number" or pos < 1 or pos > #text then pos = #text end
  local without = text:sub(1, pos - 1) .. text:sub(pos + 1)
  if text:sub(pos, pos) == "\n" and text == self.composerNow and without == (self.composerBefore or "") then
    edit:SetText(without)
    if edit.SetCursorPosition then edit:SetCursorPosition(pos - 1) end
  end
  local hadText = without:find("%S") or text:find("%S")
  self:Submit()
  -- A client that inserts the newline after OnEnterPressed drops a lone "\n" into the cleared box.
  local function dropStray()
    local t = edit:GetText()
    if type(t) == "string" and t ~= "" and not t:find("%S") then edit:SetText("") end
  end
  if hadText then
    dropStray()
    if C_Timer and C_Timer.After then C_Timer.After(0, dropStray) end
  end
end

function Window:Submit()
  local q = self.input and self.input:GetText() or ""
  if q and q:match("%S") then
    -- A refused question (WAIT_PREVIOUS...) stays in the box and in the draft.
    if not ns.Core:Ask(q) then return end
    self.input:SetText("")
    if self.input.ClearFocus then self.input:ClearFocus() end
  end
end

function Window:SetStatus(msg)
  self:Build()
  self.statusMessage = msg or ""
  self:RefreshStatusBar()
end

function Window:Show()
  self:Build()
  if self.collapsed then
    self.frame:Show()
    self:SyncDraft() -- the HUD may already be up (no OnShow, so no Refresh)
    self:Wake(true)
    return
  end
  self.frame:Show()
  pushBaseWindow(self.frame)
  self:Refresh()
  self:MaybeShowRestorePrompt()
end

function Window:CloseIconPicker()
  if self.iconPicker then self.iconPicker:Hide() end
end

function Window:OpenIconPicker(chatId, anchor)
  local chat = ns.Chats:Get(chatId)
  if not chat or chat.fieldNotes then return end
  local T = ns.Theme
  local t = T.tokens
  if not self.iconPicker then
    local cols = 6
    local cell = 28
    local gap = 4
    local kinds = ns.Chats.IconKinds or {}
    local rows = math.ceil(#kinds / cols)
    local gridW = cols * cell + (cols - 1) * gap
    local gridH = rows * cell + (rows - 1) * gap

    local p = T:CreatePopoverShell("ForeverAICompanionIconPicker", {
      strata = "FULLSCREEN_DIALOG",
      level = 90,
      clamped = true,
      transient = true,
      width = gridW + 20,
      height = 32 + gridH + 10 + 22 + 10,
      onRefresh = function(pop, tok)
        for _, btn in ipairs(pop.buttons or {}) do
          if btn.bg then T.PaintColor(btn.bg, tok.control) end
          if btn.sel then T.PaintColor(btn.sel, tok.accent) end
        end
      end,
    })

    local title = T:CreateText(p, "small", t.title)
    title:SetPoint("TOPLEFT", 10, -10)
    title:SetText(L.CHAT_ICON_TITLE)
    p.title = title

    local close = T:CreateCloseButton(p, function() p:Hide() end)
    close:SetPoint("TOPRIGHT", -6, -6)
    p.close = close

    p.buttons = {}
    for i, kind in ipairs(kinds) do
      local col = (i - 1) % cols
      local r = floor((i - 1) / cols)
      local tex = kind.icons and kind.icons[1]
      local resolved = (tex and ns.Chats.ResolveIconTexture and ns.Chats.ResolveIconTexture(tex)) or "Interface\\Icons\\INV_Misc_QuestionMark"
      local btn = CreateFrame("Button", nil, p)
      btn:SetSize(cell, cell)
      btn:SetPoint("TOPLEFT", 10 + col * (cell + gap), -32 - r * (cell + gap))
      local bg = btn:CreateTexture(nil, "BACKGROUND")
      bg:SetAllPoints()
      T.PaintColor(bg, t.control)
      btn.bg = bg
      local img = btn:CreateTexture(nil, "ARTWORK")
      img:SetPoint("TOPLEFT", 2, -2)
      img:SetPoint("BOTTOMRIGHT", -2, 2)
      img:SetTexture(resolved)
      if img.SetTexCoord then img:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
      btn.img = img
      local sel = btn:CreateTexture(nil, "OVERLAY")
      sel:SetAllPoints()
      T.PaintColor(sel, t.accent)
      if sel.SetAlpha then sel:SetAlpha(0.32) end
      sel:Hide()
      btn.sel = sel
      btn.kind = kind
      btn.iconPath = tex
      btn:SetScript("OnClick", function(selfBtn)
        if p.chatId and selfBtn.iconPath then
          ns.Chats:SetIcon(p.chatId, selfBtn.iconPath, true)
          Window:RefreshList()
        end
        p:Hide()
      end)
      btn:SetScript("OnEnter", function(selfBtn)
        if GameTooltip and GameTooltip.SetOwner then
          GameTooltip:SetOwner(selfBtn, "ANCHOR_TOP")
          GameTooltip:SetText(selfBtn.kind.label or selfBtn.kind.id)
          GameTooltip:Show()
        end
      end)
      btn:SetScript("OnLeave", function()
        if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end
      end)
      p.buttons[#p.buttons + 1] = btn
    end

    local resetBtn = T:CreateButton(p, L.CHAT_ICON_RESET, gridW, 22)
    resetBtn:SetPoint("BOTTOMLEFT", 10, 10)
    resetBtn:SetScript("OnClick", function()
      if p.chatId then
        ns.Chats:ClearManualIcon(p.chatId)
        Window:RefreshList()
      end
      p:Hide()
    end)
    p.resetBtn = resetBtn
    self.iconPicker = p
  end

  local p = self.iconPicker
  p.chatId = chatId
  for _, btn in ipairs(p.buttons) do
    local isSel = (chat.icon == btn.iconPath)
    btn.sel:SetShown(isSel)
  end
  if p.resetBtn then
    local canReset = chat.iconManual and true or false
    if p.resetBtn.SetEnabled then
      p.resetBtn:SetEnabled(canReset)
    elseif p.resetBtn.Enable and p.resetBtn.Disable then
      if canReset then p.resetBtn:Enable() else p.resetBtn:Disable() end
    end
    if p.resetBtn.SetAlpha then p.resetBtn:SetAlpha(canReset and 1 or 0.5) end
  end
  p:ClearAllPoints()
  if anchor then
    p:SetPoint("TOPLEFT", anchor, "TOPRIGHT", 6, 0)
  elseif self.frame then
    p:SetPoint("CENTER", self.frame, "CENTER", 0, 0)
  else
    p:SetPoint("CENTER", UIParent, "CENTER", 0, 0)
  end
  T:ShowDismissible(p)
end

function Window:Hide()
  if not self.frame then return end
  self:CancelSidebarDrag()
  ns.Theme:CloseTransientPopovers()
  self:HideRestorePrompt(true)
  self:SetClickThrough(false)
  self.asleep = false
  self.combatCollapsed = false
  self.frame:Hide()
  ns.Theme:RemoveDismissible(self.frame)
  if ns.Bubble and ns.Bubble.Pump then
    ns.Bubble:Pump()
  end
end

function Window:Toggle()
  self:Build()
  if self.frame:IsShown() then
    self:Hide()
  else
    self:Show()
  end
end

function Window:IsShown()
  return self.frame and self.frame:IsShown() or false
end

-- Chat Restore popup (#98, ADR-0020) -------------------------------------------
-- Appears only while the Companion Window is open (expanded) and out of combat,
-- and never overlaps What's new. Closing it via X or Esc hides it for this
-- session without settling the per-character restore check.

function Window:BuildRestorePrompt()
  if self.restoreFrame then return self.restoreFrame end
  local T = ns.Theme
  local f = T:CreateDialogShell("ForeverAICompanionRestoreFrame", 416, 176, function()
    Window:DismissRestorePrompt()
  end, {
    strata = "FULLSCREEN_DIALOG",
    movable = true,
    clamped = true,
  })
  f._escOpts = f._escOpts or {}
  f._escOpts.onDismiss = function() Window:DismissRestorePrompt() end
  f:HookScript("OnHide", function()
    if Window.whatsNewPending then Window:ScheduleWhatsNew(1) end
  end)

  local portrait = T:CreatePortrait(f, 44)
  portrait:SetPoint("TOPLEFT", 16, -42)
  if portrait.EnableMouse then portrait:EnableMouse(false) end
  f.portrait = portrait

  local body = T:CreateText(f, "body", T.tokens.text)
  body:SetPoint("TOPLEFT", portrait, "TOPRIGHT", 12, -2)
  body:SetPoint("TOPRIGHT", -16, -44)
  if body.SetWordWrap then body:SetWordWrap(true) end
  if body.SetJustifyV then body:SetJustifyV("TOP") end
  f.body = body

  local spinner = T:CreateSpinner(f, 14)
  spinner:ClearAllPoints()
  spinner:SetPoint("BOTTOMLEFT", 18, 18)
  spinner:Hide()
  f.spinner = spinner

  local primaryBtn = T:CreateButton(f, L.RESTORE_BTN_RESTORE, 128, 24, true)
  primaryBtn:SetPoint("BOTTOMRIGHT", -16, 14)
  f.primaryBtn = primaryBtn

  local secondaryBtn = T:CreateButton(f, L.RESTORE_BTN_FRESH, 112, 24, false)
  secondaryBtn:SetPoint("RIGHT", primaryBtn, "LEFT", -8, 0)
  f.secondaryBtn = secondaryBtn

  T:OnRefresh(function()
    if type(f.body) == "table" then T.Ink(f.body, T.tokens.text) end
    if type(f.portrait) == "table" and type(f.portrait.rim) == "table" then
      T.PaintColor(f.portrait.rim, T.tokens.persona, 0.75)
    end
  end)

  self.restoreFrame = f
  return f
end

function Window:RestorePromptBlocked()
  if not self:IsShown() or self.collapsed == true then return true end
  if self.choosing == true or not (ns.Personas and ns.Personas:Chosen()) then return true end
  if self.inCombat == true then return true end
  if InCombatLockdown and InCombatLockdown() then return true end
  if UnitAffectingCombat and UnitAffectingCombat("player") then return true end
  if ns.Bubble and ns.Bubble.InCombat and ns.Bubble:InCombat() then return true end
  if self.whatsNewFrame and self.whatsNewFrame:IsShown() then return true end
  if ns.Theme and ns.Theme.IsSuppressedOverlay and ns.Theme:IsSuppressedOverlay() then return true end
  return false
end

function Window:UpdateRestorePrompt()
  local r = ns.Core and ns.Core.restore
  if not r then return end
  local f = self.restoreFrame
  if not f then
    if r.phase ~= "offer" and r.phase ~= "restoring" and r.phase ~= "stalled" then return end
    f = self:BuildRestorePrompt()
  end
  local T = ns.Theme
  local p = persona()
  if f.portrait and f.portrait.icon and ns.Personas and ns.Personas.SetPortrait then
    ns.Personas.SetPortrait(f.portrait.icon, p)
  end
  if f.portrait and f.portrait.rim then
    T.PaintColor(f.portrait.rim, T.tokens.persona, 0.75)
  end
  local title, body
  if r.phase == "restoring" then
    title, body = ns.Personas:RestoreWorkingCopy()
    f.spinner:Show()
    f.primaryBtn:Hide()
    f.secondaryBtn:Hide()
  elseif r.phase == "stalled" then
    title, body = ns.Personas:RestoreStalledCopy()
    f.spinner:Hide()
    T:SetButtonText(f.primaryBtn, L.RESTORE_BTN_RETRY)
    f.primaryBtn:SetScript("OnClick", function() ns.Core:RetryRestore() end)
    f.primaryBtn:Show()
    T:SetButtonText(f.secondaryBtn, L.RESTORE_BTN_CLOSE)
    f.secondaryBtn:SetScript("OnClick", function() Window:DismissRestorePrompt() end)
    f.secondaryBtn:Show()
  else
    title, body = ns.Personas:RestoreOfferCopy(r.count)
    f.spinner:Hide()
    T:SetButtonText(f.primaryBtn, L.RESTORE_BTN_RESTORE)
    f.primaryBtn:SetScript("OnClick", function() ns.Core:AcceptRestore() end)
    f.primaryBtn:Show()
    T:SetButtonText(f.secondaryBtn, L.RESTORE_BTN_FRESH)
    f.secondaryBtn:SetScript("OnClick", function() ns.Core:DeclineRestore() end)
    f.secondaryBtn:Show()
  end
  f.title:SetText(title or "")
  f.body:SetText(body or "")
  local ok, bh = pcall(f.body.GetStringHeight, f.body)
  f:SetHeight(max(160, 44 + max(44, (ok and tonumber(bh) or 44)) + 54))
end

function Window:MaybeShowRestorePrompt()
  local r = ns.Core and ns.Core.restore
  if not r or r.dismissed then return false end
  if r.phase ~= "offer" and r.phase ~= "restoring" and r.phase ~= "stalled" then return false end
  if self:RestorePromptBlocked() then return false end
  if self.restoreFrame and self.restoreFrame:IsShown() then
    self:UpdateRestorePrompt()
    return true
  end
  local f = self.restoreFrame or self:BuildRestorePrompt()
  self:UpdateRestorePrompt()
  f:ClearAllPoints()
  if self.frame and self.frame:IsShown() then
    f:SetPoint("CENTER", self.frame, "CENTER", 0, 0)
  else
    f:SetPoint("CENTER", UIParent, "CENTER", 0, 20)
  end
  ns.Theme:ShowDismissible(f)
  return true
end

function Window:HideRestorePrompt()
  if self.restoreFrame and self.restoreFrame:IsShown() then
    self.restoreFrame:Hide()
  end
end

function Window:DismissRestorePrompt()
  if ns.Core and ns.Core.DismissRestore then ns.Core:DismissRestore() end
  self:HideRestorePrompt()
end

function Window:OnRestoreStalled()
  if self.restoreFrame and self.restoreFrame:IsShown() then
    self:UpdateRestorePrompt()
  else
    self:MaybeShowRestorePrompt()
  end
end

-- What's new dialog -------------------------------------------------------------

local function whatsNewBody()
  local out = {}
  for _, entry in ipairs(ns.WhatsNew or {}) do
    out[#out + 1] = "|cffffd100" .. tostring(entry.version) .. "|r"
    for _, line in ipairs(entry.lines or {}) do
      out[#out + 1] = "- " .. line
    end
    out[#out + 1] = ""
  end
  return table.concat(out, "\n")
end

-- Read-only list of changes in the companion's voice. Never opens the Companion
-- Window and never touches seenVersion (only the automatic open stamps it).
function Window:ShowWhatsNew()
  local T = ns.Theme
  if not self.whatsNewFrame then
    local f
    f = T:CreateDialogShell("ForeverAICompanionWhatsNewFrame", 520, 400, function() f:Hide() end, {
      strata = "FULLSCREEN_DIALOG",
      movable = true,
      clamped = true,
    })
    f:SetPoint("CENTER", 0, 20)

    local inset = CreateFrame("Frame", nil, f, BACKDROP)
    inset:SetPoint("TOPLEFT", 12, -44)
    inset:SetPoint("BOTTOMRIGHT", -12, 12)
    T:CreateWell(inset, "main")

    local scroll = T:CreateScroll(inset, "ForeverAICompanionWhatsNewScroll")
    local rightPad = -T:ScrollRightInset(scroll, 10)
    scroll:SetPoint("TOPLEFT", 8, -8)
    scroll:SetPoint("BOTTOMRIGHT", rightPad, 8)
    local child = CreateFrame("Frame", nil, scroll)
    child:SetWidth(450)
    child:SetHeight(1)
    local text = T:CreateText(child, "body", T.tokens.text)
    text:SetPoint("TOPLEFT", 0, 0)
    text:SetWidth(450)
    if text.SetJustifyV then text:SetJustifyV("TOP") end
    if text.SetWordWrap then text:SetWordWrap(true) end
    scroll:SetScrollChild(child)
    f.text, f.child = text, child
    f:HookScript("OnHide", function() Window:MaybeShowRestorePrompt() end)
    self.whatsNewFrame = f
  end
  self:HideRestorePrompt()
  local f = self.whatsNewFrame
  f.title:SetText(persona().whatsNewTitle or L.TINKER_WHATS_NEW)
  f.text:SetText(whatsNewBody())
  local ok, h = pcall(f.text.GetStringHeight, f.text)
  f.child:SetHeight((ok and tonumber(h) or 0) + 8)
  T:ShowDismissible(f)
end

function Window:WhatsNewBlocked()
  if ns.Bubble and ns.Bubble.InCombat then
    if ns.Bubble:InCombat() then return true end
  elseif InCombatLockdown and InCombatLockdown() then
    return true
  end
  if ns.Uplink and not ns.Uplink:CanSend() then return true end
  if self.restoreFrame and self.restoreFrame:IsShown() then return true end
  if ns.Theme and ns.Theme:IsSuppressedOverlay() then return true end
  return false
end

-- Opens the What's new dialog once per new addon version. A brand-new player
-- (no chats, no companion picked) is stamped silently. A blocked attempt
-- (combat, a running turn, a DaylightUI overlay) leaves seenVersion alone and
-- retries on PLAYER_REGEN_ENABLED and a slow timer.
-- At most one retry is live: a newer schedule supersedes an older one.
function Window:ScheduleWhatsNew(sec)
  if not (C_Timer and C_Timer.After) then return end
  self.whatsNewGen = (self.whatsNewGen or 0) + 1
  local gen = self.whatsNewGen
  C_Timer.After(sec, function()
    if Window.whatsNewGen == gen then pcall(Window.AutoShowWhatsNew, Window) end
  end)
end

function Window:AutoShowWhatsNew()
  if not ns.db or type(ns.WhatsNew) ~= "table" or #ns.WhatsNew == 0 then return end
  ns.db.prefs = ns.db.prefs or {}
  local prefs, cur = ns.db.prefs, ns.ADDON_VERSION
  local seen = prefs.seenVersion
  if seen == nil then
    local chats = ns.db.chats
    local fresh = not (type(chats) == "table" and #chats > 0)
      and (not (ns.Personas and ns.Personas.Chosen and ns.Personas:Chosen())
        or (ns.Core and ns.Core.IsRestoreOpen and ns.Core:IsRestoreOpen()))
    if fresh then
      prefs.seenVersion = cur
      return
    end
  else
    local cmp = ns.Live and ns.Live.CompareVersions and ns.Live.CompareVersions(seen, cur)
    if cmp and cmp >= 0 then
      self.whatsNewPending = nil
      return
    end
  end
  if self:WhatsNewBlocked() then
    self.whatsNewPending = true
    self:ScheduleWhatsNew(5)
    return
  end
  self.whatsNewPending = nil
  self:ShowWhatsNew()
  prefs.seenVersion = cur
end

-- Copy dialog & /ai data -------------------------------------------------------

function Window:ShowCopy(text, heading)
  local T = ns.Theme
  if not self.copyFrame then
    local f
    f = T:CreateDialogShell("ForeverAICompanionCopyFrame", 580, 420, function() f:Hide() end, {
      strata = "FULLSCREEN_DIALOG",
      movable = true,
      clamped = true,
    })
    f:SetPoint("CENTER", 40, -30)

    local hint = T:CreateText(f, "tiny", T.tokens.label)
    hint:SetPoint("TOPLEFT", 18, -32)
    hint:SetText(L.COPY_HINT)

    local inset = CreateFrame("Frame", nil, f, BACKDROP)
    inset:SetPoint("TOPLEFT", 12, -50)
    inset:SetPoint("BOTTOMRIGHT", -12, 12)
    T:CreateWell(inset, "main")

    local scroll = T:CreateScroll(inset, "ForeverAICompanionCopyScroll")
    local rightPad = -T:ScrollRightInset(scroll, 10)
    scroll:SetPoint("TOPLEFT", 8, -8)
    scroll:SetPoint("BOTTOMRIGHT", rightPad, 8)
    local edit = CreateFrame("EditBox", nil, scroll)
    if edit.SetMultiLine then edit:SetMultiLine(true) end
    T:ApplyFont(edit, "Body")
    edit:SetWidth(500)
    if edit.SetAutoFocus then edit:SetAutoFocus(false) end
    edit:SetScript("OnEscapePressed", function() f:Hide() end)
    scroll:SetScrollChild(edit)
    f.edit = edit
    self.copyFrame = f
  end
  local f = self.copyFrame
  f.title:SetText(heading or L.COPY_ANSWER)
  f.edit:SetText(text or "")
  T:ShowDismissible(f)
  if f.edit.SetFocus then f.edit:SetFocus() end
  if f.edit.HighlightText then f.edit:HighlightText() end
end

-- Diagnostic snapshot strictly for `/ai data` (never linked in normal window chrome).
function Window:ShowContext()
  local ok, snap = pcall(ns.Collect.Snapshot, ns.Collect)
  local json = ok and ns.Json.Encode(snap) or (L.ERROR .. ": " .. tostring(snap))
  self:ShowCopy(json, string.format(L.CONTEXT_TITLE, persona().name))
end

-- Events (combat auto-collapse, items loaded, open game windows) --

function Window:OnGameWindow()
  if not (self.frame and self.frame:IsShown() and ns.db) then return end
  self:RefreshContextArea()
end

local events = CreateFrame and CreateFrame("Frame")
if events then
  for _, e in ipairs({
    "PLAYER_REGEN_DISABLED", "PLAYER_REGEN_ENABLED", "PLAYER_TARGET_CHANGED",
    "GET_ITEM_INFO_RECEIVED",
    "MERCHANT_SHOW", "MERCHANT_CLOSED", "AUCTION_HOUSE_SHOW", "AUCTION_HOUSE_CLOSED",
    "TRAINER_SHOW", "TRAINER_CLOSED", "QUEST_DETAIL", "QUEST_COMPLETE", "QUEST_FINISHED",
    "TAXIMAP_OPENED", "TAXIMAP_CLOSED", "LOOT_OPENED", "LOOT_CLOSED",
  }) do
    pcall(events.RegisterEvent, events, e)
  end
  events:SetScript("OnEvent", function(_, event)
    if event == "PLAYER_REGEN_DISABLED" then
      Window:SetCombat(true)
    elseif event == "PLAYER_REGEN_ENABLED" then
      Window:SetCombat(false)
      -- A beat later, so Bubble's own combat flag has cleared too.
      if Window.whatsNewPending then Window:ScheduleWhatsNew(1) end
    elseif event == "GET_ITEM_INFO_RECEIVED" then
      if ns.RichText then return end
      if not Window.waitingItems or Window.itemRefreshQueued then return end
      Window.itemRefreshQueued = true
      C_Timer.After(0.3, function()
        Window.itemRefreshQueued = nil
        Window.waitingItems = nil
        if Window:IsShown() then Window:RefreshConversation(true) end
      end)
    elseif event == "PLAYER_TARGET_CHANGED" then
      Window:OnGameWindow()
    else
      C_Timer.After(0, function() pcall(Window.OnGameWindow, Window) end)
    end
  end)
end
