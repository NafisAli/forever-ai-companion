// Korgath's Effort Look, War-Forge Braziers (#156): five ranks of brazier in
// front of an Orc fortress. Up to the default the fires burn in step; past it
// they break ranks and turn white-hot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_SRC } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { encodeTga32, lookAssets } from '../scripts/gen-effort-assets.mjs';
import { runUiLua } from './wow-ui-harness.js';

const OWN = path.join(ADDON_SRC, 'assets', 'effort');

const levels = (n, d) => {
  const lv = Array.from({ length: n }, (_, i) => `{ id = "l${i + 1}", name = "Level ${i + 1}" }`);
  return `{ model = "m",${d ? ` default = "l${d}",` : ''} levels = { ${lv.join(', ')} } }`;
};

const OPEN = (spec = levels(5, 2), theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  ns.Personas:Set("korgath")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local P = "war_forge_braziers_"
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
  -- Which of the look's named pictures a texture shows, by its crop: "b3f" is
  -- the firelight of the third rank's brazier.
  local function name(t)
    for key, val in pairs(E.looks.war_forge_braziers.textures) do
      if type(val) == "table" and val[1] == t.texture and t.texCoords and math.abs(val[2] - t.texCoords[1]) < 1e-6
        and math.abs(val[4] - t.texCoords[3]) < 1e-6 then return key:sub(#P + 1) end
    end
  end
  local function x(t) return t.points[1].x end
  -- The braziers of a canvas, left to right: rank and middle.
  local function braziers(canvas)
    local out = {}
    for _, t in ipairs(drawn(canvas, P .. "iron")) do
      local rank = (name(t) or ""):match("^b(%d)$")
      if rank then out[#out + 1] = { rank = tonumber(rank), x = x(t) } end
    end
    table.sort(out, function(a, b) return a.x < b.x end)
    return out
  end
  local function columns(canvas)
    local out = {}
    for k, one in ipairs(braziers(canvas)) do out[k] = one.x end
    return out
  end
  -- The flames of a canvas, per brazier from the left: each one's frame of the
  -- loop (0..15), whether it is mirrored, whether it is from the white-hot ramp
  -- and how strongly it shows. \`cols\` are the braziers' middles.
  local function flames(canvas, cols)
    local out = {}
    for k = 1, #cols do out[k] = {} end
    for _, t in ipairs(drawn(canvas, P .. "fire.tga")) do
      local tc, near = t.texCoords, 1
      for k = 2, #cols do
        if math.abs(x(t) - cols[k]) < math.abs(x(t) - cols[near]) then near = k end
      end
      local cell = math.floor(math.min(tc[1], tc[2]) * 1024 / 96)
      local frame = math.floor(tc[3] * 1024 / 160) * 4 + cell % 4
      table.insert(out[near], { frame = frame, mirrored = tc[1] > tc[2], hot = cell >= 4, a = alpha(t) })
    end
    return out
  end
  -- What a fire shows, without its colours: which frames, and which way round.
  local function frames(list)
    local seen, out = {}, {}
    for _, f in ipairs(list) do
      local key = f.frame .. (f.mirrored and "m" or "")
      if not seen[key] then
        seen[key] = true
        out[#out + 1] = key
      end
    end
    table.sort(out)
    return table.concat(out, " ")
  end
  -- How much of a fire is white-hot, 0..1.
  local function whiteness(list)
    local hot, all = 0, 0
    for _, f in ipairs(list) do
      all = all + f.a
      if f.hot then hot = hot + f.a end
    end
    return all > 0 and hot / all or 0
  end
  -- Picks a level and draws it once the fires have caught.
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

test('Korgath has War-Forge Braziers: one brazier per level, from the watch-fire to the pyre', () => {
  check(`
    ${OPEN()}
    local GAP = { [3] = 96, [4] = 74, [5] = 60 }
    local RANKS = { [3] = "1,3,5", [4] = "1,2,4,5", [5] = "1,2,3,4,5" }
    local SPEC = { [3] = ${levels(3, 1)}, [4] = ${levels(4, 2)}, [5] = ${levels(5, 4)} }
    E:Open()
    ok("Korgath's own look", E:CurrentLookId() == "war_forge_braziers" and E.panel.artBox:IsShown())
    for n = 3, 5 do
      ns.Live:SetEffort(SPEC[n])
      for i = 1, n do
        settle(i)
        local where = n .. " levels, level " .. i .. ": "
        local b, ranks = braziers(E.artCanvas), {}
        for k, one in ipairs(b) do
          ranks[k] = one.rank
          local col = 162 + (k - (n + 1) / 2) * GAP[n]
          ok(where .. "brazier " .. k .. " in its column", math.abs(one.x - col) < 1.5)
          ok(where .. "name under brazier " .. k, math.abs(E.panel.artBox.hits[k].nameFS.points[1].x - col) < 0.01)
        end
        ok(where .. "ranks " .. table.concat(ranks, ","), table.concat(ranks, ",") == RANKS[n])
      end
    end
  `);
});

test('up to the default all fires show the same frame at the same moment; past it they break ranks', () => {
  check(`
    ${OPEN(levels(5, 3))}
    E:Open()
    for level = 1, 5 do
      settle(level)
      -- All keep step up to the default; past it only the first three do.
      local together = math.min(level, 3)
      local differed = 0
      NOW = NOW + 5
      for moment = 1, 6 do
        NOW = NOW + 0.217
        E:Refresh()
        local f = flames(E.artCanvas, columns(E.artCanvas))
        for k = 1, 5 do
          ok(level .. ": fire " .. k .. " burns only if picked", (#f[k] > 0) == (k <= level))
        end
        for k = 2, together do
          ok(level .. " at " .. moment .. ": fire " .. k .. " in step: " .. frames(f[k]) .. " / " .. frames(f[1]),
            frames(f[k]) == frames(f[1]))
        end
        for k = 4, level do
          if frames(f[k]) ~= frames(f[1]) then differed = differed + 1 end
          for j = 4, k - 1 do
            ok(level .. " at " .. moment .. ": fires " .. j .. " and " .. k .. " each on their own", frames(f[j]) ~= frames(f[k]))
          end
        end
      end
      if level > 3 then
        ok(level .. ": past the default the ranks break: " .. differed, differed >= 6 * (level - 3) - 1)
      end
    end
  `);
});

// A hot fire runs faster, so it drifts off the others by pace alone. It also has
// its own start: at strain 0.8 the paces line up every 16 / 5.6 seconds.
test('past the default a fire is on its own even at the instant its pace lines up with the others', () => {
  check(`
    ${OPEN(levels(5, 4))}
    E:Open()
    settle(5)
    NOW = 1000
    E:Refresh()
    local f = flames(E.artCanvas, columns(E.artCanvas))
    ok("the calm ones in step", frames(f[4]) == frames(f[1]))
    ok("the hot one apart: " .. frames(f[5]) .. " / " .. frames(f[1]), frames(f[5]) ~= frames(f[1]))
  `);
});

// What shows the forge strained while level `i` of five is picked.
const STRAIN = `
  local function strain(i)
    local cols = columns(E.artCanvas)
    local sky, iron, shaken = 0, 0, 0
    for _, t in ipairs(drawn(E.artCanvas, "glow.tga")) do
      if math.abs(t.w - 280) < 0.01 and math.abs(t.h - 120) < 0.01 then sky = alpha(t) end
    end
    for _, t in ipairs(drawn(E.artCanvas, P .. "iron")) do
      if (name(t) or ""):match("^b%dh$") and math.abs(x(t) - cols[i]) < 1.5 then iron = alpha(t) end
    end
    for k = 1, #cols do
      shaken = shaken + math.abs(cols[k] - (162 + (k - (#cols + 1) / 2) * 60))
    end
    return {
      white = whiteness(flames(E.artCanvas, cols)[i]),
      iron = iron,
      sky = sky,
      cinders = #drawn(E.artCanvas, P .. "spark"),
      smoke = #drawn(E.artCanvas, "Smoke_Puffy_Mask"),
      shaken = shaken,
    }
  end
`;

test('past the default the fires turn white-hot one step per level, and the forge is more strained at every step', () => {
  for (const d of [1, 2, 3, 4]) {
    check(`
      ${OPEN(levels(5, d))}
      ${STRAIN}
      E:Open()
      local calm
      for i = 1, ${d} do
        settle(i)
        local s = strain(i)
        ok("no strain at " .. i, s.white == 0 and s.iron == 0 and s.sky == 0 and s.smoke == 0 and s.shaken < 0.001)
        calm = s
      end
      ok("a few cinders when calm: " .. calm.cinders, calm.cinders == 12)
      local before = calm
      for i = ${d} + 1, 5 do
        settle(i)
        local s = strain(i)
        ok("whiter at " .. i .. ": " .. s.white, s.white > before.white + 0.05)
        ok("iron glows at " .. i .. ": " .. s.iron, s.iron > before.iron)
        ok("redder sky at " .. i, s.sky > before.sky)
        ok("more cinders at " .. i .. ": " .. s.cinders, s.cinders > before.cinders)
        ok("smoke at " .. i .. ": " .. s.smoke, s.smoke > 0 and s.smoke >= before.smoke)
        before = s
      end
      ok("white-hot at the top: " .. before.white, before.white > (${d} < 4 and 0.999 or 0.6))
      ok("the forge shakes at the top: " .. before.shaken, before.shaken > 0.05)
    `);
  }
});

test('when the default is unknown there is no strain at any level, and the fires stay in step', () => {
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    for i = 1, 5 do
      settle(i)
      local s = strain(i)
      ok("no strain at " .. i, s.white == 0 and s.iron == 0 and s.sky == 0 and s.smoke == 0 and s.shaken < 0.001)
      ok("calm cinders at " .. i .. ": " .. s.cinders, s.cinders == 12)
      local f = flames(E.artCanvas, columns(E.artCanvas))
      for k = 2, i do ok(i .. ": fire " .. k .. " in step", frames(f[k]) == frames(f[1])) end
    end
    -- Automatic: all five burn, in step.
    settle(0)
    local f = flames(E.artCanvas, columns(E.artCanvas))
    for k = 1, 5 do ok("automatic: fire " .. k, #f[k] > 0 and frames(f[k]) == frames(f[1]) and whiteness(f[k]) == 0) end
  `);
});

test('raising the level lights the braziers one after another; with motion off they are lit at once', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(1)
    local cols = columns(E.artCanvas)
    local function burning()
      local f, out = flames(E.artCanvas, cols), ""
      for k = 1, 5 do out = out .. (#f[k] > 0 and "1" or "0") end
      return out
    end
    local function after(dt)
      NOW = NOW + dt
      E.panel:GetScript("OnUpdate")(E.panel, dt)
      return burning()
    end
    E:PickLevel(5)
    ok("the first step: " .. after(0.05), burning() == "11000")
    ok("the second: " .. after(0.1), burning() == "11100")
    ok("all: " .. after(0.3), burning() == "11111")
    ok("sparks fly as they catch", #drawn(E.artCanvas, P .. "spark") > 100)
    after(1)
    E:PickLevel(1)
    ok("they die down: " .. after(0.1), burning() == "11111")
    ok("gone: " .. after(0.3), burning() == "10000")
  `);
  check(`
    DaylightUI.API.MotionOn = function() return false end
    ${OPEN(levels(5, 2), 'daylight')}
    E:Open()
    E:PickLevel(1)
    E:PickLevel(5)
    ok("no frames", not E:MotionOn() and E.panel:GetScript("OnUpdate") == nil)
    local f = flames(E.artCanvas, columns(E.artCanvas))
    for k = 1, 5 do ok("fire " .. k, #f[k] > 0) end
  `, { daylight: true });
});

test('the button shows the third brazier and its fire: white-hot past the default, bone and bronze pips below it', () => {
  check(`
    ${OPEN()}
    E:Open()
    local function layers()
      local out = {}
      for _, t in ipairs(drawn(E.btnCanvas, P .. "iron")) do out[#out + 1] = name(t) end
      table.sort(out)
      return table.concat(out, " ")
    end
    local function fire() return flames(E.btnCanvas, { 12 })[1] end
    -- The pips are the 2 high pieces of flat colour, left to right.
    local function pips()
      local list, out = {}, {}
      for _, t in ipairs(drawn(E.btnCanvas, "WHITE8X8")) do
        if math.abs(t.h - 2) < 0.01 then list[#list + 1] = t end
      end
      table.sort(list, function(a, b) return x(a) < x(b) end)
      for i, t in ipairs(list) do
        local v = t.vertexColor
        out[i] = string.format("%02x%02x%02x", math.floor(v[1] * 255 + 0.5), math.floor(v[2] * 255 + 0.5),
          math.floor(v[3] * 255 + 0.5))
      end
      return table.concat(out, " ")
    end
    settle(1)
    ok("calm iron: " .. layers(), layers() == "b3 b3e b3f")
    ok("hearth fire", #fire() > 0 and whiteness(fire()) == 0)
    ok("bone below the default: " .. pips(), pips() == "c29a74 3c2e26 3c2e26 3c2e26 3c2e26")
    settle(2)
    ok("pale at the default: " .. pips(), pips() == "fff0d8 fff0d8 3c2e26 3c2e26 3c2e26")
    settle(5)
    ok("red-hot iron: " .. layers(), layers() == "b3 b3e b3f b3h")
    ok("white-hot fire: " .. whiteness(fire()), whiteness(fire()) > 0.999)
    -- Past the default the pips run from orange to red, shared with every look.
    ok("strain pips: " .. pips(), pips():sub(1, 13) == "c29a74 c29a74" and not pips():find("3c2e26", 1, true)
      and not pips():find("fff0d8", 1, true))
    ns.Live:SetEffort(${levels(4)})
    settle(0)
    ok("bronze on automatic: " .. pips(), pips() == "d2ab84 d2ab84 d2ab84 d2ab84")
  `);
});

// Marks the chat as waiting for an answer.
const ASK = 'ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })';

test('while a question is pending more cinders rise, and the answer flashes on the button', () => {
  check(`
    ${OPEN()}
    E:Open()
    settle(2)
    local function cinders() return #drawn(E.artCanvas, P .. "spark") end
    ok("calm: " .. cinders(), cinders() == 12)
    ${ASK}
    E:Refresh()
    ok("thinking: " .. cinders(), cinders() == 20)
    ok("no flash yet", #drawn(E.btnCanvas, "star4") == 0)
    ns.Core:ApplyReply({ id = "q", ok = true, text = "Done." })
    NOW = NOW + 0.2
    ns.Window.frame.effortBtn:GetScript("OnUpdate")(ns.Window.frame.effortBtn, 0.2)
    ok("the answer flashes", #drawn(E.btnCanvas, "star4") == 1)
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
        ok(where .. " panel", E.panel.artBox:IsShown() and #braziers(E.artCanvas) == 5)
        ok(where .. " button", E.btn:IsShown() and #braziers(E.btnCanvas) == 1)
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

test('without one of its game pictures the plain bar and list appear', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game, seen = "Interface\\\\AddOns\\\\", {}, {}
    for _, val in pairs(E.looks.war_forge_braziers.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own and not seen[path] then
        seen[path] = true
        game[#game + 1] = path
      end
    end
    ok("three tower tiles, the smoke and the flash: " .. #game, #game == 5)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok(path .. ": plain list", E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok(path .. ": plain button", #drawn(E.btnCanvas, P) == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
    ns.EffortDraw.Tex.ClearProbeCache()
    E:Refresh()
    ok("back when they are there", E.panel.artBox:IsShown())
  `);
});

// ---- Its own pictures -------------------------------------------------------

const mine = async () => Object.entries(await lookAssets()).filter(([name]) => name.startsWith('war_forge_braziers_'));
const tga = (name) => fs.readFileSync(path.join(OWN, `war_forge_braziers_${name}.tga`));

// The bytes of a box of a 1024 x 1024 sheet, and its alpha as rows.
const pixels = (file, x0, y0, w, h) => Buffer.concat(Array.from({ length: h }, (_, y) =>
  file.subarray(18 + ((y0 + y) * 1024 + x0) * 4, 18 + ((y0 + y) * 1024 + x0 + w) * 4)));
const alphas = (file, x0, y0, w, h) => Array.from({ length: h }, (_, y) =>
  Array.from({ length: w }, (_, x) => file[18 + ((y0 + y) * 1024 + x0 + x) * 4 + 3]));
const count = (file, x0, y0, w, h, over) => alphas(file, x0, y0, w, h).flat().filter((a) => a > over).length;

test('every picture of the look is what its script makes, on power-of-two sheets', async () => {
  const assets = await mine();
  assert.deepEqual(assets.map(([name]) => name.replace('war_forge_braziers_', '')).sort(), ['fire', 'iron', 'marker', 'spark']);
  for (const [name, spec] of assets) {
    for (const side of [spec.w, spec.h]) assert.equal(side & (side - 1), 0, `${name}: ${spec.w} x ${spec.h}`);
    const committed = fs.readFileSync(path.join(OWN, `${name}.tga`));
    assert.ok(committed.equals(encodeTga32(spec.w, spec.h, spec.fn)), `${name}.tga matches its generator`);
  }
});

test('the iron sheet has five ranks of brazier in four layers each and the chain in three, none touching', () => {
  const iron = tga('iron');
  const tops = [];
  for (let rank = 0; rank < 5; rank++) {
    const [cold, fire, hot, emit] = [0, 1, 2, 3].map((layer) => count(iron, layer * 210, rank * 178, 208, 176, 8));
    assert.ok(cold > 5000, `rank ${rank + 1}: cold iron (${cold})`);
    assert.ok(fire > 4000 && fire < cold, `rank ${rank + 1}: firelight on the iron, without its outline (${fire})`);
    assert.ok(hot > 4000 && hot < cold, `rank ${rank + 1}: the red-hot mask (${hot})`);
    assert.ok(emit > 100 && emit < cold / 4, `rank ${rank + 1}: only vents and eyes glow (${emit})`);
    tops.push(alphas(iron, 0, rank * 178, 208, 176).findIndex((row) => row.some((a) => a > 128)));
  }
  // Taller horns with every rank.
  for (let k = 1; k < 5; k++) assert.ok(tops[k] < tops[k - 1], `horns: ${tops}`);
  for (let layer = 0; layer < 3; layer++) assert.ok(count(iron, layer * 182, 890, 180, 48, 128) > 500, `chain layer ${layer}`);
  for (let rank = 1; rank < 5; rank++) assert.equal(count(iron, 0, rank * 178 - 2, 1024, 2, 0), 0, 'gutter between the ranks');
});

test('the fire is a loop of 16 frames in two colour ramps of one shape', () => {
  const fire = tga('fire');
  const frame = (ramp, f) => pixels(fire, ramp * 384 + (f % 4) * 96, Math.floor(f / 4) * 160, 96, 160);
  const apart = (a, b) => {
    let sum = 0;
    for (let o = 3; o < a.length; o += 4) sum += Math.abs(a[o] - b[o]);
    return sum / (a.length / 4);
  };
  const steps = Array.from({ length: 16 }, (_, f) => apart(frame(0, f), frame(0, (f + 1) % 16)));
  assert.ok(steps.every((s) => s > 1), `every frame differs from the next: ${steps.map((s) => s.toFixed(1))}`);
  assert.ok(steps[15] < 1.5 * Math.max(...steps.slice(0, 15)), `the last frame leads back into the first: ${steps[15]}`);
  for (let f = 0; f < 16; f++) {
    const hearth = frame(0, f), white = frame(1, f);
    assert.equal(apart(hearth, white), 0, `frame ${f}: one shape`);
    let lit = 0, blue = 0, whiter = 0;
    for (let o = 0; o < hearth.length; o += 4) {
      if (hearth[o + 3] < 200) continue;
      lit++;
      blue += hearth[o];
      whiter += white[o];
    }
    assert.ok(whiter / lit > blue / lit + 30, `frame ${f}: the second ramp is whiter`);
  }
});

test('it cuts its sheets half a pixel inside each cell', () => {
  check(`
    ${OPEN()}
    E:Open()
    local function half(v) return math.abs(v * 1024 % 1 - 0.5) < 1e-6 end
    for _, level in ipairs({ 1, 5 }) do
      settle(level)
      for _, sheet in ipairs({ P .. "iron", P .. "fire.tga" }) do
        ok("draws " .. sheet, #drawn(E.artCanvas, sheet) > 0)
        for _, t in ipairs(drawn(E.artCanvas, sheet)) do
          for k = 1, 4 do ok(sheet .. " " .. t.texCoords[k] * 1024, half(t.texCoords[k])) end
        end
      end
    end
  `);
});

test('every picture of its own that the look names is one its script makes, and the app ships it', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = (await mine()).map(([name]) => `assets/effort/${name}.tga`);
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.war_forge_braziers.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  assert.deepEqual([...new Set(Object.values(named))].sort(), want.sort());
  for (const rel of want) assert.ok(files[rel], `${rel} is packaged`);
});
