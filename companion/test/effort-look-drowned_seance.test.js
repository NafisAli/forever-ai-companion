// Vespera's Effort Look, The Drowned Séance (#157): the veil sheet and its bake,
// the pool and its candles, strain past the default, rest and fallback.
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
import { PERSONAS } from '../src/context/personas.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { CELLS, bakeFrame } from '../scripts/effort/drowned_seance/veil.mjs';
import { DEFAULT_UI_FILES, runUiLua } from './wow-ui-harness.js';

const OWN = path.join(ADDON_SRC, 'assets', 'effort');
const SHEET = 'drowned_seance_veil';

const sheetBytes = () => fs.readFileSync(path.join(OWN, `${SHEET}.tga`));
// The colour of a pixel of the committed sheet, counted from the top (24-bit, stored bottom-up).
const pixel = (tga, x, y) => {
  const o = 18 + ((2047 - y) * 2048 + x) * 3;
  return [tga[o + 2], tga[o + 1], tga[o]];
};

// Pixels read from the prototype's own bake (tag archive/prototype/vespera-ashveil,
// bake/veil.png): [cell, x and y inside the cell, r, g, b].
const PROTOTYPE_PIXELS = [
  ['c1L0', 256, 70, 19, 3, 34], ['c1R0', 270, 60, 12, 5, 41], ['c2L1', 250, 55, 48, 7, 86], ['c2R1', 262, 80, 83, 46, 192],
  ['c3L0', 256, 75, 18, 2, 32], ['c3R1', 120, 60, 3, 2, 12], ['c4L0', 256, 40, 33, 4, 58], ['c4R0', 380, 70, 37, 18, 115],
  ['c5L1', 256, 110, 12, 2, 21], ['c5R1', 140, 70, 44, 23, 129], ['s2L0', 256, 60, 26, 4, 47], ['s2E0', 279, 69, 226, 226, 226],
  ['s3R0', 170, 115, 6, 3, 21], ['s3E1', 256, 105, 3, 3, 3], ['s4L1', 30, 90, 5, 1, 8], ['s4E0', 279, 69, 255, 255, 255],
  ['s5L0', 256, 80, 34, 5, 61], ['s5E1', 232, 69, 255, 255, 255], ['s5R1', 460, 70, 2, 1, 5], ['s5E1', 256, 108, 7, 7, 7],
];
// Where the prototype's veil.json puts some cells.
const PROTOTYPE_CELLS = { c1L0: [0, 1], c1R1: [1536, 1], c5R1: [1536, 641], s2L0: [0, 801], s2E1: [512, 961], s4L0: [0, 1281], s5E1: [1536, 1601] };
const at = Object.fromEntries(CELLS.map((c) => [c.key, c]));

test('the veil sheet is the prototype picture: one 2048 x 2048 TGA, 24-bit', () => {
  const tga = sheetBytes();
  assert.equal(tga.length, 18 + 2048 * 2048 * 3);
  assert.deepEqual([tga[2], tga.readUInt16LE(12), tga.readUInt16LE(14), tga[16], tga[17]], [2, 2048, 2048, 24, 0]);
  assert.equal(CELLS.length, 44);
  for (const [key, xy] of Object.entries(PROTOTYPE_CELLS)) assert.deepEqual([at[key].x, at[key].y], xy, key);
  for (const [key, x, y, ...rgb] of PROTOTYPE_PIXELS) {
    assert.deepEqual(pixel(tga, at[key].x + x, at[key].y + y), rgb, `${key} at ${x},${y}`);
  }
  // The 45th cell onwards was never used: black.
  assert.deepEqual(pixel(tga, 100, 2040), [0, 0, 0]);
});

// The whole sheet takes minutes on one thread, so one of its 18 frames is baked
// again and compared cell by cell.
test('the sheet can be generated again: a frame baked now equals its cells', () => {
  const tga = sheetBytes();
  const baked = bakeFrame(5, 1); // s2, second breath: all three plates
  assert.deepEqual(Object.keys(baked), ['s2L1', 's2R1', 's2E1']);
  for (const [key, rgb] of Object.entries(baked)) {
    const { x, y } = at[key];
    for (let j = 0; j < 158; j++) {
      const row = 18 + (2047 - y - j) * 2048 * 3 + x * 3;
      const have = Buffer.from(tga.subarray(row, row + 512 * 3));
      for (let i = 0; i < have.length; i += 3) [have[i], have[i + 2]] = [have[i + 2], have[i]];
      assert.ok(have.equals(rgb.subarray(j * 512 * 3, (j + 1) * 512 * 3)), `${key}, row ${j}`);
    }
  }
});

test('the small pictures of the look are what its script makes', async () => {
  const mine = Object.entries(await lookAssets()).filter(([name]) => name.startsWith('drowned_seance_') && name !== SHEET);
  assert.deepEqual(mine.map(([name]) => name).sort(), ['bead', 'flame', 'ring', 'wax', 'waxlight'].map((n) => `drowned_seance_${n}`));
  for (const [name, spec] of mine) {
    const committed = fs.readFileSync(path.join(OWN, `${name}.tga`));
    assert.ok(committed.equals(encodeTga32(spec.w, spec.h, spec.fn)), `${name}.tga matches its generator`);
  }
});

// ---- the look ------------------------------------------------------------------

const levels = (n, d) => {
  const lv = Array.from({ length: n }, (_, i) => `{ id = "l${i + 1}", name = "Level ${i + 1}" }`);
  return `{ model = "m",${d ? ` default = "l${d}",` : ''} levels = { ${lv.join(', ')} } }`;
};

const cellTable = `{ ${CELLS.map((c) => `{ "${c.key}", ${c.x}, ${c.y} }`).join(', ')} }`;

const OPEN = (spec = levels(5, 2), theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  ns.Personas:Set("vespera")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local P = "drowned_seance_"
  local CELLS = ${cellTable}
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
  local function at(t) local p = t.points[1] return p.x, -p.y end
  -- The cell of the veil sheet a texture shows, and whether it is the part with row 71.
  local function cellOf(t)
    local tc = t.texCoords
    for _, c in ipairs(CELLS) do
      local x, y = tc[1] * 2048, tc[3] * 2048
      if x > c[2] and x < c[2] + 512 and y > c[3] and y < c[3] + 158 then
        return c[1], y < c[3] + 71 and tc[4] * 2048 > c[3] + 71
      end
    end
  end
  -- The plates a canvas shows: "c3L0" -> how strongly, all its passes together.
  local function plates(canvas)
    local out = {}
    for _, t in ipairs(drawn(canvas, P .. "veil")) do
      local key, middle = cellOf(t)
      if middle then out[key] = (out[key] or 0) + alpha(t) end
    end
    return out
  end
  -- The depths on show: "c3", "s4" ...
  local function depths(canvas)
    local seen, out = {}, {}
    for key in pairs(plates(canvas or E.artCanvas)) do
      local d = key:sub(1, 2)
      if not seen[d] then seen[d] = true out[#out + 1] = d end
    end
    table.sort(out)
    return table.concat(out, ",")
  end
  -- Picks a level and draws it once she has arrived.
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
  assert.equal(out, '');
}

test('Vespera has The Drowned Séance, in both registries', () => {
  assert.equal(PERSONAS.vespera.effortLook, 'drowned_seance');
  check(`
    ${OPEN()}
    ok("the addon registry", ns.Personas.list.vespera.effortLook == "drowned_seance")
    ok("the look", E.looks.drowned_seance.name == "The Drowned Séance")
  `);
});

test('each level lets her closer: calm depths up to the default, strained ones past it', () => {
  const shapes = [
    [5, 2, ['c1', 'c2', 's3', 's4', 's5']],
    [5, 4, ['c1', 'c2', 'c3', 'c4', 's5']],
    [4, 2, ['c1', 'c2', 's4', 's5']],
    [3, 2, ['c1', 'c3', 's5']],
    [3, 1, ['c1', 's3', 's5']],
    [5, null, ['c1', 'c2', 'c3', 'c4', 'c5']],
  ];
  for (const [n, d, want] of shapes) {
    check(`
      ${OPEN(levels(n, d))}
      E:Open()
      for i, want in ipairs({ ${want.map((w) => `"${w}"`)} }) do
        settle(i)
        ok("${n}/${d} level " .. i .. " shows " .. depths(), depths() == want)
      end
    `);
  }
});

test('on Automatic she waits at the middle depth, and every candle is half lit', () => {
  check(`
    ${OPEN(levels(4))}
    E:Open()
    ok("middle depth", depths() == "c3")
    settle(4)
    ok("risen", depths() == "c5")
    E:PickLevel(0)
    NOW = NOW + 0.3
    E:Refresh()
    ok("sinks back through the depth between", depths():find("c4") ~= nil)
    NOW = NOW + 5
    E:Refresh()
    ok("middle depth again", depths() == "c3")
  `);
});

// Where a canvas's candles stand and how they burn, left to right: "u" unlit,
// "v" violet, "g" green.
const CANDLES = `
  local function candles()
    local wax, out = drawn(E.artCanvas, P .. "wax."), {}
    table.sort(wax, function(a, b) return at(a) < at(b) end)
    for i, w in ipairs(wax) do
      local x = at(w)
      local kind = "u"
      for _, f in ipairs(drawn(E.artCanvas, P .. "flame")) do
        if math.abs(at(f) - x) < 2 then
          local col = f.vertexColor
          kind = col[2] > col[3] and "g" or "v"
        end
      end
      out[i] = kind
    end
    return table.concat(out)
  end
`;

test('one candle floats per level, lit up to the picked one and green past the default', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${CANDLES}
    E:Open()
    for i, want in ipairs({ "vuuuu", "vvuuu", "vvguu", "vvggu", "vvggg" }) do
      settle(i)
      ok("level " .. i .. ": " .. candles(), candles() == want)
    end
    local x = {}
    for i, w in ipairs(drawn(E.artCanvas, P .. "wax.")) do x[i] = math.floor(at(w) + 0.5) end
    table.sort(x)
    ok("sixty apart around the middle: " .. table.concat(x, ","), table.concat(x, ",") == "42,102,162,222,282")
  `);
  for (const [n, want] of [[4, '51,125,199,273'], [3, '66,162,258']]) {
    check(`
      ${OPEN(levels(n, 2))}
      E:Open()
      local x = {}
      for i, w in ipairs(drawn(E.artCanvas, P .. "wax.")) do x[i] = math.floor(at(w) + 0.5) end
      table.sort(x)
      ok(table.concat(x, ","), table.concat(x, ",") == "${want}")
    `);
  }
});

test('every step past the default looks more strained', () => {
  for (const [n, d] of [[5, 1], [5, 2], [4, 1], [4, 2], [3, 1]]) {
    check(`
      ${OPEN(levels(n, d))}
      ${CANDLES}
      E:Open()
      -- Every level seen at the same moment, long after it was picked.
      local function look(i)
        NOW = 900
        E:PickLevel(i)
        NOW = 1000
        E:Refresh()
        local eyes = 0
        for key, a in pairs(plates(E.artCanvas)) do
          if key:sub(3, 3) == "E" then eyes = eyes + a end
        end
        local depth = tonumber(depths():match("^s(%d)$")) or 0
        local green = select(2, candles():gsub("g", ""))
        local bubbles = #drawn(E.artCanvas, P .. "bead")
        return depth, eyes, green, bubbles
      end
      local depth, eyes, green = 0, 0, 0
      for i = 1, ${n} do
        local nd, ne, ng, bubbles = look(i)
        if i <= ${d} then
          ok("calm at " .. i, nd == 0 and ne == 0 and ng == 0 and bubbles == 0)
        else
          ok("level " .. i .. " deeper", nd > depth)
          ok("level " .. i .. " brighter eyes " .. ne .. " > " .. eyes, ne > eyes)
          ok("level " .. i .. " more green", ng > green)
          ok("level " .. i .. " bubbles", bubbles > 0)
          depth, eyes, green = nd, ne, ng
        end
      end
    `);
  }
});

test('with an unknown default nothing is strained', () => {
  for (const n of [3, 4, 5]) {
    check(`
      ${OPEN(levels(n))}
      ${CANDLES}
      E:Open()
      for i = 1, ${n} do
        settle(i)
        ok("calm depth at " .. i, depths():match("^c%d$"))
        ok("no green at " .. i, not candles():find("g"))
        ok("no bubbles at " .. i, #drawn(E.artCanvas, P .. "bead") == 0)
        ok("still pool at " .. i, at(drawn(E.artCanvas, P .. "veil")[1]) == 162)
      end
    `);
  }
});

test('Automatic lights every candle halfway', () => {
  check(`
    ${OPEN(levels(4))}
    ${CANDLES}
    E:Open()
    ok("all violet: " .. candles(), candles() == "vvvv")
  `);
});

// ---- motion --------------------------------------------------------------------

const ASKED = '{ id = "q", question = "Hi?", status = "pending", t = EPOCH }';

const MOTION = `
  local ASKED = ${ASKED}
  local function tick(secs)
    NOW = NOW + secs
    E.panel:GetScript("OnUpdate")(E.panel, secs)
  end
  local function think()
    ns.Chats:AddMessage(ns.Chats:Current(), ASKED)
    E:Refresh()
  end
  local function answered() ns.Chats:Current().messages = {} E:Refresh() end
  -- How many pieces the fullest plate is in, and how far from the middle they sit.
  local function cut()
    local count, most, off = {}, 0, 0
    for _, t in ipairs(drawn(E.artCanvas, P .. "veil")) do
      local key = cellOf(t)
      count[key] = count[key] or {}
      count[key][t.texCoords[3]] = true
      off = math.max(off, math.abs(at(t) - 162))
    end
    for _, rows in pairs(count) do
      local k = 0
      for _ in pairs(rows) do k = k + 1 end
      most = math.max(most, k)
    end
    return most, off
  end
`;

test('she passes through every depth between two levels', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${MOTION}
    E:Open()
    settle(1)
    E:PickLevel(5)
    local seen = { c1 = true }
    for _ = 1, 40 do
      tick(0.05)
      for d in depths():gmatch("%a%d") do seen[d] = true end
    end
    for _, d in ipairs({ "c2", "c3", "c4", "s5" }) do ok("passed " .. d, seen[d]) end
    ok("arrived", depths() == "s5")
  `);
});

test('the surface ripples only while she moves, while she thinks and past half strain', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${MOTION}
    E:Open()
    tick(2)
    local n, off = cut()
    ok("calm: whole plates", n == 1 and off == 0)
    E:PickLevel(1)
    tick(0.2)
    n = cut()
    ok("changing: " .. n .. " strips", n >= 8 and n <= 10)
    tick(3)
    ok("arrived: whole again", cut() == 1)
    think()
    local moved = 0
    for _ = 1, 20 do tick(0.1) moved = math.max(moved, select(2, cut())) end
    ok("thinking: strips", cut() >= 8)
    ok("thinking: shifted a little " .. moved, moved > 0.1 and moved <= 1.5)
    answered()
    settle(3)
    tick(1)
    ok("strain 0.35: whole plates", cut() == 1)
    settle(5)
    moved = 0
    for _ = 1, 20 do tick(0.1) moved = math.max(moved, select(2, cut())) end
    ok("strain 0.8: strips", cut() >= 8)
    ok("strain 0.8: shaking " .. moved, moved > 0.1)
  `);
});

// The look's file with its one ripple constant changed.
function withoutRipple() {
  const rel = 'ui/effort/drowned_seance.lua';
  const src = fs.readFileSync(path.join(ADDON_SRC, rel), 'utf8');
  const off = src.replace(/^local RIPPLE_STRIPS = 10\b/m, 'local RIPPLE_STRIPS = 0');
  assert.notEqual(off, src, 'the constant is there');
  return { [`SRC_${DEFAULT_UI_FILES.indexOf(rel)}`]: off };
}

test('one constant switches the ripple off, and the look still works', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${MOTION}
    E:Open()
    local function whole(name)
      ok(name .. ": whole plates", cut() == 1)
    end
    settle(1)
    E:PickLevel(5)
    tick(0.3)
    whole("changing")
    ok("on the way", depths() ~= "s5" and depths() ~= "c1")
    tick(3)
    ok("arrived", depths() == "s5")
    whole("past default")
    local moved = 0
    for _ = 1, 20 do tick(0.1) moved = math.max(moved, select(2, cut())) end
    ok("still shakes " .. moved, moved > 0.1)
    think()
    tick(0.1)
    whole("thinking")
    ok("the drops still ring", #drawn(E.artCanvas, P .. "ring") > 0)
  `, { globals: withoutRipple() });
});

test('with reduced motion the picture is still, complete and the same every time', () => {
  check(`
    DaylightUI.API.MotionOn = function() return false end
    ${OPEN(levels(5, 2), 'daylight')}
    ${MOTION}
    E:Open()
    ok("daylight mode", ns.Theme.mode == "daylight")
    ok("no frame loop", E.panel:GetScript("OnUpdate") == nil)
    E:PickLevel(5)
    ok("arrived at once: " .. depths(), depths() == "s5")
    think()
    local n, off = cut()
    ok("whole and unshaken", n == 1 and off == 0)
    local function picture()
      local out = {}
      for _, t in ipairs(drawn(E.artCanvas)) do
        local x, y = at(t)
        out[#out + 1] = string.format("%.2f,%.2f,%.2f,%.2f,%.3f", x, y, t.w, t.h, alpha(t))
      end
      return table.concat(out, ";")
    end
    local first = picture()
    NOW = NOW + 7.3
    E:Refresh()
    ok("the same later", picture() == first)
  `, { daylight: true });
});

// ---- the lamp ------------------------------------------------------------------

const CURSOR = `
  local ASKED = ${ASKED}
  READS = 0
  CURSOR = { 0, 0 }
  function GetCursorPosition() READS = READS + 1 return CURSOR[1], CURSOR[2] end
  local function place()
    E.artCanvas.root.leftVal, E.artCanvas.root.topVal = 100, 500
  end
  -- The cursor over a point of the picture.
  local function point(x, y) CURSOR = { 100 + x, 500 - y } end
  local function sides()
    local left, right = 0, 0
    for key, a in pairs(plates(E.artCanvas)) do
      if key:sub(3, 3) == "L" then left = left + a elseif key:sub(3, 3) == "R" then right = right + a end
    end
    return left, right
  end
  local function lamp()
    for _, t in ipairs(drawn(E.artCanvas, "glow")) do
      if t.w == 120 and t.h == 78 then return at(t) end
    end
  end
`;

test('the cursor is the lamp while the panel is open', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${CURSOR}
    E:Open()
    place()
    point(10, 30)
    E:Refresh()
    local x, y = lamp()
    ok("on the cursor", x == 10 and y == 30)
    local l, r = sides()
    ok("lit from the left: " .. l .. " " .. r, l > 2 * r)
    point(314, 60)
    E:Refresh()
    x, y = lamp()
    ok("follows", x == 314 and y == 60)
    l, r = sides()
    ok("lit from the right", r > 2 * l)
    point(900, 30)
    NOW = NOW + 1
    E:Refresh()
    x = lamp()
    ok("away it drifts on its own: " .. x, x >= 42 and x <= 282)
  `);
});

test('while the panel is closed nothing reads the cursor', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${CURSOR}
    local btn = ns.Window.frame.effortBtn
    -- The button stands on the screen too, so a read from it would show.
    E.btnCanvas.root.leftVal, E.btnCanvas.root.topVal = 100, 500
    ns.Chats:AddMessage(ns.Chats:Current(), ASKED)
    E:Refresh()
    ok("the button ticks while she thinks", btn:GetScript("OnUpdate") ~= nil)
    btn:GetScript("OnUpdate")(btn, 0.1)
    E:PickLevel(5)
    E:TriggerBurst()
    ok("nothing read", READS == 0)
    E:Open()
    place()
    E:Refresh()
    ok("read while open", READS > 0)
    E:Close()
    local before = READS
    NOW = NOW + 0.1
    btn:GetScript("OnUpdate")(btn, 0.1)
    E:Refresh()
    ok("nothing read after closing", READS == before)
  `);
});

// ---- the button ----------------------------------------------------------------

test('the button is her face alone, asleep up to the default and awake past it', () => {
  check(`
    ${OPEN()}
    local function face()
      local out, seen = {}, {}
      for _, t in ipairs(drawn(E.btnCanvas, P .. "veil")) do
        local key = cellOf(t)
        local tc = t.texCoords
        ok("cut to the face", math.abs((tc[2] - tc[1]) * 2048 - 111) < 0.01 and math.abs((tc[4] - tc[3]) * 2048 - 149) < 0.01)
        if not seen[key] then seen[key] = true out[#out + 1] = key end
      end
      table.sort(out)
      return table.concat(out, " ")
    end
    for _, i in ipairs({ 1, 2 }) do
      settle(i)
      ok("level " .. i .. ": " .. face(), face() == "c4L0 c4R0")
    end
    for _, i in ipairs({ 3, 4, 5 }) do
      settle(i)
      ok("level " .. i .. ": " .. face(), face() == "s5E0 s5L0 s5R0")
    end
  `);
});

test('the pips under her face are lavender, and orange to red past the default', () => {
  const PIPS = `
    local function pips()
      local out = {}
      for _, t in ipairs(drawn(E.btnCanvas)) do
        local x, y = at(t)
        if t.h == 2 and y == 21.5 then
          local c = t.vertexColor
          out[#out + 1] = { x, string.format("%02x%02x%02x", math.floor(c[1] * 255 + 0.5),
            math.floor(c[2] * 255 + 0.5), math.floor(c[3] * 255 + 0.5)) }
        end
      end
      table.sort(out, function(a, b) return a[1] < b[1] end)
      for i = 1, #out do out[i] = out[i][2] end
      return table.concat(out, " ")
    end
  `;
  check(`
    ${OPEN()}
    ${PIPS}
    settle(1)
    ok("calm: " .. pips(), pips() == "a884d8 322844 322844 322844 322844")
    settle(2)
    ok("the default: " .. pips(), pips() == "f6ecff f6ecff 322844 322844 322844")
    settle(4)
    local past = {}
    for col in pips():gmatch("%x+") do past[#past + 1] = col end
    ok("past: " .. pips(), past[1] == "a884d8" and past[2] == "a884d8" and past[3]:sub(1, 2) == "ff"
      and past[4]:sub(1, 2) == "ff" and past[5] == "322844")
  `);
  check(`
    ${OPEN(levels(4))}
    ${PIPS}
    E:Refresh()
    ok("Automatic: " .. pips(), pips() == "b490e0 b490e0 b490e0 b490e0")
  `);
});

test('her face breathes on the button only while she thinks', () => {
  check(`
    ${OPEN()}
    ${MOTION}
    local btn = ns.Window.frame.effortBtn
    local function picture()
      local out = {}
      for _, t in ipairs(drawn(E.btnCanvas, P .. "veil")) do
        out[#out + 1] = string.format("%s:%.3f", cellOf(t), alpha(t))
      end
      return table.concat(out, " ")
    end
    ok("at rest no frame loop", btn:GetScript("OnUpdate") == nil)
    ok("at rest one breath: " .. picture(), not picture():find("%a%d%a1"))
    think()
    ok("thinking", btn:GetScript("OnUpdate") ~= nil)
    local seen, n, other = {}, 0, false
    for _ = 1, 8 do
      NOW = NOW + 0.2
      btn:GetScript("OnUpdate")(btn, 0.2)
      other = other or picture():find("%a%d%a1") ~= nil
      if not seen[picture()] then seen[picture()] = true n = n + 1 end
    end
    ok("breathes: " .. n, n > 3 and other)
    answered()
    ok("rests again", btn:GetScript("OnUpdate") == nil)
    ok("back to one breath", not picture():find("%a%d%a1"))
  `);
});

// ---- surfaces, rest, fallback, packaging ---------------------------------------

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      NOW = NOW + 5
      E:Refresh()
      local function shows(where)
        ok(where .. " panel", E.panel.artBox:IsShown() and depths() == "s5")
        ok(where .. " button", E.btn:IsShown() and #drawn(E.btnCanvas, P .. "veil") > 0)
      end
      ok("${mode} mode", ns.Theme.mode == "${mode}")
      shows("Companion Window")
      E:Close()
      ns.Window:Collapse()
      ok("collapsed", ns.Window:IsCollapsed())
      E:Open()
      shows("Compact HUD")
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
    local panels, buttons = E.panelDrawCount, E.btnDrawCount
    NOW = NOW + 60
    ok("nothing drawn", E.panelDrawCount == panels and E.btnDrawCount == buttons)
  `);
});

test('any missing game picture brings back the plain bar and list', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game = "Interface\\\\AddOns\\\\", {}
    for _, val in pairs(E.looks.drowned_seance.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("it uses the game's caustic and star: " .. #game, #game == 2)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, #drawn(E.btnCanvas, P .. "veil") == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
  `);
});

test('the packaged app installs the new pictures', (t) => {
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.drowned_seance.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  // glow.tga is the picker's shared one.
  const own = [...new Set(Object.values(named))].filter((f) => f !== 'assets/effort/glow.tga').sort();
  assert.deepEqual(own, ['bead', 'flame', 'ring', 'veil', 'wax', 'waxlight'].map((n) => `assets/effort/drowned_seance_${n}.tga`));
  const files = addonFiles(ADDON_SRC);
  const mine = Object.fromEntries(own.map((rel) => [rel, files[rel]]));

  // The same round trip the packaged .exe does: embed, then unpack and install.
  const code = serializeEmbeddedAddonFiles(mine).replace('export const addonFiles =', 'const addonFiles =');
  const unpacked = vm.runInNewContext(`${code}\naddonFiles();`, { Buffer, inflateSync });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-seance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  writeAddonFiles(wowDir, unpacked);
  for (const rel of own) {
    const installed = fs.readFileSync(path.join(wowPaths(wowDir).addonDir, ...rel.split('/')));
    assert.ok(installed.equals(fs.readFileSync(path.join(ADDON_SRC, ...rel.split('/')))), `${rel} installed intact`);
  }
});
