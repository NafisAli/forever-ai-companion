// Comprehensive fengari Lua tests for Track 6 (#41):
//   - ui/Theme.lua (dual-theme seam, semver major==1, blizzard override + OwnFonts + ButtonFrameTemplate,
//     API.For(addonName), zero RegisterPlugin, hardware-event ReloadUI prompt)
//   - Chats.lua (legacy proactive chat consolidation into per-character Field Notes, milestone headers,
//     hiding raw PROACTIVE_Q_* prompts in Field Notes UI)
//   - ui/Bubble.lua (queue +N badge, combat hold & resume pump, DaylightUI-presence IsVisible() anchoring)
//   - ui/Button.lua (b.icon/border/background, 24x24 drawer badge bounds, DataText registration)
//   - ui/Window.lua (single frame tree Window <-> Compact HUD, TOP* HUD anchors, Sleep click-through,
//     combat auto-collapse + slimmer combat HUD, flat Tinker menu / MenuUtil / API.Menu,
//     escapeStandIn Alt+Z guard, RichText hook, Context Pills, <=3 Chips, Consulted Drawer, neutral ink)
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_NAME } from '../src/config.js';
import { runLua } from './helpers.js';
import { deriveSummary } from '../src/context/summary.js';
import { cleanAnswer } from '../src/context/prompt.js';

const UI_FILES = [
  'core/Locale.lua',
  'core/Json.lua',
  'core/Collect.lua',
  'transport/RuneHalo.lua',
  'transport/Uplink.lua',
  'transport/Voice.lua',
  'transport/DownlinkCodec.lua',
  'transport/Live.lua',
  'core/CharKey.lua', 'core/Chats.lua',
  'core/Personas.lua',
  'core/WhatsNew.lua',
  'ui/Theme.lua',
  'ui/Window.lua',
  'ui/Bubble.lua',
  'ui/Button.lua',
  'transport/Probe.lua',
  'core/Core.lua',
  'ui/Options.lua',
];

const LUA_PRELUDE = `
  local function newMockRegion(kind, name, parent, tpl)
    local r = {
      kind = kind,
      name = name,
      parent = parent,
      tpl = tpl,
      shown = true,
      visibleOverride = nil,
      mouseEnabled = true,
      points = {},
      w = 0,
      h = 0,
      alpha = 1,
      scripts = {},
      events = {},
      textValue = nil,
      textColor = nil,
      vertexColor = nil,
      color = nil,
      rotation = 0,
      masks = {},
      children = {},
      level = (parent and parent.level or 0) + 1,
      strata = "MEDIUM",
    }
    if parent and parent.children then
      parent.children[#parent.children + 1] = r
    end
    local methods = {
      SetPoint = function(self, p, rel, rp, x, y)
        self.points[#self.points + 1] = { p = p, rel = rel, rp = rp, x = x, y = y }
        self.anchored = true
      end,
      GetPoint = function(self, idx)
        local pt = self.points[idx or 1]
        if pt then return pt.p, pt.rel, pt.rp, pt.x or 0, pt.y or 0 end
        return "CENTER", UIParent, "CENTER", 0, 0
      end,
      ClearAllPoints = function(self) self.points = {}; rawset(self, "allPointsTo", nil) end,
      SetAllPoints = function(self, rel) self.anchored = true; self.allPointsTo = rel end,
      SetAttribute = function(self, k, v) local a = rawget(self, "attrs") or {}; rawset(self, "attrs", a); a[k] = v end,
      GetAttribute = function(self, k) local a = rawget(self, "attrs"); return a and a[k] end,
      SetSize = function(self, w, h) self.w, self.h = w, h end,
      SetWidth = function(self, w) self.w = w end,
      SetHeight = function(self, h) self.h = h end,
      GetWidth = function(self) return self.w > 0 and self.w or 460 end,
      GetHeight = function(self) return self.h > 0 and self.h or 400 end,
      GetLeft = function(self) return rawget(self, "leftVal") end,
      GetRight = function(self) return rawget(self, "rightVal") end,
      GetTop = function(self) return rawget(self, "topVal") end,
      GetBottom = function(self) return rawget(self, "bottomVal") end,
      GetCenter = function(self) return rawget(self, "cx"), rawget(self, "cy") end,
      GetEffectiveScale = function(self) return rawget(self, "effScale") or 1 end,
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
      EnableMouse = function(self, v) self.mouseEnabled = (v ~= false) end,
      IsMouseEnabled = function(self) return self.mouseEnabled ~= false end,
      SetParent = function(self, p) self.parent = p end,
      GetParent = function(self) return self.parent end,
      GetChildren = function(self)
        local t = self.children or {}
        return (table.unpack or unpack)(t)
      end,
      GetName = function(self) return self.name end,
      SetFrameStrata = function(self, s) self.strata = s end,
      SetFrameLevel = function(self, lv) self.level = lv end,
      GetFrameLevel = function(self) return self.level or 1 end,
      SetText = function(self, txt) self.textValue = txt end,
      SetMultiLine = function(self, v) self.multiLine = v end,
      SetMaxLetters = function(self, n) self.maxLetters = n end,
      SetFocus = function(self) self.focused = true end,
      ClearFocus = function(self) self.focused = false end,
      HasFocus = function(self) return self.focused == true end,
      GetText = function(self) return self.textValue or "" end,
      SetTextColor = function(self, r, g, b, a) self.textColor = { r, g, b, a } end,
      SetJustifyV = function(self, v) self.justifyV = v end,
      SetWordWrap = function(self, v) self.wordWrap = v end,
      SetColorTexture = function(self, r, g, b, a) self.color = { r, g, b, a } end,
      SetVertexColor = function(self, r, g, b, a) self.vertexColor = { r, g, b, a } end,
      SetTexture = function(self, tex) self.texture = tex end,
      SetRotation = function(self, ang) self.rotation = ang end,
      SetAlpha = function(self, a) self.alpha = a end,
      GetAlpha = function(self) return self.alpha end,
      GetStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetUnboundedStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetStringHeight = function(self) return 18 end,
      GetVerticalScrollRange = function() return 0 end,
      GetVerticalScroll = function(self) return self.vscroll or 0 end,
      SetVerticalScroll = function(self, v) self.vscroll = v end,
      SetScrollChild = function(self, c) self.scrollChild = c end,
      SetScript = function(self, ev, fn) self.scripts[ev] = fn end,
      GetScript = function(self, ev) return self.scripts[ev] end,
      HookScript = function(self, ev, fn)
        local prev = self.scripts[ev]
        self.scripts[ev] = function(...) if prev then prev(...) end fn(...) end
      end,
      CreateTexture = function(self)
        local t = newMockRegion("Texture", nil, self)
        TEXTURES[#TEXTURES + 1] = t
        return t
      end,
      CreateFontString = function(self)
        return newMockRegion("FontString", nil, self)
      end,
      CreateMaskTexture = function(self)
        local m = newMockRegion("Mask", nil, self)
        return m
      end,
      AddMaskTexture = function(self, m)
        self.masks[#self.masks + 1] = m
      end,
      SetFontObject = function(self, fo) self.fontObject = fo end,
      SetFont = function(self, f, sz, fl) self.fontArgs = { f, sz, fl } end,
      GetFont = function(self) return "Fonts\\\\FRIZQT__.TTF", 12, "" end,
      SetMinMaxValues = function(self, lo, hi) self.minV, self.maxV = lo, hi end,
      SetValue = function(self, v) self.val = v end,
      Click = function(self, btn)
        if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end
      end,
      RegisterEvent = function(self, ev)
        self.events[ev] = true
      end,
      UnregisterEvent = function(self, ev)
        self.events[ev] = nil
      end,
      RegisterUnitEvent = function(self, ev)
        self.events[ev] = true
      end,
    }
    local noop = function() end
    return setmetatable(r, {
      __index = function(t, k)
        if methods[k] then return methods[k] end
        return noop
      end,
    })
  end

  TEXTURES = {}
  FRAMES = {}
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
    _G[name] = fo
    return fo
  end
  GameFontNormal = newMockRegion("Font")
  GameFontNormalLarge = newMockRegion("Font")
  GameFontHighlight = newMockRegion("Font")
  GameFontHighlightSmall = newMockRegion("Font")
  GameFontDisableSmall = newMockRegion("Font")
  ChatFontNormal = newMockRegion("Font")
  UIParent = newMockRegion("Frame", "UIParent"); UIParent.w = 1280; UIParent.h = 720
  Minimap = newMockRegion("Frame", "Minimap", UIParent); Minimap.w = 140; Minimap.h = 140; Minimap.cx = 1200; Minimap.cy = 640
  BackdropTemplateMixin = {}
  NOW = 100
  GetTime = function() return NOW end
  time = function() return 1700000000 end
  date = os.date
  GetLocale = function() return LOCALE or "enUS" end
  INCOMBAT = false
  InCombatLockdown = function() return INCOMBAT end
  UnitAffectingCombat = function() return INCOMBAT end
  UnitName = function(u) return u == "target" and "Hogger" or "Sharp" end
  UnitExists = function(u) return u == "player" or u == "target" end
  UnitCanAttack = function() return true end
  UnitLevel = function() return 33 end
  UnitClass = function() return "Hunter", "HUNTER" end
  UnitRace = function() return "Dwarf" end
  UnitFactionGroup = function() return "Alliance" end
  GetRealmName = function() return "Forever" end
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  print = function() end
  SlashCmdList = {}
  UISpecialFrames = {}
  RELOADS = 0
  ReloadUI = function() RELOADS = RELOADS + 1 end
  C_Timer = {
    timers = {},
    After = function(sec, fn)
      C_Timer.timers[#C_Timer.timers + 1] = { sec = sec, fn = fn }
    end,
    NewTicker = function() end,
  }
  C_Item = {
    GetItemInfo = function(id)
      if id == 19019 then return "Thunderfury, Blessed Blade of the Windseeker", "|cffff8000|Hitem:19019::::::::60:::::|h[Thunderfury, Blessed Blade of the Windseeker]|h|r" end
      return nil
    end,
    RequestLoadItemDataByID = function() end,
  }
  EasyMenu = function() error("EasyMenu removed in 1.60.1 and must NEVER be called") end
  SetPortraitToTexture = function() error("SetPortraitToTexture removed in 1.60.1 and must NEVER be called") end

  function FIRE(ev, ...)
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent and (not f.events or f.events[ev] or ev == "ADDON_LOADED" or ev == "PLAYER_LOGIN") then
        f.scripts.OnEvent(f, ev, ...)
      end
    end
  end
`;

test('Theme.lua dual-theme seam: Blizzard default, DaylightUI major==1, blizzard override + OwnFonts, major==2 fallback, ReloadUI prompt', () => {
  // 1. No DaylightUI loaded -> all want modes resolve to blizzard, HasDaylight == false.
  const noDui = runLua(`
    ns.db = { ui = { theme = "daylight" } }
    local mode = ns.Theme:Init(true)
    RESULT = table.concat({
      mode,
      tostring(ns.Theme:HasDaylight()),
      tostring(ns.Theme:IsDaylight()),
      tostring(ns.Theme:ProtectFonts()),
    }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua'], LUA_PRELUDE);
  assert.equal(noDui, 'blizzard|false|false|false');

  // 2. Unsupported DaylightUI major == 2 -> falls back cleanly to blizzard without calling API.For.
  const v2 = runLua(`
    local forCalls = 0
    DaylightUI = { API = { major = 2, minor = 0, For = function() forCalls = forCalls + 1; return {} end } }
    ns.db = { ui = { theme = "auto" } }
    local mode = ns.Theme:Init(true)
    RESULT = table.concat({ mode, tostring(ns.Theme:HasDaylight()), tostring(forCalls) }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua'], LUA_PRELUDE);
  assert.equal(v2, 'blizzard|false|0');

  // 3. DaylightUI major == 1 in auto mode: API.For(ADDON_NAME), zero RegisterPlugin, Skins shell, API.Menu.
  const duiAuto = runLua(`
    FOR_ARGS = {}
    REGISTER_PLUGIN_CALLS = 0
    MENU_CALLS = 0
    local ownFontCalls = 0
    local me = {
      OwnFonts = function() ownFontCalls = ownFontCalls + 1 end,
      RegisterPlugin = function() REGISTER_PLUGIN_CALLS = REGISTER_PLUGIN_CALLS + 1 end,
      RegisterMover = function() return true end,
      AddDataText = function() return true end,
      On = function() end,
    }
    DaylightUI = {
      RegisterPlugin = function() REGISTER_PLUGIN_CALLS = REGISTER_PLUGIN_CALLS + 1 end,
      API = {
        major = 1, minor = 2, LINE = 2,
        For = function(name) FOR_ARGS[#FOR_ARGS + 1] = name; return me end,
        Colors = function() return { TEXT = { 0.9, 0.9, 0.9 }, LABEL = { 0.7, 0.7, 0.7 }, VALUE = { 1, 1, 1 } } end,
        Accent = function() return 0.9, 0.7, 0.2 end,
        CardColors = function() return { card = { 0.1, 0.1, 0.1, 1 }, cardEdge = { 0.2, 0.2, 0.2, 1 } } end,
        MotionOn = function() return true end,
        Skin = function(f) f.skinned = true end,
        PaintAccent = function() end,
        Text = function(p) return p:CreateFontString() end,
        -- Like DaylightUI's W.DressButton: the label is its own FontString, b.text.
        Button = function(p, lbl) local b = CreateFrame("Button", nil, p); b.text = b:CreateFontString(); b.text:SetText(lbl); return b end,
        Close = function(p, fn) local b = CreateFrame("Button", nil, p); if fn then b:SetScript("OnClick", fn) end return b end,
        Menu = function() MENU_CALLS = MENU_CALLS + 1 end,
        Rule = function(p) return p:CreateTexture() end,
        Font = function() return "Fonts\\\\Custom.ttf" end,
        Grip = function(p) return CreateFrame("Button", nil, p) end,
        Chip = function(p, lbl) local c = CreateFrame("Button", nil, p); c.text = p:CreateFontString(); c.text:SetText(lbl); return c end,
        ProgressBar = function(p) return CreateFrame("StatusBar", nil, p) end,
        BarAccent = function() end,
      }
    }
    ns.db = { ui = { theme = "auto" } }
    local mode = ns.Theme:Init(true)
    local shell = ns.Theme:CreateWindowShell("TestWin", 600, 400, function() end)
    local usedMenu = ns.Theme:OpenMenu(shell, "Tinker", { { key = "a", label = "A" } }, function() end)
    local _, needsReloadSame = ns.Theme:SetWantMode("daylight")
    local _, needsReloadDiff = ns.Theme:SetWantMode("blizzard")
    local prompt = ns.Theme:PromptReload("blizzard")
    local reloadsBeforeClick = RELOADS
    prompt.reloadBtn:Click()
    RESULT = table.concat({
      mode,
      FOR_ARGS[1] or "",
      tostring(REGISTER_PLUGIN_CALLS),
      tostring(ownFontCalls),
      tostring(shell.shellType),
      tostring(usedMenu),
      tostring(MENU_CALLS),
      tostring(needsReloadSame),
      tostring(needsReloadDiff),
      tostring(ns.Theme:NeedsReload()),
      tostring(prompt:IsShown()),
      tostring(reloadsBeforeClick),
      tostring(RELOADS),
    }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua'], LUA_PRELUDE);
  // 1.60.1 refuses ReloadUI() from addon code even in a click (#45): the visible
  // button never calls it (the secure /reload overlay above it takes the click).
  assert.equal(duiAuto, `daylight|${ADDON_NAME}|0|0|DaylightUI.API.Skin|DaylightUI.API.Menu|1|false|true|true|true|0|0`);

  // 4. DaylightUI present + WantMode == "blizzard": Blizzard chrome + HasDaylight() == true + OwnFonts called.
  const blizzOver = runLua(`
    MOCK_BUTTON_FRAME_TPL = true
    local ownFontArgs = {}
    local me = {
      OwnFonts = function(...) ownFontArgs = { ... } end,
      RegisterPlugin = function() error("never call RegisterPlugin") end,
    }
    DaylightUI = {
      API = {
        major = 1, minor = 2,
        For = function() return me end,
        Colors = function() return {} end,
        Accent = function() return 1, 0.8, 0 end,
        CardColors = function() return {} end,
      }
    }
    ns.db = { ui = { theme = "blizzard" } }
    local mode = ns.Theme:Init(true)
    local shell = ns.Theme:CreateWindowShell("BlizzWin", 600, 400, function() end)
    RESULT = table.concat({
      mode,
      tostring(ns.Theme:HasDaylight()),
      tostring(ns.Theme:IsDaylight()),
      tostring(shell.shellType),
      tostring(#ownFontArgs >= 4),
    }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua'], LUA_PRELUDE);
  assert.equal(blizzOver, 'blizzard|true|false|ButtonFrameTemplate|true');
});

test('Reload buttons use a secure /reload overlay, out of combat only, never ReloadUI() (#45)', () => {
  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" } }
    ns.Theme:Init(true)
    local prompt = ns.Theme:PromptReload("daylight")
    local o = _G.ForeverAICompanionSecureReload
    local function state()
      return tostring(o and o:IsShown()) .. ":" .. tostring(o and rawget(o, "allPointsTo") == prompt.reloadBtn)
    end
    local secure = o and o.tpl == "SecureActionButtonTemplate" and o.parent == UIParent
      and o:GetAttribute("type") == "macro" and o:GetAttribute("macrotext") == "/reload"
    local shown = state()
    -- The visible button's own click (overlay absent) never calls ReloadUI.
    prompt.reloadBtn:Click()
    local reloadsAfterClick = RELOADS
    -- Entering combat drops the overlay (still allowed in PLAYER_REGEN_DISABLED).
    FIRE("PLAYER_REGEN_DISABLED")
    INCOMBAT = true
    local inCombat = tostring(o:IsShown()) .. ":" .. tostring(rawget(o, "allPointsTo") ~= nil)
    -- Leaving combat with the prompt still up puts it back over the button.
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local afterCombat = state()
    -- Hiding the prompt hides the overlay.
    prompt:Hide()
    local afterHide = tostring(o:IsShown())
    RESULT = table.concat({ tostring(secure), shown, tostring(reloadsAfterClick), inCombat, afterCombat, afterHide }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua'], LUA_PRELUDE);
  assert.equal(out, 'true|true:true|0|false:false|true:true|false');
});

test('Chats.lua consolidates legacy proactive chats into per-character Field Notes and hides PROACTIVE_Q_*', () => {
  const out = runLua(`
    ns.db = {
      currentChat = "old1",
      chats = {
        { id = "regular", title = "Dungeon Plan", created = 100, updated = 200, messages = { { id = "q1", question = "Deadmines?", status = "done", answer = "Bring potions", t = 200 } } },
        { id = "old1", title = "Level 10", proactive = true, created = 150, updated = 150, messages = { { id = "p1", question = "We've hit level 10! Any training?", status = "done", answer = "Visit your trainer.", proactive = { kind = "level", key = "level:10" }, t = 150 } } },
        { id = "old2", title = "Elwynn", proactive = true, created = 160, updated = 160, messages = { { id = "p2", question = "We've entered Elwynn Forest at level 10.", status = "done", answer = "Watch out for Hogger.", t = 160 } } },
      }
    }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Chats:InitCharacter()
    local all = ns.Chats:All()
    local fn = ns.Chats:FieldNotes(nil, false)
    ns.Chats:Select(fn.id)
    ns.Window:Show()
    local bubbleCount = 0
    for i, b in ipairs(ns.Window.bubbles) do
      if b:IsShown() then bubbleCount = bubbleCount + 1 end
    end
    local h1 = ns.Window.bubbles[1].who.textValue or ""
    local h2 = ns.Window.bubbles[2].who.textValue or ""
    RESULT = table.concat({
      tostring(#all),
      tostring(all[1].id == fn.id),
      tostring(fn.pinned),
      tostring(fn.charKey),
      tostring(#fn.messages),
      tostring(bubbleCount),
      h1,
      h2,
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, '2|true|true|Sharp-Forever|2|2|Reached Level 10|Entered Elwynn Forest');
});

test('Bubble.lua queues with +N badge, holds during combat, and anchors by DaylightUI presence + IsVisible()', () => {
  const out = runLua(`
    DaylightUI = {
      API = {
        major = 1, minor = 2,
        For = function() return { OwnFonts = function() end, On = function() end, RegisterMover = function() return true end, AddDataText = function() return true end } end,
        Colors = function() return {} end,
        Accent = function() return 1, 0.8, 0 end,
        CardColors = function() return {} end,
        GetFrame = function(name)
          if name == "infopanel" then return INFO_PANEL end
          if name == "buffs" then return BUFFS_ROW end
          return nil
        end,
      }
    }
    INFO_PANEL = CreateFrame("Frame"); INFO_PANEL.leftVal = 980; INFO_PANEL.topVal = 700; INFO_PANEL.shown = true
    BUFFS_ROW = CreateFrame("Frame"); BUFFS_ROW.leftVal = 700; BUFFS_ROW.rightVal = 970; BUFFS_ROW.bottomVal = 660; BUFFS_ROW.shown = true

    -- Blizzard theme override with DaylightUI still installed!
    ns.db = { ui = { theme = "blizzard", sound = false } }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Button:Init()
    local btn = ns.Button.frame

    -- Case A: Minimap launcher visible -> anchors to launcher
    btn:SetParent(Minimap); btn.visibleOverride = true
    local aLauncher = ns.Bubble:Place(ns.Bubble:BuildCard())

    -- Case B: Drawer hides Minimap button (visibleOverride=false, parent!=Minimap), DataText slot visible
    local fakeDrawer = CreateFrame("Frame", nil, UIParent)
    btn:SetParent(fakeDrawer); btn.visibleOverride = false
    ns.Button.dataSlot = CreateFrame("Frame", nil, UIParent); ns.Button.dataSlot.visibleOverride = true
    local aDataText = ns.Bubble:Place(ns.Bubble:BuildCard())

    -- Case C: No DataText slot visible -> falls below buffs row beside infopanel even in Blizzard Theme Mode
    ns.Button.dataSlot.visibleOverride = false
    local aInfopanel = ns.Bubble:Place(ns.Bubble:BuildCard())

    -- Case D: Infopanel hidden -> top-center fallback
    INFO_PANEL.shown = false
    local aFallback = ns.Bubble:Place(ns.Bubble:BuildCard())

    -- Queue +N badge & Dismiss advance
    ns.Bubble:Show({ status = "done", answer = "First answer" }, { id = "c1" })
    ns.Bubble:Show({ status = "done", answer = "Second answer" }, { id = "c1" })
    local shown1 = ns.Bubble.frame:IsShown()
    local badge1 = ns.Bubble.frame.badge:GetText()
    ns.Bubble:Dismiss()
    for _, t in ipairs(C_Timer.timers) do t.fn() end
    C_Timer.timers = {}
    local body2 = ns.Bubble.frame.body:GetText()
    local badge2 = ns.Bubble.frame.badge:GetText()

    -- Combat hold & resume pump
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    local hiddenInCombat = not ns.Bubble.frame:IsShown()
    ns.Bubble:Show({ status = "done", answer = "Combat queued" }, { id = "c1" })
    local stillHeld = not ns.Bubble.frame:IsShown()
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local resumedBody = ns.Bubble.frame:IsShown() and ns.Bubble.frame.body:GetText() or ""

    RESULT = table.concat({
      aLauncher, aDataText, aInfopanel, aFallback,
      tostring(shown1), badge1, body2, badge2,
      tostring(hiddenInCombat), tostring(stillHeld), resumedBody,
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'launcher|datatext|infopanel:buffs|top-center|true|+1|Second answer||true|true|Second answer');
});

test('Button.lua exposes b.icon/border/background, clips badge inside 24x24 drawer, and registers DataText', () => {
  const out = runLua(`
    DATA_TEXT_KEY = nil
    DaylightUI = {
      API = {
        major = 1, minor = 2,
        For = function() return {
          OwnFonts = function() end, On = function() end, RegisterMover = function() return true end,
          AddDataText = function(k, def) DATA_TEXT_KEY = k; DATA_TEXT_DEF = def; return true end,
        } end,
        Colors = function() return {} end,
        Accent = function() return 1, 0.8, 0 end,
        CardColors = function() return {} end,
      }
    }
    ns.db = { chats = { { id = "c1", unread = true, messages = {} } } }
    ns.Personas:Set("rizzik")
    ns.Button:Init()
    local b = ns.Button.frame
    local exposed = tostring(type(b.icon) == "table" and type(b.border) == "table" and type(b.background) == "table")
    local badgeOut = tostring(ns.Button.badge:GetWidth()) .. "x" .. tostring(ns.Button.badge:GetHeight())
    local drawer = CreateFrame("Frame", nil, UIParent)
    ns.Button.hopUntil = 999
    b:SetParent(drawer)
    ns.Button:SyncDrawerLayout()
    local badgeIn = tostring(ns.Button.badge:GetWidth()) .. "x" .. tostring(ns.Button.badge:GetHeight())
    local pt, _, _, px, py = ns.Button.badge:GetPoint(1)
    local drawerState = tostring(ns.Button:IsInDrawer()) .. ":" .. tostring(ns.Button.gadgetFrame:IsShown()) .. ":" .. tostring(ns.Button.hopUntil == nil) .. ":" .. tostring(px) .. "," .. tostring(py)
    RESULT = table.concat({ exposed, badgeOut, badgeIn, drawerState, tostring(DATA_TEXT_KEY), tostring(ns.Button.dataTextRegistered) }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|15x15|12x12|true:false:true:0,0|companion|true');
});

// DaylightUI API v1 stand-in for Window-level tests. Grip records its opts and
// installs its own drag handlers; Chip centres its label and sizes itself like
// DaylightUI's W.Chip (label width + 2 * 11 px padding, no room for an icon).
const DUI_WINDOW_MOCK = `
    MenuUtil = { CreateContextMenu = function() end }
    local me = {
      OwnFonts = function() end, RegisterPlugin = function() end,
      RegisterMover = function() return true end, AddDataText = function() return true end, On = function() end,
    }
    DaylightUI = {
      API = {
        major = 1, minor = 2, LINE = 2,
        For = function() return me end,
        Colors = function() return { TEXT = { 0.9, 0.9, 0.9 }, LABEL = { 0.7, 0.7, 0.7 }, VALUE = { 1, 1, 1 } } end,
        Accent = function() return 0.9, 0.7, 0.2 end,
        CardColors = function() return { card = { 0.1, 0.1, 0.1, 1 }, cardEdge = { 0.2, 0.2, 0.2, 1 } } end,
        MotionOn = function() return true end,
        Skin = function(f) f.skinned = true end,
        PaintAccent = function() end,
        Text = function(p) return p:CreateFontString() end,
        -- Like DaylightUI's W.DressButton: the label is its own FontString, b.text.
        Button = function(p, lbl) local b = CreateFrame("Button", nil, p); b.text = b:CreateFontString(); b.text:SetText(lbl); return b end,
        Close = function(p, fn) local b = CreateFrame("Button", nil, p); if fn then b:SetScript("OnClick", fn) end return b end,
        Menu = function() end,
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
        ProgressBar = function(p) return CreateFrame("StatusBar", nil, p) end,
        BarAccent = function() end,
      },
    }
`;

test('Window.lua resize: DaylightUI grip keeps its own drag, saves via set/reset, and oversized saved sizes clamp to the screen (#45)', () => {
  const out = runLua(DUI_WINDOW_MOCK + `
    local origCreateFrame = CreateFrame
    CreateFrame = function(...)
      local fr = origCreateFrame(...)
      if fr.name == "ForeverAICompanionFrame" then
        fr.SetResizeBounds = function(_, ...) RESIZE_BOUNDS = { ... } end
      end
      return fr
    end
    -- A size saved by the old StartSizing jump: far larger than the 1280x720 screen.
    ns.db = { ui = { theme = "auto", width = 5000, height = 3000 }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local f = ns.Window.frame
    local s = ns.db.ui
    local clamped = tostring(f:GetWidth() <= 1280 and f:GetHeight() <= 720 and s.width <= 1280 and s.height <= 720)
    local minOk = tostring(type(GRIP_OPTS) == "table" and type(GRIP_OPTS.min) == "table"
      and GRIP_OPTS.min[1] == 580 and GRIP_OPTS.min[2] == 420)
    local keptDrag = tostring(f.grip:GetScript("OnMouseDown") == DUI_DOWN and f.grip:GetScript("OnMouseUp") == DUI_UP)
    local bounds = tostring(RESIZE_BOUNDS and RESIZE_BOUNDS[1] == 580 and RESIZE_BOUNDS[2] == 420
      and RESIZE_BOUNDS[3] and RESIZE_BOUNDS[3] <= 1280 and RESIZE_BOUNDS[4] and RESIZE_BOUNDS[4] <= 720)
    GRIP_OPTS.set(800, 600)
    local saved = s.width .. "x" .. s.height
    GRIP_OPTS.reset()
    local reset = s.width .. "x" .. s.height .. ":" .. f:GetWidth() .. "x" .. f:GetHeight()
    RESULT = table.concat({ clamped, minOk, keptDrag, bounds, saved, reset }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|true|true|true|800x600|760x500:760x500');
});

test('Window.lua Compact HUD reply line is a fixed 2-line, top-aligned box inside the HUD (#45)', () => {
  // Live 1.60.1: SetMaxLines(2) caps the drawn lines but not the FontString's height
  // (200 px for a long reply), and the default vertical centring drew the 2 lines
  // below the 118 px HUD.
  const out = runLua(DUI_WINDOW_MOCK + `
    ns.db = { ui = { theme = "auto" }, prefs = {} }
    ns.Personas:Set("rizzik")
    ns.Chats:Init()
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, { id = "r1", question = "Plan?", t = 1700000000, status = "done",
      answer = string.rep("A long leveling plan line that wraps many times. ", 20) })
    ns.Window:Show()
    ns.Window:Collapse()
    local f = ns.Window.frame
    local l = f.hudLine
    local _, size = l:GetFont()
    local h = l.h or 0
    local fitsTwoLines = h >= size * 2 and h <= size * 3
    local _, _, _, _, topY = l:GetPoint(1)
    local insideHud = (-topY + h) <= f:GetHeight() - 34   -- above the 24 px composer + 10 px inset
    RESULT = tostring(l.justifyV) .. "|" .. tostring(fitsTwoLines) .. "|" .. tostring(insideHud)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'TOP|true|true');
});

test('Window.lua context pills on DaylightUI chips: label sits right of the icon and the pill leaves room for both (#45)', () => {
  const out = runLua(DUI_WINDOW_MOCK + `
    ns.db = { ui = { theme = "auto" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window:RefreshContextArea()
    local rows = {}
    for _, pill in ipairs(ns.Window.pills or {}) do
      if pill:IsShown() then
        local p, rel, rp, x = pill.text:GetPoint(#pill.text.points)
        local tw = pill.text:GetStringWidth()
        local textAfterIcon = p == "LEFT" and rel == pill.icon and rp == "RIGHT" and x >= 2
        local roomy = pill:GetWidth() >= 4 + 12 + (x or 0) + tw + 8
        rows[#rows + 1] = pill.text:GetText() .. "=" .. tostring(textAfterIcon) .. "/" .. tostring(roomy)
      end
    end
    RESULT = table.concat(rows, ",")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.match(out, /^Hogger=true\/true/, out);
  for (const row of out.split(',')) assert.match(row, /=true\/true$/, out);
});

test('Window.lua single frame tree, Compact HUD, slimmer combat HUD, Tinker menu, RichText hook, and live turn UX', () => {
  const out = runLua(`
    MENU_OWNER = nil
    MenuUtil = {
      CreateContextMenu = function(owner, builder)
        MENU_OWNER = owner
        local root = { titles = {}, buttons = {} }
        root.CreateTitle = function(_, t) root.titles[#root.titles + 1] = t end
        root.CreateButton = function(_, lbl, fn) root.buttons[#root.buttons + 1] = { lbl = lbl, fn = fn } end
        builder(owner, root)
        BUILT_MENU = root
      end
    }
    ns.db = { prefs = { thoughts = true } }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local f = ns.Window.frame

    -- 1. Escape stand-in respects UIParent:IsShown() (Alt+Z safe)
    UIParent.shown = false
    ns.Window.esc:Hide()
    local stayedOpenOnAltZ = ns.Window:IsShown()
    UIParent.shown = true
    ns.Window.esc:Hide()
    local closedOnEsc = not ns.Window:IsShown()

    -- 2. Open again and test live turn UX (Cue, Thought Whisper, Consulted Drawer, RichText hook, neutral ink)
    ns.Window:Show()
    local chat = ns.Chats:Current()
    local entry1 = {
      id = "req1", question = "Where is my ring?", t = 1700000000, status = "pending",
      cue = "web_search", cueArg = "WoW Forever", thought = "Checking vendor stock...",
    }
    ns.Chats:AddMessage(chat, entry1)
    ns.Window:RefreshConversation()
    local b2 = ns.Window.bubbles[2]
    local cueColor = b2.cue.textColor
    local pAcc = ns.Personas:Current().colors.accent
    local cueIsNeutralInk = not (math.abs(cueColor[1] - pAcc[1]) < 0.01 and math.abs(cueColor[2] - pAcc[2]) < 0.01)
    local thoughtShown = b2.whisper:IsShown() and b2.whisper.textValue == "Checking vendor stock..."

    -- Finish entry1 with sources & test RichText hook
    ns.RichText = {
      Format = function(s) return "RICH:" .. tostring(s) end,
      Plain = function(s) return "PLAIN:" .. tostring(s) end,
    }
    entry1.status = "done"
    entry1.answer = "Buy {{item:19019|Thunderfury}}"
    entry1.sources = { "Web: foreverdb.net", "Forever Almanac", "Noted: Need Fire Resist" }
    ns.Window:RefreshConversation()
    local richRendered = ns.Window.bubbles[2].text:GetText()
    local plainFallback = ns.Window.PlainAnswer("Test")
    ns.Window.bubbles[2].drawer:Click()
    local drawerExpanded = ns.Window.bubbles[2].drawerText:IsShown() and ns.Window.bubbles[2].drawerText:GetText()

    -- Pills display-only and <= 3 Chips
    local pillMouseOff = ns.Window.pills[1] and not ns.Window.pills[1]:IsMouseEnabled()
    local visibleChips = 0
    for _, ch in ipairs(ns.Window.chips or {}) do
      if ch:IsShown() then visibleChips = visibleChips + 1 end
    end

    -- 3. Collapse -> Compact HUD, verify TOP* anchors & Sleep click-through except portrait
    ns.Window:Collapse()
    local hudSize = tostring(f:GetWidth()) .. "x" .. tostring(f:GetHeight())
    local ptCue = f.hudCue:GetPoint(1)
    local ptLine = f.hudLine:GetPoint(1)
    ns.Window:Sleep()
    local sleepMouse = tostring(f:IsMouseEnabled()) .. ":" .. tostring(f.portraitBtn:IsMouseEnabled())
    ns.Window:Wake(true)
    local wakeMouse = tostring(f:IsMouseEnabled())
    ns.Window:Expand()

    -- 4. Combat auto-collapse + slimmer combat HUD + restore
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    local combatH = f:GetHeight()
    local combatState = tostring(ns.Window:IsCollapsed()) .. ":" .. tostring(rawget(f, "health") == nil) .. ":" .. tostring(f.composerHolder:IsShown()) .. ":" .. tostring(f.sendBtn:IsShown()) .. ":" .. tostring(f.hudHit:IsShown()) .. ":" .. tostring(combatH == ns.Window:CombatHUDHeight() and combatH < 118)
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local postCombatCollapsed = ns.Window:IsCollapsed()

    -- 5. Flat Tinker... gear menu uses MenuUtil (zero EasyMenu)
    local menuKind = ns.Window:OpenTinker(f.tinkerBtn)
    local hasTinkerEntries = BUILT_MENU and #BUILT_MENU.buttons >= 8

    RESULT = table.concat({
      tostring(stayedOpenOnAltZ),
      tostring(closedOnEsc),
      tostring(cueIsNeutralInk),
      tostring(thoughtShown),
      richRendered,
      plainFallback,
      tostring(drawerExpanded ~= false),
      tostring(pillMouseOff),
      tostring(visibleChips <= 3 and visibleChips > 0),
      hudSize,
      tostring(ptCue),
      tostring(ptLine),
      sleepMouse,
      wakeMouse,
      combatState,
      tostring(postCombatCollapsed),
      menuKind,
      tostring(hasTinkerEntries),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(
    out,
    'true|true|true|true|RICH:Buy {{item:19019|Thunderfury}}|PLAIN:Test|true|true|true|400x118|TOPLEFT|TOPLEFT|false:true|true|true:true:false:false:true:true|false|MenuUtil|true',
  );
});

test('Window.lua Tinker... lists "Move Uplink Runes" and toggles the Rune Halo mover (#43)', () => {
  const out = runLua(`
    MenuUtil = {
      CreateContextMenu = function(owner, builder)
        local root = { buttons = {} }
        root.CreateTitle = function() end
        root.CreateButton = function(_, lbl, fn) root.buttons[#root.buttons + 1] = { lbl = lbl, fn = fn } end
        builder(owner, root)
        BUILT_MENU = root
      end
    }
    ns.db = { prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    -- Only the Window wiring is under test here: the mover itself is covered in runehalo.test.js.
    local moving = false
    TOGGLES = 0
    ns.RuneHalo.IsMoveMode = function() return moving end
    ns.RuneHalo.ToggleMoveMode = function()
      TOGGLES = TOGGLES + 1
      moving = not moving
      return moving
    end
    local function findItem()
      ns.Window:OpenTinker(ns.Window.frame.tinkerBtn)
      for _, b in ipairs(BUILT_MENU.buttons) do
        if b.lbl:find("Move Uplink Runes", 1, true) then return b end
      end
    end
    local before = findItem()
    local beforeLabel = before and before.lbl or "missing"
    before.fn()
    local after = findItem()
    RESULT = beforeLabel .. "|" .. TOGGLES .. "|" .. after.lbl
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'Move Uplink Runes: Off|1|Move Uplink Runes: On');
});

test('Window.lua Tinker... cycles "Uplink Rune Size" Auto/Small/Normal/Large through ns.RuneHalo (#64)', () => {
  const out = runLua(`
    MenuUtil = {
      CreateContextMenu = function(owner, builder)
        local root = { buttons = {} }
        root.CreateTitle = function() end
        root.CreateButton = function(_, lbl, fn) root.buttons[#root.buttons + 1] = { lbl = lbl, fn = fn } end
        builder(owner, root)
        BUILT_MENU = root
      end
    }
    ns.db = { prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local function findItem()
      ns.Window:OpenTinker(ns.Window.frame.tinkerBtn)
      for _, b in ipairs(BUILT_MENU.buttons) do
        if b.lbl:find("Uplink Rune Size", 1, true) then return b end
      end
    end
    local labels = {}
    local item = findItem()
    for i = 1, 5 do
      labels[#labels + 1] = item.lbl
      item.fn()
      item = findItem()
    end
    RESULT = table.concat(labels, "|") .. "|" .. item.lbl .. "|" .. tostring(ns.db.runeCellPx)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'Uplink Rune Size: Auto|Uplink Rune Size: Small|Uplink Rune Size: Normal|Uplink Rune Size: Large|Uplink Rune Size: Auto|Uplink Rune Size: Small|2');
});

test('Window.lua Blizzard quick-ask chips keep their question inside the chip (#45)', () => {
  // Live 1.60.1, Blizzard mode: chips were capped at 210 px but their text had no
  // right edge, so "Check my gear: what should I upgrade first?" ran into the next chip.
  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local function check(rowW)
      ns.Window.chipsRow:SetWidth(rowW)
      ns.Window:RefreshContextArea()
      local rows, prevRight = {}, nil
      for _, chip in ipairs(ns.Window.chips or {}) do
        if chip:IsShown() then
          local fs = chip.text
          local tw = fs:GetUnboundedStringWidth()
          local whole = chip:GetWidth() >= tw + 28
          local clipped = false
          for _, pt in ipairs(fs.points) do
            if pt.p == "RIGHT" and pt.rel == chip and fs.wordWrap == false then clipped = true end
          end
          local _, _, _, x = chip:GetPoint(1)
          local apart = prevRight == nil or x >= prevRight
          prevRight = x + chip:GetWidth()
          rows[#rows + 1] = tostring((whole or clipped) and apart)
        end
      end
      return table.concat(rows, ",")
    end
    RESULT = check(1000) .. "|" .. check(560)
  `, {}, UI_FILES, LUA_PRELUDE);
  const [wide, narrow] = out.split('|');
  assert.equal(wide, 'true,true,true', out);
  assert.match(narrow, /^true(,true)*$/, out);
});

const FIELD_NOTES_FILES = [...UI_FILES.slice(0, UI_FILES.indexOf('core/Core.lua')), 'core/ZoneLevels.lua', 'core/Proactive.lua', 'core/AmbientSync.lua', ...UI_FILES.slice(UI_FILES.indexOf('core/Core.lua'))];

test('Window.lua: the Field Notes header and the Tinker... menu pause and resume Field Notes (Track 9)', () => {
  const out = runLua(`
    MenuUtil = {
      CreateContextMenu = function(owner, builder)
        local root = { buttons = {} }
        root.CreateTitle = function() end
        root.CreateButton = function(_, lbl, fn) root.buttons[#root.buttons + 1] = { lbl = lbl, fn = fn } end
        builder(owner, root)
        BUILT_MENU = root
      end
    }
    ns.db = { prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local function tinker()
      ns.Window:OpenTinker(ns.Window.frame.tinkerBtn)
      for _, b in ipairs(BUILT_MENU.buttons) do
        if b.lbl:find("Pause Field Notes", 1, true) then return b end
      end
    end
    local r = {}
    -- A regular chat: no pause button there (it has Delete once it has messages).
    ns.Window:Refresh()
    r[#r + 1] = tostring(ns.Window.pauseButton:IsShown())
    -- The Field Notes chat: the pause button is there.
    local notes = ns.Chats:FieldNotes(nil, true)
    ns.Chats:Select(notes.id)
    ns.Window:Refresh()
    r[#r + 1] = tostring(ns.Window.pauseButton:IsShown()) .. ":" .. ns.Window.pauseButton.textValue
    ns.Window.pauseButton.scripts.OnClick(ns.Window.pauseButton)
    r[#r + 1] = tostring(ns.Proactive:Paused()) .. ":" .. ns.Window.pauseButton.textValue
    local item = tinker()
    r[#r + 1] = item.lbl
    item.fn()
    r[#r + 1] = tostring(ns.Proactive:Paused()) .. ":" .. ns.Window.pauseButton.textValue .. ":" .. tinker().lbl
    ns.Proactive:Command("resume")                 -- /ai proactive resume updates the button too
    r[#r + 1] = ns.Window.pauseButton.textValue
    RESULT = table.concat(r, "|")
  `, {}, FIELD_NOTES_FILES, LUA_PRELUDE);
  assert.equal(out, 'false|true:Pause|true:Resume|Pause Field Notes: On|false:Pause:Pause Field Notes: Off|Pause');
});

test('Window.lua: Field Notes shows the player\'s own follow-up questions; only tips go without one (#46, M2-29)', () => {
  const out = runLua(`
    ns.db = { prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local notes = ns.Chats:FieldNotes(nil, true)
    ns.Chats:Select(notes.id)
    ns.Chats:AddMessage(notes, { id = "tip1", question = "", proactive = { kind = "zone", key = "zone:Silverpine Forest" },
      milestone = "Entered Silverpine Forest", t = 1700000000, status = "done", answer = "Quinn first." })
    ns.Chats:AddMessage(notes, { id = "ask1", question = "Which of those quests first?", t = 1700000100, status = "done", answer = "Quinn, then Arugal." })
    ns.Window:RefreshConversation()
    local shown = {}
    for _, b in ipairs(ns.Window.bubbles) do
      if b:IsShown() then shown[#shown + 1] = tostring(b.text:GetText()) end
    end
    RESULT = table.concat(shown, "|")
  `, {}, FIELD_NOTES_FILES, LUA_PRELUDE);
  const cards = out.split('|');
  assert.equal(cards.length, 3, out);
  assert.match(cards[0], /Quinn first/);
  assert.equal(cards[1], 'Which of those quests first?', 'the follow-up question has its own card');
  assert.match(cards[2], /Quinn, then Arugal/);
});

test('Window.lua on DaylightUI: the Field Notes Pause/Resume and Delete/Confirm labels change the visible text (#46, M2-33)', () => {
  const out = runLua(DUI_WINDOW_MOCK + `
    ns.db = { ui = { theme = "auto" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local r = {}
    local notes = ns.Chats:FieldNotes(nil, true)
    ns.Chats:Select(notes.id)
    ns.Window:Refresh()
    r[#r + 1] = tostring(ns.Window.pauseButton.text:GetText())
    ns.Proactive:SetPaused(true)
    r[#r + 1] = tostring(ns.Window.pauseButton.text:GetText())
    ns.Proactive:SetPaused(false)
    r[#r + 1] = tostring(ns.Window.pauseButton.text:GetText())
    local chat = ns.Chats:New()
    ns.Window:ConfirmDelete(ns.Window.deleteButton, chat.id)
    r[#r + 1] = tostring(ns.Window.deleteButton.text:GetText())
    RESULT = table.concat(r, "|")
  `, {}, FIELD_NOTES_FILES, LUA_PRELUDE);
  assert.equal(out, 'Pause|Resume|Pause|Sure?');
});

test('Options: Field Notes (off by default) and Ambient Sync (on by default) have their own checkboxes', () => {
  const out = runLua(`
    ns.db = { prefs = {} }
    ns.Proactive:EnsureSettings()
    local create = CreateFrame
    CreateFrame = function(...)                       -- the mock has no frame names
      local f = create(...)
      if f then
        rawset(f, "GetName", function() return nil end)
        rawset(f, "SetChecked", function(self, v) self.checkedValue = v end)
        rawset(f, "GetChecked", function(self) return self.checkedValue end)
      end
      return f
    end
    local panel = ns.Options:BuildPanel()
    local function row(label)
      for _, r in ipairs(panel.rows) do
        if r.kind == "check" and r.text.textValue == label then return r end
      end
    end
    local notes, ambient = row(ns.L.OPT_PRO_MASTER), row(ns.L.OPT_AMBIENT)
    local r = {}
    r[#r + 1] = tostring(notes ~= nil) .. tostring(ambient ~= nil) .. tostring(notes ~= ambient)
    r[#r + 1] = tostring(notes.get()) .. "/" .. tostring(ambient.get())
    ambient.cb:SetChecked(false)
    ambient.cb.scripts.OnClick(ambient.cb)
    r[#r + 1] = tostring(ns.db.ambientSync.enabled) .. "/" .. tostring(ns.db.proactive.enabled)
    notes.cb:SetChecked(true)
    notes.cb.scripts.OnClick(notes.cb)
    r[#r + 1] = tostring(ns.db.ambientSync.enabled) .. "/" .. tostring(ns.db.proactive.enabled)
    RESULT = table.concat(r, "|")
  `, {}, FIELD_NOTES_FILES, LUA_PRELUDE);
  assert.equal(out, 'truetruetrue|false/true|false/false|false/true');
});

// The composer, as WoW's EditBox: SetText fires OnTextChanged with userInput = false;
// TYPE is the player typing (userInput = true).
const draftSetup = (db = '{ prefs = {} }') => `
  ns.db = ${db}
  ns.Personas:Set("fizzi")
  ns.Chats:Init()
  ns.Window:Show()
  local box = ns.Window.input
  local set = box.SetText
  rawset(box, "SetText", function(self, t)
    set(self, t)
    local fn = self.scripts.OnTextChanged
    if fn then fn(self, false) end
  end)
  function TYPE(t)
    set(box, t)
    box.scripts.OnTextChanged(box, true)
  end
  function BOX() return box:GetText() end
  function NEWCHAT(title)
    local c = { id = title, title = title, created = 1, updated = 1, messages = { { id = title .. "q", question = "hi", status = "done", answer = "hello", t = 1 } } }
    table.insert(ns.db.chats, c)
    return c
  end
`;

test('Composer: each chat keeps its own unsent draft across chat switches (#61)', () => {
  const out = runLua(`
    ${draftSetup()}
    local a, b = NEWCHAT("A"), NEWCHAT("B")
    ns.Chats:Select("A"); ns.Window:Refresh()
    TYPE("where is the |cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r vendor?")
    ns.Chats:Select("B"); ns.Window:Refresh()
    local r = { "B=[" .. BOX() .. "]", "A.draft=" .. tostring(a.draft) }
    TYPE("half a thought")
    ns.Chats:Select("A"); ns.Window:Refresh()
    r[#r + 1] = "A=[" .. BOX() .. "]"
    r[#r + 1] = "B.draft=" .. tostring(b.draft)
    TYPE("")
    r[#r + 1] = "A.cleared=" .. tostring(a.draft)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'B=[]',
    'A.draft=where is the |cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r vendor?',
    'A=[where is the |cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r vendor?]',
    'B.draft=half a thought',
    'A.cleared=nil',
  ].join('|'));
});

test('Composer: Send keeps the draft when the question is refused (WAIT_PREVIOUS) and clears it once accepted (#61)', () => {
  const out = runLua(`
    ${draftSetup()}
    local a = NEWCHAT("A")
    ns.Chats:Select("A"); ns.Window:Refresh()
    TYPE("which trainer for Dual Wield?")
    ns.Core.working = true                    -- the previous question is still being sent
    ns.Window:Submit()
    local r = { "busy=[" .. BOX() .. "]", tostring(a.draft), tostring(ns.Window.statusMessage == ns.L.WAIT_PREVIOUS), tostring(#a.messages) }
    ns.Core.working = false
    ns.Window:Submit()
    r[#r + 1] = "sent=[" .. BOX() .. "]"
    r[#r + 1] = tostring(a.draft)
    r[#r + 1] = tostring(#a.messages) .. ":" .. tostring(a.messages[#a.messages].question)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'busy=[which trainer for Dual Wield?]|which trainer for Dual Wield?|true|1|sent=[]|nil|2:which trainer for Dual Wield?');
});

test('Composer: the open chat\'s draft is back after /reload, and follows New chat, Delete and the Compact HUD (#61)', () => {
  // After /reload: SavedVariables hold the chats and their drafts.
  const reloaded = runLua(`
    ${draftSetup(`{ prefs = {}, currentChat = "A", chats = {
      { id = "A", title = "A", created = 1, updated = 2, draft = "|cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r price?", messages = { { id = "q", question = "hi", status = "done", answer = "hello", t = 1 } } },
      { id = "B", title = "B", created = 1, updated = 1, draft = "for B", messages = { { id = "q2", question = "hi", status = "done", answer = "hello", t = 1 } } },
    } }`)}
    local r = { "A=[" .. BOX() .. "]" }
    local fresh = ns.Chats:New(); ns.Window:Refresh() -- New chat: empty box, A keeps its draft
    r[#r + 1] = "new=[" .. BOX() .. "]"
    r[#r + 1] = tostring(ns.Chats:Get("A").draft ~= nil)
    ns.Chats:Select("A"); ns.Window:Refresh()
    ns.Chats:Delete("A"); ns.Window:Refresh()      -- deleting the open chat shows the next chat's draft
    r[#r + 1] = "afterDelete=" .. tostring(ns.db.currentChat == fresh.id) .. "[" .. BOX() .. "]"
    ns.Window:Collapse()                           -- the Compact HUD shares the composer
    ns.Chats:Select("B"); ns.Window:Refresh()
    TYPE("from the HUD")
    ns.Window:Expand(true)
    r[#r + 1] = "expanded=[" .. BOX() .. "]" .. tostring(ns.Chats:Get("B").draft)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  // Delete falls back to the most recently used chat: the empty one New chat just made.
  assert.equal(reloaded, [
    'A=[|cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r price?]',
    'new=[]',
    'true',
    'afterDelete=true[]',
    'expanded=[from the HUD]from the HUD',
  ].join('|'));

  // Typing with no chat open keeps the text in the box but creates no chat.
  const noChat = runLua(`
    ${draftSetup('{ prefs = {}, chats = {} }')}
    TYPE("hello?")
    RESULT = tostring(#ns.db.chats) .. "|" .. tostring(ns.db.currentChat) .. "|" .. BOX()
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(noChat, '0|nil|hello?');
});

// The multi-line composer (#63): the EditBox inside a growing, scrolling holder.
// The mock measures text at 14 px a line, 40 characters to a wrapped line.
const composerSetup = (extra = '') => `
  ${extra}
  INSERTED = {}
  IsShiftKeyDown = function() return SHIFT == true end
  ${draftSetup()}
  local holder = ns.Window.frame.composerHolder
  rawset(box.measure, "GetStringHeight", function(self)
    local n = 0
    for line in ((self.textValue or "") .. "\\n"):gmatch("(.-)\\n") do n = n + math.max(1, math.ceil(#line / 40)) end
    return 14 * n
  end)
  rawset(box, "GetCursorPosition", function(self) return CURSOR or #self:GetText() end)
  -- The client typing Enter in a multi-line box: it inserts the newline, then fires OnEnterPressed.
  function TYPENL(t) TYPE(t); TYPE(t .. "\\n") end
  rawset(box, "Insert", function(self, t) INSERTED[#INSERTED + 1] = t end)
  function LINES(n) local t = {}; for i = 1, n do t[i] = "line " .. i end; return table.concat(t, "\\n") end
  local a = NEWCHAT("A"); ns.Chats:Select("A"); ns.Window:Refresh()
`;

test('Composer: Window.input is a multi-line EditBox inside the holder that carries the size (#63)', () => {
  const out = runLua(composerSetup() + `
    local f = ns.Window.frame
    RESULT = table.concat({
      tostring(box.multiLine), tostring(box.maxLetters),
      tostring(f.composer == box), tostring(ns.Window.input == box),
      tostring(box.holder == holder), tostring(holder ~= box), tostring(f.composerHolder == holder),
      tostring(holder.h), tostring(box.placeholder ~= nil),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|1000|true|true|true|true|true|24|true');
});

test('Composer: the holder grows with the wrapped text, caps at 5 lines and shrinks after Send or on a shorter draft (#63)', () => {
  const out = runLua(composerSetup() + `
    local r = { "empty=" .. holder.h }
    TYPE("one line")
    r[#r + 1] = "one=" .. holder.h
    TYPE(LINES(3))
    r[#r + 1] = "three=" .. holder.h
    TYPE(string.rep("w", 90))                      -- one long line wraps over 3 lines
    r[#r + 1] = "wrapped=" .. holder.h
    TYPE(LINES(12))
    r[#r + 1] = "capped=" .. holder.h
    ns.Window:Submit()
    r[#r + 1] = "sent=" .. holder.h .. "[" .. BOX() .. "]"
    local b = NEWCHAT("B"); b.draft = "short"
    TYPE(LINES(8)); r[#r + 1] = "long=" .. holder.h
    ns.Chats:Select("B"); ns.Window:Refresh()
    r[#r + 1] = "switched=" .. holder.h .. "[" .. BOX() .. "]"
    ns.Chats:Select("A"); ns.Window:Refresh()
    r[#r + 1] = "back=" .. holder.h
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'empty=24|one=24|three=52|wrapped=52|capped=80|sent=24[]|long=80|switched=24[short]|back=80');
});

test('Composer: the footer rows and the conversation sit on the composer top and the HUD grows cleanly up to 3 lines (#63)', () => {
  const out = runLua(composerSetup() + `
    local w = ns.Window
    local function relOf(frame, point)
      for _, p in ipairs(frame.points) do if p.p == point then return p.rel end end
    end
    local r = {
      tostring(relOf(w.chipsRow, "BOTTOMLEFT") == holder), tostring(relOf(w.chipsRow, "BOTTOMRIGHT") == holder),
      tostring(relOf(w.pillsRow, "BOTTOMLEFT") == w.chipsRow), tostring(relOf(w.scroll, "BOTTOMRIGHT") == w.pillsRow),
      tostring(relOf(w.well, "BOTTOMRIGHT") == w.pillsRow),
    }
    TYPE(LINES(4))
    r[#r + 1] = "grown=" .. holder.h
    w:Collapse()
    -- HUD caps the composer at 3 full lines (52 px) and expands the HUD frame height by +28 px (118 -> 146).
    r[#r + 1] = "hud=" .. holder.h .. ":" .. tostring(holder.maxLines) .. ":" .. tostring(w.frame:GetHeight()) .. ":" .. tostring(box.h >= 4 * 14) .. ":" .. tostring(box.h)
    r[#r + 1] = "hudHit=" .. tostring(w.frame.hudHit ~= nil and #w.frame.hudHit.points)
    r[#r + 1] = "draft=" .. tostring(BOX() == LINES(4))
    -- Combat hides the composer and shrinks the HUD to combat height.
    w:SetCombat(true)
    r[#r + 1] = "combatH=" .. tostring(w.frame:GetHeight())
    w:SetCombat(false)
    r[#r + 1] = "postCombatH=" .. tostring(w.frame:GetHeight())
    w:Expand(true)
    r[#r + 1] = "expanded=" .. holder.h .. ":" .. tostring(holder.maxLines) .. ":" .. tostring(BOX() == LINES(4))
    r[#r + 1] = tostring(relOf(w.chipsRow, "BOTTOMLEFT") == holder)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|true|true|true|true|grown=66|hud=52:3:146:true:56|hudHit=2|draft=true|combatH=94|postCombatH=146|expanded=66:5:true|true');
});

test('Composer: Enter sends without the newline the client inserted, Shift+Enter keeps or inserts it and does not send (#63)', () => {
  const out = runLua(composerSetup() + `
    local r = {}
    local function last() return a.messages[#a.messages] end
    TYPENL("which trainer?")                      -- the client inserted the newline, then fired OnEnterPressed
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "sent=" .. tostring(#a.messages) .. ":[" .. tostring(last().question) .. "][" .. BOX() .. "]"
    ns.Core.working = false; a.messages[#a.messages].status = "done"
    SHIFT = true
    TYPENL("first")                               -- client already inserted newline: keep it, do not double-insert
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "shiftAuto=" .. tostring(#a.messages) .. "[" .. BOX():gsub("\\n", "~") .. "]:ins=" .. #INSERTED
    TYPE("line1")                                 -- WoW 1.60.1 suppresses newline when OnEnterPressed is hooked: insert one
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "shiftIns=" .. tostring(#a.messages) .. ":ins=" .. #INSERTED .. ":[" .. tostring(INSERTED[1]):gsub("\\n", "~") .. "]"
    SHIFT = false
    TYPE("first\\nsecond")                          -- Enter with no newline inserted (a client that does not): still sends
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "multi=" .. tostring(#a.messages) .. ":" .. tostring(last().question):gsub("\\n", "~") .. "[" .. BOX() .. "]"
    ns.Core.working = false; a.messages[#a.messages].status = "done"
    TYPE("  \\n")                                   -- whitespace only: nothing sent
    local n = #a.messages
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "blank=" .. tostring(#a.messages == n)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'sent=2:[which trainer?][]|shiftAuto=2[first~]:ins=0|shiftIns=2:ins=1:[~]|multi=3:first~second[]|blank=true');
});

test('Composer: Enter strips only the newline it just inserted, wherever the cursor is, and leaves no stray newline behind (#63)', () => {
  const out = runLua(composerSetup(`
    TIMERS = {}
    C_Timer.After = function(_, fn) TIMERS[#TIMERS + 1] = fn end
  `) + `
    local r = {}
    local function last() return a.messages[#a.messages] end
    local function done() ns.Core.working = false; a.messages[#a.messages].status = "done" end
    -- The client inserted the newline mid-text (cursor just after it): it goes, the rest stays.
    TYPE("ab"); TYPE("a\\nb"); CURSOR = 2
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "mid=" .. tostring(last().question)
    done()
    -- No newline inserted by the client; a real one sits before the cursor: it is part of the question.
    TYPE("a\\n"); TYPE("a\\nb"); CURSOR = 2
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "real=" .. tostring(last().question):gsub("\\n", "~")
    done()
    CURSOR = nil
    -- The client inserts the newline only after OnEnterPressed: a lone newline lands in the cleared box.
    TYPE("hello")
    local from = #TIMERS + 1
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "sent=" .. tostring(last().question) .. "[" .. BOX() .. "]"
    TYPE("\\n")
    for i = from, #TIMERS do TIMERS[i]() end -- the next-frame cleanup(s) the Enter scheduled
    r[#r + 1] = "late=[" .. BOX() .. "]" .. tostring(a.draft) .. ":" .. tostring(box.placeholder.shown)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'mid=ab|real=a~b|sent=hello[]|late=[]nil:true');
});

test('Composer: the placeholder shows only while the box is empty and unfocused (#63)', () => {
  const out = runLua(composerSetup() + `
    local p = box.placeholder
    local r = { "start=" .. tostring(p.shown) }
    TYPE("x"); r[#r + 1] = "typed=" .. tostring(p.shown)
    TYPE("");  r[#r + 1] = "cleared=" .. tostring(p.shown)
    box:SetFocus(); box.scripts.OnEditFocusGained(box); r[#r + 1] = "focused=" .. tostring(p.shown)
    TYPE("y"); TYPE("");  r[#r + 1] = "focusedEmpty=" .. tostring(p.shown)
    box:ClearFocus(); box.scripts.OnEditFocusLost(box); r[#r + 1] = "blurred=" .. tostring(p.shown)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'start=true|typed=false|cleared=true|focused=false|focusedEmpty=false|blurred=true');
});

test('Composer: blinking caret tracks OnCursorChanged while focused and stops when blurred (#63)', () => {
  const out = runLua(composerSetup() + `
    local c = box.caret
    local r = { "init=" .. tostring(c:IsShown()) .. ":" .. tostring(holder.scripts.OnUpdate ~= nil) }
    box:SetFocus(); box.scripts.OnEditFocusGained(box)
    r[#r + 1] = "focus=" .. tostring(c:IsShown()) .. ":" .. tostring(holder.scripts.OnUpdate ~= nil)
    -- OnCursorChanged places caret at exact x/y/h and resets blink to solid ON.
    box.scripts.OnCursorChanged(box, 26.5, -14, 2, 11)
    local pt = c.points[1]
    r[#r + 1] = "pos=" .. tostring(pt.x) .. ":" .. tostring(pt.y) .. ":" .. tostring(c.w) .. "x" .. tostring(c.h)
    -- Duplicate OnCursorChanged frames (WoW 1.60.1 fires every frame) must not stall blinking.
    holder.scripts.OnUpdate(holder, 0.3)
    box.scripts.OnCursorChanged(box, 26.5, -14, 2, 11)
    holder.scripts.OnUpdate(holder, 0.25)
    r[#r + 1] = "blinkOff=" .. tostring(c:IsShown())
    holder.scripts.OnUpdate(holder, 0.5)
    r[#r + 1] = "blinkOn=" .. tostring(c:IsShown())
    -- Moving the caret while blinked off immediately shows it again.
    holder.scripts.OnUpdate(holder, 0.5)
    box.scripts.OnCursorChanged(box, 32, -14, 2, 11)
    r[#r + 1] = "moveShow=" .. tostring(c:IsShown())
    box:ClearFocus(); box.scripts.OnEditFocusLost(box)
    r[#r + 1] = "blur=" .. tostring(c:IsShown()) .. ":" .. tostring(holder.scripts.OnUpdate ~= nil)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'init=false:false|focus=true:true|pos=31.0:-14:1x11|blinkOff=false|blinkOn=true|moveShow=true|blur=false:false');
});

test('Composer: UP/DOWN arrows navigate explicit newlines, wrapped lines, links, and UTF-8 (#63)', () => {
  const out = runLua(composerSetup() + `
    rawset(box, "SetCursorPosition", function(self, p) CURSOR = p end)
    local r = {}

    -- 1. Explicit newlines with sticky horizontal column across a short middle line + empty line.
    TYPE("abcde\\nxy\\n\\n123456")
    box:SetFocus(); box.scripts.OnEditFocusGained(box)
    CURSOR = #BOX() -- end of "123456" (pos 16)
    box.scripts.OnKeyDown(box, "UP")
    r[#r + 1] = "u1=" .. CURSOR -- empty line at byte 9
    box.scripts.OnKeyDown(box, "UP")
    r[#r + 1] = "u2=" .. CURSOR -- end of "xy" at byte 8
    box.scripts.OnKeyDown(box, "UP")
    r[#r + 1] = "u3=" .. CURSOR -- end of "abcde" at byte 5 (sticky goalX kept!)
    box.scripts.OnKeyDown(box, "UP")
    r[#r + 1] = "uTop=" .. CURSOR -- line 1 UP jumps to 0
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "d1=" .. CURSOR -- start of "xy" at byte 6
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "d2=" .. CURSOR -- empty line at byte 9
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "d3=" .. CURSOR -- start of "123456" at byte 10
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "dEnd=" .. CURSOR -- last line DOWN jumps to #text (16)

    -- 2. Word-wrapped single paragraph (40-char mock wrap): wraps at word boundary and moves cleanly.
    local wrapText = string.rep("a", 34) .. " elephant tail" -- 34 + 1 + 8 + 1 + 4 = 48 chars; "elephant" wraps to line 2
    TYPE(wrapText)
    CURSOR = 37 -- "el|ephant tail" on visual line 2 (2 chars in)
    box.scripts.OnKeyDown(box, "UP")
    r[#r + 1] = "wrapUp=" .. CURSOR -- visual line 1, col 2 -> pos 2
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "wrapDn=" .. CURSOR -- back to visual line 2, col 2 -> pos 37

    -- 3. WoW hyperlink stays atomic (never places cursor inside |c...|H...|h|r).
    local link = "|cff1eff00|Hitem:2996::::::::15:::::::|h[Bolt]|h|r"
    TYPE("12345\\n" .. link .. " ok")
    CURSOR = 3 -- middle of "12345"
    box.scripts.OnKeyDown(box, "DOWN")
    local linkStart = 6
    local linkEnd = linkStart + #link
    r[#r + 1] = "linkAtomic=" .. tostring(CURSOR == linkStart or CURSOR == linkEnd)

    -- 4. Unfocused or Alt-modified UP/DOWN is ignored.
    CURSOR = 3
    IsAltKeyDown = function() return true end
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "altSkip=" .. CURSOR
    IsAltKeyDown = function() return false end
    box:ClearFocus(); box.scripts.OnEditFocusLost(box)
    box.scripts.OnKeyDown(box, "DOWN")
    r[#r + 1] = "blurSkip=" .. CURSOR

    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'u1=9|u2=8|u3=5|uTop=0|d1=6|d2=9|d3=10|dEnd=16|wrapUp=2|wrapDn=37|linkAtomic=true|altSkip=3|blurSkip=3');
});

test('Composer: a refused question keeps its text, and shift-click links still insert at the cursor while focused (#63)', () => {
  const out = runLua(composerSetup(`
    HOOKS = {}
    hooksecurefunc = function(a, b, c) HOOKS[#HOOKS + 1] = type(a) == "table" and c or b end
    ChatEdit_InsertLink = function() end
  `) + `
    local r = {}
    TYPENL(LINES(3))
    ns.Core.working = true
    box.scripts.OnEnterPressed(box)
    r[#r + 1] = "kept=" .. tostring(BOX() == LINES(3)) .. ":" .. tostring(a.draft == LINES(3)) .. ":" .. holder.h
    ns.Core.working = false
    local link = "|cff1eff00|Hitem:2589::::::::10:::::|h[Linen Cloth]|h|r"
    r[#r + 1] = "hooks=" .. #HOOKS
    for _, h in ipairs(HOOKS) do h(link) end
    r[#r + 1] = "unfocused=" .. #INSERTED
    box:SetFocus()
    for _, h in ipairs(HOOKS) do h(link) end
    r[#r + 1] = "focused=" .. #INSERTED .. ":" .. tostring(INSERTED[1] == link)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'kept=true:true:52|hooks=1|unfocused=0|focused=1:true');
});

test('Composer: builds multi-line holder with backdrop in blizzard and Theme tokens in daylight (#63)', () => {
  const run = (theme) => runLua(DUI_WINDOW_MOCK + `
    DaylightUI.API.Input = function() error("the multi-line composer must not use the single-line DaylightUI Input") end
    ns.db = { ui = { theme = "${theme}" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local box = ns.Window.input
    local h = ns.Window.frame.composerHolder
    RESULT = table.concat({
      ns.Theme.mode, tostring(box.multiLine), tostring(box.holder == h),
      tostring(ns.Theme.used.input), tostring(h.h),
      tostring(type(h.bg) == "table"), tostring(type(h.themeEdges) == "table" and #h.themeEdges == 4),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(run('blizzard'), 'blizzard|true|true|backdrop|24|false|false');
  assert.equal(run('daylight'), 'daylight|true|true|daylight-tokens|24|true|true');
});

test('Composer: daylight mode paints control/cardEdge/accent/text/off tokens and repaints live on StyleChanged (#63)', () => {
  const out = runLua(DUI_WINDOW_MOCK + `
    local onStyle
    local origFor = DaylightUI.API.For
    DaylightUI.API.For = function(...)
      local m = origFor(...)
      m.On = function(ev, fn) if ev == "StyleChanged" then onStyle = fn end end
      return m
    end
    local pal = {
      control = { 0.12, 0.13, 0.15, 1 },
      edge = { 0.22, 0.23, 0.25, 1 },
      accent = { 0.9, 0.7, 0.2 },
      text = { 0.94, 0.92, 0.88, 1 },
      off = { 0.55, 0.51, 0.45, 1 },
    }
    DaylightUI.API.CardColors = function() return { card = { 0.1, 0.1, 0.1, 1 }, cardEdge = pal.edge, control = pal.control } end
    DaylightUI.API.Accent = function() return pal.accent[1], pal.accent[2], pal.accent[3] end
    DaylightUI.API.Colors = function() return { TEXT = pal.text, LABEL = { 0.7, 0.7, 0.7 }, OFF = pal.off, VALUE = { 1, 1, 1 } } end
    DaylightUI.API.Input = function() error("must not call single-line DaylightUI.API.Input") end

    ns.db = { ui = { theme = "daylight" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local box = ns.Window.input
    local h = ns.Window.frame.composerHolder
    local function rgb(c) return string.format("%.2f,%.2f,%.2f", c[1], c[2], c[3]) end
    local function edgesMatch(want)
      for i = 1, 4 do if rgb(h.themeEdges[i].color) ~= want then return false end end
      return true
    end

    local r = {
      "bg=" .. rgb(h.bg.color),
      "rest=" .. tostring(edgesMatch("0.22,0.23,0.25")),
      "ink=" .. rgb(box.textColor) .. ":" .. rgb(box.placeholder.textColor),
    }
    box:SetFocus(); box.scripts.OnEditFocusGained(box)
    r[#r + 1] = "focus=" .. tostring(edgesMatch("0.90,0.70,0.20"))
    box:ClearFocus(); box.scripts.OnEditFocusLost(box)
    r[#r + 1] = "blur=" .. tostring(edgesMatch("0.22,0.23,0.25"))

    -- StyleChanged updates tokens while preserving focus state.
    pal.control = { 0.30, 0.31, 0.32, 1 }
    pal.edge = { 0.40, 0.41, 0.42, 1 }
    pal.accent = { 0.10, 0.80, 0.60 }
    pal.text = { 0.85, 0.86, 0.87, 1 }
    pal.off = { 0.45, 0.46, 0.47, 1 }
    onStyle()
    r[#r + 1] = "styleBlur=" .. rgb(h.bg.color) .. ":" .. tostring(edgesMatch("0.40,0.41,0.42")) .. ":" .. rgb(box.textColor) .. ":" .. rgb(box.placeholder.textColor)

    box:SetFocus(); box.scripts.OnEditFocusGained(box)
    pal.accent = { 0.50, 0.20, 0.90 }
    onStyle()
    r[#r + 1] = "styleFocus=" .. tostring(edgesMatch("0.50,0.20,0.90"))
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'bg=0.12,0.13,0.15',
    'rest=true',
    'ink=0.94,0.92,0.88:0.55,0.51,0.45',
    'focus=true',
    'blur=true',
    'styleBlur=0.30,0.31,0.32:true:0.85,0.86,0.87:0.45,0.46,0.47',
    'styleFocus=true',
  ].join('|'));
});

test('Composer: the draft follows chat changes made in code and while the Compact HUD is already up (#61)', () => {
  const out = runLua(`
    ${draftSetup(`{ prefs = {}, currentChat = "fn:Sharp-", chats = {
      { id = "fn:Sharp-", title = "Field Notes", fieldNotes = true, pinned = true, charKey = "Sharp-", created = 1, updated = 3, draft = "about that tip", messages = {} },
      { id = "fn:Sharp-Forever", title = "Field Notes", fieldNotes = true, pinned = true, charKey = "Sharp-Forever", created = 1, updated = 2, messages = {} },
      { id = "B", title = "B", created = 1, updated = 1, draft = "for B", messages = { { id = "q", question = "hi", status = "done", answer = "hello", t = 1 } } },
    } }`)}
    local r = { "before=[" .. BOX() .. "]" }
    -- The character key arrives: the legacy Field Notes merge into the character's own.
    ns.CharKey.Migrate(ns.db, "Sharp-Forever", "Sharp-")
    ns.Window:Refresh()
    r[#r + 1] = tostring(ns.db.currentChat) .. "=[" .. BOX() .. "]"
    -- The HUD is up; something opens chat B and shows the window without a Refresh.
    ns.Window:Collapse()
    local f, show = ns.Window.frame, ns.Window.frame.Show
    rawset(f, "Show", function(self) if not self.shown then show(self) end end) -- WoW: no OnShow when already shown
    ns.Chats:Select("B")
    ns.Window:Show()
    r[#r + 1] = "hud=[" .. BOX() .. "]"
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'before=[about that tip]|fn:Sharp-Forever=[about that tip]|hud=[for B]');
});

test('Chat list: a row\'s age reads now, minutes, hours or days since the chat changed (#59)', () => {
  const out = runLua(`
    local T0 = 1700000000
    local r = {}
    for _, d in ipairs({ -30, 0, 59, 60, 7 * 60, 59 * 60 + 59, 3600, 2 * 3600, 23 * 3600 + 59 * 60, 86400, 3 * 86400, 18 * 86400 }) do
      r[#r + 1] = ns.Window.RelativeAge(T0 - d, T0)
    end
    r[#r + 1] = "[" .. ns.Window.RelativeAge(nil, T0) .. "]"
    RESULT = table.concat(r, ",")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'now,now,now,1m,7m,59m,1h,2h,23h,1d,3d,18d,[]');
});

// As the .toc loads them: rows reduce a reply's rich-text tokens through ui/RichText.lua.
const LIST_FILES = UI_FILES.flatMap((f) => (f === 'ui/Window.lua' ? ['ui/RichText.lua', f] : [f]));

test('Chat list: a row previews the latest turn as one plain line, cut on a whole UTF-8 character (#59)', () => {
  const out = runLua(`
    local function chat(...) return { id = "c", title = "c", updated = 1, messages = { ... } } end
    local P = ns.Window.ChatPreview
    local r = {}
    -- The reply's first line, with its rich-text tokens reduced to what the player sees.
    r[#r + 1] = P(chat({ question = "q", status = "done", answer = "Grab {{item:19019|Thunderfury, Blessed Blade of the Windseeker}}   {{b:now}}.\\n\\nSecond paragraph." }))
    -- No reply yet: the player's own question, as Core:Ask stored it (links as their [name]).
    r[#r + 1] = P(chat({ question = "where is the [Linen Cloth]\\nvendor?", status = "pending" }))
    r[#r + 1] = P(chat({ question = "a | b", status = "done", answer = "  " }))
    -- Only the latest turn counts.
    r[#r + 1] = P(chat({ question = "old", status = "done", answer = "old reply" }, { question = "new?", status = "error" }))
    r[#r + 1] = "[" .. P(chat()) .. "]"
    RESULT = table.concat(r, "#")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'Grab [Thunderfury, Blessed Blade of the Windseeker] now.',
    'You: where is the [Linen Cloth] vendor?',
    'You: a | b',
    'You: new?',
    '[]',
  ].join('#'));

  const cut = runLua(`
    local function valid(s)
      local i, n = 1, #s
      while i <= n do
        local b = s:byte(i)
        local len = b < 128 and 1 or (b >= 240 and 4) or (b >= 224 and 3) or (b >= 192 and 2) or 0
        if len == 0 then return false end
        for k = i + 1, i + len - 1 do
          local c = s:byte(k)
          if not c or c < 128 or c >= 192 then return false end
        end
        i = i + len
      end
      return true
    end
    local long = ns.Window.ChatPreview({ messages = { { question = "q", status = "done", answer = string.rep("Жд", 40) } } })
    local short = ns.Window.ChatPreview({ messages = { { question = "q", status = "done", answer = string.rep("Жд", 30) } } })
    RESULT = tostring(valid(long)) .. "|" .. tostring(long == string.rep("Жд", 30) .. "…") .. "|" .. tostring(short == string.rep("Жд", 30))
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(cut, 'true|true|true');
});

test('Chat list: rows show the preview and age; the age gives way to the delete button; running chats show the activity (#59)', () => {
  const out = runLua(`
    ${draftSetup(`{ prefs = {}, currentChat = "A", chats = {
      { id = "fn:Sharp-Forever", title = "Field Notes", fieldNotes = true, pinned = true, charKey = "Sharp-Forever", created = 1, updated = 1700000000 - 30, messages = { { id = "t", question = "x", status = "done", answer = "tip" } } },
      { id = "A", title = "Gear", created = 1, updated = 1700000000 - 7 * 60, messages = { { id = "a", question = "what now?", status = "done", answer = "Use the {{item:19019|Thunderfury}} | then rest." } } },
      { id = "B", title = "Quests", created = 1, updated = 1700000000 - 2 * 3600, messages = { { id = "b", question = "where is [Linen Cloth]?", status = "pending", cue = "web_search" } } },
    } }`)}
    ns.Window:SetSidebar(true)
    ns.Window:Refresh()
    local rows = {}
    for _, row in ipairs(ns.Window.rows) do if row:IsShown() then rows[row.chatId] = row end end
    local fnRow, a, b = rows["fn:Sharp-Forever"], rows.A, rows.B
    local r = {}
    r[#r + 1] = a.info:GetText() .. "~" .. a.age:GetText() .. "~" .. tostring(a.age:IsShown())
    r[#r + 1] = b.age:GetText()
    r[#r + 1] = b.info:GetText()
    r[#r + 1] = fnRow.info:GetText() .. "~" .. tostring(fnRow.age:IsShown())
    -- Hover shows the delete button and hides the age; leaving brings it back.
    a.scripts.OnEnter(a)
    r[#r + 1] = "hover:" .. tostring(a.deleteBtn:IsShown()) .. tostring(a.age:IsShown())
    a.scripts.OnLeave(a)
    r[#r + 1] = "left:" .. tostring(a.deleteBtn:IsShown()) .. tostring(a.age:IsShown())
    -- First click asks to confirm: the age stays hidden while the button waits, even after a refresh.
    a.scripts.OnEnter(a)
    a.deleteBtn.scripts.OnClick(a.deleteBtn)
    a.scripts.OnLeave(a)
    ns.Window:RefreshList()
    r[#r + 1] = "confirm:" .. a.info:GetText() .. "~" .. tostring(a.age:IsShown())
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'Use the [Thunderfury] || then rest.~7m~true',
    '2h',
    'Fizzi is typing... · Checking dispatches across Azeroth...',
    '1 note~false',
    'hover:truefalse',
    'left:falsetrue',
    'confirm:|cffff6060Click again to delete|r~false',
  ].join('|'));
});

test('Chat list: ages move on while the list is open, without any chat changing, and rest while it is hidden (#59)', () => {
  const out = runLua(`
    local T0 = 1700000000
    ${draftSetup(`{ prefs = {}, currentChat = "A", chats = {
      { id = "A", title = "Gear", created = 1, updated = 1700000000 - 50, messages = { { id = "a", question = "q", status = "done", answer = "hello" } } },
    } }`)}
    ns.Window:SetSidebar(true)
    local f = ns.Window.frame
    local row = ns.Window.rows[1]
    local r = { row.age:GetText() }
    time = function() return T0 + 20 end
    f.scripts.OnUpdate(f, 0.5)
    r[#r + 1] = row.age:GetText()
    time = function() return T0 + 2 * 3600 end
    ns.Window:SetSidebar(false)
    f.scripts.OnUpdate(f, 0.5)
    r[#r + 1] = row.age:GetText()
    ns.Window:SetSidebar(true)
    r[#r + 1] = row.age:GetText()
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'now|1m|1m|2h');
});

// What's new (#60) ----------------------------------------------------------------

const whatsNewSetup = (db = '{ prefs = {}, chats = { { id = "A", title = "A", created = 1, updated = 1, messages = {} } } }') => `
  ns.db = ${db}
  ns.Personas:Set("fizzi")
  ns.Chats:Init()
  function SHOWN() return ns.Window.whatsNewFrame ~= nil and ns.Window.whatsNewFrame:IsShown() end
  function LOGIN() ns.Window:AutoShowWhatsNew() end
  function TICK() local t = C_Timer.timers; C_Timer.timers = {}; for _, x in ipairs(t) do x.fn() end end
`;

test('ns.WhatsNew: newest first, every version has lines, and the top version equals the addon (#60)', () => {
  const out = runLua(`
    local r, prev = {}, nil
    for i, e in ipairs(ns.WhatsNew) do
      if #e.lines == 0 then r[#r + 1] = "empty:" .. e.version end
      if prev and ns.Live.CompareVersions(prev, e.version) ~= 1 then r[#r + 1] = "order:" .. e.version end
      prev = e.version
    end
    if ns.WhatsNew[1].version ~= ns.ADDON_VERSION then r[#r + 1] = "top-not-addon" end
    RESULT = #ns.WhatsNew .. "|" .. table.concat(r, ",")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.match(out, /^\d+\|$/);
  assert.ok(Number(out.split('|')[0]) >= 2);
});

test('What\'s new: a player with no seenVersion and no history is stamped silently; nothing opens (#60)', () => {
  const out = runLua(`
    ${whatsNewSetup('{ prefs = {}, chats = {} }').replace('ns.Personas:Set("fizzi")', '')}
    LOGIN()
    RESULT = tostring(SHOWN()) .. "|" .. tostring(ns.db.prefs.seenVersion == ns.ADDON_VERSION)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'false|true');
});

test('What\'s new: an older seenVersion opens once, stamps it, and the next login stays quiet; Esc closes it (#60)', () => {
  const out = runLua(`
    ${whatsNewSetup()}
    ns.db.prefs.seenVersion = "0.0.1"
    LOGIN()
    local first = SHOWN()
    local title = ns.Window.whatsNewFrame.title:GetText()
    local body = ns.Window.whatsNewFrame.text:GetText()
    local stamped = ns.db.prefs.seenVersion == ns.ADDON_VERSION
    local esc = false
    for _, n in ipairs(UISpecialFrames) do if n == "ForeverAICompanionWhatsNewFrame" then esc = true end end
    ns.Window.whatsNewFrame:Hide()
    LOGIN()
    local windowOpened = ns.Window.frame ~= nil and ns.Window.frame:IsShown()
    RESULT = table.concat({ tostring(first), title, tostring(body:find(ns.WhatsNew[1].lines[1], 1, true) ~= nil), tostring(stamped), tostring(esc), tostring(SHOWN()), tostring(windowOpened) }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, "true|Fizzi's tinkering notes|true|true|true|false|false");
});

test('What\'s new: combat, a running turn or a DaylightUI overlay hold it back without stamping; it opens once they pass (#60)', () => {
  const out = runLua(`
    ${whatsNewSetup()}
    ns.db.prefs.seenVersion = "0.0.1"
    local r = {}
    INCOMBAT = true
    LOGIN()
    r[#r + 1] = tostring(SHOWN()) .. tostring(ns.db.prefs.seenVersion == "0.0.1")
    INCOMBAT = false
    ns.Core.working = true
    TICK()
    r[#r + 1] = tostring(SHOWN()) .. tostring(ns.db.prefs.seenVersion == "0.0.1")
    ns.Core.working = false
    ns.Uplink.busy = true
    TICK()
    r[#r + 1] = tostring(SHOWN())
    ns.Uplink.busy = false
    ns.Window.whatsNewPending = nil
    INCOMBAT = true
    LOGIN()
    local pendingSet = ns.Window.whatsNewPending == true
    C_Timer.timers = {}
    -- Combat ends: the regen event retries at once.
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local early = SHOWN()
    local live = #C_Timer.timers
    TICK()
    r[#r + 1] = tostring(pendingSet) .. tostring(early) .. live .. tostring(SHOWN()) .. tostring(ns.db.prefs.seenVersion == ns.ADDON_VERSION)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'falsetrue|falsetrue|false|truefalse1truetrue');
});

test('What\'s new: Tinker... lists it, opens the dialog and leaves seenVersion alone (#60)', () => {
  const out = runLua(`
    MenuUtil = {
      CreateContextMenu = function(owner, builder)
        local root = { buttons = {} }
        root.CreateTitle = function() end
        root.CreateButton = function(_, lbl, fn) root.buttons[#root.buttons + 1] = { lbl = lbl, fn = fn } end
        builder(owner, root)
        BUILT_MENU = root
      end
    }
    ${whatsNewSetup('{ prefs = {} }')}
    ns.Window:Show()
    ns.Window:OpenTinker(ns.Window.frame.tinkerBtn)
    local item
    for _, b in ipairs(BUILT_MENU.buttons) do if b.lbl == "What's new" then item = b end end
    local before = SHOWN()
    item.fn()
    RESULT = tostring(before) .. "|" .. tostring(SHOWN()) .. "|" .. tostring(ns.db.prefs.seenVersion)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'false|true|nil');
});

test('What\'s new: a player with existing chats and no seenVersion sees it once after login (#60)', () => {
  const out = runLua(`
    ${whatsNewSetup()}
    LOGIN()
    local first = SHOWN()
    ns.Window.whatsNewFrame:Hide()
    LOGIN()
    RESULT = tostring(first) .. "|" .. tostring(SHOWN()) .. "|" .. tostring(ns.db.prefs.seenVersion == ns.ADDON_VERSION)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|false|true');
});

test('What\'s new: retries never stack, and the X button of the What\'s new and copy dialogs hides them (#60)', () => {
  const out = runLua(`
    ${whatsNewSetup()}
    ns.db.prefs.seenVersion = "0.0.1"
    ns.Core.working = true
    LOGIN(); LOGIN(); ns.Window:ScheduleWhatsNew(1)
    local live = 0
    local t = C_Timer.timers; C_Timer.timers = {}
    for _, x in ipairs(t) do x.fn() end
    live = #C_Timer.timers
    ns.Core.working = false
    TICK()
    ns.Window:ShowCopy("x")
    local r = { live, tostring(SHOWN()) }
    for _, f in ipairs({ ns.Window.whatsNewFrame, ns.Window.copyFrame }) do
      local ok = pcall(f.closeBtn.scripts.OnClick, f.closeBtn)
      r[#r + 1] = tostring(ok) .. tostring(f:IsShown())
    end
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, '1|true|truefalse|truefalse');
});

// --- #58: reply summary + persona-whisper echo ---------------------------------

const echoSetup = (db = '{ prefs = {} }') => `
  ns.db = ${db}
  ns.Personas:Set("fizzi")
  ns.Chats:Init()
  LINES = {}
  DEFAULT_CHAT_FRAME = { AddMessage = function(_, text, r, g, b) LINES[#LINES + 1] = { text = text, r = r, g = g, b = b } end }
  ChatTypeInfo = { WHISPER = { r = 0.25, g = 0.5, b = 1 } }
  function CHAT(id)
    local c = { id = id, title = id, created = 1, updated = 1, messages = {} }
    table.insert(ns.db.chats, c)
    return c
  end
  function PENDING(chat, id)
    local e = { id = id, question = "q", status = "pending", t = 1 }
    table.insert(chat.messages, e)
    return e
  end
`;

test('Reply summary: the summary wins, else the first sentence(s) of the plain answer, else a word-boundary cut (#58)', () => {
  const out = runLua(`
    local S = ns.Window.ReplySummary
    local r = {}
    r[#r + 1] = S({ summary = "  Go   north. ", answer = "Something else entirely." })
    r[#r + 1] = S({ answer = "{{b:Fizzi}} says: {{way:Elwynn Forest|42,65|Goldshire}} is close. Then more words follow here.\\n\\nSecond paragraph." })
    r[#r + 1] = S({ answer = "## Route\\nignored" })
    local long = S({ answer = string.rep("alpha ", 60) })
    r[#r + 1] = tostring(#long <= 140) .. ":" .. long:sub(-3)
    r[#r + 1] = S({ answer = "Short one. " .. string.rep("b", 200) .. "." })
    r[#r + 1] = "[" .. S({ answer = "   " }) .. "][" .. S({}) .. "][" .. S(nil) .. "]"
    RESULT = table.concat(r, "#")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'Go north.',
    'Fizzi says: Goldshire (42, 65) is close. Then more words follow here.',
    'Route',
    'true:...',
    'Short one.',
    '[][][]',
  ].join('#'));
});

test('Chat list: a row previews the summary, falling back to the answer, then to "You: ..." (#58)', () => {
  const out = runLua(`
    local P = ns.Window.ChatPreview
    local function chat(e) return { id = "c", title = "c", updated = 1, messages = { e } } end
    RESULT = table.concat({
      P(chat({ question = "q", status = "done", summary = "The short form.", answer = "A much longer answer. With more." })),
      P(chat({ question = "q", status = "done", answer = "No summary here. Second." })),
      P(chat({ question = "q?", status = "pending" })),
    }, "#")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'The short form.#No summary here. Second.#You: q?');
});

test('Core:ApplyReply stores the summary on a good reply, and only there (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local c = CHAT("c1")
    local a, b = PENDING(c, "a"), PENDING(c, "b")
    ns.Core:ApplyReply({ id = "a", ok = true, text = "Full answer.", summary = "  Short   one. " })
    ns.Core:ApplyReply({ id = "b", ok = false, text = "Error: x", summary = "nope" })
    RESULT = tostring(a.summary) .. "|" .. tostring(b.summary)
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'Short one.|nil');
});

test('Echo: a reply nobody is reading prints a persona whisper with [open] and [reply] links (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local c = CHAT("c1")
    PENDING(c, "a")
    ns.Core:ApplyReply({ id = "a", ok = true, text = "Long answer text. More.", summary = "Head | north." })
    local l = LINES[1]
    RESULT = #LINES .. "|" .. l.text .. "|" .. l.r .. "," .. l.g .. "," .. l.b
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, [
    '1',
    `Fizzi whispers: Head || north. |cff71d5ff|Haddon:${ADDON_NAME}:open:c1|h[open]|h|r |cff71d5ff|Haddon:${ADDON_NAME}:reply:c1|h[reply]|h|r`,
    '0.25,0.5,1',
  ].join('|'));
});

test('Echo: modes summary / full / off, and what never echoes (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local c = CHAT("c1")
    local r = {}
    local function reply(id, fields)
      PENDING(c, id)
      local rep = { id = id, ok = true, text = "Answer one. Answer two.", summary = "Sum." }
      for k, v in pairs(fields or {}) do rep[k] = v end
      local before = #LINES
      ns.Core:ApplyReply(rep)
      local line = LINES[before + 1]
      if not line then return "-" end
      return (line.text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", ""):gsub("|H.-|h", ""):gsub("|h", ""))
    end
    r[#r + 1] = ns.Core:EchoMode()
    r[#r + 1] = reply("a")
    ns.Core:SetEchoMode("full")
    r[#r + 1] = reply("b")
    r[#r + 1] = reply("long", { text = string.rep("word ", 200) })
    ns.Core:SetEchoMode("off")
    r[#r + 1] = reply("c")
    ns.Core:SetEchoMode("bogus")
    r[#r + 1] = ns.Core:EchoMode()
    ns.Core:SetEchoMode("summary")
    r[#r + 1] = reply("d", { ok = false, text = "Error: boom" })
    local tip = PENDING(c, "t"); tip.proactive = { kind = "level", key = "k" }
    local before = #LINES
    ns.Core:ApplyReply({ id = "t", ok = true, text = "Tip", summary = "Tip." })
    r[#r + 1] = tostring(#LINES - before)
    RESULT = table.concat(r, "#")
  `, {}, LIST_FILES, LUA_PRELUDE);
  const parts = out.split('#');
  assert.equal(parts[0], 'summary');
  assert.equal(parts[1], 'Fizzi whispers: Sum. [open] [reply]');
  assert.equal(parts[2], 'Fizzi whispers: Answer one. Answer two. [open] [reply]');
  assert.match(parts[3], /^Fizzi whispers: (word )+word\.\.\. \[open\] \[reply\]$/);
  assert.ok(parts[3].length < 460, String(parts[3].length));
  assert.equal(parts[4], '-');
  assert.equal(parts[5], 'off');
  assert.equal(parts[6], '-');
  assert.equal(parts[7], '0');
});

test('Echo: silent while the player reads that chat, and loud again when the window is collapsed, closed or on another chat (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local a, b = CHAT("a"), CHAT("b")
    ns.Chats:Select("a")
    ns.Window:Show()
    local r = {}
    local function reply(chat, id)
      PENDING(chat, id)
      local before = #LINES
      ns.Core:ApplyReply({ id = id, ok = true, text = "x.", summary = "S." })
      return tostring(#LINES - before)
    end
    r[#r + 1] = reply(a, "1")
    r[#r + 1] = reply(b, "2")
    ns.Window:Collapse()
    r[#r + 1] = reply(a, "3")
    ns.Window:Hide()
    r[#r + 1] = reply(a, "4")
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, '0|1|1|1');
});

test('Echo links: [open] selects and shows the chat, [reply] also focuses the composer; unknown ids are ignored (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local a, b = CHAT("a"), CHAT("b")
    ns.Chats:Select("a")
    ns.Window:Show()
    ns.Window:Hide()
    local focused = 0
    ns.Window.input.SetFocus = function() focused = focused + 1 end
    local P = "addon:" .. ns.RichText.ADDON_ID .. ":"
    local r = {}
    r[#r + 1] = tostring(ns.RichText:HandleLink(P .. "open:b", "[open]"))
    r[#r + 1] = ns.db.currentChat .. ":" .. tostring(ns.Window:IsShown()) .. ":" .. focused
    ns.Window:Hide(); ns.Chats:Select("a")
    ns.RichText:HandleLink(P .. "reply:b", "[reply]")
    r[#r + 1] = ns.db.currentChat .. ":" .. tostring(ns.Window:IsShown()) .. ":" .. focused
    ns.Window:Hide(); ns.Chats:Select("a")
    ns.RichText:HandleLink(P .. "open:nope", "[open]")
    ns.RichText:HandleLink(P .. "open:b;drop", "[open]")
    r[#r + 1] = ns.db.currentChat .. ":" .. tostring(ns.Window:IsShown())
    ns.Window:Show(); ns.Window:Collapse()
    ns.RichText:HandleLink(P .. "open:b", "[open]")
    r[#r + 1] = ns.db.currentChat .. ":" .. tostring(ns.Window:IsCollapsed())
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|b:true:0|b:true:1|a:false|b:false');
});

test('Echo links: in combat they only select the chat, never open the window or take focus (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    local a, b = CHAT("a"), CHAT("b")
    ns.Chats:Select("a")
    ns.Window:Show()
    ns.Window:SetCombat(true)
    INCOMBAT = true
    local focused = 0
    ns.Window.input.SetFocus = function() focused = focused + 1 end
    local P = "addon:" .. ns.RichText.ADDON_ID .. ":"
    ns.RichText:HandleLink(P .. "reply:b", "[reply]")
    local r = { ns.db.currentChat, tostring(ns.Window:IsCollapsed()), tostring(focused) }
    ns.Window:Hide()
    ns.Chats:Select("a")
    ns.RichText:HandleLink(P .. "open:b", "[open]")
    r[#r + 1] = ns.db.currentChat .. ":" .. tostring(ns.Window:IsShown())
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'b|true|0|b:false');
});

test('Companion Bubble: the body is the summary, falling back to the answer (#58)', () => {
  const out = runLua(`
    ${echoSetup()}
    ns.Bubble:Place(ns.Bubble:BuildCard())
    ns.Bubble:Show({ status = "done", summary = "Short form.", answer = "A much longer answer." }, { id = "c1" })
    local first = ns.Bubble.frame.body:GetText()
    ns.Bubble:Dismiss()
    ns.Bubble:Show({ status = "done", answer = "Only the answer." }, { id = "c1" })
    RESULT = first .. "|" .. ns.Bubble.frame.body:GetText()
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, 'Short form.|Only the answer.');
});

test('Echo strings exist in English (#58)', () => {
  const out = runLua(`
    RESULT = table.concat({ ns.L.ECHO_WHISPER, ns.L.ECHO_OPEN, ns.L.ECHO_REPLY, ns.L.OPT_ECHO, ns.L.ECHO_SUMMARY, ns.L.ECHO_FULL, ns.L.ECHO_OFF }, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, '%s whispers: %s|[open]|[reply]|Echo replies in chat|Summary|Full reply|Off');
});

// Shared fixture: the companion's fallback and the addon's must agree (#58).
const PARITY_INPUTS = [
  '**Bold** and __under__ and `code` here. Next one.',
  '- first item. second\n- other',
  '1. Step one. Step two.\nline two',
  'See {{item:9|Linen Cloth}} now! Then {{spell:3044|Arcane Shot}}.\nMore',
  'Go to {{way:Elwynn Forest|42.1,65.9|Goldshire}}. Then rest.',
  '## Heading\nbody text',
  '\n\nFirst line only. Second sentence.\n\nSecond paragraph.',
  `${'alpha '.repeat(50)}end`,
  'Short one. ' + 'b'.repeat(200) + '.',
];

test('companion deriveSummary and addon Window.ReplySummary give the same fallback (#58)', () => {
  const lua = (s) => `[==[${s}]==]`;
  const out = runLua(`
    local ins = { ${PARITY_INPUTS.map((s) => lua(cleanAnswer(s))).join(', ')} }
    local r = {}
    for i, a in ipairs(ins) do r[i] = ns.Window.ReplySummary({ answer = a }) end
    RESULT = table.concat(r, "\\1")
  `, {}, LIST_FILES, LUA_PRELUDE).split('\u0001');
  PARITY_INPUTS.forEach((s, i) => assert.equal(out[i], deriveSummary(s), JSON.stringify(s)));
});

// #49: the Compact HUD shows the reply summary and a click opens a scrollable peek with the full reply.
function hudPeekLua() {
  return `
    local secureTemplates = 0
    local rawCreate = CreateFrame
    CreateFrame = function(kind, name, parent, tpl)
      if type(tpl) == "string" and tpl:find("Secure") then secureTemplates = secureTemplates + 1 end
      return rawCreate(kind, name, parent, tpl)
    end
    local protectedCalls = 0
    for _, fn in ipairs({ "RegisterStateDriver", "UnregisterStateDriver", "SecureHandlerSetFrameRef",
      "SetOverrideBindingClick", "ClearOverrideBindings", "RegisterAttributeDriver" }) do
      _G[fn] = function() protectedCalls = protectedCalls + 1 end
    end
    ns.db = { ui = { theme = "auto" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    local chat = ns.Chats:Current()
    local W = ns.Window
    local long = "{{item:19019|Thunderfury}} is the answer. " .. string.rep("More detail follows here. ", 40)
    local entry = { id = "r1", question = "Q?", t = 1700000000, status = "done", answer = long, summary = "Short summary." }
    ns.Chats:AddMessage(chat, entry)
    W:Show()
    W:Collapse()
    local f = W.frame
    local out = {}
    local function add(v) out[#out + 1] = tostring(v) end

    -- HUD line shows the summary; the peek is closed
    add(f.hudLine:GetText() == "Short summary.")
    add(W.peek == nil or not W.peek:IsShown())

    -- no summary: falls back to a derived first sentence, never the whole answer
    entry.summary = nil
    W:RefreshHUD()
    add(f.hudLine:GetText() == W.ReplySummary(entry) and f.hudLine:GetText() ~= "")
    entry.summary = "Short summary."
    W:RefreshHUD()

    -- click opens the peek with the full reply
    f.hudHit:Click()
    local p = W.peek
    add(p and p:IsShown())
    add(p.text:GetText() == W.RenderAnswer(long))
    add(p.scroll.scrollChild == p.child)
    add(type(p.child:GetScript("OnHyperlinkClick")) == "function")
    add(table.concat(UISpecialFrames, ","):find("ForeverAICompanionPeek", 1, true) ~= nil)

    -- links route to RichText.HandleLink (the combat guard is the secure-template and protected-call check at the end)
    local seen = {}
    ns.RichText = { HandleLink = function(_, link) seen[#seen + 1] = link; return true end,
      Format = function(s) return s end, Plain = function(s) return s end }
    p.child:GetScript("OnHyperlinkClick")(p.child, "item:19019", "[Thunderfury]", "LeftButton")
    INCOMBAT = true
    p.child:GetScript("OnHyperlinkClick")(p.child, "addon:ForeverAICompanion:open:abc", "[open]", "LeftButton")
    add(#seen == 2)

    -- a second click closes; reopening works while InCombatLockdown() is true
    f.hudHit:Click()
    add(not p:IsShown())
    FIRE("PLAYER_REGEN_DISABLED")
    add(W:IsCollapsed())
    f.hudHit:Click()
    add(p:IsShown())

    -- a streaming reply: the peek follows last.partial
    local pend = { id = "r2", question = "Next?", t = 1700000001, status = "pending", partial = "Partial words so far" }
    ns.Chats:AddMessage(chat, pend)
    W:RefreshHUD()
    add(p:IsShown() and p.text:GetText() == "Partial words so far" and f.hudLine:GetText() == "Partial words so far")

    -- placement: above the HUD, flipped below near the top of the screen
    f.topVal = 300
    W:RefreshPeek()
    local above = p.points[1] and p.points[1].p == "BOTTOM"
    f.topVal = 700
    W:RefreshPeek()
    local below = p.points[1] and p.points[1].p == "TOP"
    add(above and below)
    -- a very long reply: the panel caps at 12 lines, the scroll child keeps the full height
    p.text.GetStringHeight = function() return 1000 end
    f.topVal = 300
    W:RefreshPeek()
    add(p.h == 204 and p.child.h == 1004)
    -- no room above or below: the side with more room wins
    f.topVal = 650; f.bottomVal = 10
    W:RefreshPeek()
    local roomAbove = p.points[1] and p.points[1].p == "BOTTOM"
    f.topVal = 550; f.bottomVal = 400
    W:RefreshPeek()
    add(roomAbove and p.points[1].p == "TOP")
    f.topVal = nil; f.bottomVal = nil
    p.text.GetStringHeight = nil

    -- an open peek keeps the HUD awake; once closed the HUD sleeps as usual
    for _, m in ipairs(chat.messages) do if m.status == "pending" then m.status = "done"; m.partial = nil end end
    W:Wake(true)
    NOW = NOW + 100
    f.scripts.OnUpdate(f, 0.1)
    add(not W.asleep)
    p:Hide()
    NOW = NOW + 100
    f.scripts.OnUpdate(f, 0.1)
    add(W.asleep == true)
    W:Wake(true)
    f.hudHit:Click()
    add(p:IsShown())
    f:Hide()
    add(not p:IsShown())
    f:Show()

    -- Esc / OnHide closes quietly; Expand and Hide close it too
    p:Hide()
    add(not p:IsShown())
    pend.status = "done"; pend.answer = "Done now."; pend.partial = nil
    W:RefreshHUD()
    f.hudHit:Click()
    add(p:IsShown())
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    W:Collapse()
    f.hudHit:Click()
    W:Expand()
    add(not p:IsShown())
    W:Collapse()
    f.hudHit:Click()
    W:Hide()
    add(not p:IsShown())

    -- error / hello lines have nothing to peek: the click does nothing
    W:Show(); W:Collapse()
    entry.status = "error"; pend.status = "error"
    W:RefreshHUD()
    f.hudHit:Click()
    add(not p:IsShown() and f.peekText == false and W:IsCollapsed())

    add(secureTemplates == 0 and protectedCalls == 0)
    RESULT = table.concat(out, ",")
  `;
}

test('Compact HUD peek: summary line, full-reply panel, links, combat, close paths (blizzard) (#49)', () => {
  const out = runLua(hudPeekLua(), {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, Array(26).fill('true').join(','), out);
});

test('Compact HUD peek: the same under DaylightUI (#49)', () => {
  const out = runLua(DUI_WINDOW_MOCK + hudPeekLua(), {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, Array(26).fill('true').join(','), out);
});

// --- #85: wider sidebar defaults, viewport-synced chat list rows, draggable divider ---

test('Sidebar defaults: fresh profile uses 760px window and 228px sidebar; saved window width is preserved (#85)', () => {
  const fresh = runLua(`
    ns.db = { prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local s = ns.db.ui
    local btn = ns.Window.newChatBtn
    local tl, tr
    for _, pt in ipairs(btn and btn.points or {}) do
      if pt.p == "TOPLEFT" then tl = pt.x end
      if pt.p == "TOPRIGHT" then tr = pt.x end
    end
    RESULT = table.concat({
      tostring(s.width),
      tostring(ns.Window.frame:GetWidth()),
      tostring(s.sidebarWidth),
      tostring(ns.Window.side:GetWidth()),
      tostring(btn and btn:GetWidth()),
      tostring(tl) .. ":" .. tostring(tr),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(fresh, '760|760|nil|228|210|9:-9');

  const existing = runLua(`
    ns.db = { ui = { width = 720, height = 500 }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    RESULT = table.concat({
      tostring(ns.db.ui.width),
      tostring(ns.Window.frame:GetWidth()),
      tostring(ns.db.ui.sidebarWidth),
      tostring(ns.Window.side:GetWidth()),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(existing, '720|720|nil|228');
});

test('Sidebar chat list: scroll child and rows fit viewport across blizzard scrollbar, daylight, and bare modes (#85)', () => {
  const scenario = (setup) => runLua(setup + `
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    local c = { id = "c1", title = "Dungeon Plan", created = 1, updated = 1700000000 - 86400 * 2,
      messages = { { id = "m1", question = "q", status = "done", answer = "Bring potions", t = 1 } } }
    table.insert(ns.db.chats, c)
    ns.Chats:Select("c1")
    ns.Window:Show()
    local ls = ns.Window.listScroll
    local rightOffset
    for _, pt in ipairs(ls.points) do
      if pt.p == "BOTTOMRIGHT" then rightOffset = pt.x end
    end
    local row = ns.Window.rows[1]
    local initial = table.concat({
      tostring(rightOffset),
      tostring(ns.Window.list:GetWidth()),
      tostring(row:GetWidth()),
      tostring(ns.Theme:ScrollRightInset(ls)),
    }, ":")
    -- Reflows when sidebar widens and listScroll fires OnSizeChanged.
    ns.Window.side:SetWidth(280)
    if ls.scripts.OnSizeChanged then ls.scripts.OnSizeChanged(ls, 280 - 6 + rightOffset, 400) end
    local resized = ns.Window.list:GetWidth() .. ":" .. row:GetWidth()
    RESULT = initial .. "|" .. resized
  `, {}, LIST_FILES, LUA_PRELUDE);

  // 1. Blizzard with templated ScrollBar: 26px right inset -> 228 - 6 - 26 = 196px; at 280 -> 248px.
  const blizzScroll = scenario(`
    local origCreate = CreateFrame
    CreateFrame = function(kind, name, parent, tpl)
      local f = origCreate(kind, name, parent, tpl)
      if tpl == "ScrollFrameTemplate" then f.ScrollBar = origCreate("Slider", nil, f) end
      return f
    end
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
  `);
  assert.equal(blizzScroll, '-26:196:196:26|248:248');

  // 2. DaylightUI scroll bar: 8px right inset -> 228 - 6 - 8 = 214px; at 280 -> 266px.
  const daylightScroll = scenario(DUI_WINDOW_MOCK + `
    DaylightUI.API.Scroll = function(sf) return { Update = function() end } end
    ns.db = { ui = { theme = "daylight" }, prefs = {} }
  `);
  assert.equal(daylightScroll, '-8:214:214:8|266:266');

  // 3. Bare scroll (no ScrollBar template): 6px right inset -> 228 - 6 - 6 = 216px; at 280 -> 268px.
  const bareScroll = scenario(`
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
  `);
  assert.equal(bareScroll, '-6:216:216:6|268:268');
});

test('Sidebar clamping: narrow window clamps rendered width non-destructively and OnGripReset clears sidebarWidth (#85)', () => {
  const duiOut = runLua(DUI_WINDOW_MOCK + `
    DaylightUI.API.Scroll = function() return { Update = function() end } end
    ns.db = { ui = { theme = "daylight", width = 760, height = 500, sidebarWidth = 340 }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local s = ns.db.ui
    local r = {}
    r[#r + 1] = "init=" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.newChatBtn:GetWidth() .. ":" .. ns.Window.list:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    -- Shrink to 580: bodyW = 564, gap = 6, mainFloor = 320 -> maxW = 238; saved 340 untouched.
    GRIP_OPTS.set(580, 420)
    r[#r + 1] = "narrow=" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.newChatBtn:GetWidth() .. ":" .. ns.Window.list:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    -- Widen back to 760: saved 340 restores.
    GRIP_OPTS.set(760, 500)
    r[#r + 1] = "wide=" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.newChatBtn:GetWidth() .. ":" .. ns.Window.list:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    -- Corner-grip reset clears sidebarWidth alongside window size/position.
    GRIP_OPTS.reset()
    r[#r + 1] = "reset=" .. ns.Window.frame:GetWidth() .. "x" .. ns.Window.frame:GetHeight() .. ":" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.newChatBtn:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(
    duiOut,
    'init=340:322:326:340|narrow=238:220:224:340|wide=340:322:326:340|reset=760x500:228:210:nil',
  );

  // Blizzard fallback shell (padL=12, padR=-12, gap=8): OnSizeChanged clamps non-destructively; min/max bounds [180, 360].
  const blizzOut = runLua(`
    ns.db = { ui = { theme = "blizzard", width = 800, height = 500, sidebarWidth = 500 }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local f = ns.Window.frame
    local s = ns.db.ui
    local r = { "overMax=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth) }
    s.sidebarWidth = 90
    ns.Window:Refresh()
    r[#r + 1] = "underMin=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    s.sidebarWidth = 340
    ns.Window:Refresh()
    r[#r + 1] = "saved=" .. ns.Window.side:GetWidth()
    -- Shrink via OnSizeChanged to 580: bodyW = 556, gap = 8, mainFloor = 320 -> maxW = 228.
    f:SetSize(580, 420)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 580, 420) end
    r[#r + 1] = "shrunk=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    f:SetSize(800, 500)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 800, 500) end
    r[#r + 1] = "restored=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(blizzOut, 'overMax=360:500|underMin=180:90|saved=340|shrunk=228:340|restored=340:340');
});

test('Sidebar divider: themed 1px->2px hairline/accent, tooltip, StyleChanged repaint, and visibility (#85)', () => {
  const out = runLua(DUI_WINDOW_MOCK + `
    local onStyle
    local origFor = DaylightUI.API.For
    DaylightUI.API.For = function(...)
      local m = origFor(...)
      m.On = function(ev, fn) if ev == "StyleChanged" then onStyle = fn end end
      return m
    end
    local pal = {
      line = { 0.40, 0.42, 0.44, 0.20 },
      accent = { 0.90, 0.70, 0.20 },
    }
    DaylightUI.API.CardColors = function() return { card = { 0.1, 0.1, 0.1, 1 }, cardEdge = { 0.2, 0.2, 0.2, 1 }, line = pal.line } end
    DaylightUI.API.Accent = function() return pal.accent[1], pal.accent[2], pal.accent[3] end
    DaylightUI.API.PaintAccent = function(tex) tex:SetVertexColor(0.5, 0.2, 0.8, 1) end
    local tipLines, tipShown = {}, false
    GameTooltip = {
      SetOwner = function() tipLines = {} end,
      AddLine = function(_, txt) tipLines[#tipLines + 1] = txt end,
      SetText = function(_, txt) tipLines[#tipLines + 1] = txt end,
      Show = function() tipShown = true end,
      Hide = function() tipShown = false end,
    }

    ns.db = { ui = { theme = "daylight" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()

    local div = ns.Window.sidebarDivider
    local function rgb(c) return string.format("%.2f,%.2f,%.2f", c[1], c[2], c[3]) end
    local r = {}
    r[#r + 1] = "w=" .. tostring(div:GetWidth()) .. ":line=" .. tostring(div.line:GetWidth()) .. ":" .. rgb(div.line.color)
    -- Hover switches 1px hairline -> 2px accent and shows localized tooltip.
    div.scripts.OnEnter(div)
    r[#r + 1] = "hover=" .. tostring(div.line:GetWidth()) .. ":" .. rgb(div.line.color) .. ":" .. tostring(tipShown) .. ":" .. tostring(tipLines[1])
    -- StyleChanged repaints active accent live.
    pal.accent = { 0.15, 0.75, 0.95 }
    onStyle()
    r[#r + 1] = "styleHover=" .. tostring(div.line:GetWidth()) .. ":" .. rgb(div.line.color)
    -- Leave returns to 1px resting hairline (untouched by PaintAccent vertex color) and hides tooltip.
    div.scripts.OnLeave(div)
    r[#r + 1] = "leave=" .. tostring(div.line:GetWidth()) .. ":" .. rgb(div.line.color) .. ":" .. tostring(tipShown) .. ":" .. tostring(rawget(div.line, "vertexColor") == nil and rawget(div.activeLine, "vertexColor") ~= nil)
    -- StyleChanged repaints resting line live.
    pal.line = { 0.60, 0.61, 0.62, 0.30 }
    onStyle()
    r[#r + 1] = "styleRest=" .. tostring(div.line:GetWidth()) .. ":" .. rgb(div.line.color)

    -- Hiding/collapsing while hovered clears stale hover state so reopening shows the 1px resting hairline.
    div.scripts.OnEnter(div)
    ns.Window:Collapse()
    r[#r + 1] = "visHud=" .. tostring(div:IsShown()) .. ":" .. tostring(div.hovered) .. ":" .. tostring(div.line:GetWidth())
    ns.Window:Expand()
    r[#r + 1] = "visExp=" .. tostring(div:IsShown()) .. ":" .. tostring(div.line:GetWidth())
    ns.Window:SetSidebar(false)
    r[#r + 1] = "visSideOff=" .. tostring(div:IsShown())
    ns.Window:Collapse()
    ns.Window:Expand()
    r[#r + 1] = "visSideOffExp=" .. tostring(div:IsShown())
    ns.Window:SetSidebar(true)
    r[#r + 1] = "visSideOn=" .. tostring(div:IsShown())
    RESULT = table.concat(r, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'w=8:line=1:0.40,0.42,0.44',
    'hover=2:0.90,0.70,0.20:true:Drag to resize · Right-click to reset',
    'styleHover=2:0.15,0.75,0.95',
    'leave=1:0.40,0.42,0.44:false:true',
    'styleRest=1:0.60,0.61,0.62',
    'visHud=false:false:1',
    'visExp=true:1',
    'visSideOff=false',
    'visSideOffExp=false',
    'visSideOn=true',
  ].join('|'));
});

test('Sidebar divider drag: scaled cursor delta, live reflow, clamping, persistence, right-click reset, and hide/collapse cancellation (#85)', () => {
  const out = runLua(`
    local cursorX = 300
    GetCursorPosition = function() return cursorX, 200 end
    ns.db = { ui = { theme = "blizzard", width = 760, height = 500 }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    local c = { id = "c1", title = "Plan", created = 1, updated = 1700000000,
      messages = { { id = "m1", question = "q", status = "done", answer = "ans", t = 1 } } }
    table.insert(ns.db.chats, c)
    ns.Chats:Select("c1")
    ns.Window:Show()

    local f = ns.Window.frame
    local div = ns.Window.sidebarDivider
    local s = ns.db.ui
    -- Ensure StartSizing is never used by divider drag.
    local startSizingCalls = 0
    rawset(f, "StartSizing", function() startSizingCalls = startSizingCalls + 1 end)
    rawset(ns.Window.side, "StartSizing", function() startSizingCalls = startSizingCalls + 1 end)

    -- Track live conversation reflows while dragging.
    local convReflows = 0
    local origConv = ns.Window.RefreshConversation
    ns.Window.RefreshConversation = function(self, ...)
      convReflows = convReflows + 1
      return origConv(self, ...)
    end

    -- Effective scale 0.75: moving +45 raw px = +60 UI px (228 -> 288).
    f.effScale = 0.75
    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    local r = { "dragStart=" .. tostring(div.line:GetWidth()) .. ":" .. tostring(div.scripts.OnUpdate ~= nil) }
    -- Stationary cursor -> no extra reflow.
    div.scripts.OnUpdate(div, 0.016)
    local reflowAtRest = convReflows
    -- Move +45 raw px -> +60 UI px -> 288px, live reflows list + conversation, not yet persisted.
    cursorX = 345
    div.scripts.OnUpdate(div, 0.016)
    r[#r + 1] = "live=" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.list:GetWidth() .. ":" .. tostring(s.sidebarWidth) .. ":" .. tostring(convReflows > reflowAtRest)
    -- Release saves 288.
    div.scripts.OnMouseUp(div, "LeftButton")
    r[#r + 1] = "saved=" .. tostring(s.sidebarWidth) .. ":" .. tostring(div.scripts.OnUpdate == nil) .. ":" .. tostring(div.line:GetWidth())

    -- Drag past upper (360) and lower (180) bounds.
    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 600
    div.scripts.OnMouseUp(div, "LeftButton")
    r[#r + 1] = "clampedMax=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)

    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 0
    div.scripts.OnMouseUp(div, "LeftButton")
    r[#r + 1] = "clampedMin=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)

    -- Drag on narrow window (580px, blizzard fallback pad 12/-12, gap 8 -> max 228): clamps to 228.
    f:SetSize(580, 420)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 580, 420) end
    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 600
    div.scripts.OnMouseUp(div, "LeftButton")
    r[#r + 1] = "narrowMax=" .. ns.Window.side:GetWidth() .. ":" .. tostring(s.sidebarWidth)
    f:SetSize(760, 500)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 760, 500) end

    -- Persist a custom width (270), then test mid-drag cancellation on Collapse and Hide.
    s.sidebarWidth = 270
    ns.Window:Refresh()
    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 360 -- live would be 350
    div.scripts.OnUpdate(div, 0.016)
    ns.Window:Collapse()
    r[#r + 1] = "cancelCollapse=" .. tostring(s.sidebarWidth) .. ":" .. tostring(div.scripts.OnUpdate == nil) .. ":" .. tostring(div.dragging)
    ns.Window:Expand()
    r[#r + 1] = "afterCollapseExp=" .. ns.Window.side:GetWidth()

    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 360
    div.scripts.OnUpdate(div, 0.016)
    ns.Window:Hide()
    r[#r + 1] = "cancelHide=" .. tostring(s.sidebarWidth) .. ":" .. tostring(div.scripts.OnUpdate == nil) .. ":" .. tostring(div.dragging)
    ns.Window:Show()
    r[#r + 1] = "afterHideShow=" .. ns.Window.side:GetWidth()

    -- Right-click resets sidebarWidth to nil (228px).
    div.scripts.OnMouseDown(div, "RightButton")
    r[#r + 1] = "rightReset=" .. tostring(s.sidebarWidth) .. ":" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.newChatBtn:GetWidth()
    -- Right-clicking mid-drag when sidebarWidth is already nil still reflows back to 228px.
    cursorX = 300
    div.scripts.OnMouseDown(div, "LeftButton")
    cursorX = 345 -- live width 288
    div.scripts.OnUpdate(div, 0.016)
    local beforeRightReflows = convReflows
    div.scripts.OnMouseDown(div, "RightButton")
    r[#r + 1] = "midDragReset=" .. tostring(s.sidebarWidth) .. ":" .. ns.Window.side:GetWidth() .. ":" .. ns.Window.list:GetWidth() .. ":" .. tostring(convReflows > beforeRightReflows)
    r[#r + 1] = "noStartSizing=" .. tostring(startSizingCalls == 0)
    RESULT = table.concat(r, "|")
  `, {}, LIST_FILES, LUA_PRELUDE);
  assert.equal(out, [
    'dragStart=2:true',
    'live=288:276:nil:true',
    'saved=288:true:1',
    'clampedMax=360:360',
    'clampedMin=180:180',
    'narrowMax=228:228',
    'cancelCollapse=270:true:false',
    'afterCollapseExp=270',
    'cancelHide=270:true:false',
    'afterHideShow=270',
    'rightReset=nil:228:210',
    'midDragReset=nil:228:216:true',
    'noStartSizing=true',
  ].join('|'));
});

test('DaylightUI Companion Window shell is fully opaque across resizes and Compact HUD lifecycle without affecting other surfaces or Blizzard mode (#93)', () => {
  const daylightOut = runLua(DUI_WINDOW_MOCK + `
    local skinCalls = {}
    local fadeCalls = {}
    DaylightUI.API.Skin = function(frame, opts)
      skinCalls[#skinCalls + 1] = {
        frame = frame,
        opts = opts,
        window = opts and opts.window,
        bgAlpha = opts and opts.bgAlpha,
      }
      -- Mutate opts to verify callers do not reuse a shared table across resizes.
      if type(opts) == "table" then opts.bgAlpha = 0.25 end
    end
    DaylightUI.API.Fade = function(region, toAlpha, dur)
      fadeCalls[#fadeCalls + 1] = { region = region, toAlpha = toAlpha, dur = dur }
      if region and region.SetAlpha then region:SetAlpha(toAlpha) end
    end

    ns.db = { ui = { theme = "daylight" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local f = ns.Window.frame

    -- 1. Initial Companion Window creation.
    local c1 = skinCalls[#skinCalls]
    local initOk = tostring(c1 and c1.frame == f and c1.window == true and c1.bgAlpha == 1)

    -- 2. Resize triggers OnSizeChanged -> re-skins with fresh opts { window = true, bgAlpha = 1 }.
    f:SetSize(820, 560)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 820, 560) end
    local c2 = skinCalls[#skinCalls]
    local resizeOk = tostring(c2 and c2.frame == f and c2.window == true and c2.bgAlpha == 1 and c2.opts ~= c1.opts)

    -- 3. Collapse into Compact HUD (including OnSizeChanged from HUD sizing), Sleep, Wake, and Expand.
    ns.Window:Collapse()
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, f:GetWidth(), f:GetHeight()) end
    local cHud = skinCalls[#skinCalls]
    local hudSkinOk = tostring(cHud and cHud.frame == f and cHud.window == true and cHud.bgAlpha == 1)
    ns.Window:Sleep()
    local asleepAlpha = f:GetAlpha()
    local asleepFade = fadeCalls[#fadeCalls]
    local sleepOk = tostring(asleepAlpha == 0.4 and asleepFade and asleepFade.region == f and asleepFade.toAlpha == 0.4)
    ns.Window:Wake(true)
    local awakeAlpha = f:GetAlpha()
    ns.Window:Expand()
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, f:GetWidth(), f:GetHeight()) end
    local cExp = skinCalls[#skinCalls]
    local expandOk = tostring(awakeAlpha == 1 and f:GetAlpha() == 1 and cExp and cExp.frame == f and cExp.window == true and cExp.bgAlpha == 1)

    -- 4. Secondary daylight surfaces remain on DaylightUI default windowAlpha (no bgAlpha override).
    local dlg = ns.Theme:CreateDialogShell("TestDaylightDialog", 400, 300, function() end)
    local cDlg = skinCalls[#skinCalls]
    local bubble = CreateFrame("Frame", nil, UIParent)
    ns.Theme:StyleCard(bubble, "bubble")
    local cBub = skinCalls[#skinCalls]
    local prompt = ns.Theme:PromptReload("blizzard")
    local cPrompt = skinCalls[#skinCalls]
    local secondaryUnchanged = tostring(
      (cDlg and cDlg.frame == dlg and cDlg.window == true and cDlg.bgAlpha == nil)
      and (cBub and cBub.frame == bubble and cBub.window == true and cBub.bgAlpha == nil)
      and (cPrompt and cPrompt.frame == prompt and cPrompt.window == true and cPrompt.bgAlpha == nil)
    )

    RESULT = table.concat({ initOk, resizeOk, hudSkinOk, sleepOk, expandOk, secondaryUnchanged }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(daylightOut, 'true|true|true|true|true|true');

  // 5. Blizzard Theme Mode (even with DaylightUI present) never calls DaylightUI.API.Skin.
  const blizzardOut = runLua(DUI_WINDOW_MOCK + `
    MOCK_BUTTON_FRAME_TPL = true
    local skinCount = 0
    DaylightUI.API.Skin = function() skinCount = skinCount + 1 end

    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local f = ns.Window.frame
    f:SetSize(820, 560)
    if f.scripts.OnSizeChanged then f.scripts.OnSizeChanged(f, 820, 560) end
    RESULT = tostring(ns.Theme:IsDaylight()) .. "|" .. tostring(f.shellType) .. "|" .. tostring(skinCount)
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(blizzardOut, 'false|ButtonFrameTemplate|0');
});
