// Sylvara's Effort Look, Sentinel Moonglaive and Lunar Phases (#154, design in
// #131 section 1): its own pictures, the moons, the eclipse past the default, the
// spinning glaive, rest and fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { inflateSync } from 'node:zlib';
import { ADDON_SRC, wowPaths } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { writeAddonFiles } from '../src/install.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { PERSONAS } from '../src/context/personas.js';
import { runUiLua } from './wow-ui-harness.js';

const OWN = path.join(ADDON_SRC, 'assets', 'effort');
const LOOK = 'sentinel_moonglaive';

test('the glaive, its glow and the moon shadows are what their script makes', async () => {
  const mine = Object.entries(await lookAssets()).filter(([name]) => name.startsWith(`${LOOK}_`));
  const names = mine.map(([name]) => name.slice(LOOK.length + 1));
  for (const want of ['huntress_glaive', 'huntress_glaive_glow', 'moon_shadows']) assert.ok(names.includes(want), want);
  for (const [name, spec] of mine) {
    const committed = fs.readFileSync(path.join(OWN, `${name}.tga`));
    assert.ok(committed.equals(encodeTga32(spec.w, spec.h, spec.fn)), `${name}.tga matches its generator`);
  }
});

const levels = (n, d) => {
  const lv = Array.from({ length: n }, (_, i) => `{ id = "l${i + 1}", name = "Level ${i + 1}" }`);
  return `{ model = "m",${d ? ` default = "l${d}",` : ''} levels = { ${lv.join(', ')} } }`;
};

const OPEN = (spec = levels(5, 2), theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  ns.Personas:Set("sylvara")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local P = "sentinel_moonglaive_"
  local MOON = "UI_NIGHTELF\\\\moon"
  -- Shown textures of a canvas, optionally only those of one picture.
  local function drawn(canvas, picture)
    local out = {}
    for _, t in ipairs(TEXTURES) do
      if t.shown and t.parent and t.parent.parent == canvas.root
        and (picture == nil or (t.texture or ""):find(picture, 1, true)) then
        out[#out + 1] = t
      end
    end
    return out
  end
  -- How strongly a texture shows.
  local function alpha(t) return (t.alpha or 1) * (t.vertexColor and t.vertexColor[4] or 1) end
  local function at(t) return t.points[1].x, -t.points[1].y end
  -- The cell of a 4 x 4 shadow sheet a texture shows, counted from 0.
  local function cell(t)
    local tc = t.texCoords
    return math.floor((tc[3] + tc[4]) * 2) * 4 + math.floor((tc[1] + tc[2]) * 2)
  end
  -- The moons of a canvas, left to right: { x, y, size, shadow = cell or nil }.
  local function moons(canvas)
    local out, seen = {}, {}
    for _, t in ipairs(drawn(canvas, MOON)) do
      local x, y = at(t)
      local key = math.floor(x + 0.5)
      if not seen[key] then
        seen[key] = { x = x, y = y, size = t.w }
        out[#out + 1] = seen[key]
      end
    end
    table.sort(out, function(a, b) return a.x < b.x end)
    for _, t in ipairs(drawn(canvas, P .. "moon_shadows")) do
      local x = at(t)
      for _, m in ipairs(out) do
        if math.abs(m.x - x) < 1.5 then m.shadow = cell(t) end
      end
    end
    return out
  end
  -- Picks a level and draws it once the pick has settled.
  local function settle(i)
    E:PickLevel(i)
    NOW = NOW + 5
    E:Refresh()
  end
`;

// Runs named checks in one Lua state and reports the ones that are not true.
function check(body, opts = {}) {
  const out = runUiLua(`
    local bad = {}
    local function ok(name, v) if not v then bad[#bad + 1] = name end end
    ${body}
    RESULT = table.concat(bad, "; ")
  `, opts);
  assert.equal(out, '', `failed checks: ${out}`);
}

test('both registries give Sylvara the Sentinel Moonglaive', () => {
  assert.equal(PERSONAS.sylvara.effortLook, LOOK);
  check(`
    ${OPEN()}
    E:Open()
    ok("Sylvara's own look", E:CurrentLookId() == "${LOOK}" and E.panel.artBox:IsShown())
  `);
});

// Columns from #131 section 1.1: one row at y 50, the glaive at (270, 50).
test('3, 4 and 5 levels stand as a row of moons with their names under them, beside the glaive', () => {
  check(`
    ${OPEN()}
    local X0, GAP = { [3] = 44, [4] = 35, [5] = 28 }, { [3] = 70, [4] = 54, [5] = 44 }
    E:Open()
    for _, case in ipairs({ { 3, 1, ${levels(3, 1)} }, { 4, 2, ${levels(4, 2)} }, { 5, 4, ${levels(5, 4)} } }) do
      local n = case[1]
      ns.Live:SetEffort(case[3])
      for i = 0, n do
        settle(i)
        local where = n .. " levels, level " .. i .. ": "
        local m = moons(E.artCanvas)
        ok(where .. "moons: " .. #m, #m == n)
        for k, moon in ipairs(m) do
          local x = X0[n] + (k - 1) * GAP[n]
          -- A strained moon shakes a little (at most 2.4 units).
          ok(where .. "moon " .. k .. " at " .. moon.x .. ", " .. moon.y, math.abs(moon.x - x) < 2.5 and math.abs(moon.y - 50) < 2.5)
          local name = E.panel.artBox.hits[k].nameFS
          ok(where .. "name under moon " .. k, math.abs(name.points[1].x - x) < 0.01)
          -- As wide as in the other looks, so that "Medium" isn't cut at large text
          -- sizes, and still left of the glaive and inside the picture.
          ok(where .. "name box " .. k .. ": " .. name:GetWidth(), name:GetWidth() == GAP[n] + 12
            and x - name:GetWidth() / 2 >= 0 and x + name:GetWidth() / 2 <= 270 - 68 / 2)
        end
        local glaive = drawn(E.artCanvas, P .. "huntress_glaive.tga")
        ok(where .. "glaive and its shadow", #glaive >= 2)
        local gx, gy = at(glaive[#glaive])
        ok(where .. "glaive at the right: " .. gx, math.abs(gx - 270) < 4.5 and math.abs(gy - 50) < 4.5 and glaive[1].w == 68)
      end
    end
  `);
});

// The sheet's first cells: 0.14, 0.16, 0.18, 0.36, 0.44, 0.54, 0.56, 0.74, 0.78 lit.
test('the moons wax from a crescent to full, and the picked one is the biggest with a halo', () => {
  check(`
    local CELL = { [3] = { 2, 5 }, [4] = { 1, 4, 7 }, [5] = { 0, 3, 6, 8 } }
    ${OPEN()}
    E:Open()
    for n, spec in pairs({ [3] = ${levels(3, 3)}, [4] = ${levels(4, 4)}, [5] = ${levels(5, 5)} }) do
      ns.Live:SetEffort(spec)
      settle(2)
      local m = moons(E.artCanvas)
      for k = 1, n do
        ok(n .. " levels, phase of moon " .. k .. ": " .. tostring(m[k].shadow), m[k].shadow == CELL[n][k])
        ok(n .. " levels, size of moon " .. k, k == 2 and m[k].size > m[1].size or k ~= 2 and m[k].size == m[1].size)
      end
      local function halo()
        local out = {}
        for _, t in ipairs(drawn(E.artCanvas, P .. "strokes")) do
          if t.w > m[2].size * 1.2 and t.texCoords[3] < 0.4 and t.texCoords[2] <= 0.76 then
            out[#out + 1] = (at(t))
          end
        end
        return table.concat(out, ",")
      end
      ok(n .. " levels, one halo on the picked moon: " .. halo(), math.abs((tonumber(halo()) or 0) - m[2].x) < 0.5)
    end
  `);
});

// ---- The eclipse (#131 section 1.3) -----------------------------------------

// The sheet's cells 9..15 are the umbra, from the middle of the moon (9, totality)
// to far off it (15). Cells 0..8 are the waxing phases.
const STRAIN = `
  -- What shows the sky breaking on the panel, for the moon of level i.
  local function strain(i)
    local m = moons(E.artCanvas)[i]
    local comets = 0
    for _, t in ipairs(drawn(E.artCanvas, P .. "strokes")) do
      if t.texCoords[1] > 0.75 and t.texCoords[3] < 0.4 then comets = comets + 1 end
    end
    return {
      -- How far the umbra has come over the moon: 0 none, 7 totality.
      cover = (m.shadow and m.shadow >= 9) and 16 - m.shadow or 0,
      comets = comets,
    }
  end
`;

test('past the default the eclipse deepens at every step and shooting stars gather', () => {
  for (const d of [1, 2, 3, 4]) {
    check(`
      ${OPEN(levels(5, d))}
      ${STRAIN}
      E:Open()
      for i = 1, ${d} do
        settle(i)
        local s = strain(i)
        ok("whole sky at " .. i, s.cover == 0 and s.comets == 0)
      end
      local before = { cover = 0, comets = 0 }
      for i = ${d} + 1, 5 do
        settle(i)
        local s = strain(i)
        ok("deeper at " .. i .. ": " .. s.cover, s.cover > before.cover)
        ok("no fewer stars at " .. i .. ": " .. s.comets, s.comets >= 1 and s.comets >= before.comets)
        before = s
      end
      -- With one level past the default the strain is 0.8, short of totality.
      ok("the top: " .. before.cover, before.cover == (${d} == 4 and 5 or 7) and before.comets == (${d} == 4 and 3 or 5))
    `);
  }
  // Unknown default: no strain anywhere.
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    for i = 0, 5 do
      settle(i)
      for k = 1, 5 do
        local s = strain(k)
        ok("whole sky at " .. i, s.cover == 0 and s.comets == 0)
      end
      ok("no corona at " .. i, #drawn(E.artCanvas, "Artifacts\\\\Artifacts") == 0)
    end
  `);
});

// #154: the three stages past the default can be told apart on the button too.
test('the button shows the moon phase, and each eclipse stage differs at a glance', () => {
  check(`
    ${OPEN()}
    E:Open()
    local function button()
      local out = { umbra = "none", phase = "none", corona = 0, flare = 0 }
      for _, t in ipairs(drawn(E.btnCanvas, P .. "moon_shadows")) do
        if cell(t) >= 9 then out.umbra = cell(t) else out.phase = cell(t) end
      end
      for _, t in ipairs(drawn(E.btnCanvas, "Artifacts\\\\Artifacts")) do out.corona = out.corona + alpha(t) end
      for _, t in ipairs(drawn(E.btnCanvas, "Cooldown\\\\star4")) do out.flare = t.w end
      return out
    end
    settle(1)
    local low = button()
    ok("a crescent below the default: " .. low.phase, low.phase == 0 and low.umbra == "none")
    settle(2)
    local prime = button()
    ok("waxed at the default: " .. prime.phase, prime.phase == 3 and prime.umbra == "none" and prime.corona == 0 and prime.flare == 0)
    settle(3)
    local partial = button()
    ok("partial: a bite at the edge " .. partial.umbra, partial.umbra == 15 and partial.corona == 0 and partial.flare == 0)
    settle(4)
    local deep = button()
    ok("deep: half over, with corona and diamond ring " .. deep.umbra, deep.umbra == 12 and deep.corona > 0 and deep.flare > 0)
    settle(5)
    local total = button()
    ok("totality: covered " .. total.umbra, total.umbra == 9)
    ok("totality: a far brighter corona", total.corona > 2 * deep.corona)
    ok("totality: a larger flare " .. total.flare, total.flare > deep.flare * 1.4)
    ok("no halo or ripple on the button", #drawn(E.btnCanvas, P .. "strokes") == 1)
  `);
});

test('a mote circles the button only while a question is pending, and a hovered moon gets a halo', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(2)
    -- Rings are the top row of the strokes sheet, left of the comet's tail.
    local function rings()
      local n = 0
      for _, t in ipairs(drawn(E.artCanvas, P .. "strokes")) do
        if t.texCoords[3] < 0.4 and t.texCoords[2] < 0.76 then n = n + 1 end
      end
      return n
    end
    local still, calm = #drawn(E.btnCanvas), rings()
    E.hovered = 4
    E:Refresh()
    ok("one halo more under the cursor: " .. rings(), rings() == calm + 1)
    E.hovered = nil
    ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })
    E:Refresh()
    ok("the mote: " .. #drawn(E.btnCanvas) - still, #drawn(E.btnCanvas) == still + 2)
    ns.Core:ApplyReply({ id = "q", ok = true, text = "Done." })
    NOW = NOW + 0.2
    ns.Window.frame.effortBtn:GetScript("OnUpdate")(ns.Window.frame.effortBtn, 0.2)
    ok("the answer flashes", #drawn(E.btnCanvas, "Cooldown\\\\star4") == 1)
    NOW = NOW + 2
    ns.Window.frame.effortBtn:GetScript("OnUpdate")(ns.Window.frame.effortBtn, 2)
    ok("and the button rests again", #drawn(E.btnCanvas) == still and E.btn:GetScript("OnUpdate") == nil)
  `);
});

// ---- The glaive's clock ------------------------------------------------------

// The harness ignores vertex offsets; keeping them shows how a picture is turned.
const TURNING = `
  local create = CreateFrame
  CreateFrame = function(...)
    local f = create(...)
    local make = f.CreateTexture
    rawset(f, "CreateTexture", function(self, ...)
      local t = make(self, ...)
      rawset(t, "offs", {})
      rawset(t, "SetVertexOffset", function(me, v, x, y) me.offs[v] = { x, y } end)
      return t
    end)
    return f
  end
`;

const GLAIVE = `
  -- The blades' turn in radians, read from where their first corner is pushed.
  local function turn()
    local t = drawn(E.artCanvas, P .. "huntress_glaive.tga")[1]
    local x, y = (t.offs[1] or { 0, 0 })[1], (t.offs[1] or { 0, 0 })[2]
    return math.atan((x + y) / t.w, (y - x) / t.w + 1) % (2 * math.pi)
  end
  local function moved(from) return (turn() - from) % (2 * math.pi) end
  local function run(seconds)
    NOW = NOW + seconds
    E.panel:GetScript("OnUpdate")(E.panel, seconds)
  end
  local function near(a, b) return math.abs(a - b) < 1e-6 end
`;

// Radians a second at each of five levels (#131 section 1.3): 0.22 + 5.98 * frac ^ 2.05.
const RATE = '{ 0.22, 0.22 + 5.98 * 0.25 ^ 2.05, 0.22 + 5.98 * 0.5 ^ 2.05, 0.22 + 5.98 * 0.75 ^ 2.05, 6.2 }';

test('the glaive spins faster level by level and while a question is pending', () => {
  check(`
    ${TURNING}
    ${OPEN()}
    ${GLAIVE}
    local RATE = ${RATE}
    E:Open()
    for i = 1, 5 do
      settle(i)
      local from = turn()
      run(0.1)
      ok("level " .. i .. " turns " .. moved(from), near(moved(from), RATE[i] * 0.1))
    end
    ns.Live:SetEffort(${levels(5)})
    settle(0)
    local from = turn()
    run(0.1)
    ok("Automatic: a gentle turn " .. moved(from), near(moved(from), (0.22 + 5.98 * 0.35 ^ 2.05) * 0.1))
    settle(5)
    ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })
    E:Refresh()
    from = turn()
    run(0.1)
    ok("thinking: faster", near(moved(from), 6.2 * 1.45 * 0.1))
  `);
});

test('a new level changes how fast the glaive spins, never where it is', () => {
  check(`
    ${TURNING}
    ${OPEN()}
    ${GLAIVE}
    local RATE = ${RATE}
    E:Open()
    settle(5)
    run(0.1)
    run(0.1)
    for _, i in ipairs({ 1, 4, 2, 5, 3 }) do
      local from = turn()
      NOW = NOW + 7
      E:PickLevel(i)
      ok("stays put when level " .. i .. " is picked: " .. moved(from), near(moved(from), 0))
      run(0.05)
      ok("then moves at its pace", near(moved(from), RATE[i] * 0.05))
    end
    local from = turn()
    E:Close()
    NOW = NOW + 60
    E:Open()
    ok("where it was left after closing", near(moved(from), 0))
  `);
});

test('with reduced motion the picture stands still: no spin and no shake', () => {
  check(`
    DaylightUI.API.MotionOn = function() return false end
    ${TURNING}
    ${OPEN(levels(5, 2), 'daylight')}
    ${GLAIVE}
    E:Open()
    ok("no frames", not E:MotionOn() and E.panel:GetScript("OnUpdate") == nil)
    local function picture()
      local out = {}
      for _, t in ipairs(drawn(E.artCanvas)) do
        local x, y = at(t)
        out[#out + 1] = string.format("%.3f,%.3f,%.3f", x, y, alpha(t))
      end
      table.sort(out)
      return table.concat(out, " ")
    end
    E:PickLevel(5)
    local first, from = picture(), turn()
    NOW = NOW + 3.7
    E:Refresh()
    ok("the same later", picture() == first and near(moved(from), 0))
    E:PickLevel(2)
    E:PickLevel(5)
    ok("the same after picking again", picture() == first and near(moved(from), 0))
    local x, y = at(drawn(E.artCanvas, P .. "huntress_glaive.tga")[2])
    ok("the glaive in its place: " .. x .. "," .. y, near(x, 270) and near(y, 50))
  `, { daylight: true });
});

// ---- The sightline, and no lightning ----------------------------------------

test('with reduced motion the button moon stands still while a question is pending, strain or not', () => {
  check(`
    DaylightUI.API.MotionOn = function() return false end
    ${OPEN(levels(5, 2), 'daylight')}
    E:Open()
    ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })
    for L = 1, 5 do
      settle(L)
      local m = moons(E.btnCanvas)[1]
      ok("in its place at " .. L .. ": " .. m.x .. "," .. m.y, math.abs(m.x - 12) < 0.001 and math.abs(m.y - 9.8) < 0.001)
    end
  `, { daylight: true });
});

test('the sightline is straight, then one tidal wave, then two, and no bolt is ever drawn', () => {
  check(`
    ${OPEN()}
    E:Open()
    local bolts = 0
    E.artCanvas.bolt = function() bolts = bolts + 1 end
    E.btnCanvas.bolt = E.artCanvas.bolt
    -- Pieces of the soft line: the second row of the strokes sheet.
    local function pieces()
      local n = 0
      for _, t in ipairs(drawn(E.artCanvas, P .. "strokes")) do
        if t.texCoords[3] > 0.5 then n = n + 1 end
      end
      return n
    end
    -- The faint thread, then one strand of 4 straight pieces or of 24 along a wave.
    local want = { [0] = 5, 5, 5, 25, 49, 49 }
    for i = 0, 5 do
      settle(i)
      if i > 0 then ok("strands at level " .. i .. ": " .. pieces(), pieces() == want[i]) end
      E.panel:GetScript("OnUpdate")(E.panel, 0.1)
    end
    ok("no lightning: " .. bolts, bolts == 0)
  `);
});

// ---- The shell's promises ----------------------------------------------------

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      NOW = NOW + 5
      local function looks(where)
        E:Refresh()
        ok(where .. " panel", E.panel.artBox:IsShown() and #moons(E.artCanvas) == 5 and #drawn(E.artCanvas, P .. "huntress_glaive") > 0)
        ok(where .. " button", E.btn:IsShown() and #moons(E.btnCanvas) == 1)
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

// Pips of #154: unlit, Automatic, the picked default, and lit ones below it.
test('the button keeps level pips in moonlit greens', () => {
  check(`
    ${OPEN()}
    E:Open()
    local function pips()
      local out = {}
      for _, t in ipairs(drawn(E.btnCanvas)) do
        if t.h == 2 and t.color == nil and t.vertexColor then
          local v = t.vertexColor
          out[#out + 1] = string.format("%02x%02x%02x", math.floor(v[1] * 255 + 0.5), math.floor(v[2] * 255 + 0.5), math.floor(v[3] * 255 + 0.5))
        end
      end
      return table.concat(out, " ")
    end
    settle(1)
    ok("below the default: " .. pips(), pips() == "40b872 22362a 22362a 22362a 22362a")
    settle(2)
    ok("at the default: " .. pips(), pips() == "7ef7b2 7ef7b2 22362a 22362a 22362a")
    ns.Live:SetEffort(${levels(4)})
    settle(0)
    ok("Automatic: " .. pips(), pips() == "5ce090 5ce090 5ce090 5ce090")
  `);
});

const ownAndGame = `
  local own, game = "Interface\\\\AddOns\\\\", {}
  for _, val in pairs(E.looks.sentinel_moonglaive.textures) do
    local path = type(val) == "table" and val[1] or val
    if path:sub(1, #own) ~= own then game[#game + 1] = path end
  end
  table.sort(game)
`;

test('without any one of its game pictures the plain bar and list appear', () => {
  check(`
    ${OPEN()}
    E:Open()
    ${ownAndGame}
    ok("seven game pictures: " .. #game, #game == 7)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain list without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, #drawn(E.btnCanvas, P) == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("back with " .. path, E.panel.artBox:IsShown())
    end
  `);
});

test('the packaged app installs every picture of its own that the look names', async (t) => {
  const named = Object.values(JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.sentinel_moonglaive.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `)));
  const want = Object.keys(await lookAssets()).filter((name) => name.startsWith(`${LOOK}_`)).map((name) => `assets/effort/${name}.tga`);
  assert.deepEqual([...new Set(named)].sort(), want.sort());
  const files = addonFiles(ADDON_SRC);
  const own = Object.fromEntries(want.map((rel) => [rel, files[rel]]));
  for (const rel of want) assert.ok(own[rel], `${rel} is packaged`);
  const code = serializeEmbeddedAddonFiles(own);
  const out = vm.runInNewContext(`${code.replace('export const addonFiles =', 'const addonFiles =')}\naddonFiles();`, { Buffer, inflateSync });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-glaive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  writeAddonFiles(wowDir, out);
  for (const rel of want) {
    assert.ok(fs.readFileSync(path.join(wowPaths(wowDir).addonDir, ...rel.split('/'))).equals(own[rel]), `${rel} installed byte for byte`);
  }
});
