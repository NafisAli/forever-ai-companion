-- PROTOTYPE (issue #26) - THROWAWAY. Lives only on branch prototype/lore-native-ui.
--
-- Question: do ADR-0010's lore-native surfaces (Companion Window, Compact HUD,
-- Companion Bubble, Activity Cue -> Thought Whisper -> streamed partial ->
-- Consulted Drawer, Context Pills, Quick-Ask Chips, "Tinker..." menu) look and
-- feel right inside WoW Forever 1.60.1 in both Theme Modes, and which native
-- templates can the default mode really use?
--
-- Canned data only: no Uplink, no Downlink, no real Chats. The only saved state
-- is ns.db._proto (PROTOTYPE, wipe me): the Theme Mode (applied on /reload),
-- the HUD spot, template-probe results, notes and the tour's screenshot log.
--
--   /ai proto                      toggle the Companion Window
--   /ai proto theme auto|blizzard|daylight   save the Theme Mode and /reload
--   /ai proto hud                  collapse to / expand from the Compact HUD
--   /ai proto turn                 play a canned turn
--   /ai proto bubble [n]           queue n canned Companion Bubbles
--   /ai proto combat               simulate entering / leaving combat
--   /ai proto probe                template probe (chat + SavedVariables)
--   /ai proto tour [stop]          walk every surface, Screenshot() each step
--   /ai proto state                print the prototype's state
--   /aiproto ...                   same, in case another addon owns /ai
local ADDON, ns = ...

local P = {
  msgs = {}, rows = {}, pills = {}, chips = {}, queue = {}, notes = {}, noted = {},
  used = {}, tpl = {}, spinners = {}, hudSaved = {}, prefs = {
    length = "Normal", whispers = "On", retain = "Until next turn", text = "Normal",
  },
}
ns.Proto = P

local BACKDROP = BackdropTemplateMixin and "BackdropTemplate" or nil
local MASK = "Interface\\CharacterFrame\\TempPortraitAlphaMask"
local WHITE = "Interface\\Buttons\\WHITE8X8"
local TOOLTIP_EDGE = "Interface\\Tooltips\\UI-Tooltip-Border"
local W_FULL, H_FULL = 680, 480
local W_HUD, H_HUD = 400, 118
local IDLE_SECONDS, IDLE_ALPHA = 8, 0.4

-- Canned data ------------------------------------------------------------------

local CANNED = {
  chats = {
    { title = "Field Notes", sub = "3 new tips", icon = "Interface\\Icons\\INV_Misc_Note_01", pinned = true },
    { title = "Linen, so much linen", sub = "Today" },
    { title = "Hogger, again", sub = "Yesterday" },
    { title = "Mining route to 75", sub = "Mon" },
  },
  history = {
    { who = "user", text = "Is the Defias Brotherhood chain worth doing at 18 or should I wait?" },
    { who = "ai", text = "Go at 18 with a group. Van Cleef hits like a runaway shredder, but the |cff1eff00[Blackened Defias Armor]|r pieces will out-class your greens for a good ten levels.",
      consulted = { "Quest log: The Defias Brotherhood", "Level 18, gear score", "Web: wowhead.com" } },
  },
  turn = {
    ask = "What should I do with all these Linen Cloth stacks?",
    pills = {
      { "Bags", "Interface\\Icons\\INV_Misc_Bag_08" },
      { "Professions", "Interface\\Icons\\Trade_Tailoring" },
      { "Merchant: Bryan Cross", "Interface\\Icons\\INV_Misc_Coin_02" },
    },
    cues = {
      fizzi = { "Rummaging through your bags...", "Leafing through your tailoring notes...", "Asking around the Trade District..." },
      rizzik = { "Countin' your linen, boss...", "Checkin' what your needle's worth...", "Pricin' it against the market..." },
    },
    whispers = {
      "Four stacks of linen, Tailoring at 52: bandages or bolts?",
      "First Aid is only 40, so Heavy Linen Bandages still give skill-ups.",
    },
    reply = "Keep two stacks for Heavy Linen Bandages (your First Aid still gains skill on them up to 80), turn the rest into |cffffffff[Bolt of Linen Cloth]|r for Tailoring to 75, and sell the leftover singles to Bryan Cross: he pays about the same as the Auction House this week, so it's not worth the deposit.",
    consulted = { "Bags: 4 x Linen Cloth", "Professions: Tailoring 52, First Aid 40", "Merchant: Bryan Cross", "Web: wowhead.com" },
  },
  chips = { "What sells best here?", "Which recipes am I missing?", "Cheaper than the AH?" },
  hudAsk = "Where's the nearest flight master?",
  hudReply = {
    text = "Michael Garrett, at the top of the Undercity elevator: about a minute's walk from here. I've marked him on your map.",
    consulted = { "Map: Ruins of Lordaeron", "Known flight paths" },
  },
  bubbles = {
    "Psst! Hogger's patrol just wandered past the lumber mill. You can grab the Gnoll Paws while he's away.",
    "Your hearthstone is ready again.",
    "Copper Vein spotted on your route, twenty yards east of the road.",
  },
}

-- Small helpers ----------------------------------------------------------------

local function db()
  ns.db = ns.db or {}
  ns.db._proto = ns.db._proto or {}
  return ns.db._proto
end

local function say(fmt, ...)
  local s = select("#", ...) > 0 and string.format(fmt, ...) or fmt
  DEFAULT_CHAT_FRAME:AddMessage("|cff66ccffFAI proto:|r " .. s)
end

local function fileExists(path)
  if not GetFileIDFromPath then return true end
  local ok, id = pcall(GetFileIDFromPath, path)
  return ok and id ~= nil
end

local function round(owner, tex)
  if not owner.CreateMaskTexture then return end
  local m = owner:CreateMaskTexture()
  m:SetTexture(MASK, "CLAMPTOBLACKADDITIVE", "CLAMPTOBLACKADDITIVE")
  m:SetAllPoints(tex)
  tex:AddMaskTexture(m)
end

local function color(tex, c, a)
  tex:SetColorTexture(c[1], c[2], c[3], a or c[4] or 1)
end

local function ink(fs, c)
  if fs and c then fs:SetTextColor(c[1], c[2], c[3]) end
end

-- A 1 px outline of four textures (DaylightUI cards: no art of theirs copied).
local function outline(f, c)
  f.edges = f.edges or {}
  for i = 1, 4 do
    local t = f.edges[i] or f:CreateTexture(nil, "BORDER")
    f.edges[i] = t
    color(t, c)
    t:ClearAllPoints()
  end
  local e = f.edges
  e[1]:SetPoint("TOPLEFT"); e[1]:SetPoint("TOPRIGHT"); e[1]:SetHeight(1)
  e[2]:SetPoint("BOTTOMLEFT"); e[2]:SetPoint("BOTTOMRIGHT"); e[2]:SetHeight(1)
  e[3]:SetPoint("TOPLEFT"); e[3]:SetPoint("BOTTOMLEFT"); e[3]:SetWidth(1)
  e[4]:SetPoint("TOPRIGHT"); e[4]:SetPoint("BOTTOMRIGHT"); e[4]:SetWidth(1)
end

-- Notes: things the live client forced on us. Printed once, saved per mode.
function P:Note(kind, msg)
  local key = kind .. ": " .. msg
  if self.noted[key] then return end
  self.noted[key] = true
  table.insert(self.notes, key)
  local d = db()
  d.notes = d.notes or {}
  d.notes[self.mode or "?"] = self.notes
  say("|cffffaa00%s|r %s", kind, msg)
end

function P:Persona()
  local list = ns.Personas and ns.Personas.list
  if self.personaId and list and list[self.personaId] then return list[self.personaId] end
  return ns.Personas:Current()
end

function P:SetPortrait(tex)
  ns.Personas.SetPortrait(tex, self:Persona())
end

-- Theme Mode + DaylightUI -------------------------------------------------------

local function daylightAPI()
  local dui = _G.DaylightUI
  local api = type(dui) == "table" and dui.API or nil
  if type(api) ~= "table" or api.major ~= 1 then return nil end
  return api
end

-- The Theme Mode is fixed for the session (frames can't be rebuilt in place);
-- a new choice is applied on /reload.
function P:ResolveMode()
  if self.mode then return end
  local want = db().mode or "auto"
  self.want, self.api = want, daylightAPI()
  if want == "blizzard" then
    self.mode = "blizzard"
  elseif self.api then
    self.mode = "daylight"
  else
    self.mode = "blizzard"
    if want == "daylight" then self:Note("fallback", "daylight asked but DaylightUI.API v1 is not loaded") end
  end
  if self.api then
    self.me = self:DUI("For", ADDON)
  end
end

-- Calls DaylightUI.API.<name>(...) safely and notes what is missing or broken.
function P:DUI(name, ...)
  local fn = self.api and self.api[name]
  if type(fn) ~= "function" then
    self:Note("missing", "DaylightUI.API." .. name)
    return nil
  end
  local ok, a, b, c = pcall(fn, ...)
  if not ok then
    self:Note("error", "DaylightUI.API." .. name .. ": " .. tostring(a))
    return nil
  end
  return a, b, c
end

function P:Me(name, ...)
  local fn = self.me and self.me[name]
  if type(fn) ~= "function" then
    self:Note("missing", "DaylightUI me." .. name)
    return nil
  end
  local ok, a = pcall(fn, ...)
  if not ok then self:Note("error", "DaylightUI me." .. name .. ": " .. tostring(a)) return nil end
  return a
end

-- Does this template exist in the client? C_XMLUtil when the client has it,
-- else make one and look for a child key only the template would add.
function P:HasTemplate(name, kind, marker)
  local c = self.tpl[name]
  if c ~= nil then return c end
  local yes
  if C_XMLUtil and C_XMLUtil.GetTemplateInfo then
    local ok, info = pcall(C_XMLUtil.GetTemplateInfo, name)
    if ok then yes = info ~= nil end
  end
  if yes == nil then
    local ok, f = pcall(CreateFrame, kind or "Frame", "ForeverAICompanionProtoHas" .. name, UIParent, name)
    if ok and f then
      f:Hide()
      yes = marker == nil or f[marker] ~= nil
    else
      yes = false
    end
  end
  self.tpl[name] = yes
  return yes
end

-- The minimal ns.Theme seam: tokens + factories, one branch per factory.
local T = {}
P.T = T

function T:Refresh()
  local p = P:Persona()
  local pc = p.colors or {}
  T.persona = pc.accent or { 1, 0.82, 0, 1 }
  T.personaUser = pc.user or { 0.09, 0.27, 0.34, 0.95 }
  if P.mode == "daylight" then
    local inkT = P:DUI("Colors") or {}
    local r, g, b = P:DUI("Accent")
    local cc = P:DUI("CardColors") or {}
    T.title = inkT.VALUE or { 1, 1, 1 }
    T.text = inkT.TEXT or { 0.949, 0.933, 0.902 }
    T.label = inkT.LABEL or { 0.76, 0.71, 0.62 }
    T.off = inkT.OFF or { 0.55, 0.51, 0.45 }
    T.accent = { r or 1, g or 0.82, b or 0 }
    T.card = cc.card or { 0.106, 0.106, 0.122, 1 }
    T.cardEdge = cc.cardEdge or { 0.165, 0.165, 0.188, 1 }
    T.side = cc.sidebar or { 0.063, 0.063, 0.071, 1 }
    T.stage = cc.stage or { 0.055, 0.055, 0.063, 1 }
    T.line = cc.line or { 1, 1, 1, 0.06 }
  else
    T.title = { 1, 0.82, 0 }
    T.text = { 1, 1, 1 }
    T.label = { 0.82, 0.8, 0.75 }
    T.off = { 0.5, 0.5, 0.5 }
    T.accent = { 1, 0.82, 0 }
    T.card = { 0, 0, 0, 0.6 }
    T.cardEdge = { 0.45, 0.4, 0.33, 0.9 }
    T.side = { 0, 0, 0, 0.35 }
    T.stage = { 0, 0, 0, 0.35 }
    T.line = { 0.78, 0.64, 0.38, 0.35 }
  end
end

local BLIZZ_FONT = {
  title = "GameFontNormalLarge", head = "GameFontNormal", body = "GameFontHighlight",
  small = "GameFontHighlightSmall", tiny = "GameFontDisableSmall",
}

function T:Text(parent, role, c)
  local fs
  if P.mode == "daylight" then fs = P:DUI("Text", parent, role) end
  if not fs then fs = parent:CreateFontString(nil, "OVERLAY", BLIZZ_FONT[role] or "GameFontHighlight") end
  fs:SetJustifyH("LEFT")
  if c then ink(fs, c) end
  return fs
end

function T:Button(parent, label, w, h, primary)
  local b
  if P.mode == "daylight" then
    b = P:DUI("Button", parent, label, h)
    if b and primary then P:DUI("MainButton", b, true) end
  end
  if not b then
    b = CreateFrame("Button", nil, parent, "UIPanelButtonTemplate")
    b:SetText(label)
  end
  b:SetSize(w, h)
  return b
end

-- kind: "gear" (Tinker...) or "collapse" / "expand".
function T:Tool(parent, kind, tip, onClick)
  if P.mode == "daylight" then
    local file = kind == "gear" and "gear-small.png" or "ui-chevron.png"
    local b = P:DUI("IconButton", parent, file, tip, onClick, 22)
    if b then
      if kind ~= "gear" and b.icon and b.icon.SetRotation then
        b.icon:SetRotation(kind == "collapse" and 0 or math.pi)
      end
      return b
    end
  end
  local label = kind == "gear" and "Tinker..." or (kind == "collapse" and "HUD" or "Expand")
  local b = CreateFrame("Button", nil, parent, "UIPanelButtonTemplate")
  b:SetText(label)
  b:SetSize(kind == "gear" and 78 or 62, 20)
  b:SetScript("OnClick", onClick)
  b:SetScript("OnEnter", function(s)
    GameTooltip:SetOwner(s, "ANCHOR_BOTTOM"); GameTooltip:AddLine(tip); GameTooltip:Show()
  end)
  b:SetScript("OnLeave", function() GameTooltip:Hide() end)
  return b
end

function T:Close(parent, onClick)
  if P.mode == "daylight" then
    local b = P:DUI("Close", parent, onClick)
    if b then return b end
  end
  local b = CreateFrame("Button", nil, parent, "UIPanelCloseButton")
  b:SetScript("OnClick", onClick)
  return b
end

function T:Input(parent, hint, name)
  local e
  if P.mode == "daylight" then e = P:DUI("Input", parent, { hint = hint }) end
  if not e then
    if P:HasTemplate("InputBoxTemplate", "EditBox", "Left") then
      e = CreateFrame("EditBox", name, parent, "InputBoxTemplate")
      P.used.input = "InputBoxTemplate"
    else
      e = CreateFrame("EditBox", name, parent, BACKDROP)
      if e.SetBackdrop then
        e:SetBackdrop({ bgFile = WHITE, edgeFile = TOOLTIP_EDGE, edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 } })
        e:SetBackdropColor(0, 0, 0, 0.6)
        e:SetBackdropBorderColor(0.45, 0.4, 0.33, 0.9)
      end
      e:SetFontObject(ChatFontNormal)
      e:SetTextInsets(8, 8, 0, 0)
      P:Note("fallback", "no InputBoxTemplate; hand-drawn composer")
    end
    local h = e:CreateFontString(nil, "OVERLAY", "GameFontDisable")
    h:SetPoint("LEFT", 6, 0)
    h:SetText(hint)
    e:HookScript("OnTextChanged", function(s) h:SetShown(s:GetText() == "") end)
    e:HookScript("OnEditFocusGained", function() h:Hide() end)
    e:HookScript("OnEditFocusLost", function(s) h:SetShown(s:GetText() == "") end)
  end
  e:SetAutoFocus(false)
  e:SetMaxLetters(1000)
  return e
end

function T:Scroll(parent, name)
  local sf
  if P.mode == "daylight" then
    sf = CreateFrame("ScrollFrame", name, parent)
    sf.bar = P:DUI("Scroll", sf, { x = 4 })
    P.used.scroll = sf.bar and "DaylightUI.API.Scroll" or "bare"
  else
    for _, t in ipairs({ "ScrollFrameTemplate", "UIPanelScrollFrameTemplate" }) do
      if P:HasTemplate(t, "ScrollFrame", "ScrollBar") then
        local ok, made = pcall(CreateFrame, "ScrollFrame", name, parent, t)
        if ok and made then sf, P.used.scroll = made, t break end
      end
    end
    if not sf then
      sf = CreateFrame("ScrollFrame", name, parent)
      P.used.scroll = "bare"
      P:Note("fallback", "no scroll template; bare ScrollFrame")
    end
  end
  local child = CreateFrame("Frame", nil, sf)
  child:SetSize(1, 1)
  sf:SetScrollChild(child)
  sf.child = child
  if not sf.bar and not sf.ScrollBar then
    sf:EnableMouseWheel(true)
    sf:SetScript("OnMouseWheel", function(s, d)
      local v = math.max(0, math.min(s:GetVerticalScrollRange(), s:GetVerticalScroll() - d * 40))
      s:SetVerticalScroll(v)
    end)
  end
  return sf
end

-- A recessed well (sidebar, message list).
function T:Well(frame, kind)
  if P.mode == "daylight" then
    local bg = frame:CreateTexture(nil, "BACKGROUND")
    bg:SetAllPoints()
    color(bg, kind == "side" and T.side or T.stage)
    return
  end
  if P:HasTemplate("InsetFrameTemplate", "Frame", "Bg") then
    local inset = CreateFrame("Frame", nil, frame, "InsetFrameTemplate")
    inset:SetPoint("TOPLEFT", -3, 3)
    inset:SetPoint("BOTTOMRIGHT", 3, -3)
    inset:SetFrameLevel(math.max(0, frame:GetFrameLevel() - 1))
    P.used.well = "InsetFrameTemplate"
  elseif frame.SetBackdrop then
    frame:SetBackdrop({ bgFile = WHITE, edgeFile = TOOLTIP_EDGE, edgeSize = 14, insets = { left = 3, right = 3, top = 3, bottom = 3 } })
    frame:SetBackdropColor(0, 0, 0, 0.45)
    frame:SetBackdropBorderColor(0.45, 0.4, 0.33, 0.9)
    P.used.well = "tooltip backdrop"
  end
end

-- Card behind a message / bubble. kind: "ai" | "user".
function T:Card(f, kind)
  if P.mode == "daylight" then
    f.bg = f.bg or f:CreateTexture(nil, "BACKGROUND")
    f.bg:SetAllPoints()
    if kind == "user" then
      local p, c = T.persona, T.card
      color(f.bg, { c[1] * 0.75 + p[1] * 0.25, c[2] * 0.75 + p[2] * 0.25, c[3] * 0.75 + p[3] * 0.25, 1 })
    else
      color(f.bg, T.card)
    end
    outline(f, T.cardEdge)
    f.stripe = f.stripe or f:CreateTexture(nil, "ARTWORK")
    f.stripe:SetPoint("TOPLEFT", 1, -1)
    f.stripe:SetPoint("BOTTOMLEFT", 1, 1)
    f.stripe:SetWidth(2)
    color(f.stripe, T.persona, 0.7)
    f.stripe:SetShown(kind == "ai")
    return
  end
  if not f.SetBackdrop then return end
  f:SetBackdrop({ bgFile = WHITE, edgeFile = TOOLTIP_EDGE, edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 } })
  local bg = kind == "user" and T.personaUser or T.card
  f:SetBackdropColor(bg[1], bg[2], bg[3], bg[4] or 1)
  local e = kind == "user" and T.persona or T.cardEdge
  f:SetBackdropBorderColor(e[1], e[2], e[3], kind == "user" and 0.6 or (e[4] or 1))
end

-- Round portrait button. Blizzard: gold minimap ring. DaylightUI: inset, persona rim.
function T:Portrait(parent, size)
  local b = CreateFrame("Button", nil, parent)
  b:SetSize(size, size)
  if P.mode == "daylight" then
    local rim = b:CreateTexture(nil, "BACKGROUND")
    rim:SetPoint("TOPLEFT", -2, 2)
    rim:SetPoint("BOTTOMRIGHT", 2, -2)
    color(rim, T.persona, 0.75)
    round(b, rim)
    local icon = b:CreateTexture(nil, "ARTWORK")
    icon:SetAllPoints()
    round(b, icon)
    b.icon, b.rim = icon, rim
  else
    local disc = b:CreateTexture(nil, "BACKGROUND")
    disc:SetTexture("Interface\\Minimap\\UI-Minimap-Background")
    disc:SetSize(size * 0.9, size * 0.9)
    disc:SetPoint("CENTER")
    disc:SetVertexColor(0.04, 0.04, 0.04, 1)
    local icon = b:CreateTexture(nil, "ARTWORK")
    icon:SetSize(size * 0.78, size * 0.78)
    icon:SetPoint("CENTER")
    round(b, icon)
    local ring = b:CreateTexture(nil, "OVERLAY")
    ring:SetTexture("Interface\\Minimap\\MiniMap-TrackingBorder")
    ring:SetSize(size * 1.95, size * 1.95)
    ring:SetPoint("TOPLEFT", -size * 0.12, size * 0.12)
    b.icon, b.ring = icon, ring
  end
  P:SetPortrait(b.icon)
  return b
end

function T:Spinner(parent, size)
  local t
  if P.mode == "daylight" then t = P:DUI("Icon", parent, "gear-small.png", size, T.persona) end
  if not t then
    t = parent:CreateTexture(nil, "ARTWORK")
    t:SetTexture("Interface\\Icons\\INV_Misc_Gear_01")
    t:SetSize(size, size)
    round(parent, t)
  end
  P.spinners[t] = true
  return t
end

function T:Fade(region, to)
  if P.mode == "daylight" and P.api then
    P:DUI("Fade", region, to, "SLOW")
  else
    P.fades = P.fades or {}
    P.fades[region] = { from = region:GetAlpha(), to = to, t0 = GetTime(), dur = 0.4 }
  end
end

function T:Bar(parent)
  local bar
  if P.mode == "daylight" then
    bar = P:DUI("ProgressBar", parent, 6)
    if bar then P:DUI("BarAccent", bar, 1) end
  end
  if not bar then
    bar = CreateFrame("StatusBar", nil, parent)
    bar:SetStatusBarTexture("Interface\\TargetingFrame\\UI-StatusBar")
    bar:SetStatusBarColor(0.1, 0.85, 0.1)
    bar:SetHeight(8)
    local bg = bar:CreateTexture(nil, "BACKGROUND")
    bg:SetAllPoints()
    bg:SetColorTexture(0, 0, 0, 0.6)
  end
  bar:SetMinMaxValues(0, 1)
  return bar
end

-- Template probe ---------------------------------------------------------------

local PROBE = {
  -- template, frame type, child key only that template adds
  { "PortraitFrameTemplate", "Frame", "CloseButton" },
  { "ButtonFrameTemplate", "Frame", "Inset" },
  { "PortraitFrameFlatTemplate", "Frame", "CloseButton" },
  { "DefaultPanelTemplate", "Frame", "NineSlice" },
  { "DefaultPanelFlatTemplate", "Frame", "NineSlice" },
  { "BasicFrameTemplate", "Frame", "CloseButton" },
  { "BasicFrameTemplateWithInset", "Frame", "InsetBg" },
  { "InsetFrameTemplate", "Frame", "Bg" },
  { "NineSlicePanelTemplate", "Frame", nil },
  { "TooltipBackdropTemplate", "Frame", nil },
  { "BackdropTemplate", "Frame", "SetBackdrop" },
  { "ScrollFrameTemplate", "ScrollFrame", "ScrollBar" },
  { "UIPanelScrollFrameTemplate", "ScrollFrame", "ScrollBar" },
  { "WowScrollBoxList", "Frame", "ScrollTarget" },
  { "WowScrollBox", "Frame", "ScrollTarget" },
  { "MinimalScrollBar", "EventFrame", "Track" },
  { "WowTrimScrollBar", "EventFrame", "Track" },
  { "UIPanelButtonTemplate", "Button", "Left" },
  { "UIPanelCloseButton", "Button", nil },
  { "UIPanelCloseButtonDefaultAnchors", "Button", nil },
  { "InputBoxTemplate", "EditBox", "Left" },
  { "SearchBoxTemplate", "EditBox", "searchIcon" },
  { "InputScrollFrameTemplate", "ScrollFrame", "EditBox" },
  { "UIMenuButtonStretchTemplate", "Button", "TopLeft" },
  { "UIDropDownMenuTemplate", "Frame", "Button" },
  { "WowStyle1DropdownTemplate", "DropdownButton", nil },
  { "PanelTabButtonTemplate", "Button", nil },
  { "GlowBoxTemplate", "Frame", nil },
}

local PROBE_GLOBALS = {
  "C_XMLUtil", "NineSliceUtil", "NineSliceLayouts", "ScrollUtil", "CreateScrollBoxListLinearView",
  "CreateDataProvider", "MenuUtil", "EasyMenu", "UIDropDownMenu_Initialize", "ButtonFrameTemplate_HideButtonBar",
  "ButtonFrameTemplate_HidePortrait", "PortraitFrameMixin", "SetPortraitToTexture", "UIFrameFadeOut",
  "Screenshot", "SOUNDKIT", "BackdropTemplateMixin",
}

local PROBE_ATLAS = {
  "raceicon128-gnome-female", "raceicon128-goblin-male", "UI-Frame-PortraitMetal-CornerTopLeft",
  "UI-Frame-Metal-CornerTopLeft", "minimal-scrollbar-thumb-top", "common-dropdown-a-button",
}

function P:Probe()
  local out = { build = table.concat({ GetBuildInfo() }, " / "), templates = {}, globals = {}, atlases = {} }
  local hasXML = C_XMLUtil and C_XMLUtil.GetTemplateInfo
  say("template probe (client %s):", out.build)
  for i, row in ipairs(PROBE) do
    local name, kind, marker = row[1], row[2], row[3]
    local xml = "n/a"
    if hasXML then
      local ok, info = pcall(C_XMLUtil.GetTemplateInfo, name)
      xml = (ok and info) and ("yes:" .. tostring(info.type)) or "no"
    end
    local ok, f = pcall(CreateFrame, kind, "ForeverAICompanionProtoProbe" .. i, UIParent, name)
    local made = "error"
    if ok and f then
      f:Hide()
      made = marker and (f[marker] ~= nil and "yes" or "no-marker") or "made"
    end
    out.templates[name] = { xml = xml, made = made }
    say("  %s  xml=%s  made=%s", name, xml, made)
  end
  local g = {}
  for _, name in ipairs(PROBE_GLOBALS) do
    out.globals[name] = _G[name] ~= nil
    table.insert(g, name .. "=" .. (_G[name] ~= nil and "y" or "n"))
  end
  say("  globals: %s", table.concat(g, " "))
  local a = {}
  for _, name in ipairs(PROBE_ATLAS) do
    local info = C_Texture and C_Texture.GetAtlasInfo and C_Texture.GetAtlasInfo(name)
    out.atlases[name] = info ~= nil
    table.insert(a, name .. "=" .. (info and "y" or "n"))
  end
  say("  atlases: %s", table.concat(a, " "))
  local api = daylightAPI()
  out.daylight = api and string.format("%d.%d", api.major, api.minor or 0) or "absent"
  say("  DaylightUI.API: %s", out.daylight)
  db().probe = out
  say("saved to SavedVariables (written on /reload or logout).")
end

-- Window shells ----------------------------------------------------------------

-- Native portrait-window chrome, or hand-drawn dialog chrome when the client
-- has no portrait-window template.
function P:ShellBlizzard()
  local f, used
  for _, t in ipairs({ "ButtonFrameTemplate", "PortraitFrameTemplate" }) do
    if self:HasTemplate(t, "Frame", "CloseButton") then
      local ok, made = pcall(CreateFrame, "Frame", "ForeverAICompanionProtoWindow", UIParent, t)
      if ok and made and (made.CloseButton or made.NineSlice) then f, used = made, t break end
      self:Note("template", t .. " reported but did not build")
    end
  end
  local p = self:Persona()
  if f then
    self.used.window = used
    local tex
    if f.GetPortrait then
      local ok, t = pcall(f.GetPortrait, f)
      if ok then tex = t end
    end
    tex = tex or (f.PortraitContainer and f.PortraitContainer.portrait) or f.portrait
    if f.Inset then f.Inset:Hide() end
    if used == "ButtonFrameTemplate" and ButtonFrameTemplate_HideButtonBar then pcall(ButtonFrameTemplate_HideButtonBar, f) end
    local pb = CreateFrame("Button", nil, f)
    if tex then
      round(tex:GetParent() or f, tex)
      self:SetPortrait(tex)
      pb:SetAllPoints(tex)
      f.portraitTex = tex
    else
      self:Note("template", used .. " has no portrait texture; drawing our own")
      local own = T:Portrait(f, 56)
      own:SetPoint("TOPLEFT", -6, 8)
      pb:SetAllPoints(own)
      f.portraitTex = own.icon
    end
    pb:SetFrameLevel(f:GetFrameLevel() + 20)
    f.portraitBtn = pb
    if f.SetTitle then
      pcall(f.SetTitle, f, p.fullName or p.name)
    else
      local t = f.TitleText or (f.TitleContainer and f.TitleContainer.TitleText)
      if t then t:SetText(p.fullName or p.name) end
    end
    f.titleFS = f.TitleText or (f.TitleContainer and f.TitleContainer.TitleText)
    f.closeBtn = f.CloseButton
    if f.closeBtn then f.closeBtn:SetScript("OnClick", function() P:Hide() end) end
    f.sub = T:Text(f, "small", T.label)
    f.sub:SetPoint("TOPLEFT", 64, -32)
    f.headerH, f.padL, f.padR, f.padB = 58, 10, -10, 10
  else
    self.used.window = "hand-drawn"
    self:Note("fallback", "no portrait-window template; hand-drawn dialog chrome")
    f = CreateFrame("Frame", "ForeverAICompanionProtoWindow", UIParent, BACKDROP)
    local base = f:CreateTexture(nil, "BACKGROUND", nil, -8)
    base:SetPoint("TOPLEFT", 6, -6)
    base:SetPoint("BOTTOMRIGHT", -6, 6)
    base:SetColorTexture(0.06, 0.055, 0.05, 0.97)
    if f.SetBackdrop then
      f:SetBackdrop({ edgeFile = "Interface\\DialogFrame\\UI-DialogBox-Gold-Border", edgeSize = 26, insets = { left = 6, right = 6, top = 6, bottom = 6 } })
    end
    local pb = T:Portrait(f, 60)
    pb:SetPoint("TOPLEFT", -8, 10)
    pb:SetFrameLevel(f:GetFrameLevel() + 20)
    f.portraitBtn, f.portraitTex = pb, pb.icon
    f.titleFS = T:Text(f, "title", T.title)
    f.titleFS:SetPoint("TOPLEFT", 70, -14)
    f.titleFS:SetText(p.fullName or p.name)
    f.closeBtn = T:Close(f, function() P:Hide() end)
    f.closeBtn:SetPoint("TOPRIGHT", -4, -4)
    f.sub = T:Text(f, "small", T.label)
    f.sub:SetPoint("TOPLEFT", f.titleFS, "BOTTOMLEFT", 0, -4)
    f.headerH, f.padL, f.padR, f.padB = 60, 14, -14, 14
  end
  return f
end

function P:ShellDaylight()
  local f = CreateFrame("Frame", "ForeverAICompanionProtoWindow", UIParent)
  f:SetSize(W_FULL, H_FULL)
  self.used.window = "DaylightUI.API.Skin"
  self:DUI("Skin", f, { window = true })
  f:HookScript("OnSizeChanged", function(s) P:DUI("Skin", s, { window = true }) end)
  local line = f:CreateTexture(nil, "ARTWORK")
  line:SetHeight(self.api.LINE or 2)
  line:SetPoint("TOPLEFT", 6, -2)
  line:SetPoint("TOPRIGHT", -6, -2)
  self:DUI("PaintAccent", line, 0.7)
  local pb = T:Portrait(f, 40)
  pb:SetPoint("TOPLEFT", 16, -8)
  f.portraitBtn, f.portraitTex = pb, pb.icon
  local p = self:Persona()
  f.titleFS = T:Text(f, "title", T.title)
  f.titleFS:SetPoint("TOPLEFT", pb, "TOPRIGHT", 10, -2)
  f.titleFS:SetText(p.fullName or p.name)
  f.sub = T:Text(f, "small", T.label)
  f.sub:SetPoint("TOPLEFT", f.titleFS, "BOTTOMLEFT", 0, -4)
  f.closeBtn = T:Close(f, function() P:Hide() end)
  if f.closeBtn then f.closeBtn:SetPoint("TOPRIGHT", -9, -15) end
  local rule = self:DUI("Rule", f)
  if rule then
    rule:SetPoint("TOPLEFT", 1, -56)
    rule:SetPoint("TOPRIGHT", -1, -56)
    f.rule = rule
  end
  f.headerH, f.padL, f.padR, f.padB = 57, 0, 0, 0
  return f
end

-- Companion Window body ----------------------------------------------------------

function P:BuildSidebar(body)
  local side = CreateFrame("Frame", nil, body, BACKDROP)
  side:SetPoint("TOPLEFT")
  side:SetPoint("BOTTOMLEFT")
  side:SetWidth(166)
  T:Well(side, "side")
  local p = self:Persona()
  local y = -6
  for i, c in ipairs(CANNED.chats) do
    local r = CreateFrame("Button", nil, side)
    r:SetPoint("TOPLEFT", 4, y)
    r:SetPoint("TOPRIGHT", -4, y)
    r:SetHeight(36)
    local face = r:CreateTexture(nil, "ARTWORK")
    face:SetSize(24, 24)
    face:SetPoint("LEFT", 6, 0)
    if c.icon then face:SetTexture(c.icon) else ns.Personas.SetPortrait(face, p) end
    round(r, face)
    local t = T:Text(r, "body", c.pinned and T.title or T.text)
    t:SetPoint("TOPLEFT", face, "TOPRIGHT", 8, 1)
    t:SetPoint("TOPRIGHT", r, "TOPRIGHT", -4, -5)
    t:SetWordWrap(false)
    t:SetText(c.title)
    local s = T:Text(r, "small", T.label)
    s:SetPoint("TOPLEFT", t, "BOTTOMLEFT", 0, -2)
    s:SetText(c.sub)
    local hl = r:CreateTexture(nil, "BACKGROUND")
    hl:SetAllPoints()
    if self.mode == "daylight" then
      hl:SetColorTexture(1, 1, 1, 0.06)
      local bar = r:CreateTexture(nil, "ARTWORK")
      bar:SetPoint("TOPLEFT"); bar:SetPoint("BOTTOMLEFT"); bar:SetWidth(2)
      self:DUI("PaintAccent", bar, 1, "VERTICAL")
      bar:SetShown(i == 2)
    else
      hl:SetTexture("Interface\\QuestFrame\\UI-QuestLogTitleHighlight")
      hl:SetBlendMode("ADD")
      hl:SetVertexColor(1, 0.82, 0.3, 0.6)
    end
    hl:SetShown(i == 2)
    if c.pinned then
      local rule = r:CreateTexture(nil, "ARTWORK")
      rule:SetPoint("BOTTOMLEFT", 4, -3)
      rule:SetPoint("BOTTOMRIGHT", -4, -3)
      rule:SetHeight(1)
      color(rule, T.line)
    end
    y = y - (c.pinned and 42 or 38)
  end
  return side
end

function P:BuildBody(f)
  local body = CreateFrame("Frame", nil, f)
  body:SetPoint("TOPLEFT", f.padL + (self.mode == "daylight" and 0 or 0), -f.headerH)
  body:SetPoint("BOTTOMRIGHT", f.padR, f.padB)
  body:SetFrameLevel(f:GetFrameLevel() + 3)
  f.body = body
  local side = self:BuildSidebar(body)
  local main = CreateFrame("Frame", nil, body, BACKDROP)
  main:SetPoint("TOPLEFT", side, "TOPRIGHT", self.mode == "daylight" and 0 or 8, 0)
  main:SetPoint("BOTTOMRIGHT")
  f.main = main

  -- Footer, bottom-up: composer (on f, so the HUD can take it), chips, pills.
  local chipsRow = CreateFrame("Frame", nil, main)
  chipsRow:SetPoint("BOTTOMLEFT", 10, 44)
  chipsRow:SetPoint("BOTTOMRIGHT", -10, 44)
  chipsRow:SetHeight(24)
  f.chipsRow = chipsRow
  local pillsRow = CreateFrame("Frame", nil, main)
  pillsRow:SetPoint("BOTTOMLEFT", chipsRow, "TOPLEFT", 0, 6)
  pillsRow:SetPoint("BOTTOMRIGHT", chipsRow, "TOPRIGHT", 0, 6)
  pillsRow:SetHeight(20)
  f.pillsRow = pillsRow
  local well = CreateFrame("Frame", nil, main, BACKDROP)
  well:SetPoint("TOPLEFT", 0, 0)
  well:SetPoint("BOTTOMRIGHT", pillsRow, "TOPRIGHT", 10, 8)
  if self.mode ~= "daylight" then T:Well(well, "main") end
  local list = T:Scroll(well, "ForeverAICompanionProtoList")
  local rightPad = (self.mode == "daylight") and -10 or ((self.used.scroll == "bare") and -6 or -26)
  list:SetPoint("TOPLEFT", 6, -6)
  list:SetPoint("BOTTOMRIGHT", rightPad, 6)
  list:HookScript("OnSizeChanged", function() P:Layout() end)
  self.list = list

  local composer = T:Input(f, "Ask " .. self:Persona().name .. "...", "ForeverAICompanionProtoComposer")
  local ask = T:Button(f, "Ask", 64, 24, true)
  ask:SetScript("OnClick", function() P:Submit() end)
  composer:SetScript("OnEnterPressed", function() P:Submit() end)
  composer:SetScript("OnEscapePressed", function(s) s:ClearFocus() end)
  composer:SetHeight(24)
  f.composer, f.ask = composer, ask

  -- Header tools: Tinker... gear menu and collapse-to-HUD.
  f.tinker = T:Tool(f, "gear", "Tinker...", function(b) P:OpenTinker(b) end)
  f.collapse = T:Tool(f, "collapse", "Collapse to HUD", function() P:Collapse() end)
  if self.mode == "daylight" then
    f.collapse:SetPoint("TOPRIGHT", -40, -17)
    f.tinker:SetPoint("RIGHT", f.collapse, "LEFT", -6, 0)
  else
    f.collapse:SetPoint("TOPRIGHT", -12, -30)
    f.tinker:SetPoint("RIGHT", f.collapse, "LEFT", -4, 0)
  end
  self:SetPills(CANNED.turn.pills)
  self:SetChips(CANNED.chips)
end

-- Compact HUD parts: on the same frame, shown only when collapsed.
function P:BuildHUD(f)
  local anchor = CreateFrame("Frame", "ForeverAICompanionProtoHUDAnchor", UIParent)
  anchor:SetSize(W_HUD, H_HUD)
  anchor:SetMovable(true)
  anchor:SetClampedToScreen(true)
  local pt = db().hudPoint
  if pt then anchor:SetPoint(pt[1], UIParent, pt[2], pt[3], pt[4]) else anchor:SetPoint("BOTTOM", UIParent, "BOTTOM", 0, 190) end
  self.hudAnchor = anchor
  if self.mode == "daylight" and self.me then
    local ok = self:Me("RegisterMover", anchor, "hud", "Companion HUD", { "BOTTOM", UIParent, "BOTTOM", 0, 190 })
    self.used.mover = ok and "me.RegisterMover" or "refused"
  else
    self.used.mover = "own drag"
  end

  f.hudCue = T:Text(f, "small", T.label)
  f.hudSpin = T:Spinner(f, 12)
  f.hudLine = T:Text(f, "body", T.text)
  if f.hudLine.SetMaxLines then f.hudLine:SetMaxLines(2) end
  f.hudLine:SetWordWrap(true)
  f.expand = T:Tool(f, "expand", "Open the window", function() P:Expand() end)
  f.health = T:Bar(f)
  f.health:SetHeight(6)
  f.hudOnly = { f.hudCue, f.hudSpin, f.hudLine, f.expand }
  f.fullOnly = { f.body, f.tinker, f.collapse, f.sub, f.rule }
  if self.mode == "daylight" then table.insert(f.fullOnly, f.titleFS) end

  local pb = f.portraitBtn
  pb:RegisterForDrag("LeftButton")
  pb:SetScript("OnDragStart", function()
    if P.collapsed then anchor:StartMoving() else f:StartMoving() end
  end)
  pb:SetScript("OnDragStop", function()
    if P.collapsed then
      anchor:StopMovingOrSizing()
      if P.mode == "daylight" and P.me then
        P:Me("SaveMover", "hud")
      else
        local a, _, b, x, y = anchor:GetPoint()
        db().hudPoint = { a, b, x, y }
      end
    else
      f:StopMovingOrSizing()
    end
  end)
  pb:SetScript("OnClick", function() if P.collapsed then P:Expand() end end)
  pb:SetScript("OnEnter", function(s)
    GameTooltip:SetOwner(s, "ANCHOR_TOP")
    GameTooltip:AddLine(P:Persona().fullName or P:Persona().name)
    GameTooltip:AddLine(P.collapsed and "Click: open the window. Drag: move." or "Drag: move the window.", 1, 1, 1, true)
    GameTooltip:Show()
  end)
  pb:SetScript("OnLeave", function() GameTooltip:Hide() end)
end

function P:Build()
  if self.f then return self.f end
  self:ResolveMode()
  T:Refresh()
  local f = self.mode == "daylight" and self:ShellDaylight() or self:ShellBlizzard()
  self.f = f
  f:SetSize(W_FULL, H_FULL)
  f:SetPoint("CENTER", 0, 40)
  f:SetFrameStrata("DIALOG")
  f:SetToplevel(true)
  f:SetClampedToScreen(true)
  f:SetMovable(true)
  f:EnableMouse(true)
  f:RegisterForDrag("LeftButton")
  f:SetScript("OnDragStart", function(s) if not P.collapsed then s:StartMoving() end end)
  f:SetScript("OnDragStop", function(s) s:StopMovingOrSizing() end)
  self:BuildBody(f)
  self:BuildHUD(f)
  -- Escape closes the window but never the HUD: a stand-in in UISpecialFrames.
  local esc = CreateFrame("Frame", "ForeverAICompanionProtoEsc", UIParent)
  esc:SetScript("OnHide", function()
    if P.quietEsc then return end
    if P.f:IsShown() and not P.collapsed then P:Hide() end
  end)
  self.esc = esc
  self.quietEsc = true
  esc:Hide()
  self.quietEsc = nil
  table.insert(UISpecialFrames, "ForeverAICompanionProtoEsc")
  self:ResetCanned()
  self:Expand(true)
  f:Hide()
  self:UpdateSub()
  return f
end

function P:UpdateSub()
  local f = self.f
  if not f or not f.sub then return end
  local p = self:Persona()
  f.sub:SetText((p.role or "") .. "  |cff40ff40*|r Communicator signal")
end

function P:ResetCanned()
  wipe(self.msgs)
  for _, m in ipairs(CANNED.history) do
    table.insert(self.msgs, { who = m.who, text = m.text, consulted = m.consulted })
  end
  self:SetPills(CANNED.turn.pills)
  self:Layout()
end

-- Pills, chips, messages ---------------------------------------------------------

function P:SetPills(list)
  local row = self.f and self.f.pillsRow
  if not row then return end
  if not row.label then
    row.label = T:Text(row, "small", T.label)
    row.label:SetPoint("LEFT")
    row.label:SetText("Travels with this question:")
  end
  local x = row.label:GetStringWidth() + 8
  for i, item in ipairs(list) do
    local pill = self.pills[i]
    if not pill then
      if self.mode == "daylight" then
        pill = self:DUI("Chip", row, item[1])
        if pill then pill:EnableMouse(false) end
      end
      if not pill then
        pill = CreateFrame("Frame", nil, row, BACKDROP)
        if pill.SetBackdrop then
          pill:SetBackdrop({ bgFile = WHITE, edgeFile = TOOLTIP_EDGE, edgeSize = 8, insets = { left = 2, right = 2, top = 2, bottom = 2 } })
          pill:SetBackdropColor(0, 0, 0, 0.55)
          pill:SetBackdropBorderColor(0.6, 0.52, 0.36, 0.9)
        end
        pill.icon = pill:CreateTexture(nil, "ARTWORK")
        pill.icon:SetSize(12, 12)
        pill.icon:SetPoint("LEFT", 4, 0)
        pill.icon:SetTexCoord(0.08, 0.92, 0.08, 0.92)
        pill.text = pill:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
        pill.text:SetPoint("LEFT", pill.icon, "RIGHT", 3, 0)
      end
      self.pills[i] = pill
    end
    pill.text:SetText(item[1])
    if pill.icon then pill.icon:SetTexture(item[2]) end
    if pill.FitWidth then pill.FitWidth() else pill:SetWidth(pill.text:GetStringWidth() + 26) end
    pill:SetHeight(18)
    pill:ClearAllPoints()
    pill:SetPoint("LEFT", row, "LEFT", x, 0)
    pill:Show()
    x = x + pill:GetWidth() + 5
  end
  for i = #list + 1, #self.pills do self.pills[i]:Hide() end
end

function P:SetChips(list)
  local row = self.f and self.f.chipsRow
  if not row then return end
  local x = 0
  for i = 1, math.min(3, #list) do
    local chip = self.chips[i]
    if not chip then
      if self.mode == "daylight" then chip = self:DUI("Chip", row, list[i]) end
      if not chip then
        chip = CreateFrame("Button", nil, row, BACKDROP)
        if chip.SetBackdrop then
          chip:SetBackdrop({ bgFile = WHITE, edgeFile = TOOLTIP_EDGE, edgeSize = 10, insets = { left = 2, right = 2, top = 2, bottom = 2 } })
          chip:SetBackdropColor(0.08, 0.06, 0.02, 0.75)
          chip:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.8)
        end
        local icon = chip:CreateTexture(nil, "ARTWORK")
        icon:SetTexture("Interface\\GossipFrame\\GossipGossipIcon")
        icon:SetSize(14, 14)
        icon:SetPoint("LEFT", 5, 0)
        chip.text = chip:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
        chip.text:SetPoint("LEFT", icon, "RIGHT", 4, 0)
        local hl = chip:CreateTexture(nil, "HIGHLIGHT")
        hl:SetTexture("Interface\\QuestFrame\\UI-QuestLogTitleHighlight")
        hl:SetBlendMode("ADD")
        hl:SetAllPoints()
        hl:SetVertexColor(1, 0.82, 0.3, 0.35)
      end
      self.chips[i] = chip
    end
    chip.text:SetText(list[i])
    if chip.FitWidth then chip.FitWidth() else chip:SetWidth(chip.text:GetStringWidth() + 30) end
    chip:SetHeight(22)
    chip:ClearAllPoints()
    chip:SetPoint("LEFT", row, "LEFT", x, 0)
    local q = list[i]
    chip:SetScript("OnClick", function() P:PlayTurn(q) end)
    chip:Show()
    x = x + chip:GetWidth() + 6
  end
end

function P:Row(i)
  local r = self.rows[i]
  if r then return r end
  r = CreateFrame("Frame", nil, self.list.child, BACKDROP)
  r.face = r:CreateTexture(nil, "ARTWORK")
  r.face:SetSize(22, 22)
  r.face:SetPoint("TOPLEFT", 8, -8)
  round(r, r.face)
  r.spin = T:Spinner(r, 12)
  r.cue = T:Text(r, "small", T.text)
  r.whisper = T:Text(r, "small", T.label)
  r.text = T:Text(r, "body", T.text)
  r.text:SetWordWrap(true)
  if r.text.SetSpacing then r.text:SetSpacing(2) end
  r.baseFont = { r.text:GetFont() }
  local d = CreateFrame("Button", nil, r)
  d:SetHeight(16)
  d.icon = d:CreateTexture(nil, "ARTWORK")
  d.icon:SetSize(12, 12)
  d.icon:SetPoint("LEFT")
  d.label = T:Text(d, "small", T.label)
  d.label:SetPoint("LEFT", d.icon, "RIGHT", 4, 0)
  d:SetScript("OnClick", function()
    local m = P.msgs[i]
    if m then m.open = not m.open; P:Layout(true) end
  end)
  d:SetScript("OnEnter", function() ink(d.label, T.accent) end)
  d:SetScript("OnLeave", function() ink(d.label, T.label) end)
  r.drawer = d
  r.drawerText = T:Text(r, "small", T.label)
  r.drawerText:SetWordWrap(true)
  if r.drawerText.SetSpacing then r.drawerText:SetSpacing(2) end
  self.rows[i] = r
  return r
end

local TEXT_SCALE = { Small = 0.9, Normal = 1, Large = 1.2 }

-- Lays out every message; keepScroll leaves the scroll where it is.
function P:Layout(keepScroll)
  local list = self.list
  if not list then return end
  local w = list:GetWidth()
  if not w or w < 50 then return end
  list.child:SetWidth(w)
  local maxW = math.floor(w * 0.84)
  local p = self:Persona()
  local y = 6
  local scale = TEXT_SCALE[self.prefs.text] or 1
  for i, m in ipairs(self.msgs) do
    local r = self:Row(i)
    r:Show()
    T:Card(r, m.who)
    local ai = m.who == "ai"
    local pad = 10
    local left = ai and (pad + 28) or pad
    local innerW = maxW - left - pad
    local h, widest = pad, 0
    r.face:SetShown(ai)
    if ai then ns.Personas.SetPortrait(r.face, p) end
    local f, size, flags = r.baseFont[1], r.baseFont[2], r.baseFont[3]
    if f and size then r.text:SetFont(f, size * scale, flags) end

    local showCue = ai and m.pending and m.cue
    r.spin:SetShown(showCue and true or false)
    r.cue:SetShown(showCue and true or false)
    if showCue then
      r.spin:ClearAllPoints()
      r.spin:SetPoint("TOPLEFT", left, -h - 1)
      r.cue:ClearAllPoints()
      r.cue:SetPoint("TOPLEFT", left + 16, -h)
      r.cue:SetWidth(innerW - 16)
      r.cue:SetText(m.cue)
      h = h + r.cue:GetStringHeight() + 4
      widest = innerW
    end
    local showWhisper = ai and m.pending and m.whisper and self.prefs.whispers == "On"
    r.whisper:SetShown(showWhisper and true or false)
    if showWhisper then
      r.whisper:ClearAllPoints()
      r.whisper:SetPoint("TOPLEFT", left + 16, -h)
      r.whisper:SetWidth(innerW - 16)
      r.whisper:SetText('"' .. m.whisper .. '"')
      h = h + r.whisper:GetStringHeight() + 6
    end
    if m.text and m.text ~= "" then
      r.text:Show()
      r.text:ClearAllPoints()
      r.text:SetPoint("TOPLEFT", left, -h)
      r.text:SetWidth(innerW)
      r.text:SetText(m.text)
      local tw = math.min(math.ceil(r.text:GetStringWidth()) + 2, innerW)
      if not m.pending then r.text:SetWidth(tw) end
      widest = math.max(widest, m.pending and innerW or tw)
      h = h + r.text:GetStringHeight() + 4
    else
      r.text:Hide()
    end
    local showDrawer = ai and m.consulted and not m.pending
    r.drawer:SetShown(showDrawer and true or false)
    r.drawerText:SetShown((showDrawer and m.open) and true or false)
    if showDrawer then
      h = h + 2
      r.drawer:ClearAllPoints()
      r.drawer:SetPoint("TOPLEFT", left, -h)
      r.drawer:SetWidth(innerW)
      r.drawer.label:SetText(string.format("Consulted (%d)", #m.consulted))
      if self.mode == "daylight" then
        r.drawer.icon:SetTexture(self.api and self:DUI("Media", "ui-chevron.png") or nil)
        if r.drawer.icon.SetRotation then r.drawer.icon:SetRotation(m.open and 0 or math.pi / 2) end
      else
        r.drawer.icon:SetTexture(m.open and "Interface\\Buttons\\UI-MinusButton-Up" or "Interface\\Buttons\\UI-PlusButton-Up")
      end
      widest = math.max(widest, r.drawer.label:GetStringWidth() + 18)
      h = h + 16
      if m.open then
        r.drawerText:ClearAllPoints()
        r.drawerText:SetPoint("TOPLEFT", left + 16, -h - 2)
        r.drawerText:SetWidth(innerW - 16)
        r.drawerText:SetText("- " .. table.concat(m.consulted, "\n- "))
        h = h + r.drawerText:GetStringHeight() + 6
        widest = innerW
      end
    end
    h = math.max(h + pad, ai and 38 or 0)
    r:SetSize(math.max(widest, 60) + left + pad, h)
    r:ClearAllPoints()
    if ai then r:SetPoint("TOPLEFT", list.child, "TOPLEFT", 2, -y) else r:SetPoint("TOPRIGHT", list.child, "TOPRIGHT", -2, -y) end
    y = y + h + 8
  end
  for i = #self.msgs + 1, #self.rows do self.rows[i]:Hide() end
  list.child:SetHeight(y)
  if list.bar and list.bar.Update then pcall(list.bar.Update) end
  if not keepScroll then
    C_Timer.After(0, function()
      list:SetVerticalScroll(list:GetVerticalScrollRange())
      if list.bar and list.bar.Update then pcall(list.bar.Update) end
    end)
  end
  self:RefreshHUD()
end

function P:AddMessage(who, text, extra)
  local m = { who = who, text = text or "" }
  if extra then for k, v in pairs(extra) do m[k] = v end end
  table.insert(self.msgs, m)
  self:Layout()
  return m
end

-- The canned turn ------------------------------------------------------------------

function P:Submit()
  local e = self.f.composer
  local q = strtrim(e:GetText() or "")
  e:SetText("")
  e:ClearFocus()
  self:PlayTurn(q ~= "" and q or nil)
end

function P:PlayTurn(question)
  if not self.f then self:Build() end
  if self.turn then return say("a turn is already running") end
  if not self.f:IsShown() then self:Show() end
  local tr = CANNED.turn
  local cues = tr.cues[self:Persona().id] or tr.cues.fizzi
  local reply = question == CANNED.hudAsk and CANNED.hudReply or { text = tr.reply, consulted = tr.consulted }
  self:SetPills(tr.pills)
  self:AddMessage("user", question or tr.ask)
  local m = self:AddMessage("ai", "", { pending = true, cue = cues[1] })
  local turn = { msg = m }
  self.turn = turn
  self:Wake()
  local function at(t, fn)
    C_Timer.After(t, function() if P.turn == turn then fn() P:Layout() P:Wake() end end)
  end
  at(0.8, function() m.whisper = tr.whispers[1] end)
  at(2.0, function() m.cue = cues[2] end)
  at(2.8, function() m.whisper = tr.whispers[2] end)
  at(3.8, function() m.cue = cues[3] end)
  at(4.6, function()
    m.cue = (self:Persona().id == "rizzik") and "Writin' it up..." or "Writing it down..."
    m.whisper = nil
    local words = {}
    for wd in reply.text:gmatch("%S+") do table.insert(words, wd) end
    local n = 0
    turn.ticker = C_Timer.NewTicker(0.12, function(tk)
      if P.turn ~= turn then tk:Cancel() return end
      n = math.min(#words, n + 4)
      m.text = table.concat(words, " ", 1, n)
      if n >= #words then
        tk:Cancel()
        m.pending, m.cue, m.consulted = nil, nil, reply.consulted
        P.turn = nil
      end
      P:Layout()
      P:Wake()
    end)
  end)
end

-- Compact HUD ---------------------------------------------------------------------

function P:RefreshHUD()
  local f = self.f
  if not f or not self.collapsed then return end
  local last = self.msgs[#self.msgs]
  local cue = last and last.pending and last.cue
  f.hudSpin:SetShown(cue and true or false)
  if cue then
    f.hudCue:SetText(cue)
  elseif self.inCombat then
    f.hudCue:SetText(self:Persona().id == "rizzik" and "Fight's on. I'll hold my tips." or "In a fight! I'll hold my tips.")
  end
  f.hudCue:SetShown((cue or self.inCombat) and true or false)
  f.hudCue:ClearAllPoints()
  f.hudCue:SetPoint("TOPLEFT", (f.hudLeft or 64) + (cue and 16 or 0), f.hudTop or -10)
  f.hudCue:SetPoint("TOPRIGHT", f, "TOPRIGHT", f.hudCueRight or -56, f.hudTop or -10)
  -- The latest line follows the current turn: its partial reply, else the question.
  local text, c = "", T.text
  if last and last.pending then
    if last.text ~= "" then
      text = last.text
    else
      local q = self.msgs[#self.msgs - 1]
      text, c = q and q.who == "user" and ("You: " .. q.text) or "", T.label
    end
  else
    for i = #self.msgs, 1, -1 do
      local m = self.msgs[i]
      if m.who == "ai" and m.text ~= "" then text = m.text break end
    end
  end
  f.hudLine:SetText(text)
  ink(f.hudLine, c)
end

function P:ApplyCombatHUD()
  local f = self.f
  if not f or not self.collapsed then return end
  local fight = self.inCombat and true or false
  f.composer:SetShown(not fight)
  f.ask:SetShown(not fight)
  f.health:SetShown(fight)
  if fight then f.composer:ClearFocus() end
  self:UpdateHealth()
  self:RefreshHUD()
end

function P:LayoutHUD()
  local f = self.f
  local pb = f.portraitBtn
  local daylight = self.mode == "daylight"
  local top = daylight and -10 or -28
  local left = daylight and 66 or 64
  f.hudSpin:ClearAllPoints()
  f.hudSpin:SetPoint("TOPLEFT", left, top)
  -- Only TOP* anchors: a RIGHT anchor would also pin the vertical centre.
  f.hudLeft, f.hudTop = left, top
  f.hudCueRight = daylight and -56 or -96
  f.hudLine:ClearAllPoints()
  f.hudLine:SetPoint("TOPLEFT", left, top - 18)
  f.hudLine:SetPoint("TOPRIGHT", f, "TOPRIGHT", -12, top - 18)
  f.expand:ClearAllPoints()
  if daylight then f.expand:SetPoint("TOPRIGHT", -34, -12) else f.expand:SetPoint("TOPRIGHT", -26, -28) end
  f.composer:ClearAllPoints()
  f.composer:SetPoint("BOTTOMLEFT", left + (daylight and 0 or 6), daylight and 10 or 10)
  f.composer:SetPoint("BOTTOMRIGHT", f.ask, "BOTTOMLEFT", -6, 0)
  f.ask:ClearAllPoints()
  f.ask:SetPoint("BOTTOMRIGHT", daylight and -10 or -10, 8)
  -- In combat the health bar takes the composer's place.
  f.health:ClearAllPoints()
  f.health:SetPoint("BOTTOMLEFT", left + (daylight and 0 or 6), 16)
  f.health:SetPoint("BOTTOMRIGHT", -12, 16)
  if daylight then
    pb:ClearAllPoints()
    pb:SetPoint("TOPLEFT", 12, -12)
    pb:SetSize(44, 44)
  end
end

function P:LayoutFull()
  local f = self.f
  local daylight = self.mode == "daylight"
  f.ask:ClearAllPoints()
  f.ask:SetPoint("BOTTOMRIGHT", f.main, "BOTTOMRIGHT", -10, 10)
  f.composer:ClearAllPoints()
  f.composer:SetPoint("BOTTOMLEFT", f.main, "BOTTOMLEFT", daylight and 10 or 16, 10)
  f.composer:SetPoint("BOTTOMRIGHT", f.ask, "BOTTOMLEFT", -8, 0)
  if daylight then
    f.portraitBtn:ClearAllPoints()
    f.portraitBtn:SetPoint("TOPLEFT", 16, -8)
    f.portraitBtn:SetSize(40, 40)
  end
end

function P:Collapse()
  local f = self.f or self:Build()
  if self.collapsed then return end
  if not f:IsShown() then f:Show() end
  self.collapsed = true
  self.fullPoint = { f:GetPoint() }
  for _, r in ipairs(f.fullOnly) do r:Hide() end
  for _, r in ipairs(f.hudOnly) do r:Show() end
  self.quietEsc = true
  self.esc:Hide()
  self.quietEsc = nil
  f:SetFrameStrata("MEDIUM")
  f:ClearAllPoints()
  f:SetPoint("CENTER", self.hudAnchor, "CENTER")
  f:SetSize(W_HUD, H_HUD)
  self:LayoutHUD()
  self:RefreshHUD()
  self:ApplyCombatHUD()
  self:Wake(true)
end

function P:Expand(silent)
  local f = self.f or self:Build()
  local was = self.collapsed
  self.collapsed = false
  self:SetClickThrough(false)
  self.asleep = false
  if self.fades then self.fades[f] = nil end
  f:SetAlpha(1)
  for _, r in ipairs(f.hudOnly or {}) do r:Hide() end
  for _, r in ipairs(f.fullOnly or {}) do r:Show() end
  f.health:Hide()
  f.composer:Show()
  f.ask:Show()
  f:SetFrameStrata("DIALOG")
  f:SetSize(W_FULL, H_FULL)
  if was and self.fullPoint and self.fullPoint[1] then
    f:ClearAllPoints()
    f:SetPoint(unpack(self.fullPoint))
  end
  self:LayoutFull()
  if not silent then
    if not f:IsShown() then f:Show() end
    self.esc:Show()
    self:Layout()
  end
end

-- Click-through everywhere except the portrait.
function P:SetClickThrough(on)
  local f = self.f
  if not f then return end
  local saved = self.hudSaved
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
        for _, c in ipairs({ fr:GetChildren() }) do walk(c) end
      end
    end
    walk(f)
    f.composer:ClearFocus()
  else
    if not self.clickThrough then return end
    self.clickThrough = false
    for fr, was in pairs(saved) do fr:EnableMouse(was) end
    wipe(saved)
  end
end

function P:Wake(force)
  if not self.collapsed or not self.f then return end
  self.idleAt = GetTime() + IDLE_SECONDS
  if self.asleep or force then
    self.asleep = false
    self:SetClickThrough(false)
    T:Fade(self.f, 1)
  end
end

function P:Sleep()
  self.asleep = true
  self:SetClickThrough(true)
  T:Fade(self.f, IDLE_ALPHA)
end

-- Combat --------------------------------------------------------------------------

function P:SetCombat(on)
  self.inCombat = on
  if on then
    if self.f and self.f:IsShown() and not self.collapsed then
      self.combatCollapsed = true
      self:Collapse()
    end
    if self.f and self.collapsed then self:ApplyCombatHUD() self:Wake() end
  else
    self:ApplyCombatHUD()
    if self.combatCollapsed then
      self.combatCollapsed = false
      self:Expand()
    end
    self:PumpBubbles()
  end
end

-- Companion Bubble --------------------------------------------------------------

function P:BuildBubble()
  if self.bubble then return self.bubble end
  if not self.mode then self:ResolveMode() T:Refresh() end
  local b = CreateFrame("Button", "ForeverAICompanionProtoBubble", UIParent, BACKDROP)
  b:SetSize(300, 80)
  b:SetFrameStrata("HIGH")
  b:SetClampedToScreen(true)
  b:RegisterForClicks("LeftButtonUp", "RightButtonUp")
  if self.mode == "daylight" then
    self:DUI("Skin", b, { window = true, borderPx = 2 })
    b:HookScript("OnSizeChanged", function(s) P:DUI("Skin", s, { window = true, borderPx = 2 }) end)
    local line = b:CreateTexture(nil, "ARTWORK")
    line:SetHeight(self.api.LINE or 2)
    line:SetPoint("TOPLEFT", 6, -2)
    line:SetPoint("TOPRIGHT", -6, -2)
    self:DUI("PaintAccent", line, 0.7)
    b.used = "DaylightUI.API.Skin"
  else
    local tpl = self:HasTemplate("TooltipBackdropTemplate", "Frame") and "TooltipBackdropTemplate"
    if b.SetBackdrop then
      b:SetBackdrop({ bgFile = "Interface\\Tooltips\\UI-Tooltip-Background", edgeFile = TOOLTIP_EDGE, edgeSize = 16, insets = { left = 4, right = 4, top = 4, bottom = 4 } })
      b:SetBackdropColor(0.05, 0.04, 0.03, 0.92)
      b:SetBackdropBorderColor(1, 0.82, 0, 0.9)
    end
    b.used = "tooltip backdrop" .. (tpl and " (TooltipBackdropTemplate exists)" or "")
  end
  self.used.bubble = b.used
  b.portrait = T:Portrait(b, 40)
  b.portrait:SetPoint("TOPLEFT", 12, -12)
  b.portrait:EnableMouse(false)
  b.name = T:Text(b, "head", T.persona)
  b.name:SetPoint("TOPLEFT", b.portrait, "TOPRIGHT", 12, 0)
  b.text = T:Text(b, "body", T.text)
  b.text:SetPoint("TOPLEFT", b.name, "BOTTOMLEFT", 0, -4)
  b.text:SetWidth(220)
  b.text:SetWordWrap(true)
  b.badge = T:Text(b, "small", T.accent)
  b.badge:SetPoint("TOPRIGHT", -12, -12)
  b.where = T:Text(b, "tiny", T.off)
  b.where:SetPoint("BOTTOMRIGHT", -12, 8)
  b:SetScript("OnEnter", function() P.bubblePaused = GetTime() end)
  b:SetScript("OnLeave", function()
    if P.bubblePaused and P.bubbleUntil then P.bubbleUntil = P.bubbleUntil + (GetTime() - P.bubblePaused) end
    P.bubblePaused = nil
  end)
  b:SetScript("OnClick", function(_, button)
    P:DismissBubble()
    if button == "LeftButton" then P:Show() end
  end)
  b:Hide()
  self.bubble = b
  return b
end

function P:PlaceBubble(b)
  b:ClearAllPoints()
  local btn = ns.Button and ns.Button.frame
  if btn and btn:IsVisible() then
    local x = btn:GetCenter()
    if x and x > UIParent:GetWidth() / 2 then
      b:SetPoint("TOPRIGHT", btn, "BOTTOMLEFT", 4, 4)
    else
      b:SetPoint("TOPLEFT", btn, "BOTTOMRIGHT", -4, 4)
    end
    return "launcher"
  end
  if self.api then
    if self.dataSlot and self.dataSlot:IsVisible() then
      b:SetPoint("TOPRIGHT", self.dataSlot, "BOTTOMRIGHT", 0, -6)
      return "DataText slot"
    end
    local panel = self.api and self:DUI("GetFrame", "infopanel")
    if panel and panel:IsVisible() and panel:GetLeft() then
      local s = b:GetEffectiveScale()
      local ps = panel:GetEffectiveScale() / s
      local x, y = panel:GetLeft() * ps - 8, panel:GetTop() * ps
      local where = "left of InfoPanel"
      for _, key in ipairs({ "buffs", "debuffs" }) do
        local row = self:DUI("GetFrame", key)
        if row and row:IsVisible() and row:GetBottom() then
          local rs = row:GetEffectiveScale() / s
          if row:GetRight() * rs > x - b:GetWidth() and row:GetLeft() * rs < x then
            y = math.min(y, row:GetBottom() * rs - 8)
            where = "left of InfoPanel, below " .. key
          end
        end
      end
      b:SetPoint("TOPRIGHT", UIParent, "BOTTOMLEFT", x, y)
      return where
    end
  end
  b:SetPoint("TOP", UIParent, "TOP", 0, -110)
  return "top-centre"
end

function P:Bubble(text)
  table.insert(self.queue, text)
  self:PumpBubbles()
end

function P:PumpBubbles()
  if self.bubbleShowing then
    self:BadgeBubble()
    return
  end
  if #self.queue == 0 then return end
  if self.inCombat then
    say("bubble held for combat (%d queued)", #self.queue)
    return
  end
  -- The HUD is visible: route the tip into it instead of a bubble.
  if self.f and self.f:IsShown() and self.collapsed then
    local text = table.remove(self.queue, 1)
    self:AddMessage("ai", text)
    self:Wake()
    return self:PumpBubbles()
  end
  if self.f and self.f:IsShown() then
    local text = table.remove(self.queue, 1)
    self:AddMessage("ai", text)
    return self:PumpBubbles()
  end
  local text = table.remove(self.queue, 1)
  local b = self:BuildBubble()
  local p = self:Persona()
  self:SetPortrait(b.portrait.icon)
  b.name:SetText(p.name)
  b.text:SetText(text)
  b:SetHeight(math.max(64, b.text:GetStringHeight() + b.name:GetStringHeight() + 40))
  b.anchor = self:PlaceBubble(b)
  b.where:SetText("anchor: " .. b.anchor)
  self:BadgeBubble()
  b:SetAlpha(0)
  b:Show()
  T:Fade(b, 1)
  self.bubbleShowing = true
  self.bubbleUntil = GetTime() + math.min(20, 8 + #text / 60)
end

function P:BadgeBubble()
  if not self.bubble then return end
  self.bubble.badge:SetText(#self.queue > 0 and ("+" .. #self.queue) or "")
end

function P:DismissBubble()
  local b = self.bubble
  if not b or not self.bubbleShowing then return end
  self.bubbleShowing, self.bubbleUntil, self.bubblePaused = false, nil, nil
  b:Hide()
  C_Timer.After(0.4, function() P:PumpBubbles() end)
end

-- Tinker... menu ----------------------------------------------------------------

local TINKER = {
  { key = "companion", label = "Companion", values = { "Fizzi", "Rizzik" } },
  { key = "length", label = "Reply length", values = { "Brief", "Normal", "Thorough" } },
  { key = "whispers", label = "Thought whispers", values = { "On", "Off" } },
  { key = "retain", label = "Keep the work", values = { "Until next turn", "Always", "Never" } },
  { key = "look", label = "Look (reloads)", values = { "auto", "blizzard", "daylight" } },
  { key = "text", label = "Text size", values = { "Normal", "Large", "Small" } },
  { key = "hud", label = "Collapse to HUD" },
}

function P:TinkerValue(item)
  if item.key == "companion" then return self:Persona().name end
  if item.key == "look" then return self.want or "auto" end
  return self.prefs[item.key]
end

function P:Tinker(key)
  for _, item in ipairs(TINKER) do
    if item.key == key then
      if not item.values then return self:Collapse() end
      local cur, nextV = self:TinkerValue(item), item.values[1]
      for i, v in ipairs(item.values) do
        if v == cur then nextV = item.values[i % #item.values + 1] end
      end
      if key == "companion" then
        self.personaId = nextV:lower()
        self:RepaintPersona()
      elseif key == "look" then
        return self:Command("theme " .. nextV)
      else
        self.prefs[key] = nextV
        self:Layout(true)
      end
      say("%s: %s", item.label, nextV)
      return
    end
  end
end

function P:OpenTinker(owner)
  local keys, values = {}, {}
  for _, item in ipairs(TINKER) do
    table.insert(keys, item.key)
    local v = item.values and (": " .. tostring(self:TinkerValue(item))) or ""
    values[item.key] = item.label .. v
  end
  local pick = function(k) P:Tinker(k) end
  if self.mode == "daylight" and self.api and self.api.Menu then
    self.used.menu = "DaylightUI.API.Menu"
    self:DUI("Menu", owner, keys, values, nil, pick, 230)
    return
  end
  if MenuUtil and MenuUtil.CreateContextMenu then
    self.used.menu = "MenuUtil"
    local ok, err = pcall(MenuUtil.CreateContextMenu, owner, function(_, root)
      root:CreateTitle("Tinker...")
      for _, k in ipairs(keys) do root:CreateButton(values[k], function() pick(k) end) end
    end)
    if ok then return end
    self:Note("error", "MenuUtil.CreateContextMenu: " .. tostring(err))
  end
  if EasyMenu then
    self.used.menu = "EasyMenu"
    self.menuFrame = self.menuFrame or CreateFrame("Frame", "ForeverAICompanionProtoMenu", UIParent, "UIDropDownMenuTemplate")
    local list = { { text = "Tinker...", isTitle = true, notCheckable = true } }
    for _, k in ipairs(keys) do
      table.insert(list, { text = values[k], notCheckable = true, func = function() pick(k) end })
    end
    local ok, err = pcall(EasyMenu, list, self.menuFrame, owner, 0, 0, "MENU")
    if ok then return end
    self:Note("error", "EasyMenu: " .. tostring(err))
  end
  self:Note("fallback", "no menu API; Tinker... printed to chat")
  for _, k in ipairs(keys) do say("  %s", values[k]) end
end

function P:RepaintPersona()
  if not self.f then return end
  T:Refresh()
  local p = self:Persona()
  self:SetPortrait(self.f.portraitTex)
  if self.f.titleFS then self.f.titleFS:SetText(p.fullName or p.name) end
  self:UpdateSub()
  self:Layout(true)
end

-- Show / hide / commands ----------------------------------------------------------

function P:Show()
  local f = self.f or self:Build()
  if self.collapsed then
    f:Show()
    self:Wake(true)
    return
  end
  f:Show()
  self.esc:Show()
  if SOUNDKIT and self.mode ~= "daylight" then PlaySound(SOUNDKIT.IG_CHARACTER_INFO_OPEN) end
  self:Layout()
  db().open = true
end

function P:Hide()
  if not self.f then return end
  self.f:Hide()
  self.quietEsc = true
  self.esc:Hide()
  self.quietEsc = nil
  db().open = false
  if SOUNDKIT and self.mode ~= "daylight" then PlaySound(SOUNDKIT.IG_CHARACTER_INFO_CLOSE) end
  self:PumpBubbles()
end

function P:Toggle()
  if self.f and self.f:IsShown() then self:Hide() else self:Show() end
end

function P:State()
  say("mode=%s (asked %s)  DaylightUI.API=%s", tostring(self.mode), tostring(self.want),
    self.api and string.format("%d.%d", self.api.major, self.api.minor or 0) or "absent")
  local u = {}
  for k, v in pairs(self.used) do table.insert(u, k .. "=" .. tostring(v)) end
  table.sort(u)
  say("built with: %s", table.concat(u, ", "))
  say("collapsed=%s asleep=%s clickThrough=%s combat=%s queue=%d bubble=%s",
    tostring(self.collapsed), tostring(self.asleep), tostring(self.clickThrough), tostring(self.inCombat),
    #self.queue, self.bubble and self.bubble:IsShown() and self.bubble.anchor or "none")
  if #self.notes > 0 then say("notes: %s", table.concat(self.notes, " | ")) end
end

-- Tour: every surface, a Screenshot() after each, logged to SavedVariables.

function P:Tour(stop)
  if stop then self.touring = nil say("tour stopped") return end
  if self.touring then return say("tour already running") end
  local token = {}
  self.touring = token
  local d = db()
  d.shots = d.shots or {}
  local steps = {
    { "probe", function() P:Probe() end, 0.5, false },
    { "window", function() P:Hide() P:Build() P:Expand(true) P:ResetCanned() P:Show() end, 1.5 },
    { "window-turn-cue-whisper", function() P:PlayTurn() end, 1.4 },
    { "window-turn-streaming", nil, 3.9 },
    { "window-reply-drawer-closed", nil, 3.2 },
    { "window-drawer-open", function()
        local m = P.msgs[#P.msgs]
        if m then m.open = true P:Layout() end
      end, 0.8 },
    { "window-tinker-menu", function() P:OpenTinker(P.f.tinker) end, 0.8 },
    { "hud-awake", function()
        if CloseMenus then pcall(CloseMenus) end
        if CloseDropDownMenus then pcall(CloseDropDownMenus) end
        P:Collapse()
      end, 1.2 },
    { "hud-turn", function() P:PlayTurn(CANNED.hudAsk) end, 2.2 },
    { "hud-idle-faded", nil, 14.5 },
    { "window-before-combat", function() P:Expand() end, 1.0, false },
    { "combat-auto-collapse", function() P:SetCombat(true) end, 1.2 },
    { "bubble-queued", function()
        P:SetCombat(false)
        P:Hide()
        P:Bubble(CANNED.bubbles[1])
        P:Bubble(CANNED.bubbles[2])
      end, 1.2 },
    { "done", function()
        P:DismissBubble()
        wipe(P.queue)
        P:Hide()
        say("tour done (%s mode): %d screenshots logged in ns.db._proto.shots", P.mode, #d.shots)
        P.touring = nil
      end, 0, false },
  }
  local i = 0
  local function nextStep()
    if P.touring ~= token then return end
    i = i + 1
    local s = steps[i]
    if not s then return end
    if s[2] then s[2]() end
    if s[4] == false then
      C_Timer.After(s[3], nextStep)
      return
    end
    C_Timer.After(s[3], function()
      if P.touring ~= token then return end
      table.insert(d.shots, { label = s[1], mode = P.mode, at = date("%Y-%m-%d %H:%M:%S") })
      Screenshot()
      C_Timer.After(0.8, nextStep)
    end)
  end
  self:ResolveMode()
  say("tour starting in %s mode: hands off the mouse for ~50 s", tostring(self.mode))
  nextStep()
end

function P:Command(rest)
  rest = strtrim(rest or ""):lower()
  local word, arg = rest:match("^(%S*)%s*(.-)$")
  if word == "" then
    self:Toggle()
  elseif word == "theme" then
    if arg ~= "auto" and arg ~= "blizzard" and arg ~= "daylight" then
      return say("theme is %s; use /ai proto theme auto|blizzard|daylight", tostring(db().mode or "auto"))
    end
    db().mode = arg
    db().open = true
    say("Theme Mode %s saved; reloading.", arg)
    -- Must run inside the keypress/click: from a timer the client blocks it.
    ReloadUI()
  elseif word == "hud" then
    if self.collapsed then self:Expand() else self:Collapse() end
  elseif word == "turn" then
    self:PlayTurn()
  elseif word == "bubble" then
    local n = tonumber(arg) or 1
    for i = 1, n do self:Bubble(CANNED.bubbles[(i - 1) % #CANNED.bubbles + 1]) end
  elseif word == "combat" then
    self.simCombat = not self.simCombat
    self:SetCombat(self.simCombat)
    say("simulated combat %s", self.simCombat and "on" or "off")
  elseif word == "probe" then
    self:Probe()
  elseif word == "tour" then
    self:Tour(arg == "stop")
  elseif word == "state" then
    self:State()
  else
    say("/ai proto [theme auto|blizzard|daylight | hud | turn | bubble [n] | combat | probe | tour [stop] | state]")
  end
end

-- Driver: spinners, HUD idle fade, bubble timer, health bar, our own fades.

local driver = CreateFrame("Frame")
driver:RegisterEvent("PLAYER_LOGIN")
driver:RegisterEvent("PLAYER_REGEN_DISABLED")
driver:RegisterEvent("PLAYER_REGEN_ENABLED")
driver:RegisterEvent("ADDON_ACTION_BLOCKED")
driver:RegisterEvent("ADDON_ACTION_FORBIDDEN")
driver:RegisterUnitEvent("UNIT_HEALTH", "player")
driver:RegisterUnitEvent("UNIT_MAXHEALTH", "player")
driver:SetScript("OnEvent", function(_, event, arg1, arg2)
  if event == "ADDON_ACTION_BLOCKED" or event == "ADDON_ACTION_FORBIDDEN" then
    if arg1 == ADDON then P:Note("blocked", tostring(arg2) .. " (" .. event .. ")") end
  elseif event == "PLAYER_LOGIN" then
    P:ResolveMode()
    if P.mode == "daylight" and P.me and P.me.AddDataText then
      P:Me("AddDataText", "proto", {
        label = "Companion",
        text = function() return "Companion", (P:Persona().name .. (#P.queue > 0 and (" +" .. #P.queue) or "")) end,
        tooltip = function(tip)
          if tip.Line then tip.Line("Queued tips", #P.queue) end
          if tip.Hint then tip.Hint("Click: open the prototype window") end
        end,
        click = function(_, slot) P.dataSlot = slot P:Toggle() end,
      })
      P.used.datatext = "me.AddDataText"
    end
    if db().open then C_Timer.After(1, function() P:Show() end) end
    say("loaded in %s mode (asked %s). /ai proto or /aiproto", P.mode, P.want)
  elseif event == "PLAYER_REGEN_DISABLED" then
    if not P.simCombat then P:SetCombat(true) end
  elseif event == "PLAYER_REGEN_ENABLED" then
    if not P.simCombat then P:SetCombat(false) end
  elseif event == "UNIT_HEALTH" or event == "UNIT_MAXHEALTH" then
    P:UpdateHealth()
  end
end)

-- In combat UnitHealth/UnitHealthMax are secret values: no arithmetic or
-- comparisons allowed, but a StatusBar takes them as they are.
function P:UpdateHealth()
  local f = self.f
  if not (f and f.health and f.health:IsShown()) then return end
  f.health:SetMinMaxValues(0, UnitHealthMax("player"))
  f.health:SetValue(UnitHealth("player"))
end

local spin = 0
local function tick(_, elapsed)
  spin = (spin - elapsed * 3) % (math.pi * 2)
  for t in pairs(P.spinners) do
    if t:IsVisible() and t.SetRotation then t:SetRotation(spin) end
  end
  local now = GetTime()
  if P.fades then
    for region, fd in pairs(P.fades) do
      local k = math.min(1, (now - fd.t0) / fd.dur)
      region:SetAlpha(fd.from + (fd.to - fd.from) * k)
      if k >= 1 then P.fades[region] = nil end
    end
  end
  local f = P.f
  if f and P.collapsed and f:IsShown() then
    if f.portraitBtn:IsMouseOver() then
      P:Wake()
    elseif not P.asleep then
      if f:IsMouseOver() or f.composer:HasFocus() or P.turn then
        P.idleAt = now + IDLE_SECONDS
      elseif P.idleAt and now > P.idleAt then
        P:Sleep()
      end
    end
  end
  if P.bubbleShowing and not P.bubblePaused and P.bubbleUntil and now > P.bubbleUntil then
    P:DismissBubble()
  end
  if P.bubbleShowing and P.inCombat then
    -- A tip already on screen when a fight starts goes back to the queue.
    local b = P.bubble
    table.insert(P.queue, 1, b.text:GetText())
    P.bubbleShowing = false
    b:Hide()
  end
end

-- One error stops the driver instead of firing every frame.
driver:SetScript("OnUpdate", function(self, elapsed)
  local ok, err = pcall(tick, self, elapsed)
  if not ok then
    self:SetScript("OnUpdate", nil)
    P:Note("error", "driver stopped: " .. tostring(err))
  end
end)

SLASH_FAINPROTO1 = "/aiproto"
SlashCmdList.FAINPROTO = function(msg) P:Command(msg) end
