-- Sylvara's Effort Look, Sentinel Moonglaive and Lunar Phases (#154; design in
-- #131 section 1): a row of waxing moons feeding a spinning three-bladed glaive.
-- Past the default the moons go into eclipse and shooting stars cross the sky.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, max, min, sqrt = math.sin, math.cos, math.floor, math.max, math.min, math.sqrt
local pi = math.pi
local TAU = ED.TAU
local clamp, lerp, mix, hex, hash, jit = fx.clamp, fx.lerp, fx.mix, fx.hex, fx.hash, fx.jit
local WHITE, BLACK = fx.WHITE, fx.BLACK

local ID = "sentinel_moonglaive"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

-- ---- Pictures --------------------------------------------------------------

local K = {
  sky = P .. "sky", stars = P .. "stars", moon = P .. "moon", hub = P .. "hub",
  orb = P .. "orb", rays = P .. "rays", star = P .. "star",
  glaive = P .. "glaive", light = P .. "glaive_light",
  tail = P .. "tail", line = P .. "line",
}

local textures = {
  [K.sky] = { "Interface\\Artifacts\\ArtifactUIDruid", 0, 0.87402, 0, 0.60547 },
  [K.stars] = "Interface\\Glues\\Models\\UI_NIGHTELF\\aa_NE_stars_01",
  [K.moon] = "Interface\\Glues\\Models\\UI_NIGHTELF\\moon",
  [K.hub] = "Interface\\UnitPowerBarAlt\\MetalEternium_Circular_Frame",
  -- The eclipse orb alone, a texel and a half in: the crop in #131 takes in a
  -- strip of its neighbour, which shows as stray triangles round the moon.
  [K.orb] = { "Interface\\Artifacts\\Artifacts", 624.5 / 1024, 743.5 / 1024, 317.5 / 1024, 436.5 / 1024 },
  [K.rays] = { "Interface\\Azerite\\HeartOfAzeroth", 0.42969, 0.73926, 0.40625, 0.70215 },
  [K.star] = "Interface\\Cooldown\\star4",
  [K.glaive] = own("huntress_glaive"),
  [K.light] = own("huntress_glaive_glow"),
}

-- Cells of the two sheets (scripts/effort/), cut half a texel inside their edges.
local function cut(key, file, x, y, w, h, sheetW, sheetH)
  textures[key] = { own(file), (x + 0.5) / sheetW, (x + w - 0.5) / sheetW, (y + 0.5) / sheetH, (y + h - 0.5) / sheetH }
  return key
end
-- Moon shadows: nine phases (0..8), then the umbra of the eclipse, from the
-- middle of the moon (9, totality) to far off it (15).
local SHADOW = {}
for k = 0, 15 do
  SHADOW[k] = cut(P .. "shadow" .. k, "moon_shadows", (k % 4) * 64, floor(k / 4) * 64, 64, 64, 256, 256)
end
-- Rings, whose width is this share of their radius.
local RING_WIDTH = { 0.07, 0.14, 0.28 }
local RING = {}
for k = 1, 3 do RING[k] = cut(P .. "ring" .. k, "strokes", (k - 1) * 128, 0, 128, 128, 512, 256) end
cut(K.tail, "strokes", 3 * 128 + 3, 3, 122, 122, 512, 256)
cut(K.line, "strokes", 3, 128 + 3, 122, 122, 512, 256)

-- ---- Geometry --------------------------------------------------------------

local G = {
  gap = { [3] = 70, [4] = 54, [5] = 44 },
  x0 = { [3] = 44, [4] = 35, [5] = 28 },
  rowY = 50,
  gx = 270, gy = 50, dia = 68,
  dot = 1 / 0.945,               -- "dot" fills this much of its picture
  shadow = 63 / (30 / 1.03),     -- a shadow cell's width in moon radii
  ring = 127 / 56,               -- a ring cell's width in ring radii
  moon = 2.08,                   -- the moon picture's width in moon radii
  tilt = -0.18,                  -- how the moon picture is turned
}

-- The lit part of each level's moon, as a shadow cell. The last is a full moon.
local PHASE = { [3] = { 2, 5 }, [4] = { 1, 4, 7 }, [5] = { 0, 3, 6, 8 } }
local AUTO_PHASE = 6 -- a gibbous moon on the button

-- With motion off the picture is still: the clock stands here and nothing shakes.
local STILL = 2

-- ---- Light -----------------------------------------------------------------

local function flick(t, s, k)
  if s <= 0 then return 1 end
  local f = 0.5 + 0.5 * jit(t * (2.6 + 2.2 * s), k)
  return floor(clamp(1 - s * 0.42 * (1 - f) + s * 0.12 * f, 0.38, 1.15) * 40 + 0.5) / 40
end

-- Slowly moving strain steps at 15 Hz: half the frames then write nothing.
local function tick15(t) return floor(t * 15 + 0.001) / 15 end

local function glow(c, slot, x, y, w, h, a, col)
  c:put(slot, "glow", x, y, w, h, min(1, a), col, true)
end

local function dot(c, slot, x, y, r, a, col, add)
  c:put(slot, "dot", x, y, 2 * r * G.dot, 2 * r * G.dot, a, col, add)
end

-- A ring of radius `r` and width about `width`: the nearest of the three, dimmed
-- when it is wider than asked.
local function ring(c, slot, x, y, r, width, col, a, add)
  local share = width / r
  local k = share < 0.1 and 1 or share < 0.2 and 2 or 3
  c:put(slot, RING[k], x, y, r * G.ring, r * G.ring, a * min(1, share / RING_WIDTH[k]), col, add)
end

-- ---- One moon --------------------------------------------------------------
-- Slots 11..22, on the panel and on the button alike. st: 0 asleep, 1 lit, 2 picked.

local function eclipse(c, x, y, r, s, t, fl)
  -- The moon turns violet and the umbra slides over it from the upper left.
  c:put(16, K.moon, x, y, r * G.moon, r * G.moon, 0.96, mix("#d6f7e8", "#d4aaff", s * 1.15), false, G.tilt)
  c:put(17, K.moon, x, y, r * G.moon, r * G.moon, 0.35 * s, hex("#b478ff"), true, G.tilt)
  local slide = clamp((1 - s) / 0.65)
  c:put(18, SHADOW[9 + floor(slide * 6 + 0.5)], x, y, r * G.shadow, r * G.shadow, 1)
  ring(c, 19, x, y, r, 1 + 1.15 * s, hex(s > 0.85 and "#ffffff" or "#dfb8ff"), min(1, (0.52 + 0.46 * s) * fl))
  if s > 0.55 then -- the corona, from the deep eclipse on
    local d = r * (2.6 + 0.75 * s) * 0.94 -- the trimmed crop is that much tighter
    c:put(20, K.orb .. "~", x, y, d, d, min(1, (s - 0.45) / 0.55 * 0.92 * fl), hex("#c88eff"), true, t * 0.25)
  end
  if s > 0.6 then -- the diamond ring on the rim
    local d = r * (s > 0.9 and 2.4 or 1.55)
    c:put(21, K.star, x + r * 0.72, y + r * 0.52, d, d, min(1, (0.62 + 0.38 * s) * fl),
      hex(s > 0.9 and "#ffffff" or "#ecd4ff"), true, t * 0.4)
  end
end

local function waxing(c, x, y, r, cell, st, auto, isBtn)
  local lit, pick = st > 0, st > 1
  local col = pick and "#ebfff5" or lit and "#bff5d8" or auto and "#8edcb2" or "#58786a"
  c:put(16, K.moon, x, y, r * G.moon, r * G.moon, lit and 0.98 or auto and 0.76 or 0.52, hex(col), false, G.tilt)
  if lit then
    c:put(17, K.moon, x, y, r * G.moon, r * G.moon, pick and 0.34 or 0.16, hex("#7af5b4"), true, G.tilt)
  end
  if cell then
    c:put(18, SHADOW[cell], x, y, r * G.shadow, r * G.shadow, lit and 0.93 or 0.88, hex("#040b08"))
  end
  ring(c, 19, x, y, r, pick and 1.15 or 0.8, hex(pick and "#d2ffe8" or lit and "#82e0b0" or "#5c8270"),
    pick and 0.72 or lit and 0.36 or 0.24)
  if pick and not isBtn then
    c:put(21, K.star, x + r * 0.62, y - r * 0.62, r * 1.25, r * 1.25, 0.76, hex("#e6fff3"), true)
  end
end

local function moon(c, x, y, r, cell, st, s, flare, t, tm, seed, auto, hover, isBtn)
  local lit, pick = st > 0, st > 1
  local fl = flick(tm, s, seed * 0.17)
  if lit then
    local d = r * (pick and 3.2 + 1.1 * s or 2.2 + 0.6 * s)
    glow(c, 11, x, y, d, d, ((pick and 0.42 + 0.34 * s or 0.20 + 0.22 * s) + flare * 0.3) * fl,
      s > 0 and mix("#58e89a", "#b67cff", s) or hex("#52e092"))
  elseif auto then
    glow(c, 11, x, y, r * 2.2, r * 2.2, 0.24 + 0.08 * sin(t * 1.4 + seed * 0.04), hex("#52e092"))
  end
  if not isBtn and lit and s > 0 then -- shock ripples of the eclipse
    for k = 0, s > 0.85 and 1 or 0 do
      local u = (tm * (0.45 + 0.65 * s) + seed * 0.039 + k * 0.5) % 1
      ring(c, 12, x, y, r * (1.05 + u * (0.75 + 0.85 * s)), 0.85 + 0.65 * s, hex("#cfa4ff"),
        (1 - u) * (0.28 + 0.42 * s) * fl)
    end
  end
  if not isBtn and (pick or hover) then -- the halo, and on the picked moon its star
    ring(c, 13, x, y, r + 4, pick and 1.25 or 0.9, hex(pick and (s > 0 and "#dfb8ff" or "#96f7c4") or "#c8ffe4"),
      pick and 0.72 * fl or 0.45)
    if pick then
      local a = t * (0.85 + 2.8 * s)
      local ox, oy = x + cos(a) * (r + 4), y + sin(a) * (r + 4)
      glow(c, 14, ox, oy, 8, 8, 0.85 * fl, hex(s > 0 and "#f4e6ff" or "#d8ffec"))
      dot(c, 15, ox, oy, 1.35, 1, WHITE)
    end
  end
  if s > 0 and lit then
    eclipse(c, x, y, r, s, t, fl)
  else
    waxing(c, x, y, r, cell, st, auto, isBtn)
  end
end

-- ---- The sky ---------------------------------------------------------------

local function sky(c, s, fl)
  local strained = s > 0
  c:rect(0, 0, 0, 324, 116, strained and "#090514" or "#050c09")
  c:put(1, K.sky, 162, 58, 330, 122, 0.94, strained and mix("#b6ebd0", "#c09eff", s * 0.88) or hex("#bcecd4"))
  local top, mid = strained and "#14082a" or "#040c09", strained and "#120824" or "#040b08"
  local a1, a2 = strained and 0.26 + 0.22 * s or 0.24, strained and 0.34 + 0.22 * s or 0.34
  c:grad(2, 0, 0, 324, 72, "V", top, a1, mid, a2)
  c:grad(3, 0, 72, 324, 44, "V", mid, a2, "#030706", 0.88)
  c:put(4, K.stars, 150, 26, 300, 70, 0.26 + 0.16 * s, hex(strained and "#e6ccff" or "#d8ffec"), true)
end

-- Shooting stars: one, three, then five faster ones.
local function starfall(c, s, t, fl)
  local count = s > 0.85 and 5 or s > 0.5 and 3 or 1
  for k = 0, count - 1 do
    local u = (t * (0.55 + 0.65 * s + (k % 3) * 0.14) + k / count + hash(k * 9.7)) % 1
    local x = 95 + hash(k * 13.1) * 235 - u * 115
    local y = -6 + hash(k * 5.3) * 18 + u * 86
    local tail = 18 + 16 * s
    local a = min(1, sin(u * pi) * (0.45 + 0.5 * s) * fl)
    local ux, uy = -tail / 2, tail * 0.37
    local half = (1.2 + 0.8 * s) * 0.67 / sqrt(ux * ux + uy * uy)
    c:affine(5, K.tail, x - ux, y - uy, ux, uy, -uy * half, ux * half, a, WHITE, true)
    dot(c, 6, x, y, 1.3 + 0.5 * s, a, hex("#fffaff"), true)
  end
end

-- How far the sightline is off its row at u (0..1) of its length.
local function wave(u, s, t)
  if s <= 0 then return 0 end
  return sin(u * pi * (3 + 2 * s) - t * (3.2 + 5.5 * s)) * (1.2 + 4.4 * s * s) * sin(u * pi)
end

-- The sightline from the first moon to the glaive: straight, then one tidal
-- wave, then two that weave against each other. Never a bolt.
local function sightline(c, o, s, t, fl)
  local x0, x1 = G.x0[o.n], G.gx - 24
  c:put(7, K.line, (x0 + G.gx - 28) / 2, G.rowY, G.gx - 28 - x0, 1.5, 0.16, hex("#94e0bc"))
  local col = s > 0 and mix("#58e89a", "#bc82ff", s) or hex("#58e89a")
  local strong = (0.50 + 0.34 * s) * fl
  local pieces, per = 4, s > 0 and 6 or 1
  for strand = 1, s > 0.55 and 2 or 1 do
    local sign = strand == 1 and 1 or -1
    local width = (strand == 1 and 1.8 + 0.9 * s or 1.2) * 1.33
    for piece = 0, pieces - 1 do
      c:line()
      for k = piece * per, (piece + 1) * per do
        local u = k / (pieces * per)
        c:pt(lerp(x0, x1, u), G.rowY + sign * wave(u, s, t))
      end
      c:stroke(8, width, col, floor(lerp(0.16 * fl, strong, (piece + 0.5) / pieces) * 40 + 0.5) / 40, true, K.line)
    end
  end
  -- Motes of starlight gliding into the glaive.
  local count = s > 0.65 and 3 or (o.think or s > 0) and 2 or 1
  local pace = 0.28 + 0.55 * (o.L / o.n) + (o.think and 0.55 or 0)
  for k = 0, count - 1 do
    local u = (t * pace + k / count) % 1
    local x, y = lerp(x0, G.gx - 26, u), G.rowY + wave(u, s, t)
    glow(c, 9, x, y, 14, 9, 0.55 * fl, col)
    dot(c, 10, x, y, 1.35, 1, hex(s > 0 and "#f6eaff" or "#e6fff3"))
  end
end

local function row(c, o, s, t, tm, quake)
  local n, L = o.n, o.L
  local auto = L < 1
  local pickedFor = E:MotionOn() and clamp(o.dt / 0.36) or 1
  for i = 1, n do
    local x = G.x0[n] + (i - 1) * G.gap[n]
    local st = auto and 0 or i == L and 2 or i < L and 1 or 0
    local h = ED.Hot(i, L, n, o.d)
    local shake = h > 0 and (0.45 + 1.9 * h * h) * (o.think and 1.25 or 1) * quake or 0
    local jx, jy = 0, 0
    if shake > 0 then
      jx = jit(tm * (3.8 + 4.5 * h), i * 3.1) * shake
      jy = jit(tm * (3.2 + 4.2 * h), i * 5.7) * shake
    end
    local r = st > 1 and 13.6 or 11.4
    local clicked = i == L and pickedFor < 1
    moon(c, x + jx, G.rowY + jy, r, PHASE[n][i], st, h, clicked and (1 - pickedFor) * 0.8 or 0, t, tm, x,
      auto, o.hv == i, false)
    if clicked then
      glow(c, 22, x, G.rowY, 44, 44, (1 - pickedFor) * 0.62, hex(s > 0 and "#ebd4ff" or "#d6ffea"))
    end
  end
end

-- ---- The glaive ------------------------------------------------------------

-- The glaive's own turn, in radians. It only ever moves on, so a new level or a
-- new pace changes how fast it spins, never where it is.
local angle = 0

local function tick(o, dt)
  local frac = o.L < 1 and 0.35 or (o.L - 1) / max(1, o.n - 1)
  local speed = (0.22 + 5.98 * frac ^ 2.05) * (o.think and 1.45 or 1) -- radians a second
  angle = (angle + dt * speed) % TAU
end

local function glaive(c, o, s, t, tm, fl, quake)
  local shake = s > 0 and (0.55 + 2.65 * s * s) * (o.think and 1.25 or 1) * quake or 0
  local x, y, d = G.gx, G.gy, G.dia
  if shake > 0 then
    x = x + jit(tm * (6.5 + 8.5 * s), 19.3) * shake
    y = y + jit(tm * (5.9 + 8.1 * s), 27.1) * shake
  end
  if s > 0.35 then
    local w = 86 + 24 * s
    c:put(23, K.rays .. "~", x, y, w, w, (0.22 + 0.36 * s) * fl, hex("#b87cff"), true, t * (0.22 + 0.35 * s))
  end
  glow(c, 24, x, y, d * 1.32, d * 1.32, (s > 0 and 0.56 or 0.24) * fl,
    s > 0 and mix("#52e092", "#b67cff", s) or hex("#4ee090"))
  local edge = s > 0 and mix("#9ef8c8", "#d49eff", s) or hex("#7ef7b8")
  if o.think or s > 0 then -- ghosts of the blades trailing behind
    local ghosts, lag = s > 0 and 3 or 2, s > 0 and 0.24 or 0.16
    for k = 1, ghosts do
      c:put(25, K.light, x, y, d, d, (s > 0 and 0.48 * s or 0.24) * (1 - k / (ghosts + 1)) * fl, edge, true,
        angle - k * lag)
    end
  end
  c:put(26, K.glaive, x + d * 0.025, y + d * 0.045, d, d, 0.55, BLACK, false, angle)
  c:put(27, K.glaive, x, y, d, d, 0.98, s > 0 and mix("#ffffff", "#eed4ff", s) or WHITE, false, angle)
  if s > 0 then -- the steel takes the violet light
    c:put(28, K.glaive, x, y, d, d, 0.34 * s, hex("#5a48c0"), true, angle)
  end
  c:put(29, K.light, x, y, d, d, min(1, (s > 0 and 0.85 or 0.52) * fl), edge, true, angle)
  local hub = d * 0.34
  c:put(30, K.hub, x, y, hub, hub, 0.98, hex(s > 0 and "#d8c2ff" or "#d2efe2"), false, -angle * 0.2)
  local gem = hub * 0.26
  local heart = hex(s > 0 and "#cc94ff" or "#7ef7b8")
  dot(c, 31, x, y, gem, 1, hex(s > 0 and "#4a1b86" or "#125432"))
  c:put(32, "glow", x, y, gem * 2.8, gem * 2.8, 1, heart)
  glow(c, 33, x, y, gem * 2.6, gem * 2.6, 0.45, heart)
  c:put(34, "glow", x - gem * 0.28, y - gem * 0.28, gem * 1.3, gem * 1.3, 1, WHITE)
end

-- ---- The panel -------------------------------------------------------------

local function art(c, o)
  if not G.gap[o.n] then return end
  local still = not E:MotionOn()
  local t, quake = still and STILL or o.t, still and 0 or 1
  local tm = tick15(t)
  local s = o.L < 1 and 0 or ED.Mood(o.L, o.n, o.d).s
  local fl = flick(tm, s, 5.1)
  sky(c, s, fl)
  if s > 0 then starfall(c, s, t, fl) end
  sightline(c, o, s, t, fl)
  row(c, o, s, t, tm, quake)
  glaive(c, o, s, t, tm, fl, quake)
  c:inner(35, 12, 0.68)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

local PIPS = { off = "#22362a", auto = "#5ce090", prime = "#7ef7b2", calm = "#40b872" }

local function btn(c, o)
  local n, L, d, think = o.n, o.L, o.d, o.think
  local t = E:MotionOn() and o.t or STILL
  local auto = L < 1
  local mood = ED.Mood(L, n, d)
  local s = auto and 0 or mood.s
  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, 0, 0, 24, 24, s > 0 and mix("#08100d", "#160828", s) or "#050e0a")

  local x, y = 12, 9.8
  if think and s > 0 and E:MotionOn() then
    x, y = x + jit(t * 7, 3) * 0.9 * s, y + jit(t * 6.3, 9) * 0.9 * s
  end
  local cell = AUTO_PHASE
  if not auto then cell = PHASE[n] and PHASE[n][L] end
  local st = auto and 0 or mood.p == 1 and 2 or 1
  moon(c, x, y, 7.2, cell, st, s, 0, t, tick15(t), x, auto, false, true)
  if think then -- a mote of starlight circling while a question is pending
    local a = t * (2.6 + 3.4 * s)
    local ox, oy = 12 + cos(a) * 8.6, 9.8 + sin(a) * 4.2
    glow(c, 23, ox, oy, 7, 7, 0.9, hex(s > 0 and "#ebd4ff" or "#d8ffec"))
    dot(c, 24, ox, oy, 1.15, 1, WHITE)
  end

  ED.Pips(c, 30, L, n, d, PIPS)
  local boom = o.boom
  if boom > 0 and boom < 1 then
    local left = 1 - boom
    local wide = 34 * (0.4 + 0.8 * boom)
    glow(c, 40, 12, 12, wide, wide, left * 0.9, hex("#a6f7c8"))
    c:put(41, K.star, 12, 12, 42 * left + 2, 42 * left + 2, left, hex("#e6fff2"), true, boom * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "Sentinel Moonglaive",
  textures = textures,
  fps = 30,
  tick = tick,
  art = art,
  btn = btn,
  names = function(i, n)
    local gap = G.gap[n]
    return G.x0[n] + (i - 1) * gap, 87, gap + 12, gap
  end,
})
