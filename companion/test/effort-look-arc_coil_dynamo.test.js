// Fizzi's Effort Look, the Arc-Coil Dynamo Rack (#116): one cog per level on a
// staircase, one clock for all of them, strain past the default.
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
  ns.Personas:Set("fizzi")
  ns.Chats:Init()
  -- The mock takes vertex offsets and forgets them. They are how a turned
  -- picture reaches the game, so every texture keeps its own here.
  local create = CreateFrame
  CreateFrame = function(...)
    local f = create(...)
    local make = f.CreateTexture
    rawset(f, "CreateTexture", function(self, ...)
      local t = make(self, ...)
      local _, layer, _, sublevel = ...
      rawset(t, "layer", layer)
      rawset(t, "sublevel", sublevel)
      rawset(t, "SetVertexOffset", function(tex, v, x, y)
        local o = rawget(tex, "offsets") or {}
        rawset(tex, "offsets", o)
        o[v] = { x, y }
      end)
      rawset(t, "SetDesaturated", function(tex, on) rawset(tex, "desaturated", on) end)
      return t
    end)
    return f
  end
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
  -- The cogs of a canvas, left to right: each has a spoked wheel (a red-hot one
  -- draws it again, on the same spot). The angle is read back from where the game
  -- was told to put the picture's corner.
  local function cogs(canvas)
    local out, at = {}, {}
    for _, t in ipairs(drawn(canvas, "arc_coil_dynamo_spokes")) do
      local spot = t.points[1].x .. " " .. t.points[1].y
      if not at[spot] then
      at[spot] = true
      local o = t.offsets and t.offsets[1] or { 0, 0 }
      local x, y = o[1] - t.w / 2, o[2] + t.w / 2
      local atan2 = math.atan2 or math.atan
      out[#out + 1] = {
        x = t.points[1].x, y = -t.points[1].y, size = t.w,
        angle = atan2((x + y) / t.w, (y - x) / t.w),
        grey = t.desaturated and true or false,
      }
      end
    end
    table.sort(out, function(a, b) return a.x < b.x end)
    return out
  end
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
    ${body}
    RESULT = table.concat(bad, "; ")
  `, opts);
  assert.equal(out, '', `failed checks: ${out}`);
}

test('Fizzi has the Arc-Coil Dynamo Rack: one cog per level on a staircase, those above the picked one parked and grey', () => {
  for (const n of [3, 4, 5]) {
    check(`
      ${OPEN(levels(n, 2))}
      E:Open()
      ok("Fizzi's own look", E:CurrentLookId() == "arc_coil_dynamo" and E.panel.artBox:IsShown())
      settle(2)
      local list = cogs(E.artCanvas)
      ok("a cog per level: " .. #list, #list == ${n})
      ok("the first two up and down", list[1].y == 52 and list[2].y == 34)
      for i = 3, ${n} do
        ok("cog " .. i .. " parked 14 lower", list[i].y == (i % 2 == 1 and 52 or 34) + 14)
        ok("cog " .. i .. " grey", list[i].grey)
      end
      ok("engaged cogs in colour", not list[1].grey and not list[2].grey)
      -- Each level's click column is centred on its cog.
      for i = 1, ${n} do
        local hit = E.panel.artBox.hits[i]
        ok("column " .. i, math.abs(hit.points[1].x + hit:GetWidth() / 2 - list[i].x) <= 1)
      end
      ok("the button is one cog", #cogs(E.btnCanvas) == 1)
    `);
  }
});

// The game's cog has eight teeth, one of them at angle 0 of the picture. Two
// cogs are in mesh when, along the line between their hubs, the tooth of one is
// half a tooth from the tooth of the other. `misfit` is how far from that they
// are, in degrees of the 45 one tooth takes: 0 fits, 22.5 is tooth on tooth.
const MESH = `
  local atan2 = math.atan2 or math.atan
  local PITCH = math.pi / 4
  local function misfit(a, b)
    local line = atan2(b.y - a.y, b.x - a.x)
    local sum = (a.angle - line) % PITCH + (b.angle - (line + math.pi)) % PITCH
    local off = (sum - PITCH / 2) % PITCH
    return math.min(off, PITCH - off) * 180 / math.pi
  end
  -- The worst pair among the engaged cogs, which lead the list.
  local function worst(engaged)
    local list, out = cogs(E.artCanvas), 0
    for i = 2, engaged do out = math.max(out, misfit(list[i - 1], list[i])) end
    return out
  end
  local function thinking(on)
    local msgs = ns.Chats:Current().messages
    if on then msgs[#msgs + 1] = { role = "assistant", text = "", status = "pending" }
    else msgs[#msgs] = nil end
  end
  -- Turns the train for a while and returns the worst fit seen, and how far the
  -- first cog turned in the last frame.
  local function run(engaged, frames)
    local out, before, step = 0, nil, 0
    for _ = 1, frames do
      before = cogs(E.artCanvas)[1].angle
      frame(0.11)
      step = (cogs(E.artCanvas)[1].angle - before) % (2 * math.pi)
      out = math.max(out, worst(engaged))
    end
    return out, step
  end
`;

test('teeth fit at every speed, including cogs that join later', () => {
  for (const n of [3, 4, 5]) {
    // Calm: the default is the top level, so nothing is strained.
    check(`
      ${OPEN(levels(n, n))}
      ${MESH}
      E:Open()
      settle(2)
      local off, slow = run(2, 40)
      ok("below the default: " .. off, off < 0.5)
      ok("turning", slow > 0.01)
      -- Join the others while the train is running.
      settle(${n})
      ok("the new cogs as they arrive: " .. worst(${n}), worst(${n}) < 0.5)
      local off2, prime = run(${n}, 40)
      ok("at the default: " .. off2, off2 < 0.5)
      ok("faster at the default than below it", prime > slow)
      thinking(true)
      local off3, quick = run(${n}, 40)
      ok("thinking: " .. off3, off3 < 0.5)
      ok("faster while thinking", quick > prime * 2)
    `);
    // Automatic, which the picker has only when the default is unknown.
    check(`
      ${OPEN(levels(n))}
      ${MESH}
      E:Open()
      settle()
      local off, lazy = run(${n}, 40)
      ok("automatic: " .. off, off < 0.5)
      settle(${n} - 1)
      local off2, low = run(${n} - 1, 40)
      ok("an unstrained level: " .. off2, off2 < 0.5)
      ok("slowest on automatic: " .. lazy .. " against " .. low, lazy < low)
      settle(${n})
      ok("the last cog joins in step: " .. worst(${n}), worst(${n}) < 0.5)
    `);
    // Strained: faster, catching and slipping, crooked and shaking.
    check(`
      ${OPEN(levels(n, 1))}
      ${MESH}
      E:Open()
      settle(2)
      local off = run(2, 120)
      ok("strained: " .. off, off < 0.5)
      settle(${n})
      ok("the new cogs as they arrive: " .. worst(${n}), worst(${n}) < 0.5)
      local off2 = run(${n}, 200)
      ok("top level: " .. off2, off2 < 0.5)
      thinking(true)
      local off3 = run(${n}, 200)
      ok("top level thinking: " .. off3, off3 < 0.5)
    `);
    // Automatic, which the picker has only when the default is unknown.
    check(`
      ${OPEN(levels(n))}
      ${MESH}
      E:Open()
      settle()
      local off, lazy = run(${n}, 40)
      ok("automatic: " .. off, off < 0.5)
      settle(${n} - 1)
      local off2, low = run(${n} - 1, 40)
      ok("an unstrained level: " .. off2, off2 < 0.5)
      ok("slowest on automatic: " .. lazy .. " against " .. low, lazy < low)
      settle(${n})
      ok("the last cog joins in step: " .. worst(${n}), worst(${n}) < 0.5)
    `);
    // Strained: the cogs past the default sit a little crooked on purpose, so
    // they fit only nearly. A cog on a clock of its own would reach 22.5.
    check(`
      ${OPEN(levels(n, 1))}
      ${MESH}
      E:Open()
      settle(2)
      local off = run(2, 120)
      ok("strained: " .. off, off < 16)
      settle(${n})
      local off2 = run(${n}, 200)
      ok("top level: " .. off2, off2 < 16)
      thinking(true)
      local off3 = run(${n}, 200)
      ok("top level thinking: " .. off3, off3 < 16)
    `);
  }
});

// The game fixes no order between textures of one draw slot, and the eight copies
// of a cog only average out to the picture when each is laid over the one before.
test('the eight copies of a cog are laid in consecutive draw slots, under its wheel and over its shadow', () => {
  check(`
    ${OPEN(levels(5, 2))}
    E:Open()
    local LAYER = { BACKGROUND = 0, BORDER = 1, ARTWORK = 2, OVERLAY = 3 }
    -- Where a texture stands in the drawing order of its canvas.
    local function slot(canvas, t)
      return (t.parent.level - canvas.root.level - 1) * 60 + LAYER[t.layer] * 15 + t.sublevel + 7
    end
    local function check(canvas, where)
      local used = {}
      for _, t in ipairs(drawn(canvas)) do used[slot(canvas, t)] = (used[slot(canvas, t)] or 0) + 1 end
      local below = -1 -- the top of the cog to the left
      for i, cog in ipairs(cogs(canvas)) do
        local copies, shadow, wheel, shine = {}, nil, nil, nil
        for _, t in ipairs(drawn(canvas)) do
          local p, file = t.points[1], t.texture or ""
          if p.x == cog.x and -p.y == cog.y then
            if file:find("Mechanical_Circular_Frame", 1, true) and rawget(t, "blend") == "BLEND" then
              copies[#copies + 1] = t
            elseif file:find("_spokes", 1, true) and rawget(t, "blend") == "BLEND" then
              wheel = slot(canvas, t)
            elseif file:find("_shine", 1, true) then
              shine = slot(canvas, t)
            end
          elseif p.x == cog.x and file:find("_cogshadow", 1, true) then
            shadow = slot(canvas, t)
          end
        end
        local name = where .. " cog " .. i
        ok(name .. " has eight copies: " .. #copies, #copies == 8)
        -- Averaged: the k-th copy laid down shows at 1/k of the cog's alpha.
        table.sort(copies, function(a, b) return a.vertexColor[4] > b.vertexColor[4] end)
        for k, t in ipairs(copies) do
          ok(name .. " copy " .. k .. " shows 1/" .. k, math.abs(t.vertexColor[4] * k - copies[1].vertexColor[4]) < 1e-9)
          ok(name .. " copy " .. k .. " at " .. slot(canvas, t), slot(canvas, t) == slot(canvas, copies[1]) + k - 1)
          ok(name .. " copy " .. k .. " has its slot to itself", used[slot(canvas, t)] == 1)
        end
        if #copies == 8 then
          local first, last = slot(canvas, copies[1]), slot(canvas, copies[8])
          ok(name .. " above the cog before it", first > below)
          ok(name .. " above its shadow", not shadow or (shadow < first and shadow > below))
          ok(name .. " under its wheel and shine", wheel > last and shine > wheel)
          below = shine
        end
      end
    end
    for _, level in ipairs({ 1, 2, 5 }) do
      settle(level)
      check(E.artCanvas, "level " .. level)
      check(E.btnCanvas, "button " .. level)
    end
  `);
});

test('one clock drives all cogs: neighbours turn against each other by the same amount', () => {
  check(`
    ${OPEN(levels(5, 5))}
    ${MESH}
    E:Open()
    settle(5)
    for _ = 1, 30 do
      local before = cogs(E.artCanvas)
      frame(0.13)
      local after = cogs(E.artCanvas)
      local first = (after[1].angle - before[1].angle) % (2 * math.pi)
      for i = 2, 5 do
        local turn = (after[i].angle - before[i].angle) % (2 * math.pi)
        local want = i % 2 == 1 and first or (2 * math.pi - first)
        ok("cog " .. i .. " turns " .. turn .. " not " .. want, math.abs(turn - want) < 1e-6)
      end
    end
    -- Closing and opening again does not reset the train.
    local angle = cogs(E.artCanvas)[1].angle
    E:Close()
    NOW = NOW + 9
    E:Open()
    ok("kept its place", math.abs(cogs(E.artCanvas)[1].angle - angle) < 1e-6)
  `);
});

// What strain shows: red-hot cogs (and how strongly the hottest glows), the
// copper rail turning red (its green falls), red arcs and steam.
const STRAIN = `
  local LOOK = E.looks.arc_coil_dynamo
  local function alpha(t) return (t.alpha or 1) * (t.vertexColor[4] or 1) end
  local function hot()
    local n, strongest, at = 0, 0, {}
    for _, t in ipairs(drawn(E.artCanvas, LOOK.textures.arc_coil_dynamo_cog)) do
      local v = t.vertexColor
      if t.desaturated and v[1] > v[2] + 0.2 then
        local spot = t.points[1].x .. " " .. t.points[1].y
        if not at[spot] then at[spot] = true; n = n + 1 end
        strongest = math.max(strongest, alpha(t))
      end
    end
    return n, strongest
  end
  local function railGreen()
    for _, t in ipairs(drawn(E.artCanvas)) do
      if t.w == 264 and t.h == 6 then return t.vertexColor[2] end
    end
  end
  local function redArcs() return #drawn(E.artCanvas, "arc_coil_dynamo_arc_hot") end
  local function steam() return #drawn(E.artCanvas, "ToonSmoke16") end
  local function calm(at)
    ok("no red-hot cog " .. at, hot() == 0)
    ok("no red arc " .. at, redArcs() == 0)
    ok("no steam " .. at, steam() == 0)
    for i, cog in ipairs(cogs(E.artCanvas)) do
      local seat = i % 2 == 1 and 52 or 34
      ok("cog " .. i .. " straight on the rail " .. at, cog.y == seat or cog.y == seat + 14)
    end
  end
`;

test('past the default the rack is more strained at every step, and never up to it or when it is unknown', () => {
  for (const [n, d] of [[3, 1], [4, 2], [5, 1], [5, 3], [5, 4]]) {
    check(`
      ${OPEN(levels(n, d))}
      ${STRAIN}
      E:Open()
      for L = 1, ${d} do
        settle(L)
        calm("at " .. L)
      end
      local count, strength, green = 0, 0, railGreen()
      for L = ${d} + 1, ${n} do
        settle(L)
        local c, a = hot()
        ok("one more red-hot cog at " .. L .. ": " .. c, c == count + 1)
        ok("the hottest glows harder at " .. L, a > strength)
        ok("the rail reddens at " .. L, railGreen() < green)
        ok("red arcs at " .. L, redArcs() > 0)
        count, strength, green = c, a, railGreen()
      end
    `);
  }
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    settle()
    calm("on Automatic")
    local green = railGreen()
    for L = 1, 5 do
      settle(L)
      calm("at " .. L)
      ok("the rail stays copper at " .. L, railGreen() == green)
    end
  `);
});

test('at the top steam escapes and the cogs shake', () => {
  check(`
    ${OPEN(levels(5, 1))}
    ${STRAIN}
    E:Open()
    settle(5)
    ok("steam", steam() > 0)
    local before, moved = cogs(E.artCanvas)[5], false
    for _ = 1, 20 do
      frame(0.11)
      local now = cogs(E.artCanvas)[5]
      if math.abs(now.x - before.x) > 0.3 or math.abs(now.y - before.y) > 0.3 then moved = true end
    end
    ok("shaking", moved)
  `);
});

test('newly engaged cogs climb onto the rail one by one, released ones drop together', () => {
  check(`
    ${OPEN(levels(5, 5))}
    E:Open()
    settle(1)
    local function lows()
      local out = {}
      for i, c in ipairs(cogs(E.artCanvas)) do out[i] = c.y - (i % 2 == 1 and 52 or 34) end
      return out
    end
    E:PickLevel(5)
    frame(0.12)
    local y = lows()
    ok("climbing in turn: " .. table.concat(y, " "), y[2] < y[3] and y[3] < y[4] and y[4] <= y[5] and y[5] > 10)
    frame(1)
    for i, v in ipairs(lows()) do ok("cog " .. i .. " arrived", math.abs(v) < 0.01) end
    E:PickLevel(1)
    frame(0.12)
    y = lows()
    ok("dropping together: " .. table.concat(y, " "), y[2] > 0.5 and y[2] < 13 and math.abs(y[2] - y[3]) < 0.01
      and math.abs(y[3] - y[5]) < 0.01)
    frame(1)
    for i, v in ipairs(lows()) do ok("cog " .. i .. " parked", math.abs(v - (i == 1 and 0 or 14)) < 0.01) end
  `);
});

// Automatic (an unknown default) runs the whole rack, so the first pick after it
// releases cogs that were all on the rail.
test('the cogs released by the first pick after Automatic slide down together too', () => {
  check(`
    ${OPEN(levels(5))}
    E:Open()
    settle()
    local function lows()
      local out = {}
      for i, c in ipairs(cogs(E.artCanvas)) do out[i] = c.y - (i % 2 == 1 and 52 or 34) end
      return out
    end
    for i, v in ipairs(lows()) do ok("cog " .. i .. " engaged on Automatic", math.abs(v) < 0.01) end
    E:PickLevel(2)
    frame(0.12)
    local y = lows()
    ok("dropping together: " .. table.concat(y, " "), y[3] > 0.5 and y[3] < 13 and math.abs(y[3] - y[4]) < 0.01
      and math.abs(y[3] - y[5]) < 0.01)
    ok("the engaged ones stay: " .. y[1] .. " " .. y[2], math.abs(y[1]) < 0.01 and math.abs(y[2]) < 0.01)
    frame(1)
    for i, v in ipairs(lows()) do ok("cog " .. i .. " settled", math.abs(v - (i <= 2 and 0 or 14)) < 0.01) end
  `);
});

test('with motion off the panel shows the finished picture at once', () => {
  check(`
    ${OPEN(levels(5, 5), 'daylight')}
    ns.Theme.tokens.animate = false -- DaylightUI reduced motion
    E:Open()
    ok("still", E.panel:GetScript("OnUpdate") == nil and not E:MotionOn())
    E:PickLevel(1)
    E:PickLevel(5)
    for i, c in ipairs(cogs(E.artCanvas)) do ok("cog " .. i .. " seated", c.y == (i % 2 == 1 and 52 or 34)) end
  `, { daylight: true });
});

test('it draws in the Companion Window and the Compact HUD, in both Theme Modes', () => {
  for (const mode of ['blizzard', 'daylight']) {
    check(`
      ${OPEN(levels(5, 2), mode)}
      E:Open()
      E:PickLevel(5)
      local function looks(where)
        ok(where .. " panel", E.panel.artBox:IsShown() and #cogs(E.artCanvas) == 5)
        ok(where .. " button", E.btn:IsShown() and #cogs(E.btnCanvas) == 1)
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
    ${OPEN(levels(5, 2))}
    E:Open()
    E:PickLevel(5)
    ok("the open panel animates", E.panel:GetScript("OnUpdate") ~= nil)
    E:Close()
    NOW = NOW + 5
    local tick = E.btn:GetScript("OnUpdate")
    if tick then tick(E.btn, 5) end
    ok("panel stops", E.panel:GetScript("OnUpdate") == nil)
    ok("button rests", E.btn:GetScript("OnUpdate") == nil)
    -- At rest the button still shows the strain: its cog sits crooked.
    local strained = cogs(E.btnCanvas)[1]
    ok("crooked: " .. strained.x .. " " .. strained.angle, strained.x ~= 12 and math.abs(strained.angle) > 0.01)
    E:PickLevel(2)
    local straight = cogs(E.btnCanvas)[1]
    ok("straight at the default", straight.x == 12 and straight.y == 10 and straight.angle == 0)
  `);
});

test('any missing game picture brings back the plain bar and list', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game = "Interface\\\\AddOns\\\\", {}
    for _, val in pairs(E.looks.arc_coil_dynamo.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("it uses game art", #game == 5)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, #cogs(E.btnCanvas) == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
  `);
});

test('its own pictures are the generator output and are installed by the packaged app', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = {};
  for (const [name, spec] of Object.entries(await lookAssets())) {
    if (name.startsWith('arc_coil_dynamo_')) want[`assets/effort/${name}.tga`] = encodeTga32(spec.w, spec.h, spec.fn);
  }
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.arc_coil_dynamo.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) == own then out[#out + 1] = (path:sub(#own + 1):gsub("\\\\", "/")) end
    end
    RESULT = ns.Json.Encode(out)
  `));
  assert.ok(Object.keys(want).length > 4, 'the look module lists pictures');
  assert.deepEqual(Object.values(named).sort(), Object.keys(want).sort());
  for (const [rel, bytes] of Object.entries(want)) {
    assert.ok(files[rel], `${rel} is packaged`);
    assert.ok(files[rel].equals(bytes), `${rel} matches its generator`);
  }
});

test('a hover left over from a model with more levels is ignored', () => {
  check(`
    ${OPEN(levels(5, 2))}
    E:Open()
    E.hovered = 5
    ns.Live:SetEffort(${levels(3, 2)})
    E:Refresh()
    ok("still drawn", #cogs(E.artCanvas) == 3)
    for _, t in ipairs(drawn(E.artCanvas)) do ok("no hover light without a column to light", t.h ~= 145) end
  `);
});
