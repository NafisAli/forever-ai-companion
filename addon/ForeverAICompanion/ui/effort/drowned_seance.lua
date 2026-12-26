-- Vespera's Effort Look, The Drowned Séance (#157; design in #134 section 1): one
-- woman lies under the skin of the brew, and each level lets her closer. Past the
-- default her eyes open and other faces join her.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, floor, max, min, sqrt = math.sin, math.floor, math.max, math.min, math.sqrt
local pi = math.pi
local clamp, lerp, hex, hash, jit = fx.clamp, fx.lerp, fx.hex, fx.hash, fx.jit
local WHITE = fx.WHITE

local ID = "drowned_seance"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

-- The surface ripple shows the brew disturbed: every plate is then cut into this
-- many strips, which sway. It is the look's main cost; 0 switches it off.
local RIPPLE_STRIPS = 10

-- ---- Pictures --------------------------------------------------------------

local VEIL, RING, BEAD = P .. "veil", P .. "ring", P .. "bead"
local WAX, WAXLIGHT, FLAME = P .. "wax", P .. "waxlight", P .. "flame"
local CAUSTIC, STAR = P .. "caustic", P .. "star"
-- The button's own: her face from the sheet, and the part of a glow that stays over it.
local FACE, GLOW = P .. "face", P .. "btnglow"
local textures = {
  [VEIL] = own("veil"),
  [RING] = own("ring"),
  [BEAD] = own("bead"),
  [WAX] = own("wax"),
  [WAXLIGHT] = own("waxlight"),
  [FLAME] = own("flame"),
  [CAUSTIC] = "Interface\\Glues\\Models\\UI_SCOURGE\\caustic02",
  [STAR] = "Interface\\Cooldown\\star4",
  [FACE] = own("veil"),
  -- 34 x 34 units around (12, 8), of which x 0..24 and y -7..22.5 show.
  [GLOW] = { ED.Tex.AssetPath("glow.tga"), 5 / 34, 29 / 34, 2 / 34, 31.5 / 34 },
}

-- The sheet (scripts/effort/): cells of 512 x 158, four in a row, rows 160 apart
-- from y 1. Calm depths have the plates L and R at both breaths, strained ones
-- also E, the light in her eyes. CELL[mood][depth][breath][plate] is the cell's
-- number on the sheet; plate 1 is L, 2 is R, 3 is E.
local CELL = { c = {}, s = {} }
do
  local q = 0
  local function add(mood, depth, plateCount)
    local byBreath = { [0] = {}, {} }
    CELL[mood][depth] = byBreath
    for breath = 0, 1 do
      for plate = 1, plateCount do
        byBreath[breath][plate] = q
        q = q + 1
      end
    end
  end
  for depth = 1, 5 do add("c", depth, 2) end
  for depth = 2, 5 do add("s", depth, 3) end
end

-- ---- Geometry --------------------------------------------------------------

local GAP = { [5] = 60, [4] = 74, [3] = 96 }
local function colX(i, n) return 162 + (i - (n + 1) / 2) * GAP[n] end

-- How close level i of an n-level model lets her: 1 a shadow .. 5 the full rise.
local function tierOf(i, n) return fx.round(lerp(1, 5, (i - 1) / (n - 1))) end

-- ---- The pool ---------------------------------------------------------------

-- How the surface sits this frame: the shake of the whole pool, and how far each of
-- its n strips is pushed sideways (n = 0: whole).
local water = { x = 0, y = 0, n = 0 }

-- Strip k of n of a cell, the cell cut half a pixel inside its edges. Textures are
-- pooled with their crop, so it is set whenever a texture last showed something else.
local function crop(t, q, k, n)
  local id = q * 1024 + n * 32 + k
  if t._cell == id then return end
  local x, y = (q % 4) * 512, floor(q / 4) * 160 + 1
  t:SetTexCoord((x + 0.5) / 2048, (x + 511.5) / 2048, (y + 0.5 + 157 * k / n) / 2048,
    (y + 0.5 + 157 * (k + 1) / n) / 2048)
  t._cell = id
end

-- One plate of the pool: a cell over the whole 324 x 100, added onto the brew.
local function plate(c, q, a, col)
  a = floor(a * 128 + 0.5) / 128 -- a slow breath then writes nothing for frames on end
  local n = max(1, water.n)
  local high = 100 / n
  for k = 0, n - 1 do
    local x = 162 + water.x + (water.n > 0 and water[k + 1] or 0)
    local t = c:put(3, VEIL, x, water.y + (k + 0.5) * high, 324, high, a, col, true)
    if t then crop(t, q, k, n) end
  end
end

-- Alpha stops at 1, so a heavier weight takes a second pass.
local function weigh(c, q, a, w, col)
  plate(c, q, a * min(1, w), col)
  if w > 1 then plate(c, q, a * (w - 1), col) end
end

-- The strips' places: a wave running down the picture, still at its top and bottom.
local function disturb(wob, t)
  local n = wob > 0.05 and RIPPLE_STRIPS or 0
  for k = 0, n - 1 do
    local push = sin(t * 5.2 + k * 10 / n) * sqrt(sin((k + 0.5) / n * pi)) * wob
    water[k + 1] = floor(push * 8 + 0.5) / 8
  end
  water.n = n
end

local EYES = hex("#7cff2c")

-- One depth of her: both breaths, lit from the left and from the right.
local function body(c, mood, depth, share, br, wl, wr, glow)
  local cells = CELL[mood][depth]
  for breath = 0, 1 do
    local a = share * (breath == 0 and 1 - br or br)
    if a >= 0.01 then
      local q = cells[breath]
      weigh(c, q[1], a, wl, WHITE)
      weigh(c, q[2], a, wr, WHITE)
      if q[3] and glow > 0 then weigh(c, q[3], a, glow, EYES) end
    end
  end
end

-- The mood and depth of a level's picture: past the default she is strained.
local function frameOf(depth, strained)
  return (strained and depth > 1) and "s" or "c", depth
end

-- ---- On the surface ---------------------------------------------------------

-- A spreading ring and the fainter one behind it; v runs 0..1 over its life.
local function ring(c, x, y, v, size, a, col)
  for k = 0, 1 do
    local w = v - 0.16 * k
    if v > 0 and v < 1 and w > 0 then
      c:put(6, RING, x, y, size * w, size * w * 0.62, a * (k == 0 and 1 or 0.6) * (1 - v), col, true)
    end
  end
end

-- One from the middle while she moves, others from drops that fall: more while a
-- question is pending, or past the default.
local function rings(c, t, moved, dur, u, s, think)
  local col = hex(s > 0 and "#a4ff6a" or "#d8a4ff")
  if u < 1 then ring(c, 162, 50, moved / dur, 340, 0.26, col) end
  local rate = think and 0.55 or 0.28
  for k = 0, (think and 4 or s > 0 and 3 or 1) - 1 do
    local v = t * rate + k * 0.31
    local drop = floor(v) + k * 7
    ring(c, 20 + 284 * hash(drop), 14 + 62 * hash(drop + 3.3), v % 1, 62, 0.24, col)
  end
end

-- Bubbles come up through the skin, swell and burst.
local function bubbles(c, t)
  for k = 0, 15 do
    local v = (t * (0.4 + 0.5 * hash(k)) + hash(k * 3)) % 1
    local size = (1.5 + 4 * hash(k * 1.9)) * sin(v * pi)
    c:put(7, BEAD, 162 + (hash(k * 5.7) - 0.5) * 300, 84 - 74 * hash(k * 2.3), size, size, 0.8,
      hex(k % 3 ~= 0 and "#9a5cf0" or "#c4ff84"))
  end
end

-- ---- The candles ------------------------------------------------------------

local VIOLET = { "#a03cff", "#e6a4ff", "#fff4ff" }
local GREEN = { "#46e01c", "#b8ff5a", "#f6ffe0" }
local TONGUES = { 1, 0.72, 0.42 } -- one flame inside the other

-- How far a level's candle is lit, 0..1: lit ones catch from the left, dropped
-- ones die together.
local function wake(i, L, F, dt)
  local was = F < 1 or i <= F
  if i <= L then return was and 1 or clamp((dt - (i - F - 1) * 0.1) / 0.35) end
  return was and 1 - clamp(dt / 0.3) or 0
end

-- A floating votive: its light on the brew, a stub of wax, its wick and flame.
local function candle(c, x, lit, s, t, seed, hovered)
  local y = 82.5 + sin(t * 1.3 + seed) * 0.5
  local G = s > 0 and GREEN or VIOLET
  local flicker = 0.86 + 0.14 * sin(t * 13 + seed * 3) * sin(t * 7.3 + seed)
  if lit > 0 then
    local col = hex(G[1])
    c:put(10, "glow", x, y - 5, 36, 22, 0.36 * lit * flicker, col, true)
    c:put(10, "glow", x, y + 5, 11, 20, 0.55 * lit * flicker, col, true)
  end
  local top = lit > 0 and (s > 0 and "#d4f0b4" or "#e4ccf4") or hovered and "#8f7ea8" or "#54476a"
  c:put(11, WAX, x, y - 1.6, 6, 6, 1, hex("#241634"))
  c:put(12, WAXLIGHT, x, y - 1.6, 6, 6, 1, hex(top))
  c:rect(13, x - 0.3, y - 5.4, 0.6, 1.8, "#120a1c")
  if lit <= 0 then return end
  local lean = sin(t * 3.1 + seed * 2) * 0.7
  local foot = y - 4.4
  for k = 1, 3 do
    local z = TONGUES[k]
    local high = 7.4 * z * lit * flicker * (1 + 0.25 * s) / 7.4
    c:put(13 + k, FLAME, x + lean * z * 0.25, foot - 3.5 * high, 4 * z, 8.4 * high, 0.9, hex(G[k]))
  end
end

-- ---- The lamp ---------------------------------------------------------------

-- Your cursor is the lamp while it is near the picture; away from it the lamp
-- drifts on its own. Only the open panel asks where the cursor is.
local function lampAt(c, t)
  local root = c.root
  local left, top = root.GetLeft and root:GetLeft(), root.GetTop and root:GetTop()
  if left and top and GetCursorPosition then
    local x, y = GetCursorPosition()
    local scale = root:GetEffectiveScale()
    x, y = x / scale - left, top - y / scale
    if x > -40 and x < 364 and y > -30 and y < 150 then return x, y end
  end
  return 162 + 120 * sin(t * 0.37 + 0.9), 30 + 16 * sin(t * 0.5)
end

-- ---- The panel, 324 x 116 ---------------------------------------------------

-- Without motion the panel is drawn once per change: one moment of the pool, with
-- every change finished and the lamp in the middle.
local STILL_T, STILL_DT = 2, 100

local function art(c, o)
  local n, L, d, t, dt = o.n, o.L, o.d, o.t, o.dt
  if not GAP[n] then return end
  local still = not E:MotionOn()
  if still then t, dt = STILL_T, STILL_DT end
  -- Shake, flicker and the slow sway step at 15 Hz: half the frames write nothing.
  local tm = still and t or floor(t * 15 + 0.001) / 15
  local auto = L < 1
  local s = auto and 0 or ED.Mood(L, n, d).s
  -- The level she comes from may be gone: the model can lose levels mid-way.
  local F = min(o.F, n)
  local sF = F < 1 and 0 or ED.Mood(F, n, d).s
  local T = auto and 3 or tierOf(L, n)
  local T0 = F < 1 and 3 or tierOf(F, n) -- from Automatic she comes from its depth

  -- She rises or sinks through every depth between the two levels.
  local far = math.abs(T - T0)
  local dur = 0.45 + 0.22 * far
  local u = (T == T0 and (s > 0) == (sF > 0)) and 1 or fx.ease(clamp(dt / dur))

  c:grad(0, 0, 0, 324, 69.6, "V", "#0d0520", 1, "#08031a", 1)
  c:grad(1, 0, 69.6, 324, 46.4, "V", "#08031a", 1, "#04010c", 1)
  c:put(2, "glow", 162, 46, 250, 130, 0.20 * (0.25 + 0.15 * T), hex("#6a28d8"), true)

  local br = 0.5 + 0.5 * sin(t * (s > 0 and 3.4 + 2 * s or o.think and 2.6 or 1.1))
  local lampX, lampY
  if still then lampX, lampY = 162, 34 else lampX, lampY = lampAt(c, t) end
  local lx = clamp(lampX / 324)
  -- The light in her eyes and mouths, a little unsteady; past default it outshines
  -- the lamps.
  local glow = s > 0 and (0.95 + 0.45 * s) * (0.88 + 0.12 * sin(tm * 17) * sin(tm * 6.1))
    or (sF > 0 and u < 1) and 1 - u or 0
  local gain = 1 - 0.38 * (s > 0 and u or sF > 0 and 1 - u or 0)
  local wl, wr = gain * (0.34 + 0.92 * (1 - lx)), gain * (0.34 + 0.92 * lx)

  -- Past half strain the pool shakes. The surface is disturbed while she moves,
  -- while a question is pending, and by that strain.
  local shake = still and 0 or max(0, s - 0.5)
  water.x, water.y = jit(tm * 9, 1) * shake * 1.3, jit(tm * 9, 7) * shake
  local wob = (u < 1 and 1.5 * sin(u * pi) or 0) + (o.think and 0.55 or 0) + 0.7 * shake
  disturb(still and 0 or wob, (u < 1 or o.think) and t or tm)

  -- The frames on the way: the one she left, every depth between, the one picked.
  local steps = max(1, far)
  local p = u * steps
  local a = min(steps - 1, floor(p))
  local q = p - a
  local step = T > T0 and 1 or T < T0 and -1 or 0
  for k = a, a + 1 do
    local share = k == a and 1 - q or q
    if share > 0.001 then
      local depth = k >= steps and T or T0 + step * k
      local mood = frameOf(depth, (k == 0 and sF > 0) or (k >= steps and s > 0))
      body(c, mood, depth, share, br, wl, wr, glow)
    end
  end

  -- The lamp lying on the liquid, and a faint drifting sheen.
  c:put(4, "glow", lampX, lampY, 120, 78, 0.16, hex(s > 0 and "#58b83c" or "#a85cff"), true)
  c:put(4, "glow", lampX, lampY, 26, 14, 0.09, hex("#f4dcff"), true)
  c:put(5, CAUSTIC .. "~", 162 + sin(t * 0.11) * 40, 40 + math.cos(t * 0.13) * 14, 420, 210,
    0.055 + 0.03 * s, hex(s > 0 and "#7ad05c" or "#9a6cff"), true)
  rings(c, t, dt, dur, u, s, o.think)
  if s > 0 then bubbles(c, t) end

  -- Readability under the level names.
  c:grad(8, 0, 74, 324, 18.9, "V", "#07040c", 0, "#07040c", 0.817)
  c:grad(9, 0, 92.9, 324, 23.1, "V", "#07040c", 0.817, "#07040c", 0.95)

  for i = 1, n do
    candle(c, colX(i, n), auto and 0.6 or wake(i, L, o.F, dt), ED.Hot(i, L, n, d), tm, i, o.hv == i)
  end
  if not auto then
    c:put(17, "glow", colX(L, n), 83.5, 46, 12, 0.55, hex(s > 0 and "#6cff30" or "#b45cff"), true)
  end
  if o.hv and o.hv ~= L and o.hv >= 1 and o.hv <= n then
    c:put(18, "glow", colX(o.hv, n), 60, 60, 60, 0.20, hex("#b478ff"), true)
  end
  c:inner(19, 18, 0.72)
end

-- ---- The button, 24 x 24 ----------------------------------------------------

local PIPS = { off = "#322844", auto = "#b490e0", prime = "#f6ecff", calm = "#a884d8" } -- lavender
local BTN_EYES = hex("#8cff3c")

-- Her face out of a cell of the sheet, a little over the top of the button. The
-- weight a plate has beyond 1 takes another pass.
local function face(c, q, z, col)
  local x, y = (q % 4) * 512 + 200, floor(q / 4) * 160 + 7
  while z > 0.01 do
    local t = c:put(5, FACE, 12, 8.25, 22, 29.5, min(1, z), col, true)
    if t and t._cell ~= q then
      t:SetTexCoord((x + 0.5) / 2048, (x + 111.5) / 2048, (y + 0.5) / 2048, (y + 149.5) / 2048)
      t._cell = q
    end
    z = z - 1
  end
end

-- Her face alone: asleep up to the default, awake past it. While she thinks she
-- breathes and the lamp sways.
local function btn(c, o)
  local n, L, d, t = o.n, o.L, o.d, o.t
  local s = L < 1 and 0 or ED.Mood(L, n, d).s
  local moving = o.think and E:MotionOn()
  local br = moving and 0.5 + 0.5 * sin(t * (s > 0 and 7 or 3.4)) or 0
  local lx = moving and 0.5 + 0.4 * sin(t * 1.7) or 0.42
  local dim = s > 0 and 0.62 or 1

  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, 0, -6, 24, 28, "#0a0418")
  c:put(4, GLOW, 12, 7.75, 24, 29.5, 0.5, hex("#7a2cf0"), true)
  local cells = CELL[s > 0 and "s" or "c"][s > 0 and 5 or 4]
  for breath = 0, 1 do
    local a = breath == 0 and 1 - br or br
    if a > 0.01 then
      local q = cells[breath]
      face(c, q[1], a * dim * (1.2 * (1 - lx) + 0.35), WHITE)
      face(c, q[2], a * dim * (1.2 * lx + 0.35), WHITE)
      if q[3] then face(c, q[3], a * 1.4, BTN_EYES) end
    end
  end

  ED.Pips(c, 30, L, n, d, PIPS)
  local boom = o.boom
  if boom > 0 and boom < 1 then
    local left = 1 - boom
    local wide = 36 * (0.4 + 0.8 * boom)
    c:put(40, "glow", 12, 12, wide, wide, left * 0.92, hex("#b464ff"), true)
    c:put(41, STAR .. "~", 12, 12, 42 * left + 2, 42 * left + 2, left, hex("#f6ecff"), true, boom * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "The Drowned Séance",
  textures = textures,
  fps = 30,
  art = art,
  btn = btn,
  names = function(i, n) return colX(i, n), 87, GAP[n] + 12, GAP[n] end,
})
