-- Bram's Effort Look, the Uldaman Rune Circle (#118; design in #130 section 1):
-- a Titan stone ring with one carved rune stone per level, lit brass-gold up to
-- the default. Past it the ring tears open in fel green and the stones leave
-- their seats. The runes are five of the Rune Halo's own glyphs.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, max, min, abs = math.sin, math.cos, math.floor, math.max, math.min, math.abs
local acos, pi = math.acos, math.pi
local atan2 = math.atan2 or math.atan
local TAU = ED.TAU
local clamp, lerp, ease, hash, jit, mix, hex = fx.clamp, fx.lerp, fx.ease, fx.hash, fx.jit, fx.mix, fx.hex
local WHITE, BLACK = fx.WHITE, fx.BLACK

local ID = "uldaman_rune_circle"
local function own(name) return ED.Tex.AssetPath(ID .. "_" .. name .. ".tga") end

-- ---- Pictures --------------------------------------------------------------

local P = ID .. "_"
local HALL, RING, LETTERS, RAYS, SWIRL = P .. "hall", P .. "ring", P .. "letters", P .. "rays", P .. "swirl"
local MEDAL, SLAB, RIM, BURST, STAR = P .. "medal", P .. "slab", P .. "rim", P .. "burst", P .. "star"
local RING_GLOW, RING_CORE, CIRCLE = P .. "ring_glow", P .. "ring_core", P .. "circle"
local RECESS, VORTEX, SHAFT, BOLT, CAP = P .. "recess", P .. "vortex", P .. "shaft", P .. "bolt", P .. "cap"
-- The same ring pictures under other names, for pieces of them: a pooled texture
-- keeps its crop, so the whole ring must never be drawn on a piece's texture.
local GLOW_CUT, CORE_CUT = P .. "ring_glow_cut", P .. "ring_core_cut"
local GHOST = P .. "ring_ghost" -- the torn ring's second copy, only ever drawn in pieces
local RUNE = {}

local textures = {
  [HALL] = { "Interface\\EncounterJournal\\UI-EJ-LOREBG-Uldaman", 0.08, 0.72, 0.12, 0.42 },
  [RING] = "Interface\\Glues\\Models\\UI_MAINMENU_WARWITHIN\\UI_MainMenu_WarWithin_Ring01",
  -- A texel and a half inside the crop, or the sheet's neighbours draw a hairline at its edge.
  [LETTERS] = { "Interface\\Challenges\\ChallengeMode", 0.52588, 0.91162, 0.61572, 0.99854 },
  [RAYS] = { "Interface\\Azerite\\HeartOfAzeroth", 0.42969, 0.73926, 0.40625, 0.70215 },
  [SWIRL] = "Interface\\Azerite\\AzeriteCenterBGEffect",
  [MEDAL] = "Interface\\Glues\\Models\\UI_Horde\\Horde_GoblinZep_rocket",
  [SLAB] = { "Interface\\Glues\\Models\\UI_MainMenu_Cataclysm\\UI_strmwnd_stone_bricks_04",
    0.28906, 0.46875, 0.51953, 0.69141 },
  [RIM] = { "Interface\\Artifacts\\Artifacts", 0.01855, 0.10059, 0.20898, 0.29102 },
  [BURST] = "Interface\\Cooldown\\starburst",
  [STAR] = "Interface\\Cooldown\\star4",
  [RING_GLOW] = own("ring_glow"),
  [RING_CORE] = own("ring_core"),
  [GLOW_CUT] = own("ring_glow"),
  [CORE_CUT] = own("ring_core"),
  [GHOST] = own("ring_ghost"),
  [CIRCLE] = own("circle"),
  [RECESS] = own("recess"),
  [VORTEX] = own("vortex"),
  [SHAFT] = own("shaft"),
  [BOLT] = own("bolt"),
  [CAP] = own("cap"),
}
for k = 1, 5 do
  RUNE[k] = P .. "rune" .. k
  textures[RUNE[k]] = { own("runes"), (k - 1) / 8, k / 8, 0, 1 }
end

-- ---- Geometry --------------------------------------------------------------

local KX, KY, KA, KB = 162, 41, 148, 31 -- the floor ellipse
-- The ring-of-light pictures cover this rectangle (scripts/effort/).
local RX, RY, RW, RH = KX - KA - 8, KY - KB - 8, 2 * (KA + 8), 2 * (KB + 8)

local RSET = { [3] = { 1, 3, 5 }, [4] = { 1, 2, 3, 5 }, [5] = { 1, 2, 3, 4, 5 } }
local TILT = { -0.09, 0.05, 0, -0.05, 0.09 } -- how each rune's stone sits
local RUNE_BOX = 64 / 56 -- a strip slot is wider than its glyph
local DOT = 1 / 0.945 -- "dot" fills this much of its picture
local RIM_R = 64 / 60 -- so does the outline circle

local SEAT = { [3] = {}, [4] = {}, [5] = {} }
for n = 3, 5 do
  for i = 1, n do
    local x = ED.ColX(i, n)
    local a = acos(clamp((x - KX) / KA, -0.99, 0.99))
    SEAT[n][i] = { x = x, a = a, y = KY + KB * sin(a) }
  end
end

-- Where a column's edge at ellipse angle v cuts the ring picture.
local function edgeX(v)
  local cs = cos(v)
  if cs > 0.9999 then return KX + KA + 8 end -- the two ends take the picture's margin
  if cs < -0.9999 then return KX - KA - 8 end
  return KX + KA * cs
end

-- The torn ring is a ribbon of its picture: quads between neighbouring points of
-- the ellipse, cut along the ring's normal, so it can break at any angle.
local STEPS = 64 -- points round the circle, as in the prototype
local STEP = 2 * pi / STEPS

-- The two edges of a ribbon reaching `out` outside and `inn` inside the ellipse.
-- `inn` stays under the tightest curve (6.5 units, at the ends).
local function ribbon(out, inn)
  local r = { ox = {}, oy = {}, ix = {}, iy = {} }
  for k = 0, STEPS - 1 do
    local v = k * STEP
    local nx, ny = KB * cos(v), KA * sin(v)
    local len = math.sqrt(nx * nx + ny * ny)
    nx, ny = nx / len, ny / len
    local x, y = KX + KA * cos(v), KY + KB * sin(v)
    r.ox[k], r.oy[k] = x + nx * out, y + ny * out
    r.ix[k], r.iy[k] = x - nx * inn, y - ny * inn
  end
  return r
end
local WIDE, THIN = ribbon(6.4, 5.8), ribbon(3.2, 2.8)
-- This frame's ripple at every point, the points that are gaps, and which steps show.
local EX, EY, GAP, SEG = {}, {}, {}, {}

-- Stones of the frame being drawn (no tables per frame).
local SX, SY, SR, SS, SH, STL = {}, {}, {}, {}, {}, {}
local STONE_MASK = {
  { "uld_m1", "uld_s1" }, { "uld_m2", "uld_s2" }, { "uld_m3", "uld_s3" },
  { "uld_m4", "uld_s4" }, { "uld_m5", "uld_s5" },
}
local BUTTON_MASK = { "uld_bm", "uld_bs" }

-- The tip of the whole circle at high strain. The stone ring and its light are
-- drawn tilted; the carved stones only move with it.
local TC, TS = 1, 0
local function tipped(x, y)
  local dx, dy = x - KX, y - KY
  return KX + dx * TC - dy * TS, KY + dx * TS + dy * TC
end

-- ---- Light -----------------------------------------------------------------

local function flick(t, s, k)
  if s <= 0 then return 1 end
  local f = 0.5 + 0.5 * jit(t * (2.6 + 2.2 * s), k)
  return clamp(1 - s * 0.42 * (1 - f) + s * 0.12 * f, 0.38, 1.15)
end

-- Brass-gold turning fel green with strain.
local function fel(c, s)
  if s <= 0 then return hex(c) end
  return mix(c, "#4cf058", s * 0.95)
end
local function felHot(c, s)
  if s <= 0 then return hex(c) end
  return mix(c, "#c4ff9e", s * 0.95)
end

local function glow(c, slot, x, y, w, h, a, col, add)
  c:put(slot, "glow", x, y, w, h, a, col, add)
end

-- ---- One carved stone ------------------------------------------------------
-- st: 0 asleep, 1 awake, 2 picked. `burn` is this stone's strain. Uses slots
-- base .. base + 19.

local function carve(c, slot, k, x, y, size, a, col, add, rot)
  c:put(slot, RUNE[k], x, y, size * RUNE_BOX, size * RUNE_BOX, a, col, add, rot)
end

local function stone(c, base, masks, x, y, r, k, st, burn, flare, t, auto, hv, tilt)
  local tone = hex(st > 1 and "#b29b76" or st > 0 and "#8e7c60" or "#766a58")
  local lit = hex(st > 1 and "#f0d19f" or st > 0 and "#c0a782" or "#9f8f77") -- 1.35 x tone, for the face

  glow(c, base, x, y + r * 0.95, r * 2.5, r, 0.78, BLACK)
  if st > 0 then
    local halo = burn > 0 and mix("#e09622", "#2ce042", burn) or hex("#e09622")
    glow(c, base + 1, x, y, r * (st > 1 and 3.5 or 2.6), r * (st > 1 and 3.2 or 2.4),
      (st > 1 and 0.65 or 0.28) + flare * 0.35, halo, true)
  end

  -- Sides, the studded face and the hollow carved into it.
  local side = r * 2.08 * DOT
  c:put(base + 2, "dot", x, y + 3.2 * r / 17, side, side, 1, hex("#221a10"))
  c:put(base + 3, "dot", x, y + 1.6 * r / 17, side, side, 1, hex("#453626"))
  local face, hollow = r * 2.02 * DOT, r * 1.5 * DOT
  c:mask(masks[1], "dot", x, y, face, face)
  c:put(base + 5, MEDAL .. "~", x, y, r * 2.12, r * 2.12, 1, lit, false, tilt, masks[1])
  c:mask(masks[2], "dot", x, y, hollow, hollow)
  c:put(base + 7, SLAB .. "~", x, y, r * 1.53, r * 1.53, 1, tone, false, tilt, masks[2])
  c:put(base + 8, RECESS, x, y, r * 1.5, r * 1.5, 1, WHITE)

  local rimA = st > 0 and (st > 1 and 0.52 or 0.26) + flare * 0.3 or (hv and 0.65 or 0.38)
  local rim = st > 0 and (burn > 0 and mix("#ffd872", "#54f058", burn) or hex("#ffd872")) or hex("#c8a66e")
  c:put(base + 9, RIM .. "~", x, y, r * 2.15, r * 2.15, rimA, rim, true)

  local g = r * 1.18
  if st > 0 then
    local halo = burn > 0 and mix("#e09622", "#2ce042", burn) or hex("#e09622")
    local col, core
    if st > 1 then
      col = burn > 0 and mix("#ffe89c", "#54f058", burn) or hex("#ffe89c")
      core = burn > 0 and mix("#ffffff", "#d6ffae", burn) or WHITE
    else
      col = burn > 0 and mix("#f5b842", "#54f058", burn) or hex("#f5b842")
      core = burn > 0 and mix("#fff2c2", "#d6ffae", burn) or hex("#fff2c2")
    end
    glow(c, base + 10, x, y, g * 1.55, g * 1.55, 0.75, hex("#140c02"))
    glow(c, base + 11, x, y, g * 1.7, g * 1.7,
      (st > 1 and 0.75 or 0.48) * (0.9 + 0.1 * sin(t * 1.7 + k * 2)) + flare * 0.3, halo, true)
    carve(c, base + 12, k, x + 0.6, y + 0.8, g * 1.04, 0.72, hex("#060402"), false, tilt)
    carve(c, base + 14, k, x, y, g * 1.03, 1, col, true, tilt)
    carve(c, base + 15, k, x, y, g * 0.92, (st > 1 and 0.72 or 0.45) * (1 - 0.3 * burn), core, true, tilt)
    if burn > 0 then -- it shows twice
      carve(c, base + 16, k, x + 0.11 * burn * g, y - 0.08 * burn * g, g * 1.05, 0.55 * burn,
        hex("#78ff7a"), true, tilt * 1.6)
    end
    if st > 1 then
      local d = r * 2.32 * RIM_R
      c:put(base + 17, CIRCLE, x, y, d, d, 0.85, burn > 0 and mix("#ffe28c", "#54f058", burn) or hex("#ffe28c"))
      if burn == 0 then
        c:put(base + 18, STAR, x - r * 0.68, y - r * 0.74, r * 1.2, r * 1.2, 0.65 + 0.25 * sin(t * 1.6),
          hex("#fff2c2"), true)
      end
    end
  else
    if auto then
      glow(c, base + 10, x, y, g * 1.5, g * 1.5, 0.42 + 0.14 * sin(t * 1.25 + k * 0.9), hex("#e09622"), true)
    end
    glow(c, base + 11, x, y, g * 1.55, g * 1.55, 0.85, hex("#060504"))
    carve(c, base + 12, k, x + 0.5, y + 0.6, g, 0.65, hex("#050403"), false, tilt)
    carve(c, base + 14, k, x, y, g, 0.88, hex(auto and "#e6b256" or hv and "#d4a660" or "#9c7c48"), true, tilt)
  end
  if hv then
    local d = r * 2.28 * RIM_R
    c:put(base + 19, CIRCLE, x, y, d, d, 0.92, hex("#ffe8a2"))
  end
end

-- ---- The ring of light -----------------------------------------------------

-- The closed, even ring.
local function ringWhole(c, a, outer, inner)
  c:put(30, RING_GLOW, KX, KY, RW, RH, 0.55 * a, outer, true)
  c:put(31, RING_CORE, KX, KY, RW, RH, 0.92 * a, inner, true)
end

-- How far the torn ring is off its ellipse at angle v.
local function ripple(v, tt)
  return 0.022 * sin(v * 7 + tt * 5.3) + 0.018 * sin(v * 13 - tt * 8.1) + 0.03 * sin(v * 3 + tt * 2.2) * sin(tt * 1.7)
end

-- The front (lower) or back half of the ring's picture between angles p < q.
local function ringPiece(c, slot, key, p, q, front, a, col)
  local x0, x1 = edgeX(p), edgeX(q)
  if x0 > x1 then x0, x1 = x1, x0 end
  local y0, y1 = front and KY or RY, front and RY + RH or KY
  local t = c:quad(slot, key, x0, y0, x1, y0, x1, y1, x0, y1, a, col, true)
  if t then
    t:SetTexCoord((x0 - RX) / RW, (x1 - RX) / RW, front and 0.5 or 0, front and 1 or 0.5)
    t._cut = nil
  end
end

-- The lit part from angle lo to hi (hi - lo may be any part of a circle).
local function ringArc(c, lo, hi, a, outer, inner)
  if hi - lo >= TAU - 0.001 then return ringWhole(c, a, outer, inner) end
  local k = floor(lo / pi)
  while k * pi < hi do
    local p, q = max(lo, k * pi), min(hi, (k + 1) * pi)
    if q - p > 0.001 then
      local base = 2 * pi * floor(k / 2)
      ringPiece(c, 30, GLOW_CUT, p - base, q - base, k % 2 == 0, 0.55 * a, outer)
      ringPiece(c, 31, CORE_CUT, p - base, q - base, k % 2 == 0, 0.92 * a, inner)
    end
    k = k + 1
  end
end

-- The ribbon from point i to point j (one or two steps on), moved by (ox, oy).
local function ringStretch(c, slot, key, r, i, j, a, colour, ox, oy)
  local k = j % STEPS
  local ax, ay, bx, by = EX[i] + ox, EY[i] + oy, EX[k] + ox, EY[k] + oy
  local t = c:quad(slot, key, r.ox[i] + ax, r.oy[i] + ay, r.ox[k] + bx, r.oy[k] + by,
    r.ix[k] + bx, r.iy[k] + by, r.ix[i] + ax, r.iy[i] + ay, a, colour, true)
  local id = i * STEPS + k
  if t and t._cut ~= id then -- the corners' places in the picture: UL, LL, UR, LR
    t._cut = id
    t:SetTexCoord((r.ox[i] - RX) / RW, (r.oy[i] - RY) / RH, (r.ix[i] - RX) / RW, (r.iy[i] - RY) / RH,
      (r.ox[k] - RX) / RW, (r.oy[k] - RY) / RH, (r.ix[k] - RX) / RW, (r.iy[k] - RY) / RH)
  end
end

-- A round end where the torn ring breaks off, pointing along the ring (`way` +-1).
local function ringCap(c, slot, k, way, size, a, colour, ox, oy)
  local v = k * STEP
  local rot = atan2(way * KB * cos(v), -way * KA * sin(v))
  c:put(slot, CAP, KX + KA * cos(v) + EX[k] + ox, KY + KB * sin(v) + EY[k] + oy, size, size, a, colour, true, rot)
end

-- Past the default the closed ring is jagged, has gaps, and shows twice.
local function ringTorn(c, s, t, fl, outer, inner)
  for k = 0, STEPS - 1 do
    local v = k * STEP
    local d = s * ripple(v, t)
    EX[k], EY[k] = KA * d * cos(v), KB * d * sin(v)
    GAP[k] = s > 0.5 and sin(v * 4 + 1.1 + t * 0.35) + 0.6 * sin(v * 9 - t * 0.8) > 1.75 - 1.15 * s
  end
  for k = 0, STEPS - 1 do SEG[k] = not (GAP[k] or GAP[(k + 1) % STEPS]) end
  -- The second copy: its picture has the glow and the core in one (scripts/effort/), darkened
  -- by 1.44. Its round ends are two caps, as the ring's are.
  local strength = 0.48 * s * fl
  local green, pale = hex("#3cf052"), hex("#a8ff9e")
  local gx, gy = 3.2 * s, -3.6 * s
  -- Two steps to a quad, one where the other is torn away.
  for k = 0, STEPS - 2, 2 do
    local i, j = k, k + 2
    if not SEG[k] then i = k + 1 end
    if not SEG[k + 1] then j = k + 1 end
    if i < j then
      ringStretch(c, 30, GLOW_CUT, WIDE, i, j, 0.55 * fl, outer, 0, 0)
      ringStretch(c, 31, CORE_CUT, THIN, i, j, 0.92 * fl, inner, 0, 0)
      ringStretch(c, 32, GHOST, WIDE, i, j, 1.44 * strength, WHITE, gx, gy)
    end
  end
  for k = 0, STEPS - 1 do
    local before = SEG[(k - 1) % STEPS]
    if before ~= SEG[k] then
      local way = before and 1 or -1
      ringCap(c, 30, k, way, 9.5, 0.55 * fl, outer, 0, 0)
      ringCap(c, 31, k, way, 3.2, 0.92 * fl, inner, 0, 0)
      ringCap(c, 32, k, way, 9.5, 0.55 * strength, green, gx, gy)
      ringCap(c, 33, k, way, 3.2, 0.92 * strength, pale, gx, gy)
    end
  end
end

-- ---- Lightning -------------------------------------------------------------

local function bolt(c, slot, x0, y0, x1, y1, seed, amp, a)
  local dx, dy = x1 - x0, y1 - y0
  local l = math.sqrt(dx * dx + dy * dy)
  if l < 1 then return end
  c:line()
  for i = 0, 6 do
    local u = i / 6
    local o = (hash(seed + i * 1.7) - 0.5) * 2 * amp * sin(u * pi)
    c:pt(x0 + dx * u - dy / l * o, y0 + dy * u + dx / l * o)
  end
  c:stroke(slot, 4.3, WHITE, a, true, BOLT)
end

-- ---- The panel picture, 324 x 116 ------------------------------------------

local function art(c, o)
  local n, L, F, t, think = o.n, o.L, o.F, o.t, o.think
  local rset, seat = RSET[n], SEAT[n]
  if not rset then return end
  -- With motion off the panel draws once per change, so it shows the end state.
  local u = E:MotionOn() and clamp(o.dt / 0.42) or 1
  local mo, mf = ED.Mood(L, n, o.d), ED.Mood(F, n, o.d)
  local s = L < 1 and 0 or mo.s
  local full, fullF = L > 0 and mo.p == 1, F > 0 and mf.p == 1
  local q = L < 1 and 0 or full and 1 or mo.p * 0.7
  local eased = ease(u)
  -- What strain moves steps 15 times a second, so half the frames rewrite nothing.
  local tm = s > 0 and floor(t * 15 + 0.001) / 15 or t
  local fl = flick(tm, think and min(1, s * 1.25) or s, 2)
  local a1 = seat[1].a -- the light starts at the first stone
  local e1 = L < 1 and a1 or lerp(F > 0 and seat[F] and seat[F].a or a1, seat[L].a, eased)
  local shut = full and (fullF and 1 or eased) or 0

  -- At high strain the whole circle tips like a cracked stone plate.
  local tip = s * s * (0.034 + 0.02 * jit(tm * (think and 1.5 or 0.8), 31))
  local zoom = 1 + 0.04 * s * s
  TC, TS = cos(tip) * zoom, sin(tip) * zoom

  -- The Uldaman vault, fading into the dark of the floor.
  c:rect(0, -20, -20, 364, 156, "#0b0805")
  c:put(1, HALL, 162, 26, 344, 132, 0.95, hex("#d8a65a"))
  c:put(2, HALL, 162, 26, 344, 132, 0.34, hex("#ffbe58"), true)
  glow(c, 3, 162, 24, 210, 44, 0.28, hex("#d48622"), true)
  c:grad(4, 0, 18, 324, 36.4, "V", "#0e0a06", 0, "#0f0b07", 0.82)
  c:grad(5, 0, 54.4, 324, 19.6, "V", "#0f0b07", 0.82, "#0a0704", 0.97)
  c:grad(6, 0, 74, 324, 42, "V", "#0a0704", 0.97, "#0a0704", 0.97)

  if tip ~= 0 then c:tilt(tip, zoom, KX, KY) end

  -- The stone ring: shadow, four layers of thickness, then its top four times,
  -- a quarter pixel apart, so the fine carving doesn't break into speckles.
  local W, H = KA / 0.41, KB / 0.41
  c:put(10, RING .. "~", KX, KY + 8, W * 1.02, H * 1.05, 0.55, BLACK)
  local depth = hex("#3a2d1e")
  c:put(11, RING .. "~", KX, KY + 4.6, W, H, 1, depth)
  c:put(12, RING .. "~", KX, KY + 3.4, W, H, 1, depth)
  c:put(13, RING .. "~", KX, KY + 2.2, W, H, 1, depth)
  c:put(14, RING .. "~", KX, KY + 1.1, W, H, 1, depth)
  c:fine(15, RING .. "~", KX, KY, W, H, hex("#f0d8a8"))
  c:put(19, RING .. "~", KX, KY, W, H, 0.32, hex("#c4a268"), true)

  if s > 0 then c:rect(20, -10, -10, 344, 136, "#0c2e06", 0.42 * s) end

  -- Carved script lying flat inside the ring.
  local spin, tw, th = t * (think and 0.22 or 0.022), KA * 0.69 / 0.44, KB * 0.69 / 0.44
  c:floor(21, LETTERS .. "~", KX, KY, tw, th, spin, 0.48, hex("#a8844c"))
  if L > 0 then
    local col = fel("#ffd268", s)
    c:floor(22, LETTERS .. "~", KX, KY, tw, th, spin, (0.4 + 0.72 * q) * fl * (full and 1 or 0.5), col, true)
    if full then
      c:floor(23, LETTERS .. "~", KX, KY, tw, th, s > 0 and -spin * 1.7 + 0.3 or spin, 0.58 * fl, col, true)
    end

    -- The heart of the circle.
    local sw = 24 + 86 * q + 66 * q * q
    local sh = sw * 0.42
    local br = 1 + 0.05 * sin(t * 1.1) + s * 0.14 * jit(t * 1.6, 3)
    glow(c, 24, KX, KY, (18 + 90 * q + 60 * q * q) * br, (10 + 48 * q) * br, (0.16 + 0.72 * q) * fl,
      fel("#e8961c", s), true)
    if not full then
      glow(c, 25, KX, KY, KA * 1.4, KB * 1.4, max(0, q - 0.2) * 0.55, hex("#b86e14"), true)
      local w = 50 + 170 * q * q
      c:floor(26, RAYS .. "~", KX, KY, w, w * 0.4, t * 0.03, max(0, q - 0.12) * 0.9, hex("#ffca64"), true)
    end
    c:floor(27, SWIRL .. "~", KX + s * 3 * jit(t * 1.3, 5), KY, sw * br, sh * br, -t * (think and 1.4 or 0.07 + s * 0.7),
      (0.28 + 0.72 * q) * fl, fel("#f2ae34", s), true)
    c:floor(28, SWIRL .. "~", KX - s * 3 * jit(t * 1.1, 6), KY, sw * 0.6, sh * 0.6, t * (think and 1.9 or 0.1 + s * 0.9),
      0.18 + 0.58 * q, felHot("#ffe28e", s), true)
    glow(c, 29, KX, KY, 10 + 18 * q, 6 + 10 * q, 0.38 + 0.52 * q, felHot("#fff3c8", s), true)
  else -- Automatic: a calm, breathing heart
    local b = 0.5 + 0.5 * sin(t * 1.25)
    glow(c, 24, KX, KY, 150, 52, 0.46 + 0.1 * b, hex("#e8961c"), true)
    c:floor(27, SWIRL .. "~", KX, KY, 128, 53, t * 0.12, 0.92, hex("#f2ae34"), true)
    c:floor(28, SWIRL .. "~", KX, KY, 68, 28, -t * 0.16, 0.8, hex("#ffe28e"), true)
    glow(c, 29, KX, KY, 34 + 8 * b, 18 + 5 * b, 0.5 + 0.3 * b, hex("#fff3c8"), true)
  end

  -- The light along the ring.
  if L > 0 then
    if s > 0 and shut >= 0.99 then
      ringTorn(c, s, tm * (think and 1.7 or 1), fl, fel("#f09c1e", s), felHot("#fff0b8", s))
    else
      local outer, inner = hex("#f09c1e"), hex("#fff0b8")
      if shut >= 0.99 then
        ringWhole(c, think and 0.82 + 0.18 * sin(t * 2.4) or 1, outer, inner)
      elseif shut > 0 then -- both ends run round the back and meet
        local mid = (a1 + e1 + TAU) / 2
        ringArc(c, lerp(e1 + TAU, mid, shut) - TAU, lerp(a1, mid, shut), 1, outer, inner)
      elseif L > 1 or abs(e1 - a1) > 0.02 then
        ringArc(c, e1, a1, 0.6 + 0.4 * q, outer, inner)
      end
    end
  end

  -- The closed circle stands up in light; past strain 0.4 a void opens in it.
  if full then
    local a = (fullF and 1 or eased) * (s > 0 and 0.68 - 0.18 * s or 0.72) * fl
    local br = 1 + (s > 0 and 0.13 * s * jit(t * 1.9, 8) or 0.05 * sin(t * (think and 2.4 or 0.9)))
    local rays = fel("#ffca64", s)
    c:floor(34, RAYS .. "~", KX, KY, 290 * br, 108 * br, t * 0.03, 0.88 * a, rays, true)
    c:floor(35, RAYS .. "~", KX + s * 4, KY, 186, 80, 1 - t * 0.045, 0.72 * a, felHot("#fff3c8", s), true)
    for i = 0, 5 do
      c:put(36, SHAFT, KX + cos(i * 1.05 + t * 0.35) * 44, (KY + 12) / 2, 10, KY + 12, 0.24 * a, rays, true)
    end
    if s > 0.4 then
      local rx = (18 + 38 * clamp((s - 0.4) / 0.6)) * (1 + 0.08 * jit(t * 3.2, 19))
      c:put(38, VORTEX, KX, KY, 2 * rx, 2 * rx * 0.38, 0.92, WHITE)
      c:floor(39, SWIRL .. "~", KX, KY, 1.7 * rx, 1.7 * rx * 0.38, -t * (think and 3 or 1.4), 0.6 * clamp((s - 0.4) / 0.6),
        fel("#f2ae34", s), true)
    end
  end

  c:tilt()

  -- Stones past the default have left their seats and sit crooked.
  for i = 1, n do
    local st = L < 1 and 0 or (i == L and 2 or i < L and 1 or 0)
    local h = ED.Hot(i, L, n, o.d)
    local x, y, tilt = seat[i].x, seat[i].y, TILT[rset[i]]
    if st > 0 and h > 0 then
      y = y - (6 + 11 * h + sin(tm * 2.4 + i * 1.9) * 2.2 * h)
      x = x + jit(tm * (think and 3.5 or 1.7), i * 3) * 2.6 * h
      tilt = tilt + (i % 2 == 0 and 1 or -1) * (0.14 + 0.24 * h) + 0.08 * h * jit(tm * 2.5, i)
    end
    if tip ~= 0 then x, y = tipped(x, y) end
    SX[i], SY[i], SR[i], SS[i], SH[i], STL[i] = x, y, (st > 1 and 18.2 or 16.4) * zoom, st, h, tilt + tip
  end

  -- Fel lightning from stone to stone, and from the picked one into the void.
  if s > 0 and L > 1 then
    local beat = floor(t * (think and 13 or 8))
    for i = 1, n - 1 do
      if SS[i] > 0 and SS[i + 1] > 0 and (SH[i] > 0 or SH[i + 1] > 0) then
        local h = max(SH[i], SH[i + 1])
        if hash(beat + (i - 1) * 7) < 0.45 + 0.45 * h then
          bolt(c, 40, SX[i], SY[i], SX[i + 1], SY[i + 1], beat + (i - 1) * 13, 5 + 6 * h, 0.65 + 0.35 * h)
        end
      end
    end
    if SH[L] > 0.3 and hash(beat + 41) < 0.65 then
      bolt(c, 40, SX[L], SY[L], KX, KY, beat + 41, 6 + 6 * SH[L], 0.85)
    end
  end

  -- Default: one steady shaft over the picked stone.
  if full and s == 0 then
    c:put(42, SHAFT, SX[L], SY[L] / 2, 28, SY[L], 0.42, hex("#ffca64"), true)
  end

  -- Thinking: a spark runs the lit way, and each rune answers as it passes.
  local px, py
  if think and L > 0 then
    local v
    if full then
      v = (t * (1.7 + s)) % TAU
    else
      v = a1 + ((t * 1.45) % 1) * min(-0.15, e1 - a1)
    end
    px, py = tipped(KX + KA * cos(v), KY + KB * sin(v))
  end

  for i = 1, n do
    local flare = 0
    if px and SS[i] > 0 then
      flare = max(0, 1 - math.sqrt((px - SX[i]) ^ 2 + (py - SY[i]) ^ 2) / 34) * 0.85
    end
    if i == L and u < 1 then flare = flare + (1 - u) * 0.9 end
    stone(c, 60, STONE_MASK[i], SX[i], SY[i], SR[i], rset[i], SS[i], SH[i], flare, t, L < 1, o.hv == i, STL[i])
    if i == L and u < 1 then glow(c, 80, SX[i], SY[i], 64, 64, (1 - u) * 0.85, felHot("#fff3c8", s), true) end
  end

  if px then
    glow(c, 81, px, py, 18, 18, 0.92, felHot("#fff3c8", s), true)
    c:put(82, "dot", px, py, 4.4 * DOT, 4.4 * DOT, 1, WHITE)
  end

  -- Golden (or fel) dust rising.
  local motes = L < 1 and 6 or (full and floor(10 + 10 * s + 0.5) or 5)
  local dust = felHot("#ffca64", s)
  for i = 0, motes - 1 do
    local mu = (t * (0.14 + 0.12 * s) + hash(i * 19.3)) % 1
    glow(c, 90, 24 + hash(i * 7.1) * 276 + sin(t * 1.4 + i) * 6, lerp(96, 8, mu), 7, 7,
      sin(mu * pi) * (0.45 + 0.4 * s), dust, true)
  end

  c:inner(100, 12, 0.68)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

local PIPS = { off = "#3c3428", auto = "#e8b44c", prime = "#ffd75e", calm = "#f0b84c" }

local function btn(c, o)
  local n, L, t, think = o.n, o.L, o.t, o.think
  local rset = RSET[n]
  if not rset then return end
  local mo = ED.Mood(L, n, o.d)
  local auto = L < 1
  local s = auto and 0 or mo.s
  local prime = L > 0 and mo.p == 1
  local q = auto and 0 or prime and 1 or mo.p * 0.55
  local shake = think and s or 0
  local x = 11.4 + s * 0.7 + shake * 0.8 * jit(t * 2.4, 1)
  local y = 10.6 - s * 0.6 + shake * 0.8 * jit(t * 2.9, 2)
  local r = 9.4
  local tilt = s * (0.14 + 0.24 * s + (think and 0.14 * jit(t * 2.1, 3) or 0))
  local fl = think and flick(t * 1.3, s, 4) or 1
  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, 0, 0, 24, 24, prime and (s > 0 and mix("#301d06", "#082004", s) or "#2b1b06") or "#140e06")
  local light = s > 0 and mix("#f2a82e", "#48e854", s) or hex("#f2a82e")
  glow(c, 4, x, y, 28, 28, (prime and 0.78 or auto and 0.42 or 0.16 + 0.55 * q) * fl, light, true)
  if prime then
    c:put(4, BURST .. "~", x, y, 38, 38, (s > 0 and 0.65 - 0.25 * s or 0.65) * fl, light, true,
      think and t * 0.3 * (1 + s) or s * 0.4)
  end

  if auto then
    stone(c, 5, BUTTON_MASK, x, y, r, 3, 0, 0, 0, t, true, false, 0)
    c:put(25, SWIRL .. "~", x, y, 15, 15, 0.9, hex("#ffd268"), true, think and t * 1.2 or 0.3)
  else
    stone(c, 5, BUTTON_MASK, x, y, r, rset[L], prime and 2 or 1, s, think and 0.25 or 0, t, false, false, tilt)
    -- One small stone in the rim per level.
    for i = 1, n do
      local h, on = ED.Mood(i, n, o.d).s, i <= L
      local v = (158 + 224 * (i - 1) / (n - 1)) * pi / 180
      local d = 8.4 + (on and h * 0.9 or 0)
      local px, py = x + d * cos(v), y + d * sin(v)
      c:put(25, "dot", px, py, 3.8 * DOT, 3.8 * DOT, 1, hex("#050404"))
      c:put(26, "dot", px, py, 2.5 * DOT, 2.5 * DOT, 1, hex(on and (h > 0 and "#58ff62" or "#ffe48c") or "#3a342c"))
    end
    if s > 0 then
      local beat = think and floor(t * 9) or 3
      if not think or hash(beat) < 0.45 + 0.45 * s then
        bolt(c, 27, x - 8, y + 4, x + 6, y - 8, beat + 5, 3.2, 0.75)
      end
    end
  end

  if think and not auto then
    local a = t * (prime and 2.1 or 1.5) * (1 + 0.7 * s) - 1.2
    local col = hex(s > 0 and "#8cff84" or "#ffe896")
    for j = 6, 0, -1 do
      local v = a - j * 0.16
      glow(c, 29, x + r * 0.92 * cos(v), y + r * 0.92 * sin(v), 5 - j * 0.4, 5 - j * 0.4,
        (prime and 1 or 0.7) * (1 - j / 7), col, true)
    end
  end

  ED.Pips(c, 30, L, n, o.d, PIPS)
  local boom = o.boom
  if boom > 0 and boom < 1 then
    local left = 1 - boom
    glow(c, 40, 12, 12, 34 * (0.4 + 0.8 * boom), 34 * (0.4 + 0.8 * boom), left * 0.9, hex("#ffe28c"), true)
    c:put(41, STAR, 12, 12, 42 * left + 2, 42 * left + 2, left, hex("#fff3c4"), true, boom * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "Uldaman Rune Circle",
  textures = textures,
  fps = 30,
  art = art,
  btn = btn,
  -- Level names sit a little low, clear of the stones.
  names = function(i, n) return ED.ColX(i, n), 91, ED.GAP[n] + 12, ED.GAP[n] end,
})
