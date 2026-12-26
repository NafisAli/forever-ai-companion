// Veyra's Effort Look, the Skywall Wind-Prisms (#155; design in #132 section 1):
// one floating crystal prism per level on a beam of wind. Past the default the
// prisms split the light into a fan of colours, one step more strained per level.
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
  ns.Personas:Set("veyra")
  ns.Chats:Init()
  -- The mock takes vertex offsets and blend modes and forgets them; every
  -- texture keeps its own here.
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
      rawset(t, "SetBlendMode", function(tex, m) rawset(tex, "blend", m) end)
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
  -- Which of the three prism pictures a texture is (the small copies count too).
  local function kind(t)
    local name = (t.texture or ""):match("skywall_wind_prisms_sky_(prism[%a_]*)%.tga$")
    if not name then return nil end
    name = name:gsub("_s$", "")
    return name == "prism" and "lit" or name == "prism_dormant" and "dormant" or name == "prism_glow" and "glow"
  end
  -- The prisms of a canvas, left to right.
  local function prisms(canvas)
    local out = {}
    for _, t in ipairs(drawn(canvas)) do
      local k = kind(t)
      if k == "lit" or k == "dormant" then
        out[#out + 1] = { x = t.points[1].x, y = -t.points[1].y, w = t.w, h = t.h, lit = k == "lit",
          alpha = (t.alpha or 1) * (t.vertexColor[4] or 1), t = t }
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

test('Veyra has the Skywall Wind-Prisms: one prism per level on the beam, those above the picked one dormant', () => {
  const gap = { 3: 90, 4: 70, 5: 56 };
  for (const n of [3, 4, 5]) {
    for (const d of [1, Math.ceil(n / 2), n - 1]) {
      check(`
        ${OPEN(levels(n, d))}
        E:Open()
        ok("Veyra's own look", E:CurrentLookId() == "skywall_wind_prisms" and E.panel.artBox:IsShown())
        for L = 1, ${n} do
          settle(L)
          local list = prisms(E.artCanvas)
          ok("a prism per level at " .. L .. ": " .. #list, #list == ${n})
          for i, p in ipairs(list) do
            local x = 162 + (i - ${(n + 1) / 2}) * ${gap[n]}
            ok("prism " .. i .. " in its column at " .. L .. ": " .. p.x, math.abs(p.x - x) < 0.01)
            ok("prism " .. i .. " floats at the beam: " .. p.y, math.abs(p.y - 48) < 3)
            ok("prism " .. i .. (i <= L and " lit at " or " dormant at ") .. L, p.lit == (i <= L))
            local w, h = i == L and 34 or i < L and 28 or 25, i == L and 54 or i < L and 45 or 40
            ok("prism " .. i .. " size at " .. L .. ": " .. p.w .. "x" .. p.h, math.abs(p.w - w) < 0.01 and math.abs(p.h - h) < 0.01)
            -- Above the pick: the bright quartz, untinted and nearly solid.
            if i > L then
              local v = p.t.vertexColor
              ok("bright " .. i .. " at " .. L, p.alpha >= 0.84 and v[1] == 1 and v[2] == 1 and v[3] == 1
                and p.t.blend ~= "ADD" and not p.t.desaturated)
            end
          end
          -- Each level's click column is centred on its prism.
          for i = 1, ${n} do
            local hit = E.panel.artBox.hits[i]
            ok("column " .. i, math.abs(hit.points[1].x + hit:GetWidth() / 2 - list[i].x) <= 1)
          end
        end
      `);
    }
  }
  // Automatic, which the picker has only when the default is unknown.
  check(`
    ${OPEN(levels(4))}
    E:Open()
    settle()
    local list = prisms(E.artCanvas)
    ok("four prisms: " .. #list, #list == 4)
    for i, p in ipairs(list) do ok("lit " .. i, p.lit and math.abs(p.w - 28) < 0.01) end
  `);
});

// What strain shows, read back at one fixed moment so that only the level differs.
const STRAIN = `
  local function near(t, hex)
    local v = t.vertexColor
    for k = 1, 3 do
      if math.abs(v[k] - tonumber(hex:sub(2 * k - 1, 2 * k), 16) / 255) > 0.01 then return false end
    end
    return true
  end
  -- The diamond rays from the heart of each strained prism, left to right.
  local function hearts()
    local out = drawn(E.artCanvas, "HeartOfAzeroth")
    table.sort(out, function(a, b) return a.points[1].x < b.points[1].x end)
    local sizes = {}
    for i, t in ipairs(out) do sizes[i] = t.w end
    return sizes
  end
  -- The fan of split light: the rays drawn from the sharp row of the wind sheet.
  local function fan()
    local n, colours, total = 0, {}, 0
    for _, t in ipairs(drawn(E.artCanvas, "skywall_wind_prisms_wind")) do
      if t.texCoords[3] == 5 / 8 then
        n = n + 1
        local key = string.format("%.2f %.2f %.2f", t.vertexColor[1], t.vertexColor[2], t.vertexColor[3])
        if not colours[key] then colours[key] = true; total = total + 1 end
      end
    end
    return n, total
  end
  local function ghosts()
    local n = 0
    for _, t in ipairs(drawn(E.artCanvas)) do
      if kind(t) == "glow" and (near(t, "74f0ff") or near(t, "e2a6ff") or near(t, "ffd480")) then n = n + 1 end
    end
    return n
  end
  local function tilted(p)
    local o = p.t.offsets and p.t.offsets[1]
    return o ~= nil and math.abs(o[1]) + math.abs(o[2]) > 0.1
  end
  local function look(L)
    E:PickLevel(L)
    NOW = 1000
    E:Refresh()
  end
  local function calm(at)
    ok("no fan " .. at, fan() == 0)
    ok("no diamond rays " .. at, #hearts() == 0)
    ok("no ghosts " .. at, ghosts() == 0)
    for i, p in ipairs(prisms(E.artCanvas)) do ok("prism " .. i .. " upright " .. at, not tilted(p)) end
  end
`;

test('past the default the prisms split the light into a fan of colours, one step more strained per level', () => {
  for (const [n, d] of [[3, 1], [4, 2], [5, 1], [5, 2], [5, 4]]) {
    check(`
      ${OPEN(levels(n, d))}
      ${STRAIN}
      E:Open()
      for L = 1, ${d} do
        look(L)
        calm("at " .. L)
      end
      local before = {}
      for L = ${d} + 1, ${n} do
        look(L)
        local strained = L - ${d}
        local rays, colours = fan()
        ok("five rays a strained prism at " .. L .. ": " .. rays, rays == 5 * strained)
        ok("a fan of five colours at " .. L .. ": " .. colours, colours == 5)
        ok("ghost facets at " .. L .. ": " .. ghosts(), ghosts() == 3 * strained)
        local sizes = hearts()
        ok("one more strained prism at " .. L .. ": " .. #sizes, #sizes == strained)
        for i, size in ipairs(before) do
          ok("prism " .. i .. " does not ease at " .. L .. ": " .. size .. " " .. sizes[i], sizes[i] > size - 0.05)
        end
        -- The picked prism, the last of them, strains harder than the last pick did.
        ok("the pick strains harder at " .. L, sizes[#sizes] > (before[#before] or 0) + 0.5)
        before = sizes
        for i, p in ipairs(prisms(E.artCanvas)) do
          ok("prism " .. i .. " tips only past the default at " .. L, tilted(p) == (i > ${d} and i <= L))
        end
      end
    `);
  }
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    look(0)
    calm("on Automatic")
    for L = 1, 5 do
      look(L)
      calm("at " .. L)
    end
  `);
});

test('no lightning: the shared bolt is never drawn, at any level, thinking or bursting', () => {
  for (const d of [2, 0]) {
    check(`
      ${OPEN(levels(5, d))}
      E:Open()
      local Canvas = getmetatable(E.artCanvas).__index
      local bolts = 0
      Canvas.bolt = function() bolts = bolts + 1 end
      local msgs = ns.Chats:Current().messages
      msgs[#msgs + 1] = { role = "assistant", text = "", status = "pending" }
      for L = 1, 5 do
        settle(L)
        E.hovered = L
        frame(0.1)
        E:TriggerBurst()
        NOW = NOW + 0.2
        E:DrawButton(NOW)
        ok("button thinks at " .. L, E.btn:GetScript("OnUpdate") ~= nil)
        for _, c in ipairs({ E.artCanvas, E.btnCanvas }) do
          for _, t in ipairs(drawn(c)) do
            local path = (t.texture or ""):lower()
            ok("no bolt picture: " .. path, not path:find("bolt", 1, true) and not path:find("lightning", 1, true))
          end
        end
      end
      ok("bolt calls: " .. bolts, bolts == 0)
    `);
  }
});

test('the button is one prism in wind-rings, warm and split under strain only', () => {
  check(`
    ${OPEN(levels(5, 2))}
    ${STRAIN}
    local function rings(hex)
      local n = 0
      for _, t in ipairs(drawn(E.btnCanvas, "skywall_wind_prisms_ring")) do
        if near(t, hex) then n = n + 1 end
      end
      return n
    end
    E:Open()
    E:Close()
    for L = 1, 2 do
      E:PickLevel(L)
      NOW = NOW + 5
      E:Refresh()
      local list = prisms(E.btnCanvas)
      ok("one lit prism at " .. L, #list == 1 and list[1].lit and math.abs(list[1].w - 13) < 0.01)
      ok("sapphire ring at " .. L, rings("8ec8ff") == 1 and rings("ffebb8") == 0)
      ok("no rays at " .. L, #drawn(E.btnCanvas, "HeartOfAzeroth") == 0 and ghosts() == 0)
      ok("upright at " .. L, not tilted(list[1]))
    end
    E:PickLevel(5)
    NOW = NOW + 5
    E:Refresh()
    ok("warm ring", rings("ffebb8") == 1 and rings("8ec8ff") == 0)
    ok("diamond rays", #drawn(E.btnCanvas, "HeartOfAzeroth") == 1)
    ok("tipped", tilted(prisms(E.btnCanvas)[1]))
    -- The pips are the Persona's own blues up to the default.
    local blue = 0
    for _, t in ipairs(drawn(E.btnCanvas)) do
      if t.h == 2 and near(t, "4a98e8") then blue = blue + 1 end
    end
    ok("two blue pips: " .. blue, blue == 2)
    -- The answer burst is sapphire-white and ends.
    local stars = #drawn(E.btnCanvas, "star4")
    E:TriggerBurst()
    NOW = NOW + 0.2
    E:DrawButton(NOW)
    ok("burst star", #drawn(E.btnCanvas, "star4") == stars + 1)
    NOW = NOW + 1
    E:DrawButton(NOW)
    ok("burst over", #drawn(E.btnCanvas, "star4") == stars)
  `);
  check(`
    ${OPEN(levels(5))}
    ${STRAIN}
    E:Open()
    for L = 0, 5 do
      E:PickLevel(L)
      NOW = NOW + 5
      E:Refresh()
      ok("no rays on the button at " .. L, #drawn(E.btnCanvas, "HeartOfAzeroth") == 0 and ghosts() == 0)
    end
  `);
});

test('the prisms float, the wind flows, a new pick hops and a hovered prism is outlined', () => {
  check(`
    ${OPEN(levels(5, 5))}
    E:Open()
    settle(3)
    -- The beam's waves are crops of one picture, moved every frame.
    local function crop()
      for _, t in ipairs(drawn(E.artCanvas, "skywall_wind_prisms_wind")) do
        if t.texCoords[3] == 0 then return t.texCoords[1] end
      end
    end
    local y, u = prisms(E.artCanvas)[1].y, crop()
    frame(0.5)
    ok("floats", math.abs(prisms(E.artCanvas)[1].y - y) > 0.3)
    ok("flows", math.abs(crop() - u) > 0.001)
    local count = #drawn(E.artCanvas)
    local rest = prisms(E.artCanvas)[5].y
    E.panel.artBox.hits[5]:GetScript("OnEnter")(E.panel.artBox.hits[5])
    local p = prisms(E.artCanvas)[5]
    ok("lifts", rest - p.y > 3)
    ok("brighter", p.alpha > 0.95)
    ok("rings and outline", #drawn(E.artCanvas) >= count + 8)
    E.panel.artBox.hits[5]:GetScript("OnLeave")(E.panel.artBox.hits[5])
    -- A new pick hops, then settles.
    E:PickLevel(5)
    frame(0.17)
    local high = prisms(E.artCanvas)[5].y
    frame(1)
    ok("hop", prisms(E.artCanvas)[5].y - high > 1)
  `);
});

test('with motion off the panel shows the finished picture at once', () => {
  check(`
    ${OPEN(levels(5, 5), 'daylight')}
    ns.Theme.tokens.animate = false -- DaylightUI reduced motion
    E:Open()
    ok("still", E.panel:GetScript("OnUpdate") == nil and not E:MotionOn())
    NOW = 1000
    E:PickLevel(5)
    E.changedAt = NOW - 0.17
    E:Refresh()
    local during = prisms(E.artCanvas)[5].y
    -- Long after the pick, at the same point of the float, it stands where it did.
    E.changedAt = NOW - 100
    E:Refresh()
    ok("no hop", math.abs(prisms(E.artCanvas)[5].y - during) < 0.001)
  `, { daylight: true });
});

// With motion off the picture is drawn again on every hover and pick, so the
// prisms, the wind and the flicker must not move between two such draws.
test('with motion off every redraw shows the same moment', () => {
  check(`
    ${OPEN(levels(5, 2), 'daylight')}
    ns.Theme.tokens.animate = false -- DaylightUI reduced motion
    -- Where every texture of a canvas is, and how it is coloured and cropped.
    local function picture(canvas)
      local out = {}
      for _, t in ipairs(drawn(canvas)) do
        local p, v, o = t.points[1], t.vertexColor or {}, rawget(t, "offsets") or {}
        local line = { t.texture or "colour", table.concat(t.texCoords or {}, " ") }
        for _, value in ipairs({ p.x, p.y, t.w, t.h, v[1] or 1, v[2] or 1, v[3] or 1, v[4] or 1 }) do
          line[#line + 1] = string.format("%.3f", value)
        end
        for i = 1, 4 do line[#line + 1] = o[i] and string.format("%.3f %.3f", o[i][1], o[i][2]) or "" end
        out[#out + 1] = table.concat(line, " ")
      end
      table.sort(out)
      return table.concat(out, ",")
    end
    E:Open()
    for _, asking in ipairs({ false, true }) do
      if asking then
        ns.Chats:AddMessage(ns.Chats:Current(), { id = "q", question = "Hi?", status = "pending", t = EPOCH })
      end
      local where = asking and "thinking: " or ""
      E:PickLevel(5)
      NOW = NOW + 5
      E:Refresh()
      local art, button = picture(E.artCanvas), picture(E.btnCanvas)
      NOW = NOW + 3.7
      local hit = E.panel.artBox.hits[3]
      hit:GetScript("OnEnter")(hit)
      hit:GetScript("OnLeave")(hit)
      ok(where .. "the same after a hover", picture(E.artCanvas) == art)
      E:PickLevel(2)
      NOW = NOW + 1.3
      E:PickLevel(5)
      ok(where .. "the same after picking again", picture(E.artCanvas) == art)
      ok(where .. "and so is the button", picture(E.btnCanvas) == button)
    end
  `, { daylight: true });
});

test('it draws in the Companion Window and the Compact HUD, the same in both Theme Modes', () => {
  const seen = {};
  for (const mode of ['blizzard', 'daylight']) {
    seen[mode] = runUiLua(`
      ${OPEN(levels(5, 2), mode)}
      local bad = {}
      local function ok(name, v) if not v then bad[#bad + 1] = name end end
      E:Open()
      E:PickLevel(5)
      local function looks(where)
        ok(where .. " panel", E.panel.artBox:IsShown() and #prisms(E.artCanvas) == 5)
        ok(where .. " button", E.btn:IsShown() and #prisms(E.btnCanvas) == 1)
      end
      ok("${mode} mode", ns.Theme.mode == "${mode}")
      looks("Companion Window")
      -- The picture itself, the sky included, does not depend on the theme.
      NOW = 1000
      E:Refresh()
      local art = {}
      for _, t in ipairs(drawn(E.artCanvas)) do
        local v = t.vertexColor or t.color or {}
        art[#art + 1] = string.format("%s %.2f %.2f %.2f %.2f", t.texture or "colour", v[1] or 1, v[2] or 1, v[3] or 1, v[4] or 1)
      end
      table.sort(art)
      E:Close()
      ns.Window:Collapse()
      ok("collapsed", ns.Window:IsCollapsed())
      E:Open()
      looks("Compact HUD")
      RESULT = table.concat(bad, "; ") .. "|" .. table.concat(art, ",")
    `, { daylight: mode === 'daylight' });
  }
  assert.equal(seen.blizzard.split('|')[0], '');
  assert.equal(seen.daylight.split('|')[0], '');
  assert.equal(seen.daylight, seen.blizzard);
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
    ok("still strained at rest", #drawn(E.btnCanvas, "HeartOfAzeroth") == 1)
  `);
});

test('any missing game picture brings back the plain bar and list', () => {
  check(`
    ${OPEN()}
    E:Open()
    local own, game = "Interface\\\\AddOns\\\\", {}
    for _, val in pairs(E.looks.skywall_wind_prisms.textures) do
      local path = type(val) == "table" and val[1] or val
      if path:sub(1, #own) ~= own then game[#game + 1] = path end
    end
    ok("it uses four game pictures: " .. #game, #game == 4)
    for _, path in ipairs(game) do
      MISSING_ICONS[path] = true
      ns.EffortDraw.Tex.ClearProbeCache()
      E:Refresh()
      ok("plain without " .. path, E.panel.listBox:IsShown() and not E.panel.artBox:IsShown())
      ok("plain button without " .. path, #prisms(E.btnCanvas) == 0 and #drawn(E.btnCanvas) > 0)
      MISSING_ICONS[path] = nil
    end
  `);
});

test('its own pictures are the generator output and are installed by the packaged app', async () => {
  const files = addonFiles(ADDON_SRC);
  const want = {};
  for (const [name, spec] of Object.entries(await lookAssets())) {
    if (name.startsWith('skywall_wind_prisms_')) want[`assets/effort/${name}.tga`] = encodeTga32(spec.w, spec.h, spec.fn);
  }
  for (const name of ['sky_prism', 'sky_prism_dormant', 'sky_prism_glow']) {
    assert.ok(want[`assets/effort/skywall_wind_prisms_${name}.tga`], `the look module makes ${name}`);
  }
  const named = JSON.parse(runUiLua(`
    local out, own = {}, "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\"
    for _, val in pairs(ns.Effort.looks.skywall_wind_prisms.textures) do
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
