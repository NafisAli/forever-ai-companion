-- Single dual-theme seam (ADR-0010, ADR-0012).
-- Resolves Theme Mode once per session ("auto" -> daylight if DaylightUI.API
-- major == 1 is loaded, else blizzard; "blizzard" forces native client chrome;
-- "daylight" uses DaylightUI.API alone when major == 1, falling back to blizzard
-- when absent or incompatible). Mode changes save immediately and prompt a
-- hardware-event /reload (never calling ReloadUI from C_Timer.After).
local ADDON, ns = ...
local ADDON_FOLDER = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"
local L = ns.L

local Theme = {}
ns.Theme = Theme

Theme.MODES = { auto = true, blizzard = true, daylight = true }
Theme.MODE_ORDER = { "auto", "blizzard", "daylight" }
Theme.MASK = "Interface\\CharacterFrame\\TempPortraitAlphaMask"
Theme.WHITE = "Interface\\Buttons\\WHITE8X8"
Theme.TOOLTIP_EDGE = "Interface\\Tooltips\\UI-Tooltip-Border"
Theme.DIALOG_BORDER = "Interface\\DialogFrame\\UI-DialogBox-Gold-Border"
Theme.DIALOG_BORDER_ALT = "Interface\\DialogFrame\\UI-DialogBox-Border"
Theme.ROCK = "Interface\\FrameGeneral\\UI-Background-Rock"
Theme.ROW_HIGHLIGHT = "Interface\\QuestFrame\\UI-QuestLogTitleHighlight"
Theme.GRIP_ART = "Interface\\ChatFrame\\UI-ChatIM-SizeGrabber"

local BACKDROP = BackdropTemplateMixin and "BackdropTemplate" or nil
local FONT_MIN, FONT_MAX, FONT_DEFAULT = 10, 20, 13

Theme.tokens = {}
Theme.T = Theme.tokens
Theme.listeners = {}
Theme.spinners = setmetatable({}, { __mode = "k" })
Theme.fades = setmetatable({}, { __mode = "k" })
Theme.tplCache = {}
Theme.fonts = {}
Theme.used = {}
Theme.escStack = {}
Theme.escRearmGen = 0

-- Unified Escape stack (ADR-0010): one UISpecialFrames stand-in frame owns
-- LIFO Escape dismissal across dialogs, popovers, fallbackMenu, and the
-- expanded Companion Window (Compact HUD never enters the stack).
local function hasSpecialFrame(name)
  if type(UISpecialFrames) ~= "table" then return false end
  for _, n in ipairs(UISpecialFrames) do
    if n == name then return true end
  end
  return false
end

local function isUiParentHidden()
  return UIParent and UIParent.IsShown and UIParent:IsShown() == false
end

local function hasEscEntry(stack, frame)
  for _, entry in ipairs(stack) do
    if entry.frame == frame then return true end
  end
  return false
end

function Theme:EnsureEscStandIn()
  if self.escStandIn then return self.escStandIn end
  local esc = CreateFrame("Frame", "ForeverAICompanionEscStandIn", UIParent)
  esc:SetSize(1, 1)
  esc:SetPoint("CENTER")
  if esc.EnableMouse then esc:EnableMouse(false) end
  esc:SetScript("OnHide", function()
    if Theme.escQuiet then return end
    if isUiParentHidden() then return end
    Theme:DismissTop()
  end)
  self.escStandIn = esc
  self.escQuiet = true
  esc:Hide()
  self.escQuiet = nil
  if type(UISpecialFrames) == "table" and not hasSpecialFrame("ForeverAICompanionEscStandIn") then
    table.insert(UISpecialFrames, "ForeverAICompanionEscStandIn")
  end
  return esc
end

local function pruneEscStack(stack)
  for i = #stack, 1, -1 do
    local entry = stack[i]
    local fr = entry and entry.frame
    local open = fr and fr.IsShown and fr:IsShown()
    if open and type(entry.isOpen) == "function" then
      open = entry.isOpen(fr)
    end
    if not open then
      table.remove(stack, i)
    end
  end
  return stack
end

local function removeEscEntry(stack, frame)
  for i = #stack, 1, -1 do
    if stack[i].frame == frame then
      table.remove(stack, i)
    end
  end
end

function Theme:SyncEscStandIn(defer)
  local esc = self:EnsureEscStandIn()
  pruneEscStack(self.escStack)
  if #self.escStack > 0 then
    if defer and C_Timer and C_Timer.After then
      self.escRearmGen = (self.escRearmGen or 0) + 1
      local gen = self.escRearmGen
      C_Timer.After(0, function()
        if Theme.escRearmGen ~= gen then return end
        pruneEscStack(Theme.escStack)
        if #Theme.escStack > 0 and Theme.escStandIn and not Theme.escStandIn:IsShown() then
          Theme.escStandIn:Show()
        end
      end)
    elseif not esc:IsShown() then
      esc:Show()
    end
  else
    self.escRearmGen = (self.escRearmGen or 0) + 1
    if esc:IsShown() then
      self.escQuiet = true
      esc:Hide()
      self.escQuiet = nil
    end
  end
end

function Theme:PushDismissible(frame, opts)
  if type(frame) ~= "table" then return end
  self:EnsureEscStandIn()
  local savedOpts = rawget(frame, "_escOpts")
  local meta = opts or (type(savedOpts) == "table" and savedOpts) or {}
  removeEscEntry(self.escStack, frame)
  local entry = {
    frame = frame,
    transient = meta.transient == true,
    isBase = meta.isBase == true,
    onDismiss = meta.onDismiss,
    isOpen = meta.isOpen,
  }
  if entry.isBase then
    table.insert(self.escStack, 1, entry)
  else
    self.escStack[#self.escStack + 1] = entry
    if meta.raise ~= false and type(frame.Raise) == "function" then
      pcall(frame.Raise, frame)
    end
  end
  if not self.escDismissing then
    self:SyncEscStandIn(false)
  end
end

function Theme:RemoveDismissible(frame)
  if type(frame) ~= "table" then return end
  removeEscEntry(self.escStack, frame)
  if not self.escDismissing and self.escStandIn then
    self:SyncEscStandIn(false)
  end
end

function Theme:RegisterDismissible(frame, opts)
  if type(frame) ~= "table" then return frame end
  self:EnsureEscStandIn()
  frame._escOpts = opts or {}
  if rawget(frame, "_escHooked") ~= true then
    frame._escHooked = true
    frame:HookScript("OnShow", function(s)
      if not hasEscEntry(Theme.escStack, s) then
        Theme:PushDismissible(s, rawget(s, "_escOpts"))
      end
    end)
    frame:HookScript("OnHide", function(s)
      if isUiParentHidden() then return end
      Theme:RemoveDismissible(s)
    end)
  end
  if frame.IsShown and frame:IsShown() then
    self:PushDismissible(frame, rawget(frame, "_escOpts"))
  end
  return frame
end

function Theme:ShowDismissible(frame)
  if type(frame) ~= "table" then return end
  if frame.IsShown and frame:IsShown() then
    self:PushDismissible(frame, rawget(frame, "_escOpts"))
  else
    frame:Show()
  end
end

function Theme:DismissTop()
  pruneEscStack(self.escStack)
  local top = table.remove(self.escStack)
  if not top then
    self:SyncEscStandIn(false)
    return false
  end
  self.escDismissing = true
  if type(top.onDismiss) == "function" then
    pcall(top.onDismiss, top.frame)
  elseif top.frame and top.frame.Hide then
    pcall(top.frame.Hide, top.frame)
  end
  self.escDismissing = nil
  self:SyncEscStandIn(true)
  return true
end

function Theme:CloseTransientPopovers()
  local toClose = {}
  for _, entry in ipairs(self.escStack) do
    if entry.transient and entry.frame and entry.frame.IsShown and entry.frame:IsShown() then
      toClose[#toClose + 1] = entry.frame
    end
  end
  for _, fr in ipairs(toClose) do
    fr:Hide()
  end
end

local function fileExists(path)
  if not GetFileIDFromPath then return true end
  local ok, id = pcall(GetFileIDFromPath, path)
  return ok and id ~= nil
end

local function uiSettings()
  if not ns.db then return {} end
  ns.db.ui = ns.db.ui or {}
  if ns.db.ui.theme == nil then ns.db.ui.theme = "auto" end
  if ns.db.ui.fontSize == nil then ns.db.ui.fontSize = FONT_DEFAULT end
  return ns.db.ui
end

function Theme.CopyColor(c, alphaOverride)
  if type(c) ~= "table" then return { 1, 1, 1, alphaOverride or 1 } end
  return { c[1] or 1, c[2] or 1, c[3] or 1, alphaOverride or c[4] or 1 }
end

function Theme.PaintColor(tex, c, alphaOverride)
  if type(tex) ~= "table" or type(c) ~= "table" then return end
  if type(tex.SetColorTexture) == "function" then
    tex:SetColorTexture(c[1] or 1, c[2] or 1, c[3] or 1, alphaOverride or c[4] or 1)
  end
end

function Theme.Ink(fs, c)
  if type(fs) == "table" and type(c) == "table" and type(fs.SetTextColor) == "function" then
    fs:SetTextColor(c[1] or 1, c[2] or 1, c[3] or 1, c[4] or 1)
  end
end

function Theme.MaskCircle(owner, tex)
  if type(owner) ~= "table" or type(tex) ~= "table" then return nil end
  if not (owner.CreateMaskTexture and tex.AddMaskTexture) then return nil end
  local mask = owner:CreateMaskTexture()
  if not mask then return nil end
  mask:SetTexture(Theme.MASK, "CLAMPTOBLACKADDITIVE", "CLAMPTOBLACKADDITIVE")
  mask:SetAllPoints(tex)
  tex:AddMaskTexture(mask)
  return mask
end

function Theme.Outline(frame, c)
  frame.themeEdges = type(frame.themeEdges) == "table" and frame.themeEdges or {}
  for i = 1, 4 do
    local t = frame.themeEdges[i] or frame:CreateTexture(nil, "BORDER")
    frame.themeEdges[i] = t
    Theme.PaintColor(t, c)
    t:ClearAllPoints()
  end
  local e = frame.themeEdges
  e[1]:SetPoint("TOPLEFT"); e[1]:SetPoint("TOPRIGHT"); e[1]:SetHeight(1)
  e[2]:SetPoint("BOTTOMLEFT"); e[2]:SetPoint("BOTTOMRIGHT"); e[2]:SetHeight(1)
  e[3]:SetPoint("TOPLEFT"); e[3]:SetPoint("BOTTOMLEFT"); e[3]:SetWidth(1)
  e[4]:SetPoint("TOPRIGHT"); e[4]:SetPoint("BOTTOMRIGHT"); e[4]:SetWidth(1)
end

-- DaylightUI detection & semver guard ----------------------------------------

function Theme:DetectDaylightAPI()
  local isLoaded = (C_AddOns and C_AddOns.IsAddOnLoaded) or IsAddOnLoaded
  if type(isLoaded) == "function" then
    local ok, loaded = pcall(isLoaded, "DaylightUI")
    if ok and loaded == false then return nil end
  end
  local dui = _G.DaylightUI
  local api = type(dui) == "table" and dui.API or nil
  if type(api) ~= "table" or api.major ~= 1 then return nil end
  return api
end

function Theme:CallAPI(name, ...)
  local fn = self.api and self.api[name]
  if type(fn) ~= "function" then return nil end
  local ok, a, b, c, d = pcall(fn, ...)
  if not ok then return nil end
  return a, b, c, d
end

function Theme:CallMe(name, ...)
  local fn = self.me and self.me[name]
  if type(fn) ~= "function" then return nil end
  local ok, a, b, c = pcall(fn, ...)
  if not ok then return nil end
  return a, b, c
end

function Theme:WantMode()
  local s = ns.db and ns.db.ui
  local want = type(s) == "table" and s.theme or "auto"
  if type(want) == "string" and self.MODES[want] then return want end
  return "auto"
end

function Theme:EffectiveFor(want)
  if want == "blizzard" then return "blizzard" end
  if self.hasDaylight then return "daylight" end
  return "blizzard"
end

function Theme:HasDaylight()
  if not self.initialized then self:Init() end
  return self.hasDaylight == true
end

function Theme:IsDaylight()
  if not self.initialized then self:Init() end
  return self.mode == "daylight"
end

function Theme:NeedsReload()
  return self.reloadNeeded == true
end

function Theme:ProtectFonts()
  if self.mode ~= "blizzard" or not self.hasDaylight or not self.me then return false end
  if type(self.me.OwnFonts) ~= "function" then return false end
  self:CallMe("OwnFonts",
    "ForeverAICompanionFontBody",
    "ForeverAICompanionFontSmall",
    "ForeverAICompanionFontTitle",
    "ForeverAICompanionFontWhisper"
  )
  self.used.ownFonts = true
  return true
end

function Theme:FontSize()
  local s = ns.db and ns.db.ui
  local n = tonumber(s and s.fontSize) or FONT_DEFAULT
  return math.max(FONT_MIN, math.min(FONT_MAX, math.floor(n + 0.5)))
end

function Theme:SetFontSize(size)
  local s = uiSettings()
  local clamped = math.max(FONT_MIN, math.min(FONT_MAX, math.floor((tonumber(size) or FONT_DEFAULT) + 0.5)))
  s.fontSize = clamped
  self:EnsureFonts(clamped)
  self:EmitRefresh()
  return clamped
end

function Theme:EnsureFonts(sizeOverride)
  local size = sizeOverride or self:FontSize()
  local duiFont = (self.mode == "daylight") and self:CallAPI("Font") or nil

  local function buildFont(name, baseObj, delta, overrideFile)
    local f = self.fonts[name]
    if not f and CreateFont then
      f = CreateFont("ForeverAICompanionFont" .. name)
      if baseObj and f.CopyFontObject then pcall(f.CopyFontObject, f, baseObj) end
      self.fonts[name] = f
    end
    if not f then return nil end
    local file, flags
    if overrideFile then
      file, flags = overrideFile, ""
    elseif baseObj and baseObj.GetFont then
      file, _, flags = baseObj:GetFont()
    end
    if file and f.SetFont then
      pcall(f.SetFont, f, file, math.max(8, size + delta), flags or "")
    end
    return f
  end

  buildFont("Body", GameFontHighlight, 0, duiFont)
  buildFont("Small", GameFontHighlightSmall, -2, duiFont)
  buildFont("Title", GameFontNormalLarge, 3, duiFont)
  buildFont("Whisper", GameFontHighlightSmall, -2, duiFont)
  if self.mode == "blizzard" and self.hasDaylight then
    self:ProtectFonts()
  end
  return self.fonts
end

function Theme:RefreshTokens()
  local p = ns.Personas and ns.Personas:Current()
  local pc = (p and p.colors) or {}
  local t = self.tokens

  -- Persona colors are reserved strictly for identity touches (rim, spinner, AI stripe).
  t.persona = self.CopyColor(pc.accent or { 0.25, 0.80, 0.95, 1 })
  t.personaUser = self.CopyColor(pc.user or { 0.09, 0.27, 0.34, 0.95 })
  t.personaRing = self.CopyColor(pc.ring or t.persona)

  if self.mode == "daylight" then
    local inkT = self:CallAPI("Colors") or {}
    local ar, ag, ab = self:CallAPI("Accent")
    local cc = self:CallAPI("CardColors") or {}
    t.mode = "daylight"
    t.title = self.CopyColor(inkT.VALUE or { 1, 1, 1 })
    t.text = self.CopyColor(inkT.TEXT or { 0.949, 0.933, 0.902 })
    t.label = self.CopyColor(inkT.LABEL or { 0.76, 0.71, 0.62 })
    t.off = self.CopyColor(inkT.OFF or { 0.55, 0.51, 0.45 })
    t.accent = { ar or 1, ag or 0.82, ab or 0, 1 }
    t.ok = self.CopyColor(inkT.GOOD or { 0.55, 0.85, 0.55, 1 })
    t.warn = self.CopyColor(inkT.WARN or { 0.95, 0.72, 0.32, 1 })
    t.bad = self.CopyColor(inkT.BAD or { 0.93, 0.36, 0.30, 1 })
    t.card = self.CopyColor(cc.card or { 0.106, 0.106, 0.122, 1 })
    t.cardEdge = self.CopyColor(cc.cardEdge or { 0.165, 0.165, 0.188, 1 })
    t.side = self.CopyColor(cc.sidebar or { 0.063, 0.063, 0.071, 1 })
    t.stage = self.CopyColor(cc.stage or { 0.055, 0.055, 0.063, 1 })
    t.control = self.CopyColor(cc.control or { 0.133, 0.133, 0.153, 1 })
    t.line = self.CopyColor(cc.line or { 1, 1, 1, 0.06 })
    t.errorCard = { 0.22, 0.08, 0.08, 0.95 }
    t.errorEdge = { t.bad[1], t.bad[2], t.bad[3], 0.85 }
    t.cancelledCard = { t.card[1], t.card[2], t.card[3], 0.9 }
    t.animate = (self:CallAPI("MotionOn") == true)
    t.richBoldHex = "ffd200"
    t.richHeadingHex = "ffd200"
    t.richWayHex = "ffff00"
    t.richQuestHex = "ffff00"
    t.richActionHex = "7fb4e6"
    t.richMacroBodyHex = "c8d8e8"
  else
    t.mode = "blizzard"
    t.title = { 1, 0.82, 0, 1 }
    t.text = { 1, 1, 1, 1 }
    t.label = { 0.82, 0.80, 0.75, 1 }
    t.off = { 0.55, 0.55, 0.55, 1 }
    t.accent = { 1, 0.82, 0, 1 }
    t.ok = { 0.25, 0.95, 0.30, 1 }
    t.warn = { 1.00, 0.75, 0.20, 1 }
    t.bad = { 0.95, 0.30, 0.25, 1 }
    t.card = { 0.04, 0.04, 0.04, 0.72 }
    t.cardEdge = { 0.45, 0.40, 0.33, 0.90 }
    t.side = { 0, 0, 0, 0.38 }
    t.stage = { 0, 0, 0, 0.38 }
    t.control = { 0.12, 0.10, 0.08, 0.85 }
    t.line = { 0.78, 0.64, 0.38, 0.35 }
    t.errorCard = { 0.28, 0.06, 0.05, 0.92 }
    t.errorEdge = { 0.80, 0.30, 0.25, 0.90 }
    t.cancelledCard = { 0.05, 0.05, 0.05, 0.65 }
    t.animate = false
    t.richBoldHex = "ffd200"
    t.richHeadingHex = "ffd200"
    t.richWayHex = "ffff00"
    t.richQuestHex = "ffff00"
    t.richActionHex = "ffd200"
    t.richMacroBodyHex = "d8d4c8"
  end
  return t
end

function Theme:OnRefresh(fn)
  if type(fn) ~= "function" then return end
  self.listeners[#self.listeners + 1] = fn
end

function Theme:EmitRefresh()
  for _, fn in ipairs(self.listeners) do
    pcall(fn, self)
  end
end

function Theme:Init(force)
  if self.initialized and not force then return self.mode end
  self.initialized = true
  self.want = self:WantMode()
  self.api = self:DetectDaylightAPI()
  self.hasDaylight = self.api ~= nil
  self.me = self.api and self:CallAPI("For", ADDON_FOLDER) or nil
  self.mode = self:EffectiveFor(self.want)
  self.reloadNeeded = false

  self:EnsureFonts()
  self:RefreshTokens()

  if self.mode == "blizzard" and self.hasDaylight then
    self:ProtectFonts()
  elseif self.mode == "daylight" and self.me and type(self.me.On) == "function" and not self.styleHooked then
    self.styleHooked = true
    self:CallMe("On", "StyleChanged", function()
      Theme:EnsureFonts()
      Theme:RefreshTokens()
      Theme:EmitRefresh()
    end)
  end
  return self.mode
end

function Theme:SetWantMode(mode)
  if not self.initialized then self:Init() end
  if not self.MODES[mode] then return self:WantMode(), false end
  local s = uiSettings()
  s.theme = mode
  self.want = mode
  self.reloadNeeded = (self:EffectiveFor(mode) ~= self.mode)
  self:EmitRefresh()
  return mode, self.reloadNeeded
end

function Theme:ModeLabel(mode)
  if mode == "daylight" then return L.THEME_DAYLIGHT end
  if mode == "blizzard" then return L.THEME_BLIZZARD end
  return L.THEME_AUTO
end

-- Reload buttons. WoW Forever 1.60.1 refuses ReloadUI() from addon code, even
-- straight inside a click ("Interface action failed because of an AddOn", #45);
-- a click on a secure macro button running /reload is allowed (as DaylightUI's
-- installer does). One shared, invisible SecureActionButton is laid over the
-- reload button that is showing, out of combat only. It is parented to UIParent
-- and un-anchored when combat starts, so none of our frames become protected
-- (the window must stay free to collapse in combat). Without it (combat, or no
-- secure template) the visible button's own click just says to type /reload.
local reloadOverlay, reloadWanted

local function reloadOverlayFrame()
  if reloadOverlay then return reloadOverlay end
  if InCombatLockdown and InCombatLockdown() then return nil end
  local ok, b = pcall(CreateFrame, "Button", "ForeverAICompanionSecureReload", UIParent, "SecureActionButtonTemplate")
  if not ok or type(b) ~= "table" then return nil end
  b:SetAttribute("type", "macro")
  b:SetAttribute("macrotext", "/reload")
  if b.RegisterForClicks then b:RegisterForClicks("AnyUp", "AnyDown") end
  -- Draws nothing: the button under it shows through and gets its hover.
  local function pass(script)
    return function(self)
      local over = self.over
      local fn = over and over.GetScript and over:GetScript(script)
      if fn then pcall(fn, over) end
    end
  end
  b:SetScript("OnEnter", pass("OnEnter"))
  b:SetScript("OnLeave", pass("OnLeave"))
  b:Hide()
  local ev = CreateFrame("Frame")
  ev:RegisterEvent("PLAYER_REGEN_DISABLED")
  ev:RegisterEvent("PLAYER_REGEN_ENABLED")
  ev:SetScript("OnEvent", function(_, event)
    if event == "PLAYER_REGEN_DISABLED" then
      -- Still allowed in this event: drop the overlay before the lockdown starts.
      b:Hide()
      b:ClearAllPoints()
      b.over = nil
    elseif reloadWanted and reloadWanted:IsVisible() then
      Theme:PlaceReload(reloadWanted)
    end
  end)
  reloadOverlay = b
  return b
end

function Theme:PlaceReload(btn)
  reloadWanted = btn
  local o = reloadOverlayFrame()
  if not o or (InCombatLockdown and InCombatLockdown()) then return false end
  o.over = btn
  o:ClearAllPoints()
  o:SetAllPoints(btn)
  if o.SetFrameStrata and btn.GetFrameStrata then o:SetFrameStrata(btn:GetFrameStrata()) end
  if o.SetFrameLevel and btn.GetFrameLevel then o:SetFrameLevel((btn:GetFrameLevel() or 1) + 10) end
  o:Show()
  return true
end

function Theme:ReleaseReload(btn)
  if reloadWanted == btn then reloadWanted = nil end
  local o = reloadOverlay
  if not o or o.over ~= btn or (InCombatLockdown and InCombatLockdown()) then return end
  o:Hide()
  o:ClearAllPoints()
  o.over = nil
end

-- Makes `btn` a reload button. `container`: a frame whose showing/hiding
-- should place/release it too (OnShow/OnHide of a child can't be relied on).
function Theme:WireReload(btn, container)
  btn:SetScript("OnClick", function()
    local fight = InCombatLockdown and InCombatLockdown()
    if print then print("|cffffd100Forever AI Companion:|r " .. (fight and L.THEME_RELOAD_COMBAT or L.THEME_RELOAD_TYPE)) end
  end)
  local function place() if btn:IsVisible() then Theme:PlaceReload(btn) end end
  local function release() Theme:ReleaseReload(btn) end
  btn:HookScript("OnShow", place)
  btn:HookScript("OnHide", release)
  if container then
    container:HookScript("OnShow", place)
    container:HookScript("OnHide", release)
  end
  return btn
end

function Theme:PromptReload(targetMode)
  if not self.initialized then self:Init() end
  if not self.reloadPrompt then
    local p = CreateFrame("Frame", "ForeverAICompanionReloadPrompt", UIParent, BACKDROP)
    p:SetSize(330, 126)
    p:SetPoint("CENTER", 0, 100)
    p:SetFrameStrata("FULLSCREEN_DIALOG")
    p:SetClampedToScreen(true)
    p:EnableMouse(true)
    if self.mode == "daylight" then
      self:CallAPI("Skin", p, { window = true, borderPx = 2 })
      local line = p:CreateTexture(nil, "ARTWORK")
      line:SetHeight((self.api and self.api.LINE) or 2)
      line:SetPoint("TOPLEFT", 6, -2)
      line:SetPoint("TOPRIGHT", -6, -2)
      self:CallAPI("PaintAccent", line, 0.7)
    else
      local bg = p:CreateTexture(nil, "BACKGROUND", nil, -8)
      bg:SetPoint("TOPLEFT", 4, -4)
      bg:SetPoint("BOTTOMRIGHT", -4, 4)
      bg:SetColorTexture(0.05, 0.04, 0.03, 0.96)
      if p.SetBackdrop then
        p:SetBackdrop({ edgeFile = self.TOOLTIP_EDGE, edgeSize = 16, insets = { left = 4, right = 4, top = 4, bottom = 4 } })
        p:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.95)
      end
    end

    local title = self:CreateText(p, "head", self.tokens.title)
    title:SetPoint("TOPLEFT", 16, -14)
    title:SetPoint("TOPRIGHT", -16, -14)
    title:SetText(L.THEME_RELOAD_TITLE)

    local body = self:CreateText(p, "body", self.tokens.text)
    body:SetPoint("TOPLEFT", title, "BOTTOMLEFT", 0, -8)
    body:SetPoint("TOPRIGHT", -16, -38)
    body:SetWordWrap(true)
    p.body = body

    local reloadBtn = self:CreateButton(p, L.THEME_RELOAD_BTN, 110, 24, true)
    reloadBtn:SetPoint("BOTTOMRIGHT", -16, 14)
    self:WireReload(reloadBtn, p)

    local laterBtn = self:CreateButton(p, L.THEME_RELOAD_LATER, 86, 24, false)
    laterBtn:SetPoint("RIGHT", reloadBtn, "LEFT", -8, 0)
    laterBtn:SetScript("OnClick", function() p:Hide() end)

    p.reloadBtn = reloadBtn
    p.laterBtn = laterBtn
    p:Hide()
    self.reloadPrompt = p
  end
  local f = self.reloadPrompt
  local label = self:ModeLabel(targetMode or self:WantMode())
  f.body:SetText(string.format(L.THEME_RELOAD_TEXT, label))
  f:Show()
  return f
end

-- Template probing -------------------------------------------------------------

function Theme:HasTemplate(name, kind, marker)
  local cached = self.tplCache[name]
  if cached ~= nil then return cached end
  local yes
  if C_XMLUtil and C_XMLUtil.GetTemplateInfo then
    local ok, info = pcall(C_XMLUtil.GetTemplateInfo, name)
    if ok then yes = info ~= nil end
  end
  if yes == nil then
    local ok, f = pcall(CreateFrame, kind or "Frame", nil, UIParent, name)
    if ok and f then
      f:Hide()
      if marker == nil then
        yes = true
      elseif marker == "SetBackdrop" then
        yes = type(f[marker]) == "function"
      else
        yes = type(f[marker]) == "table"
      end
    else
      yes = false
    end
  end
  self.tplCache[name] = yes
  return yes
end

-- Widget factories -------------------------------------------------------------

local BLIZZ_FONT = {
  title = "GameFontNormalLarge",
  head = "GameFontNormal",
  body = "GameFontHighlight",
  small = "GameFontHighlightSmall",
  tiny = "GameFontDisableSmall",
}

function Theme:CreateText(parent, role, c)
  if not self.initialized then self:Init() end
  local fs
  if self.mode == "daylight" then
    fs = self:CallAPI("Text", parent, role or "body")
  end
  if not fs then
    fs = parent:CreateFontString(nil, "OVERLAY", BLIZZ_FONT[role] or "GameFontHighlight")
  end
  if fs.SetJustifyH then fs:SetJustifyH("LEFT") end
  if c then self.Ink(fs, c) end
  return fs
end

function Theme:CreateButton(parent, label, w, h, primary)
  if not self.initialized then self:Init() end
  local b
  if self.mode == "daylight" then
    b = self:CallAPI("Button", parent, label, h or 24)
    if b and primary then self:CallAPI("MainButton", b, true) end
  end
  if not b then
    b = CreateFrame("Button", nil, parent, self:HasTemplate("UIPanelButtonTemplate", "Button", "Left") and "UIPanelButtonTemplate" or nil)
    if b.SetText then b:SetText(label) end
  end
  if w and h and b.SetSize then b:SetSize(w, h) end
  return b
end

-- Changes a CreateButton label. A DaylightUI button draws its label in its own
-- FontString (b.text), so the frame's SetText would change nothing on screen.
function Theme:SetButtonText(b, text)
  if not b then return end
  if type(b.text) == "table" and b.text.SetText then
    b.text:SetText(text)
  elseif b.SetText then
    b:SetText(text)
  end
end

function Theme:CreateCloseButton(parent, onClick)
  if not self.initialized then self:Init() end
  local b
  if self.mode == "daylight" then
    b = self:CallAPI("Close", parent, onClick)
  end
  if not b then
    b = CreateFrame("Button", nil, parent, self:HasTemplate("UIPanelCloseButton", "Button", nil) and "UIPanelCloseButton" or nil)
    if onClick then b:SetScript("OnClick", onClick) end
  end
  return b
end

-- kind: "gear" | "collapse" | "expand" | "chats"
function Theme:CreateToolButton(parent, kind, tip, onClick)
  if not self.initialized then self:Init() end
  if self.mode == "daylight" and (kind == "gear" or kind == "collapse" or kind == "expand") then
    local file = kind == "gear" and "gear-small.png" or "ui-chevron.png"
    local b = self:CallAPI("IconButton", parent, file, tip, onClick, 22)
    if b then
      if kind ~= "gear" and b.icon and b.icon.SetRotation then
        pcall(b.icon.SetRotation, b.icon, kind == "collapse" and 0 or math.pi)
      end
      return b
    end
  end
  local label = kind == "gear" and L.TINKER_TITLE
    or kind == "collapse" and L.HUD_COLLAPSE
    or kind == "expand" and L.HUD_EXPAND
    or L.CHATS
  local w = kind == "gear" and 74 or (kind == "chats" and 58 or 56)
  local b = self:CreateButton(parent, label, w, 20, false)
  if onClick then b:SetScript("OnClick", onClick) end
  if tip then
    b:SetScript("OnEnter", function(s)
      if not GameTooltip then return end
      GameTooltip:SetOwner(s, "ANCHOR_BOTTOM")
      GameTooltip:AddLine(tip)
      GameTooltip:Show()
    end)
    b:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  end
  return b
end

function Theme:CreateInput(parent, hint, name)
  if not self.initialized then self:Init() end
  local e
  if self.mode == "daylight" then
    e = self:CallAPI("Input", parent, { hint = hint })
  end
  if not e then
    if self:HasTemplate("InputBoxTemplate", "EditBox", "Left") then
      e = CreateFrame("EditBox", name, parent, "InputBoxTemplate")
      self.used.input = "InputBoxTemplate"
    else
      e = CreateFrame("EditBox", name, parent, BACKDROP)
      if e.SetBackdrop then
        e:SetBackdrop({
          bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
          edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 },
        })
        e:SetBackdropColor(0, 0, 0, 0.65)
        e:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.9)
      end
      if e.SetFontObject and (self.fonts.Body or ChatFontNormal) then
        e:SetFontObject(self.fonts.Body or ChatFontNormal)
      end
      if e.SetTextInsets then e:SetTextInsets(8, 8, 0, 0) end
      self.used.input = "backdrop"
    end
    local h = e:CreateFontString(nil, "OVERLAY", "GameFontDisable")
    h:SetPoint("LEFT", 6, 0)
    h:SetText(hint or "")
    e.placeholder = h
    e:HookScript("OnTextChanged", function(s) h:SetShown((s:GetText() or "") == "") end)
    e:HookScript("OnEditFocusGained", function() h:Hide() end)
    e:HookScript("OnEditFocusLost", function(s) h:SetShown((s:GetText() or "") == "") end)
  elseif type(e.placeholder) ~= "table" then
    local h = (type(e.hint) == "table" and e.hint) or nil
    if not h then
      h = e:CreateFontString(nil, "OVERLAY", "GameFontDisable")
      h:SetPoint("LEFT", 8, 0)
      h:SetText(hint or "")
      e:HookScript("OnTextChanged", function(s) h:SetShown((s:GetText() or "") == "") end)
    end
    e.placeholder = h
  end
  if e.SetAutoFocus then e:SetAutoFocus(false) end
  if e.SetMaxLetters then e:SetMaxLetters(1000) end
  return e
end

-- The Companion Window composer: a multi-line EditBox inside a ScrollFrame
-- inside a holder (the Classic 1.x client only scrolls a multi-line box through
-- a ScrollFrame). Returns the EditBox and its holder: callers keep the EditBox
-- as the input and anchor/show/hide the holder. The holder grows with the
-- wrapped text, from one line up to COMPOSER_MAX_LINES, then scrolls.
-- InputBoxTemplate's art is fixed-height and DaylightUI.API.Input is not known
-- to be multi-line, so blizzard uses the gold-edged backdrop and daylight
-- styles the holder from Theme.tokens (updating live on StyleChanged).
local COMPOSER_MIN_H, COMPOSER_MAX_LINES = 24, 5

function Theme:CreateComposer(parent, hint, name)
  if not self.initialized then self:Init() end
  local daylight = (self.mode == "daylight")
  local holder = CreateFrame("Frame", nil, parent, daylight and nil or BACKDROP)
  holder:SetHeight(COMPOSER_MIN_H)
  if daylight then
    holder.bg = holder:CreateTexture(nil, "BACKGROUND")
    holder.bg:SetAllPoints()
    self.used.input = "daylight-tokens"
  else
    if holder.SetBackdrop then
      holder:SetBackdrop({
        bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
        edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 },
      })
      holder:SetBackdropColor(0, 0, 0, 0.65)
      holder:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.9)
    end
    self.used.input = "backdrop"
  end

  local sf = CreateFrame("ScrollFrame", nil, holder)
  sf:SetPoint("TOPLEFT", 4, -5)
  sf:SetPoint("BOTTOMRIGHT", -4, 5)
  if sf.SetClipsChildren then sf:SetClipsChildren(true) end
  local e = CreateFrame("EditBox", name, sf)
  e:SetMultiLine(true)
  e:SetAutoFocus(false)
  e:SetMaxLetters(1000)
  if e.SetHistoryLines then e:SetHistoryLines(0) end
  if e.SetAltArrowKeyMode then e:SetAltArrowKeyMode(false) end
  if e.SetBlinkSpeed then e:SetBlinkSpeed(0.5) end
  local font = self.fonts.Body or ChatFontNormal
  if font then e:SetFontObject(font) end
  local TEXT_INSET_L = 4
  e:SetTextInsets(TEXT_INSET_L, 4, 0, 0)
  e:SetWidth(200)
  sf:SetScrollChild(e)

  -- Invisible twin of the text, to measure how tall it wraps (an EditBox has no GetStringHeight).
  local measure = holder:CreateFontString(nil, "ARTWORK", "GameFontNormal")
  if font then measure:SetFontObject(font) end
  measure:SetWordWrap(true)
  measure:Hide()

  local h = daylight and self:CreateText(e, "body", self.tokens.off)
    or e:CreateFontString(nil, "OVERLAY", "GameFontDisable")
  h:SetPoint("TOPLEFT", TEXT_INSET_L, 0)
  h:SetText(hint or "")
  e.placeholder = h

  -- Multi-line EditBoxes inside a ScrollFrame on the Classic 1.x client compute
  -- caret geometry (OnCursorChanged, relative to the text-inset origin) reliably
  -- but can fail to paint the native caret quad; render a theme-tinted blinking
  -- caret directly at those exact coordinates while focused (zero OnUpdate cost
  -- when unfocused).
  local caret = e:CreateTexture(nil, "OVERLAY")
  caret:SetSize(1, 12)
  caret:SetPoint("TOPLEFT", e, "TOPLEFT", TEXT_INSET_L + 0.5, 0)
  caret:Hide()
  e.caret = caret

  local focused = false
  local blinkElapsed = 0
  local lastCX, lastCY, lastCH
  local curLine, curPad = 14, 5
  local goalX, goalCol

  local function paintCaret()
    if daylight then
      Theme.PaintColor(caret, Theme.tokens.text)
    elseif caret.SetColorTexture then
      caret:SetColorTexture(1, 0.96, 0.85, 0.95)
    end
  end
  local function paintDaylight()
    paintCaret()
    if not daylight then return end
    local t = Theme.tokens
    Theme.PaintColor(holder.bg, t.control)
    Theme.Outline(holder, focused and t.accent or t.cardEdge)
    Theme.Ink(e, t.text)
    Theme.Ink(h, t.off)
  end
  paintDaylight()

  local function blinkTick(_, elapsed)
    blinkElapsed = blinkElapsed + (elapsed or 0)
    if blinkElapsed >= 0.5 then
      blinkElapsed = 0
      if caret:IsShown() then caret:Hide() else caret:Show() end
    end
  end

  local function placeCaret(x, y, _, hgt)
    local cx = (type(x) == "number") and x or 0
    local cy = (type(y) == "number") and y or 0
    local ch = (type(hgt) == "number" and hgt > 0) and hgt or curLine
    if lastCX == nil
      or math.abs(cx - lastCX) > 0.05
      or math.abs(cy - lastCY) > 0.05
      or math.abs(ch - lastCH) > 0.05 then
      lastCX, lastCY, lastCH = cx, cy, ch
      caret:ClearAllPoints()
      caret:SetPoint("TOPLEFT", e, "TOPLEFT", TEXT_INSET_L + cx + 0.5, cy)
      caret:SetSize(1, ch)
      if focused then
        blinkElapsed = 0
        caret:Show()
      end
    end
  end

  e:HookScript("OnEditFocusGained", function(s)
    focused = true
    h:Hide()
    paintDaylight()
    blinkElapsed = 0
    if lastCX == nil or (s:GetText() or "") == "" then
      lastCX = nil
      placeCaret(0, 0, 1, curLine)
    else
      caret:Show()
    end
    holder:SetScript("OnUpdate", blinkTick)
  end)
  e:HookScript("OnEditFocusLost", function(s)
    focused = false
    goalX, goalCol = nil, nil
    h:SetShown((s:GetText() or "") == "")
    paintDaylight()
    caret:Hide()
    holder:SetScript("OnUpdate", nil)
  end)
  e:HookScript("OnHide", function()
    focused = false
    goalX, goalCol = nil, nil
    caret:Hide()
    holder:SetScript("OnUpdate", nil)
  end)

  e.holder, e.scroll, e.measure = holder, sf, measure
  holder.edit, holder.grow, holder.maxLines = e, true, COMPOSER_MAX_LINES

  -- Sizes the holder to an exact multiple of line height (up to holder.maxLines)
  -- so the ScrollFrame viewport never slices adjacent wrapped lines in half.
  function holder:Fit()
    local w = (self:GetWidth() or 0) - 8
    if w > 20 then
      e:SetWidth(w)
      measure:SetWidth(w - 8)
    end
    measure:SetText("X")
    local rawLine = measure:GetStringHeight()
    local line = (type(rawLine) == "number" and rawLine > 0) and math.ceil(rawLine) or 14
    curLine = line
    local pad = math.max(3, math.floor((COMPOSER_MIN_H - line) / 2))
    local chrome = pad * 2
    if pad ~= curPad then
      curPad = pad
      sf:ClearAllPoints()
      sf:SetPoint("TOPLEFT", 4, -pad)
      sf:SetPoint("BOTTOMRIGHT", -4, pad)
    end
    local textH = line
    local text = e:GetText()
    if type(text) ~= "string" then text = "" end
    if text ~= "" then
      measure:SetText(text .. "X") -- the "X" keeps a trailing newline's line
      textH = math.max(line, math.ceil(measure:GetStringHeight() or line))
    end
    local lines = math.max(1, math.ceil(textH / line))
    local cap = self.grow and math.max(1, self.maxLines or COMPOSER_MAX_LINES) or 1
    local showLines = math.min(lines, cap)
    local want = (showLines <= 1) and COMPOSER_MIN_H or math.max(COMPOSER_MIN_H, showLines * line + chrome)
    local prevH = self:GetHeight()
    if prevH ~= want then
      self:SetHeight(want)
      if type(self.onHeightChanged) == "function" then self.onHeightChanged(want) end
    end
    e:SetHeight(math.max(textH, want - chrome))
    if sf.UpdateScrollChildRect then sf:UpdateScrollChildRect() end
    if lines <= showLines then sf:SetVerticalScroll(0) end
  end
  function holder:SetMaxLines(n)
    local cap = math.max(1, math.floor(tonumber(n) or COMPOSER_MAX_LINES))
    self.maxLines = cap
    self.grow = cap > 1
    self:Fit()
  end
  function holder:SetGrow(on)
    self:SetMaxLines(on and COMPOSER_MAX_LINES or 1)
  end

  local function nextTokenEnd(text, i)
    local n = #text
    if text:sub(i, i + 1) == "|c" then
      local _, fin = text:find("^|c%x%x%x%x%x%x%x%x|H.-|h.-|h|r", i)
      if fin then return fin end
    elseif text:sub(i, i + 1) == "|H" then
      local _, fin = text:find("^|H.-|h.-|h", i)
      if fin then return fin end
    end
    local b = text:byte(i) or 0
    if b >= 240 then return math.min(n, i + 3)
    elseif b >= 224 then return math.min(n, i + 2)
    elseif b >= 192 then return math.min(n, i + 1)
    end
    return i
  end

  local function lineStops(text, s, ePos)
    local stops = { s }
    local i = s + 1
    while i <= ePos do
      local fin = nextTokenEnd(text, i)
      if fin > ePos then fin = ePos end
      stops[#stops + 1] = fin
      i = fin + 1
    end
    return stops
  end

  -- Multi-line EditBoxes on the Classic 1.x client move left/right natively
  -- but ignore UP/DOWN; map UP/DOWN across both explicit newlines and wrapped
  -- visual lines while keeping a sticky horizontal column and intact links.
  local function moveVertical(dir)
    if not e.GetCursorPosition or not e.SetCursorPosition then return end
    local text = e:GetText()
    if type(text) ~= "string" or text == "" then return end
    local pos = e:GetCursorPosition() or 0
    if pos < 0 then pos = 0 elseif pos > #text then pos = #text end

    local innerW = math.max(12, ((holder:GetWidth() or 216) - 16))
    measure:SetWordWrap(true)
    measure:SetWidth(innerW)
    measure:SetText("X")
    local rawLine = measure:GetStringHeight()
    local lineH = (type(rawLine) == "number" and rawLine > 0) and math.ceil(rawLine) or curLine

    local lines = {}
    local n = #text
    local pStart = 0
    while true do
      local nl = text:find("\n", pStart + 1, true)
      local pEnd = nl and (nl - 1) or n
      if pStart == pEnd then
        lines[#lines + 1] = { s = pStart, e = pEnd, wrapped = false }
      else
        measure:SetText(text:sub(pStart + 1, pEnd))
        if (measure:GetStringHeight() or lineH) <= lineH * 1.25 then
          lines[#lines + 1] = { s = pStart, e = pEnd, wrapped = false }
        else
          local stops = lineStops(text, pStart, pEnd)
          local loIdx = 1
          while loIdx < #stops do
            local lo, hi, best = loIdx + 1, #stops, loIdx + 1
            while lo <= hi do
              local mid = math.floor((lo + hi) / 2)
              measure:SetText(text:sub(stops[loIdx] + 1, stops[mid]))
              if (measure:GetStringHeight() or lineH) <= lineH * 1.25 then
                best = mid
                lo = mid + 1
              else
                hi = mid - 1
              end
            end
            if best < #stops then
              local c1 = text:sub(stops[best], stops[best])
              local c2 = text:sub(stops[best] + 1, stops[best] + 1)
              if not c1:match("%s") and not c2:match("%s") then
                for k = best - 1, loIdx + 1, -1 do
                  if text:sub(stops[k], stops[k]):match("%s") then
                    best = k
                    break
                  end
                end
              end
            end
            lines[#lines + 1] = { s = stops[loIdx], e = stops[best], wrapped = best < #stops }
            loIdx = best
          end
        end
      end
      if not nl then break end
      pStart = nl
    end

    local visualRow = (lastCY ~= nil and lineH > 0) and (math.floor((-lastCY / lineH) + 0.5) + 1) or nil
    local idx
    for i = 1, #lines do
      local l = lines[i]
      if pos >= l.s and pos <= l.e then
        if not idx then
          idx = i
        elseif visualRow then
          if math.abs(i - visualRow) < math.abs(idx - visualRow) then idx = i end
        else
          idx = i
        end
      end
    end
    if not idx then idx = #lines end

    local targetIdx = idx + dir
    if targetIdx < 1 then
      goalX, goalCol = nil, nil
      e:SetCursorPosition(0)
      return
    elseif targetIdx > #lines then
      goalX, goalCol = nil, nil
      e:SetCursorPosition(n)
      return
    end

    local function measureWidth(str)
      if str == "" then return 0 end
      if not measure.GetStringWidth then return nil end
      measure:SetWordWrap(false)
      measure:SetWidth(0)
      measure:SetText(str)
      local mw = measure:GetStringWidth()
      return (type(mw) == "number" and mw >= 0) and mw or nil
    end

    local cur = lines[idx]
    if goalX == nil and goalCol == nil then
      goalX = measureWidth(text:sub(cur.s + 1, pos))
      local cStops = lineStops(text, cur.s, cur.e)
      goalCol = #cStops
      for i = 1, #cStops do
        if cStops[i] >= pos then goalCol = i; break end
      end
    end

    local target = lines[targetIdx]
    local tStops = lineStops(text, target.s, target.e)
    if target.wrapped and #tStops > 1 then tStops[#tStops] = nil end
    local bestPos = tStops[1]
    if goalX ~= nil and measure.GetStringWidth then
      local bestDiff = math.huge
      for i = 1, #tStops do
        local p = tStops[i]
        local pw = measureWidth(text:sub(target.s + 1, p)) or 0
        local diff = math.abs(pw - goalX)
        if diff < bestDiff then
          bestDiff = diff
          bestPos = p
        end
      end
    else
      bestPos = tStops[math.min(goalCol or 1, #tStops)]
    end

    measure:SetWordWrap(true)
    measure:SetWidth(innerW)
    e:SetCursorPosition(bestPos)
  end

  e:SetScript("OnKeyDown", function(s, key)
    if not s:HasFocus() then return end
    if key == "UP" or key == "DOWN" then
      if (IsAltKeyDown and IsAltKeyDown()) or (IsControlKeyDown and IsControlKeyDown()) then
        return
      end
      moveVertical(key == "UP" and -1 or 1)
    else
      goalX, goalCol = nil, nil
    end
  end)
  e:HookScript("OnMouseDown", function() goalX, goalCol = nil, nil end)

  e:HookScript("OnTextChanged", function(s)
    goalX, goalCol = nil, nil
    h:SetShown((s:GetText() or "") == "" and not s:HasFocus())
    holder:Fit()
  end)
  -- Past the cap the holder scrolls: follow the cursor without slicing lines.
  e:SetScript("OnCursorChanged", function(_, x, y, w, lineH)
    placeCaret(x, y, w, lineH)
    local range = sf:GetVerticalScrollRange() or 0
    if range <= 0 then
      if (sf:GetVerticalScroll() or 0) ~= 0 then sf:SetVerticalScroll(0) end
      return
    end
    local top = -(y or 0)
    local view = (holder:GetHeight() or COMPOSER_MIN_H) - curPad * 2
    local vs = sf:GetVerticalScroll() or 0
    local lh = lineH or curLine
    if top < vs then
      sf:SetVerticalScroll(math.max(0, top))
    elseif top + lh > vs + view then
      sf:SetVerticalScroll(math.min(range, top + lh - view))
    end
  end)
  holder:HookScript("OnHide", function()
    focused = false
    caret:Hide()
    holder:SetScript("OnUpdate", nil)
  end)
  local lastW
  holder:HookScript("OnSizeChanged", function(s, w)
    if w ~= lastW then lastW = w; s:Fit() end
  end)
  holder:EnableMouse(true)
  holder:SetScript("OnMouseDown", function() e:SetFocus() end)
  sf:EnableMouse(true)
  sf:SetScript("OnMouseDown", function() e:SetFocus() end)
  sf:EnableMouseWheel(true)
  sf:SetScript("OnMouseWheel", function(s, delta)
    local range = s:GetVerticalScrollRange() or 0
    s:SetVerticalScroll(math.max(0, math.min(range, (s:GetVerticalScroll() or 0) - delta * curLine)))
  end)
  self:OnRefresh(function()
    paintDaylight()
    holder:Fit()
  end)
  return e, holder
end

function Theme:CreateScroll(parent, name)
  if not self.initialized then self:Init() end
  local sf
  if self.mode == "daylight" then
    sf = CreateFrame("ScrollFrame", name, parent)
    sf.bar = self:CallAPI("Scroll", sf, { x = 4 })
    sf.scrollKind = sf.bar and "daylight" or "bare"
    self.used.scroll = sf.bar and "DaylightUI.API.Scroll" or "bare"
  else
    for _, tpl in ipairs({ "ScrollFrameTemplate", "UIPanelScrollFrameTemplate" }) do
      if self:HasTemplate(tpl, "ScrollFrame", "ScrollBar") then
        local ok, made = pcall(CreateFrame, "ScrollFrame", name, parent, tpl)
        if ok and made then
          sf = made
          sf.scrollKind = "blizzard"
          self.used.scroll = tpl
          break
        end
      end
    end
    if not sf then
      sf = CreateFrame("ScrollFrame", name, parent)
      sf.scrollKind = "bare"
      self.used.scroll = "bare"
    end
  end
  local child = CreateFrame("Frame", nil, sf)
  child:SetSize(1, 1)
  sf:SetScrollChild(child)
  sf.child = child
  if type(sf.bar) ~= "table" and type(sf.ScrollBar) ~= "table" then
    sf:EnableMouseWheel(true)
    sf:SetScript("OnMouseWheel", function(s, delta)
      local range = s:GetVerticalScrollRange() or 0
      local cur = s:GetVerticalScroll() or 0
      s:SetVerticalScroll(math.max(0, math.min(range, cur - delta * 40)))
    end)
  end
  return sf
end

local function isBareScroll(self, sf)
  local sk = (type(sf) == "table" and sf.scrollKind) or nil
  return (sk == "bare") or (sk == nil and self.used.scroll == "bare")
end

function Theme:ScrollRightInset(sf, pad)
  if not self.initialized then self:Init() end
  if pad ~= nil then
    if self.mode == "daylight" then return pad end
    return isBareScroll(self, sf) and pad or math.max(pad, 28)
  end
  if self.mode == "daylight" then return 8 end
  return isBareScroll(self, sf) and 6 or 26
end

function Theme:ScrollBarWidth(sf)
  if not self.initialized then self:Init() end
  if self.mode == "daylight" then return 0 end
  return isBareScroll(self, sf) and 0 or 18
end

function Theme:SidebarGap()
  return self:Metrics().sidebarGap
end

function Theme:Metrics()
  if not self.initialized then self:Init() end
  if self.mode == "daylight" then
    return {
      headerToolX = -40,
      headerToolY = -17,
      headerToolGap = -6,
      sidebarGap = 6,
      composerLeft = 8,
      chipsLeft = 0,
      hudTop = -10,
      hudLeft = 66,
      hudCueRight = -60,
      hudExpandX = -34,
      hudExpandY = -12,
      hudCombatFloor = 78,
      hudPadBottomFallback = 8,
      hideTitleInHud = true,
      useWindowSounds = false,
      portraitFull = { x = 16, y = -8, size = 40 },
      portraitHud = { x = 12, y = -12, size = 44 },
    }
  end
  return {
    headerToolX = -32,
    headerToolY = -29,
    headerToolGap = -4,
    sidebarGap = 8,
    composerLeft = 10,
    chipsLeft = -2,
    hudTop = -26,
    hudLeft = 64,
    hudCueRight = -92,
    hudExpandX = -26,
    hudExpandY = -26,
    hudCombatFloor = 92,
    hudPadBottomFallback = 10,
    hideTitleInHud = false,
    useWindowSounds = true,
    portraitFull = nil,
    portraitHud = nil,
  }
end

function Theme:ApplyFont(region, role)
  if not self.initialized then self:Init() end
  if type(region) ~= "table" or type(region.SetFontObject) ~= "function" then return end
  local fo = self.fonts[role]
  if not fo and role == "Body" then fo = ChatFontNormal end
  if fo then region:SetFontObject(fo) end
end

function Theme:FitChip(chip, label, capW)
  if not self.initialized then self:Init() end
  if self.mode == "daylight" and type(rawget(chip, "FitWidth")) == "function" then
    chip.FitWidth()
    return chip:GetWidth()
  end
  local fs = (type(chip.text) == "table" and chip.text) or (type(chip.label) == "table" and chip.label) or nil
  local measure = fs and (fs.GetUnboundedStringWidth or fs.GetStringWidth)
  local tw = measure and measure(fs) or 0
  if tw <= 0 then tw = #(label or "") * 6 end
  local cw = capW and math.min(capW, math.ceil(tw + 28)) or math.ceil(tw + 28)
  chip:SetWidth(cw)
  return cw
end

function Theme:StyleListRowHighlight(row)
  if not self.initialized then self:Init() end
  local hl = type(rawget(row, "highlightTex")) == "table" and rawget(row, "highlightTex") or row:CreateTexture(nil, "HIGHLIGHT")
  hl:SetAllPoints()
  if self.mode == "daylight" then
    hl:SetColorTexture(1, 1, 1, 0.06)
  else
    hl:SetTexture(self.ROW_HIGHLIGHT)
    if hl.SetBlendMode then hl:SetBlendMode("ADD") end
    hl:SetVertexColor(1, 0.82, 0.3, 0.25)
  end
  row.highlightTex = hl
  return hl
end

function Theme:StyleListRow(row, isCurrent)
  if not self.initialized then self:Init() end
  local t = self.tokens
  row.selected:SetShown(isCurrent)
  row.accentBar:SetShown(isCurrent)
  if self.mode == "daylight" then
    row.selected:SetColorTexture(1, 1, 1, 0.06)
    self:CallAPI("PaintAccent", row.accentBar, 1, "VERTICAL")
  else
    row.selected:SetColorTexture(1, 0.82, 0.3, 0.14)
    self.PaintColor(row.accentBar, t.accent)
  end
end

function Theme:StyleDrawerChevron(icon, isOpen)
  if not self.initialized then self:Init() end
  if self.mode == "daylight" and self.api then
    local ch = self:CallAPI("Media", "ui-chevron.png")
    if ch then icon:SetTexture(ch) else icon:SetTexture("Interface\\Buttons\\UI-PlusButton-Up") end
    if icon.SetRotation then icon:SetRotation(isOpen and 0 or math.pi / 2) end
  else
    icon:SetTexture(isOpen and "Interface\\Buttons\\UI-MinusButton-Up" or "Interface\\Buttons\\UI-PlusButton-Up")
  end
end

function Theme:PlayWindowSound(opening)
  if not self:Metrics().useWindowSounds then return end
  if SOUNDKIT and PlaySound then
    PlaySound(opening and (SOUNDKIT.IG_CHARACTER_INFO_OPEN or 839) or (SOUNDKIT.IG_CHARACTER_INFO_CLOSE or 840))
  end
end

function Theme:CreateInlineEdit(parent, opts)
  if not self.initialized then self:Init() end
  opts = opts or {}
  local daylight = (self.mode == "daylight")
  local e = CreateFrame("EditBox", opts.name, parent, daylight and nil or BACKDROP)
  self:ApplyFont(e, opts.fontRole or "Title")
  if e.SetAutoFocus then e:SetAutoFocus(false) end
  if e.SetMaxLetters then e:SetMaxLetters(opts.maxLetters or 60) end
  if e.SetTextInsets then e:SetTextInsets(6, 6, 0, 0) end
  local function paint()
    local t = Theme.tokens
    if daylight then
      e.bg = type(e.bg) == "table" and e.bg or e:CreateTexture(nil, "BACKGROUND")
      e.bg:SetAllPoints()
      Theme.PaintColor(e.bg, t.control)
      Theme.Outline(e, t.accent)
      Theme.Ink(e, t.text)
    elseif e.SetBackdrop then
      e:SetBackdrop({
        bgFile = Theme.WHITE, edgeFile = Theme.TOOLTIP_EDGE,
        edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 },
      })
      e:SetBackdropColor(0, 0, 0, 0.8)
      e:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.9)
    end
  end
  paint()
  self:OnRefresh(function()
    Theme:ApplyFont(e, opts.fontRole or "Title")
    paint()
  end)
  return e
end

function Theme:CreateStatusBanner(parent, opts)
  if not self.initialized then self:Init() end
  opts = opts or {}
  local daylight = (self.mode == "daylight")
  local banner = CreateFrame("Frame", opts.name, parent, daylight and nil or BACKDROP)
  banner:SetHeight(opts.height or 28)
  local function paint()
    local t = Theme.tokens
    if daylight then
      banner.bg = type(banner.bg) == "table" and banner.bg or banner:CreateTexture(nil, "BACKGROUND")
      banner.bg:SetAllPoints()
      Theme.PaintColor(banner.bg, t.errorCard)
      Theme.Outline(banner, t.errorEdge)
    elseif banner.SetBackdrop then
      banner:SetBackdrop({
        bgFile = Theme.WHITE, edgeFile = Theme.TOOLTIP_EDGE,
        edgeSize = 10, insets = { left = 2, right = 2, top = 2, bottom = 2 },
      })
      banner:SetBackdropColor(0.18, 0.08, 0.06, 0.9)
      banner:SetBackdropBorderColor(0.8, 0.35, 0.25, 0.85)
    end
  end
  paint()
  local bDot = banner:CreateTexture(nil, "ARTWORK")
  bDot:SetSize(8, 8)
  bDot:SetPoint("LEFT", 8, 0)
  self.MaskCircle(banner, bDot)
  banner.dot = bDot
  local bReload = self:CreateButton(banner, L.THEME_RELOAD_BTN, 86, 20, true)
  bReload:SetPoint("RIGHT", -6, 0)
  self:WireReload(bReload, banner)
  bReload:Hide()
  banner.reloadBtn = bReload
  local bText = self:CreateText(banner, "small", self.tokens.text)
  bText:SetPoint("LEFT", bDot, "RIGHT", 6, 0)
  bText:SetPoint("RIGHT", bReload, "LEFT", -6, 0)
  if bText.SetWordWrap then bText:SetWordWrap(false) end
  banner.text = bText
  banner:EnableMouse(true)
  banner:Hide()
  self:OnRefresh(paint)
  return banner
end

function Theme:CreatePopoverShell(name, opts)
  if not self.initialized then self:Init() end
  opts = opts or {}
  local p = CreateFrame("Frame", name, UIParent, BACKDROP)
  p:SetFrameStrata(opts.strata or "HIGH")
  if opts.level then p:SetFrameLevel(opts.level) end
  p:SetClampedToScreen(opts.clamped ~= false)
  p:EnableMouse(true)
  if opts.width and opts.height then
    p:SetSize(opts.width, opts.height)
  end
  self:StyleCard(p, "bubble")
  p:Hide()
  self:RegisterDismissible(p, { transient = opts.transient ~= false })
  self:OnRefresh(function()
    Theme:StyleCard(p, "bubble")
    if type(p.title) == "table" then Theme.Ink(p.title, Theme.tokens.title) end
    if type(opts.onRefresh) == "function" then opts.onRefresh(p, Theme.tokens) end
  end)
  return p
end

-- In-game Effort picker tokens, shell, chip, and text helpers (ADR-0010, ADR-0022).
function Theme:EffortTokens()
  if not self.initialized then self:Init() end
  local daylight = (self.mode == "daylight")
  if daylight then
    return {
      mode = "daylight",
      isDaylight = true,
      isBlizzard = false,
      -- Follow DaylightUI MotionOn in daylight; never disable motion in blizzard.
      motionOn = (self.tokens.animate == true),
      panelInset = 13,
      hudRightOffset = 0,
      hudTopOffset = 5,
      windowLeftOffset = 88,
      windowTopOffset = 5,
      title = { 1, 1, 1, 1 },
      sentence = { 241 / 255, 237 / 255, 229 / 255, 1 },
      help = { 241 / 255, 237 / 255, 229 / 255, 1 },
      label = { 194 / 255, 181 / 255, 158 / 255, 1 },
      picked = { 1, 1, 1, 1 },
      hover = { 1, 1, 1, 1 },
      accent = { 240 / 255, 160 / 255, 69 / 255, 1 },
      accentHex = "#f0a045",
      chipDefault = { 1, 215 / 255, 94 / 255, 1 },
      chipNormal = { 1, 184 / 255, 102 / 255, 1 },
      artFrameOuter = { 0, 0, 0, 1 },
      artFrameInner = { 58 / 255, 51 / 255, 43 / 255, 1 },
      listBg = { 13 / 255, 11 / 255, 9 / 255, 0.92 },
      rowHover = { 1, 1, 1, 0.08 },
      rowPicked = { 240 / 255, 160 / 255, 69 / 255, 0.16 },
      rowPickedStrain = { 240 / 255, 96 / 255, 56 / 255, 0.20 },
    }
  end
  return {
    mode = "blizzard",
    isDaylight = false,
    isBlizzard = true,
    motionOn = true,
    panelInset = 13,
    hudRightOffset = -4,
    hudTopOffset = 11,
    windowLeftOffset = 88,
    windowTopOffset = 5,
    title = { 1, 209 / 255, 0, 1 },
    sentence = { 1, 233 / 255, 176 / 255, 1 },
    help = { 1, 1, 1, 1 },
    label = { 209 / 255, 204 / 255, 191 / 255, 1 },
    picked = { 1, 209 / 255, 0, 1 },
    hover = { 1, 1, 1, 1 },
    accent = { 1, 209 / 255, 0, 1 },
    accentHex = "#ffd100",
    chipDefault = { 1, 215 / 255, 94 / 255, 1 },
    chipNormal = { 1, 1, 1, 1 },
    artFrameOuter = { 0, 0, 0, 1 },
    artFrameInner = { 109 / 255, 88 / 255, 54 / 255, 1 },
    listBg = { 13 / 255, 11 / 255, 9 / 255, 0.82 },
    rowHover = { 1, 0.82, 0.3, 0.14 },
    rowPicked = { 1, 0.82, 0, 0.16 },
    rowPickedStrain = { 0.95, 0.35, 0.20, 0.22 },
  }
end

function Theme:CreateEffortText(parent, baseSize, color, justifyH)
  if not self.initialized then self:Init() end
  local fs = self:CreateText(parent, "body", color)
  fs._effortBaseSize = baseSize or 13
  self:ApplyEffortFontSize(fs)
  if fs.SetJustifyH then fs:SetJustifyH(justifyH or "LEFT") end
  if fs.SetShadowColor then pcall(fs.SetShadowColor, fs, 0, 0, 0, 1) end
  if fs.SetShadowOffset then pcall(fs.SetShadowOffset, fs, 1, -1) end
  return fs
end

function Theme:ApplyEffortFontSize(fs, baseSizeOverride)
  if type(fs) ~= "table" then return end
  local base = baseSizeOverride or fs._effortBaseSize or 13
  fs._effortBaseSize = base
  local scale = self:FontSize() / FONT_DEFAULT
  local target = math.max(9, math.floor(base * scale + 0.5))
  local file, _, flags
  if self.mode == "daylight" then
    file = self:CallAPI("Font")
    flags = ""
  end
  if not file and fs.GetFont then
    file, _, flags = fs:GetFont()
  end
  if file and fs.SetFont then
    pcall(fs.SetFont, fs, file, target, flags or "")
  end
end

function Theme:CreateEffortChip(parent)
  if not self.initialized then self:Init() end
  local daylight = (self.mode == "daylight")
  local chip = CreateFrame("Frame", nil, parent)
  chip:SetHeight(16)
  if daylight then
    chip.bg = chip:CreateTexture(nil, "BACKGROUND")
    chip.bg:SetAllPoints()
    self.PaintColor(chip.bg, { 184 / 255, 120 / 255, 47 / 255, 0.14 })
    self.Outline(chip, { 184 / 255, 120 / 255, 47 / 255, 1 })
  end
  chip.text = self:CreateEffortText(chip, 12, self:EffortTokens().chipNormal, "CENTER")
  chip.text:SetPoint("CENTER", 0, 0)
  if chip.text.SetWordWrap then chip.text:SetWordWrap(false) end

  function chip:SetState(label, color, strain)
    local txt = label or ""
    self.text:SetText(txt)
    Theme.Ink(self.text, color or Theme:EffortTokens().chipNormal)
    local tw = self.text.GetUnboundedStringWidth and self.text:GetUnboundedStringWidth()
      or (self.text.GetStringWidth and self.text:GetStringWidth()) or 0
    if tw <= 0 then tw = #txt * 6 end
    if daylight then
      local pad = 9
      self:SetWidth(math.ceil(tw + pad * 2))
      self:SetHeight(18)
      local s = tonumber(strain) or 0
      if s > 0 then
        local c = { 1, 0.48 - 0.14 * s, 0.25, 1 }
        Theme.PaintColor(self.bg, c, 0.16)
        Theme.Outline(self, c)
      else
        Theme.PaintColor(self.bg, { 184 / 255, 120 / 255, 47 / 255, 0.14 })
        Theme.Outline(self, { 184 / 255, 120 / 255, 47 / 255, 1 })
      end
    else
      self:SetWidth(math.ceil(tw + 2))
      self:SetHeight(16)
    end
  end
  return chip
end

function Theme:StyleEffortArtFrame(box)
  if not self.initialized then self:Init() end
  local tok = self:EffortTokens()
  if type(box.effortOuter) ~= "table" then
    local outer = CreateFrame("Frame", nil, box)
    outer:SetPoint("TOPLEFT", -2, 2)
    outer:SetPoint("BOTTOMRIGHT", 2, -2)
    outer:SetFrameLevel(math.max(0, (box:GetFrameLevel() or 1) - 1))
    if outer.EnableMouse then outer:EnableMouse(false) end
    box.effortOuter = outer
  end
  if type(box.effortInner) ~= "table" then
    local inner = CreateFrame("Frame", nil, box)
    inner:SetPoint("TOPLEFT", -1, 1)
    inner:SetPoint("BOTTOMRIGHT", 1, -1)
    inner:SetFrameLevel(math.max(0, (box:GetFrameLevel() or 1) - 1))
    if inner.EnableMouse then inner:EnableMouse(false) end
    box.effortInner = inner
  end
  self.Outline(box.effortOuter, tok.artFrameInner)
  self.Outline(box.effortInner, tok.artFrameOuter)
end

function Theme:CreateEffortPanelShell(name, opts)
  if not self.initialized then self:Init() end
  opts = opts or {}
  local p = CreateFrame("Frame", name, UIParent, BACKDROP)
  p:SetFrameStrata(opts.strata or "HIGH")
  if opts.level then p:SetFrameLevel(opts.level) end
  p:SetClampedToScreen(true)
  p:EnableMouse(true)

  local function paintShell()
    local tok = Theme:EffortTokens()
    if Theme.mode == "daylight" then
      Theme:CallAPI("Skin", p, { window = true, borderPx = 2 })
      if not p.skinned then
        p.bg = type(p.bg) == "table" and p.bg or p:CreateTexture(nil, "BACKGROUND", nil, -8)
        p.bg:SetAllPoints()
        p.bg:SetColorTexture(23 / 255, 22 / 255, 24 / 255, 0.97)
        Theme.Outline(p, { 43 / 255, 40 / 255, 38 / 255, 1 })
      end
      if type(p.topAccent) ~= "table" then
        local line = p:CreateTexture(nil, "ARTWORK")
        line:SetHeight((Theme.api and Theme.api.LINE) or 2)
        line:SetPoint("TOPLEFT", 1, 0)
        line:SetPoint("TOPRIGHT", -1, 0)
        p.topAccent = line
      end
      if Theme.api and type(Theme.api.PaintAccent) == "function" then
        Theme:CallAPI("PaintAccent", p.topAccent, 0.85)
      else
        Theme.PaintColor(p.topAccent, tok.accent)
      end
    else
      if type(p.baseBg) ~= "table" then
        local base = p:CreateTexture(nil, "BACKGROUND", nil, -8)
        base:SetPoint("TOPLEFT", 3, -3)
        base:SetPoint("BOTTOMRIGHT", -3, 3)
        base:SetColorTexture(0.05, 0.04, 0.03, 0.96)
        p.baseBg = base
      end
      if type(p.rockBg) ~= "table" and fileExists(Theme.ROCK) then
        local rock = p:CreateTexture(nil, "BACKGROUND", nil, -7)
        rock:SetPoint("TOPLEFT", 3, -3)
        rock:SetPoint("BOTTOMRIGHT", -3, 3)
        rock:SetTexture(Theme.ROCK, "REPEAT", "REPEAT")
        p.rockBg = rock
      end
      if type(p.washBg) ~= "table" then
        local wash = p:CreateTexture(nil, "BACKGROUND", nil, -6)
        wash:SetPoint("TOPLEFT", 3, -3)
        wash:SetPoint("BOTTOMRIGHT", -3, 3)
        wash:SetColorTexture(12 / 255, 10 / 255, 8 / 255, 0.55)
        p.washBg = wash
      end
      if type(p.borderFrame) ~= "table" then
        local bf = CreateFrame("Frame", nil, p, BACKDROP)
        bf:SetPoint("TOPLEFT", -5, 5)
        bf:SetPoint("BOTTOMRIGHT", 5, -5)
        bf:SetFrameLevel((p:GetFrameLevel() or 1) + 4)
        if bf.EnableMouse then bf:EnableMouse(false) end
        if bf.SetBackdrop then
          local edge = fileExists(Theme.DIALOG_BORDER) and Theme.DIALOG_BORDER or Theme.DIALOG_BORDER_ALT
          bf:SetBackdrop({ edgeFile = edge, edgeSize = 22 })
        end
        p.borderFrame = bf
      end
    end
  end

  function p:SyncShellTexCoords()
    if type(self.rockBg) == "table" and self.rockBg.SetTexCoord then
      local w = math.max(1, (self:GetWidth() or 350) - 6)
      local h = math.max(1, (self:GetHeight() or 220) - 6)
      self.rockBg:SetTexCoord(0, (w * 2) / 1024, 0, (h * 2) / 1024)
    end
  end

  paintShell()
  p:HookScript("OnSizeChanged", function(selfFrame) selfFrame:SyncShellTexCoords() end)
  p:Hide()
  self:RegisterDismissible(p, { transient = true })
  self:OnRefresh(function()
    paintShell()
    if type(opts.onRefresh) == "function" then opts.onRefresh(p, Theme:EffortTokens()) end
  end)
  return p
end

function Theme:RepaintWindowShell(frame, extras)
  if not self.initialized then self:Init() end
  if type(frame) ~= "table" then return end
  local t = self.tokens
  if self.mode == "daylight" then
    if type(frame.topAccentLine) == "table" then self:CallAPI("PaintAccent", frame.topAccentLine, 0.7) end
    if extras and type(extras.headerRule) == "table" then
      self.PaintColor(extras.headerRule, t.line)
    end
  end
  if type(frame.portraitBtn) == "table" and type(frame.portraitBtn.rim) == "table" then
    self.PaintColor(frame.portraitBtn.rim, t.persona, 0.75)
  end
  if extras and type(extras.welcomePortrait) == "table" and type(extras.welcomePortrait.rim) == "table" then
    self.PaintColor(extras.welcomePortrait.rim, t.persona, 0.75)
  end
  if frame.titleFS then self.Ink(frame.titleFS, t.title) end
  if frame.sub then self.Ink(frame.sub, t.label) end
  for tex in pairs(self.spinners) do
    if tex.SetVertexColor and t.persona then
      tex:SetVertexColor(t.persona[1], t.persona[2], t.persona[3], 1)
    end
  end
end

function Theme:PaintDivider(div)
  if type(div) ~= "table" or type(div.restLine) ~= "table" or type(div.activeLine) ~= "table" then return end
  local t = self.tokens
  local active = (div.hovered == true) or (div.dragging == true)
  self.PaintColor(div.restLine, t.line)
  self.PaintColor(div.activeLine, t.accent, 0.9)
  if self.mode == "daylight" then
    self:CallAPI("PaintAccent", div.activeLine, 0.9, "VERTICAL")
  end
  div.restLine:SetShown(not active)
  div.activeLine:SetShown(active)
  div.line = active and div.activeLine or div.restLine
end

function Theme:CreateDivider(parent, opts)
  if not self.initialized then self:Init() end
  local div = CreateFrame("Frame", nil, parent)
  div:SetWidth(8)
  div:SetFrameLevel((parent and parent.GetFrameLevel and parent:GetFrameLevel() or 1) + 4)
  div:EnableMouse(true)
  div.hovered = false
  div.dragging = false

  -- Separate rest and active textures avoid WoW vertex-gradient state from
  -- DaylightUI.API.PaintAccent bleeding onto the 1px resting hairline.
  local restLine = div:CreateTexture(nil, "ARTWORK")
  restLine:SetPoint("TOP", div, "TOP", 0, -4)
  restLine:SetPoint("BOTTOM", div, "BOTTOM", 0, 4)
  restLine:SetWidth(1)
  div.restLine = restLine

  local activeLine = div:CreateTexture(nil, "ARTWORK")
  activeLine:SetPoint("TOP", div, "TOP", 0, -4)
  activeLine:SetPoint("BOTTOM", div, "BOTTOM", 0, 4)
  activeLine:SetWidth(2)
  activeLine:Hide()
  div.activeLine = activeLine
  div.line = restLine

  local tip = opts and opts.tip or nil
  div:SetScript("OnEnter", function(s)
    s.hovered = true
    Theme:PaintDivider(s)
    if tip and not s.dragging and GameTooltip then
      GameTooltip:SetOwner(s, "ANCHOR_TOP")
      GameTooltip:AddLine(tip)
      GameTooltip:Show()
    end
  end)
  div:SetScript("OnLeave", function(s)
    s.hovered = false
    Theme:PaintDivider(s)
    if GameTooltip then GameTooltip:Hide() end
  end)
  div:SetScript("OnHide", function(s)
    s.hovered = false
    s.dragging = false
    Theme:PaintDivider(s)
    if GameTooltip then GameTooltip:Hide() end
  end)

  function div:SetDragging(on)
    self.dragging = on and true or false
    if self.dragging and GameTooltip then GameTooltip:Hide() end
    Theme:PaintDivider(self)
  end

  self:PaintDivider(div)
  self:OnRefresh(function() Theme:PaintDivider(div) end)
  return div
end

function Theme:CreateWell(frame, kind)
  if not self.initialized then self:Init() end
  local t = self.tokens
  if self.mode == "daylight" then
    if kind == "chat" then return end
    frame.wellBg = type(frame.wellBg) == "table" and frame.wellBg or frame:CreateTexture(nil, "BACKGROUND")
    frame.wellBg:SetAllPoints()
    self.PaintColor(frame.wellBg, kind == "side" and t.side or t.stage)
    if rawget(frame, "_wellRefreshHooked") ~= true then
      frame._wellRefreshHooked = true
      self:OnRefresh(function()
        if type(frame.wellBg) == "table" then
          Theme.PaintColor(frame.wellBg, kind == "side" and Theme.tokens.side or Theme.tokens.stage)
        end
      end)
    end
    return
  end
  if self:HasTemplate("InsetFrameTemplate", "Frame", "Bg") and type(frame.wellInset) ~= "table" then
    local inset = CreateFrame("Frame", nil, frame, "InsetFrameTemplate")
    inset:SetPoint("TOPLEFT", -3, 3)
    inset:SetPoint("BOTTOMRIGHT", 3, -3)
    inset:SetFrameLevel(math.max(0, (frame:GetFrameLevel() or 1) - 1))
    frame.wellInset = inset
    self.used.well = "InsetFrameTemplate"
  elseif frame.SetBackdrop then
    frame:SetBackdrop({
      bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
      edgeSize = 14, insets = { left = 3, right = 3, top = 3, bottom = 3 },
    })
    frame:SetBackdropColor(0, 0, 0, 0.45)
    frame:SetBackdropBorderColor(0.45, 0.40, 0.33, 0.9)
    self.used.well = "backdrop"
  end
end

-- Styles a card: kind = "ai" | "user" | "error" | "cancelled" | "bubble" | "chooser"
function Theme:StyleCard(frame, kind, personaOverride, active)
  if not self.initialized then self:Init() end
  local t = self.tokens
  local pColor = (type(personaOverride) == "table" and type(personaOverride.colors) == "table" and personaOverride.colors.accent) or t.persona
  local isActive = active == true
  if self.mode == "daylight" then
    if kind == "bubble" then
      self:CallAPI("Skin", frame, { window = true, borderPx = 2 })
      if type(frame.topAccent) ~= "table" then
        local line = frame:CreateTexture(nil, "ARTWORK")
        line:SetHeight((self.api and self.api.LINE) or 2)
        line:SetPoint("TOPLEFT", 6, -2)
        line:SetPoint("TOPRIGHT", -6, -2)
        frame.topAccent = line
      end
      self:CallAPI("PaintAccent", frame.topAccent, 0.7)
      return
    end
    frame.bg = type(frame.bg) == "table" and frame.bg or frame:CreateTexture(nil, "BACKGROUND")
    frame.bg:SetAllPoints()
    local bg = t.card
    local edge = t.cardEdge
    if kind == "user" then
      bg = {
        t.card[1] * 0.75 + pColor[1] * 0.25,
        t.card[2] * 0.75 + pColor[2] * 0.25,
        t.card[3] * 0.75 + pColor[3] * 0.25,
        1,
      }
    elseif kind == "chooser" and isActive then
      bg = {
        t.card[1] * 0.84 + pColor[1] * 0.16,
        t.card[2] * 0.84 + pColor[2] * 0.16,
        t.card[3] * 0.84 + pColor[3] * 0.16,
        1,
      }
      edge = { pColor[1], pColor[2], pColor[3], 0.9 }
    elseif kind == "error" then
      bg, edge = t.errorCard, t.errorEdge
    elseif kind == "cancelled" then
      bg = t.cancelledCard
    end
    self.PaintColor(frame.bg, bg)
    self.Outline(frame, edge)
    frame.stripe = type(frame.stripe) == "table" and frame.stripe or frame:CreateTexture(nil, "ARTWORK")
    frame.stripe:ClearAllPoints()
    if kind == "chooser" then
      frame.stripe:SetPoint("TOPLEFT", 1, -1)
      frame.stripe:SetPoint("TOPRIGHT", -1, -1)
      frame.stripe:SetHeight(isActive and 4 or 3)
      self.PaintColor(frame.stripe, pColor, isActive and 1 or 0.85)
      frame.stripe:Show()
    elseif kind == "ai" then
      frame.stripe:SetPoint("TOPLEFT", 1, -1)
      frame.stripe:SetPoint("BOTTOMLEFT", 1, 1)
      frame.stripe:SetWidth(2)
      self.PaintColor(frame.stripe, pColor, 0.75)
      frame.stripe:Show()
    else
      frame.stripe:SetPoint("TOPLEFT", 1, -1)
      frame.stripe:SetSize(1, 1)
      frame.stripe:Hide()
    end
    return
  end

  -- Blizzard mode
  if kind == "bubble" and frame.SetBackdrop then
    frame:SetBackdrop({
      bgFile = "Interface\\Tooltips\\UI-Tooltip-Background",
      edgeFile = self.TOOLTIP_EDGE,
      tile = true, tileSize = 16, edgeSize = 16,
      insets = { left = 4, right = 4, top = 4, bottom = 4 },
    })
    frame:SetBackdropColor(0.05, 0.04, 0.03, 0.94)
    local ok = personaOverride ~= false
    if ok then
      frame:SetBackdropBorderColor(0.85, 0.70, 0.35, 0.95)
    else
      frame:SetBackdropBorderColor(0.90, 0.25, 0.20, 0.95)
    end
    return
  end

  if frame.SetBackdrop then
    frame:SetBackdrop({
      bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
      edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 },
    })
    local bg = t.card
    local edge = t.cardEdge
    if kind == "user" then
      bg = t.personaUser
      edge = pColor
    elseif kind == "error" then
      bg, edge = t.errorCard, t.errorEdge
    elseif kind == "cancelled" then
      bg = t.cancelledCard
    elseif kind == "chooser" then
      if isActive then
        bg = {
          t.card[1] * 0.82 + pColor[1] * 0.18,
          t.card[2] * 0.82 + pColor[2] * 0.18,
          t.card[3] * 0.82 + pColor[3] * 0.18,
          0.90,
        }
        edge = { pColor[1], pColor[2], pColor[3], 1 }
      else
        edge = { 0.78, 0.64, 0.38, 0.95 }
      end
    end
    frame:SetBackdropColor(bg[1], bg[2], bg[3], bg[4] or 1)
    frame:SetBackdropBorderColor(edge[1], edge[2], edge[3], kind == "user" and 0.65 or (edge[4] or 1))
  end

  if kind == "ai" or kind == "chooser" then
    frame.stripe = type(frame.stripe) == "table" and frame.stripe or frame:CreateTexture(nil, "ARTWORK")
    frame.stripe:ClearAllPoints()
    if kind == "chooser" then
      frame.stripe:SetPoint("TOPLEFT", 4, -4)
      frame.stripe:SetPoint("TOPRIGHT", -4, -4)
      frame.stripe:SetHeight(isActive and 4 or 3)
      self.PaintColor(frame.stripe, pColor, isActive and 1 or 0.9)
    else
      frame.stripe:SetPoint("TOPLEFT", 3, -3)
      frame.stripe:SetPoint("BOTTOMLEFT", 3, 3)
      frame.stripe:SetWidth(2)
      self.PaintColor(frame.stripe, pColor, 0.8)
    end
    frame.stripe:Show()
  elseif type(frame.stripe) == "table" then
    frame.stripe:Hide()
  end
end

-- Round portrait button using TempPortraitAlphaMask (never SetPortraitToTexture).
function Theme:CreatePortrait(parent, size, opts)
  if not self.initialized then self:Init() end
  size = size or 40
  local b = CreateFrame("Button", nil, parent)
  b:SetSize(size, size)
  if self.mode == "daylight" then
    local rim = b:CreateTexture(nil, "BACKGROUND")
    rim:SetPoint("TOPLEFT", -2, 2)
    rim:SetPoint("BOTTOMRIGHT", 2, -2)
    local rimColor = (opts and opts.persona and opts.persona.colors and opts.persona.colors.accent) or self.tokens.persona
    self.PaintColor(rim, rimColor, 0.75)
    self.MaskCircle(b, rim)
    local icon = b:CreateTexture(nil, "ARTWORK")
    icon:SetAllPoints()
    self.MaskCircle(b, icon)
    b.icon, b.rim = icon, rim
  else
    local disc = b:CreateTexture(nil, "BACKGROUND")
    disc:SetTexture("Interface\\Minimap\\UI-Minimap-Background")
    disc:SetSize(size * 0.88, size * 0.88)
    disc:SetPoint("CENTER", 0, 0)
    disc:SetVertexColor(0.04, 0.04, 0.04, 1)
    local icon = b:CreateTexture(nil, "ARTWORK")
    icon:SetSize(size * 0.76, size * 0.76)
    icon:SetPoint("CENTER", 0, 0)
    self.MaskCircle(b, icon)
    local ring = b:CreateTexture(nil, "OVERLAY")
    ring:SetTexture("Interface\\Minimap\\MiniMap-TrackingBorder")
    ring:SetSize(size * 1.92, size * 1.92)
    ring:SetPoint("TOPLEFT", -size * 0.12, size * 0.12)
    b.icon, b.ring, b.disc = icon, ring, disc
  end
  local p = (opts and opts.persona) or (ns.Personas and ns.Personas:Current())
  if p and ns.Personas and ns.Personas.SetPortrait then
    ns.Personas.SetPortrait(b.icon, p)
  end
  return b
end

function Theme:CreateSpinner(parent, size)
  if not self.initialized then self:Init() end
  size = size or 12
  local t
  if self.mode == "daylight" then
    t = self:CallAPI("Icon", parent, "gear-small.png", size, self.tokens.persona)
  end
  if not t then
    t = parent:CreateTexture(nil, "ARTWORK")
    t:SetTexture("Interface\\Icons\\INV_Misc_Gear_01")
    t:SetSize(size, size)
    t:SetPoint("TOPLEFT", parent, "TOPLEFT", 0, 0)
    if t.SetVertexColor and self.tokens.persona then
      local c = self.tokens.persona
      t:SetVertexColor(c[1], c[2], c[3], 1)
    end
    self.MaskCircle(parent, t)
  end
  self.spinners[t] = true
  return t
end

function Theme:CreateStatusBar(parent)
  if not self.initialized then self:Init() end
  local bar
  if self.mode == "daylight" then
    bar = self:CallAPI("ProgressBar", parent, 6)
    if bar then self:CallAPI("BarAccent", bar, 1) end
  end
  if not bar then
    bar = CreateFrame("StatusBar", nil, parent)
    if bar.SetStatusBarTexture then pcall(bar.SetStatusBarTexture, bar, "Interface\\TargetingFrame\\UI-StatusBar") end
    if bar.SetStatusBarColor then pcall(bar.SetStatusBarColor, bar, 0.12, 0.85, 0.16) end
    bar:SetHeight(8)
    local bg = bar:CreateTexture(nil, "BACKGROUND")
    bg:SetAllPoints()
    bg:SetColorTexture(0, 0, 0, 0.65)
    bar.bg = bg
  end
  if bar.SetMinMaxValues then bar:SetMinMaxValues(0, 1) end
  return bar
end

-- DaylightUI's grip drags itself (start size + mouse travel, clamped to the
-- screen, top-left pinned; not StartSizing, which can jump to a huge size on
-- WoW Forever 1.60.1). It is marked `managed`: the owner must not replace its
-- mouse scripts, and gets the result through frame.OnGripResized(w, h) and
-- frame.OnGripReset() (right-click).
Theme.GRIP_MIN_W, Theme.GRIP_MIN_H = 580, 420
function Theme:CreateGrip(frame)
  if not self.initialized then self:Init() end
  if self.mode == "daylight" then
    local g = self:CallAPI("Grip", frame, {
      min = { self.GRIP_MIN_W, self.GRIP_MIN_H },
      set = function(w, h) if frame.OnGripResized then frame.OnGripResized(w, h) end end,
      reset = function() if frame.OnGripReset then frame.OnGripReset() end end,
    })
    if g then
      g.managed = true
      self.used.grip = "DaylightUI.API.Grip"
      return g
    end
  end
  local g = CreateFrame("Button", nil, frame)
  g:SetSize(16, 16)
  g:SetPoint("BOTTOMRIGHT", -6, 6)
  g:SetFrameLevel((frame:GetFrameLevel() or 1) + 12)
  g:SetNormalTexture(self.GRIP_ART .. "-Up")
  g:SetHighlightTexture(self.GRIP_ART .. "-Highlight")
  g:SetPushedTexture(self.GRIP_ART .. "-Down")
  self.used.grip = "blizzard"
  return g
end

function Theme:CreatePill(parent, label, iconPath)
  if not self.initialized then self:Init() end
  local pill
  if self.mode == "daylight" then
    pill = self:CallAPI("Chip", parent, label or "")
  end
  if not pill then
    pill = CreateFrame("Frame", nil, parent, BACKDROP)
    if pill.SetBackdrop then
      pill:SetBackdrop({
        bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
        edgeSize = 8, insets = { left = 2, right = 2, top = 2, bottom = 2 },
      })
      pill:SetBackdropColor(0, 0, 0, 0.52)
      pill:SetBackdropBorderColor(0.55, 0.48, 0.34, 0.85)
    end
    local icon = pill:CreateTexture(nil, "ARTWORK")
    icon:SetSize(12, 12)
    icon:SetPoint("LEFT", 4, 0)
    if icon.SetTexCoord then icon:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
    pill.icon = icon
    local fs = self:CreateText(pill, "tiny", self.tokens.label)
    fs:SetPoint("LEFT", icon, "RIGHT", 4, 0)
    pill.text = fs
  elseif type(pill.icon) ~= "table" then
    -- DaylightUI's chip centres its label and FitWidth()s with no room for an
    -- icon: move the label right of ours, and size it with Theme:PillWidth.
    local icon = pill:CreateTexture(nil, "ARTWORK")
    icon:SetSize(12, 12)
    icon:SetPoint("LEFT", 4, 0)
    pill.icon = icon
    if type(pill.text) == "table" and pill.text.ClearAllPoints then
      pill.text:ClearAllPoints()
      pill.text:SetPoint("LEFT", icon, "RIGHT", 4, 0)
      if pill.text.SetJustifyH then pill.text:SetJustifyH("LEFT") end
    end
  end
  if pill.EnableMouse then pill:EnableMouse(false) end -- display-only
  if type(pill.text) == "table" and pill.text.SetText then pill.text:SetText(label or "") end
  if type(pill.icon) == "table" and iconPath then pill.icon:SetTexture(iconPath) end
  return pill
end

-- Width for a pill from CreatePill: 4 px inset + 12 px icon + 4 px gap + label
-- + right padding (10 px, matching DaylightUI's chip padding).
function Theme:PillWidth(pill, label)
  local tw = pill and pill.text and pill.text.GetStringWidth and pill.text:GetStringWidth()
  if type(tw) ~= "number" or tw <= 0 then tw = #(label or "") * 6 end
  return math.floor(4 + 12 + 4 + tw + 10 + 0.5)
end

function Theme:CreateChip(parent, label, onClick)
  if not self.initialized then self:Init() end
  local chip
  if self.mode == "daylight" then
    chip = self:CallAPI("Chip", parent, label or "")
  end
  if not chip then
    chip = CreateFrame("Button", nil, parent, BACKDROP)
    if chip.SetBackdrop then
      chip:SetBackdrop({
        bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
        edgeSize = 10, insets = { left = 2, right = 2, top = 2, bottom = 2 },
      })
      chip:SetBackdropColor(0.08, 0.06, 0.02, 0.78)
      chip:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.82)
    end
    local icon = chip:CreateTexture(nil, "ARTWORK")
    icon:SetTexture("Interface\\GossipFrame\\GossipGossipIcon")
    icon:SetSize(13, 13)
    icon:SetPoint("LEFT", 5, 0)
    chip.icon = icon
    local fs = self:CreateText(chip, "small", self.tokens.title)
    -- Bounded on both sides and on one line: a question longer than the chip
    -- ends in "..." instead of running into the next chip (full text on hover).
    fs:SetPoint("LEFT", icon, "RIGHT", 4, 0)
    fs:SetPoint("RIGHT", chip, "RIGHT", -6, 0)
    if fs.SetJustifyH then fs:SetJustifyH("LEFT") end
    if fs.SetWordWrap then fs:SetWordWrap(false) end
    chip.text = fs
    chip:SetScript("OnEnter", function(s)
      local q = s.question
      local full = s.text.GetUnboundedStringWidth and s.text:GetUnboundedStringWidth() or 0
      if type(q) == "string" and full > (s.text:GetWidth() or 0) + 1 and GameTooltip then
        GameTooltip:SetOwner(s, "ANCHOR_TOP")
        GameTooltip:SetText(q, 1, 1, 1, 1, true)
        GameTooltip:Show()
      end
    end)
    chip:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
    local hl = chip:CreateTexture(nil, "HIGHLIGHT")
    hl:SetTexture(self.ROW_HIGHLIGHT)
    if hl.SetBlendMode then hl:SetBlendMode("ADD") end
    hl:SetAllPoints()
    hl:SetVertexColor(1, 0.82, 0.3, 0.35)
  end
  if type(chip.text) == "table" and chip.text.SetText then chip.text:SetText(label or "") end
  if onClick then chip:SetScript("OnClick", onClick) end
  return chip
end

local function attachSubDot(self, f)
  local subDot = f:CreateTexture(nil, "OVERLAY")
  subDot:SetSize(7, 7)
  subDot:SetPoint("RIGHT", f.sub, "LEFT", -5, 0)
  self.MaskCircle(f, subDot)
  f.subDot = subDot
end

function Theme:CreateWindowShell(name, w, h, onClose)
  if not self.initialized then self:Init() end
  local p = ns.Personas and ns.Personas:Current() or { fullName = "Fizzi Sparkwrench" }

  if self.mode == "daylight" then
    local f = CreateFrame("Frame", name, UIParent)
    f:SetSize(w, h)
    local function skinWindow(frame)
      Theme:CallAPI("Skin", frame, { window = true, bgAlpha = 1 })
    end
    skinWindow(f)
    f:HookScript("OnSizeChanged", skinWindow)
    local line = f:CreateTexture(nil, "ARTWORK")
    line:SetHeight((self.api and self.api.LINE) or 2)
    line:SetPoint("TOPLEFT", 6, -2)
    line:SetPoint("TOPRIGHT", -6, -2)
    self:CallAPI("PaintAccent", line, 0.7)
    f.topAccentLine = line

    local pb = self:CreatePortrait(f, 40)
    pb:SetPoint("TOPLEFT", 16, -8)
    f.portraitBtn, f.portraitTex = pb, pb.icon

    f.titleFS = self:CreateText(f, "title", self.tokens.title)
    f.titleFS:SetPoint("TOPLEFT", pb, "TOPRIGHT", 10, -2)
    f.titleFS:SetText(p.fullName or p.name or "")

    f.sub = self:CreateText(f, "small", self.tokens.label)
    f.sub:SetPoint("TOPLEFT", f.titleFS, "BOTTOMLEFT", 12, -4)
    attachSubDot(self, f)

    f.closeBtn = self:CreateCloseButton(f, onClose)
    if f.closeBtn then f.closeBtn:SetPoint("TOPRIGHT", -9, -15) end

    local rule = self:CallAPI("Rule", f)
    if not rule then
      rule = f:CreateTexture(nil, "ARTWORK")
      rule:SetHeight(1)
      self.PaintColor(rule, self.tokens.line)
    end
    rule:SetPoint("TOPLEFT", 1, -56)
    rule:SetPoint("TOPRIGHT", -1, -56)
    f.rule = rule

    f.grip = self:CreateGrip(f)
    f.headerH, f.padL, f.padR, f.padB = 57, 8, -8, 8
    f.shellType = "DaylightUI.API.Skin"
    self.used.window = f.shellType
    return f
  end

  -- Blizzard mode: genuine ButtonFrameTemplate / PortraitFrameTemplate when available.
  local f, usedTpl
  for _, tpl in ipairs({ "ButtonFrameTemplate", "PortraitFrameTemplate" }) do
    if self:HasTemplate(tpl, "Frame", "CloseButton") then
      local ok, made = pcall(CreateFrame, "Frame", name, UIParent, tpl)
      if ok and made and (type(made.CloseButton) == "table" or type(made.NineSlice) == "table" or type(made.Inset) == "table") then
        f, usedTpl = made, tpl
        break
      end
    end
  end

  if f then
    f:SetSize(w, h)
    if type(f.Inset) == "table" and f.Inset.Hide then f.Inset:Hide() end
    if usedTpl == "ButtonFrameTemplate" and ButtonFrameTemplate_HideButtonBar then
      pcall(ButtonFrameTemplate_HideButtonBar, f)
    end
    local tex
    if f.GetPortrait then
      local ok, t = pcall(f.GetPortrait, f)
      if ok and type(t) == "table" then tex = t end
    end
    if not tex then
      local pc = type(f.PortraitContainer) == "table" and f.PortraitContainer
      tex = (pc and type(pc.portrait) == "table" and pc.portrait) or (type(f.portrait) == "table" and f.portrait) or nil
    end
    local pb = CreateFrame("Button", nil, f)
    if tex then
      self.MaskCircle((tex.GetParent and tex:GetParent()) or f, tex)
      if ns.Personas and ns.Personas.SetPortrait then ns.Personas.SetPortrait(tex, p) end
      pb:SetAllPoints(tex)
      f.portraitTex = tex
    else
      local own = self:CreatePortrait(f, 56)
      own:SetPoint("TOPLEFT", -6, 8)
      pb:SetAllPoints(own)
      f.portraitTex = own.icon
    end
    pb:SetFrameLevel((f:GetFrameLevel() or 1) + 20)
    f.portraitBtn = pb

    local titleObj = (type(f.TitleText) == "table" and f.TitleText)
      or (type(f.TitleContainer) == "table" and type(f.TitleContainer.TitleText) == "table" and f.TitleContainer.TitleText)
      or nil
    if f.SetTitle then
      pcall(f.SetTitle, f, p.fullName or p.name or "")
    elseif titleObj then
      titleObj:SetText(p.fullName or p.name or "")
    end
    if not titleObj then
      titleObj = self:CreateText(f, "title", self.tokens.title)
      titleObj:SetPoint("TOPLEFT", 64, -14)
      titleObj:SetText(p.fullName or p.name or "")
    end
    f.titleFS = titleObj
    f.closeBtn = (type(f.CloseButton) == "table" and f.CloseButton) or self:CreateCloseButton(f, onClose)
    if f.closeBtn and onClose then f.closeBtn:SetScript("OnClick", onClose) end
    f.sub = self:CreateText(f, "small", self.tokens.label)
    f.sub:SetPoint("TOPLEFT", 76, -32)
    attachSubDot(self, f)
    f.grip = self:CreateGrip(f)
    f.headerH, f.padL, f.padR, f.padB = 58, 10, -10, 10
    f.shellType = usedTpl
    self.used.window = usedTpl
    return f
  end

  -- Fallback Blizzard dialog chrome when portrait templates are unavailable (e.g., headless tests).
  f = CreateFrame("Frame", name, UIParent, BACKDROP)
  f:SetSize(w, h)
  local base = f:CreateTexture(nil, "BACKGROUND", nil, -8)
  base:SetPoint("TOPLEFT", 6, -6)
  base:SetPoint("BOTTOMRIGHT", -6, 6)
  base:SetColorTexture(0.06, 0.055, 0.05, 0.97)
  if fileExists(self.ROCK) then
    local rock = f:CreateTexture(nil, "BACKGROUND", nil, -7)
    rock:SetPoint("TOPLEFT", 6, -6)
    rock:SetPoint("BOTTOMRIGHT", -6, 6)
    rock:SetTexture(self.ROCK, "REPEAT", "REPEAT")
    if rock.SetHorizTile then rock:SetHorizTile(true); rock:SetVertTile(true) end
    rock:SetVertexColor(0.55, 0.55, 0.55, 1)
  end
  if f.SetBackdrop then
    local edge = fileExists(self.DIALOG_BORDER) and self.DIALOG_BORDER or self.DIALOG_BORDER_ALT
    f:SetBackdrop({ edgeFile = edge, edgeSize = 26, insets = { left = 6, right = 6, top = 6, bottom = 6 } })
  end
  local pb = self:CreatePortrait(f, 58)
  pb:SetPoint("TOPLEFT", -8, 10)
  pb:SetFrameLevel((f:GetFrameLevel() or 1) + 20)
  f.portraitBtn, f.portraitTex = pb, pb.icon
  f.titleFS = self:CreateText(f, "title", self.tokens.title)
  f.titleFS:SetPoint("TOPLEFT", 64, -14)
  f.titleFS:SetText(p.fullName or p.name or "")
  f.sub = self:CreateText(f, "small", self.tokens.label)
  f.sub:SetPoint("TOPLEFT", 76, -32)
  attachSubDot(self, f)
  f.closeBtn = self:CreateCloseButton(f, onClose)
  if f.closeBtn then f.closeBtn:SetPoint("TOPRIGHT", -4, -4) end
  f.grip = self:CreateGrip(f)
  f.headerH, f.padL, f.padR, f.padB = 58, 12, -12, 12
  f.shellType = "blizzard-fallback"
  self.used.window = f.shellType
  return f
end

function Theme:CreateDialogShell(name, w, h, onClose, opts)
  if not self.initialized then self:Init() end
  opts = opts or {}
  local f = CreateFrame("Frame", name, UIParent, BACKDROP)
  f:SetSize(w, h)
  if opts.strata then f:SetFrameStrata(opts.strata) end
  if opts.clamped ~= false and (opts.clamped ~= nil or opts.movable or opts.strata) then
    f:SetClampedToScreen(true)
  end
  if opts.movable then
    f:SetMovable(true)
    f:EnableMouse(true)
    f:RegisterForDrag("LeftButton")
    f:SetScript("OnDragStart", f.StartMoving)
    f:SetScript("OnDragStop", f.StopMovingOrSizing)
  end
  if self.mode == "daylight" then
    self:CallAPI("Skin", f, { window = true })
    local line = f:CreateTexture(nil, "ARTWORK")
    line:SetHeight((self.api and self.api.LINE) or 2)
    line:SetPoint("TOPLEFT", 6, -2)
    line:SetPoint("TOPRIGHT", -6, -2)
    self:CallAPI("PaintAccent", line, 0.7)
    f.topAccentLine = line
    f.closeBtn = self:CreateCloseButton(f, onClose)
    if f.closeBtn then f.closeBtn:SetPoint("TOPRIGHT", -8, -10) end
  else
    local base = f:CreateTexture(nil, "BACKGROUND", nil, -8)
    base:SetPoint("TOPLEFT", 6, -6)
    base:SetPoint("BOTTOMRIGHT", -6, 6)
    base:SetColorTexture(0.06, 0.055, 0.05, 0.97)
    if f.SetBackdrop then
      local edge = fileExists(self.DIALOG_BORDER) and self.DIALOG_BORDER or self.DIALOG_BORDER_ALT
      f:SetBackdrop({ edgeFile = edge, edgeSize = 26, insets = { left = 6, right = 6, top = 6, bottom = 6 } })
    end
    f.closeBtn = self:CreateCloseButton(f, onClose)
    if f.closeBtn then f.closeBtn:SetPoint("TOPRIGHT", -3, -3) end
  end
  f.title = self:CreateText(f, "head", self.tokens.title)
  f.title:SetPoint("TOPLEFT", 16, -14)
  f:Hide()
  self:RegisterDismissible(f, { transient = opts.transient == true })
  self:OnRefresh(function()
    if Theme.mode == "daylight" and type(f.topAccentLine) == "table" then
      Theme:CallAPI("PaintAccent", f.topAccentLine, 0.7)
    end
    if type(f.title) == "table" then Theme.Ink(f.title, Theme.tokens.title) end
  end)
  return f
end

-- Flat context menu (MenuUtil on Blizzard / API.Menu on DaylightUI; NEVER EasyMenu).
function Theme:OpenMenu(owner, title, items, onPick)
  if not self.initialized then self:Init() end
  local keys, values = {}, {}
  for _, item in ipairs(items or {}) do
    keys[#keys + 1] = item.key
    values[item.key] = item.label
  end
  if self.mode == "daylight" and self.api and type(self.api.Menu) == "function" then
    self.used.menu = "DaylightUI.API.Menu"
    self:CallAPI("Menu", owner, keys, values, nil, onPick, 240)
    return "DaylightUI.API.Menu"
  end
  if MenuUtil and type(MenuUtil.CreateContextMenu) == "function" then
    local ok = pcall(MenuUtil.CreateContextMenu, owner, function(_, root)
      if root and root.CreateTitle and title then root:CreateTitle(title) end
      for _, item in ipairs(items or {}) do
        if root and root.CreateButton then
          local k = item.key
          root:CreateButton(item.label, function()
            if onPick then onPick(k) end
          end)
        end
      end
    end)
    if ok then
      self.used.menu = "MenuUtil"
      return "MenuUtil"
    end
  end
  -- Lightweight flat fallback menu when neither API.Menu nor MenuUtil is available.
  if self.fallbackMenu and self.fallbackMenu:IsShown() and self.fallbackMenu.owner == owner then
    self.fallbackMenu:Hide()
    return "fallback"
  end
  local m = self.fallbackMenu
  if not m then
    m = CreateFrame("Frame", "ForeverAICompanionFlatMenu", UIParent, BACKDROP)
    m:SetFrameStrata("FULLSCREEN_DIALOG")
    m:SetClampedToScreen(true)
    m.rows = {}
    m:Hide()
    self:RegisterDismissible(m, { transient = true })
    self.fallbackMenu = m
  end
  m.owner = owner
  if m.SetBackdrop then
    m:SetBackdrop({
      bgFile = self.WHITE, edgeFile = self.TOOLTIP_EDGE,
      edgeSize = 12, insets = { left = 3, right = 3, top = 3, bottom = 3 },
    })
    m:SetBackdropColor(0.06, 0.06, 0.07, 0.96)
    m:SetBackdropBorderColor(0.78, 0.64, 0.38, 0.9)
  end
  local y = -8
  for i, item in ipairs(items or {}) do
    local btn = m.rows[i]
    if not btn then
      btn = CreateFrame("Button", nil, m)
      btn:SetHeight(20)
      btn.text = self:CreateText(btn, "small", self.tokens.text)
      btn.text:SetPoint("LEFT", 8, 0)
      btn.text:SetPoint("RIGHT", -8, 0)
      local hl = btn:CreateTexture(nil, "HIGHLIGHT")
      hl:SetAllPoints()
      hl:SetColorTexture(1, 0.82, 0.3, 0.18)
      m.rows[i] = btn
    end
    btn:ClearAllPoints()
    btn:SetPoint("TOPLEFT", 6, y)
    btn:SetPoint("TOPRIGHT", -6, y)
    btn.text:SetText(item.label)
    local k = item.key
    btn:SetScript("OnClick", function()
      m:Hide()
      if onPick then onPick(k) end
    end)
    btn:Show()
    y = y - 22
  end
  for i = #(items or {}) + 1, #m.rows do m.rows[i]:Hide() end
  m:SetSize(230, math.max(32, -y + 6))
  m:ClearAllPoints()
  if owner then
    m:SetPoint("TOPRIGHT", owner, "BOTTOMRIGHT", 0, -2)
  else
    m:SetPoint("CENTER")
  end
  self:ShowDismissible(m)
  self.used.menu = "fallback"
  return "fallback"
end

-- Motion & animations ----------------------------------------------------------

function Theme:Fade(region, toAlpha, dur)
  if not region then return end
  if self.mode == "daylight" and self.api and type(self.api.Fade) == "function" then
    self:CallAPI("Fade", region, toAlpha, dur or "SLOW")
    return
  end
  if self.mode == "blizzard" or not self.tokens.animate then
    if region.SetAlpha then region:SetAlpha(toAlpha) end
    self.fades[region] = nil
    return
  end
  local from = (region.GetAlpha and region:GetAlpha()) or 1
  self.fades[region] = { from = from, to = toAlpha, t0 = GetTime and GetTime() or 0, dur = tonumber(dur) or 0.35 }
end

function Theme:TickSpinners(elapsed)
  if not next(self.spinners) then return end
  self.spinAngle = ((self.spinAngle or 0) - (elapsed or 0) * 3) % (math.pi * 2)
  for tex in pairs(self.spinners) do
    local visible = (not tex.IsVisible) or tex:IsVisible()
    if visible and tex.SetRotation then
      pcall(tex.SetRotation, tex, self.spinAngle)
    end
  end
end

function Theme:TickFades()
  if not next(self.fades) then return end
  local now = GetTime and GetTime() or 0
  for region, fd in pairs(self.fades) do
    local k = fd.dur > 0 and math.min(1, math.max(0, (now - fd.t0) / fd.dur)) or 1
    if region.SetAlpha then region:SetAlpha(fd.from + (fd.to - fd.from) * k) end
    if k >= 1 then self.fades[region] = nil end
  end
end

-- DaylightUI coexistence seams -------------------------------------------------

function Theme:RegisterMover(frame, key, label, defaultPoint)
  if not self.initialized then self:Init() end
  if not (self.hasDaylight and self.me and type(self.me.RegisterMover) == "function") then
    return false
  end
  -- A void return still counts as registered (only an error or `false` fails),
  -- as in the live-verified Rune Halo prototype.
  local ok, res = pcall(self.me.RegisterMover, frame, key, label, defaultPoint)
  if ok and res ~= false then
    self.used.mover = "me.RegisterMover"
    return true
  end
  return false
end

-- DaylightUI's unlock mode (/dui unlock): fn(unlocked) on every change.
function Theme:OnUnlockChanged(fn, owner)
  if not self.initialized then self:Init() end
  if not (self.hasDaylight and self.api and type(self.api.On) == "function") then
    return false
  end
  local ok = pcall(self.api.On, "UnlockChanged", fn, owner or ADDON_FOLDER)
  return ok and true or false
end

function Theme:IsUnlocked()
  if not self.initialized then self:Init() end
  return self.hasDaylight and self:CallAPI("IsUnlocked") == true or false
end

-- Sets a registered mover's wheel scale (the Rune Halo pins it to 1.0 on lock).
function Theme:SetMoverScale(key, scale)
  if not (self.hasDaylight and self.me and type(self.me.SetMoverScale) == "function") then
    return false
  end
  self:CallMe("SetMoverScale", key, scale)
  return true
end

function Theme:ResetMover(key)
  if not (self.hasDaylight and self.me and type(self.me.ResetMover) == "function") then
    return false
  end
  self:CallMe("ResetMover", key)
  return true
end

function Theme:SaveMover(key)
  if not (self.hasDaylight and self.me and type(self.me.SaveMover) == "function") then
    return false
  end
  self:CallMe("SaveMover", key)
  return true
end

function Theme:RegisterDataText(key, def)
  if not self.initialized then self:Init() end
  if not (self.hasDaylight and self.me and type(self.me.AddDataText) == "function") then
    return false
  end
  self:CallMe("AddDataText", key, def)
  return true
end

function Theme:GetDaylightFrame(name)
  if not self.initialized then self:Init() end
  if not (self.hasDaylight and self.api) then return nil end
  return self:CallAPI("GetFrame", name)
end

function Theme:IsSuppressedOverlay()
  if not self.hasDaylight or not self.api then return false end
  if self:CallAPI("IsSetupShown") == true then return true end
  if self:CallAPI("IsAfkScreen") == true then return true end
  return false
end

function Theme:StatusSummary()
  if not self.initialized then self:Init() end
  local apiVer = self.api and string.format("%d.%d", self.api.major or 0, self.api.minor or 0) or "absent"
  return string.format("theme=%s->%s (DaylightUI API %s)", tostring(self.want), tostring(self.mode), apiVer)
end
