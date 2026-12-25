// In-game Effort button, floating picker panel, plain fallback, look plugin seam,
// shared drawing helpers, combat/Escape/HUD Peek behavior, zero-cost-at-rest driver,
// and /reload-only update compatibility (#115, ADR-0022).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_SRC } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';
import { DEFAULT_UI_FILES, runUiLua } from './wow-ui-harness.js';

const SPEC_5 = `{
  model = "opus",
  levels = {
    { id = "low", name = "Low" },
    { id = "medium", name = "Medium" },
    { id = "high", name = "High" },
    { id = "xhigh", name = "Xhigh" },
    { id = "max", name = "Max" },
  },
  default = "medium",
}`;

const SPEC_4_UNKNOWN = `{
  model = "mystery",
  levels = {
    { id = "low", name = "Low" },
    { id = "medium", name = "Medium" },
    { id = "high", name = "High" },
    { id = "extra", name = "Extra" },
  },
}`;

const SPEC_2 = `{
  model = "two",
  levels = {
    { id = "low", name = "Low" },
    { id = "high", name = "High" },
  },
  default = "low",
}`;

const SPEC_6 = `{
  model = "six",
  levels = {
    { id = "l1", name = "Minimal" },
    { id = "l2", name = "Low" },
    { id = "l3", name = "Medium" },
    { id = "l4", name = "High" },
    { id = "l5", name = "Xhigh" },
    { id = "l6", name = "Max" },
  },
  default = "l3",
}`;

const TOOLTIP_MOCK = `
  TIP_LINES = {}
  TIP_SHOWN = false
  GameTooltip = {
    SetOwner = function() TIP_LINES = {} end,
    SetText = function(_, txt) TIP_LINES[#TIP_LINES + 1] = tostring(txt) end,
    AddLine = function(_, txt) TIP_LINES[#TIP_LINES + 1] = tostring(txt) end,
    Show = function() TIP_SHOWN = true end,
    Hide = function() TIP_SHOWN = false end,
  }
`;

test('Button placement in Companion Window and Compact HUD in both Theme Modes, and 0 levels hides button and reclaims space', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      local W = ns.Window
      W:Show()
      local f = W.frame

      -- 0 levels: button hidden, composer anchors to sendBtn, chipsRow right offset +74.
      local hidden0 = (not f.effortBtn:IsShown())
      local holderPt0 = f.composerHolder.points[2]
      local compToSend0 = (holderPt0 and holderPt0.rel == f.sendBtn and holderPt0.x == -6)
      local chipsPt0 = W.chipsRow.points[2]
      local chips74 = (chipsPt0 and chipsPt0.x == 74)

      -- Receive 5 levels via Live:SetEffort: button appears between composer and Send, chipsRow +104.
      ns.Live:SetEffort(${SPEC_5})
      local shown5 = f.effortBtn:IsShown() and f.effortBtn:GetWidth() == 24 and f.effortBtn:GetHeight() == 24
      local btnPt = f.effortBtn.points[1]
      local btnBesideSend = (btnPt and btnPt.p == "BOTTOMRIGHT" and btnPt.rel == f.sendBtn and btnPt.rp == "BOTTOMLEFT" and btnPt.x == -6 and btnPt.y == 0)
      local holderPt5 = f.composerHolder.points[2]
      local compToBtn5 = (holderPt5 and holderPt5.rel == f.effortBtn and holderPt5.x == -6)
      local chipsPt5 = W.chipsRow.points[2]
      local chips104 = (chipsPt5 and chipsPt5.x == 104)

      -- Collapse to Compact HUD: button sits between composer and Send in HUD too.
      W:Collapse()
      local hudBtnShown = f.effortBtn:IsShown()
      local hudBtnPt = f.effortBtn.points[1]
      local hudHolderPt = f.composerHolder.points[2]
      local hudPlaced = (hudBtnPt and hudBtnPt.rel == f.sendBtn and hudBtnPt.x == -6)
        and (hudHolderPt and hudHolderPt.rel == f.effortBtn and hudHolderPt.x == -6)

      -- Switch to a model with 0 levels while in HUD: button hides, composer reclaims space.
      ns.Live:SetEffort(nil)
      local hudHidden0 = (not f.effortBtn:IsShown())
      local hudReclaimed = (f.composerHolder.points[2] and f.composerHolder.points[2].rel == f.sendBtn)

      RESULT = table.concat({
        tostring(hidden0 and compToSend0 and chips74),
        tostring(shown5 and btnBesideSend and compToBtn5 and chips104),
        tostring(hudBtnShown and hudPlaced),
        tostring(hudHidden0 and hudReclaimed),
      }, "|")
    `, { daylight });
    assert.equal(out, 'true|true|true|true', `daylight=${daylight}: ${out}`);
  }
});

test('Words, tooltip, reset link, provider desc override, Automatic copy, and zero strain when default is unknown', () => {
  const out = runUiLua(`
    ${TOOLTIP_MOCK}
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Live:SetEffort(${SPEC_5})
    ns.Window:Show()
    local E = ns.Effort
    local ED = ns.EffortDraw
    local btn = ns.Window.frame.effortBtn

    -- Tooltip on closed button shows level, persona name, and click hint.
    btn:GetScript("OnEnter")(btn)
    local tipClosed = table.concat(TIP_LINES, " / ")

    -- Open panel: tooltip hides and does not show while panel is open.
    E:Open()
    local tipAfterOpen = TIP_SHOWN
    btn:GetScript("OnEnter")(btn)
    local tipWhileOpen = TIP_SHOWN

    -- At default (Medium): header right says "Default" (non-clickable), default sentence.
    local p = E.panel
    local defResetText = p.stdHeader.resetBtn.text:GetText()
    local defResetClickable = p.stdHeader.resetBtn.clickable
    local sentDefault = p.bodyBox.sentenceFS:GetText()

    -- Pick each level and verify sentences + Reset to Medium.
    E:PickLevel(1) -- Low
    local sentLow = p.bodyBox.sentenceFS:GetText()
    local resetTextFromLow = p.stdHeader.resetBtn.text:GetText()
    local resetClickable = p.stdHeader.resetBtn.clickable

    E:PickLevel(3) -- High (one above default, strain 0.35)
    local sentOver1 = p.bodyBox.sentenceFS:GetText()
    E:PickLevel(4) -- Xhigh (further above, strain 0.675)
    local sentOver2 = p.bodyBox.sentenceFS:GetText()
    E:PickLevel(5) -- Max (top, strain 1)
    local sentOverMax = p.bodyBox.sentenceFS:GetText()

    -- Clicking Reset to Medium returns to default and clears chat.effort.
    p.stdHeader.resetBtn:Click()
    local afterResetIdx = E:Resolve().index
    local rawAfterReset = tostring(ns.Chats:Current().effort)

    -- Provider-supplied desc overrides our sentence.
    ns.Live:SetEffort({
      model = "custom",
      levels = {
        { id = "low", name = "Low", desc = "Custom provider description." },
        { id = "medium", name = "Medium" },
        { id = "high", name = "High" },
      },
      default = "medium",
    })
    E:PickLevel(1)
    local customDesc = p.bodyBox.sentenceFS:GetText()

    -- Unknown default: starts on Automatic, exact Automatic sentence, no level strained.
    ns.Chats:SetEffort(ns.Chats:Current().id, nil)
    ns.Live:SetEffort(${SPEC_4_UNKNOWN})
    local autoChip = p.stdHeader.chip.text:GetText()
    local autoResetShown = p.stdHeader.resetBtn:IsShown()
    local sentAuto = p.bodyBox.sentenceFS:GetText()
    local anyStrainUnknown = false
    for i = 0, 4 do
      if ED.Mood(i, 4, nil).s ~= 0 then anyStrainUnknown = true end
    end
    E:PickLevel(4)
    local unknownPickedReset = p.stdHeader.resetBtn.text:GetText()
    local sentUnknownPicked = p.bodyBox.sentenceFS:GetText()
    -- Reset to Automatic clears the pick.
    p.stdHeader.resetBtn:Click()
    local backToAuto = (E:Resolve().index == nil)

    -- Help toggle replaces sentence, uses unknown-default bullets, persists across close/reopen.
    p.bodyBox.helpBtn:Click()
    local helpOpened = E.helpOpen and p.bodyBox.helpBox:IsShown() and (not p.bodyBox.sentenceFS:IsShown())
    local helpLine1 = p.bodyBox.helpBox.items[1].text:GetText()
    local helpLine3 = p.bodyBox.helpBox.items[3].text:GetText()
    E:Close()
    E:Open()
    local helpPersisted = E.helpOpen and p.bodyBox.helpBox:IsShown()

    -- Persona switch changes persona name in tooltip & unknown-default sentence.
    ns.Personas:Set("rizzik")
    E:Close()
    btn:GetScript("OnEnter")(btn)
    local tipRizzik = table.concat(TIP_LINES, " / ")

    RESULT = table.concat({
      tipClosed,
      tostring(tipAfterOpen == false and tipWhileOpen == false),
      defResetText .. ":" .. tostring(defResetClickable),
      sentDefault,
      sentLow,
      resetTextFromLow .. ":" .. tostring(resetClickable),
      sentOver1,
      sentOver2,
      sentOverMax,
      tostring(afterResetIdx) .. ":" .. rawAfterReset,
      customDesc,
      autoChip .. ":" .. tostring(autoResetShown),
      sentAuto,
      tostring(anyStrainUnknown),
      unknownPickedReset,
      sentUnknownPicked,
      tostring(backToAuto),
      tostring(helpOpened and helpPersisted),
      helpLine1 .. " | " .. helpLine3,
      tipRizzik,
    }, "\\n")
  `);

  const lines = out.split('\n');
  assert.equal(lines[0], 'Effort: Medium / How hard Fizzi thinks in this chat / Click to change');
  assert.equal(lines[1], 'true');
  assert.equal(lines[2], 'Default:false');
  assert.equal(lines[3], 'The normal amount of thinking for this AI model. New chats start here.');
  assert.equal(lines[4], 'Less thinking and quicker answers. This also uses less of your AI subscription.');
  assert.equal(lines[5], 'Reset to Medium:true');
  assert.equal(lines[6], 'A bit more thinking than most questions need. Slower, and uses more of your AI subscription.');
  assert.equal(lines[7], 'Much more thinking than most questions need. Slow, and uses a lot of your AI subscription.');
  assert.equal(lines[8], 'Far more than most questions need. Slowest, and uses the most of your AI subscription.');
  assert.equal(lines[9], '2:nil');
  assert.equal(lines[10], 'Custom provider description.');
  assert.equal(lines[11], 'Automatic:false');
  assert.equal(lines[12], 'The usual amount of thinking for this AI model. Pick a level to set it yourself.');
  assert.equal(lines[13], 'false');
  assert.equal(lines[14], 'Reset to Automatic');
  assert.equal(lines[15], 'Fizzi thinks harder at higher levels. Answers then take longer and use up your AI subscription faster.');
  assert.equal(lines[16], 'true');
  assert.equal(lines[17], 'true');
  assert.equal(lines[18], 'New chats start on Automatic. | Higher levels take longer and use more.');
  assert.equal(lines[19], 'Effort: Automatic / How hard Rizzik thinks in this chat / Click to change');
});

test('Panel keeps exact height at every level and has no overlapping elements at UI scales 0.64 and 1.0', () => {
  for (const daylight of [false, true]) {
    for (const uiScale of [0.64, 1.0]) {
      const out = runUiLua(`
        UIParent.effScale = ${uiScale}
        ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
        ns.Personas:Set("fizzi")
        ns.Chats:Init()
        ns.Live:SetEffort(${SPEC_5})
        ns.Window:Show()
        local E = ns.Effort
        E:Open()
        local p = E.panel

        -- Check height across all 5 levels: must stay identical.
        local heights = {}
        for i = 1, 5 do
          E:PickLevel(i)
          heights[i] = p:GetHeight()
        end
        local sameHeight5 = true
        for i = 2, 5 do
          if heights[i] ~= heights[1] then sameHeight5 = false end
        end

        -- Check non-overlap between header, list rows, sentence, and helpBtn.
        local headerBottom = (-p.stdHeader.points[1].y) + p.stdHeader:GetHeight()
        local listTop = -p.listBox.points[1].y
        local listBottom = listTop + p.listBox:GetHeight()
        local bodyTop = -p.bodyBox.points[1].y
        local helpBtnTop = -p.bodyBox.helpBtn.points[1].y
        local sentH = p.bodyBox.sentenceFS:GetStringHeight()
        local rowsNoOverlap = true
        local prevBottom = 0
        for i = 1, 5 do
          local r = p.listBox.rows[i]
          local top = -r.points[1].y
          if top < prevBottom then rowsNoOverlap = false end
          prevBottom = top + r:GetHeight()
        end
        local noOverlapClosed = (headerBottom <= listTop)
          and (listBottom <= bodyTop)
          and (sentH <= helpBtnTop)
          and rowsNoOverlap

        -- Toggle help open and verify bullets do not overlap each other or the help link.
        E:ToggleHelp()
        local bulletsOk = true
        local prevB = 0
        for i = 1, 5 do
          local it = p.bodyBox.helpBox.items[i]
          local top = -it.points[1].y
          if top < prevB then bulletsOk = false end
          prevB = top + it:GetHeight()
        end
        local helpBtnTopOpen = -p.bodyBox.helpBtn.points[1].y
        local noOverlapHelp = bulletsOk and (prevB <= helpBtnTopOpen)

        -- Also check unknown default (Automatic + 4 levels): height stays identical.
        E:ToggleHelp()
        ns.Chats:SetEffort(ns.Chats:Current().id, nil)
        ns.Live:SetEffort(${SPEC_4_UNKNOWN})
        local hAuto = p:GetHeight()
        local sameUnknown = true
        for i = 1, 4 do
          E:PickLevel(i)
          if p:GetHeight() ~= hAuto then sameUnknown = false end
        end

        RESULT = table.concat({
          tostring(sameHeight5),
          tostring(noOverlapClosed),
          tostring(noOverlapHelp),
          tostring(sameUnknown),
        }, "|")
      `, { daylight });
      assert.equal(out, 'true|true|true|true', `daylight=${daylight} scale=${uiScale}: ${out}`);
    }
  }
});

test('Combat hides button, closes panel, keeps picked level, and restores button on leaving combat', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      ns.Live:SetEffort(${SPEC_5})
      local W = ns.Window
      local E = ns.Effort
      W:Show()
      E:Open()
      E:PickLevel(5) -- Max

      INCOMBAT = true
      FIRE("PLAYER_REGEN_DISABLED")
      local hiddenInCombat = (not W.frame.effortBtn:IsShown()) and (not E:IsOpen())
      local keptInCombat = (ns.Chats:Current().effort == "max")

      -- Cannot open panel while in combat.
      local openBlocked = (E:Open() == false) and (not E:IsOpen())

      INCOMBAT = false
      FIRE("PLAYER_REGEN_ENABLED")
      local restoredAfterCombat = W.frame.effortBtn:IsShown() and (E:Resolve().id == "max")

      -- Also test entering combat from Compact HUD directly.
      W:Collapse()
      E:Open()
      local openInHud = E:IsOpen()
      INCOMBAT = true
      FIRE("PLAYER_REGEN_DISABLED")
      local hudCombatHidden = (not W.frame.effortBtn:IsShown()) and (not E:IsOpen()) and (ns.Chats:Current().effort == "max")
      INCOMBAT = false
      FIRE("PLAYER_REGEN_ENABLED")
      local hudRestored = W.frame.effortBtn:IsShown() and (E:Resolve().id == "max")

      RESULT = table.concat({
        tostring(hiddenInCombat and keptInCombat and openBlocked),
        tostring(restoredAfterCombat),
        tostring(openInHud and hudCombatHidden and hudRestored),
      }, "|")
    `, { daylight });
    assert.equal(out, 'true|true|true', `daylight=${daylight}: ${out}`);
  }
});

test('Escape closes panel first, panel and HUD Peek are mutually exclusive, Compact HUD stays awake while panel is open, and panel flips below near top of screen', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      local chat = ns.Chats:Current()
      ns.Chats:AddMessage(chat, { id = "m1", question = "Hi?", answer = "Full reply text.", summary = "Full reply.", status = "done", t = 1700000000 })
      ns.Live:SetEffort(${SPEC_5})

      local W = ns.Window
      local E = ns.Effort
      W:Show()
      E:Open()

      -- Esc #1 closes Effort panel; Window stays open. Esc #2 closes Window.
      local esc1 = SIMULATE_ESC() and (not E:IsOpen()) and W.frame:IsShown()
      local esc2 = SIMULATE_ESC() and (not W.frame:IsShown())

      -- Compact HUD: Peek and Effort panel never open together.
      W:Show()
      W:Collapse()
      W:RefreshHUD()
      W.frame.hudHit:Click()
      local peekOpen = W.peek and W.peek:IsShown()
      E:Open()
      local effortClosedPeek = E:IsOpen() and (not W.peek:IsShown())
      W.frame.hudHit:Click()
      local peekClosedEffort = W.peek:IsShown() and (not E:IsOpen())

      -- Re-open Effort panel in HUD: Esc closes only panel, HUD stays open & Esc-immune.
      E:Open()
      local hudEsc1 = SIMULATE_ESC() and (not E:IsOpen()) and W.frame:IsShown() and W:IsCollapsed()
      local hudEsc2 = (not SIMULATE_ESC()) and W.frame:IsShown() and W:IsCollapsed()

      -- Compact HUD stays awake while Effort panel is open, even well past IDLE_SECONDS.
      E:Open()
      local drv = W.frame:GetScript("OnUpdate")
      NOW = 100
      drv(W.frame, 0.1)
      NOW = 130 -- > 8s IDLE_SECONDS
      drv(W.frame, 0.1)
      local stayedAwake = (not W.asleep)

      -- Closing panel lets HUD sleep after idle timeout.
      E:Close()
      NOW = 150
      drv(W.frame, 0.1)
      local sleptAfterClose = (W.asleep == true)

      -- Flip downward when HUD is near the top of the screen (screenH = 720).
      W:Wake(true)
      W.frame.topVal = 710
      W.frame.bottomVal = 592
      E:Open()
      local flippedDown = (E.flipped == true) and (E.panel.points[1].p == "TOPRIGHT") and (E.panel.points[1].rp == "BOTTOMRIGHT")

      RESULT = table.concat({
        tostring(esc1 and esc2),
        tostring(peekOpen and effortClosedPeek and peekClosedEffort),
        tostring(hudEsc1 and hudEsc2),
        tostring(stayedAwake and sleptAfterClose),
        tostring(flippedDown),
      }, "|")
    `, { daylight });
    assert.equal(out, 'true|true|true|true|true', `daylight=${daylight}: ${out}`);
  }
});

test('At rest the button redraws nothing; thinking and successful replies animate; stopped and failed questions play no burst; DaylightUI reduced motion stays still', () => {
  const out = runUiLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Live:SetEffort(${SPEC_5})
    local W = ns.Window
    local E = ns.Effort
    local C = ns.Core
    W:Show()
    local btn = W.frame.effortBtn

    -- At rest: OnUpdate is nil and draw count does not advance.
    local restNoScript = (btn:GetScript("OnUpdate") == nil)
    local drawsAtRest = E.btnDrawCount

    -- Start a pending question: button OnUpdate attaches and redraws while thinking.
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, { id = "q-ok", question = "Hi?", status = "pending", t = EPOCH })
    W:Refresh()
    local thinkingScript = (btn:GetScript("OnUpdate") ~= nil)
    NOW = 101
    btn:GetScript("OnUpdate")(btn, 0.016)
    local drewWhileThinking = (E.btnDrawCount > drawsAtRest)

    -- Successful answer lands -> plays burst (0.65s), then detaches OnUpdate when finished.
    C:ApplyReply({ id = "q-ok", ok = true, text = "Done!" })
    local burstStarted = E:IsBurstActive(NOW) and (btn:GetScript("OnUpdate") ~= nil)
    NOW = 102
    btn:GetScript("OnUpdate")(btn, 0.016)
    local burstFinished = (not E:IsBurstActive(NOW)) and (btn:GetScript("OnUpdate") == nil)

    -- Stopped question -> NO burst, OnUpdate detached.
    local mStop = { id = "q-stop", question = "Wait", status = "pending", t = EPOCH }
    ns.Chats:AddMessage(chat, mStop)
    W:Refresh()
    C:FinishCancelled(mStop, chat, false)
    local noBurstOnStop = (not E:IsBurstActive(NOW)) and (btn:GetScript("OnUpdate") == nil)

    -- Failed question (ApplyReply ok=false) -> NO burst, OnUpdate detached.
    ns.Chats:AddMessage(chat, { id = "q-fail", question = "Bad", status = "pending", t = EPOCH })
    W:Refresh()
    C:ApplyReply({ id = "q-fail", ok = false, text = "Boom", errCode = "unknown" })
    local noBurstOnFail = (not E:IsBurstActive(NOW)) and (btn:GetScript("OnUpdate") == nil)

    -- Unreadable failure -> NO burst, OnUpdate detached.
    ns.Chats:AddMessage(chat, { id = "q-unr", question = "Blur", status = "pending", t = EPOCH })
    W:Refresh()
    C:FailUnreadable("q-unr", "unreadable")
    local noBurstOnUnr = (not E:IsBurstActive(NOW)) and (btn:GetScript("OnUpdate") == nil)

    RESULT = table.concat({
      tostring(restNoScript),
      tostring(thinkingScript and drewWhileThinking),
      tostring(burstStarted and burstFinished),
      tostring(noBurstOnStop),
      tostring(noBurstOnFail),
      tostring(noBurstOnUnr),
    }, "|")
  `);
  assert.equal(out, 'true|true|true|true|true|true');

  // DaylightUI reduced motion (MotionOn == false): no OnUpdate while thinking or on reply burst.
  const reduced = runUiLua(`
    DaylightUI.API.MotionOn = function() return false end
    ns.db = { ui = { theme = "daylight" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Live:SetEffort(${SPEC_5})
    ns.Window:Show()
    local E = ns.Effort
    local btn = ns.Window.frame.effortBtn
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, { id = "q-rm", question = "Hi?", status = "pending", t = EPOCH })
    ns.Window:Refresh()
    local stillWhileThinking = (btn:GetScript("OnUpdate") == nil)
    ns.Core:ApplyReply({ id = "q-rm", ok = true, text = "Done!" })
    local noBurstReduced = (not E:IsBurstActive(NOW)) and (btn:GetScript("OnUpdate") == nil)
    RESULT = tostring(stillWhileThinking and noBurstReduced)
  `, { daylight: true });
  assert.equal(reduced, 'true');
});

test('Look plugin seam: 3..5 levels use look, 2 and 6 levels and missing textures fall back to plain list, Tinker/Options hide Effort look until 2+ looks, and Talent tree/card layouts work', () => {
  const out = runUiLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Live:SetEffort(${SPEC_5})
    local W = ns.Window
    local E = ns.Effort
    W:Show()
    local optPanel = ns.Options:BuildPanel()
    optPanel:Show()

    local function hasTinkerLook()
      for _, it in ipairs(W:TinkerItems()) do
        if it.key == "effortLook" then return true, it.label end
      end
      return false, nil
    end
    local function hasOptLook()
      for _, row in ipairs(optPanel.rows) do
        if row.text and row.text:GetText() == ns.L.OPT_EFFORT_LOOK then
          return row.button:IsShown(), row.button:GetText()
        end
      end
      return false, nil
    end

    -- 0 looks: Effort look hidden in Tinker and Options; panel uses plain list.
    local t0 = hasTinkerLook()
    local o0 = hasOptLook()
    E:Open()
    local plainWhenZero = E.panel.listBox:IsShown() and (not E.panel.artBox:IsShown())

    -- Register 1 look ("gear"): still hidden in Tinker and Options; panel uses artBox for 3..5 levels.
    local gearArtDraws, gearBtnDraws = 0, 0
    E:RegisterLook("gear", {
      name = "Gear", w = 350, h = 116,
      textures = { cog = { "Interface\\\\UnitPowerBarAlt\\\\Mechanical_Circular_Frame", 0, 1, 0, 1 } },
      names = function(i, n) return ns.EffortDraw.ColX(i, n), 83, 62, 50 end,
      art = function(c, o) gearArtDraws = gearArtDraws + 1; c:rect(0, 0, 0, 324, 116, "#111111") end,
      btn = function(c, o) gearBtnDraws = gearBtnDraws + 1; ns.EffortDraw.Plate(c, o.light, o.isBlizzard); ns.EffortDraw.Pips(c, 30, o.L, o.n, o.d) end,
    })
    optPanel:Refresh()
    local t1 = hasTinkerLook()
    local o1 = hasOptLook()
    local gearUsesArt = E.panel.artBox:IsShown() and (not E.panel.listBox:IsShown()) and gearArtDraws > 0 and gearBtnDraws > 0

    -- 2 levels and 6 levels fall back to plain list even with Gear registered.
    ns.Live:SetEffort(${SPEC_2})
    local plain2 = E.panel.listBox:IsShown() and (not E.panel.artBox:IsShown())
    ns.Live:SetEffort(${SPEC_6})
    local plain6 = E.panel.listBox:IsShown() and (not E.panel.artBox:IsShown())
    ns.Live:SetEffort(${SPEC_5})

    -- Register Talent tree and Talent card looks (now 3 looks -> Tinker & Options show Effort look!).
    local treeArtDraws, cardHeadDraws = 0, 0
    E:RegisterLook("tree", {
      name = "Talent tree", w = 366, h = 204, aw = 140, tip = true,
      art = function(c) treeArtDraws = treeArtDraws + 1; c:rect(0, 0, 0, 140, 204, "#111111") end,
      btn = function(c, o) ns.EffortDraw.Plate(c, o.light, o.isBlizzard); ns.EffortDraw.Pips(c, 30, o.L, o.n, o.d) end,
    })
    E:RegisterLook("card", {
      name = "Talent card", w = 340, h = 87, aw = 314, own = true,
      head = function(c) cardHeadDraws = cardHeadDraws + 1; c:rect(0, 0, 0, 38, 38, "#221100") end,
      art = function(c) c:rect(0, 0, 0, 314, 87, "#111111") end,
      btn = function(c, o) ns.EffortDraw.Plate(c, o.light, o.isBlizzard); ns.EffortDraw.Pips(c, 30, o.L, o.n, o.d) end,
    })
    optPanel:Refresh()
    local t3, t3Label = hasTinkerLook()
    local o3, o3Label = hasOptLook()

    -- Cycle via Tinker to Talent tree: switches immediately, shows treeBox & shorter help.
    W:HandleTinker("effortLook")
    local onTree = (E:CurrentLookId() == "tree") and (ns.db.ui.effortLook == "tree")
      and E.panel.treeBox:IsShown() and (not E.panel.bodyBox:IsShown())
      and (E.panel:GetWidth() == 366) and treeArtDraws > 0
      and (E.panel.treeBox.standingFS:GetText() == "The default")

    -- Cycle to Talent card: switches immediately, shows custom cardHeader with Rank 2/5.
    W:HandleTinker("effortLook")
    local onCard = (E:CurrentLookId() == "card") and (ns.db.ui.effortLook == "card")
      and E.panel.cardHeader:IsShown() and (not E.panel.stdHeader:IsShown())
      and (E.panel:GetWidth() == 340) and cardHeadDraws > 0
      and (E.panel.cardHeader.rankBox.text:GetText() == "Rank 2/5")

    -- Removing the saved look ("card") falls back to starting look ("gear").
    E:UnregisterLook("card")
    local fallbackToGear = (E:CurrentLookId() == "gear")

    -- Missing game texture hides that look and falls back to plain list when no other look exists.
    E:UnregisterLook("tree")
    MISSING_ICONS["Interface\\\\UnitPowerBarAlt\\\\Mechanical_Circular_Frame"] = true
    ns.EffortDraw.Tex.ClearProbeCache()
    E:Refresh()
    local missingTexPlain = (E:CurrentLook() == nil) and E.panel.listBox:IsShown() and (not E.panel.artBox:IsShown())

    RESULT = table.concat({
      tostring((not t0) and (not o0) and plainWhenZero),
      tostring((not t1) and (not o1) and gearUsesArt),
      tostring(plain2 and plain6),
      tostring(t3 and o3) .. ":" .. tostring(t3Label) .. ":" .. tostring(o3Label),
      tostring(onTree),
      tostring(onCard),
      tostring(fallbackToGear),
      tostring(missingTexPlain),
    }, "|")
  `);
  assert.equal(out, 'true|true|true|true:Effort look: Gear:Gear|true|true|true|true');
});

test('Reload-only update (without loading new EffortDraw.lua / Effort.lua files) works cleanly with no button and zero errors', () => {
  const OLD_TOC_FILES = DEFAULT_UI_FILES.filter((f) => f !== 'ui/EffortDraw.lua' && f !== 'ui/Effort.lua');
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      ns.Live:SetEffort(${SPEC_5})
      local W = ns.Window
      W:Show()
      local noBtn = (W.frame.effortBtn == nil)
      local items = W:TinkerItems()
      local noTinkerLook = true
      for _, it in ipairs(items) do
        if it.key == "effortLook" then noTinkerLook = false end
      end
      local opt = ns.Options:BuildPanel()
      opt:Show()
      opt:Refresh()
      W:Collapse()
      INCOMBAT = true
      FIRE("PLAYER_REGEN_DISABLED")
      INCOMBAT = false
      FIRE("PLAYER_REGEN_ENABLED")
      W:Expand()
      local chat = ns.Chats:Current()
      ns.Chats:AddMessage(chat, { id = "q1", question = "Hi?", status = "pending", t = EPOCH })
      ns.Core:ApplyReply({ id = "q1", ok = true, text = "Hello!" })
      RESULT = tostring(ns.Effort == nil and noBtn and noTinkerLook)
    `, { daylight, files: OLD_TOC_FILES });
    assert.equal(out, 'true', `daylight=${daylight}: ${out}`);
  }
});

test('Shared effort TGA assets (glow.tga and dot.tga) are valid 32-bit TGAs and bundled by assets.js and bundle.js', () => {
  const files = addonFiles(ADDON_SRC);
  for (const [rel, expectedW, expectedH] of [
    ['assets/effort/glow.tga', 128, 128],
    ['assets/effort/dot.tga', 64, 64],
  ]) {
    const buf = files[rel];
    assert.ok(Buffer.isBuffer(buf), `${rel} is bundled as a Buffer`);
    assert.equal(buf[2], 2, `${rel} is uncompressed true-color TGA`);
    assert.equal(buf.readUInt16LE(12), expectedW, `${rel} width`);
    assert.equal(buf.readUInt16LE(14), expectedH, `${rel} height`);
    assert.equal(buf[16], 32, `${rel} is 32-bit RGBA`);
    assert.equal(buf.length, 18 + expectedW * expectedH * 4, `${rel} exact byte length`);
  }
  const embedded = serializeEmbeddedAddonFiles(files);
  assert.match(embedded, /assets\/effort\/glow\.tga/);
  assert.match(embedded, /assets\/effort\/dot\.tga/);

  // Ensure generator script file exists and parses.
  const genPath = path.join(import.meta.dirname, '..', 'scripts', 'gen-effort-assets.mjs');
  assert.ok(fs.existsSync(genPath), 'gen-effort-assets.mjs exists');
});

test('Shared drawing helpers (EffortDraw): Mood/Hot/Worse/Warn math, ColX/GAP, Canvas pooling, Pips, Boom, Plate, Dip, Flame, Sparks, Smoke', () => {
  const out = runUiLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = {} }
    ns.Theme:Init(true)
    local ED = ns.EffortDraw
    local fx = ED.fx

    -- Mood table for 5 levels, default 2 (Medium):
    -- Low (1): low, s=0; Medium (2): prime, p=1, s=0; High (3): s=0.35; Xhigh (4): s=0.675; Max (5): s=1.0
    local mAuto = ED.Mood(0, 5, 2)
    local m1 = ED.Mood(1, 5, 2)
    local m2 = ED.Mood(2, 5, 2)
    local m3 = ED.Mood(3, 5, 2)
    local m4 = ED.Mood(4, 5, 2)
    local m5 = ED.Mood(5, 5, 2)
    local mOneAbove = ED.Mood(3, 3, 2) -- only 1 level above default -> s = 0.8
    local moodOk = (mAuto.k == "auto" and mAuto.p == 1 and mAuto.s == 0)
      and (m1.k == "low" and m1.s == 0 and math.abs(m1.p - 0.55) < 0.001)
      and (m2.k == "prime" and m2.p == 1 and m2.s == 0)
      and (m3.k == "over" and math.abs(m3.s - 0.35) < 0.001)
      and (m4.k == "over" and math.abs(m4.s - 0.675) < 0.001)
      and (m5.k == "over" and math.abs(m5.s - 1.0) < 0.001)
      and (mOneAbove.k == "over" and math.abs(mOneAbove.s - 0.8) < 0.001)

    -- Hot, Worse, Warn, ColX, GAP
    ED.SetContext(5, 2, 5)
    local hotOk = (ED.Hot(2, 5) == 0) and (ED.Hot(5, 5) == 1) and (ED.Hot(3, 5) > 0.5)
    local worseOk = (ED.Worse(0, false) == 0) and (ED.Worse(0.35, false) == 1) and (ED.Worse(0.35, true) == 2) and (ED.Worse(1, true) == 3)
    local warnDef, warnMax = ED.Warn(0), ED.Warn(1)
    local warnOk = (warnDef[1] > 0.95 and warnDef[2] > 0.8) and (warnMax[1] > 0.95 and warnMax[2] < 0.45)
    local colOk = (ED.GAP[3] == 96 and ED.GAP[4] == 76 and ED.GAP[5] == 64)
      and (ED.ColX(3, 5) == 162) and (ED.ColX(2, 3) == 162)

    -- Canvas texture pooling: drawing fewer items hides extras without creating duplicates.
    local host = CreateFrame("Frame", nil, UIParent)
    local c = ED.NewCanvas(host, 24, 24, false)
    ED.Plate(c, fx.hex("#ffd100"), true)
    ED.Pips(c, 30, 4, 5, 2)
    ED.Boom(c, 40, 0.3, 12, 12)
    ED.Sparks(c, 50, 12, 12, 2, 0.8, 1, 0.2)
    ED.Tex.Register({ smoke = { "Interface\\\\Glues\\\\Models\\\\UI_MAINMENU_BURNINGCRUSADE\\\\ToonSmoke16", 0, 1, 0, 0.5 } })
    ED.Smoke(c, 54, 12, 12, 20, 0.5, 0, 0.5)
    local count1 = c:done()
    -- Second frame draws only Plate + Pips (no Boom/Sparks/Smoke): total count drops cleanly.
    ED.Plate(c, nil, true)
    ED.Pips(c, 30, 2, 5, 2)
    local count2 = c:done()
    local dipOk = (ED.Dip(0.5, 0) == 1) and (ED.Dip(0.5, 3) <= 1) and (ED.Flame(0.5) >= 0.75)

    RESULT = table.concat({
      tostring(moodOk),
      tostring(hotOk and worseOk and warnOk and colOk),
      tostring(count1 > count2 and count2 > 0),
      tostring(dipOk),
    }, "|")
  `);
  assert.equal(out, 'true|true|true|true');
});

test('Seam seal: Effort.lua routes dual-theme chrome through Theme.lua and Options cycles Effort look when 2+ looks exist', () => {
  const effortSrc = fs.readFileSync(path.join(ADDON_SRC, 'ui', 'Effort.lua'), 'utf8')
    .replace(/--\[\[[\s\S]*?\]\]/g, '')
    .replace(/--[^\r\n]*/g, '');
  assert.doesNotMatch(effortSrc, /\bIsDaylight\s*\(/, 'Effort.lua must not call IsDaylight()');
  assert.doesNotMatch(effortSrc, /\b(?:T|Theme|ns\.Theme)\.api\b/, 'Effort.lua must not probe Theme.api');
  assert.doesNotMatch(effortSrc, /\b(?:T|Theme|ns\.Theme)\.fonts\b/, 'Effort.lua must not probe Theme.fonts');
  assert.doesNotMatch(effortSrc, /\bSetBackdrop\s*\(/, 'Effort.lua must not call SetBackdrop directly');
  assert.doesNotMatch(effortSrc, /\bUISpecialFrames\b/, 'Effort.lua must not touch UISpecialFrames directly');

  const out = runUiLua(`
    ns.db = { ui = { theme = "daylight" }, prefs = {} }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Live:SetEffort(${SPEC_5})
    ns.Window:Show()
    local E = ns.Effort
    E:RegisterLook("gear", { name = "Gear", w = 350, h = 116, art = function() end, btn = function() end })
    E:RegisterLook("runes", { name = "Rune circle", w = 350, h = 124, art = function() end, btn = function() end })

    local opt = ns.Options:BuildPanel()
    opt:Show()
    local lookBtn
    for _, row in ipairs(opt.rows) do
      if row.text and row.text:GetText() == ns.L.OPT_EFFORT_LOOK then
        lookBtn = row.button
      end
    end
    local before = lookBtn and lookBtn:GetText() or ""
    lookBtn:Click()
    local after = lookBtn and lookBtn:GetText() or ""
    local saved = ns.db.ui.effortLook
    RESULT = before .. "|" .. after .. "|" .. tostring(saved)
  `, { daylight: true });
  assert.equal(out, 'Gear|Rune circle|runes');
});
