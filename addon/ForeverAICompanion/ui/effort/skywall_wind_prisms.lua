-- Veyra's Effort Look, the Skywall Wind-Prisms (#155; design in #132 section 1):
-- one floating crystal prism per level on a beam of wind, lit sapphire up to the
-- picked one, pale quartz above it. Past the default the prisms tilt and split
-- the light into a fan of colours. No lightning.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, max, min, pi = math.sin, math.cos, math.max, math.min, math.pi
local TAU = ED.TAU
local clamp, lerp, jit, mix, hex = fx.clamp, fx.lerp, fx.jit, fx.mix, fx.hex
local WHITE = fx.WHITE

-- ---- Pictures --------------------------------------------------------------

local ID = "skywall_wind_prisms"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

local T = {
  sky = P .. "sky", clouds = P .. "clouds", rays = P .. "rays", star = P .. "star",
  lit = P .. "sky_prism", litSmall = P .. "sky_prism_s",
  dormant = P .. "sky_prism_dormant", dormantSmall = P .. "sky_prism_dormant_s",
  edge = P .. "sky_prism_glow", edgeSmall = P .. "sky_prism_glow_s",
  ring = P .. "ring", ringSmall = P .. "ring_small",
  calm = P .. "calm", calmCore = P .. "calm_core", gust = P .. "gust", gustCore = P .. "gust_core",
  ramp = P .. "ramp", fade = P .. "fade", ray = P .. "ray",
}

-- The greyscale copies of the game art, which is tinted to the look's blues.
local SKY, CLOUDS, RAYS = T.sky .. "~", T.clouds .. "~", T.rays .. "~"

-- Row `k` (0 ..) of the sheet of wind lines, 16 texels of 128.
local function row(k, l, r)
  return { own("wind"), l or 0, r or 1, k / 8, (k + 1) / 8 }
end

local textures = {
  [T.sky] = { "Interface\\EncounterJournal\\UI-EJ-LOREBG-SkywallRaid", 0.06, 0.72, 0.10, 0.56 },
  [T.clouds] = "Interface\\Glues\\Models\\Kultiran_Clouds_01",
  [T.rays] = { "Interface\\Azerite\\HeartOfAzeroth", 0.42969, 0.73926, 0.40625, 0.70215 },
  [T.star] = "Interface\\Cooldown\\star4",
  [T.lit] = own("sky_prism"),
  [T.litSmall] = own("sky_prism_s"),
  [T.dormant] = own("sky_prism_dormant"),
  [T.dormantSmall] = own("sky_prism_dormant_s"),
  [T.edge] = own("sky_prism_glow"),
  [T.edgeSmall] = own("sky_prism_glow_s"),
  [T.ring] = own("ring"),
  [T.ringSmall] = own("ring_small"),
  -- Each draw of a wave sets its own crop, which is how it flows.
  [T.calm] = row(0), [T.calmCore] = row(1), [T.gust] = row(2), [T.gustCore] = row(3),
  -- Clear at the left to solid at the right, and the other way round.
  [T.ramp] = row(4), [T.fade] = row(4, 1, 0),
  [T.ray] = row(5),
}

-- ---- Geometry --------------------------------------------------------------

local G = {
  y = 48,                       -- the beam and the prisms on it
  gap = { [3] = 90, [4] = 70, [5] = 56 },
  dot = 1 / 0.945,              -- "dot" fills this much of its picture
  rowV = 8,                     -- panel units a row of the wind sheet is high
  sheet = 512,                  -- and the sheet is wide
  solid = 0.75,                 -- how much of the ramp row's height reads as line
  raySolid = 7 / 8,             -- and of the ray row's
  -- A ring picture reaches this far past the ellipse it draws.
  ring = { 31.92 / 29.92, 12.8 / 10.8 }, ringSmall = { 11 / 10, 4.7 / 3.7 },
}

local function colX(i, n)
  return 162 + (i - (n + 1) / 2) * G.gap[n]
end

-- With motion off the picture is still: the clock stands here.
local STILL = 2

-- ---- Light -----------------------------------------------------------------

local function flick(t, s, k)
  if s <= 0 then return 1 end
  local f = 0.5 + 0.5 * jit(t * (2.6 + 2.4 * s), k)
  return clamp(1 - s * 0.40 * (1 - f) + s * 0.14 * f, 0.40, 1.16)
end

-- ---- The beam of wind ------------------------------------------------------

-- A stretch of a flowing wave from x0 to x1. Its picture repeats every `period`
-- units, and `shift` is how far the wave has run.
local function wave(c, slot, key, k, x0, x1, y, shift, period, a, col)
  if x1 - x0 < 1 then return end
  local tex = c:put(slot, key, (x0 + x1) / 2, y, x1 - x0, G.rowV, a, col)
  if tex and tex.SetTexCoord then
    local u = ((x0 - shift) % period) / G.sheet
    tex:SetTexCoord(u, u + (x1 - x0) / G.sheet, k / 8, (k + 1) / 8)
  end
end

-- A line that is solid at one end and clear at the other (`key` says which).
local function streak(c, slot, key, x0, x1, y, w, a, col)
  c:put(slot, key, (x0 + x1) / 2, y, x1 - x0, w / G.solid, a, col, true)
end

-- Three streams, airflow dashes and the bright filament. `s` is the strain: the
-- wind is rough up to the end of the beam and calm past it.
local function wind(c, t, s, think, beamEnd)
  local rough = s > 0 and min(310, beamEnd) or 10
  local turb = s * 0.25
  for b = 0, 2 do
    local y = G.y + (b - 1) * 10
    local core = b == 1
    if s > 0 then
      wave(c, 6 + b, core and T.gustCore or T.gust, core and 3 or 2, 10, rough, y,
        (14 * t - 2.1 * b) / 0.14, TAU / 0.14, core and 0.72 or 0.26,
        core and mix("#7cc8ff", "#cfd8ff", turb) or hex("#74bcff"))
    end
    wave(c, 9 + b, core and T.calmCore or T.calm, core and 1 or 0, rough, 310, y,
      ((think and 3.8 or 1.6) * t - 1.6 * b) / 0.032, TAU / 0.032, core and 0.65 or 0.26,
      hex(core and "#82ceff" or "#74bcff"))
  end

  local speed = (think and 95 or 42) + turb * 120
  local len = 10 + turb * 14
  local dash = hex(s > 0 and "#e1ecff" or "#beeaff")
  for k = 0, 5 do
    local u = (t * (speed / 300) + k / 6) % 1
    local x = lerp(10, beamEnd, u)
    local y = G.y + (k % 3 - 1) * 9 + sin(x * 0.04 - t * 2) * (1.8 + turb * 3)
    streak(c, 12, T.ramp, x - len, x + 3, y, 1.4, s > 0 and 0.85 or 0.72, dash)
  end

  local peak = 12 + 0.85 * (beamEnd - 12)
  local hot = hex(s > 0 and "#fff0cc" or "#9adaff")
  local a = s > 0 and 0.88 or 0.80
  streak(c, 13, T.fade, 12, peak, G.y, 2, 0.22, hex("#5cacff"))
  streak(c, 14, T.ramp, 12, peak, G.y, 2, a, hot)
  streak(c, 14, T.fade, peak, beamEnd, G.y, 2, a, hot)
end

-- ---- A prism ---------------------------------------------------------------

local function ring(c, slot, x, y, rx, ry, rot, a, col, small)
  local k = small and G.ringSmall or G.ring
  c:put(slot, small and T.ringSmall or T.ring, x, y, 2 * rx * k[1], 2 * ry * k[2], a, col, false, rot)
end

-- The outline of the facets, round a hovered prism.
local HEXAGON = { 0, -0.45, 0.26, -0.16, 0.26, 0.16, 0, 0.45, -0.26, 0.16, -0.26, -0.16, 0, -0.45 }
local function outline(c, slot, x, y, w, h, cs, sn)
  c:line()
  for i = 1, #HEXAGON, 2 do
    local px, py = HEXAGON[i] * w, HEXAGON[i + 1] * h
    c:pt(x + px * cs - py * sn, y + px * sn + py * cs)
  end
  c:stroke(slot, 1.2, WHITE, 0.92, false, "white")
end

-- Slots s0 .. s0 + 9. `lit` is a prism up to the picked level, `picked` the one
-- that carries it, `s` its strain.
local function prism(c, s0, x, y, w, h, rot, lit, picked, s, t, hover)
  local cs, sn = cos(rot), sin(rot)
  local fl = flick(t, s, x * 0.13)
  if lit then
    c:put(s0, "glow", x, y, w * (picked and 2.9 or 2.15), h * (picked and 1.85 or 1.45),
      (picked and 0.68 or 0.38) * fl, s > 0 and mix("#7cc8ff", "#ffe0a8", s * 0.75) or hex("#52aef8"), true, rot)
  else
    c:put(s0, "glow", x, y, w * 1.45, h * 1.05, hover and 0.34 or 0.16, hex("#84b2dc"), true)
  end

  -- Ghosts of the crystal split off its edges, one colour to each side.
  if lit and s > 0 then
    local sep = (2.2 + 3.4 * s) * (0.85 + 0.15 * sin(t * 5.2 + x))
    local a = 0.42 * s * fl
    c:put(s0 + 1, T.edge, x - sep * cs, y - sep * sn, w, h, a, hex("#74f0ff"), true, rot)
    c:put(s0 + 2, T.edge, x + sep * cs, y + sep * sn, w, h, a, hex("#e2a6ff"), true, rot)
    sep = sep * 1.65
    c:put(s0 + 3, T.edge, x + sep * cs - sn, y + sep * sn + cs, w, h, 0.32 * s * fl, hex("#ffd480"), true, rot)
  end

  if picked or hover then
    local small = w < 20
    ring(c, s0 + 4, x, y, w * 0.88, h * 0.20, rot - 0.22, s > 0 and 0.82 or 0.80,
      s > 0 and mix("#c4e8ff", "#ffebb8", s * 0.75) or hex("#b8e4ff"), small)
    ring(c, s0 + 5, x, y, w * 0.76, h * 0.17, rot - 0.31, 0.48, hex("#82c6ff"), small)
  end

  local a = lit and (picked and 1 or 0.90) or hover and 0.96 or 0.84
  c:put(s0 + 6, lit and T.lit or T.dormant, x, y, w, h, a, WHITE, false, rot)
  if lit then
    local col = s > 0 and mix("#b8ecff", "#fff2c8", s * 0.85) or hex(picked and "#b8e8ff" or "#64b8ff")
    c:put(s0 + 7, T.edge, x, y, w, h, (picked and 0.88 or 0.50) * fl, col, true, rot)
  end

  if hover then outline(c, s0 + 8, x, y, w, h, cs, sn) end

  if picked then
    local dy = -h * 0.36
    c:put(s0 + 9, T.star, x - dy * sn, y + dy * cs, 18, 18, 0.88 * fl,
      hex(s > 0 and "#fff4d4" or "#d8f2ff"), true, rot + t * 0.4)
  end
end

-- ---- The split light -------------------------------------------------------

local FAN = {
  { -0.44, "#6eeeff" }, { -0.22, "#6cb2ff" }, { 0.02, "#bc9aff" }, { 0.24, "#ffc676" }, { 0.44, "#fff0ba" },
}
local DUST = { "#8cf2ff", "#ffe29e", "#ddb4ff" }

-- Behind a strained prism: diamond rays from its heart and five coloured rays
-- out of its right facet, longer and brighter with its strain `h`.
local function spectrum(c, slot, i, x, y, h, fl, t)
  c:put(slot, RAYS, x, y, 56 + h * 18, 56 + h * 18, 0.44 * h * fl, hex("#ffe6b8"), true, t * 0.35 + i)
  local x0 = x + 2
  local w0, w1 = 2 / G.raySolid, 4.5 / G.raySolid
  for k = 1, #FAN do
    local ray = FAN[k]
    local len = 34 + 26 * h + sin(t * 4 + k - 1 + i) * 4
    local ex, ey = x + cos(ray[1]) * len, y + sin(ray[1]) * len
    c:quad(slot + 1, T.ray, x0, y - w0, ex, ey - w1, ex, ey + w1, x0, y + w0, 0.58 * h * fl, hex(ray[2]), true)
  end
end

local function dust(c, slot, i, x, y, h, t)
  for k = 0, 2 do
    local u = (t * 0.7 + k * 0.33 + i * 0.19) % 1
    c:put(slot, "dot", x + 8 + u * 26, y + (k - 1) * 14 + sin(u * TAU + i) * 3, 3 * G.dot, 3 * G.dot,
      sin(u * pi) * 0.9 * h, hex(DUST[k + 1]), true)
  end
end

-- ---- The panel -------------------------------------------------------------

local function sky(c, s, t)
  c:rect(1, 0, 0, 324, 116, "#050b18")
  c:put(2, SKY, 162, 54, 330, 124, 0.56, s > 0 and mix("#6aa8f2", "#9ab8ee", s) or hex("#6aa8f2"))
  -- Two copies of the clouds drift past, faster under strain.
  local k = s * 0.7
  local shift = (t * (10 + k * 36)) % 324
  local tint = k > 0 and mix("#8cc4ff", "#6a78c8", k) or hex("#96ccff")
  c:put(3, CLOUDS, 162 - shift, 24, 340, 68, 0.24, tint, true)
  c:put(3, CLOUDS, 486 - shift, 24, 340, 68, 0.24, tint, true)
  -- Darker under the level names, and a silver rail along the top.
  c:grad(4, 0, 76, 324, 40, "V", "#040912", 0, "#040912", 0.88)
  c:rect(5, 14, 9.5, 296, 1, s > 0 and "#ebe0c2" or "#a4d6ff", s > 0 and 0.36 or 0.25)
end

local function art(c, o)
  local n, L, d = o.n, o.L, o.d
  if not G.gap[n] then return end
  local auto = L < 1
  local s = auto and 0 or ED.Mood(L, n, d).s
  local moving = E:MotionOn()
  local t = moving and o.t or STILL

  sky(c, s, t)
  wind(c, t, s, o.think, colX(auto and n or max(1, L), n) + 18)

  local fl = flick(t, s, 2.7)
  for i = 1, n do
    local lit, picked = auto or i <= L, i == L
    local h = ED.Hot(i, L, n, d)
    local pop = (moving and picked and o.dt < 0.35) and sin(o.dt / 0.35 * pi) * 3.5 or 0
    local lift = o.hv == i and -3.5 or 0
    local bob = sin(t * (o.think and 3.2 or 1.4) + i * 1.2) * (lit and 1.8 + h or 0.7)
    local x, y = colX(i, n), G.y + bob + lift - pop
    -- Strained prisms tip left and right by turns, to catch the light.
    local tilt = h > 0 and (i % 2 == 0 and 1 or -1) * (0.09 + 0.09 * h) or 0
    local s0 = 20 + (i - 1) * 16
    if h > 0 then spectrum(c, s0, i, x, y, h, fl, t) end
    local w, tall = 25, 40
    if picked then w, tall = 34, 54 elseif lit then w, tall = 28, 45 end
    prism(c, s0 + 2, x, y, w, tall, tilt, lit, picked, h, t, o.hv == i)
    if h > 0 then dust(c, s0 + 12, i, x, y, h, t) end
  end

  c:inner(110, 12, 0.68)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

local PIPS = { off = "#1c2b42", auto = "#75bdf5", prime = "#a4dcff", calm = "#4a98e8" }

local function btn(c, o)
  local n, L, think = o.n, o.L, o.think
  local t = E:MotionOn() and o.t or STILL
  local s = L < 1 and 0 or ED.Mood(L, n, o.d).s
  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, -0.5, -0.5, 25, 25, o.isBlizzard and "#3f3422" or "#1b2c44")
  c:rect(4, 0, 0, 24, 24, s > 0 and "#0c1630" or "#050d1c")

  if s > 0 then
    c:put(5, "glow", 12, 10, 24, 24, 0.72, hex("#ffe2aa"), true)
    c:put(6, RAYS, 12, 10, 24, 24, 0.55 * s, hex("#ffe8b8"), true, t * 0.5)
  else
    c:put(5, "glow", 12, 10, 20, 20, 0.45, hex("#58b2ff"), true)
  end
  ring(c, 7, 12, 10, 8.6, 3.2, -0.35 + (think and sin(t * 4) * 0.25 or 0), 1,
    hex(s > 0 and "#ffebb8" or "#8ec8ff"), true)
  local rot = s > 0 and 0.12 or think and sin(t * 3.2) * 0.08 or 0
  prism(c, 10, 12, 9.5, 13, 21, rot, true, true, s, t, false)

  ED.Pips(c, 30, L, n, o.d, PIPS)
  local u = o.boom
  if u > 0 and u < 1 then
    local b, size = 1 - u, 36 * (0.4 + 0.8 * u)
    c:put(40, "glow", 12, 12, size, size, b * 0.92, hex("#b8e0ff"), true)
    c:put(41, T.star, 12, 12, 42 * b + 2, 42 * b + 2, b, hex("#eaf6ff"), true, u * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "Skywall Wind-Prisms",
  textures = textures,
  halfTextures = { [T.lit] = T.litSmall, [T.dormant] = T.dormantSmall, [T.edge] = T.edgeSmall },
  fps = 30,
  art = art,
  btn = btn,
  -- A level's name and column are under its prism.
  names = function(i, n)
    return colX(i, n), 87, G.gap[n] + 6, G.gap[n]
  end,
})
