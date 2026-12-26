// Bram's Effort Look, the Uldaman Rune Circle (#118): rune subsets per level
// count, strain past the default, rest, fallback and the look's own pictures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_SRC } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { buildRuneStripTga } from '../scripts/gen-rune-assets.mjs';
import { runUiLua } from './wow-ui-harness.js';

const levels = (n, d) => {
  const lv = Array.from({ length: n }, (_, i) => `{ id = "l${i + 1}", name = "Level ${i + 1}" }`);
  return `{ model = "m",${d ? ` default = "l${d}",` : ''} levels = { ${lv.join(', ')} } }`;
};

const OPEN = (spec = levels(5, 2), theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  ns.Personas:Set("bram")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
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
  -- The carved runes (1..5 in the strip) a canvas shows, as "1,3,5".
  local function runes(canvas)
    local seen, out = {}, {}
    for _, t in ipairs(drawn(canvas, "uldaman_rune_circle_runes")) do
      seen[math.floor(t.texCoords[1] * 8 + 0.5) + 1] = true
    end
    for k = 1, 8 do if seen[k] then out[#out + 1] = k end end
    return table.concat(out, ",")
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

test('Bram has the Uldaman Rune Circle: one rune stone per level, runes 1-5, 1/2/3/5 or 1/3/5', () => {
  check(`
    ${OPEN()}
    E:Open()
    ok("Bram's own look", E:CurrentLookId() == "uldaman_rune_circle" and E.panel.artBox:IsShown())
    ok("five levels: " .. runes(E.artCanvas), runes(E.artCanvas) == "1,2,3,4,5")
    ns.Live:SetEffort(${levels(4, 2)})
    ok("four levels: " .. runes(E.artCanvas), runes(E.artCanvas) == "1,2,3,5")
    ns.Live:SetEffort(${levels(3, 2)})
    ok("three levels: " .. runes(E.artCanvas), runes(E.artCanvas) == "1,3,5")
    E:PickLevel(3)
    ok("the button carves the picked stone's rune: " .. runes(E.btnCanvas), runes(E.btnCanvas) == "5")
    E:PickLevel(2)
    ok("second of three is rune 3", runes(E.btnCanvas) == "3")
  `);
});

// One stone's slab per level, left to right, as "x,y" in panel units; the fel
// wash behind the ring; the lightning strips.
const STRAIN = `
  local LOOK = E.looks.uldaman_rune_circle
  local function slabs()
    local out = drawn(E.artCanvas, LOOK.textures["uldaman_rune_circle_slab"][1])
    table.sort(out, function(a, b) return a.points[1].x < b.points[1].x end)
    return out
  end
  local function wash()
    for _, t in ipairs(drawn(E.artCanvas)) do
      local v = t.vertexColor
      if v and math.abs(v[1] - 12 / 255) < 0.002 and math.abs(v[2] - 46 / 255) < 0.002 then
        return (t.alpha or 1) * (v[4] or 1)
      end
    end
    return 0
  end
  local function bolts() return #drawn(E.artCanvas, "uldaman_rune_circle_bolt") end
  -- Picks a level and draws it once the change has settled.
  local function settle(i)
    E:PickLevel(i)
    NOW = NOW + 5
    E:Refresh()
  end
`;

test('past the default the circle is more strained at every step, and never when the default is unknown', () => {
  for (const d of [1, 2, 3]) {
    check(`
      ${OPEN(levels(5, d))}
      ${STRAIN}
      E:Open()
      -- Where every stone sits with no strain at all: the default picked.
      settle(${d})
      ok("no wash at the default", wash() == 0 and bolts() == 0)
      local seat = {}
      for i, t in ipairs(slabs()) do seat[i] = t.points[1].y end
      ok("five stones", #seat == 5)
      local before = 0
      for L = ${d} + 1, 5 do
        settle(L)
        local now = wash()
        ok("wash grows at " .. L, now > before)
        before = now
        ok("picked stone floats at " .. L, slabs()[L].points[1].y > seat[L] + 2)
      end
      ok("fel lightning at the top", bolts() > 0)
    `);
  }
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    settle(1)
    local seat = {}
    for i, t in ipairs(slabs()) do seat[i] = t.points[1].y end
    for L = 1, 5 do
      settle(L)
      ok("no wash at " .. L, wash() == 0)
      ok("no lightning at " .. L, bolts() == 0)
      for i, t in ipairs(slabs()) do
        ok("stone " .. i .. " stays seated at " .. L, math.abs(t.points[1].y - seat[i]) < 1.5)
      end
    end
  `);
});

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      local function looks(where)
        ok(where .. " panel", E.panel.artBox:IsShown() and runes(E.artCanvas) == "1,2,3,4,5")
        ok(where .. " button", E.btn:IsShown() and runes(E.btnCanvas) == "5")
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

test('at every text size the level names and the default tag stay inside the picture\'s frame, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      for _, size in ipairs({ 10, 13, 15, 20 }) do
        ns.db.ui.fontSize = size
        E:Open(); E:Refresh()
        local hit = E.panel.artBox.hits[2]
        -- A line of text is as tall as its font: the tag hangs 1 under the name.
        local bottom = -hit.nameFS.points[1].y + hit.nameFS:GetStringHeight() + 1 + hit.defFS:GetStringHeight()
        local box = E.panel.artBox:GetHeight()
        ok(size .. ": the tag ends at " .. bottom .. " in a box " .. box, bottom <= box)
        ok(size .. ": no taller than it must be: " .. box, box == math.max(116, bottom))
        ok(size .. ": the text below starts under the box", -E.panel.bodyBox.points[1].y >= -E.panel.artBox.points[1].y + box + 9)
        E:Close()
      end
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
    for _, val in pairs(E.looks.uldaman_rune_circle.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("it uses game art", #game > 0)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, runes(E.btnCanvas) == "" and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
  `);
});

test('the carved ring is drawn four times, a quarter pixel apart, so it is not speckled', () => {
  check(`
    ${OPEN()}
    E:Open()
    local ring = E.looks.uldaman_rune_circle.textures["uldaman_rune_circle_ring"]
    local spots, alphas, n = {}, {}, 0
    for _, t in ipairs(drawn(E.artCanvas, ring)) do
      local v = t.vertexColor
      if v and math.abs(v[1] - 0xf0 / 255) < 0.002 and math.abs(v[3] - 0xa8 / 255) < 0.002 then
        n = n + 1
        spots[t.points[1].x .. " " .. t.points[1].y] = true
        alphas[#alphas + 1] = (t.alpha or 1) * (v[4] or 1)
      end
    end
    local distinct = 0
    for _ in pairs(spots) do distinct = distinct + 1 end
    ok("four copies, got " .. n, n == 4 and distinct == 4)
    table.sort(alphas)
    ok("stacked into an even average", n == 4 and math.abs(alphas[1] - 1 / 4) < 0.01 and math.abs(alphas[4] - 1) < 0.01)
  `);
});

test('its own pictures are the generator output and are installed by the packaged app', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = { 'assets/effort/uldaman_rune_circle_runes.tga': buildRuneStripTga() };
  for (const [name, spec] of Object.entries(await lookAssets())) {
    if (name.startsWith('uldaman_rune_circle_')) {
      want[`assets/effort/${name}.tga`] = encodeTga32(spec.w, spec.h, spec.fn);
    }
  }
  assert.ok(Object.keys(want).length > 1, 'the look module lists pictures');
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.uldaman_rune_circle.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  assert.deepEqual([...new Set(Object.values(named))].sort(), Object.keys(want).sort());
  for (const [rel, bytes] of Object.entries(want)) {
    assert.ok(files[rel], `${rel} is packaged`);
    assert.ok(files[rel].equals(bytes), `${rel} matches its generator`);
  }
});

// Shown ring pictures: how much of the picture each one takes.
const RING = `
  local function crops(name)
    local out = {}
    for _, t in ipairs(drawn(E.artCanvas, "uldaman_rune_circle_" .. name)) do out[#out + 1] = t.texCoords or {} end
    return out
  end
  local function whole(name)
    local list = crops(name)
    for _, c in ipairs(list) do
      if #c > 0 and table.concat(c, " ") ~= "0 1 0 1" then return false end
    end
    return #list > 0
  end
  local function settle(i)
    E:PickLevel(i)
    NOW = NOW + 5
    E:Refresh()
  end
`;

test('the closed ring is drawn whole again after it was torn or partly lit', () => {
  check(`
    ${OPEN()}
    ${RING}
    E:Open()
    for _, from in ipairs({ 5, 1 }) do
      settle(from)
      settle(2)
      ok("glow after level " .. from, whole("ring_glow"))
      ok("core after level " .. from, whole("ring_core"))
    end
  `);
});

// The prototype strokes the torn ring a second time, up and to the right: a glow (#3cf052 at
// 0.55) under a bright core (#a8ff9e at 0.92), both times 0.48 x strain x flicker.
test('the torn ring shows twice: its copy has the glow and the bright core, in one picture', async () => {
  const { uldaman_rune_circle_ring_ghost: ghost } = await lookAssets();
  // The picture covers x 6..318, y 2..80; the top of the ellipse is at (162, 10).
  const at = (x, y) => ghost.fn(((x - 6) / 312) * 2 - 1, ((y - 2) / 78) * 2 - 1).slice(0, 3);
  const glow = [60, 240, 82].map((c) => c * 0.55), core = [168, 255, 158].map((c) => c * 0.92);
  const near = (got, want, what) => want.forEach((c, i) => assert.ok(Math.abs(got[i] * 1.44 - c) < 1, `${what}: ${got}`));
  near(at(162, 10), glow.map((c, i) => c + core[i]), 'on the ring');
  near(at(162, 7), glow, 'beside it');
  near(at(162, 2), [0, 0, 0], 'away from it');
  check(`
    ${OPEN()}
    ${RING}
    E:Open()
    settle(2)
    ok("none at the default", #crops("ring_ghost") == 0)
    settle(5)
    local main, copy = drawn(E.artCanvas, "uldaman_rune_circle_ring_glow"), drawn(E.artCanvas, "uldaman_rune_circle_ring_ghost")
    ok("a copy of every stretch: " .. #copy .. " of " .. #main, #main > 10 and #copy == #main)
    local function alpha(t) return (t.alpha or 1) * (t.vertexColor[4] or 1) end
    -- Its alpha holds the 1.44 the picture is darkened by.
    ok("its strength: " .. alpha(copy[1]) / alpha(main[1]), math.abs(alpha(copy[1]) / alpha(main[1]) - 0.48 * 1.44 / 0.55) < 0.01)
  `);
});

// Where the prototype tears the ring at full strain: 64 points round the circle,
// a stretch shows when neither of its two points is a gap.
test('the torn ring breaks where the prototype breaks it, its left and right ends included', () => {
  check(`
    ${OPEN()}
    ${RING}
    E:Open()
    settle(5)
    local endGaps = 0
    for _, t in ipairs({ 100, 103, 107, 112, 118 }) do
      NOW = t
      E:Refresh()
      local function gap(k)
        local v = (k % 64) * math.pi / 32
        return math.sin(v * 4 + 1.1 + t * 0.35) + 0.6 * math.sin(v * 9 - t * 0.8) > 0.6
      end
      -- The point of the circle under a spot of the ring picture (x 6..318, y 2..80).
      local atan2 = math.atan2 or math.atan
      local function point(u1, v1, u2, v2)
        local x, y = 6 + 312 * (u1 + u2) / 2, 2 + 78 * (v1 + v2) / 2
        return math.floor(atan2((y - 41) / 31, (x - 162) / 148) / (math.pi / 32) + 0.5) % 64
      end
      local shown = {}
      for _, c in ipairs(crops("ring_glow")) do
        if #c == 8 then
          local k, last = point(c[1], c[2], c[3], c[4]), point(c[5], c[6], c[7], c[8])
          while k ~= last do shown[k] = true; k = (k + 1) % 64 end
        end
      end
      local wrong = {}
      for k = 0, 63 do
        local want = not (gap(k) or gap(k + 1))
        if want ~= (shown[k] == true) then wrong[#wrong + 1] = k end
        -- within 17 degrees of the left or right end
        if not want and (k <= 2 or k >= 61 or (k >= 29 and k <= 34)) then endGaps = endGaps + 1 end
      end
      ok("t=" .. t .. " differs at " .. table.concat(wrong, ","), #wrong == 0)
    end
    ok("some of those breaks are at the ends", endGaps > 0)
  `);
});
