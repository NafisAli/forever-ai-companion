// Topic icon per chat (#57): JS/Lua table parity, companion classifier,
// Downlink overflow drop, addon Core/Chats persistence, GetFileIDFromPath fallback,
// SetTexCoord reset after SetPortrait, right-click menu, and Icon Grid Popover in both themes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ICON_KINDS, classifyChatTopic } from '../src/context/topic.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { wowPaths } from '../src/config.js';
import { handleRequest } from '../src/uplink/watcher.js';
import { runLua } from './helpers.js';

const UI_FILES = [
  'core/Locale.lua',
  'core/Json.lua',
  'core/CharKey.lua',
  'core/Personas.lua',
  'core/Chats.lua',
  'core/Collect.lua',
  'core/Core.lua',
  'core/WhatsNew.lua',
  'core/Proactive.lua',
  'core/AmbientSync.lua',
  'transport/DownlinkCodec.lua',
  'transport/Live.lua',
  'transport/Voice.lua',
  'transport/RuneHalo.lua',
  'transport/Uplink.lua',
  'ui/Theme.lua',
  'ui/RichText.lua',
  'ui/Bubble.lua',
  'ui/Button.lua',
  'ui/Window.lua',
  'ui/Options.lua',
];

const STRICT_LUA_PRELUDE = `
  LUA_SECURE_TEMPLATES = {}
  MENU_CALLS = {}
  MISSING_ICONS = {}
  local function noop() end
  unpack = unpack or table.unpack
  GetTime = function() return 100 end
  time = function() return 1700000000 end
  date = function(fmt) return fmt == "%H:%M" and "12:00" or "2026-12-22" end
  math.randomseed = noop
  InCombatLockdown = function() return INCOMBAT == true end
  UnitName = function() return "Thrall" end
  UnitFullName = function() return "Thrall", "Forever" end
  UnitFactionGroup = function() return "Horde" end
  UnitRace = function() return "Orc", "Orc" end
  UnitClass = function() return "Shaman", "SHAMAN" end
  UnitLevel = function() return 60 end
  UnitIsAFK = function() return false end
  GetRealmName = function() return "Forever" end
  GetLocale = function() return "enUS" end
  GetScreenWidth = function() return 1920 end
  GetScreenHeight = function() return 1080 end
  GetPhysicalScreenSize = function() return 1920, 1080 end
  IsControlKeyDown = function() return false end
  IsShiftKeyDown = function() return false end
  IsAltKeyDown = function() return false end
  GetFileIDFromPath = function(p)
    if MISSING_ICONS[p] then return nil end
    return 123456
  end
  C_Texture = {
    GetAtlasInfo = function(name) return { file = 99999, width = 64, height = 64, leftTexCoord = 0, rightTexCoord = 1, topTexCoord = 0, bottomTexCoord = 1, name = name } end,
  }
  TIMER_QUEUE = {}
  C_Timer = {
    After = function(_, fn) TIMER_QUEUE[#TIMER_QUEUE + 1] = fn end,
    NewTicker = function() return { Cancel = noop } end,
  }
  GameTooltip = { SetOwner = noop, SetText = noop, AddLine = noop, Show = noop, Hide = noop }
  UISpecialFrames = {}
  DEFAULT_CHAT_FRAME = { AddMessage = noop }
  ChatTypeInfo = { WHISPER = { r = 1, g = 0.5, b = 1 } }
  Settings = nil
  BackdropTemplateMixin = {}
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
  EasyMenu = function() error("EasyMenu removed in WoW 1.60.1") end
  SetPortraitToTexture = function() error("SetPortraitToTexture removed") end

  local function makeRegion()
    local r = { shown = true, tex = nil, atlas = nil, texCoords = nil, textValue = "", points = {}, w = 0, h = 0, alpha = 1 }
    r.SetAllPoints = function(self) self.points = { { "ALL" } } end
    r.ClearAllPoints = function(self) self.points = {} end
    r.SetPoint = function(self, ...) self.points[#self.points + 1] = { ... } end
    r.GetPoint = function(self, i) local p = self.points[i or 1]; if p then return unpack(p) end end
    r.SetSize = function(self, w, h) self.w = w; self.h = h end
    r.SetWidth = function(self, w) self.w = w end
    r.SetHeight = function(self, h) self.h = h end
    r.GetWidth = function(self) return self.w end
    r.GetHeight = function(self) return self.h end
    r.SetTexture = function(self, t) self.tex = t; self.atlas = nil end
    r.GetTexture = function(self) return self.tex end
    r.SetAtlas = function(self, a) self.atlas = a; self.tex = nil; self.texCoords = { "ATLAS" } end
    r.SetColorTexture = function(self) self.tex = "COLOR" end
    r.SetVertexColor = noop; r.SetBlendMode = noop; r.SetAlpha = function(self, a) self.alpha = a end
    r.SetTexCoord = function(self, ...) self.texCoords = { ... } end
    r.SetText = function(self, s) self.textValue = s or "" end
    r.GetText = function(self) return self.textValue end
    r.SetTextColor = noop; r.SetJustifyH = noop; r.SetJustifyV = noop; r.SetWordWrap = noop; r.SetMaxLines = noop
    r.SetFont = noop; r.SetFontObject = noop; r.GetFont = function() return "Fonts\\\\FRIZQT__.TTF", 12, "" end
    r.GetStringWidth = function(self) return #self.textValue * 6 end
    r.GetStringHeight = function(self) return 14 end
    r.Show = function(self) self.shown = true end
    r.Hide = function(self) self.shown = false end
    r.SetShown = function(self, v) self.shown = v and true or false end
    r.IsShown = function(self) return self.shown end
    r.AddMaskTexture = noop
    r.SetDrawLayer = noop
    return r
  end

  local frames = {}
  function CreateFrame(kind, name, parent, template)
    if type(template) == "string" and template:find("Secure") then
      LUA_SECURE_TEMPLATES[#LUA_SECURE_TEMPLATES + 1] = template
    end
    local f = {
      kind = kind, name = name, parent = parent, shown = true, enabled = true, mouse = true,
      w = 300, h = 200, scripts = {}, children = {}, events = {}, points = {},
      textValue = "", alpha = 1, clicks = nil,
    }
    if parent and parent.children then parent.children[#parent.children + 1] = f end
    f.SetAllPoints = function(self) self.points = { { "ALL" } } end
    f.ClearAllPoints = function(self) self.points = {} end
    f.SetPoint = function(self, ...) self.points[#self.points + 1] = { ... } end
    f.GetPoint = function(self, i) local p = self.points[i or 1]; if p then return unpack(p) end end
    f.SetSize = function(self, w, h) self.w = w; self.h = h end
    f.SetWidth = function(self, w) self.w = w end
    f.SetHeight = function(self, h) self.h = h end
    f.GetWidth = function(self) return self.w end
    f.GetHeight = function(self) return self.h end
    f.GetTop = function(self) return 500 end
    f.GetBottom = function(self) return 500 - self.h end
    f.GetLeft = function() return 100 end
    f.GetRight = function(self) return 100 + self.w end
    f.GetCenter = function(self) return 100 + self.w / 2, 500 - self.h / 2 end
    f.GetEffectiveScale = function() return 1 end
    f.GetScale = function() return 1 end
    f.SetScale = noop
    f.SetFrameStrata = noop; f.GetFrameStrata = function() return "DIALOG" end
    f.SetFrameLevel = noop; f.GetFrameLevel = function() return 10 end
    f.SetBackdrop = noop; f.SetBackdropColor = noop; f.SetBackdropBorderColor = noop
    f.SetClampedToScreen = noop; f.SetMovable = noop; f.SetResizable = noop
    f.SetResizeBounds = noop; f.SetMinResize = noop; f.SetMaxResize = noop
    f.EnableMouse = function(self, v) self.mouse = v ~= false end
    f.EnableMouseWheel = noop
    f.SetScrollChild = noop
    f.UpdateScrollChildRect = noop
    f.IsMouseEnabled = function(self) return self.mouse end
    f.IsMouseOver = function() return false end
    f.SetClipsChildren = noop; f.SetToplevel = noop; f.SetHitRectInsets = noop
    f.SetAlpha = function(self, a) self.alpha = a end
    f.Show = function(self) self.shown = true; if self.scripts.OnShow then self.scripts.OnShow(self) end end
    f.Hide = function(self) self.shown = false; if self.scripts.OnHide then self.scripts.OnHide(self) end end
    f.SetShown = function(self, v) if v then self:Show() else self:Hide() end end
    f.IsShown = function(self) return self.shown end
    f.IsVisible = function(self) return self.shown end
    f.SetEnabled = function(self, v) self.enabled = v and true or false end
    f.IsEnabled = function(self) return self.enabled end
    f.Enable = function(self) self.enabled = true end
    f.Disable = function(self) self.enabled = false end
    f.RegisterForClicks = function(self, ...) self.clicks = { ... } end
    f.RegisterForDrag = noop
    f.RegisterEvent = function(self, ev) self.events[ev] = true end
    f.RegisterUnitEvent = function(self, ev) self.events[ev] = true end
    f.UnregisterEvent = function(self, ev) self.events[ev] = nil end
    f.UnregisterAllEvents = function(self) self.events = {} end
    f.SetScript = function(self, k, fn) self.scripts[k] = fn end
    f.GetScript = function(self, k) return self.scripts[k] end
    f.HookScript = function(self, k, fn)
      local prev = self.scripts[k]
      self.scripts[k] = function(...) if prev then prev(...) end; if fn then fn(...) end end
    end
    f.Click = function(self, btn) if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end end
    f.CreateTexture = function(self) return makeRegion() end
    f.CreateMaskTexture = function(self) return makeRegion() end
    f.CreateFontString = function(self) return makeRegion() end
    f.SetNormalTexture = noop; f.SetHighlightTexture = noop; f.SetPushedTexture = noop; f.SetDisabledTexture = noop
    f.GetNormalTexture = function() return makeRegion() end
    f.GetFontString = function() return makeRegion() end
    f.SetNormalFontObject = noop; f.SetHighlightFontObject = noop; f.SetText = function(self, s) self.textValue = s or "" end
    f.GetText = function(self) return self.textValue end
    f.SetTextColor = noop; f.SetMultiLine = noop; f.SetAutoFocus = noop; f.SetMaxLetters = noop; f.SetTextInsets = noop
    f.SetAltArrowKeyMode = noop; f.SetHistoryLines = noop; f.SetSpacing = noop; f.SetJustifyH = noop; f.SetJustifyV = noop
    f.SetOrientation = noop; f.SetMinMaxValues = noop; f.SetValue = noop; f.GetValue = function() return 0 end
    f.SetThumbTexture = noop; f.SetStatusBarTexture = noop; f.SetStatusBarColor = noop
    f.GetObjectType = function(self) return self.kind end; f.IsObjectType = function(self, k) return self.kind == k end
    f.SetUserPlaced = noop; f.SetDontSavePosition = noop; f.StartMoving = noop; f.StopMovingOrSizing = noop; f.StartSizing = noop; f.Raise = noop
    f.SetFontObject = noop; f.SetFont = noop; f.SetCursorPosition = noop; f.GetCursorPosition = function() return 0 end
    f.HasFocus = function() return false end; f.SetFocus = noop; f.ClearFocus = noop
    f.SetScrollChild = noop; f.SetVerticalScroll = noop; f.GetVerticalScroll = function() return 0 end
    f.GetVerticalScrollRange = function() return 0 end; f.GetChildren = function(self) return unpack(self.children) end
    f.SetPropagateKeyboardInput = noop; f.SetHyperlinksEnabled = noop
    if name then _G[name] = f end
    frames[#frames + 1] = f
    return f
  end
  UIParent = CreateFrame("Frame", "UIParent")
  UIParent:SetSize(1920, 1080)
  CreateFrame("Frame", "WorldFrame")
  strtrim = function(s) return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", "")) end
  table.wipe = function(t) for k in pairs(t) do t[k] = nil end end
  SlashCmdList = {}
`;

const DUI_MOCK = `
  DaylightUI = {
    API = {
      Version = 1.32,
      major = 1,
      minor = 32,
      Colors = function() return {
        VALUE = {1,1,1,1}, TEXT = {0.9,0.9,0.9,1}, LABEL = {0.6,0.6,0.6,1}, OFF = {0.5,0.5,0.5,1},
        GOOD = {0.2,0.9,0.4,1}, WARN = {1,0.8,0.2,1}, BAD = {1,0.3,0.3,1},
      } end,
      CardColors = function() return {
        card = {0.15,0.15,0.15,1}, sidebar = {0.12,0.12,0.12,1}, stage = {0.1,0.1,0.1,1},
        control = {0.2,0.2,0.2,1}, line = {0.25,0.25,0.25,1},
      } end,
      Accent = function() return 0.3, 0.7, 1 end,
      For = function() end,
      Skin = function(f) SKIN_SIZES = SKIN_SIZES or {}; SKIN_SIZES[#SKIN_SIZES + 1] = { name = f.name, w = f:GetWidth(), h = f:GetHeight() } end,
      PaintAccent = function() end, Rule = function() return CreateFrame("Frame") end,
      Text = function(p) return p:CreateFontString() end,
      Button = function(p, txt) local b = CreateFrame("Button", nil, p); b:SetText(txt); return b end,
      MainButton = function(p, txt) local b = CreateFrame("Button", nil, p); b:SetText(txt); return b end,
      Close = function(p) return CreateFrame("Button", nil, p) end,
      Input = function(p) return CreateFrame("EditBox", nil, p) end,
      Menu = function(owner, keys, values, cur, onPick)
        local items = {}
        for _, k in ipairs(keys or {}) do items[#items + 1] = { key = k, label = values[k], fn = function() if onPick then onPick(k) end end } end
        MENU_CALLS[#MENU_CALLS + 1] = { owner = owner, dui = true, items = items }
      end,
      Fade = function(r, a) if r and r.SetAlpha then r:SetAlpha(a) end end,
      ProgressBar = function(p) return CreateFrame("StatusBar", nil, p) end,
      BarAccent = function() end,
    },
  }
`;

test('JS ICON_KINDS and Lua Chats.IconKinds have exact 1:1 parity (22 kinds, no code kind, valid paths)', () => {
  assert.equal(ICON_KINDS.length, 22);
  assert.equal(ICON_KINDS.some((k) => k.id === 'code'), false);

  const luaJson = runLua(`
    local out = {}
    for _, k in ipairs(ns.Chats.IconKinds) do
      out[#out + 1] = { id = k.id, label = k.label, icons = k.icons, keywords = k.keywords }
    end
    RESULT = ns.Json.Encode(out)
  `, {}, ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Chats.lua'], STRICT_LUA_PRELUDE);
  const luaKinds = JSON.parse(luaJson);
  assert.deepEqual(luaKinds, ICON_KINDS);
  for (const kind of ICON_KINDS) {
    assert.ok(kind.icons.length >= 3, `${kind.id} should have >= 3 icons`);
    for (const tex of kind.icons) {
      assert.match(tex, /^Interface\\Icons\\[A-Za-z0-9_]+$/);
    }
  }
});

test('classifyChatTopic handles real Collect.lua shapes, keywords, MCP tools, Almanac, and narrow-first order', () => {
  assert.equal(classifyChatTopic({ question: 'Best fishing lure for deviate fish?' }), 'fishing');
  assert.equal(classifyChatTopic({ question: 'Any macro for mouseover heal?' }), 'macro', 'narrow macro beats heal');
  assert.equal(classifyChatTopic({ question: 'Alchemy recipe for frost oil?' }), 'profession', 'recipe must not shadow profession');
  assert.equal(classifyChatTopic({ question: 'Best leatherworking pattern?' }), 'profession', 'leather must not shadow leatherworking');
  assert.equal(classifyChatTopic({ question: 'How much mana does fireball cost?' }), 'magic', 'mana must not shadow magic');
  assert.equal(classifyChatTopic({ question: 'Special question about nothing in Forever' }), null, 'spec/quest/forever false positives blocked');
  assert.equal(classifyChatTopic({ question: 'What should I do here?', context: { position: { instanceType: 'party' } } }), 'dungeon');
  assert.equal(classifyChatTopic({ question: 'What should I do here?', context: { position: { instanceType: 'pvp' } } }), 'pvp');
  assert.equal(classifyChatTopic({ question: 'How much?', context: { screen: { auction: {} } } }), 'gold');
  assert.equal(classifyChatTopic({ question: 'Where next?', context: { screen: { flightMap: {} } } }), 'travel');
  assert.equal(classifyChatTopic({ question: 'Which skill?', context: { screen: { trainer: { beastTraining: true } } } }), 'pet');
  assert.equal(classifyChatTopic({ question: 'Which skill?', context: { screen: { trainer: { npc: 'Trainer' } } } }), 'trainer');
  assert.equal(classifyChatTopic({ question: 'Can I make it?', tools: { byName: { get_recipes: 1 } } }), 'profession');
  assert.equal(classifyChatTopic({ question: 'Explain this', almanacTopics: { titles: ['Wailing Caverns dungeon guide'] } }), 'dungeon');
  assert.equal(classifyChatTopic({ question: 'Tell me', answer: 'Check the nearest class trainer to learn rank 3.' }), 'trainer');
});

test('watcher sends structured topic on first turn only, and pool drops summary before topic on overflow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-topic-'));
  const wowDir = path.join(dir, 'wow');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  ensurePool(wowDir, { poolSize: 20 });
  const downlink = createDownlink({ wowDir, stateFile: path.join(dir, 'state.json'), poolSize: 20 });
  const p = wowPaths(wowDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = await handleRequest({
    id: 't1',
    charKey: 'Thrall-Forever',
    chat: { id: 'c1', title: 'Fish' },
    question: 'Best fishing spot in Barrens?',
    history: [],
    context: { character: { name: 'Thrall', level: 20 } },
  }, {
    cfg: { provider: 'echo', timeoutMs: 5000 },
    downlink,
    system: () => '',
    askFn: async () => ({ text: 'Head to the Lushwater Oasis.<summary>Try Lushwater Oasis.</summary>', model: 'test' }),
    log: () => {},
  });
  assert.equal(first.topic, 'fishing');
  const firstFrame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(1)));
  assert.equal(firstFrame.payload.topic, 'fishing');

  const followUp = await handleRequest({
    id: 't2',
    charKey: 'Thrall-Forever',
    chat: { id: 'c1', title: 'Fish' },
    question: 'What about mining?',
    history: [{ q: 'Best fishing spot?', a: 'Lushwater Oasis.' }],
    context: { character: { name: 'Thrall', level: 20 } },
  }, {
    cfg: { provider: 'echo', timeoutMs: 5000 },
    downlink,
    system: () => '',
    askFn: async () => ({ text: 'Try northern hills.', model: 'test' }),
    log: () => {},
  });
  assert.equal(followUp.topic, undefined, 'follow-up turns must not re-classify topic');
  const followFrame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(2)));
  assert.equal(followFrame.payload.topic, undefined);

  // Oversized summary triggers pool.js overflow catch: drops summary while preserving topic!
  const beforeSlot = downlink.getState().nextSlot;
  const ovf = downlink.sendReply({ id: 'ovf1', ok: true, text: 'Short reply.', summary: 'x'.repeat(200000), topic: 'fishing' });
  assert.equal(ovf.ok, true);
  const ovfFrame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(beforeSlot)));
  assert.equal(ovfFrame.payload.text, 'Short reply.');
  assert.equal(ovfFrame.payload.summary, undefined, 'oversized summary must be dropped');
  assert.equal(ovfFrame.payload.topic, 'fishing', 'compact topic should survive summary overflow');

  // Oversized topic also drops cleanly when summary is already absent.
  const beforeSlot2 = downlink.getState().nextSlot;
  const ovf2 = downlink.sendReply({ id: 'ovf2', ok: true, text: 'Short reply.', topic: 'y'.repeat(200000) });
  assert.equal(ovf2.ok, true);
  const ovf2Frame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(beforeSlot2)));
  assert.equal(ovf2Frame.payload.topic, undefined);
});

test('Core + Window render topic icons with SetTexCoord, fallback on missing 1.60.1 texture, preserve persona portraits, and open Icon Grid Popover in BOTH themes', () => {
  for (const [theme, setup] of [['blizzard', ''], ['daylight', DUI_MOCK]]) {
    const out = runLua(`
      ${setup}
      ns.db = { ui = { theme = "${theme}" }, prefs = {} }
      ns.Personas:Set("rizzik")
      ns.Chats:Init()
      ns.Chats:InitCharacter()
      ns.Chats:FieldNotes("Thrall-Forever", true)
      local chat = ns.Chats:New()
      local W = ns.Window
      W:Show()

      -- Confirm actual Theme Mode (catches silent DaylightUI fallback!).
      local modeOk = (ns.Theme:IsDaylight() == (${theme === 'daylight'}))

      -- Instant guess on Ask (before reply lands).
      ns.Core:Ask("Best fishing spot?")
      local guessed = chat.icon
      local guessedValid = guessed ~= nil and guessed:find("Fish") ~= nil
      local askId = chat.messages[1].id

      -- Companion refines topic on first REPLY.
      ns.Core:ApplyReply({ id = askId, ok = true, text = "Lushwater Oasis.", topic = "dungeon" })
      local refined = chat.icon
      local expectedDungeon = ns.Chats.IconForKind("dungeon", chat.id)
      local refinedOk = (refined == expectedDungeon) and (chat.iconAuto == expectedDungeon)

      -- RefreshList applies SetTexture + SetTexCoord(0.08, 0.92, 0.08, 0.92) even after SetAtlas, keeps Field Notes note icon.
      W:RefreshList()
      local fnRow, chatRow
      for _, r in ipairs(W.rows) do
        if r:IsShown() then
          if r.isPinned then fnRow = r else chatRow = r end
        end
      end
      local fnIconOk = fnRow and fnRow.face.tex == "Interface\\\\Icons\\\\INV_Misc_Note_01"
      -- Force atlas first, then refresh with topic icon -> must reset texCoords from ATLAS to 0.08..0.92.
      chatRow.face:SetAtlas("raceicon128-orc-male")
      W:RefreshList()
      local chatTexOk = chatRow and chatRow.face.tex == expectedDungeon and chatRow.face.atlas == nil
        and chatRow.face.texCoords and chatRow.face.texCoords[1] == 0.08 and chatRow.face.texCoords[2] == 0.92
      local rightClickRegistered = chatRow and chatRow.clicks and chatRow.clicks[2] == "RightButtonUp"

      -- Missing texture on Forever 1.60.1 falls back cleanly to persona portrait (no green box).
      MISSING_ICONS[expectedDungeon] = true
      W:RefreshList()
      local fallbackOk = chatRow.face.tex ~= expectedDungeon and (chatRow.face.tex ~= nil or chatRow.face.atlas ~= nil)
      MISSING_ICONS[expectedDungeon] = nil
      W:RefreshList()

      -- Right-click opens menu with { key, label } -> Choose icon... -> opens 6x4 Icon Grid Popover skinned AFTER SetSize.
      INCOMBAT = true
      chatRow:Click("RightButton")
      local menu = MENU_CALLS[#MENU_CALLS]
      local menuOpened = menu ~= nil and menu.items[1].label == ns.L.CHAT_ICON_CHOOSE
        and (${theme === 'daylight'} and (menu.dui == true and menu.items[1].key == "icon") or (menu.dui ~= true))
      local chooseBtn = menu.items[1]
      chooseBtn.fn()
      local pickerShown = W.iconPicker and W.iconPicker:IsShown() and #W.iconPicker.buttons == 22
      local skinSizedOk = true
      if ${theme === 'daylight'} then
        skinSizedOk = false
        for _, sk in ipairs(SKIN_SIZES or {}) do
          if sk.name == "ForeverAICompanionIconPicker" and sk.w > 100 and sk.h > 100 then skinSizedOk = true end
        end
      end

      -- First Esc closes ONLY the Icon Grid Popover (not the main window); second Esc closes the main window.
      local function simulateEsc()
        local found = false
        for _, name in ipairs(UISpecialFrames) do
          local fr = _G[name]
          if fr and fr:IsShown() then fr:Hide(); found = true end
        end
        local q = TIMER_QUEUE
        TIMER_QUEUE = {}
        for _, fn in ipairs(q) do fn() end
        return found
      end
      local esc1Handled = simulateEsc()
      local esc1Ok = esc1Handled and (not W.iconPicker:IsShown()) and W.frame:IsShown()
      local esc2Handled = simulateEsc()
      local esc2Ok = esc2Handled and (not W.frame:IsShown())
      W:Show()
      W:OpenIconPicker(chat.id, chatRow)

      -- Window:Collapse() closes iconPicker cleanly (no stranded popup in combat).
      W:Collapse()
      local collapsedClosesPicker = not W.iconPicker:IsShown()
      -- Compact HUD keeps persona portrait, not chat icon.
      W:RefreshHUD()
      local hudPortraitOk = W.frame.portraitTex ~= nil and (W.frame.portraitTex.atlas ~= nil or (W.frame.portraitTex.tex ~= nil and W.frame.portraitTex.tex ~= expectedDungeon))
      W:Expand()

      -- Picking gold icon persists iconManual=true and resists companion overwrite; ClearManualIcon restores refined iconAuto.
      W:OpenIconPicker(chat.id, chatRow)
      local goldBtn
      for _, b in ipairs(W.iconPicker.buttons) do
        if b.kind.id == "gold" then goldBtn = b break end
      end
      goldBtn:Click()
      local manualSet = (not W.iconPicker:IsShown()) and chat.iconManual == true and chat.icon == goldBtn.iconPath
      local blockedOverwrite = (ns.Chats:SetIcon(chat.id, "Interface\\\\Icons\\\\Trade_Fishing", false) == false) and chat.icon == goldBtn.iconPath

      -- Field Notes ignores SetIcon.
      local fnRefused = (ns.Chats:SetIcon("fn:Thrall-Forever", goldBtn.iconPath, true) == false)

      -- ClearManualIcon restores companion-refined iconAuto (dungeon), not just GuessIcon!
      ns.Chats:ClearManualIcon(chat.id)
      local resetOk = (chat.iconManual == nil) and (chat.icon == expectedDungeon)

      -- Window:Hide closes picker if open; zero Secure templates used.
      W:OpenIconPicker(chat.id, chatRow)
      W:Hide()
      local hiddenOnClose = not W.iconPicker:IsShown()

      -- Re-apply manual icon, verify title bar portrait stays persona portrait, and verify /reload persistence.
      ns.Chats:SetIcon(chat.id, goldBtn.iconPath, true)
      W:Show()
      W:Refresh()
      local titlePortraitOk = W.frame.portraitTex ~= nil
        and (W.frame.portraitTex.tex ~= nil or W.frame.portraitTex.atlas ~= nil)
        and W.frame.portraitTex.tex ~= goldBtn.iconPath
        and W.frame.portraitTex.tex ~= expectedDungeon
      local saved = ns.Json.Encode(ns.db)
      ns.db = ns.Json.Decode(saved)
      ns.Chats:Init()
      ns.Chats:InitCharacter()
      local reloaded = ns.Chats:Get(chat.id)
      local reloadOk = reloaded and reloaded.icon == goldBtn.iconPath and reloaded.iconManual == true

      RESULT = table.concat({
        tostring(modeOk), tostring(guessedValid), tostring(refinedOk), tostring(fnIconOk),
        tostring(chatTexOk), tostring(rightClickRegistered), tostring(fallbackOk),
        tostring(menuOpened), tostring(pickerShown), tostring(skinSizedOk),
        tostring(esc1Ok and esc2Ok),
        tostring(collapsedClosesPicker), tostring(manualSet), tostring(blockedOverwrite),
        tostring(fnRefused), tostring(resetOk), tostring(hiddenOnClose),
        tostring(titlePortraitOk and hudPortraitOk and reloadOk),
        tostring(#LUA_SECURE_TEMPLATES == 0),
      }, "|")
    `, {}, UI_FILES, STRICT_LUA_PRELUDE);
    assert.equal(out, 'true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true', `${theme}: ${out}`);
  }
});
