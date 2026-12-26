-- Korgath's Effort Look, War-Forge Braziers (#156; design in #133 section 1): a
-- rank of brazier for each level in front of an Orc fortress, a molten seam that
-- runs to the picked one and war-chains between them. Up to the default the fires
-- burn in step; past it they break ranks and turn white-hot.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, max, min, sqrt = math.sin, math.cos, math.floor, math.max, math.min, math.sqrt
local pi = math.pi
local clamp, lerp, mix, hex, hash, jit = fx.clamp, fx.lerp, fx.mix, fx.hex, fx.hash, fx.jit
local WHITE = fx.WHITE

local ID = "war_forge_braziers"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

-- ---- Pictures --------------------------------------------------------------

local FIRE, SPARK, MARKER = P .. "fire", P .. "spark", P .. "marker"

local textures = {
  [FIRE] = { own("fire"), 0.5 / 1024, 95.5 / 1024, 0.5 / 1024, 159.5 / 1024 },
  [SPARK] = own("spark"),
  [MARKER] = own("marker"),
  [P .. "star"] = "Interface\\Cooldown\\star4",
}

-- The iron sheet (scripts/effort/): a row per rank with its four layers, and the
-- chain's three under them. Each is cut half a pixel inside its edges.
local function cut(name, x, y, w, h)
  textures[name] = { own("iron"), (x + 0.5) / 1024, (x + w - 0.5) / 1024, (y + 0.5) / 1024, (y + h - 0.5) / 1024 }
  return name
end

local COLD, LIGHT, HOT, EMIT = {}, {}, {}, {} -- the four layers of each rank
for rank = 1, 5 do
  local y = (rank - 1) * 178
  COLD[rank] = cut(P .. "b" .. rank, 0, y, 208, 176)
  LIGHT[rank] = cut(P .. "b" .. rank .. "f", 210, y, 208, 176)
  HOT[rank] = cut(P .. "b" .. rank .. "h", 420, y, 208, 176)
  EMIT[rank] = cut(P .. "b" .. rank .. "e", 630, y, 208, 176)
end
local CHAIN = cut(P .. "chain", 0, 890, 180, 48)
local CHAIN_LIGHT = cut(P .. "chainf", 182, 890, 180, 48)
local CHAIN_HOT = cut(P .. "chainh", 364, 890, 180, 48)

-- The fortress: the prototype lays six tiles, three by two, but the upper three
-- end above the picture.
local TOWERS = { P .. "tower5", P .. "tower6", P .. "tower7" }
for q, tile in ipairs({ 5, 6, 7 }) do textures[TOWERS[q]] = "Interface\\Glues\\CREDITS\\OrcTower" .. tile end

-- The four puffs of the smoke picture, drawn grey and tinted.
local SMOKE = {}
for q = 0, 3 do
  local key = P .. "smoke" .. q
  textures[key] = { "Interface\\Glues\\Models\\UI_OrcClan\\Smoke_Puffy_Mask",
    (q % 2) * 0.5, (q % 2) * 0.5 + 0.5, floor(q / 2) * 0.5, floor(q / 2) * 0.5 + 0.5 }
  SMOKE[q] = key .. "~"
end

-- The fire's 16 frames of each ramp: the hearth's, then the white-hot ones.
local FRAMES = { {}, {} }
for ramp = 0, 1 do
  for f = 0, 15 do
    local x, y = ramp * 384 + (f % 4) * 96, floor(f / 4) * 160
    FRAMES[ramp + 1][f] = { (x + 0.5) / 1024, (x + 95.5) / 1024, (y + 0.5) / 1024, (y + 159.5) / 1024 }
  end
end

-- ---- Geometry --------------------------------------------------------------

local GAP = { [5] = 60, [4] = 74, [3] = 96 }
local function colX(i, n) return 162 + (i - (n + 1) / 2) * GAP[n] end

local G0 = 83 -- the ground line

-- Which of the five braziers stands for level i: the humblest to the grandest,
-- however many levels there are.
local function rankOf(i, n) return floor(lerp(1, 5, (i - 1) / (n - 1)) + 0.5) end

local function widthOf(i, n, L)
  return lerp(51, 63, (rankOf(i, n) - 1) / 4) * (i == L and 1.06 or 1)
end

local function rimOf(i, n, L) return G0 - widthOf(i, n, L) * 0.362 end

-- Slowly moving things step at 15 Hz: half the frames then write nothing.
local function tick15(t) return floor(t * 15 + 0.001) / 15 end

local function glow(c, slot, x, y, w, h, a, col)
  c:put(slot, "glow", x, y, w, h, a, col, true)
end

-- A streak of light from (x0, y0) to (x1, y1), `width` thick.
local function streak(c, slot, x0, y0, x1, y1, width, a, col)
  local dx, dy = x1 - x0, y1 - y0
  local l = sqrt(dx * dx + dy * dy)
  if l < 0.001 then dx, dy, l = 0, -1, 1 end
  local wide, long = width * 0.85, (l + width) / 2
  local ux, uy = dx / l, dy / l
  c:affine(slot, SPARK, (x0 + x1) / 2, (y0 + y1) / 2, -uy * wide, ux * wide, ux * long, uy * long, a, col, true)
end

-- ---- Fire ------------------------------------------------------------------

local function flame(c, slot, ramp, f, mirrored, x, y, w, h, a, add)
  local tex = c:put(slot, FIRE, x, y, w, h, a, WHITE, add)
  if not tex then return end
  local cell = ramp * 100 + f * 2 + (mirrored and 1 or 0)
  if tex._cell ~= cell then
    tex._cell = cell
    local uv = FRAMES[ramp][f]
    tex:SetTexCoord(uv[mirrored and 2 or 1], uv[mirrored and 1 or 2], uv[3], uv[4])
  end
end

-- One layer of a fire: two neighbouring frames crossfaded, each in the hearth's
-- colours and the white-hot ones by `heat`. Uses slots slot .. slot + 3.
local function layer(c, slot, x, yBase, w, h, heat, t, seed, alpha, off, sw, sh, a, add)
  local at = (t * (15 + heat * 7) + seed * 5.3 + off) % 16
  local i = floor(at)
  local mirrored = (floor(seed) + off) % 2 ~= 0
  local into = at - i
  w, h = w * sw, h * sh
  local y = yBase - h / 2
  for j = 0, 1 do
    local f, q = (i + j) % 16, j == 0 and 1 - into or into
    for ramp = 1, 2 do
      local z = ramp == 1 and 1 - heat or heat
      if q * z >= 0.02 then
        flame(c, slot + j * 2 + ramp - 1, ramp, f, mirrored, x, y, w, h, clamp(a * alpha * q ^ 0.6 * z ^ 0.7), add)
      end
    end
  end
end

-- A flame standing on (x, yBase). heat 0 is a disciplined hearth fire, 1 a
-- white-hot battle fire; fires with the same `seed` show the same frame.
-- Uses slots slot .. slot + 12.
local function fire(c, slot, x, yBase, w, h, heat, t, seed, alpha)
  if alpha <= 0.004 or h < 1 then return end
  glow(c, slot, x, yBase - h * 0.36, w * 2.5, h * 1.9, (0.34 + 0.02 * heat) * alpha, mix("#ff5a12", "#ff5e18", heat))
  layer(c, slot + 1, x, yBase, w, h, heat, t, seed, alpha, 7, 1.2, 0.9, 0.7, false)
  layer(c, slot + 5, x, yBase, w, h, heat, t, seed, alpha, 0, 1, 1, 1, false)
  layer(c, slot + 9, x, yBase, w, h, heat, t, seed, alpha, 3, 0.7, 0.6, 0.3 + 0.15 * heat, true)
end

-- ---- The ground ------------------------------------------------------------

local function backdrop(c, o, s, lit, sx, sy)
  c:rect(0, 0, 0, 324, 116, "#120b0a")
  local tint = mix(mix("#a89490", "#dcc4b8", lit), "#f0b89c", s)
  for col = 0, 2 do
    c:put(1, TOWERS[col + 1], 49 + col * 128 + sx * 0.4, 61 + sy * 0.4, 128.6, 128.6, 1, tint)
  end
  local gate = 0.16 + 0.12 * lit + 0.34 * s + 0.05 * (0.5 + 0.5 * sin(o.t * 1.7))
  glow(c, 2, 80, 58, 60 + 40 * s, 120, gate, hex("#ff5a14"))
  glow(c, 2, 37, 77, 40, 34, gate, hex("#ff6a1c"))
  glow(c, 2, 120, 84, 40, 34, gate, hex("#ff6a1c"))
  if s > 0 then
    glow(c, 3, 250, 20, 280, 120, 0.26 * s, hex("#b01c06"))
    glow(c, 3, 162, 100, 400, 70, 0.2 * s, hex("#e03c0a"))
  end
end

-- The molten seam cut into the ground, running up to `xEnd`.
local function seam(c, y, xEnd, s, t)
  c:rect(7, 0, y - 1.5, 324, 3, "#060302", 0.85)
  c:rect(8, 0, y + 1.5, 324, 0.6, "#be8c68", 0.22)
  if xEnd <= 0 then return end
  glow(c, 9, xEnd / 2, y, xEnd * 1.25, 15, 0.3 + 0.2 * s, hex("#ff5a14"))
  local tip = s > 0 and (s > 0.66 and "#fff4dc" or s > 0.33 and "#ffd5ac" or "#ffb46e") or "#ff9a38"
  c:grad(10, 0, y - 1, xEnd * 0.6, 2, "H", "#8e2208", 1, "#ff6412", 1)
  c:grad(11, xEnd * 0.6, y - 1, xEnd * 0.4, 2, "H", "#ff6412", 1, tip, 1)
  for k = 0, 2 do
    local u = (t * (0.16 + 0.3 * s) + k / 3) % 1
    glow(c, 12, xEnd * u, y, 26, 6, 0.75 * sin(u * pi), hex("#ffc074"))
  end
  glow(c, 13, xEnd, y, 24, 11, 0.55 + 0.3 * s, hex("#ff8226"))
end

-- War-chains slung from brazier to brazier.
local function chains(c, o, lv, sx, tm)
  local n, L = o.n, o.L
  for i = 1, n - 1 do
    local x = (colX(i, n) + colX(i + 1, n)) / 2 + sx * 0.7
    local y = (rimOf(i, n, L) + rimOf(i + 1, n, L)) / 2 + 1
    local w, on, h = GAP[n] - 30, min(lv[i], lv[i + 1]), ED.Hot(i + 1, L, n, o.d)
    -- It swings about its two ends, 12 % down the picture.
    local rot = sin(tm * 1.3 + i) * 0.012
    local cx, cy = x - sin(rot) * 6.46, y + cos(rot) * 6.46
    c:put(20, CHAIN, cx, cy, w, 17, 1, on > 0 and hex("#d8c4b4") or hex("#7c7078"), false, rot)
    if on > 0 then c:put(21, CHAIN_LIGHT, cx, cy, w, 17, 0.8 * on, hex("#ff8a3c"), true, rot) end
    if h > 0 then c:put(22, CHAIN_HOT, cx, cy, w, 17, (0.5 + 0.5 * h) * on, mix("#ff3808", "#ffa050", h), true, rot) end
  end
end

-- ---- One brazier -----------------------------------------------------------

local function smoke(c, slot, x, yBase, t, seed, alpha)
  for k = 0, 2 do
    local u = (t * 0.16 + k / 3 + hash(seed)) % 1
    local z = 16 + 34 * u
    c:put(slot, SMOKE[(k + floor(seed)) % 4], x + sin(u * 4 + seed) * 5 + u * 9, yBase - u * 34, z, z,
      sin(u * pi) * alpha, hex("#5a3a2c"), false, u * 1.4)
  end
end

-- The fan of sparks as a level catches, `u` from 0 to 1.
local function sparks(c, slot, x, y, u, seed, hot)
  local from = max(0, u - 0.12)
  for i = 0, 17 do
    local a = -pi * (0.06 + 0.88 * hash(i * 2.3 + seed))
    local reach = 38 * (0.45 + 0.55 * hash(i * 4.1 + seed))
    local cs, sn = cos(a) * reach, sin(a) * reach
    streak(c, slot, x + cs * from, y + sn * from + 30 * from * from, x + cs * u, y + sn * u + 30 * u * u,
      1.1, (1 - u) * 0.95, mix("#ff8a28", "#fff2cc", hot * hash(i) + 0.3))
  end
end

-- Brazier i of the panel: its fire behind it, then the four layers of its iron.
-- `u` is how far it has caught, 0..1. Uses 24 slots from `base`.
local function brazier(c, o, base, i, u, sx, sy, tm)
  local n, L, t = o.n, o.L, o.t
  local x, picked, h = colX(i, n) + sx, i == L, ED.Hot(i, L, n, o.d)
  local rank, hov = rankOf(i, n), o.hv == i
  local w, rim = widthOf(i, n, L), rimOf(i, n, L)
  -- One shared seed keeps the fires in step, until the ranks break.
  local seed = h > 0 and i * 1.7 or 0
  if u > 0 then
    local pop = u < 1 and 0.35 + 1.05 * sin(u * pi * 0.72) or 1
    local breathe = 1 + 0.05 * sin(t * 2.4 + seed * 2) + (o.think and 0.07 * sin(t * 6) or 0)
    local fh = lerp(32, 41, (rank - 1) / 4) * (picked and 1.1 or 0.94) * (1 + 0.22 * h) * pop * breathe
    if h > 0 then smoke(c, base, x, rim - fh * 0.75, tm, i * 3.1, 0.3 * h) end
    fire(c, base + 1, x, rim + 4 + sy, w * (0.84 + 0.08 * h), fh * 1.14, h, o.think and t * 1.35 or t, seed, min(1, u * 3))
  end
  local ww, hh = w, w * 220 / 260
  local y = G0 + sy - hh * 0.445 -- it stands on 94.5 % of its picture
  local li = u * (0.86 + 0.14 * sin(t * 7 + seed * 3))
  c:put(base + 14, COLD[rank], x, y, ww, hh, 1, u > 0 and WHITE or hov and hex("#c8b8ac") or hex("#8a7f84"))
  c:put(base + 15, LIGHT[rank], x, y, ww, hh, hov and u == 0 and 0.25 or li * (1 - 0.2 * h),
    mix("#ff7c30", "#ff9a50", h), true)
  local ember = u > 0 and (h > 0 and mix("#ffb050", "#fff2d0", h) or hex("#ff7a1c")) or hex("#ff5a14")
  c:put(base + 16, EMIT[rank], x, y, ww, hh, max(li, hov and 0.5 or 0), ember)
  if h > 0 then c:put(base + 17, HOT[rank], x, y, ww, hh, (0.35 + 0.4 * h) * u, mix("#d82404", "#ff4a14", h), true) end
  if u > 0 and u < 1 and o.F > 0 and i > o.F then
    glow(c, base + 18, x, rim, 90 * (0.5 + u), 70 * (0.5 + u), (1 - u) * 0.9, hex("#ffb060"))
    sparks(c, base + 19, x, rim, u, i * 9, h)
  end
  if picked then
    glow(c, base + 20, x, G0 + 2, 44, 12, 0.75, hex("#ff8a30"))
    c:put(base + 21, MARKER, x, G0 + 1.4, 12, 6, 1, h > 0 and hex("#fff0d0") or hex("#ffbe70"))
  end
end

-- ---- Cinders ---------------------------------------------------------------

-- Each cinder's pace, place in its flight, column and size.
local CINDER = {}
for i = 0, 73 do
  CINDER[i] = { 0.16 + 0.34 * hash(i), hash(i * 3.1), 316 * hash(i * 7.7), hash(i * 1.7) }
end

local function cinders(c, count, t, heat)
  for i = 0, count - 1 do
    local one = CINDER[i]
    local x0, z = one[3], one[4]
    local u = (t * (one[1] + heat * 0.3) + one[2]) % 1
    local before = max(0, u - 0.012 - heat * 0.016)
    local sway, drift = 3 + heat * 5, 6 + heat * 22
    local x, y = x0 + sin(u * 8 + i * 2) * sway + u * drift, 88 - 94 * u
    local a = sin(u * pi) ^ 0.7
    streak(c, 200, x0 + sin(before * 8 + i * 2) * sway + before * drift, 88 - 94 * before, x, y,
      0.5 + z * (0.5 + heat * 0.45), a, mix("#ff6a18", "#ffe0a4", z * (0.4 + heat * 0.6)))
    if z > 0.72 then glow(c, 201, x, y, 7, 7, 0.4 * a, hex("#ff7a24")) end
  end
end

-- ---- The panel picture, 324 x 116 ------------------------------------------

local LV = {} -- how far each brazier of the frame being drawn has caught

-- 0..1 as a level catches (one after another) or dies down.
local function wake(i, L, F, dt)
  local on, was = L < 1 or i <= L, F < 1 or i <= F
  if on then return was and 1 or clamp((dt - (i - F - 1) * 0.1) / 0.42) end
  return was and 1 - clamp(dt / 0.3) or 0
end

local function art(c, o)
  local n, L, t = o.n, o.L, o.t
  if not GAP[n] then return end
  local auto = L < 1
  local s = auto and 0 or ED.Mood(L, n, o.d).s
  local tm = tick15(t)
  -- Past half strain the whole forge shakes.
  local shake = max(0, s - 0.5)
  local sx, sy = jit(tm * 9, 1) * shake * 1.3, jit(tm * 9, 7) * shake
  -- With motion off the panel draws once per change, so it shows the end state.
  local dt = E:MotionOn() and o.dt or 100
  for i = 1, n do LV[i] = wake(i, L, o.F, dt) end

  backdrop(c, o, s, auto and 0.7 or L / n, sx, sy)
  -- Light pooling on the cobbles.
  for i = 1, n do
    if LV[i] > 0 then
      local h = ED.Hot(i, L, n, o.d)
      glow(c, 4, colX(i, n), G0 + 5, widthOf(i, n, L) * 1.9, 32, (0.42 + 0.22 * h) * LV[i], mix("#ff5a14", "#ff8a3a", h))
    end
  end
  -- Readability under the level names.
  c:grad(5, 0, 79, 324, 18.5, "V", "#080403", 0, "#080403", 0.74)
  c:grad(6, 0, 97.5, 324, 18.5, "V", "#080403", 0.74, "#080403", 0.86)
  seam(c, G0 + 1.2, colX(auto and n or L, n), s, t)
  chains(c, o, LV, sx, tm)
  for i = 1, n do brazier(c, o, 30 + (i - 1) * 30, i, LV[i], sx, sy, tm) end
  cinders(c, s > 0 and floor(26 + 48 * s + 0.5) or o.think and 20 or 12, tm, s)
  c:inner(210, 14, 0.62)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

local PIPS = { off = "#3c2e26", auto = "#d2ab84", prime = "#fff0d8", calm = "#c29a74" } -- bone and bronze

local function btn(c, o)
  local n, L, t = o.n, o.L, o.t
  local s = L < 1 and 0 or ED.Mood(L, n, o.d).s
  ED.Plate(c, o.light, o.isBlizzard)
  fire(c, 3, 12, 12.6, 20 + s * 3, 15.5 + s * 4 + (o.think and 1.5 * sin(t * 6) or 0), s, t, 0, 1)
  -- The third rank, 25 wide, standing at y 20.4.
  local w, h = 25, 25 * 220 / 260
  local y = 20.4 - h * 0.445
  c:put(16, COLD[3], 12, y, w, h, 1)
  c:put(17, LIGHT[3], 12, y, w, h, 1, hex("#ff9a50"), true)
  c:put(18, EMIT[3], 12, y, w, h, 1, hex(s > 0 and "#fff0c8" or "#ff8a28"))
  if s > 0 then c:put(19, HOT[3], 12, y, w, h, 0.35 + 0.5 * s, hex("#ff4010"), true) end

  ED.Pips(c, 30, L, n, o.d, PIPS)
  local boom = o.boom
  if boom > 0 and boom < 1 then
    local left = 1 - boom
    local wide = 36 * (0.4 + 0.8 * boom)
    glow(c, 40, 12, 12, wide, wide, left * 0.92, hex("#ff9a44"))
    c:put(41, P .. "star", 12, 12, 42 * left + 2, 42 * left + 2, left, hex("#fff0d8"), true, boom * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "War-Forge Braziers",
  textures = textures,
  fps = 30,
  art = art,
  btn = btn,
  names = function(i, n) return colX(i, n), 87, GAP[n] + 12, GAP[n] end,
})
