-- Torga's Effort Look, Azeroth at Dawn (#119; design in #135 section 1): one world
-- seen from orbit. The sun rises over the edge of it above the level you pick,
-- and daylight spreads down across the face.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, max, min, sqrt = math.sin, math.cos, math.floor, math.max, math.min, math.sqrt
local pi = math.pi
local clamp, lerp, mix, hex, hash, jit = fx.clamp, fx.lerp, fx.mix, fx.hex, fx.hash, fx.jit
local WHITE = fx.WHITE

local ID = "azeroth_dawn"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

-- ---- Pictures --------------------------------------------------------------

local SKY, BTN_SKY, RAYS, MARKER, SQUARE = P .. "sky", P .. "btnsky", P .. "rays", P .. "marker", P .. "square"
local NIGHT, HALO, STAR = P .. "night", P .. "halo", P .. "star"
local GLOBE_NIGHT, GLOBE_DAY, GLOBE_BROKEN = P .. "g0", P .. "g1", P .. "g2"
local ROCK, BEAM, LINE = P .. "rock", P .. "beam", P .. "line"

local textures = {
  [SKY] = { own("sky"), 0.5 / 1024, 699.5 / 1024, 0.5 / 256, 239.5 / 256 },
  [BTN_SKY] = { own("sky"), 200 / 1024, 290 / 1024, 20 / 256, 110 / 256 },
  [RAYS] = own("rays"),
  [MARKER] = own("marker"),
  [SQUARE] = own("square"),
  [ROCK] = own("rock"),
  [BEAM] = own("beam"),
  [LINE] = own("line"),
  [STAR] = "Interface\\Cooldown\\star4",
}

-- The sheet (scripts/effort/): cells of 648 x 232 with a gutter of 2, three in a
-- row, then the button's globes. Each is cut half a pixel inside its edges.
local function cut(name, x, y, w, h)
  textures[name] = { own("planet"), (x + 0.5) / 2048, (x + w - 0.5) / 2048, (y + 0.5) / 2048, (y + h - 0.5) / 2048 }
  return name
end
local CELLS = { "night", "halo", "d51", "d52", "d53", "d54", "d55", "d41", "d42", "d43", "d44", "d31", "d32", "d33", "k1", "k2", "k3" }
for q, name in ipairs(CELLS) do
  cut(P .. name, ((q - 1) % 3) * 650, floor((q - 1) / 3) * 234, 648, 232)
end
for q, name in ipairs({ GLOBE_NIGHT, GLOBE_DAY, GLOBE_BROKEN }) do cut(name, (q - 1) * 100, 6 * 234, 96, 96) end

local PLATE = {} -- the sunrise over level i of an n-level model
for n = 3, 5 do
  PLATE[n] = {}
  for i = 1, n do PLATE[n][i] = P .. "d" .. n .. i end
end

-- ---- Geometry --------------------------------------------------------------

local GAP = { [5] = 60, [4] = 74, [3] = 96 }
local function colX(i, n) return 162 + (i - (n + 1) / 2) * GAP[n] end

-- The edge of the world: a circle of radius 520 whose top is at (162, 49).
local function limbY(x) return 569 - sqrt(520 * 520 - (x - 162) * (x - 162)) end

local function smooth(a, b, x)
  local u = clamp((x - a) / (b - a))
  return u * u * (3 - 2 * u)
end

-- Where the light is now: a level with a fraction, on its way from the last pick.
local function travel(o)
  local from = o.F < 1 and o.L or min(o.F, o.n)
  local far = math.abs(o.L - from)
  local u = E:MotionOn() and clamp(o.dt / (0.35 + 0.32 * far)) or 1
  return lerp(from, o.L, u * u * (3 - 2 * u))
end

-- How hard the world is pushed while the light is between two levels.
local function strainAt(v, n, d)
  local a = floor(v)
  return lerp(ED.Mood(max(1, a), n, d).s, ED.Mood(min(n, a + 1), n, d).s, v - a)
end

-- Slowly moving strain steps at 15 Hz: half the frames then write nothing.
local function tick15(t) return floor(t * 15 + 0.001) / 15 end

-- "dot" fills 0.945 of its picture, the prototype's dot 0.875.
local function dot(c, slot, x, y, d, a, col)
  d = d * 0.875 / 0.945
  c:put(slot, "dot", x, y, d, d, a, col)
end

-- ---- The night sky ----------------------------------------------------------

-- The two moons, high at night; they set as the day comes.
local function moons(c, ms, x, y)
  local a = 1 - ms
  if a <= 0 then return end
  local down = ms * 34
  for i = 1, 2 do
    local mx, my, r = x + (i == 1 and 274 or 292), y + (i == 1 and 13 or 24) + down, i == 1 and 5.2 or 2.7
    c:put(4, "glow", mx, my, r * 7, r * 7, 0.35 * a, hex(i == 1 and "#9db4ff" or "#5a8cff"), true)
    dot(c, 5, mx, my, r * 2, a, hex(i == 1 and "#e9eeff" or "#9fc8ff"))
    dot(c, 6, mx + r * 0.62, my - r * 0.3, r * 1.9, a * 0.82, hex("#0a1330"))
  end
end

-- The Great Bull of the ancestors, one half: distance from the middle, height, and the
-- tier that lights the star. The other half mirrors it.
local BULL = {
  { 0, 13, 1 }, { 14, 15, 1 }, { 10, 25, 1 }, { 11, 35, 2 }, { 7, 43, 2 }, { 0, 40, 2 },
  { 26, 21, 2 }, { 33, 18, 3 }, { 54, 17, 3 }, { 70, 10, 4 }, { 77, 2.5, 5 }, { 58, 11, 4 },
}
local JOINS = { { 1, 2 }, { 2, 3 }, { 3, 4 }, { 4, 5 }, { 5, 6 }, { 2, 7 }, { 2, 8 }, { 8, 9 }, { 9, 10 }, { 10, 11 }, { 8, 12 }, { 12, 10 } }

-- How far the tier has lit a star, 0..1. On Automatic the whole bull is up.
local function lit(star, T, auto) return auto and 0.8 or clamp(T - BULL[star][3] + 1) end

-- A star fades in over the tier that owns it. Lines ripple while a question is pending.
local function bull(c, T, auto, s, t, think, x, y)
  local col = s > 0 and mix("#ffb070", "#ff5a30", s) or hex("#bcd4ff")
  for side = -1, 1, 2 do
    for k = 1, #JOINS do
      local i, j = JOINS[k][1], JOINS[k][2]
      local e = min(lit(i, T, auto), lit(j, T, auto))
      if e > 0 then
        local pulse = think and 0.5 + 0.5 * sin(t * 5 - (k - 1) * 0.7) or 0.35
        local ux, uy = side * (BULL[j][1] - BULL[i][1]) / 2, (BULL[j][2] - BULL[i][2]) / 2
        local half = 0.8 / sqrt(ux * ux + uy * uy)
        c:affine(7, LINE, x + side * BULL[i][1] + ux, y + BULL[i][2] + uy, ux, uy, -uy * half, ux * half,
          0.42 * e * (0.7 + 0.8 * pulse), col, true)
      end
    end
  end
  for side = -1, 1, 2 do
    for k = 1, #BULL do
      local e = lit(k, T, auto)
      if e > 0 and (side > 0 or BULL[k][1] > 0) then -- the two middle stars have no twin
        local sx, sy = x + side * BULL[k][1], y + BULL[k][2]
        local twinkle = floor((0.8 + 0.2 * sin(t * 2.3 + (k - 1) * 1.9 + side)) * 20 + 0.5) / 20
        c:put(8, "glow", sx, sy, 9, 9, 0.75 * e * twinkle, col, true)
        local heart = k == 3 -- the bull's eye
        dot(c, 9, sx, sy, heart and 2.3 or 1.6, e, heart and s > 0 and hex("#ffe0a0") or WHITE)
      end
    end
  end
end

-- How far the sky has turned from the middle, -1..1 across and up: it follows the
-- cursor while that is near the picture, and drifts slowly without it.
local function parallax(c, t)
  if not E:MotionOn() then return 0, 0 end
  local px, py = sin(t * 0.21) * 0.5, 0
  local root = c.root
  local left, top = root.GetLeft and root:GetLeft(), root.GetTop and root:GetTop()
  if left and top and GetCursorPosition then
    local mx, my = GetCursorPosition()
    local scale = root:GetEffectiveScale()
    mx, my = mx / scale - left, top - my / scale
    if mx > -40 and mx < 364 and my > -30 and my < 150 then px, py = (mx - 162) / 162, (my - 40) / 60 end
  end
  -- In twentieths, so that a slow drift moves the stars a few times a second only.
  return floor(px * 20 + 0.5) / 20, floor(py * 20 + 0.5) / 20
end

-- ---- The sun and the world -------------------------------------------------

-- The sun, just over the edge of the world. T is the tier: 1 night .. 5 full day.
local function sun(c, x, ky, T, s, t, think)
  local rise = lerp(-1.4, 7.5, smooth(1, 5, T))
  local glow = s > 0 and mix("#ffb450", "#ff5a24", s) or hex("#ffc870")
  local white = s > 0 and mix("#fff0cc", "#ffd8a0", s) or hex("#fff8e4")
  local br = 1 + 0.03 * sin(t * 1.7) + (think and 0.07 * sin(t * 5) or 0)
  local R = lerp(3.6, 9.5, smooth(1, 5, T)) * (1 + 0.25 * s)
  local y = limbY(x) - rise + ky
  c:put(10, "glow", x, y, 190 + 26 * T, 90 + 12 * T, 0.30 + 0.05 * T, glow, true)
  c:put(11, "glow", x, y, R * 9 * br, R * 9 * br, 0.70, glow, true)
  c:put(12, RAYS, x, y, R * 14 * br, R * 14 * br, 0.30 + 0.09 * T, glow, true, t * 0.04)
  c:put(13, RAYS, x, y, R * 10, R * 10, 0.4, white, true, -t * 0.06)
  c:put(14, "glow", x, y, R * 3.6, R * 3.6, 1, white, true)
  dot(c, 15, x, y, R * 2, 1, white)
end

local function world(c, n, v, s, auto, x, y)
  c:put(16, NIGHT, x, y, 324, 116, 1)
  c:put(17, HALO, x, y, 324, 116, auto and 0.95 or 0.55, WHITE, true)
  if auto then return end
  local a = floor(v)
  local q, dim = v - a, 1 - 0.42 * s
  c:put(18, PLATE[n][a], x, y, 324, 116, (1 - q) * dim, WHITE, true)
  if q > 0 then c:put(19, PLATE[n][min(n, a + 1)], x, y, 324, 116, q * dim, WHITE, true) end
end

-- ---- The crust lets go -----------------------------------------------------

local CRACKS = { P .. "k1", P .. "k2", P .. "k3" }
-- Lumps of the world: where each starts, its size, its place in its flight and its pace.
local DEBRIS = {}
for k = 0, 21 do
  DEBRIS[k + 1] = { 18 + 288 * hash(k * 1.3), 0.6 + 2.1 * hash(k * 4.1), hash(k * 7.7), 0.10 + 0.13 * hash(k * 2.7) }
end

local function cracks(c, s, t, think, x, y)
  local pulse = (0.86 + 0.14 * sin(t * 3.1) + (think and 0.10 * sin(t * 7) or 0)) * smooth(0, 0.3, s)
  local w1, w2, w3 = 1 - smooth(0.30, 0.68, s), 1 - math.abs(s - 0.68) / 0.33, smooth(0.68, 1, s)
  c:put(20, CRACKS[1], x, y, 324, 116, clamp(w1) * pulse, WHITE, true)
  c:put(21, CRACKS[2], x, y, 324, 116, clamp(w2) * pulse, WHITE, true)
  c:put(22, CRACKS[3], x, y, 324, 116, clamp(w3) * pulse, WHITE, true)
  if s > 0.6 then c:put(23, CRACKS[3], x, y, 324, 116, 0.5 * (s - 0.6) * (0.5 + 0.5 * sin(t * 6.3)), WHITE, true) end
end

-- Up to nine shafts of light out of the edge of the world, each anchored at its foot.
local function shafts(c, s, t, kx, ky)
  for k = 0, 8 do
    local q = clamp((s - 0.3) * 1.5 - 0.10 * k + 0.35)
    if q > 0 then
      local x = 20 + 284 * hash(k * 2.13)
      local h = (26 + 34 * hash(k * 5.1)) * q * (0.85 + 0.15 * sin(t * 2.7 + k))
      local lean = (x - 162) / 420
      c:put(24, BEAM, x + kx + sin(lean) * h / 2, limbY(x) + 6 + ky - cos(lean) * h / 2, 7 + 8 * hash(k), h,
        0.62 * q, hex(k % 3 ~= 0 and "#ff6a1c" or "#ffc060"), true, lean)
    end
  end
end

local function debris(c, s, t, kx, ky)
  local stone = hex("#28120c")
  for k = 0, 21 do
    if k > 22 * s then break end
    local lump = DEBRIS[k + 1]
    local x0, size, phase = lump[1], lump[2], lump[3]
    local u = (t * lump[4] + phase) % 1
    local x, y = x0 + (x0 - 162) * 0.25 * u + kx, limbY(x0) + 8 - 54 * u + ky
    local a = sin(u * pi)
    c:put(25, "glow", x, y, size * 5, size * 5, 0.7 * a, hex("#ff6420"), true)
    -- Turns as it flies, always flattened a little from top to bottom.
    local turn, R = t * (0.6 + phase), size * 1.2 / 0.94
    local cs, sn = cos(turn) * R, sin(turn) * R
    c:affine(26, ROCK, x, y, cs, sn * 0.8, -sn, cs * 0.8, a, stone)
  end
end

-- A light crossing the horizon while a question is pending, and a cool glow over the
-- level under the cursor.
local function horizon(c, o, s, kx, ky)
  if o.think and o.L > 0 then
    local u = (o.t * 0.45) % 1
    local x = -10 + 344 * u
    local y = limbY(clamp(x, 0, 324)) - 5 + ky
    c:put(27, "glow", x + kx, y, 26, 5, 0.9 * sin(u * pi),
      s > 0 and mix("#fff0cc", "#ffd8a0", s) or hex("#fff8e4"), true)
    c:put(28, "glow", x + kx, y, 6, 6, 1, WHITE, true)
  end
  if o.hv and o.hv ~= o.L and o.hv >= 1 and o.hv <= o.n then
    local x = colX(o.hv, o.n)
    c:put(29, "glow", x + kx, limbY(x) + ky, 44, 16, 0.5, hex("#8fb4ff"), true)
  end
end

-- One small light per level; the picked one is a triangle.
local function markers(c, o, calm, kx, ky)
  for i = 1, o.n do
    local x, on = colX(i, o.n) + kx, o.L < 1 or i <= o.L
    local h = ED.Hot(i, o.L, o.n, o.d)
    local col = h > 0 and mix("#ff9a3c", "#ff4a26", h) or calm
    if i == o.L then
      c:put(32, "glow", x, 84.5 + ky, 34, 12, 0.75, col, true)
      c:put(34, MARKER, x, 84.9 + ky, 12, 12, 1, mix(col, "#ffffff", 0.45))
    else
      local bright = on or o.hv == i
      c:put(32, "glow", x, 85.3 + ky, on and 11 or 7, on and 7 or 5, bright and 0.6 or 0.2, col, true)
      dot(c, 33, x, 85.3 + ky, 1.9, on and 1 or 0.7, on and mix(col, "#ffffff", 0.35) or hex("#6d6a66"))
    end
  end
end

local function art(c, o)
  local n, L, d, t = o.n, o.L, o.d, o.t
  if not GAP[n] then return end
  local auto = L < 1
  local v = auto and 0 or travel(o)
  local s = auto and 0 or strainAt(v, n, d)
  local T = auto and 5 or lerp(1, 5, (v - 1) / (n - 1))
  local tm = tick15(t)
  -- Past half strain the ground shakes.
  local shake = max(0, s - 0.5)
  local kx, ky = jit(tm * 9, 1) * shake * 1.3, jit(tm * 9, 7) * shake

  c:rect(0, 0, 0, 324, 116, "#03050d")
  local day = auto and 0 or smooth(1.5, 5.2, T) * 0.62
  local px, py = parallax(c, t)
  c:put(1, SKY, 162 - px * 3 + kx, 58 - py + ky, 350, 120, 1 - day * 0.8)
  if s > 0 then -- the sky turns red
    c:grad(2, -4 + kx, ky - 1, 332, 71, "V", "#2e0604", 0.42 * s, "#be2a08", 0.5 * s)
    c:grad(3, -4 + kx, 70 + ky, 332, 16, "V", "#be2a08", 0.5 * s, "#be2a08", 0.5 * s)
  end
  moons(c, auto and 0 or smooth(1, 3.4, T), kx - px * 4, ky)
  bull(c, T, auto, s, t, o.think, 162 - px * 5 + kx, ky - py * 1.2)

  if not auto then
    local a = floor(v)
    sun(c, lerp(colX(a, n), colX(min(n, a + 1), n), v - a) + kx, ky, T, s, tm, o.think)
  end
  world(c, n, v, s, auto, 162 + kx, 58 + ky)
  if s > 0 then
    cracks(c, s, t, o.think, 162 + kx, 58 + ky)
    shafts(c, s, tm, kx, ky)
    debris(c, s, tm, kx, ky)
  end

  horizon(c, o, s, kx, ky)

  -- Readability under the level names.
  c:grad(30, -2 + kx, 76 + ky, 328, 18, "V", "#03050a", 0, "#03050a", 0.808)
  c:grad(31, -2 + kx, 94 + ky, 328, 23, "V", "#03050a", 0.808, "#03050a", 0.94)
  markers(c, o, auto and hex("#9fb8ec") or hex("#ffd890"), kx, ky)
  c:inner(35, 14, 0.55)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

local CLIP = P .. "clip"
local PIPS = { off = "#35311f", auto = "#b8c27a", prime = "#fbf6dc", calm = "#a9b45e" } -- sage and straw

local function btn(c, o)
  local n, L, d, t, think = o.n, o.L, o.d, o.t, o.think
  local s = L < 1 and 0 or ED.Mood(L, n, d).s
  local globe = s > 0 and GLOBE_BROKEN or (L < 1 or (d and L < d)) and GLOBE_NIGHT or GLOBE_DAY
  local night = globe == GLOBE_NIGHT
  local col = s > 0 and mix("#ff9a3c", "#ff4a20", s) or hex("#ffd080")
  ED.Plate(c, o.light, o.isBlizzard)
  -- The sun spills out of the square, so everything behind the world is masked to it.
  c:mask(CLIP, SQUARE, 12, 12, 25.6, 25.6)
  c:put(3, BTN_SKY, 12, 12, 24, 24, 1, WHITE, false, 0, CLIP)
  c:put(4, "glow", 4.5, 3.5, 30, 30, night and 0.55 or 0.95, night and hex("#8fb0ff") or col, true, 0, CLIP)
  if not night then c:put(5, RAYS, 4.8, 3.8, 34, 34, 0.75, col, true, think and t * 0.5 or 0.1, CLIP) end
  local size = 20 * (1 + (think and 0.03 * sin(t * 5) or 0))
  c:put(6, "glow", 12.6, 11.2, 24, 24, 0.5, hex(s > 0 and "#ff5a1c" or "#5a9cff"), true, 0, CLIP)
  c:put(7, globe, 12.6, 11, size, size, 1)
  if think then -- a light circling the world
    local a = t * 2.6
    c:put(8, "glow", 12.6 + cos(a) * 8.6, 11 + sin(a) * 8.6, 8, 8, 1, WHITE, true, 0, CLIP)
  end

  ED.Pips(c, 30, L, n, d, PIPS)
  local boom = o.boom
  if boom > 0 and boom < 1 then
    local left = 1 - boom
    local wide = 36 * (0.4 + 0.8 * boom)
    c:put(40, "glow", 12, 12, wide, wide, left * 0.92, hex("#ffd478"), true)
    c:put(41, STAR, 12, 12, 42 * left + 2, 42 * left + 2, left, hex("#fbf6dc"), true, boom * 0.6)
  end
end

E:RegisterLook(ID, {
  name = "Azeroth at Dawn",
  textures = textures,
  requiredGameTextures = { STAR },
  fps = 30,
  art = art,
  btn = btn,
  names = function(i, n) return colX(i, n), 87, GAP[n] + 12, GAP[n] end,
})
