// Rizzik's Effort Look, the Cartel Poker Hand (#153; design in #129 section 1):
// one playing card per level on crimson velvet, face up as far as the picked
// level, and a puck that goes from DEALER to ALL-IN past the default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_SRC } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { runUiLua } from './wow-ui-harness.js';

const levels = (n, d) => {
  const lv = Array.from({ length: n }, (_, i) => `{ id = "l${i + 1}", name = "Level ${i + 1}" }`);
  return `{ model = "m",${d ? ` default = "l${d}",` : ''} levels = { ${lv.join(', ')} } }`;
};

const OPEN = (spec = levels(5, 2), theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  -- The mock takes vertex offsets and forgets them. They are how a turned
  -- picture reaches the game, so every texture keeps its own here.
  local create = CreateFrame
  CreateFrame = function(...)
    local f = create(...)
    local make = f.CreateTexture
    rawset(f, "CreateTexture", function(self, ...)
      local t = make(self, ...)
      rawset(t, "SetVertexOffset", function(tex, v, x, y)
        local o = rawget(tex, "offsets") or {}
        rawset(tex, "offsets", o)
        o[v] = { x, y }
      end)
      return t
    end)
    return f
  end
  ns.Personas:Set("rizzik")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local LOOK = E.looks.cartel_poker_hand
  -- The shown textures of a canvas, left to right. With a texture key of the
  -- look, only those cut from that picture at that place.
  local function drawn(canvas, key)
    local def = key and LOOK.textures[key]
    local path, crop = def, nil
    if type(def) == "table" then path, crop = def[1], def end
    local out = {}
    for _, t in ipairs(TEXTURES) do
      if t.shown and t.parent and t.parent.parent == canvas.root and (not key or t.texture == path) then
        local c = t.texCoords
        if not crop or (c and c[1] == crop[2] and c[2] == crop[3] and c[3] == crop[4] and c[4] == crop[5]) then
          out[#out + 1] = t
        end
      end
    end
    table.sort(out, function(a, b) return (a.points[1] and a.points[1].x or 0) < (b.points[1] and b.points[1].x or 0) end)
    return out
  end
  local P = "cartel_poker_hand_"
  local RANKS = { "10", "j", "q", "k", "a" }
  -- The cards of the panel left to right: "10" face up, "10!" face up and red hot, "#" face down.
  local function hand()
    local found = {}
    local function take(key, label)
      for _, t in ipairs(drawn(E.artCanvas, key)) do
        local v = t.vertexColor
        -- A card's shadow is its back in black.
        if v[1] + v[2] + v[3] > 0 then found[#found + 1] = { x = t.points[1].x, label = label, t = t } end
      end
    end
    take(P .. "card_back", "#")
    for _, r in ipairs(RANKS) do
      take(P .. "face_" .. r, r:upper())
      take(P .. "hot_" .. r, r:upper() .. "!")
    end
    table.sort(found, function(a, b) return a.x < b.x end)
    local out = {}
    for i, f in ipairs(found) do out[i] = f.label end
    return table.concat(out, " "), found
  end
  local function puck()
    local dealer, allin = #drawn(E.artCanvas, P .. "dealer"), #drawn(E.artCanvas, P .. "allin")
    if dealer == 1 and allin == 0 then return "DEALER" end
    if allin == 1 and dealer == 0 then return "ALL-IN" end
    return "neither or both: " .. dealer .. "/" .. allin
  end
  -- Picks a level (if given) and draws it once the change has settled.
  local function settle(i)
    if i then E:PickLevel(i) end
    NOW = NOW + 5
    E:Refresh()
  end
  -- One frame of the open panel, dt seconds later.
  local function frame(dt)
    NOW = NOW + dt
    local tick = E.panel:GetScript("OnUpdate")
    if tick then tick(E.panel, dt) end
  end
`;

// Runs named checks in one Lua state and reports the ones that are not true.
function check(body, opts = {}) {
  const out = runUiLua(`
    local bad = {}
    local function ok(name, v) if not v then bad[#bad + 1] = name end end
    local function same(name, got, want) ok(name .. ": " .. tostring(got) .. " (want " .. want .. ")", got == want) end
    ${body}
    RESULT = table.concat(bad, "; ")
  `, opts);
  assert.equal(out, '', `failed checks: ${out}`);
}

test('Rizzik has the Cartel Poker Hand: one card per level, face up as far as the picked level', () => {
  check(`
    ${OPEN()}
    E:Open()
    ok("Rizzik's own look", E:CurrentLookId() == "cartel_poker_hand" and E.panel.artBox:IsShown())
    settle(1)
    same("five levels, first", hand(), "10 # # # #")
    settle(2)
    same("five levels, default", hand(), "10 J # # #")
    settle(5)
    same("five levels, top", hand(), "10 J Q! K! A!")
    ns.Live:SetEffort(${levels(4, 2)})
    settle(3)
    same("four levels", hand(), "10 J K! #")
    ns.Live:SetEffort(${levels(3, 2)})
    settle(3)
    same("three levels", hand(), "J Q A!")
    ns.Live:SetEffort(${levels(5)})
    settle(3)
    same("unknown default", hand(), "10 J Q # #")
    settle(0)
    same("Automatic shows the whole hand", hand(), "10 J Q K A")
  `);
});

test('the puck turns from DEALER to ALL-IN exactly past the default, never when the default is unknown', () => {
  for (const n of [3, 4, 5]) {
    for (let d = 1; d <= n; d++) {
      check(`
        ${OPEN(levels(n, d))}
        E:Open()
        for L = 0, ${n} do
          settle(L)
          same("level " .. L, puck(), L > ${d} and "ALL-IN" or "DEALER")
        end
      `);
    }
    check(`
      ${OPEN(levels(n))}
      E:Open()
      for L = 0, ${n} do
        settle(L)
        same("unknown default, level " .. L, puck(), "DEALER")
      end
    `);
  }
});

// What shows strain: red hot cards, the light round them, the puck's light,
// embers and haze. Summed over moments of the flicker and the shudder.
const STRAIN = `
  local function lightOf(r, g, b)
    local sum = 0
    for _, t in ipairs(drawn(E.artCanvas)) do
      local v = t.vertexColor
      if (t.texture or ""):find("glow.tga", 1, true) and v and math.abs(v[1] - r / 255) < 0.002
        and math.abs(v[2] - g / 255) < 0.002 and math.abs(v[3] - b / 255) < 0.002 then
        sum = sum + v[4]
      end
    end
    return sum
  end
  local function smoke()
    local n = 0
    for _, t in ipairs(drawn(E.artCanvas)) do
      if (t.texture or ""):find("ToonSmoke16", 1, true) then n = n + 1 end
    end
    return n
  end
  local function strain()
    -- The puck's light is taken at its brightest: its flicker dips deeper with strain.
    local sum = { hot = 0, aura = 0, puck = 0, embers = 0, haze = 0 }
    for k = 0, 39 do
      NOW = 1000 + k * 0.173
      E:Refresh()
      local _, cards = hand()
      for _, card in ipairs(cards) do
        if card.label:sub(-1) == "!" then sum.hot = sum.hot + 1 end
      end
      sum.aura = sum.aura + lightOf(255, 38, 16)
      sum.puck = math.max(sum.puck, lightOf(255, 36, 20))
      sum.embers = sum.embers + lightOf(255, 122, 32)
      sum.haze = sum.haze + smoke()
    end
    return sum
  end
  -- Where every card is, at three moments: a shuddering card moves between them.
  local function seats()
    local out = {}
    for _, at in ipairs({ 1000, 1000.37, 1001.9 }) do
      NOW = at
      E:Refresh()
      local _, cards = hand()
      local line = {}
      for i, card in ipairs(cards) do
        local t = card.t
        local o = t.offsets and t.offsets[1] or { 0, 0 }
        line[i] = string.format("%.3f %.3f %.3f %.3f", t.points[1].x, t.points[1].y, o[1], o[2])
      end
      out[#out + 1] = table.concat(line, " | ")
    end
    return out
  end
`;

test('past the default the hand is more strained at every step', () => {
  for (const [n, d] of [[3, 1], [4, 1], [5, 1], [5, 2], [5, 3]]) {
    check(`
      ${OPEN(levels(n, d))}
      ${STRAIN}
      E:Open()
      settle(${d})
      local before = strain()
      ok("none at the default", before.hot == 0 and before.aura == 0 and before.embers == 0 and before.haze == 0)
      local still = seats()
      ok("the cards lie still at the default", still[1] == still[2] and still[2] == still[3])
      for L = ${d} + 1, ${n} do
        settle(L)
        local now = strain()
        for _, key in ipairs({ "hot", "aura", "puck", "embers" }) do
          ok(key .. " grows at level " .. L .. ": " .. before[key] .. " -> " .. now[key], now[key] > before[key])
        end
        local moved = seats()
        ok("the cards shudder at level " .. L, moved[1] ~= moved[2] or moved[2] ~= moved[3])
        before = now
      end
      ok("haze at the top", before.haze > 0)
    `);
  }
});

test('there is no strain when the default is unknown', () => {
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    for L = 0, 5 do
      settle(L)
      local s = strain()
      ok("level " .. L, s.hot == 0 and s.aura == 0 and s.puck == 0 and s.embers == 0 and s.haze == 0)
      local still = seats()
      ok("the cards lie still at level " .. L, still[1] == still[2] and still[2] == still[3])
    end
  `);
});

test('picking turns the new cards up one after the other and the released ones down together', () => {
  check(`
    ${OPEN()}
    local FULL = 42 -- a card's picture, lying flat
    local function widths()
      local _, cards = hand()
      local out = {}
      for i, card in ipairs(cards) do out[i] = card.t.w end
      return out
    end
    local function flat(w) return math.abs(w - FULL) < 0.001 end
    E:Open()
    settle(2)
    E:PickLevel(4)
    frame(0.1)
    local w = widths()
    same("at first the backs still show", hand(), "10 J # # #")
    ok("the third card is turning first: " .. w[3] .. " " .. w[4], w[3] < w[4] and w[4] < FULL - 1)
    ok("the others lie flat", flat(w[1]) and flat(w[2]) and flat(w[5]))
    frame(0.1)
    same("the third card has come up", hand(), "10 J Q! # #")
    frame(1)
    same("all up", hand(), "10 J Q! K! #")
    for i, width in ipairs(widths()) do ok("card " .. i .. " lies flat again: " .. width, flat(width)) end

    E:PickLevel(1)
    frame(0.1)
    same("turning down, faces still show", hand(), "10 J Q K #")
    w = widths()
    ok("together: " .. table.concat(w, " "), math.abs(w[2] - w[3]) < 0.001 and math.abs(w[3] - w[4]) < 0.001
      and w[2] < FULL - 1 and flat(w[5]))
    frame(0.1)
    same("backs", hand(), "10 # # # #")
    frame(1)

    -- Automatic has no level of its own only while the default is unknown.
    ns.Live:SetEffort(${levels(5)})
    settle(0)
    same("Automatic", hand(), "10 J Q K A")
    E:PickLevel(2)
    frame(0.1)
    w = widths()
    ok("after Automatic the released cards turn down too: " .. table.concat(w, " "),
      w[3] < FULL - 1 and w[5] < FULL - 1 and flat(w[2]))
  `);
});

test('with motion off a picked hand is drawn settled', () => {
  check(`
    ${OPEN()}
    E.MotionOn = function() return false end
    E:Open()
    settle(1)
    E:PickLevel(4)
    same("already up", hand(), "10 J Q! K! #")
    local _, cards = hand()
    for i, card in ipairs(cards) do ok("card " .. i .. " is flat", math.abs(card.t.w - 42) < 0.001) end
  `);
});

// Every shown texture of the panel as the game holds it.
const SNAPSHOT = `
  local function snapshot()
    NOW = 2000
    E:Refresh()
    local out = {}
    for _, t in ipairs(drawn(E.artCanvas)) do
      local o, v = t.offsets or {}, t.vertexColor or {}
      local line = { t.texture or "", table.concat(t.texCoords or {}, " "),
        string.format("%.4f %.4f %.4f %.4f", t.w or 0, t.h or 0, t.points[1].x, t.points[1].y),
        string.format("%.4f %.4f %.4f %.4f", v[1] or 1, v[2] or 1, v[3] or 1, v[4] or 1) }
      for k = 1, 4 do
        local p = o[k] or { 0, 0 }
        line[#line + 1] = string.format("%.4f %.4f", p[1] + 0, p[2] + 0)
      end
      out[#out + 1] = (table.concat(line, ";"):gsub("%-0%.0000", "0.0000"))
    end
    table.sort(out)
    return table.concat(out, "#")
  end
`;

test('turned and squeezed cards leave nothing behind on the textures the next hand reuses', () => {
  const run = (history) => runUiLua(`
    ${OPEN()}
    ${SNAPSHOT}
    E:Open()
    ${history}
    settle(2)
    RESULT = snapshot()
  `);
  const fresh = run('');
  assert.ok(fresh.includes('cartel_poker_hand_card_face'));
  const reused = run(`
    for _, L in ipairs({ 5, 1, 4, 0, 3 }) do
      E.hovered = L
      E:PickLevel(L)
      for _ = 1, 6 do frame(0.08) end
    end
    ns.Live:SetEffort(${levels(3, 2)})
    settle(3)
    ns.Live:SetEffort(${levels(5, 2)})
    E.hovered = nil
  `);
  assert.deepEqual(reused.split('#'), fresh.split('#'));
});

test('the button fans a king and an ace with the shared gold pips, and runs hot past the default', () => {
  check(`
    ${OPEN()}
    local own, args = ns.EffortDraw.Pips
    ns.EffortDraw.Pips = function(c, slot, L, n, d, pips)
      args = { L, n, d, pips }
      return own(c, slot, L, n, d, pips)
    end
    local function count(key) return #drawn(E.btnCanvas, P .. key) end
    E:Open()
    for L = 1, 5 do
      settle(L)
      if L > 2 then
        ok("two red hot cards at " .. L, count("mini_hot") == 2 and count("mini_gold") == 0 and count("mini_red") == 0)
      else
        ok("king and ace at " .. L, count("mini_gold") == 1 and count("mini_red") == 1 and count("mini_hot") == 0)
      end
      ok("shared pips at " .. L, args[1] == L and args[2] == 5 and args[3] == 2 and args[4] == nil)
    end
    ns.Live:SetEffort(${levels(5)})
    settle(0)
    ok("king and ace on Automatic", count("mini_gold") == 1 and count("mini_red") == 1 and count("mini_hot") == 0)
    ok("shared pips on Automatic", args[1] == 0 and args[4] == nil)
  `);
});

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      local function looks(where)
        settle()
        same(where .. " panel", hand(), "10 J Q! K! A!")
        same(where .. " puck", puck(), "ALL-IN")
        ok(where .. " button", E.btn:IsShown() and #drawn(E.btnCanvas, P .. "mini_hot") == 2)
      end
      ok("${mode} mode", ns.Theme.mode == "${mode}")
      looks("Companion Window")
      E:Close()
      ns.Window:Collapse()
      ok("collapsed", ns.Window:IsCollapsed())
      E:Open()
      looks("Compact HUD")
    `, { daylight: mode === 'daylight' });
  }
});

test('nothing is redrawn while the panel is closed and the button is at rest, even at the top level', () => {
  check(`
    ${OPEN()}
    E:Open()
    E:PickLevel(5)
    ok("the open panel animates", E.panel:GetScript("OnUpdate") ~= nil)
    E:Close()
    NOW = NOW + 5
    local tick = E.btn:GetScript("OnUpdate")
    if tick then tick(E.btn, 5) end
    ok("panel stops", E.panel:GetScript("OnUpdate") == nil)
    ok("button rests", E.btn:GetScript("OnUpdate") == nil)
  `);
});

test('any missing game picture brings back the plain bar and list', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game = "Interface\\\\AddOns\\\\", {}
    for _, val in pairs(LOOK.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("it uses game art", #game > 0)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, #drawn(E.btnCanvas, P .. "card_back") == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
  `);
});

// A texel of a generated picture, `x` and `y` in units from the middle of a
// cell that covers `uw` x `uh` units.
const texel = (asset, cols, rows, col, row, uw, uh, x, y) => {
  const u = (col + 0.5 + x / uw) / cols, v = (row + 0.5 + y / uh) / rows;
  return asset.fn(u * 2 - 1, v * 2 - 1);
};
const near = (got, hex) => got[3] > 0.9 && [1, 3, 5].every((i, k) => Math.abs(got[k] - parseInt(hex.slice(i, i + 2), 16)) < 12);

test('the words on the puck and the ranks on the cards are drawn into our own pictures', async () => {
  const assets = await lookAssets();
  // The letters' band of the puck: 34 x 5 units round the middle of 50 x 50.
  const ink = (col, hex) => {
    let n = 0;
    for (let x = -17; x <= 17; x += 0.5) {
      for (let y = -2; y <= 3; y += 0.5) if (near(texel(assets.cartel_poker_hand_dealer_puck, 2, 1, col, 0, 50, 50, x, y), hex)) n++;
    }
    return n;
  };
  assert.ok(ink(0, '#2c1606') > 80, `DEALER in dark ink: ${ink(0, '#2c1606')}`);
  assert.ok(ink(1, '#fff6e0') > 80, `ALL-IN in light ink: ${ink(1, '#fff6e0')}`);
  assert.equal(ink(1, '#2c1606'), 0);

  // The top left corner of each face, where its rank is.
  const corner = (col, row) => {
    const out = [];
    for (let y = -24; y <= -13; y += 0.5) {
      for (let x = -17; x <= -5; x += 0.5) out.push(texel(assets.cartel_poker_hand_card_face, 8, 2, col, row, 42, 58, x, y)[1] < 150 ? 1 : 0);
    }
    return out.join('');
  };
  for (const row of [0, 1]) {
    const ranks = [0, 1, 2, 3, 4].map((col) => corner(col, row));
    assert.ok(ranks.every((r) => r.includes('1')), 'every face has a rank');
    assert.equal(new Set(ranks).size, 5, 'the five ranks differ');
  }
});

test('its own pictures are the generator output and are installed by the packaged app', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = {};
  for (const [name, spec] of Object.entries(await lookAssets())) {
    if (name.startsWith('cartel_poker_hand_')) want[`assets/effort/${name}.tga`] = encodeTga32(spec.w, spec.h, spec.fn);
  }
  assert.deepEqual(Object.keys(want).map((rel) => rel.replace('assets/effort/cartel_poker_hand_', '')).sort(),
    ['card_back.tga', 'card_face.tga', 'dealer_puck.tga']);
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.cartel_poker_hand.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  // The soft edged line of the table is cut from the shared glow.
  assert.deepEqual([...new Set(Object.values(named))].sort(), [...Object.keys(want), 'assets/effort/glow.tga'].sort());
  for (const [rel, bytes] of Object.entries(want)) {
    assert.ok(files[rel], `${rel} is packaged`);
    assert.ok(files[rel].equals(bytes), `${rel} matches its generator`);
  }
});
