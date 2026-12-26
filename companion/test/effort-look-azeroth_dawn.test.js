// Torga's Effort Look, Azeroth at Dawn (#119): the planet sheet and its bake, the
// sun over the picked level, strain past the default, rest and fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { inflateSync } from 'node:zlib';
import { ADDON_SRC, wowPaths } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { writeAddonFiles } from '../src/install.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { runUiLua } from './wow-ui-harness.js';

const OWN = path.join(ADDON_SRC, 'assets', 'effort');
const SHEET = 'azeroth_dawn_planet';

// Pixels read from the prototype's own bake (tag archive/prototype/torga-earthspeaker,
// bake/planet.png): [cell, x, y, r, g, b, a].
const PROTOTYPE_PIXELS = [
  ['night', 324, 99, 10, 25, 39, 255], ['night', 324, 180, 8, 12, 24, 255], ['night', 120, 130, 13, 23, 36, 255],
  ['night', 10, 10, 0, 0, 0, 0], ['halo', 974, 97, 46, 106, 220, 255], ['d51', 1384, 140, 28, 20, 10, 255],
  ['d53', 974, 334, 131, 151, 84, 255], ['d53', 950, 364, 53, 45, 35, 255], ['d55', 560, 608, 249, 250, 220, 255],
  ['d42', 1550, 578, 174, 120, 69, 255], ['d33', 1150, 1066, 74, 125, 34, 255], ['k1', 1610, 1061, 247, 144, 66, 255],
  ['k2', 319, 1328, 249, 142, 64, 255], ['k3', 763, 1315, 249, 144, 66, 255], ['g0', 48, 1452, 48, 35, 40, 255],
  ['g0', 30, 1434, 9, 66, 136, 255], ['g1', 148, 1452, 255, 255, 255, 255], ['g1', 130, 1434, 9, 67, 136, 255],
  ['g2', 248, 1452, 255, 188, 114, 255], ['g2', 230, 1434, 255, 126, 74, 255],
];

test('the planet sheet is the prototype bake on a 2048 x 2048 picture, 32-bit', async () => {
  const { [SHEET]: sheet } = await lookAssets();
  assert.deepEqual([sheet.w, sheet.h], [2048, 2048]);
  const tga = fs.readFileSync(path.join(OWN, `${SHEET}.tga`));
  assert.equal(tga.length, 18 + 2048 * 2048 * 4);
  assert.deepEqual([tga[2], tga.readUInt16LE(12), tga.readUInt16LE(14), tga[16], tga[17]], [2, 2048, 2048, 32, 0x28]);
  for (const [cell, x, y, ...rgba] of PROTOTYPE_PIXELS) {
    const o = 18 + (y * 2048 + x) * 4;
    assert.deepEqual([tga[o + 2], tga[o + 1], tga[o], tga[o + 3]], rgba, `${cell} at ${x},${y}`);
  }
  assert.ok(tga.subarray(18 + 1504 * 2048 * 4).every((b) => b === 0), 'below the prototype sheet: empty');
});

test('every picture of the look is what its script makes: the sheet can be generated again', async () => {
  const mine = Object.entries(await lookAssets()).filter(([name]) => name.startsWith('azeroth_dawn_'));
  assert.ok(mine.length > 1, 'the look module lists pictures');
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
  ns.Personas:Set("torga")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local P = "azeroth_dawn_"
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
  -- The cells of the sheet a canvas shows: name -> alpha.
  local function cells(canvas)
    local out = {}
    for _, t in ipairs(drawn(canvas, P .. "planet")) do
      for key, val in pairs(E.looks.azeroth_dawn.textures) do
        if type(val) == "table" and val[1] == t.texture and math.abs(val[2] - t.texCoords[1]) < 1e-6
          and math.abs(val[4] - t.texCoords[3]) < 1e-6 then
          out[key:sub(#P + 1)] = (out[key:sub(#P + 1)] or 0) + alpha(t)
        end
      end
    end
    return out
  end
  local function plates()
    local out = {}
    for name in pairs(cells(E.artCanvas)) do
      if name:sub(1, 1) == "d" then out[#out + 1] = name end
    end
    table.sort(out)
    return table.concat(out, ",")
  end
  -- Where the sun is: the middle of its rays.
  local function sun()
    local t = drawn(E.artCanvas, P .. "rays")[1]
    if t then return t.points[1].x, -t.points[1].y end
  end
  -- Picks a level and draws it once the sun has arrived.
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

test('Torga has Azeroth at Dawn: at 3, 4 and 5 levels the sun stands over the picked level', () => {
  // The horizon: a circle of radius 520 whose top is at (162, 49).
  check(`
    ${OPEN()}
    local GAP = { [3] = 96, [4] = 74, [5] = 60 }
    local SPEC = { [3] = ${levels(3, 1)}, [4] = ${levels(4, 2)}, [5] = ${levels(5, 4)} }
    E:Open()
    ok("Torga's own look", E:CurrentLookId() == "azeroth_dawn" and E.panel.artBox:IsShown())
    for n = 3, 5 do
      ns.Live:SetEffort(SPEC[n])
      for i = 1, n do
        settle(i)
        local where = n .. " levels, level " .. i .. ": "
        local col = 162 + (i - (n + 1) / 2) * GAP[n]
        local x, y = sun()
        ok(where .. "sun over its column: " .. tostring(x), x and math.abs(x - col) < 1)
        local limb = 569 - math.sqrt(520 ^ 2 - (col - 162) ^ 2)
        ok(where .. "at the horizon", y and y < limb + 2 and y > limb - 9)
        ok(where .. "its sunrise plate: " .. plates(), plates() == "d" .. n .. i)
        ok(where .. "name under the sun", math.abs(E.panel.artBox.hits[i].nameFS.points[1].x - col) < 0.01)
        local mark = drawn(E.artCanvas, P .. "marker")
        ok(where .. "one marker, on the column", #mark == 1 and math.abs(mark[1].points[1].x - col) < 1)
      end
    end
  `);
});

// What shows the world breaking: the stage of the molten cracks (1..3, weighted by how
// strongly each shows), the lumps leaving orbit, the shafts of light and the dimmed dawn.
const STRAIN = `
  local function strain(n, i)
    local c = cells(E.artCanvas)
    local sum, weighted = 0, 0
    for k = 1, 3 do
      sum = sum + (c["k" .. k] or 0)
      weighted = weighted + k * (c["k" .. k] or 0)
    end
    return {
      stage = sum > 0 and weighted / sum or 0,
      rocks = #drawn(E.artCanvas, P .. "rock"),
      shafts = #drawn(E.artCanvas, P .. "beam"),
      dawn = c["d" .. n .. i] or 0,
    }
  end
`;

test('past the default the world is more broken at every step, and never when the default is unknown', () => {
  for (const d of [1, 2, 3, 4]) {
    check(`
      ${OPEN(levels(5, d))}
      ${STRAIN}
      E:Open()
      for i = 1, ${d} do
        settle(i)
        local s = strain(5, i)
        ok("whole at " .. i, s.stage == 0 and s.rocks == 0 and s.shafts == 0 and math.abs(s.dawn - 1) < 0.01)
      end
      local before = { stage = 0, rocks = 0, shafts = 0, dawn = 1 }
      for i = ${d} + 1, 5 do
        settle(i)
        local s = strain(5, i)
        ok("cracks deepen at " .. i .. ": " .. s.stage, s.stage > before.stage)
        ok("more lumps at " .. i .. ": " .. s.rocks, s.rocks > before.rocks)
        ok("shafts at " .. i .. ": " .. s.shafts, s.shafts > 0 and s.shafts >= before.shafts)
        ok("the dawn dims at " .. i .. ": " .. s.dawn, s.dawn < before.dawn)
        before = s
      end
      ok("the whole face burns at the top: " .. before.stage, ${d} > 3 or before.stage > 2.9)
    `);
  }
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    for i = 1, 5 do
      settle(i)
      local s = strain(5, i)
      ok("whole at " .. i, s.stage == 0 and s.rocks == 0 and s.shafts == 0 and math.abs(s.dawn - 1) < 0.01)
    end
  `);
});

test('the sun travels along the horizon when the level changes, and jumps there with motion off', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(1)
    local function limb(x) return 569 - math.sqrt(520 ^ 2 - (x - 162) ^ 2) end
    local from = sun()
    E:PickLevel(5)
    ok("starts where it was: " .. sun(), math.abs(sun() - from) < 1 and math.abs(from - 42) < 1)
    local last, seen = from, {}
    -- Four steps take 0.35 + 4 x 0.32 seconds in all.
    for step = 1, 7 do
      NOW = NOW + 0.2
      E.panel:GetScript("OnUpdate")(E.panel, 0.2)
      local x, y = sun()
      ok("moves on at step " .. step, x > last - 0.5)
      ok("stays on the horizon at step " .. step, y < limb(x) + 2.5 and y > limb(x) - 9)
      if x > from + 2 and x < 280 then
        seen[#seen + 1] = x
        local lit = 0
        for _ in plates():gmatch("d5%d") do lit = lit + 1 end
        ok("two sunrises cross between columns: " .. plates(), lit == 2 or math.abs((x - 42) % 60) < 2 or math.abs((x - 42) % 60) > 58)
      end
      last = x
    end
    ok("passed through the middle: " .. #seen, #seen >= 3)
    NOW = NOW + 1
    E:Refresh()
    ok("arrives: " .. sun(), math.abs(sun() - 282) < 1 and plates() == "d55")
  `);
  check(`
    DaylightUI.API.MotionOn = function() return false end
    ${OPEN(levels(5, 2), 'daylight')}
    E:Open()
    E:PickLevel(1)
    E:PickLevel(5)
    ok("no frames", not E:MotionOn() and E.panel:GetScript("OnUpdate") == nil)
    ok("the sun is already there: " .. sun(), math.abs(sun() - 282) < 1 and plates() == "d55")
  `, { daylight: true });
});

// The Great Bull has 12 star points, mirrored: 22 stars and 24 lines when whole.
test('the Great Bull is drawn level by level, the moons set, and Automatic is a whole night sky', () => {
  check(`
    ${OPEN()}
    E:Open()
    local function lines() return #drawn(E.artCanvas, P .. "line") end
    -- A moon is the only thing tinted pale blue-white.
    local function moons()
      local n = 0
      for _, t in ipairs(drawn(E.artCanvas)) do
        local v = t.vertexColor
        if v and math.abs(v[1] - 0xe9 / 255) < 0.002 and math.abs(v[2] - 0xee / 255) < 0.002 then n = n + 1 end
      end
      return n
    end
    local want = { 4, 12, 16, 22, 24 }
    for i = 1, 5 do
      settle(i)
      ok("lines at level " .. i .. ": " .. lines(), lines() == want[i])
    end
    ok("no moon at full day", moons() == 0)
    settle(1)
    ok("a moon at night", moons() == 1)
  `);
  check(`
    ${OPEN(levels(4))}
    E:Open()
    settle(0)
    ok("automatic", ns.Effort:CurrentChat() ~= nil)
    ok("the whole bull", #drawn(E.artCanvas, P .. "line") == 24)
    for _, t in ipairs(drawn(E.artCanvas, P .. "line")) do
      ok("at 0.8: " .. alpha(t), alpha(t) > 0.8 * 0.3 and alpha(t) < 0.8 * 0.45)
    end
    ok("no sun", sun() == nil and plates() == "")
    local c = cells(E.artCanvas)
    ok("night side and its air", c.night == 1 and math.abs(c.halo - 0.95) < 0.01)
    ok("every marker lit, none picked", #drawn(E.artCanvas, P .. "marker") == 0 and #drawn(E.artCanvas, P .. "rock") == 0)
  `);
});

// Marks the chat as waiting for an answer.
const ASK = 'ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })';

test('while a question is pending a light crosses the horizon, and a hovered level glows on it', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(2)
    -- Glows of one size, as "x" positions with their y.
    local function glows(w, h)
      local out = {}
      for _, t in ipairs(drawn(E.artCanvas, "glow.tga")) do
        if t.w == w and t.h == h then out[#out + 1] = { x = t.points[1].x, y = -t.points[1].y } end
      end
      return out
    end
    local function limb(x) return 569 - math.sqrt(520 ^ 2 - (x - 162) ^ 2) end
    ok("no light at rest", #glows(26, 5) == 0 and #glows(44, 16) == 0)
    E.hovered = 4
    E:Refresh()
    local h = glows(44, 16)[1]
    ok("glow on the horizon over level 4", h and math.abs(h.x - 222) < 0.5 and math.abs(h.y - limb(222)) < 0.5)
    E.hovered = 2
    E:Refresh()
    ok("none over the picked level", #glows(44, 16) == 0)
    E.hovered = nil
    ${ASK}
    local seen = {}
    for step = 1, 3 do
      NOW = 100 + step * 0.5
      E:Refresh()
      local g = glows(26, 5)[1]
      ok("light " .. step, g and math.abs(g.y - (limb(math.max(0, math.min(324, g.x))) - 5)) < 0.5)
      seen[step] = g and g.x
    end
    ok("it moves", seen[1] ~= seen[2] and seen[2] ~= seen[3])
  `);
});

test('the button shows the whole world: night below the default, day at it, broken past it', () => {
  check(`
    ${OPEN()}
    local function globe()
      local out = {}
      for name in pairs(cells(E.btnCanvas)) do out[#out + 1] = name end
      return table.concat(out, ",")
    end
    local function count(picture) return #drawn(E.btnCanvas, picture) end
    E:Open()
    settle(1)
    ok("night: " .. globe(), globe() == "g0")
    ok("no sun behind the night", count(P .. "rays") == 0)
    settle(2)
    ok("day: " .. globe(), globe() == "g1" and count(P .. "rays") == 1)
    settle(5)
    ok("broken: " .. globe(), globe() == "g2")
    ok("Azeroth keeps the sky", count(P .. "sky") == 1)
    ns.Live:SetEffort(${levels(4)})
    settle(0)
    ok("night on automatic: " .. globe(), globe() == "g0")
    ns.Live:SetEffort(${levels(5, 2)})
    settle(2)
    local still = #drawn(E.btnCanvas)
    ${ASK}
    E:Refresh()
    ok("a light circles while thinking: " .. #drawn(E.btnCanvas) .. " / " .. still, #drawn(E.btnCanvas) == still + 1)
    ok("no flash before the answer", count("star4") == 0)
    ns.Core:ApplyReply({ id = "q", ok = true, text = "Done." })
    NOW = NOW + 0.2
    ns.Window.frame.effortBtn:GetScript("OnUpdate")(ns.Window.frame.effortBtn, 0.2)
    ok("the answer flashes", count("star4") == 1)
  `);
});

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      NOW = NOW + 5
      local function looks(where)
        E:Refresh()
        ok(where .. " panel", E.panel.artBox:IsShown() and plates() == "d55")
        ok(where .. " button", E.btn:IsShown() and cells(E.btnCanvas).g2 == 1)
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

test('without its game picture the plain bar and list appear', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game = "Interface\\\\AddOns\\\\", {}
    for _, val in pairs(E.looks.azeroth_dawn.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("one game picture, the answer's flash", #game == 1 and game[1] == "Interface\\\\Cooldown\\\\star4")
    MISSING_ICONS[game[1]] = true
    ns.EffortDraw.Tex.ClearProbeCache()
    E:Refresh()
    ok("plain list", E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
    ok("plain button", #drawn(E.btnCanvas, P) == 0 and #drawn(E.btnCanvas) > 0)
  `);
});

test('the sky turns with the cursor over the picture', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(2)
    local root = E.artCanvas.root
    root.leftVal, root.topVal = 100, 500
    local function sky() return drawn(E.artCanvas, P .. "sky")[1].points[1].x end
    local function at(x) GetCursorPosition = function() return 100 + x, 500 - 40 end E:Refresh() return sky() end
    ok("at the middle: " .. at(162), math.abs(at(162) - 162) < 0.01)
    ok("to the left: " .. at(0), math.abs(at(0) - 165) < 0.01)
    ok("to the right: " .. at(324), math.abs(at(324) - 159) < 0.01)
    local far = at(2000)
    ok("a cursor far away is ignored: " .. far, math.abs(far - 162) <= 1.5)
  `);
});

// The sheet is 16.8 MB as a file: the packaged app carries it deflated.
test('the packaged app carries the sheet compressed and installs it unchanged', (t) => {
  const rel = `assets/effort/${SHEET}.tga`;
  const sheet = addonFiles(ADDON_SRC)[rel];
  assert.equal(sheet.length, 18 + 2048 * 2048 * 4);
  const code = serializeEmbeddedAddonFiles({ [rel]: sheet });
  assert.ok(code.length < sheet.length / 4, `embedded as ${code.length} bytes of ${sheet.length}`);
  const out = vm.runInNewContext(`${code.replace('export const addonFiles =', 'const addonFiles =')}\naddonFiles();`, { Buffer, inflateSync });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-planet-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  writeAddonFiles(wowDir, out);
  assert.ok(fs.readFileSync(path.join(wowPaths(wowDir).addonDir, ...rel.split('/'))).equals(sheet), 'installed byte for byte');
});

test('every picture of its own that the look names is one its script makes, and the app ships it', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = Object.keys(await lookAssets()).filter((name) => name.startsWith('azeroth_dawn_')).map((name) => `assets/effort/${name}.tga`);
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.azeroth_dawn.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  assert.deepEqual([...new Set(Object.values(named))].sort(), want.sort());
  for (const rel of want) assert.ok(files[rel], `${rel} is packaged`);
});
