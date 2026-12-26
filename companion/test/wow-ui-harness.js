// Shared fengari WoW UI test harness (#86).
// Provides a single geometry-faithful, WoW 1.60.1-strict mock prelude and
// configurable DaylightUI.API v1 stub used by all five UI test suites.
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_SRC } from '../src/config.js';
import { runLua } from './helpers.js';
import { MOCK_GUARDS } from './mock-guards.js';

// Effort Looks are one file each (ui/effort/<slug>.lua); the .toc is their only list.
const LOOK_FILES = fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim().replace(/\\/g, '/'))
  .filter((line) => /^ui\/effort\/[^/]+\.lua$/.test(line));

export const DEFAULT_UI_FILES = [
  'core/Locale.lua',
  'core/Json.lua',
  'core/Collect.lua',
  'transport/RuneHalo.lua',
  'transport/Uplink.lua',
  'transport/Voice.lua',
  'transport/DownlinkCodec.lua',
  'transport/Live.lua',
  'core/CharKey.lua',
  'core/Chats.lua',
  'core/Personas.lua',
  'core/WhatsNew.lua',
  'core/Proactive.lua',
  'core/AmbientSync.lua',
  'ui/Theme.lua',
  'ui/RichText.lua',
  'ui/EffortDraw.lua',
  'ui/Effort.lua',
  ...LOOK_FILES,
  'ui/Window.lua',
  'ui/Bubble.lua',
  'ui/Button.lua',
  'transport/Probe.lua',
  'core/Core.lua',
  'ui/Options.lua',
];

const SURFACE_EXCLUDED = new Set(['core/Proactive.lua', 'core/AmbientSync.lua', 'ui/RichText.lua']);
export const SURFACE_UI_FILES = DEFAULT_UI_FILES.filter((f) => !SURFACE_EXCLUDED.has(f));

const RICH_EXCLUDED = new Set(['core/WhatsNew.lua', 'core/Proactive.lua', 'core/AmbientSync.lua', 'ui/Options.lua']);
export const RICH_UI_FILES = DEFAULT_UI_FILES.filter((f) => !RICH_EXCLUDED.has(f));

// Configurable DaylightUI.API v1 stub for dual-theme tests.
export function createDaylightMock() {
  return `
  MenuUtil = MenuUtil or { CreateContextMenu = function() end }
  SKIN_SIZES = SKIN_SIZES or {}
  SKIN_CALLS = SKIN_CALLS or {}
  local _duiMe = {
    OwnFonts = function() end,
    RegisterPlugin = function() end,
    RegisterMover = function() return true end,
    AddDataText = function() return true end,
    On = function() end,
  }
  DaylightUI = {
    API = {
      Version = 1.32,
      major = 1,
      minor = 32,
      LINE = 2,
      For = function() return _duiMe end,
      Colors = function()
        return {
          VALUE = { 1, 1, 1, 1 },
          TEXT = { 0.9, 0.9, 0.9, 1 },
          LABEL = { 0.7, 0.7, 0.7, 1 },
          OFF = { 0.5, 0.5, 0.5, 1 },
          GOOD = { 0.2, 0.9, 0.4, 1 },
          WARN = { 1, 0.8, 0.2, 1 },
          BAD = { 1, 0.3, 0.3, 1 },
        }
      end,
      Accent = function() return 0.9, 0.7, 0.2 end,
      CardColors = function()
        return {
          card = { 0.1, 0.1, 0.1, 1 },
          cardEdge = { 0.2, 0.2, 0.2, 1 },
          sidebar = { 0.12, 0.12, 0.12, 1 },
          stage = { 0.1, 0.1, 0.1, 1 },
          control = { 0.2, 0.2, 0.2, 1 },
          line = { 0.25, 0.25, 0.25, 1 },
        }
      end,
      MotionOn = function() return true end,
      Skin = function(f, opts)
        f.skinned = true
        SKIN_SIZES[#SKIN_SIZES + 1] = { name = f.name, w = f:GetWidth(), h = f:GetHeight() }
        SKIN_CALLS[#SKIN_CALLS + 1] = {
          frame = f,
          name = f.name,
          opts = opts,
          window = opts and opts.window,
          bgAlpha = opts and opts.bgAlpha,
          w = f:GetWidth(),
          h = f:GetHeight(),
        }
      end,
      PaintAccent = function() end,
      Media = function(_, name) return "media/" .. tostring(name) end,
      Text = function(p)
        local fs = p:CreateFontString()
        fs.fontSize = FONT_SIZE
        return fs
      end,
      -- Like DaylightUI's W.DressButton: the label is its own FontString, b.text.
      Button = function(p, lbl)
        local b = CreateFrame("Button", nil, p)
        b.text = b:CreateFontString()
        b.text:SetText(lbl)
        return b
      end,
      MainButton = function(b) return b end,
      Close = function(p, fn)
        local b = CreateFrame("Button", nil, p)
        if fn then b:SetScript("OnClick", fn) end
        return b
      end,
      Input = function(p) return CreateFrame("EditBox", nil, p) end,
      Menu = function(owner, keys, values, cur, onPick)
        local items = {}
        for _, k in ipairs(keys or {}) do
          items[#items + 1] = {
            key = k,
            label = values and values[k] or k,
            fn = function() if onPick then onPick(k) end end,
          }
        end
        MENU_CALLS[#MENU_CALLS + 1] = { owner = owner, dui = true, items = items }
      end,
      Rule = function(p) return p:CreateTexture() end,
      Font = function() return "Fonts\\\\Custom.ttf" end,
      -- Records opts and installs its own drag handlers, like DaylightUI's Win.Grip.
      Grip = function(p, opts)
        GRIP_OPTS = opts
        local g = CreateFrame("Button", nil, p)
        DUI_DOWN, DUI_UP = function() end, function() end
        g:SetScript("OnMouseDown", DUI_DOWN)
        g:SetScript("OnMouseUp", DUI_UP)
        return g
      end,
      Chip = function(p, lbl)
        local c = CreateFrame("Button", nil, p)
        c.text = c:CreateFontString()
        c.text:SetPoint("CENTER", c, "CENTER", 0, 0)
        c.text:SetText(lbl)
        c.FitWidth = function() c:SetWidth(math.floor(c.text:GetStringWidth() + 22 + 0.5)) end
        return c
      end,
      Fade = function(r, a) if r and r.SetAlpha then r:SetAlpha(a) end end,
      ProgressBar = function(p) return CreateFrame("StatusBar", nil, p) end,
      BarAccent = function() end,
    },
  }
`;
}

export const DUI_MOCK = createDaylightMock();

// Builds the shared WoW UI mock Lua prelude.
// Geometry-faithful layout and strict WoW 1.60.1 guards are ON by default.
export function createWowUiPrelude({
  daylight = false,
  buttonFrameTpl = false,
  fontSize = 12,
  screenWidth = 1280,
  screenHeight = 720,
  forbidUnitHealth = false,
  menuUtil = false,
} = {}) {
  return `
  ${MOCK_GUARDS}
  unpack = unpack or table.unpack
  FONT_SIZE = FONT_SIZE or ${fontSize}
  MOCK_BUTTON_FRAME_TPL = ${buttonFrameTpl ? 'true' : 'false'}
  SECURE_TEMPLATES = {}
  LUA_SECURE_TEMPLATES = SECURE_TEMPLATES
  PROTECTED_CALLS = 0
  STATUS_BARS = 0
  REGISTERED_EVENTS = {}
  HEALTH_CALLS = 0
  TEXTURES = {}
  FRAMES = {}
  MENU_CALLS = {}
  MISSING_ICONS = {}
  SKIN_SIZES = {}
  SKIN_CALLS = {}
  CHAT_LINES = {}
  RELOADS = 0
  RAISE_LOG = {}

  -- One method table and one lookup function for every region: a test run makes
  -- thousands of textures.
  local newMockRegion
  local methods = {
    SetPoint = function(self, p, ...)
      MOCK_GUARD.SetPoint(p, ...)
      local rel, rp, x, y = ...
      if type(rel) == "number" then
        x, y, rel, rp = rel, rp, nil, nil
      elseif type(rp) == "number" then
        x, y, rp = rp, x, nil
      end
      self.points[#self.points + 1] = { p = p, rel = rel, rp = rp, x = x or 0, y = y or 0 }
      self.pointCalls = self.pointCalls + 1
      self.anchored = true
    end,
    GetPoint = function(self, idx)
      local pt = self.points[idx or 1]
      if pt then return pt.p, pt.rel, pt.rp, pt.x or 0, pt.y or 0 end
      return nil
    end,
    ClearAllPoints = function(self)
      self.points = {}
      rawset(self, "allPointsTo", nil)
    end,
    SetAllPoints = function(self, rel)
      self.anchored = true
      self.allPointsTo = rel
      self.points = {
        { p = "TOPLEFT", rel = rel, rp = "TOPLEFT", x = 0, y = 0 },
        { p = "BOTTOMRIGHT", rel = rel, rp = "BOTTOMRIGHT", x = 0, y = 0 },
      }
      self.pointCalls = self.pointCalls + 1
    end,
    SetAttribute = function(self, k, v)
      local a = rawget(self, "attrs") or {}
      rawset(self, "attrs", a)
      a[k] = v
    end,
    GetAttribute = function(self, k)
      local a = rawget(self, "attrs")
      return a and a[k]
    end,
    SetSize = function(self, w, h)
      MOCK_GUARD.SetSize(w, h)
      self.w = w
      self.h = h
      self.heightLog[#self.heightLog + 1] = h
    end,
    SetWidth = function(self, w) MOCK_GUARD.SetWidth(w); self.w = w end,
    SetHeight = function(self, h)
      MOCK_GUARD.SetHeight(h)
      self.h = h
      self.heightLog[#self.heightLog + 1] = h
    end,
    GetWidth = function(self) return self.w end,
    GetHeight = function(self) return self.h end,
    GetLeft = function(self) return rawget(self, "leftVal") end,
    GetRight = function(self) return rawget(self, "rightVal") end,
    GetBottom = function(self)
      local explicit = rawget(self, "bottomVal")
      if explicit ~= nil then return explicit end
      local pt = self.points[1]
      if pt and pt.p == "BOTTOM" and pt.rel and pt.rel.GetBottom then
        local relB = pt.rel:GetBottom() or 0
        return relB + (pt.y or 0)
      end
      return nil
    end,
    GetTop = function(self)
      local explicit = rawget(self, "topVal")
      if explicit ~= nil then return explicit end
      local b = self:GetBottom()
      if b ~= nil and self.h > 0 then return b + self.h end
      return nil
    end,
    GetCenter = function(self) return rawget(self, "cx"), rawget(self, "cy") end,
    GetEffectiveScale = function(self) return rawget(self, "effScale") or 1 end,
    GetScale = function(self) return rawget(self, "scale") or 1 end,
    SetScale = function(self, s) rawset(self, "scale", s) end,
    Show = function(self)
      self.shown = true
      if self.scripts.OnShow then self.scripts.OnShow(self) end
    end,
    Hide = function(self)
      self.shown = false
      if self.scripts.OnHide then self.scripts.OnHide(self) end
    end,
    IsShown = function(self) return self.shown == true end,
    IsVisible = function(self)
      local ov = rawget(self, "visibleOverride")
      if ov ~= nil then return ov end
      return self.shown == true
    end,
    SetShown = function(self, v)
      if v then self:Show() else self:Hide() end
    end,
    SetEnabled = function(self, v) self.enabled = v and true or false end,
    IsEnabled = function(self) return self.enabled ~= false end,
    Enable = function(self) self.enabled = true end,
    Disable = function(self) self.enabled = false end,
    EnableMouse = function(self, v) self.mouseEnabled = (v ~= false) end,
    IsMouseEnabled = function(self) return self.mouseEnabled ~= false end,
    IsMouseOver = function(self) return rawget(self, "mouseOver") == true end,
    SetParent = function(self, p) self.parent = p end,
    GetParent = function(self) return self.parent end,
    GetChildren = function(self) return unpack(self.children or {}) end,
    GetName = function(self) return self.name end,
    GetObjectType = function(self) return self.kind end,
    IsObjectType = function(self, k) return self.kind == k end,
    SetFrameStrata = function(self, s) self.strata = s end,
    GetFrameStrata = function(self) return self.strata end,
    SetFrameLevel = function(self, lv) self.level = lv end,
    GetFrameLevel = function(self) return self.level or 1 end,
    SetClampedToScreen = function(self, v) self.clampedToScreen = v and true or false end,
    SetMovable = function(self, v) self.movable = v and true or false end,
    SetResizable = function(self, v) self.resizable = v and true or false end,
    SetToplevel = function(self, v) self.toplevel = v and true or false end,
    Raise = function(self)
      self.raiseCount = (self.raiseCount or 0) + 1
      RAISE_LOG[#RAISE_LOG + 1] = self.name or self
    end,
    SetText = function(self, txt) self.textValue = txt ~= nil and tostring(txt) or "" end,
    GetText = function(self) return self.textValue or "" end,
    SetMultiLine = function(self, v) self.multiLine = v end,
    SetAutoFocus = function(self, v) self.autoFocus = v end,
    SetMaxLetters = function(self, n) self.maxLetters = n end,
    SetFocus = function(self)
      self.focused = true
      if self.scripts.OnEditFocusGained then self.scripts.OnEditFocusGained(self) end
    end,
    ClearFocus = function(self)
      local was = self.focused == true
      self.focused = false
      if was and self.scripts.OnEditFocusLost then self.scripts.OnEditFocusLost(self) end
    end,
    HasFocus = function(self) return self.focused == true end,
    HighlightText = function(self) self.highlighted = true end,
    SetTextColor = function(self, r, g, b, a) self.textColor = { r, g, b, a } end,
    SetJustifyH = function(self, v) self.justifyH = v end,
    SetJustifyV = function(self, v) self.justifyV = v end,
    SetSpacing = function(self, s) self.spacing = s or 0 end,
    SetWordWrap = function(self, v) self.wordWrap = v end,
    SetMaxLines = function(self, n) self.maxLines = n end,
    SetColorTexture = function(self, r, g, b, a)
      self.color = { r, g, b, a }
      self.tex = "COLOR"
    end,
    SetVertexColor = function(self, r, g, b, a)
      MOCK_GUARD.SetVertexColor(r, g, b, a)
      self.vertexColor = { r, g, b, a }
    end,
    SetVertexOffset = function(self, v, x, y)
      MOCK_GUARD.SetVertexOffset(v, x, y)
      local o = rawget(self, "offsets") or {}
      rawset(self, "offsets", o)
      o[v] = { x, y }
    end,
    SetBlendMode = function(self, m) rawset(self, "blend", m) end,
    SetDesaturated = function(self, on) rawset(self, "desaturated", on) end,
    SetTexture = function(self, tex)
      self.texture = tex
      self.tex = tex
      self.atlas = nil
    end,
    GetTexture = function(self) return self.tex end,
    GetTextureFileID = function(self)
      if type(self.tex) ~= "string" or self.tex == "" then return nil end
      if GetFileIDFromPath then return GetFileIDFromPath(self.tex) end
      return 123456
    end,
    SetAtlas = function(self, a)
      self.atlas = a
      self.tex = nil
      self.texture = nil
      self.texCoords = { "ATLAS" }
    end,
    SetTexCoord = function(self, ...)
      MOCK_GUARD.SetTexCoord(...)
      self.texCoords = { ... }
    end,
    SetRotation = function(self, ang) self.rotation = ang end,
    SetAlpha = function(self, a) MOCK_GUARD.SetAlpha(a); self.alpha = a end,
    GetAlpha = function(self) return self.alpha end,
    SetHyperlinksEnabled = function(self, v) self.hyperlinksEnabled = v end,
    SetBackdrop = function(self, bd) self.backdrop = bd end,
    SetBackdropColor = function(self, r, g, b, a) self.backdropColor = { r, g, b, a } end,
    SetBackdropBorderColor = function(self, r, g, b, a) self.backdropBorderColor = { r, g, b, a } end,
    GetStringWidth = function(self)
      local best = 0
      for line in ((self.textValue or "") .. "\\n"):gmatch("(.-)\\n") do
        local lw = #line * 6
        if lw > best then best = lw end
      end
      return best
    end,
    GetUnboundedStringWidth = function(self)
      local best = 0
      for line in ((self.textValue or "") .. "\\n"):gmatch("(.-)\\n") do
        local lw = #line * 6
        if lw > best then best = lw end
      end
      return best
    end,
    -- Strictly line-proportional height: scales with explicit newlines AND wrapping width.
    GetStringHeight = function(self)
      local txt = self.textValue or ""
      local lh = (self.fontSize or FONT_SIZE) + (self.spacing or 0)
      local maxW = (self.w and self.w > 0) and self.w or 300
      local lines = 0
      for line in (txt .. "\\n"):gmatch("(.-)\\n") do
        lines = lines + math.max(1, math.ceil(math.max(1, #line * 6) / maxW))
      end
      return math.max(1, lines) * lh
    end,
    GetVerticalScrollRange = function() return 0 end,
    GetVerticalScroll = function(self) return self.vscroll or 0 end,
    SetVerticalScroll = function(self, v) self.vscroll = v end,
    SetScrollChild = function(self, c) self.scrollChild = c end,
    SetScript = function(self, ev, fn) self.scripts[ev] = fn end,
    GetScript = function(self, ev) return self.scripts[ev] end,
    HookScript = function(self, ev, fn)
      local prev = self.scripts[ev]
      self.scripts[ev] = function(...)
        if prev then prev(...) end
        if fn then fn(...) end
      end
    end,
    CreateTexture = function(self)
      local t = newMockRegion("Texture", nil, self)
      TEXTURES[#TEXTURES + 1] = t
      return t
    end,
    CreateFontString = function(self)
      local fs = newMockRegion("FontString", nil, self)
      fs.fontSize = FONT_SIZE
      return fs
    end,
    CreateMaskTexture = function(self)
      return newMockRegion("Mask", nil, self)
    end,
    AddMaskTexture = function(self, m)
      self.masks[#self.masks + 1] = m
    end,
    GetFontString = function(self)
      local fs = rawget(self, "_fs")
      if not fs then
        fs = newMockRegion("FontString", nil, self)
        fs.textValue = self.textValue
        self._fs = fs
      end
      return fs
    end,
    GetNormalTexture = function(self) return newMockRegion("Texture", nil, self) end,
    SetFontObject = function(self, fo)
      self.fontObject = fo
      if fo and fo.fontSize then self.fontSize = fo.fontSize end
    end,
    SetFont = function(self, f, sz, fl)
      self.fontArgs = { f, sz, fl }
      if sz then self.fontSize = sz end
    end,
    GetFont = function(self) return "Fonts\\\\FRIZQT__.TTF", self.fontSize or FONT_SIZE, "" end,
    SetMinMaxValues = function(self, lo, hi) self.minV, self.maxV = lo, hi end,
    SetValue = function(self, v) self.val = v end,
    GetValue = function(self) return self.val or 0 end,
    RegisterForClicks = function(self, ...) self.clicks = { ... } end,
    Click = function(self, btn)
      if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end
    end,
    RegisterEvent = function(self, ev)
      self.events[ev] = true
      REGISTERED_EVENTS[ev] = true
    end,
    UnregisterEvent = function(self, ev) self.events[ev] = nil end,
    UnregisterAllEvents = function(self) self.events = {} end,
    RegisterUnitEvent = function(self, ev)
      self.events[ev] = true
      REGISTERED_EVENTS[ev] = true
    end,
  }
  local noop = function() end
  local DATA_KEYS = {
    ScrollBar = true, CloseButton = true, Inset = true, TitleText = true,
    TitleContainer = true, PortraitContainer = true, NineSlice = true,
    Bg = true, Left = true, Right = true, FitWidth = true,
    OnGripResized = true, OnGripReset = true,
  }
  local function regionIndex(_, k)
    if methods[k] then return methods[k] end
    if type(k) == "string" and k:match("^[A-Z]") and not DATA_KEYS[k] then
      return noop
    end
    return nil
  end

  newMockRegion = function(kind, name, parent, tpl)
    if kind == "StatusBar" then STATUS_BARS = STATUS_BARS + 1 end
    if type(tpl) == "string" and tpl:find("Secure") then
      SECURE_TEMPLATES[#SECURE_TEMPLATES + 1] = tpl
    end
    local r = {
      kind = kind,
      name = name,
      parent = parent,
      tpl = tpl,
      shown = true,
      enabled = true,
      visibleOverride = nil,
      mouseEnabled = true,
      points = {},
      pointCalls = 0,
      heightLog = {},
      w = 0,
      h = 0,
      spacing = 0,
      alpha = 1,
      scripts = {},
      events = {},
      textValue = nil,
      textColor = nil,
      vertexColor = nil,
      color = nil,
      tex = nil,
      texture = nil,
      atlas = nil,
      texCoords = nil,
      rotation = 0,
      fontSize = FONT_SIZE,
      masks = {},
      children = {},
      clicks = nil,
      level = (parent and parent.level or 0) + 1,
      strata = "MEDIUM",
    }
    if parent and parent.children then
      parent.children[#parent.children + 1] = r
    end
    -- A metatable each: a test or a tool may wrap one region's lookup.
    return setmetatable(r, { __index = regionIndex })
  end

  CreateFrame = function(kind, name, parent, tpl)
    local f = newMockRegion(kind, name, parent, tpl)
    if tpl == "ButtonFrameTemplate" and MOCK_BUTTON_FRAME_TPL then
      f.CloseButton = newMockRegion("Button", nil, f)
      f.Inset = newMockRegion("Frame", nil, f)
      local pt = newMockRegion("Texture", nil, f)
      f.GetPortrait = function() return pt end
      f.TitleText = newMockRegion("FontString", nil, f)
    end
    FRAMES[#FRAMES + 1] = f
    if name then _G[name] = f end
    return f
  end

  CreateFont = function(name)
    local fo = newMockRegion("Font", name)
    fo.fontSize = FONT_SIZE
    _G[name] = fo
    return fo
  end

  GameFontNormal = newMockRegion("Font"); GameFontNormal.fontSize = FONT_SIZE
  GameFontNormalLarge = newMockRegion("Font"); GameFontNormalLarge.fontSize = FONT_SIZE + 3
  GameFontHighlight = newMockRegion("Font"); GameFontHighlight.fontSize = FONT_SIZE
  GameFontHighlightSmall = newMockRegion("Font"); GameFontHighlightSmall.fontSize = math.max(8, FONT_SIZE - 2)
  GameFontDisableSmall = newMockRegion("Font"); GameFontDisableSmall.fontSize = math.max(8, FONT_SIZE - 2)
  ChatFontNormal = newMockRegion("Font"); ChatFontNormal.fontSize = FONT_SIZE

  UIParent = newMockRegion("Frame", "UIParent")
  UIParent.w = ${screenWidth}
  UIParent.h = ${screenHeight}
  UIParent.bottomVal = 0
  WorldFrame = newMockRegion("Frame", "WorldFrame")
  Minimap = newMockRegion("Frame", "Minimap", UIParent)
  Minimap.w = 140; Minimap.h = 140; Minimap.cx = 1200; Minimap.cy = 640

  BackdropTemplateMixin = {}
  NOW = 100
  EPOCH = 1700000000
  GetTime = function() return NOW end
  time = function() return EPOCH end
  date = os.date
  GetLocale = function() return LOCALE or "enUS" end
  GetScreenWidth = function() return UIParent.w end
  GetScreenHeight = function() return UIParent.h end
  GetPhysicalScreenSize = function() return UIParent.w, UIParent.h end
  IsControlKeyDown = function() return false end
  IsShiftKeyDown = function() return false end
  IsAltKeyDown = function() return false end
  INCOMBAT = false
  InCombatLockdown = function() return INCOMBAT == true end
  UnitAffectingCombat = function() return INCOMBAT == true end
  UnitName = function(u) return u == "target" and "Hogger" or "Sharp" end
  UnitFullName = function(u) return UnitName(u), "Forever" end
  UnitExists = function(u) return u == "player" or u == "target" end
  UnitCanAttack = function() return true end
  UnitLevel = function() return 33 end
  UnitClass = function() return "Hunter", "HUNTER" end
  UnitRace = function() return "Dwarf" end
  UnitFactionGroup = function() return "Alliance" end
  UnitIsAFK = function() return false end
  GetRealmName = function() return "Forever" end
  strtrim = function(s) return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", "")) end
  table.wipe = function(t) for k in pairs(t) do t[k] = nil end end
  print = function(msg) CHAT_LINES[#CHAT_LINES + 1] = tostring(msg) end
  SlashCmdList = {}
  UISpecialFrames = {}
  DEFAULT_CHAT_FRAME = { AddMessage = function() end }
  ChatTypeInfo = { WHISPER = { r = 1, g = 0.5, b = 1 } }
  ReloadUI = function() RELOADS = RELOADS + 1 end
  GetFileIDFromPath = function(p)
    if MISSING_ICONS[p] then return nil end
    return 123456
  end
  C_Texture = {
    GetAtlasInfo = function(name)
      return { file = 99999, width = 64, height = 64, leftTexCoord = 0, rightTexCoord = 1, topTexCoord = 0, bottomTexCoord = 1, name = name }
    end,
  }
  C_Item = {
    GetItemInfo = function(id)
      if id == 19019 then
        return "Thunderfury, Blessed Blade of the Windseeker",
          "|cffff8000|Hitem:19019::::::::60:::::|h[Thunderfury, Blessed Blade of the Windseeker]|h|r"
      end
      return nil
    end,
    RequestLoadItemDataByID = function() end,
  }
  LinkUtil = {
    FormatLink = function(linkType, display, ...)
      local parts = { tostring(linkType) }
      for i = 1, select("#", ...) do parts[#parts + 1] = tostring(select(i, ...)) end
      return "|H" .. table.concat(parts, ":") .. "|h" .. tostring(display) .. "|h"
    end,
  }
  C_Timer = {
    timers = {},
    After = function(sec, fn)
      C_Timer.timers[#C_Timer.timers + 1] = { sec = sec, fn = fn }
    end,
    NewTicker = function() return { Cancel = function() end } end,
  }

  function FLUSH_TIMERS()
    if not C_Timer or not C_Timer.timers then return end
    local list = C_Timer.timers
    C_Timer.timers = {}
    for _, t in ipairs(list) do t.fn() end
  end

  -- Mimics Blizzard's CloseSpecialWindows(): hides EVERY shown frame in UISpecialFrames
  -- in a single press, then drains queued 0-tick timers (re-arming stand-in if needed).
  function SIMULATE_ESC()
    local closed = {}
    for _, name in ipairs(UISpecialFrames) do
      local fr = _G[name]
      if fr and fr:IsShown() then
        fr:Hide()
        closed[#closed + 1] = name
      end
    end
    FLUSH_TIMERS()
    return #closed > 0, closed
  end

  function FIRE(ev, ...)
    for _, f in ipairs(FRAMES) do
      local evs = rawget(f, "events")
      if f.scripts.OnEvent and (type(evs) ~= "table" or evs[ev] or ev == "ADDON_LOADED" or ev == "PLAYER_LOGIN") then
        f.scripts.OnEvent(f, ev, ...)
      end
    end
  end

  function TOP(r)
    local _, _, _, _, y = r:GetPoint(1)
    return -(y or 0)
  end

  -- Strict WoW Forever 1.60.1 guards (enabled by default).
  EasyMenu = function() error("EasyMenu removed in WoW 1.60.1 and must NEVER be called") end
  SetPortraitToTexture = function() error("SetPortraitToTexture removed in WoW 1.60.1 and must NEVER be called") end
  CreateMacro = function() error("CreateMacro must NEVER be called by addon UI") end
  EditMacro = function() error("EditMacro must NEVER be called by addon UI") end
  RunMacroText = function() error("RunMacroText must NEVER be called by addon UI") end
  for _, fn in ipairs({
    "RegisterStateDriver", "UnregisterStateDriver", "SecureHandlerSetFrameRef",
    "SetOverrideBindingClick", "ClearOverrideBindings", "RegisterAttributeDriver",
  }) do
    _G[fn] = function() PROTECTED_CALLS = PROTECTED_CALLS + 1 end
  end
  ${forbidUnitHealth ? `
  UnitHealth = function() HEALTH_CALLS = HEALTH_CALLS + 1; error("UnitHealth must never be called") end
  UnitHealthMax = function() HEALTH_CALLS = HEALTH_CALLS + 1; error("UnitHealthMax must never be called") end
  ` : ''}
  ${menuUtil ? `
  MenuUtil = {
    CreateContextMenu = function(owner, builder)
      local title, items = nil, {}
      local root = {
        CreateTitle = function(_, txt) title = txt end,
        CreateButton = function(_, label, fn) items[#items + 1] = { label = label, fn = fn } end,
      }
      builder(owner, root)
      MENU_CALLS[#MENU_CALLS + 1] = { owner = owner, title = title, items = items }
    end,
  }
  ` : ''}
  ${daylight ? createDaylightMock() : ''}
`;
}

export function runUiLua(script, opts = {}) {
  const { globals = {}, files = DEFAULT_UI_FILES, ...preludeOpts } = opts;
  return runLua(script, globals, files, createWowUiPrelude(preludeOpts));
}
