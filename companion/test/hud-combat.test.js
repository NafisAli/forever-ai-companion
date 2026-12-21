// Issue #78: Compact HUD collapses its composer row in combat instead of showing a health StatusBar.
// Tests both blizzard (ButtonFrameTemplate + fallback) and daylight themes with geometry-faithful mocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';

const UI_FILES = [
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
  'ui/Theme.lua',
  'ui/RichText.lua',
  'ui/Window.lua',
  'ui/Bubble.lua',
  'ui/Button.lua',
  'transport/Probe.lua',
  'core/Core.lua',
  'ui/Options.lua',
];

const LUA_PRELUDE = `
  FONT_SIZE = FONT_SIZE or 12
  SECURE_TEMPLATES = {}
  PROTECTED_CALLS = 0
  STATUS_BARS = 0
  REGISTERED_EVENTS = {}
  HEALTH_CALLS = 0

  local function newMockRegion(kind, name, parent, tpl)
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
      mouseEnabled = true,
      points = {},
      pointCalls = 0,
      heightLog = {},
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
        if type(rel) == "number" then x, y, rel, rp = rel, rp, nil, nil end
        self.points[#self.points + 1] = { p = p, rel = rel, rp = rp, x = x or 0, y = y or 0 }
        self.pointCalls = self.pointCalls + 1
      end,
      GetPoint = function(self, idx)
        local pt = self.points[idx or 1]
        if pt then return pt.p, pt.rel, pt.rp, pt.x or 0, pt.y or 0 end
        return nil
      end,
      ClearAllPoints = function(self) self.points = {} end,
      SetAllPoints = function(self, rel)
        self.points = { { p = "TOPLEFT", rel = rel, rp = "TOPLEFT", x = 0, y = 0 }, { p = "BOTTOMRIGHT", rel = rel, rp = "BOTTOMRIGHT", x = 0, y = 0 } }
        self.pointCalls = self.pointCalls + 1
      end,
      SetSize = function(self, w, h)
        self.w = w
        self.h = h
        self.heightLog[#self.heightLog + 1] = h
      end,
      SetWidth = function(self, w) self.w = w end,
      SetHeight = function(self, h)
        self.h = h
        self.heightLog[#self.heightLog + 1] = h
      end,
      GetWidth = function(self) return self.w end,
      GetHeight = function(self) return self.h end,
      GetBottom = function(self)
        local pt = self.points[1]
        if pt and pt.p == "BOTTOM" and pt.rel then
          local relB = pt.rel:GetBottom() or 0
          return relB + (pt.y or 0)
        end
        return rawget(self, "bottomVal")
      end,
      GetTop = function(self)
        local b = self:GetBottom()
        if b ~= nil and self.h > 0 then return b + self.h end
        return rawget(self, "topVal")
      end,
      GetEffectiveScale = function(self) return 1 end,
      Show = function(self)
        self.shown = true
        if self.scripts.OnShow then self.scripts.OnShow(self) end
      end,
      Hide = function(self)
        self.shown = false
        if self.scripts.OnHide then self.scripts.OnHide(self) end
      end,
      IsShown = function(self) return self.shown == true end,
      IsVisible = function(self) return self.shown == true end,
      SetShown = function(self, v) if v then self:Show() else self:Hide() end end,
      EnableMouse = function(self, v) self.mouseEnabled = (v ~= false) end,
      IsMouseEnabled = function(self) return self.mouseEnabled ~= false end,
      SetParent = function(self, p) self.parent = p end,
      GetParent = function(self) return self.parent end,
      GetChildren = function(self) return (table.unpack or unpack)(self.children or {}) end,
      GetName = function(self) return self.name end,
      SetFrameStrata = function(self, s) self.strata = s end,
      GetFrameStrata = function(self) return self.strata end,
      SetFrameLevel = function(self, lv) self.level = lv end,
      GetFrameLevel = function(self) return self.level or 1 end,
      SetText = function(self, txt) self.textValue = txt end,
      GetText = function(self) return self.textValue or "" end,
      SetMultiLine = function(self, v) self.multiLine = v end,
      SetMaxLetters = function(self, n) self.maxLetters = n end,
      SetFocus = function(self) self.focused = true end,
      ClearFocus = function(self) self.focused = false end,
      HasFocus = function(self) return self.focused == true end,
      SetTextColor = function(self, r, g, b, a) self.textColor = { r, g, b, a } end,
      SetJustifyV = function(self, v) self.justifyV = v end,
      SetJustifyH = function(self, v) self.justifyH = v end,
      SetWordWrap = function(self, v) self.wordWrap = v end,
      SetColorTexture = function(self, r, g, b, a) self.color = { r, g, b, a } end,
      SetVertexColor = function(self, r, g, b, a) self.vertexColor = { r, g, b, a } end,
      SetTexture = function(self, tex) self.texture = tex end,
      SetRotation = function(self, ang) self.rotation = ang end,
      SetAlpha = function(self, a) self.alpha = a end,
      GetAlpha = function(self) return self.alpha end,
      GetStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetUnboundedStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetStringHeight = function(self)
        local text = self.textValue or ""
        local lh = (self.fontSize or FONT_SIZE) + 2
        local maxW = (self.w and self.w > 0) and self.w or 240
        local lines = 0
        for line in (text .. "\\n"):gmatch("(.-)\\n") do
          lines = lines + math.max(1, math.ceil((#line * 6) / maxW))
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
        self.scripts[ev] = function(...) if prev then prev(...) end fn(...) end
      end,
      CreateTexture = function(self) return newMockRegion("Texture", nil, self) end,
      CreateFontString = function(self)
        local fs = newMockRegion("FontString", nil, self)
        fs.fontSize = FONT_SIZE
        return fs
      end,
      CreateMaskTexture = function(self) return newMockRegion("Mask", nil, self) end,
      AddMaskTexture = function(self, m) self.masks[#self.masks + 1] = m end,
      SetFontObject = function(self, fo)
        self.fontObject = fo
        if fo and fo.fontSize then self.fontSize = fo.fontSize end
      end,
      SetFont = function(self, f, sz, fl)
        self.fontArgs = { f, sz, fl }
        if sz then self.fontSize = sz end
      end,
      GetFont = function(self) return "Fonts\\\\FRIZQT__.TTF", self.fontSize or FONT_SIZE, "" end,
      Click = function(self, btn)
        if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end
      end,
      RegisterEvent = function(self, ev)
        self.events[ev] = true
        REGISTERED_EVENTS[ev] = true
      end,
      UnregisterEvent = function(self, ev) self.events[ev] = nil end,
      RegisterUnitEvent = function(self, ev)
        self.events[ev] = true
        REGISTERED_EVENTS[ev] = true
      end,
    }
    local noop = function() end
    return setmetatable(r, { __index = function(_, k) return methods[k] or noop end })
  end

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
  UIParent = newMockRegion("Frame", "UIParent"); UIParent.w = 1280; UIParent.h = 720; UIParent.bottomVal = 0
  Minimap = newMockRegion("Frame", "Minimap", UIParent); Minimap.w = 140; Minimap.h = 140
  BackdropTemplateMixin = {}
  NOW = 100
  GetTime = function() return NOW end
  time = function() return 1700000000 end
  date = os.date
  GetLocale = function() return "enUS" end
  INCOMBAT = false
  InCombatLockdown = function() return INCOMBAT end
  UnitAffectingCombat = function() return INCOMBAT end
  UnitHealth = function() HEALTH_CALLS = HEALTH_CALLS + 1; error("UnitHealth must never be called") end
  UnitHealthMax = function() HEALTH_CALLS = HEALTH_CALLS + 1; error("UnitHealthMax must never be called") end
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
  C_Timer = { timers = {}, After = function(sec, fn) C_Timer.timers[#C_Timer.timers + 1] = { sec = sec, fn = fn } end, NewTicker = function() end }
  for _, fn in ipairs({ "RegisterStateDriver", "UnregisterStateDriver", "SecureHandlerSetFrameRef",
    "SetOverrideBindingClick", "ClearOverrideBindings", "RegisterAttributeDriver" }) do
    _G[fn] = function() PROTECTED_CALLS = PROTECTED_CALLS + 1 end
  end
  function FIRE(ev, ...)
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent and (not f.events or f.events[ev]) then
        f.scripts.OnEvent(f, ev, ...)
      end
    end
  end
`;

const DUI_MOCK = `
  local me = {
    OwnFonts = function() end, RegisterMover = function() return true end,
    AddDataText = function() return true end, On = function() end,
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
      Text = function(p) local fs = p:CreateFontString(); fs.fontSize = FONT_SIZE; return fs end,
      Button = function(p, lbl) local b = CreateFrame("Button", nil, p); b.text = b:CreateFontString(); b.text:SetText(lbl); return b end,
      Close = function(p, fn) local b = CreateFrame("Button", nil, p); if fn then b:SetScript("OnClick", fn) end return b end,
      Rule = function(p) return p:CreateTexture() end,
      Font = function() return "Fonts\\\\Custom.ttf" end,
      Grip = function(p) return CreateFrame("Button", nil, p) end,
      Chip = function(p, lbl) local c = CreateFrame("Button", nil, p); c.text = c:CreateFontString(); c.text:SetText(lbl); return c end,
    },
  }
`;

function runVariant({ theme, buttonFrameTpl = false, fontSize = 12, expectedCombatH }) {
  const setup = theme === 'daylight' ? DUI_MOCK : `MOCK_BUTTON_FRAME_TPL = ${buttonFrameTpl}`;
  const out = runLua(`
    FONT_SIZE = ${fontSize}
    ${setup}
    ns.db = { ui = { theme = "${theme}", fontSize = ${fontSize} }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, {
      id = "r1", question = "Plan?", t = 1700000000, status = "done",
      summary = "Short tactical summary.",
      answer = "Line one.\\nLine two with {{item:19019|Thunderfury}}.",
    })
    local W = ns.Window
    W:Show()
    local f = W.frame
    f.hudLine.fontSize = ${fontSize}
    -- Give the composer a 3-line draft so post-combat restore verifies multi-line height too.
    f.composer:SetText("line1\\nline2\\nline3")
    rawset(f.composer.measure, "GetStringHeight", function(self)
      local n = 0
      for _ in ((self.textValue or "") .. "\\n"):gmatch("(.-)\\n") do n = n + 1 end
      return 14 * math.max(1, n)
    end)
    f.composerHolder:Fit()

    W:Collapse()
    local normalH = f:GetHeight()
    local composerShownBefore = f.composerHolder:IsShown()
    local sendShownBefore = f.sendBtn:IsShown()

    -- Open Peek before combat and track anchor refreshes.
    f.hudHit:Click()
    local peek = W.peek
    local peekAnchorBefore = peek.pointCalls
    local topBefore = f:GetTop()

    -- Enter combat via event.
    f.composer:SetFocus()
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    local combatH = f:GetHeight()
    local combatComposerShown = f.composerHolder:IsShown() or f.sendBtn:IsShown()
    local combatFocus = f.composer:HasFocus()
    local combatHitShown = f.hudHit:IsShown()
    local peekAnchorAfter = peek.pointCalls
    local topAfter = f:GetTop()
    local peekShownAfterCombat = peek:IsShown()
    local peekRelOk = peek.points[1] and peek.points[1].rel == f

    -- Verify portrait, 2-line hudLine, and hudHit geometry never clip inside combatH.
    local _, _, _, _, lineTopY = f.hudLine:GetPoint(1)
    local lineBottom = (-lineTopY) + f.hudLine:GetHeight()
    local _, _, _, _, hitTopY = f.hudHit:GetPoint(1)
    local hitBottom = (-hitTopY) + f.hudHit:GetHeight()
    local _, _, _, _, expTopY = f.expandBtn:GetPoint(1)
    local expBottom = (-expTopY) + (f.expandBtn:GetHeight() > 0 and f.expandBtn:GetHeight() or 20)
    local portraitBottom = 0
    if f.portraitBtn and f.portraitBtn.points[1] then
      local pt = f.portraitBtn.points[1]
      local ph = f.portraitBtn:GetHeight() > 0 and f.portraitBtn:GetHeight() or 44
      portraitBottom = (-(pt.y or 0)) + ph
    end
    local padB = f.padB or (ns.Theme:IsDaylight() and 8 or 10)
    local lineFits = lineBottom <= combatH - padB
    local hitFits = hitBottom <= combatH - padB and (-hitTopY) >= expBottom
    local portraitFits = portraitBottom <= combatH
    local shrankRecorded = false
    for _, h in ipairs(f.heightLog) do
      if h == combatH and h < 118 then shrankRecorded = true end
    end

    -- Exit combat: restores multi-line HUD height (146) and composer/send visibility.
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local restoredH = f:GetHeight()
    local restoredShown = f.composerHolder:IsShown() and f.sendBtn:IsShown()

    -- Verify zero health StatusBar, zero UNIT_HEALTH/UNIT_MAXHEALTH, zero throwing health calls.
    local noHealth = (rawget(f, "health") == nil) and (W.UpdateHealth == nil) and (STATUS_BARS == 0)
      and (not REGISTERED_EVENTS.UNIT_HEALTH) and (not REGISTERED_EVENTS.UNIT_MAXHEALTH)
      and (HEALTH_CALLS == 0)

    RESULT = table.concat({
      tostring(normalH), tostring(composerShownBefore and sendShownBefore),
      tostring(combatH), tostring(combatComposerShown),
      tostring(combatFocus), tostring(combatHitShown),
      tostring(peekAnchorAfter > peekAnchorBefore), tostring(topAfter < topBefore),
      tostring(peekShownAfterCombat and peekRelOk),
      tostring(lineFits), tostring(hitFits), tostring(portraitFits), tostring(shrankRecorded),
      tostring(restoredH), tostring(restoredShown),
      tostring(noHealth), tostring(#SECURE_TEMPLATES == 0 and PROTECTED_CALLS == 0),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);

  const parts = out.split('|');
  assert.deepEqual(parts, [
    '146', 'true',
    String(expectedCombatH), 'false',
    'false', 'true',
    'true', 'true',
    'true',
    'true', 'true', 'true', 'true',
    '146', 'true',
    'true', 'true',
  ], `${theme} tpl=${buttonFrameTpl} fontSize=${fontSize}: ${out}`);
}

test('Compact HUD shrinks cleanly in combat without clipping and restores multi-line height (blizzard fallback, ButtonFrameTemplate, daylight at 12px and 16px) (#78)', () => {
  runVariant({ theme: 'blizzard', buttonFrameTpl: false, fontSize: 12, expectedCombatH: 94 });
  runVariant({ theme: 'blizzard', buttonFrameTpl: true, fontSize: 12, expectedCombatH: 92 });
  runVariant({ theme: 'daylight', fontSize: 12, expectedCombatH: 78 });
  runVariant({ theme: 'blizzard', buttonFrameTpl: false, fontSize: 16, expectedCombatH: 104 });
  runVariant({ theme: 'blizzard', buttonFrameTpl: true, fontSize: 16, expectedCombatH: 102 });
  runVariant({ theme: 'daylight', fontSize: 16, expectedCombatH: 84 });
});

test('Compact HUD combat interactions: hudHit opens Peek, links work in combat, expandBtn clears combatCollapsed, zero taint (#78)', () => {
  for (const [theme, setup] of [['blizzard', 'MOCK_BUTTON_FRAME_TPL = true'], ['daylight', DUI_MOCK]]) {
    const out = runLua(`
      ${setup}
      ns.db = { ui = { theme = "${theme}" }, prefs = {} }
      ns.Personas:Set("rizzik")
      ns.Chats:Init()
      local chat = ns.Chats:Current()
      ns.Chats:AddMessage(chat, {
        id = "r1", question = "Gear?", t = 1700000000, status = "done",
        summary = "Equip Thunderfury.",
        answer = "Equip {{item:19019|Thunderfury}} now.",
      })
      local W = ns.Window
      W:Show()
      local seenLinks = {}
      ns.RichText = {
        Format = function(s) return "FMT:" .. tostring(s) end,
        Plain = function(s) return tostring(s) end,
        HandleLink = function(_, link) seenLinks[#seenLinks + 1] = link; return true end,
      }
      INCOMBAT = true
      FIRE("PLAYER_REGEN_DISABLED")
      local f = W.frame
      local autoCollapsed = W:IsCollapsed() and W.combatCollapsed == true
      -- Open Peek via hudHit while InCombatLockdown() == true and click both item and addon links.
      f.hudHit:Click()
      local peekOpen = W.peek and W.peek:IsShown()
      W.peek.child:GetScript("OnHyperlinkClick")(W.peek.child, "item:19019", "[Thunderfury]", "LeftButton")
      W.peek.child:GetScript("OnHyperlinkClick")(W.peek.child, "addon:ForeverAICompanionNext:open:c1", "[open]", "LeftButton")
      -- Clicking expandBtn in combat expands safely and clears combatCollapsed.
      f.expandBtn:Click()
      local expandedInCombat = (not W:IsCollapsed()) and (W.combatCollapsed == false)
      -- Hiding an auto-collapsed HUD before combat ends must not re-open when PLAYER_REGEN_ENABLED fires.
      W:Hide()
      INCOMBAT = false
      FIRE("PLAYER_REGEN_ENABLED")
      local stayedHidden = not W:IsShown()

      -- Re-test directly when combatCollapsed is still true (without clicking expandBtn first).
      W:Show()
      INCOMBAT = true
      FIRE("PLAYER_REGEN_DISABLED")
      local reAutoCollapsed = W:IsCollapsed() and W.combatCollapsed == true
      W:Hide()
      INCOMBAT = false
      FIRE("PLAYER_REGEN_ENABLED")
      local stayedHiddenFromCombat = reAutoCollapsed and (not W:IsShown()) and (not W.combatCollapsed)

      RESULT = table.concat({
        tostring(autoCollapsed), tostring(peekOpen), tostring(#seenLinks),
        tostring(expandedInCombat), tostring(stayedHidden and stayedHiddenFromCombat),
        tostring(#SECURE_TEMPLATES == 0 and PROTECTED_CALLS == 0),
      }, "|")
    `, {}, UI_FILES, LUA_PRELUDE);
    assert.equal(out, 'true|true|2|true|true|true', `${theme}: ${out}`);
  }
});

test('SetClickThrough / Sleep / Wake across combat and Hide never leave stale hudMouseSaved state (#78)', () => {
  for (const [theme, setup] of [['blizzard', 'MOCK_BUTTON_FRAME_TPL = false'], ['daylight', DUI_MOCK]]) {
    const out = runLua(`
      ${setup}
      ns.db = { ui = { theme = "${theme}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      local chat = ns.Chats:Current()
      ns.Chats:AddMessage(chat, { id = "r1", question = "Hi?", t = 1700000000, status = "done", answer = "Hello!", summary = "Hello!" })
      local W = ns.Window
      W:Show()
      W:Collapse()
      local f = W.frame

      -- Sleep -> SetCombat(true): wakes cleanly, clears hudMouseSaved, hudHit opens Peek.
      W:Sleep()
      local asleepBefore = W.asleep and (next(W.hudMouseSaved) ~= nil)
      W:SetCombat(true)
      local combatMouse = f.hudHit:IsMouseEnabled() and f.expandBtn:IsMouseEnabled() and (next(W.hudMouseSaved) == nil)
      f.hudHit:Click()
      local peekOpened = W.peek and W.peek:IsShown()
      W:ClosePeek()

      -- Sleep in combat -> SetCombat(false) -> Wake(): restores composer/send/hudHit mouse and clears hudMouseSaved.
      W:Sleep()
      W:SetCombat(false)
      W:Wake()
      local afterCombatMouse = f.composerHolder:IsMouseEnabled() and f.sendBtn:IsMouseEnabled() and f.hudHit:IsMouseEnabled() and (next(W.hudMouseSaved) == nil)

      -- Sleep -> Hide(): clears hudMouseSaved, click-through, and asleep flag.
      W:Sleep()
      W:Hide()
      local afterHide = (next(W.hudMouseSaved) == nil) and (W.asleep == false) and (f.hudHit:IsMouseEnabled() == true)

      RESULT = table.concat({
        tostring(asleepBefore), tostring(combatMouse), tostring(peekOpened),
        tostring(afterCombatMouse), tostring(afterHide),
      }, "|")
    `, {}, UI_FILES, LUA_PRELUDE);
    assert.equal(out, 'true|true|true|true|true', `${theme}: ${out}`);
  }
});
