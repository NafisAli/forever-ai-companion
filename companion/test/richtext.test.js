// Track 7 (#42): Rich interactive reply primitives & Collect.lua ID enrichments.
// Tests JS prompt.js normalization/projection, JS<->Lua Plain parity, fengari
// ui/RichText.lua rendering/escaping/async-loading/waypoint-routing/macros,
// ui/Window.lua & ui/Bubble.lua integration, Collect.lua mapId/spellId, and /ai probe links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_NAME } from '../src/config.js';
import { buildAcpSystem, buildSystem, cleanAnswer, plainAnswer } from '../src/context/prompt.js';
import * as promptShim from '../src/prompt.js';
import { runLua } from './helpers.js';

const RICH_UI_FILES = [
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
  'ui/Theme.lua',
  'ui/RichText.lua',
  'ui/Window.lua',
  'ui/Bubble.lua',
  'ui/Button.lua',
  'transport/Probe.lua',
  'core/Core.lua',
];

const LUA_PRELUDE = `
  local function newMockRegion(kind, name, parent, tpl)
    local r = {
      kind = kind,
      name = name,
      parent = parent,
      tpl = tpl,
      shown = true,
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
      masks = {},
      children = {},
      level = (parent and parent.level or 0) + 1,
    }
    if parent and parent.children then parent.children[#parent.children + 1] = r end
    local methods = {
      SetPoint = function(self, p, rel, rp, x, y) self.points[#self.points + 1] = { p = p, rel = rel, rp = rp, x = x, y = y } end,
      GetPoint = function(self, idx) local pt = self.points[idx or 1]; if pt then return pt.p, pt.rel, pt.rp, pt.x or 0, pt.y or 0 end return "CENTER", UIParent, "CENTER", 0, 0 end,
      ClearAllPoints = function(self) self.points = {} end,
      SetAllPoints = function() end,
      SetSize = function(self, w, h) self.w, self.h = w, h end,
      SetWidth = function(self, w) self.w = w end,
      SetHeight = function(self, h) self.h = h end,
      GetWidth = function(self) return self.w > 0 and self.w or 460 end,
      GetHeight = function(self) return self.h > 0 and self.h or 400 end,
      Show = function(self) self.shown = true; if self.scripts.OnShow then self.scripts.OnShow(self) end end,
      Hide = function(self) self.shown = false; if self.scripts.OnHide then self.scripts.OnHide(self) end end,
      IsShown = function(self) return self.shown == true end,
      IsVisible = function(self) return self.shown == true end,
      SetShown = function(self, v) if v then self:Show() else self:Hide() end end,
      EnableMouse = function(self, v) self.mouseEnabled = (v ~= false) end,
      IsMouseEnabled = function(self) return self.mouseEnabled ~= false end,
      SetParent = function(self, p) self.parent = p end,
      GetParent = function(self) return self.parent end,
      GetChildren = function(self) local t = self.children or {}; return (table.unpack or unpack)(t) end,
      GetName = function(self) return self.name end,
      SetFrameStrata = function() end,
      SetFrameLevel = function(self, lv) self.level = lv end,
      GetFrameLevel = function(self) return self.level or 1 end,
      SetText = function(self, txt) self.textValue = txt end,
      GetText = function(self) return self.textValue or "" end,
      SetTextColor = function(self, r, g, b, a) self.textColor = { r, g, b, a } end,
      SetColorTexture = function(self, r, g, b, a) self.color = { r, g, b, a } end,
      SetVertexColor = function(self, r, g, b, a) self.vertexColor = { r, g, b, a } end,
      SetTexture = function(self, tex) self.texture = tex end,
      SetRotation = function() end,
      SetAlpha = function(self, a) self.alpha = a end,
      GetAlpha = function(self) return self.alpha end,
      GetStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetUnboundedStringWidth = function(self) return #(self.textValue or "") * 6 end,
      GetStringHeight = function() return 18 end,
      GetVerticalScrollRange = function() return 0 end,
      GetVerticalScroll = function(self) return self.vscroll or 0 end,
      SetVerticalScroll = function(self, v) self.vscroll = v end,
      SetScrollChild = function(self, c) self.scrollChild = c end,
      SetScript = function(self, ev, fn) self.scripts[ev] = fn end,
      GetScript = function(self, ev) return self.scripts[ev] end,
      HookScript = function(self, ev, fn) local prev = self.scripts[ev]; self.scripts[ev] = function(...) if prev then prev(...) end fn(...) end end,
      CreateTexture = function(self) local t = newMockRegion("Texture", nil, self); return t end,
      CreateFontString = function(self) return newMockRegion("FontString", nil, self) end,
      CreateMaskTexture = function(self) return newMockRegion("Mask", nil, self) end,
      AddMaskTexture = function(self, m) self.masks[#self.masks + 1] = m end,
      SetFontObject = function(self, fo) self.fontObject = fo end,
      SetFont = function() end,
      GetFont = function() return "Fonts\\\\FRIZQT__.TTF", 12, "" end,
      SetHyperlinksEnabled = function(self, v) self.hyperlinksEnabled = v end,
      Click = function(self, btn) if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end end,
      RegisterEvent = function(self, ev) self.events[ev] = true end,
      UnregisterEvent = function(self, ev) self.events[ev] = nil end,
      RegisterUnitEvent = function(self, ev) self.events[ev] = true end,
      HighlightText = function(self) self.highlighted = true end,
      SetFocus = function(self) self.focused = true end,
      GetFontString = function(self)
        local fs = rawget(self, "_fs")
        if not fs then
          fs = newMockRegion("FontString", nil, self)
          fs.textValue = self.textValue
          self._fs = fs
        end
        return fs
      end,
    }
    local noop = function() end
    return setmetatable(r, {
      __index = function(_, k)
        if methods[k] then return methods[k] end
        return noop
      end,
    })
  end

  FRAMES = {}
  CreateFrame = function(kind, name, parent, tpl)
    local f = newMockRegion(kind, name, parent, tpl)
    FRAMES[#FRAMES + 1] = f
    if name then _G[name] = f end
    return f
  end
  CreateFont = function(name) local fo = newMockRegion("Font", name); _G[name] = fo; return fo end
  GameFontNormal = newMockRegion("Font")
  GameFontNormalLarge = newMockRegion("Font")
  GameFontHighlight = newMockRegion("Font")
  GameFontHighlightSmall = newMockRegion("Font")
  GameFontDisableSmall = newMockRegion("Font")
  ChatFontNormal = newMockRegion("Font")
  UIParent = newMockRegion("Frame", "UIParent"); UIParent.w = 1280; UIParent.h = 720
  BackdropTemplateMixin = {}
  NOW = 100
  GetTime = function() return NOW end
  time = function() return 1700000000 end
  date = os.date
  GetLocale = function() return "enUS" end
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  UnitName = function() return "Sharp" end
  UnitExists = function(u) return u == "player" end
  UnitLevel = function() return 45 end
  UnitClass = function() return "Hunter", "HUNTER" end
  UnitRace = function() return "Dwarf" end
  UnitFactionGroup = function() return "Alliance" end
  GetRealmName = function() return "Forever" end
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  CHAT_LINES = {}
  print = function(msg) CHAT_LINES[#CHAT_LINES + 1] = tostring(msg) end
  SlashCmdList = {}
  UISpecialFrames = {}
  C_Timer = {
    timers = {},
    After = function(sec, fn) C_Timer.timers[#C_Timer.timers + 1] = { sec = sec, fn = fn } end,
    NewTicker = function() end,
  }
  function FLUSH_TIMERS()
    local list = C_Timer.timers
    C_Timer.timers = {}
    for _, t in ipairs(list) do t.fn() end
  end
  function FIRE(ev, ...)
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent and (not f.events or f.events[ev]) then
        f.scripts.OnEvent(f, ev, ...)
      end
    end
  end

  CreateMacro = function() error("CreateMacro must NEVER be called by RichText or Probe links") end
  EditMacro = function() error("EditMacro must NEVER be called by RichText or Probe links") end
  RunMacroText = function() error("RunMacroText must NEVER be called by RichText or Probe links") end

  LinkUtil = {
    FormatLink = function(linkType, display, ...)
      local parts = { tostring(linkType) }
      for i = 1, select("#", ...) do parts[#parts + 1] = tostring(select(i, ...)) end
      return "|H" .. table.concat(parts, ":") .. "|h" .. tostring(display) .. "|h"
    end
  }
`;

// --- JS unit tests: prompt.js normalization, plainAnswer, system prompts ------

test('prompt.js cleanAnswer() normalizes markdown-lite, shields {{macro}}, prevents nesting, and truncates safely', () => {
  // 1. Markdown-lite -> {{h:...}}, {{b:...}}, and fenced macro -> {{macro}}...{{/macro}} preserving #showtooltip.
  const mdInput = [
    '## Route Overview',
    'Bring **Healing Potion** and **{{item:19019|Thunderfury}}** to {{way:Elwynn Forest|42.1,65.9|Goldshire}}.',
    '```macro',
    '#showtooltip Aimed Shot',
    '/cast [harm] Aimed Shot',
    '```',
    '* Follow the road',
  ].join('\n');

  const cleaned = cleanAnswer(mdInput);
  assert.equal(
    cleaned,
    [
      '{{h:Route Overview}}',
      'Bring {{b:Healing Potion}} and {{item:19019|Thunderfury}} to {{way:Elwynn Forest|42.1,65.9|Goldshire}}.',
      '{{macro}}',
      '#showtooltip Aimed Shot',
      '/cast [harm] Aimed Shot',
      '{{/macro}}',
      '- Follow the road',
    ].join('\n'),
  );

  // 2. Named {{macro|Pull}} block preserves #showtooltip and internal spacing.
  const namedMacro = [
    '## Pull Macro',
    '{{macro|Pull}}',
    '#showtooltip',
    '/cast   [harm]  Arcane Shot',
    '{{/macro}}',
    '#showtooltip outside stays literal',
  ].join('\n');
  assert.equal(
    cleanAnswer(namedMacro),
    [
      '{{h:Pull Macro}}',
      '{{macro|Pull}}',
      '#showtooltip',
      '/cast   [harm]  Arcane Shot',
      '{{/macro}}',
      '#showtooltip outside stays literal',
    ].join('\n'),
  );

  // 3. Prevents/flattens nested {{...}} tokens (both pre-existing and from **...** / ## ...).
  assert.equal(cleanAnswer('**{{item:19019|Thunderfury}}**'), '{{item:19019|Thunderfury}}');
  assert.equal(cleanAnswer('## Check {{quest:2928|Diggers}}'), 'Check {{quest:2928|Diggers}}');
  assert.equal(cleanAnswer('{{b:{{spell:3044|Arcane Shot}}}}'), '{{spell:3044|Arcane Shot}}');
  assert.equal(cleanAnswer('{{item:19019|{{b:Thunderfury}}}}'), 'Thunderfury');

  // 4. Token-boundary truncation at 3500 chars never leaves half-open {{ or unclosed {{macro}}.
  const longPrefix = 'a'.repeat(3490);
  const cutInline = cleanAnswer(`${longPrefix} {{item:19019|Thunderfury}}`);
  assert.equal(cutInline, longPrefix);
  assert.equal(cutInline.includes('{{'), false);

  const longMacroPrefix = 'b'.repeat(3485);
  const cutMacro = cleanAnswer(`${longMacroPrefix}\n{{macro|Long}}\n#showtooltip\n/cast Fireball\n{{/macro}}`);
  assert.equal(cutMacro, longMacroPrefix);
  assert.equal(cutMacro.includes('{{macro'), false);
});

test('prompt.js plainAnswer() handles all 7 token kinds, malformed/nested tokens, and prompt.js shim exports match', () => {
  assert.equal(promptShim.cleanAnswer, cleanAnswer);
  assert.equal(promptShim.plainAnswer, plainAnswer);
  assert.equal(promptShim.buildSystem, buildSystem);
  assert.equal(promptShim.buildAcpSystem, buildAcpSystem);

  const sample = [
    '{{h:Dungeon Prep}}',
    'Use {{b:Flask}}, {{item:19019|Thunderfury}}, {{spell:3044|Arcane Shot}}, {{spell:Feign Death}},',
    'finish {{quest:2928|Gyrodrillmatic}} at {{way:Elwynn Forest|42.1,65.9|Goldshire}} or {{way:1429:50:50}},',
    '{{macro|Opener}}',
    '#showtooltip',
    '/cast Aimed Shot',
    '{{/macro}}',
    'and {{unknown:alpha|fallback}} with {single} or {{unclosed',
  ].join('\n');

  assert.equal(
    plainAnswer(sample),
    [
      'Dungeon Prep',
      'Use Flask, [Thunderfury], [Arcane Shot], [Feign Death],',
      'finish [Gyrodrillmatic] at Goldshire (42.1, 65.9) or 50, 50,',
      'Opener:',
      '#showtooltip',
      '/cast Aimed Shot',
      'and fallback with {single} or {{unclosed',
    ].join('\n'),
  );

  for (const sys of [buildSystem('', 'fizzi', { canSearch: true }), buildAcpSystem('', 'rizzik', { canSearch: true })]) {
    assert.match(sys, /\{\{item:ITEMID\|Name\}\}/);
    assert.match(sys, /\{\{spell:SPELLID\|Name\}\}/);
    assert.match(sys, /\{\{quest:QUESTID\|Title\}\}/);
    assert.match(sys, /\{\{way:ZONE\|X,Y\}\}/);
    assert.match(sys, /\{\{macro\|Name\}\}/);
    assert.match(sys, /Never make up or guess an id/);
    assert.match(sys, /never emit raw WoW "\|" escape codes/i);
  }
});

// --- Lock-step JS plainAnswer <-> Lua RichText.Plain parity -------------------

test('JS plainAnswer() and Lua RichText.Plain() match 1:1 across all 7 token kinds and edge cases', () => {
  const cases = [
    '{{h:Route Plan}}',
    'Equip {{b:Thunderfury}} and {{item:19019|Thunderfury}}.',
    'Cast {{spell:3044|Arcane Shot}} or {{spell:Feign Death}}.',
    'Turn in {{quest:2928|Gyrodrillmatic Excavationators}}.',
    'Go to {{way:Elwynn Forest|42.1,65.9|Goldshire}} or {{way:Dun Morogh|50.0,30}} or {{way:1429:12.3:45.6|Camp}} or {{way:1429:40,60}}.',
    '{{way:1429:15.5:25.0}} and {{way:Westfall|150,10}}',
    '{{macro|Pull}}\n#showtooltip\n/cast Arcane Shot\n{{/macro}}',
    '{{macro}}\n/cast Fireball\n{{/macro}}',
    'Inline {{macro:Quick|/cast Frostbolt}} done.',
    '{{b:{{item:19019|Thunderfury}}}} and {{item:19019|{{b:Thunderfury}}}}',
    '{{unknown:key|display}} and {{bare}} and {single} and {{unclosed|x',
    '50|50 pipes outside tokens',
  ];

  const luaScript = `
    local out = {}
    local inputs = ns.Json.Decode(INPUTS_JSON)
    for _, s in ipairs(inputs) do
      out[#out + 1] = ns.RichText.Plain(s)
    end
    RESULT = ns.Json.Encode(out)
  `;
  const luaJson = runLua(luaScript, { INPUTS_JSON: JSON.stringify(cases) }, ['core/Locale.lua', 'core/Json.lua', 'ui/Theme.lua', 'ui/RichText.lua'], LUA_PRELUDE);
  const luaResults = JSON.parse(luaJson);
  const jsResults = cases.map((c) => plainAnswer(c));
  assert.deepEqual(luaResults, jsResults);
});

// --- Fengari Lua tests: RichText.lua rendering, escaping, themes, async, way, macro ---

test('RichText.lua renders all 7 primitives, neutralizes raw escapes, and uses ns.Theme tokens', () => {
  const worldSetup = `
    Enum = { UIMapType = { Cosmic = 0, World = 1, Continent = 2, Zone = 3 } }
    C_Item = {
      DoesItemExistByID = function(id) return id ~= 99999 end,
      GetItemInfo = function(id)
        if id == 19019 then return "Thunderfury", "|cffff8000|Hitem:19019::::|h[Thunderfury]|h|r" end
        if id == 1234 then return "Bronze Sword", "|cffffffff|Hitem:1234::::|h[Bronze Sword]|h|r" end
        return nil
      end,
      RequestLoadItemDataByID = function(id) REQ_ITEM = id end,
    }
    C_Spell = {
      DoesSpellExist = function(id) return id ~= 88888 end,
      GetSpellName = function(id)
        if id == 3044 then return "Arcane Shot" end
        return nil
      end,
      GetSpellLink = function(id)
        if id == 3044 then return "|cff71d5ff|Hspell:3044|h[Arcane Shot]|h|r" end
        if id == 5384 then return "|cff71d5ff|Hspell:5384|h[Feign Death]|h|r" end
        return nil
      end,
      GetSpellInfo = function(q)
        if q == "Feign Death" then return { name = "Feign Death", spellID = 5384 } end
        return nil
      end,
      RequestLoadSpellData = function(id) REQ_SPELL = id end,
    }
    GetQuestLink = function(id)
      if id == 2928 then return "|cffffff00|Hquest:2928:30|h[Gyrodrillmatic]|h|r" end
      return nil
    end
    C_QuestLog = {
      GetTitleForQuestID = function(id)
        if id == 2928 then return "Gyrodrillmatic" end
        if id == 7 then return "Kobold Camp Cleanup" end
        return nil
      end,
      RequestLoadQuestByID = function(id) REQ_QUEST = id end,
    }
    C_Map = {
      GetBestMapForUnit = function() return 1429 end,
      GetMapInfo = function(id)
        local maps = {
          [947] = { mapID = 947, name = "Azeroth", mapType = 1, parentMapID = 0 },
          [1415] = { mapID = 1415, name = "Eastern Kingdoms", mapType = 2, parentMapID = 947 },
          [1414] = { mapID = 1414, name = "Kalimdor", mapType = 2, parentMapID = 947 },
          [1429] = { mapID = 1429, name = "Elwynn Forest", mapType = 3, parentMapID = 1415 },
          [1430] = { mapID = 1430, name = "Westfall", mapType = 3, parentMapID = 1415 },
          [1450] = { mapID = 1450, name = "Twin Peaks", mapType = 3, parentMapID = 1415 },
          [1451] = { mapID = 1451, name = "Twin Peaks", mapType = 3, parentMapID = 1414 },
          [1460] = { mapID = 1460, name = "NoPinDungeon", mapType = 3, parentMapID = 1415 },
        }
        return maps[id]
      end,
      GetMapChildrenInfo = function(rootId)
        if rootId ~= 947 then return {} end
        return {
          { mapID = 1415, name = "Eastern Kingdoms", mapType = 2, parentMapID = 947 },
          { mapID = 1414, name = "Kalimdor", mapType = 2, parentMapID = 947 },
          { mapID = 1429, name = "Elwynn Forest", mapType = 3, parentMapID = 1415 },
          { mapID = 1430, name = "Westfall", mapType = 3, parentMapID = 1415 },
          { mapID = 1450, name = "Twin Peaks", mapType = 3, parentMapID = 1415 },
          { mapID = 1451, name = "Twin Peaks", mapType = 3, parentMapID = 1414 },
          { mapID = 1460, name = "NoPinDungeon", mapType = 3, parentMapID = 1415 },
        }
      end,
      CanSetUserWaypointOnMap = function(id) return id ~= 1460 end,
    }
  `;

  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" } }
    ns.Personas:Set("fizzi")
    ns.Theme:Init(true)

    local rendered = table.concat({
      ns.RichText.Format("{{h:Route}}"),
      ns.RichText.Format("Inline {{h:NotHeading}} and {{b:Key}}"),
      ns.RichText.Format("{{item:19019|Thunderfury}} vs {{item:1234|Wrong}} vs {{item:99999|Missing}}"),
      ns.RichText.Format("{{spell:3044|Arcane Shot (Rank 1)}} and {{spell:Feign Death}}"),
      ns.RichText.Format("{{quest:2928|Gyrodrillmatic}} and {{quest:7|Kobold Camp Cleanup}}"),
      ns.RichText.Format("{{way:Elwynn Forest|42.1,65.9|Goldshire}} and {{way:1430:56.2:47.4}}"),
      ns.RichText.Format("{{way:Twin Peaks|20,30}} and {{way:NoPinDungeon|10,10}} and {{way:Westfall|150,10}}"),
      ns.RichText.Format("Raw |Hitem:19019|h[Fake]|h |cffff0000Red|r |cnIQ4:Epic|r |Ticon|t |Ksecret|k"),
      ns.RichText.Format("{{macro|Opener}}\\n#showtooltip\\n/cast Arcane Shot\\n{{/macro}}"),
      ns.RichText.Format("{{macro|TooLong}}\\n/" .. string.rep("x", 260) .. "\\n{{/macro}}"),
      ns.RichText.Format("{{macro|Pipe}}\\n/say hi | bye\\n{{/macro}}"),
      ns.RichText.Format("{{macro|NotCmd}}\\nsay hello\\n{{/macro}}"),
    }, "\\n---\\n")

    -- Verify 4th+ valid macro degrades to plain text with no Copy link.
    ns.RichText.ResetCaches()
    local fourMacros = table.concat({
      "{{macro|M1}}\\n/cast A\\n{{/macro}}",
      "{{macro|M2}}\\n/cast B\\n{{/macro}}",
      "{{macro|M3}}\\n/cast C\\n{{/macro}}",
      "{{macro|M4}}\\n/cast D\\n{{/macro}}",
    }, "\\n")
    local fourRendered = ns.RichText.Format(fourMacros)
    local extracted = ns.RichText.ExtractMacros(fourMacros)

    -- Verify DaylightUI theme action color (#7fb4e6) vs Blizzard (#ffd200) and zero persona color on text.
    DaylightUI = {
      API = {
        major = 1, minor = 2,
        For = function() return { OwnFonts = function() end, On = function() end } end,
        Colors = function() return {} end,
        Accent = function() return 0.9, 0.7, 0.2 end,
        CardColors = function() return {} end,
      }
    }
    ns.db = { ui = { theme = "daylight" } }
    ns.Theme:Init(true)
    local duiMacro = ns.RichText.Format("{{macro|Dui}}\\n/cast Frostbolt\\n{{/macro}}")

    RESULT = rendered .. "\\n===4M===\\n" .. tostring(#extracted) .. ":" .. tostring(extracted[3].label) .. "\\n" .. fourRendered .. "\\n===DUI===\\n" .. duiMacro
  `, {}, RICH_UI_FILES, LUA_PRELUDE + worldSetup);

  const [rendered, rest] = out.split('\n===4M===\n');
  const [fourPart, duiMacro] = rest.split('\n===DUI===\n');

  const lines = rendered.split('\n---\n');
  assert.equal(lines[0], '|cffffd200Route|r');
  assert.equal(lines[1], 'Inline NotHeading and |cffffd200Key|r');
  assert.equal(lines[2], '|cffff8000|Hitem:19019::::|h[Thunderfury]|h|r vs Wrong vs Missing');
  assert.equal(lines[3], '|cff71d5ff|Hspell:3044|h[Arcane Shot]|h|r and |cff71d5ff|Hspell:5384|h[Feign Death]|h|r');
  assert.equal(
    lines[4],
    `|cffffff00|Hquest:2928:30|h[Gyrodrillmatic]|h|r and |cffffff00|Hquest:7:-1|h[Kobold Camp Cleanup]|h|r`,
  );
  assert.equal(
    lines[5],
    `|cffffff00|Haddon:${ADDON_NAME}:way:1429:4210:6590|h[Goldshire (42.1, 65.9)]|h|r and |cffffff00|Haddon:${ADDON_NAME}:way:1430:5620:4740|h[Westfall (56.2, 47.4)]|h|r`,
  );
  // Twin Peaks on player continent (1415) disambiguates cleanly to 1450; NoPinDungeon & out-of-range degrade to plain text.
  assert.equal(
    lines[6],
    `|cffffff00|Haddon:${ADDON_NAME}:way:1450:2000:3000|h[Twin Peaks (20, 30)]|h|r and NoPinDungeon (10, 10) and Westfall (150, 10)`,
  );
  assert.equal(
    lines[7],
    'Raw ||Hitem:19019||h[Fake]||h ||cffff0000Red||r ||cnIQ4:Epic||r ||Ticon||t ||Ksecret||k',
  );
  assert.match(lines[8], new RegExp(`\\|Haddon:${ADDON_NAME}:copy:\\d+\\|h\\[Copy macro\\]\\|h`));
  assert.match(lines[8], /#showtooltip\n\/cast Arcane Shot/);
  // Invalid macros (>255, contains |, non-/ or #) render plain escaped body with zero Copy link.
  assert.equal(lines[9].includes('|Haddon:'), false);
  assert.equal(lines[10], '/say hi || bye');
  assert.equal(lines[11], 'say hello');

  // Max 3 macros enforced in ExtractMacros and Format.
  assert.ok(fourPart.startsWith('3:M3\n'));
  const copyMatches = fourPart.match(/\|Haddon:[^|]+:copy:/g) || [];
  assert.equal(copyMatches.length, 3);

  // DaylightUI uses #7fb4e6 soft blue on action links, not persona cyan (#5fd8f5).
  assert.match(duiMacro, /\|cff7fb4e6\|Haddon:[^|]+:copy:\d+\|h\[Copy macro\]\|h\|r/);
  assert.equal(duiMacro.includes('5fd8f5'), false);
});

test('RichText.lua async data-load hooks refresh Window on success and stop retrying on failure', () => {
  const out = runLua(`
    local itemCache, spellCache, questCache = {}, {}, {}
    local itemReqs, spellReqs, questReqs = 0, 0, 0
    C_Item = {
      GetItemInfo = function(id) local v = itemCache[id]; if v then return v[1], v[2] end return nil end,
      RequestLoadItemDataByID = function(id) itemReqs = itemReqs + 1 end,
    }
    C_Spell = {
      GetSpellName = function(id) return spellCache[id] end,
      GetSpellLink = function(id) return spellCache[id] and ("|cff71d5ff|Hspell:" .. id .. "|h[" .. spellCache[id] .. "]|h|r") or nil end,
      RequestLoadSpellData = function(id) spellReqs = spellReqs + 1 end,
    }
    C_QuestLog = {
      GetTitleForQuestID = function(id) return questCache[id] end,
      RequestLoadQuestByID = function(id) questReqs = questReqs + 1 end,
    }

    ns.db = {}
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    local chat = ns.Chats:Current()
    local entry = {
      id = "m1", question = "Check?", status = "done", t = 1700000000,
      answer = "{{item:7001|Blade}} {{spell:7002|Bolt}} {{quest:7003|Hunt}} {{item:7004|Ghost}}",
    }
    ns.Chats:AddMessage(chat, entry)
    ns.Window:RefreshConversation()
    local before = ns.Window.bubbles[2].text:GetText()
    local waitingBefore = tostring(ns.RichText.waitingData) .. ":" .. tostring(ns.Window.waitingItems)

    -- Ghost item fails (success=false); others arrive.
    FIRE("ITEM_DATA_LOAD_RESULT", 7004, false)
    itemCache[7001] = { "Blade", "|cff1eff00|Hitem:7001::::|h[Blade]|h|r" }
    spellCache[7002] = "Bolt"
    questCache[7003] = "Hunt"
    FIRE("ITEM_DATA_LOAD_RESULT", 7001, true)
    FIRE("SPELL_DATA_LOAD_RESULT", 7002, true)
    FIRE("QUEST_DATA_LOAD_RESULT", 7003, true)
    FLUSH_TIMERS()

    local after = ns.Window.bubbles[2].text:GetText()
    local reqsBefore = itemReqs
    ns.RichText.Format("{{item:7004|Ghost}}")
    local reqsAfter = itemReqs

    RESULT = table.concat({
      waitingBefore,
      before,
      after,
      tostring(ns.RichText.failedItems[7004]),
      tostring(reqsBefore == reqsAfter),
      tostring(spellReqs >= 1 and questReqs >= 1),
    }, "#")
  `, {}, RICH_UI_FILES, LUA_PRELUDE);

  const [waitingBefore, before, after, failedFlag, stoppedRetrying, requestedSpellQuest] = out.split('#');
  assert.equal(waitingBefore, 'true:true');
  assert.equal(before, 'Blade Bolt Hunt Ghost');
  assert.equal(after, '|cff1eff00|Hitem:7001::::|h[Blade]|h|r |cff71d5ff|Hspell:7002|h[Bolt]|h|r |cffffff00|Hquest:7003:-1|h[Hunt]|h|r Ghost');
  assert.equal(failedFlag, 'true');
  assert.equal(stoppedRetrying, 'true');
  assert.equal(requestedSpellQuest, 'true');
});

test('RichText.lua routes addon:<ADDON_ID>:way:... to TomTom vs native pin (with WorldMapFrame open deferral) and copy-only macros', () => {
  const out = runLua(`
    -- Register via EventRegistry first, then verify SetItemRef fallback too.
    REGISTRY_CBS = {}
    EventRegistry = {
      RegisterCallback = function(_, eventName, fn, owner)
        REGISTRY_CBS[eventName] = REGISTRY_CBS[eventName] or {}
        REGISTRY_CBS[eventName][#REGISTRY_CBS[eventName] + 1] = { fn = fn, owner = owner }
      end,
      TriggerEvent = function(_, eventName, ...)
        for _, entry in ipairs(REGISTRY_CBS[eventName] or {}) do
          if entry.owner ~= nil then entry.fn(entry.owner, ...) else entry.fn(...) end
        end
      end,
    }
    ns.RichText:RegisterLinkHandler()

    local tomtomCalls, nativeCalls, superCalls, setHyperlinkCalls = {}, {}, {}, {}
    UiMapPoint = { CreateFromCoordinates = function(m, x, y) return { mapID = m, x = x, y = y } end }
    C_Map = {
      GetMapInfo = function(id) return id == 1429 and { mapID = 1429, name = "Elwynn Forest" } or nil end,
      CanSetUserWaypointOnMap = function() return true end,
      SetUserWaypoint = function(pt) nativeCalls[#nativeCalls + 1] = pt; return true end,
    }
    C_SuperTrack = {
      SetSuperTrackedUserWaypoint = function(v) superCalls[#superCalls + 1] = v end,
    }
    GameTooltip = {
      lines = {},
      SetOwner = function(self, owner, anchor) self.owner = owner; self.anchor = anchor; self.lines = {} end,
      AddLine = function(self, text) self.lines[#self.lines + 1] = text end,
      SetHyperlink = function(_, link) setHyperlinkCalls[#setHyperlinkCalls + 1] = link end,
      Show = function(self) self.shown = true end,
      Hide = function(self) self.shown = false end,
    }

    ns.db = {}
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()

    local msgText = "Go {{way:1429|42.1,65.9|Goldshire}}\\n{{macro|Pull}}\\n#showtooltip\\n/cast Arcane Shot\\n{{/macro}}"
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, { id = "w1", question = "Where?", status = "done", answer = msgText, t = 1700000000 })
    ns.Window:RefreshConversation()

    local card = ns.Window.bubbles[2]
    local wayLink = "addon:" .. ns.RichText.ADDON_ID .. ":way:1429:4210:6590"
    local copyLink = card.text:GetText():match("|H(addon:[^|]+:copy:%d+)|h")

    -- 1. Hovering addon: links populates custom tooltip and NEVER calls GameTooltip:SetHyperlink.
    card.box.scripts.OnHyperlinkEnter(card.box, wayLink, "[Goldshire (42.1, 65.9)]")
    local tipWay = table.concat(GameTooltip.lines, " | ")
    card.box.scripts.OnHyperlinkEnter(card.box, copyLink, "[Copy macro]")
    local tipCopy = table.concat(GameTooltip.lines, " | ")

    -- 2. TomTom absent + WorldMapFrame closed -> immediate native UiMapPoint + C_SuperTrack.
    WorldMapFrame = { IsShown = function() return false end }
    EventRegistry:TriggerEvent("SetItemRef", wayLink, "[Goldshire (42.1, 65.9)]", "LeftButton", card.box)
    local syncCount = #nativeCalls
    local syncSuper = superCalls[1]

    -- 3. TomTom absent + WorldMapFrame open -> deferred via C_Timer.After(0, ...) to avoid synchronous taint.
    WorldMapFrame = { IsShown = function() return true end }
    card.box.scripts.OnHyperlinkClick(card.box, wayLink, "[Goldshire (42.1, 65.9)]", "LeftButton")
    local countBeforeTimer = #nativeCalls
    FLUSH_TIMERS()
    local countAfterTimer = #nativeCalls

    -- 4. TomTom loaded -> routes to TomTom:AddWaypoint instead of native pin.
    TomTom = {
      AddWaypoint = function(_, m, x, y, opts)
        tomtomCalls[#tomtomCalls + 1] = { m = m, x = x, y = y, title = opts.title, from = opts.from }
        return "uid1"
      end
    }
    card.box.scripts.OnHyperlinkClick(card.box, wayLink, "[Goldshire (42.1, 65.9)]", "LeftButton")
    local countAfterTomTom = #nativeCalls

    -- 5. Copy-only macro link + card button open Window:ShowCopy without calling CreateMacro.
    card.box.scripts.OnHyperlinkClick(card.box, copyLink, "[Copy macro]", "LeftButton")
    local copy1Text = ns.Window.copyFrame.edit:GetText()
    local copy1Title = ns.Window.copyFrame.title:GetText()
    ns.Window.copyFrame:Hide()
    card.macroBtns[1]:Click()
    local copy2Shown = ns.Window.copyFrame:IsShown()
    local copy2Text = ns.Window.copyFrame.edit:GetText()

    -- 6. SetItemRef hook fallback when EventRegistry is absent.
    TomTom = nil
    WorldMapFrame = { IsShown = function() return false end }
    EventRegistry = nil
    local baseItemRefCalled = 0
    SetItemRef = function() baseItemRefCalled = baseItemRefCalled + 1 end
    hooksecurefunc = function(name, fn)
      local orig = _G[name]
      _G[name] = function(...) orig(...); fn(...) end
    end
    ns.RichText:RegisterLinkHandler()
    SetItemRef(wayLink, "[Goldshire (42.1, 65.9)]", "LeftButton", card.box)

    RESULT = ns.Json.Encode({
      #setHyperlinkCalls,
      tipWay,
      tipCopy,
      syncCount,
      syncSuper,
      string.format("%.4f,%.4f", nativeCalls[1].x, nativeCalls[1].y),
      countBeforeTimer,
      countAfterTimer,
      #tomtomCalls,
      tomtomCalls[1].from,
      string.format("%.4f,%.4f", tomtomCalls[1].x, tomtomCalls[1].y),
      countAfterTomTom,
      copy1Title,
      copy1Text,
      copy2Shown,
      copy2Text,
      #nativeCalls,
      baseItemRefCalled,
    })
  `, {}, RICH_UI_FILES, LUA_PRELUDE);

  const parts = JSON.parse(out);
  assert.equal(parts[0], 0, 'GameTooltip:SetHyperlink never called on addon: links');
  assert.match(parts[1], /Goldshire \(42\.1, 65\.9\)/);
  assert.match(parts[1], /Click to set a map pin/);
  assert.match(parts[2], /Pull/);
  assert.match(parts[2], /Macros are never created or run automatically/);
  assert.equal(parts[3], 1, 'immediate native pin when WorldMapFrame is closed');
  assert.equal(parts[4], true, 'super-tracked user waypoint');
  assert.equal(parts[5], '0.4210,0.6590');
  assert.equal(parts[6], 1, 'WorldMapFrame open defers SetUserWaypoint off click stack');
  assert.equal(parts[7], 2, 'deferred timer sets native pin');
  assert.equal(parts[8], 1, 'TomTom receives AddWaypoint when loaded');
  assert.equal(parts[9], ADDON_NAME);
  assert.equal(parts[10], '0.4210,0.6590');
  assert.equal(parts[11], 2, 'TomTom suppresses redundant native pin');
  assert.equal(parts[12], 'Copy macro: Pull');
  assert.equal(parts[13], '#showtooltip\n/cast Arcane Shot');
  assert.equal(parts[14], true);
  assert.equal(parts[15], '#showtooltip\n/cast Arcane Shot');
  assert.equal(parts[16], 3, 'SetItemRef fallback routed waypoint click');
  assert.equal(parts[17], 1);
});

test('Bubble.lua renders clean plain previews stripping all 7 rich primitive tokens', () => {
  const out = runLua(`
    ns.db = { ui = { sound = false } }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Bubble:Show({
      status = "done",
      answer = "{{h:Plan}}\\nEquip {{b:Helm}}, cast {{spell:3044|Arcane Shot}}, do {{quest:2928|Diggers}} at {{way:Elwynn Forest|42.1,65.9|Goldshire}}.\\n{{macro|Pull}}\\n#showtooltip\\n/cast Arcane Shot\\n{{/macro}}",
    }, { id = "c1" })
    RESULT = ns.Bubble.frame.body:GetText()
  `, {}, RICH_UI_FILES, LUA_PRELUDE);

  assert.equal(out.includes('{{'), false);
  assert.equal(out.includes('|H'), false);
  assert.match(out, /Plan Equip Helm, cast \[Arcane Shot\], do \[Diggers\] at Goldshire \(42\.1, 65\.9\)/);
  assert.match(out, /Pull: #showtooltip \/cast Arcane Shot/);
});

// --- Collect.lua ID enrichments & /ai probe links ---------------------------

test('Collect.lua includes mapId on quest spots and spellId on both modern and classic spellbooks', () => {
  const modernOut = runLua(`
    Enum = { SpellBookSpellBank = { Player = 0 }, SpellBookItemType = { Spell = 1, FutureSpell = 2 } }
    local book = {
      { name = "Frostbolt", subName = "Rank 4", itemType = 1, spellID = 116 },
      { name = "Fireball", subName = "Rank 5", itemType = 1, actionID = 133 },
      { name = "Pyroblast", itemType = 2, spellID = 11366 },
    }
    C_SpellBook = {
      GetNumSpellBookSkillLines = function() return 1 end,
      GetSpellBookSkillLineInfo = function() return { name = "Frost", itemIndexOffset = 0, numSpellBookItems = #book } end,
      GetSpellBookItemInfo = function(i) return book[i] end,
      GetSpellBookItemLevelLearned = function(i) return i == 3 and 20 or 1 end,
    }
    HasAction = function(s) return s == 1 end
    GetActionInfo = function() return "spell", 116 end
    C_Spell = { GetSpellName = function(id) return id == 116 and "Frostbolt" or nil end }
    C_QuestLog = {
      GetNumQuestLogEntries = function() return 1 end,
      GetInfo = function() return { title = "Hogger", level = 11, questID = 176 } end,
      GetNextWaypoint = function() return 1429, 0.27, 0.74 end,
      GetQuestsOnMap = function() return { { questID = 176, x = 0.25, y = 0.72 } } end,
    }
    GetQuestUiMapID = function() return 1429 end
    C_Map = { GetMapInfo = function(id) return id == 1429 and { name = "Elwynn Forest" } or nil end }
    RESULT = ns.Json.Encode(ns.Collect:Snapshot())
  `, {}, ['core/Json.lua', 'core/Collect.lua'], LUA_PRELUDE);

  const modernSnap = JSON.parse(modernOut);
  assert.deepEqual(modernSnap.quests[0].where, { mapId: 1429, zone: 'Elwynn Forest', x: 25, y: 72 });
  assert.deepEqual(modernSnap.quests[0].waypoint, { mapId: 1429, zone: 'Elwynn Forest', x: 27, y: 74 });
  assert.deepEqual(modernSnap.spells, [{
    tab: 'Frost',
    spells: [
      { name: 'Frostbolt', rank: 'Rank 4', spellId: 116 },
      { name: 'Fireball', rank: 'Rank 5', spellId: 133 },
    ],
    notLearned: [{ name: 'Pyroblast', spellId: 11366, level: 20 }],
  }]);
  assert.deepEqual(modernSnap.spellsNotOnBars, ['Fireball']);

  // Classic GetSpellBookItemName + GetSpellBookItemInfo fallback path.
  const classicOut = runLua(`
    C_SpellBook = nil
    GetNumSpellTabs = function() return 1 end
    GetSpellTabInfo = function() return "Beast Mastery", "", 0, 2 end
    GetSpellBookItemName = function(i)
      if i == 1 then return "Serpent Sting", "Rank 1" end
      return "Serpent Sting", "Rank 2"
    end
    GetSpellBookItemInfo = function(i)
      return "SPELL", i == 1 and 1978 or 13549
    end
    RESULT = ns.Json.Encode(ns.Collect:Snapshot().spells)
  `, {}, ['core/Json.lua', 'core/Collect.lua'], LUA_PRELUDE);
  assert.deepEqual(JSON.parse(classicOut), [{
    tab: 'Beast Mastery',
    spells: [{ name: 'Serpent Sting', rank: 'Rank 2', spellId: 13549 }],
  }]);
});

test('/ai probe links exercises item/spell/quest/waypoint APIs and respects WorldMapFrame deferral', () => {
  const probeSetup = `
    C_Item = {
      DoesItemExistByID = function(id) return id == 6948 end,
      GetItemInfo = function(id) if id == 6948 then return "Hearthstone", "|cffffffff|Hitem:6948::::|h[Hearthstone]|h|r" end end,
      RequestLoadItemDataByID = function() end,
    }
    C_Spell = {
      DoesSpellExist = function() return true end,
      GetSpellName = function(id) return id == 6603 and "Attack" or nil end,
      GetSpellLink = function(id) return id == 6603 and "|cff71d5ff|Hspell:6603|h[Attack]|h|r" or nil end,
      GetSpellInfo = function(q) if q == "Attack" then return { name = "Attack", spellID = 6603 } end return nil end,
      RequestLoadSpellData = function() end,
    }
    GetQuestLink = function(id) return id == 2928 and "|cffffff00|Hquest:2928:30|h[Gyrodrillmatic]|h|r" or nil end
    C_QuestLog = {
      GetNumQuestLogEntries = function() return 1 end,
      GetInfo = function() return { questID = 2928, isHeader = false } end,
      GetTitleForQuestID = function(id) return id == 2928 and "Gyrodrillmatic" or nil end,
      RequestLoadQuestByID = function() end,
    }
    WAY_SET, WAY_CLEARED, SUPER_SET = 0, 0, 0
    UiMapPoint = { CreateFromCoordinates = function(m, x, y) return { mapID = m, x = x, y = y } end }
    C_Map = {
      GetBestMapForUnit = function() return 1429 end,
      CanSetUserWaypointOnMap = function() return true end,
      SetUserWaypoint = function() WAY_SET = WAY_SET + 1; return true end,
      HasUserWaypoint = function() return false end,
      GetUserWaypointHyperlink = function() return "|cffffff00|Hworldmap:1429:5000:5000|h[Pin]|h|r" end,
      ClearUserWaypoint = function() WAY_CLEARED = WAY_CLEARED + 1 end,
    }
    C_SuperTrack = {
      SetSuperTrackedUserWaypoint = function() SUPER_SET = SUPER_SET + 1 end,
    }
  `;

  const out = runLua(`
    ns.db = {}
    ns.Personas:Set("fizzi")
    ns.Chats:Init()

    -- 1. WorldMapFrame closed: immediate set & clean restore/clear.
    WorldMapFrame = { IsShown = function() return false end }
    SlashCmdList.FOREVERAICOMPANION("probe links")
    local closedReport = ns.db.lastLinksProbe
    local closedCounts = WAY_SET .. ":" .. WAY_CLEARED .. ":" .. SUPER_SET .. ":" .. tostring(closedReport.waypoint.deferredForOpenMap)
    local closedChat = CHAT_LINES[#CHAT_LINES]

    -- 2. WorldMapFrame open: defers waypoint probe off click stack.
    WorldMapFrame = { IsShown = function() return true end }
    SlashCmdList.FOREVERAICOMPANION("probe links")
    local beforeFlush = WAY_SET
    local openReport = ns.db.lastLinksProbe
    FLUSH_TIMERS()
    local afterFlush = WAY_SET

    RESULT = table.concat({
      closedCounts,
      tostring(closedReport.item.hasLink),
      tostring(closedReport.spell.byIdOk and closedReport.spell.hasLink and closedReport.spell.byNameLearnedOk and not closedReport.spell.byNameUnlearnedOk),
      tostring(closedReport.quest.loggedLinkOk and not closedReport.quest.unloggedLinkOk),
      tostring(closedReport.waypoint.setOk and closedReport.waypoint.hyperlinkOk and closedReport.waypoint.superTrackOk),
      closedChat,
      tostring(openReport.waypoint.deferredForOpenMap),
      tostring(beforeFlush),
      tostring(afterFlush),
    }, "#")
  `, {}, RICH_UI_FILES, LUA_PRELUDE + probeSetup);

  const [counts, itemOk, spellOk, questOk, wayOk, chatLine, deferredOpen, beforeFlush, afterFlush] = out.split('#');
  assert.equal(counts, '1:1:1:nil');
  assert.equal(itemOk, 'true');
  assert.equal(spellOk, 'true');
  assert.equal(questOk, 'true');
  assert.equal(wayOk, 'true');
  assert.match(chatLine, /Links probe: item=ok · spell=ok · quest=ok · way=ok/);
  assert.equal(deferredOpen, 'true');
  assert.equal(beforeFlush, '1');
  assert.equal(afterFlush, '2');
});
