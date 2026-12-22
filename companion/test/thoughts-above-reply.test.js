// Issue #77: Keep Thought Trail as a separate collapsible entry above the reply
// during streaming and after completion, with strict geometry, persistence, and escaping checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { DEFAULT_UI_FILES, DUI_MOCK, createWowUiPrelude } from './wow-ui-harness.js';

const UI_FILES = DEFAULT_UI_FILES;
const LUA_PRELUDE = createWowUiPrelude({ fontSize: 13 });

// Detector verifying escaping guards fail on raw unescaped strings.
function hasUnsafeThoughtMarkup(rendered, expectedBulletCount) {
  const unescapedPipe = /(?:^|[^|])(?:\|\|)*\|(?!\|)/.test(rendered);
  const bulletLines = rendered.split('\n').filter((line) => line.startsWith('- ')).length;
  return unescapedPipe || bulletLines !== expectedBulletCount;
}

test('Thought Trail geometry: exact Y-order, 6 px gap, expand/collapse deltas, icons, and short-reply width in BOTH themes (#77)', () => {
  for (const [theme, setup] of [['blizzard', ''], ['daylight', DUI_MOCK]]) {
    const out = runLua(`
      ${setup}
      ns.db = { ui = { theme = "${theme}" }, prefs = { thoughts = true }, retention = "all" }
      ns.Personas:Set("fizzi")
      ns.Chats:Init()
      ns.Window:Show()
      ns.Window.scroll:SetWidth(520)
      local chat = ns.Chats:Current()
      local entry = {
        id = "t1", question = "Gear check?", t = EPOCH, status = "done",
        answer = "Equip your fire resist cloak.\\nThen queue for the dungeon.",
        thoughts = {
          "Checking bags for resist pieces.",
          "Comparing cloak armor and stamina.",
          "Evaluating dungeon fire damage.",
        },
        sources = { "Bank", "Forever Almanac" },
      }
      local shortEntry = {
        id = "t2", question = "Short?", t = EPOCH, status = "done",
        answer = "Hi.",
        thoughts = { "Quick thought." },
      }
      ns.Chats:AddMessage(chat, entry)
      ns.Chats:AddMessage(chat, shortEntry)
      ns.Window:RefreshConversation()

      local b = ns.Window.bubbles[2]
      local tTop0 = TOP(b.tDrawer)
      local tBot0 = tTop0 + b.tDrawer:GetHeight()
      local txtTop0 = TOP(b.text)
      local txtBot0 = txtTop0 + b.text:GetStringHeight()
      local dTop0 = TOP(b.drawer)
      local dBot0 = dTop0 + b.drawer:GetHeight()
      local boxH0 = b.box:GetHeight()
      local collapsedOrder = (tTop0 == 10) and (tBot0 == 26) and (txtTop0 == 32)
        and (txtBot0 < dTop0) and (dBot0 <= boxH0)
      local collapsedIconOk = ("${theme}" == "daylight")
        and (math.abs((b.tDrawer.icon.rotation or 0) - math.pi / 2) < 0.001)
        or (b.tDrawer.icon.texture == "Interface\\\\Buttons\\\\UI-PlusButton-Up")

      -- Short reply: tDrawer width fits inside boxW - 20.
      local bShort = ns.Window.bubbles[4]
      local shortWidthOk = bShort.tDrawer:GetWidth() <= bShort.box:GetWidth() - 20

      -- Expand Thoughts (3): verify exact 6 px gap below tDrawerText and identical downward shift.
      b.tDrawer:Click()
      local tTextTop1 = TOP(b.tDrawerText)
      local tTextBot1 = tTextTop1 + b.tDrawerText:GetStringHeight()
      local txtTop1 = TOP(b.text)
      local dTop1 = TOP(b.drawer)
      local dBot1 = dTop1 + b.drawer:GetHeight()
      local boxH1 = b.box:GetHeight()
      local delta = txtTop1 - txtTop0
      local expandedOrder = (delta > 0)
        and (tTextTop1 >= tBot0)
        and (tTextBot1 + 6 == txtTop1)
        and (dTop1 - dTop0 == delta)
        and (boxH1 - boxH0 == delta)
        and (dBot1 <= boxH1)
      local expandedIconOk = ("${theme}" == "daylight")
        and (math.abs((b.tDrawer.icon.rotation or 0) - 0) < 0.001)
        or (b.tDrawer.icon.texture == "Interface\\\\Buttons\\\\UI-MinusButton-Up")

      -- Collapse again: restores exact pixel coordinates and height.
      b.tDrawer:Click()
      local restored = (TOP(b.text) == txtTop0) and (TOP(b.drawer) == dTop0) and (b.box:GetHeight() == boxH0)
        and (not b.tDrawerText:IsShown())

      RESULT = table.concat({
        tostring(collapsedOrder), tostring(collapsedIconOk), tostring(shortWidthOk),
        tostring(expandedOrder), tostring(expandedIconOk), tostring(restored),
        tostring(b.tDrawer.label:GetText()), tostring(b.drawer.label:GetText()),
      }, "|")
    `, {}, UI_FILES, LUA_PRELUDE);
    assert.equal(out, 'true|true|true|true|true|true|Thoughts (3)|Consulted (2)', `${theme}: ${out}`);
  }
});

test('Streaming transition: pending whisper -> streaming collapsible Thoughts (n) above partial -> done stays above final (#77)', () => {
  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = { thoughts = true }, retention = "all" }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window.scroll:SetWidth(520)
    local chat = ns.Chats:Current()
    local e = { id = "s1", question = "Next zone?", status = "pending", phase = "sending", pseq = 0, t = EPOCH }
    ns.Chats:AddMessage(chat, e)

    -- 1. Pre-text pending: spin + cue + live whisper; tDrawer & text hidden.
    ns.Core:ApplyControl({ kind = "progress", id = "s1", pseq = 1, cue = "thinking", thought = "Checking quest levels." })
    local b = ns.Window.bubbles[2]
    local pendingState = b.spin:IsShown() and b.cue:IsShown() and b.whisper:IsShown()
      and (not b.tDrawer:IsShown()) and (not b.text:IsShown())

    -- 2. Streaming begins: spin/cue/whisper hide; collapsed Thoughts (2) sits at y=-10 above partial text at y=-32.
    ns.Core:ApplyControl({ kind = "progress", id = "s1", pseq = 2, cue = "guide", thought = "Reading Tanaris hub guide." })
    ns.Core:ApplyControl({ kind = "progress", id = "s1", pseq = 3, cue = "streaming", delta = "Head to Tanaris ", sources = { "Forever Almanac" } })
    local streamCollapsed = (not b.spin:IsShown()) and (not b.cue:IsShown()) and (not b.whisper:IsShown())
      and b.tDrawer:IsShown() and (not b.tDrawerText:IsShown()) and b.text:IsShown()
      and (TOP(b.tDrawer) == 10) and (TOP(b.text) == 32)
      and (b.tDrawer.label:GetText() == "Thoughts (2)")
    local streamHClosed = b.box:GetHeight()
    local streamTxtTopClosed = TOP(b.text)

    -- Expand during streaming and receive another delta: drawer stays open and pushes partial reply down.
    b.tDrawer:Click()
    local streamExpandedTop = TOP(b.text)
    local streamHOpen = b.box:GetHeight()
    ns.Core:ApplyControl({ kind = "progress", id = "s1", pseq = 4, cue = "streaming", delta = "and grab Gadgetzan quests." })
    local stayedOpenAfterDelta = e.thoughtsOpen == true and b.tDrawerText:IsShown()
      and (TOP(b.text) == streamExpandedTop) and (streamExpandedTop > streamTxtTopClosed) and (streamHOpen > streamHClosed)

    -- Collapse back during streaming restores height and text Y.
    b.tDrawer:Click()
    local streamRestored = (not b.tDrawerText:IsShown()) and (TOP(b.text) == streamTxtTopClosed) and (b.box:GetHeight() == streamHClosed)

    -- 3. Done: Thoughts (2) stays at y=-10 above final reply (never jumps below), Consulted (1) at bottom.
    ns.Core:ApplyReply({ id = "s1", ok = true, text = "Head to Gadgetzan in Tanaris for level 44+ quests." })
    local doneOrder = b.tDrawer:IsShown() and (not b.tDrawerText:IsShown())
      and (TOP(b.tDrawer) == 10) and (TOP(b.text) == 32)
      and (TOP(b.drawer) > TOP(b.text) + b.text:GetStringHeight())
      and (b.tDrawer.label:GetText() == "Thoughts (2)")
      and (b.drawer.label:GetText() == "Consulted (1)")

    RESULT = table.concat({
      tostring(pendingState), tostring(streamCollapsed),
      tostring(stayedOpenAfterDelta), tostring(streamRestored),
      tostring(doneOrder),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|true|true|true|true', out);
});

test('Legacy single retained whisper fallback renders above reply when no trail exists in all mode (#77)', () => {
  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = { thoughts = true }, retention = "all" }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window.scroll:SetWidth(520)
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, {
      id = "leg1", question = "Old?", t = EPOCH, status = "done",
      thought = "Old single whisper.",
      answer = "Legacy reply body.",
    })
    ns.Window:RefreshConversation()
    local b = ns.Window.bubbles[2]
    local wTop = TOP(b.whisper)
    local wBot = wTop + b.whisper:GetStringHeight()
    local tTop = TOP(b.text)
    RESULT = table.concat({
      tostring(b.whisper:IsShown()), tostring(not b.tDrawer:IsShown()),
      tostring(wTop == 10 and wBot < tTop), tostring(b.whisper:GetText()),
    }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|true|true|Old single whisper.', out);
});

test('/reload persistence, retention modes (all/sources/minimal), and thoughts=false (#77)', () => {
  // Phase 1: build db with an open done entry, a closed done entry, and an in-flight streaming entry.
  const serialized = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = { thoughts = true }, retention = "all" }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    local chat = ns.Chats:Current()
    ns.Chats:AddMessage(chat, {
      id = "d-open", question = "Open?", t = EPOCH, status = "done",
      answer = "Done answer.", sources = { "Bank" },
      thoughts = { "Thought A", "Thought B" }, thoughtsOpen = true,
    })
    ns.Chats:AddMessage(chat, {
      id = "d-closed", question = "Closed?", t = EPOCH, status = "done",
      answer = "Done answer 2.",
      thoughts = { "Thought C" }, thoughtsOpen = false,
    })
    ns.Chats:AddMessage(chat, {
      id = "st-open", question = "Stream?", t = EPOCH, status = "pending", pseq = 2,
      partial = "Partial stream", thoughts = { "Stream thought 1", "Stream thought 2" }, thoughtsOpen = true,
    })
    RESULT = ns.Json.Encode(ns.db)
  `, {}, UI_FILES, LUA_PRELUDE);

  // Phase 2: fresh Lua state simulating /reload with SavedVariables decoded.
  const reloaded = runLua(`
    ns.db = ns.Json.Decode(SAVED_DB)
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window.scroll:SetWidth(520)
    ns.Window:RefreshConversation()
    local bOpen = ns.Window.bubbles[2]
    local bClosed = ns.Window.bubbles[4]
    local bStream = ns.Window.bubbles[6]

    local openOk = bOpen.tDrawer:IsShown() and bOpen.tDrawerText:IsShown()
      and (TOP(bOpen.tDrawer) == 10) and (TOP(bOpen.text) > TOP(bOpen.tDrawerText) + bOpen.tDrawerText:GetStringHeight())
    local closedOk = bClosed.tDrawer:IsShown() and (not bClosed.tDrawerText:IsShown())
      and (TOP(bClosed.tDrawer) == 10) and (TOP(bClosed.text) == 32)
    local streamOk = bStream.tDrawer:IsShown() and bStream.tDrawerText:IsShown()
      and (TOP(bStream.tDrawer) == 10) and (TOP(bStream.text) > TOP(bStream.tDrawerText) + bStream.tDrawerText:GetStringHeight())

    -- retention = "sources": clears thoughts & thoughtsOpen, keeps sources.
    ns.Core:SetRetentionMode("sources")
    local eSrc = { id = "r-src", question = "q", t = EPOCH, status = "pending", sources = { "Bank" }, thoughts = { "t1" }, thoughtsOpen = true }
    ns.Chats:AddMessage(ns.Chats:Current(), eSrc)
    ns.Core:ApplyReply({ id = "r-src", ok = true, text = "Src reply." })
    local srcOk = (eSrc.thoughts == nil) and (eSrc.thoughtsOpen == nil) and (eSrc.sources and #eSrc.sources == 1)

    -- retention = "minimal": clears both thoughts & sources.
    ns.Core:SetRetentionMode("minimal")
    local eMin = { id = "r-min", question = "q", t = EPOCH, status = "pending", sources = { "Bank" }, thoughts = { "t1" }, thoughtsOpen = true }
    ns.Chats:AddMessage(ns.Chats:Current(), eMin)
    ns.Core:ApplyReply({ id = "r-min", ok = true, text = "Min reply." })
    local minOk = (eMin.thoughts == nil) and (eMin.thoughtsOpen == nil) and (eMin.sources == nil)

    -- thoughts = false: stops collecting new thoughts and hides tDrawer on existing cards (reply moves to y=-10).
    ns.Core:SetRetentionMode("all")
    ns.Core:SetThoughtsEnabled(false)
    local eOff = { id = "r-off", question = "q", t = EPOCH, status = "pending", pseq = 0 }
    ns.Chats:AddMessage(ns.Chats:Current(), eOff)
    ns.Core:ApplyControl({ kind = "progress", id = "r-off", pseq = 1, cue = "thinking", thought = "Should drop" })
    ns.Window:RefreshConversation()
    local offOk = (eOff.thoughts == nil) and (not bOpen.tDrawer:IsShown()) and (not bOpen.tDrawerText:IsShown()) and (TOP(bOpen.text) == 10)

    RESULT = table.concat({ tostring(openOk), tostring(closedOk), tostring(streamOk), tostring(srcOk), tostring(minOk), tostring(offOk) }, "|")
  `, { SAVED_DB: serialized }, UI_FILES, LUA_PRELUDE);
  assert.equal(reloaded, 'true|true|true|true|true|true', reloaded);
});

test('Cancelled turns (with and without partial text) and combat toggle with zero taint (#77)', () => {
  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = { thoughts = true }, retention = "all" }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window.scroll:SetWidth(520)
    local chat = ns.Chats:Current()
    local cPart = {
      id = "cp1", question = "Stop mid?", t = EPOCH, status = "cancelled",
      answer = "Partial answer.", cancelFooter = "Stopped mid-thought.",
      sources = { "Bank" }, thoughts = { "First thought", "Second thought" },
    }
    local cNoPart = {
      id = "cp2", question = "Stop early?", t = EPOCH, status = "cancelled",
      answer = "Stopped before finishing.", thoughts = { "Early thought" },
    }
    local cEmpty = {
      id = "cp3", question = "Stop plain?", t = EPOCH, status = "cancelled",
      answer = "Stopped before finishing.",
    }
    ns.Chats:AddMessage(chat, cPart)
    ns.Chats:AddMessage(chat, cNoPart)
    ns.Chats:AddMessage(chat, cEmpty)
    ns.Window:RefreshConversation()

    local b1, b2, b3 = ns.Window.bubbles[2], ns.Window.bubbles[4], ns.Window.bubbles[6]
    b1.tDrawer:Click()
    local tTop1, tBot1 = TOP(b1.tDrawer), TOP(b1.tDrawer) + b1.tDrawer:GetHeight()
    local ttTop1, ttBot1 = TOP(b1.tDrawerText), TOP(b1.tDrawerText) + b1.tDrawerText:GetStringHeight()
    local txTop1, txBot1 = TOP(b1.text), TOP(b1.text) + b1.text:GetStringHeight()
    local cnTop1, cnBot1 = TOP(b1.cancelNote), TOP(b1.cancelNote) + b1.cancelNote:GetStringHeight()
    local dTop1, dBot1 = TOP(b1.drawer), TOP(b1.drawer) + b1.drawer:GetHeight()
    local partialOrder = (tTop1 == 10) and (tBot1 <= ttTop1) and (ttBot1 + 6 == txTop1)
      and (txBot1 < cnTop1) and (cnBot1 < dTop1) and (dBot1 <= b1.box:GetHeight())

    b2.tDrawer:Click()
    local noPartialOrder = b2.tDrawer:IsShown() and b2.tDrawerText:IsShown()
      and (TOP(b2.tDrawer) == 10) and (TOP(b2.tDrawerText) + b2.tDrawerText:GetStringHeight() + 6 == TOP(b2.text))
    local emptyHidden = not b3.tDrawer:IsShown()

    -- Combat toggle with expanded tDrawer: zero Secure* templates, zero protected calls, drawer stays expanded above reply.
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    local afterCombat = b1.tDrawer:IsShown() and b1.tDrawerText:IsShown()
      and (TOP(b1.tDrawer) == 10) and (TOP(b1.tDrawerText) + b1.tDrawerText:GetStringHeight() + 6 == TOP(b1.text))
      and (#SECURE_TEMPLATES == 0 and PROTECTED_CALLS == 0)

    RESULT = table.concat({ tostring(partialOrder), tostring(noPartialOrder), tostring(emptyHidden), tostring(afterCombat) }, "|")
  `, {}, UI_FILES, LUA_PRELUDE);
  assert.equal(out, 'true|true|true|true', out);
});

test('Thought text escapes | markup, flattens newlines, and preserves literal % (#77)', () => {
  const nasty = '|cffff0000red|r |Hitem:19019|h[TF]|h\n- injected 100% %s %d';
  // Confirm our detector would fail if escaping/flattening were absent.
  assert.equal(hasUnsafeThoughtMarkup(`- ${nasty}`, 1), true, 'detector must catch unescaped pipe markup and injected newline bullets');

  const out = runLua(`
    ns.db = { ui = { theme = "blizzard" }, prefs = { thoughts = true }, retention = "all" }
    ns.Personas:Set("fizzi")
    ns.Chats:Init()
    ns.Window:Show()
    ns.Window.scroll:SetWidth(520)
    local chat = ns.Chats:Current()
    local pend = { id = "esc-p", question = "q?", t = EPOCH, status = "pending", cue = "thinking", thought = NASTY }
    local done = { id = "esc-d", question = "q?", t = EPOCH, status = "done", answer = "Safe.", thoughts = { NASTY, "Second clean thought." }, thoughtsOpen = true }
    ns.Chats:AddMessage(chat, pend)
    ns.Chats:AddMessage(chat, done)
    ns.Window:RefreshConversation()
    RESULT = ns.Window.bubbles[2].whisper:GetText() .. "\\001" .. ns.Window.bubbles[4].tDrawerText:GetText()
  `, { NASTY: nasty }, UI_FILES, LUA_PRELUDE);

  const [whisperText, drawerText] = out.split('\x01');
  assert.equal(whisperText, '||cffff0000red||r ||Hitem:19019||h[TF]||h - injected 100% %s %d');
  assert.equal(drawerText, '- ||cffff0000red||r ||Hitem:19019||h[TF]||h - injected 100% %s %d\n- Second clean thought.');
  assert.equal(hasUnsafeThoughtMarkup(drawerText, 2), false);
});
