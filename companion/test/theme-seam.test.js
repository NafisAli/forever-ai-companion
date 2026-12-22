// Issue #86: Strict Theme.lua seam, unified Theme-owned LIFO Escape stack,
// well kinds ("main" vs "chat"), self-repainting shells, and shared UI harness checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_SRC } from '../src/config.js';
import { DEFAULT_UI_FILES, runUiLua } from './wow-ui-harness.js';

const WINDOW_LUA_PATH = path.join(ADDON_SRC, 'ui', 'Window.lua');
const UI_TEST_FILES = [
  'ui-surfaces.test.js',
  'hud-combat.test.js',
  'thoughts-above-reply.test.js',
  'richtext.test.js',
  'topic-icons.test.js',
];

function stripLuaComments(src) {
  return src
    .replace(/--\[\[[\s\S]*?\]\]/g, '')
    .replace(/--[^\r\n]*/g, '');
}

test('Seam seal: Window.lua contains zero IsDaylight(), used.*, .api, .fonts.*, raw SetBackdrop, or UISpecialFrames (#86)', () => {
  const code = stripLuaComments(fs.readFileSync(WINDOW_LUA_PATH, 'utf8'));
  assert.doesNotMatch(code, /\bIsDaylight\s*\(/, 'Window.lua must not call IsDaylight()');
  assert.doesNotMatch(code, /\b(?:T|Theme|ns\.Theme)\.used\b/, 'Window.lua must not probe Theme.used');
  assert.doesNotMatch(code, /\b(?:T|Theme|ns\.Theme)\.api\b/, 'Window.lua must not probe Theme.api');
  assert.doesNotMatch(code, /\b(?:T|Theme|ns\.Theme)\.fonts\b/, 'Window.lua must not probe Theme.fonts');
  assert.doesNotMatch(code, /\bSetBackdrop\s*\(/, 'Window.lua must not call SetBackdrop directly');
  assert.doesNotMatch(code, /\bUISpecialFrames\b/, 'Window.lua must not touch UISpecialFrames directly');
});

test('Harness consolidation: all five UI test suites share wow-ui-harness.js without duplicated region mocks (#86)', () => {
  const testDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (const file of UI_TEST_FILES) {
    const src = fs.readFileSync(path.join(testDir, file), 'utf8');
    assert.match(src, /from\s+['"]\.\/wow-ui-harness\.js['"]/, `${file} must import wow-ui-harness.js`);
    assert.doesNotMatch(src, /local\s+function\s+(?:newMockRegion|makeRegion)\b/, `${file} must not duplicate mock region factory`);
  }
});

test('Theme:CreateWell distinguishes "main" (stage fill in daylight) from "chat" (no-op in daylight, inset in blizzard) and preserves #93 bgAlpha (#86)', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      local T = ns.Theme
      T:Init(true)

      local mainWell = CreateFrame("Frame", nil, UIParent)
      local chatWell = CreateFrame("Frame", nil, UIParent)
      T:CreateWell(mainWell, "main")
      T:CreateWell(chatWell, "chat")

      local mainOk, chatOk
      if ${daylight} then
        mainOk = (type(mainWell.wellBg) == "table" and mainWell.wellBg.color ~= nil)
        chatOk = (chatWell.wellBg == nil and chatWell.wellInset == nil and chatWell.backdrop == nil)
      else
        mainOk = (mainWell.wellInset ~= nil or mainWell.backdrop ~= nil)
        chatOk = (chatWell.wellInset ~= nil or chatWell.backdrop ~= nil)
      end

      -- ScrollRightInset preserves #85 default when pad is omitted and honors explicit pad.
      local bareSf = { scrollKind = "bare" }
      local blizzSf = { scrollKind = "blizzard" }
      local dlSf = { scrollKind = "daylight" }
      local insetOk
      if ${daylight} then
        insetOk = (T:ScrollRightInset(dlSf) == 8)
          and (T:ScrollRightInset(dlSf, 10) == 10)
          and (T:ScrollBarWidth(dlSf) == 0)
      else
        insetOk = (T:ScrollRightInset(bareSf) == 6)
          and (T:ScrollRightInset(blizzSf) == 26)
          and (T:ScrollRightInset(bareSf, 10) == 10)
          and (T:ScrollRightInset(blizzSf, 10) == 28)
          and (T:ScrollRightInset(bareSf, 8) == 8)
          and (T:ScrollRightInset(blizzSf, 8) == 28)
          and (T:ScrollBarWidth(bareSf) == 0)
          and (T:ScrollBarWidth(blizzSf) == 18)
      end

      -- CreateWindowShell owns f.subDot natively and preserves bgAlpha = 1 in daylight (#93).
      ns.Window:Show()
      local f = ns.Window.frame
      local subDotOk = (type(f.subDot) == "table" and ns.Window.subDot == f.subDot and type(f.sub) == "table")

      -- Self-repainting primitives: CreatePopoverShell, CreateDialogShell, CreateStatusBanner, CreateInlineEdit.
      local beforeListeners = #T.listeners
      local pop = T:CreatePopoverShell("TestSelfRepaintPop", { width = 180, height = 120 })
      local dlg = T:CreateDialogShell("TestSelfRepaintDlg", 300, 200, function() end, { movable = true, strata = "FULLSCREEN_DIALOG", clamped = true })
      local ban = T:CreateStatusBanner(f)
      local edt = T:CreateInlineEdit(f)
      local registeredRefresh = (#T.listeners > beforeListeners)
      local dlgOptsOk = (dlg.movable == true and dlg.strata == "FULLSCREEN_DIALOG" and dlg.clampedToScreen == true)

      -- Secondary daylight surfaces keep default windowAlpha (bgAlpha == nil).
      local alphaOk = true
      if ${daylight} then
        local winAlpha, popAlpha, dlgAlpha = nil, "unset", "unset"
        for _, sc in ipairs(SKIN_CALLS) do
          if sc.frame == f then winAlpha = sc.bgAlpha end
          if sc.frame == pop then popAlpha = sc.bgAlpha end
          if sc.frame == dlg then dlgAlpha = sc.bgAlpha end
        end
        alphaOk = (winAlpha == 1 and popAlpha == nil and dlgAlpha == nil)
      end

      T:EmitRefresh()

      RESULT = table.concat({
        tostring(mainOk),
        tostring(chatOk),
        tostring(insetOk),
        tostring(subDotOk),
        tostring(registeredRefresh),
        tostring(dlgOptsOk),
        tostring(alphaOk),
      }, "|")
    `, { daylight, files: DEFAULT_UI_FILES });
    assert.equal(out, 'true|true|true|true|true|true|true', `daylight=${daylight}: ${out}`);
  }
});

test('Unified Theme Escape stack: single UISpecialFrames stand-in, LIFO order, focus, promote, out-of-order, Alt+Z, persistence, and sync fallback in BOTH themes (#86)', () => {
  for (const daylight of [false, true]) {
    const out = runUiLua(`
      ns.db = { ui = { theme = "${daylight ? 'daylight' : 'blizzard'}" }, prefs = {} }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      local chat = ns.Chats:Current()
      ns.Chats:AddMessage(chat, {
        id = "m1", question = "Hi?", answer = "Hello world from Fizzi.",
        summary = "Hello world.", status = "done", t = 1700000000,
      })

      local W = ns.Window
      local T = ns.Theme

      -- 1. Open Companion Window + What's New + Copy: LIFO Esc unwinds Copy -> What's New -> Window.
      W:Show()
      W:ShowWhatsNew()
      W:ShowCopy("copy me", "Copy Test")
      local stackedEsc1 = SIMULATE_ESC()
      local after1 = stackedEsc1 and (not W.copyFrame:IsShown()) and W.whatsNewFrame:IsShown() and W.frame:IsShown()
      local stackedEsc2 = SIMULATE_ESC()
      local after2 = stackedEsc2 and (not W.whatsNewFrame:IsShown()) and W.frame:IsShown()
      local stackedEsc3 = SIMULATE_ESC()
      local after3 = stackedEsc3 and (not W.frame:IsShown())
      local stackedEsc4 = not SIMULATE_ESC()

      -- 2. Icon Grid Popover over Companion Window: Esc #1 closes popover, Esc #2 closes window.
      W:Show()
      W:OpenIconPicker(chat.id)
      local pick1 = SIMULATE_ESC() and (not W.iconPicker:IsShown()) and W.frame:IsShown()
      local pick2 = SIMULATE_ESC() and (not W.frame:IsShown())

      -- 3. Standalone HUD Peek over Compact HUD: Esc closes ONLY Peek; Compact HUD stays open & Esc-immune.
      W:Show()
      W:Collapse()
      W:RefreshHUD()
      W.frame.hudHit:Click()
      local peekOpened = W.peek and W.peek:IsShown()
      local peekEsc1 = SIMULATE_ESC() and (not W.peek:IsShown()) and W.frame:IsShown() and W:IsCollapsed()
      local hudImmune = (not SIMULATE_ESC()) and W.frame:IsShown() and W:IsCollapsed()

      -- 4. Standalone What's New + Copy while Compact HUD is up: Esc closes Copy -> What's New, HUD stays up.
      W:ShowWhatsNew()
      W:ShowCopy("standalone", "Copy")
      local std1 = SIMULATE_ESC() and (not W.copyFrame:IsShown()) and W.whatsNewFrame:IsShown() and W.frame:IsShown()
      local std2 = SIMULATE_ESC() and (not W.whatsNewFrame:IsShown()) and W.frame:IsShown() and W:IsCollapsed()
      W:Expand()

      -- 5. Focused Copy EditBox OnEscapePressed closes only Copy and leaves Companion Window Esc-dismissible.
      W:ShowCopy("focused", "Copy")
      local editEsc = W.copyFrame.edit:GetScript("OnEscapePressed")
      editEsc(W.copyFrame.edit)
      local afterEditEsc = (not W.copyFrame:IsShown()) and W.frame:IsShown()
      local winStillEsc = SIMULATE_ESC() and (not W.frame:IsShown())

      -- 6. Re-showing an already-open surface promotes it to top + calls :Raise() without duplicates.
      W:Show()
      W:ShowWhatsNew()
      W:ShowCopy("promote", "Copy")
      local raisesBefore = W.whatsNewFrame.raiseCount or 0
      W:ShowWhatsNew()
      local raised = (W.whatsNewFrame.raiseCount or 0) > raisesBefore
      local prom1 = SIMULATE_ESC() and (not W.whatsNewFrame:IsShown()) and W.copyFrame:IsShown() and W.frame:IsShown()
      local prom2 = SIMULATE_ESC() and (not W.copyFrame:IsShown()) and W.frame:IsShown()
      local prom3 = SIMULATE_ESC() and (not W.frame:IsShown())

      -- 7. Out-of-order close: hiding lower dialog keeps top dialog + window stacked & armed.
      W:Show()
      W:ShowWhatsNew()
      W:ShowCopy("ooo", "Copy")
      W.whatsNewFrame:Hide()
      local ooo1 = SIMULATE_ESC() and (not W.copyFrame:IsShown()) and W.frame:IsShown()
      local ooo2 = SIMULATE_ESC() and (not W.frame:IsShown())

      -- 8. Alt+Z safety: UIParent hidden fires OnHide on ALL visible UIParent children
      -- without dismissing open surfaces, closing transient popovers, or breaking LIFO Esc afterward.
      W:Show()
      W:ShowCopy("altz", "Copy")
      W:OpenIconPicker(chat.id)
      UIParent.shown = false
      for _, child in ipairs({ _G.ForeverAICompanionEscStandIn, W.frame, W.copyFrame, W.iconPicker }) do
        if child and child.scripts.OnHide then child.scripts.OnHide(child) end
      end
      UIParent.shown = true
      for _, child in ipairs({ W.frame, W.copyFrame, W.iconPicker, _G.ForeverAICompanionEscStandIn }) do
        if child and child.scripts.OnShow then child.scripts.OnShow(child) end
      end
      local altZStillOpen = W.iconPicker:IsShown() and W.copyFrame:IsShown() and W.frame:IsShown()
      local altZEsc1 = SIMULATE_ESC() and (not W.iconPicker:IsShown()) and W.copyFrame:IsShown() and W.frame:IsShown()
      local altZEsc2 = SIMULATE_ESC() and (not W.copyFrame:IsShown()) and W.frame:IsShown()
      local altZEsc3 = SIMULATE_ESC() and (not W.frame:IsShown())
      local altZSafe = altZStillOpen and altZEsc1 and altZEsc2 and altZEsc3

      -- 9. Standalone dialogs persist across Window Hide/Collapse; transient popovers auto-close.
      W:Show()
      W:ShowWhatsNew()
      W:ShowCopy("persist", "Copy")
      W:OpenIconPicker(chat.id)
      -- Force fallback menu open to test transient auto-close + Esc participation.
      local savedMenuUtil = MenuUtil
      local savedDuiMenu = DaylightUI and DaylightUI.API and DaylightUI.API.Menu
      MenuUtil = nil
      if DaylightUI and DaylightUI.API then DaylightUI.API.Menu = nil end
      T:OpenMenu(W.frame, "Test", { { key = "a", label = "Item A" } }, function() end)
      local fallbackOpened = T.fallbackMenu and T.fallbackMenu:IsShown()
      -- Esc pops fallback menu first, leaving picker + dialogs + window open.
      local fbEsc = SIMULATE_ESC() and (not T.fallbackMenu:IsShown()) and W.iconPicker:IsShown() and W.copyFrame:IsShown()
      -- Re-open fallback menu, then Collapse: transient popovers close, standalone dialogs persist & remain Esc-dismissible.
      T:OpenMenu(W.frame, "Test", { { key = "a", label = "Item A" } }, function() end)
      W:Collapse()
      local collapsePersistence = (not W.iconPicker:IsShown())
        and (not T.fallbackMenu:IsShown())
        and W.whatsNewFrame:IsShown()
        and W.copyFrame:IsShown()
      -- Now Hide window too: standalone dialogs STILL stay open and Esc-dismissible.
      W:Hide()
      local hidePersistence = W.whatsNewFrame:IsShown() and W.copyFrame:IsShown()
      local persistEsc1 = SIMULATE_ESC() and (not W.copyFrame:IsShown()) and W.whatsNewFrame:IsShown()
      local persistEsc2 = SIMULATE_ESC() and (not W.whatsNewFrame:IsShown())
      MenuUtil = savedMenuUtil
      if DaylightUI and DaylightUI.API then DaylightUI.API.Menu = savedDuiMenu end

      -- 10. Sync fallback when C_Timer is nil still re-arms stand-in across multiple Esc presses.
      W:Expand()
      W:ShowWhatsNew()
      local savedTimer = C_Timer
      C_Timer = nil
      local sync1 = SIMULATE_ESC() and (not W.whatsNewFrame:IsShown()) and W.frame:IsShown()
      local sync2 = SIMULATE_ESC() and (not W.frame:IsShown())
      C_Timer = savedTimer

      -- 11. Single UISpecialFrames invariant: ONLY ForeverAICompanionEscStandIn was ever registered.
      local singleSpecial = (#UISpecialFrames == 1 and UISpecialFrames[1] == "ForeverAICompanionEscStandIn")

      -- 12. Preserved global frame names.
      local namesOk = (_G.ForeverAICompanionEscStandIn ~= nil)
        and (_G.ForeverAICompanionPeek ~= nil)
        and (_G.ForeverAICompanionIconPicker ~= nil)
        and (_G.ForeverAICompanionWhatsNewFrame ~= nil)
        and (_G.ForeverAICompanionCopyFrame ~= nil)

      RESULT = table.concat({
        tostring(after1 and after2 and after3 and stackedEsc4),
        tostring(pick1 and pick2),
        tostring(peekOpened and peekEsc1 and hudImmune),
        tostring(std1 and std2),
        tostring(afterEditEsc and winStillEsc),
        tostring(raised and prom1 and prom2 and prom3),
        tostring(ooo1 and ooo2),
        tostring(altZSafe),
        tostring(fallbackOpened and fbEsc and collapsePersistence and hidePersistence and persistEsc1 and persistEsc2),
        tostring(sync1 and sync2),
        tostring(singleSpecial),
        tostring(namesOk),
      }, "|")
    `, { daylight, files: DEFAULT_UI_FILES });
    assert.equal(
      out,
      Array(12).fill('true').join('|'),
      `daylight=${daylight}: ${out}`,
    );
  }
});
