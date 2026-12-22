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
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { runLua } from './helpers.js';
import { DEFAULT_UI_FILES, DUI_MOCK, createWowUiPrelude } from './wow-ui-harness.js';

const UI_FILES = DEFAULT_UI_FILES;

const STRICT_LUA_PRELUDE = createWowUiPrelude({
  screenWidth: 1920,
  screenHeight: 1080,
  menuUtil: true,
}) + `
  UnitName = function() return "Thrall" end
  UnitFullName = function() return "Thrall", "Forever" end
  UnitFactionGroup = function() return "Horde" end
  UnitRace = function() return "Orc", "Orc" end
  UnitClass = function() return "Shaman", "SHAMAN" end
  UnitLevel = function() return 60 end
  GameTooltip = { SetOwner = function() end, SetText = function() end, AddLine = function() end, Show = function() end, Hide = function() end }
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

test('turn dispatcher sends structured topic on first turn only, and pool drops summary before topic on overflow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-topic-'));
  const wowDir = path.join(dir, 'wow');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  ensurePool(wowDir, { poolSize: 20 });
  const downlink = createDownlink({ wowDir, stateFile: path.join(dir, 'state.json'), poolSize: 20 });
  const p = wowPaths(wowDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'echo', timeoutMs: 5000 },
    downlink,
    system: () => '',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    askFn: async (_cfg, _sys, _msgs, req) => (
      req.id === 't1'
        ? { text: 'Head to the Lushwater Oasis.<summary>Try Lushwater Oasis.</summary>', model: 'test' }
        : { text: 'Try northern hills.', model: 'test' }
    ),
    log: () => {},
  });

  const first = await dispatcher.submit({
    id: 't1',
    charKey: 'Thrall-Forever',
    chat: { id: 'c1', title: 'Fish' },
    question: 'Best fishing spot in Barrens?',
    history: [],
    context: { character: { name: 'Thrall', level: 20 } },
  });
  assert.equal(first.topic, 'fishing');
  // Slot 1 is CONTROL(ack); slot 2 is the REPLY frame.
  const firstFrame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(2)));
  assert.equal(firstFrame.payload.topic, 'fishing');

  const followUp = await dispatcher.submit({
    id: 't2',
    charKey: 'Thrall-Forever',
    chat: { id: 'c1', title: 'Fish' },
    question: 'What about mining?',
    history: [{ q: 'Best fishing spot?', a: 'Lushwater Oasis.' }],
    context: { character: { name: 'Thrall', level: 20 } },
  });
  assert.equal(followUp.topic, undefined, 'follow-up turns must not re-classify topic');
  // Slot 3 is CONTROL(ack); slot 4 is the REPLY frame.
  const followFrame = decodeSlotFont(fs.readFileSync(p.downlinkSlot(4)));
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
      local esc1Handled = SIMULATE_ESC()
      local esc1Ok = esc1Handled and (not W.iconPicker:IsShown()) and W.frame:IsShown()
      local esc2Handled = SIMULATE_ESC()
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
