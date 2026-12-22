// Issue #78: Compact HUD collapses its composer row in combat instead of showing a health StatusBar.
// Tests both blizzard (ButtonFrameTemplate + fallback) and daylight themes with geometry-faithful mocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { DEFAULT_UI_FILES, DUI_MOCK, createWowUiPrelude } from './wow-ui-harness.js';

const UI_FILES = DEFAULT_UI_FILES;
const LUA_PRELUDE = createWowUiPrelude({ forbidUnitHealth: true });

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
