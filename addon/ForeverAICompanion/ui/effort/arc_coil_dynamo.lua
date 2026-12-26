-- Fizzi's Effort Look, the Arc-Coil Dynamo Rack (#116; design in #128 section 1):
-- a staircase of brass cogs on a copper busbar, joined by live arcs that run into
-- a glass vacuum coil. Past the default the arcs turn red, the cogs run red-hot
-- and steam escapes. How a cog is put together comes from the old gear design (#102).
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, pi = math.sin, math.cos, math.floor, math.pi
local atan2 = math.atan2 or math.atan
local TAU = ED.TAU
local clamp, bez, keys, hash, jit, mix, hex, grey =
  fx.clamp, fx.bez, fx.keys, fx.hash, fx.jit, fx.mix, fx.hex, fx.grey
local WHITE = fx.WHITE

-- ---- Pictures --------------------------------------------------------------

local ID = "arc_coil_dynamo"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

local T = {
  wall = P .. "wall", cog = P .. "cog", screw = P .. "screw", star = P .. "star",
  spokes = P .. "spokes", spokesSmall = P .. "spokes_s", shine = P .. "shine", shade = P .. "shade",
  shadow = P .. "cogshadow", tube = P .. "vacuum_tube", tubeRim = P .. "vacuum_rim",
  cool = P .. "arc_cool", hot = P .. "arc_hot",
}

local textures = {
  [T.wall] = { "Interface\\Professions\\ProfessionBackgroundArtEngineering", 0.13965, 0.60938, 0.14355, 0.31152 },
  [T.cog] = "Interface\\UnitPowerBarAlt\\Mechanical_Circular_Frame",
  [T.screw] = { "Interface\\Glues\\Models\\UI_Gnome\\UI_GNOMEMETALBITSB", 0.52187, 0.59492, 0.77187, 0.84492 },
  [T.star] = "Interface\\Cooldown\\star4",
  smoke = { "Interface\\Glues\\Models\\UI_MAINMENU_BURNINGCRUSADE\\ToonSmoke16", 0, 1, 0, 0.5 },
  [T.spokes] = own("spokes"),
  [T.spokesSmall] = own("spokes_s"),
  [T.shine] = own("shine"),
  [T.shade] = own("shade"),
  [T.shadow] = own("cogshadow"),
  [T.tube] = own("vacuum_tube"),
  [T.tubeRim] = own("vacuum_rim"),
  [T.cool] = own("arc_cool"),
  [T.hot] = own("arc_hot"),
}

-- ---- Geometry --------------------------------------------------------------

local G = {
  tx = 292, ty = 46,          -- the coil tower
  pitch = TAU / 8,            -- the game cog has eight teeth, one of them at angle 0
  dot = 1 / 0.945,            -- "dot" fills this much of its picture
  arcWidth = 6,               -- as wide as the arc pictures are drawn for
}
local SIZE = { [3] = 74, [4] = 68, [5] = 62 }

-- Where its teeth start, so that they meet the gaps of the neighbour at phase
-- `before`. Along the line between the hubs, at angle `line`, the two teeth must
-- be half a tooth apart: phase(a) + phase(b) = half a tooth + twice the angle.
local function meshed(before, line)
  return (G.pitch / 2 + 2 * line - before) % G.pitch
end

-- Where every cog of an n-level rack sits.
local SEAT = {}
for n = 3, 5 do
  local sz = SIZE[n]
  local g = sz * 0.74
  local s = { sz = sz, g = g, x = {}, y = {}, phase = {} }
  local x0 = (324 - 60 - (n - 1) * g) / 2 + 6
  for i = 1, n do
    s.x[i] = x0 + (i - 1) * g
    s.y[i] = i % 2 == 1 and 52 or 34
    s.phase[i] = i == 1 and 0 or meshed(s.phase[i - 1], atan2(s.y[i] - s.y[i - 1], g))
  end
  SEAT[n] = s
end

-- ---- The one clock ---------------------------------------------------------

-- Every cog reads its angle from these turns, so cogs that join later are in step.
local turns = 0

-- A strained train catches and slips.
local SLIP = { { 0, 0 }, { 0.30, 122 / 360 }, { 0.35, 108 / 360 }, { 0.66, 246 / 360 }, { 0.70, 231 / 360 }, { 1, 1 } }

-- Seconds per turn.
local function period(mo, think)
  local d = mo.k == "auto" and 14 or mo.k == "low" and 11 or mo.s > 0 and 6.4 - 4 * mo.s or 7.5
  return think and d / 2.6 or d
end

local function tick(o, dt)
  turns = (turns + dt / period(ED.Mood(o.L, o.n, o.d), o.think)) % 1
end

-- ---- Strain ----------------------------------------------------------------

local OX, OY, OR = { 1.1, -0.9, 1 }, { -1.3, 1.5, -1.7 }, { 2.4, -3, 3.4 }

-- How crooked cog `i` sits at strain `s`: offset and turn.
local function crooked(s, i, f)
  local j = (i - 1) % 3 + 1
  return OX[j] * s * f, OY[j] * s * f, OR[j] * s * f * pi / 180
end

-- How it shakes: now and then, and without rest when strain is worst.
local function shake(s, K, i, t, f)
  if s <= 0 or K == 0 then return 0, 0, 0 end
  local w = (s < 0.3 and 2 * s or 0.5 + 1.3 * s) * f
  if K < 3 then
    local u = (t / (K == 1 and 3.4 or 1.7) + i * 0.17) % 1
    w = w * ((u > 0.58 and u < 0.86) and sin((u - 0.58) / 0.28 * pi) or 0)
  end
  return w * jit(t * 4.2, i), w * jit(t * 4.7, i + 7), w * 1.3 * jit(t * 3.9, i + 13) * pi / 180
end

-- ---- A cog -----------------------------------------------------------------

-- Slots s0 + 1 .. s0 + 14. `h` is heat, `b` brightness, `off` a parked cog,
-- `rim` the cyan light a calm cog catches.
local function cog(c, s0, x, y, sz, ang, h, b, off, rim)
  local a = off and 0.9 or 1
  local key, spokes, col
  if off then
    key, spokes, col = T.cog .. "~", T.spokes .. "~", grey(0.42)
  else
    c:put(s0 + 1, T.shadow, x, y + 3 * sz / 71, sz * 1.03, sz * 1.03, 0.85)
    key, spokes, col = T.cog, T.spokes, grey(clamp(b, 0.25, 1))
    if h > 0 then col = mix(col, "#ffb026", h) end
  end
  -- The game art has light painted on it, which would turn with the cog. Eight
  -- copies an eighth of a turn apart, averaged, take it out. Each has a slot of
  -- its own: they average only when laid over each other in this order.
  for k = 0, 7 do
    c:put(s0 + 2 + k, key, x, y, sz, sz, a / (k + 1), col, false, ang + k * G.pitch)
  end
  c:put(s0 + 10, spokes, x, y, sz, sz, a, col, false, ang)
  if not off then
    if b > 1 then c:put(s0 + 11, key, x, y, sz, sz, b - 1, WHITE, true, ang) end
    if h > 0 then
      -- Red hot. The grey cog is only about half bright, so it is added twice.
      local red, ra = mix("#e05408", "#ff2202", h), clamp(0.15 + 0.85 * h)
      c:put(s0 + 12, T.cog .. "~", x, y, sz, sz, ra, red, true, ang)
      c:put(s0 + 12, T.cog .. "~", x, y, sz, sz, ra * 0.8, red, true, ang)
      c:put(s0 + 11, spokes, x, y, sz, sz, h * 0.45, red, true, ang)
    elseif rim > 0.01 then
      c:put(s0 + 12, "glow", x + sz * 0.14, y - sz * 0.12, sz * 0.72, sz * 0.72, rim * 0.34, hex("#5ceeff"), true)
    end
  end
  c:put(s0 + 13, T.shade, x, y, sz, sz, a)
  c:put(s0 + 14, T.shine, x, y, sz, sz, off and 0.4 or 1, WHITE, true)
end

-- ---- Panel parts -----------------------------------------------------------

local function glow(c, slot, x, y, w, h, a, col)
  c:put(slot, "glow", x, y, w, h, a, type(col) == "string" and hex(col) or col, true)
end

-- A jagged arc between two points, one stroke of a picture with core and edge.
local function arc(c, slot, x0, y0, x1, y1, seed, amp, a, picture)
  local dx, dy = x1 - x0, y1 - y0
  local len = math.sqrt(dx * dx + dy * dy)
  if len < 1 then len = 1 end
  c:line()
  for i = 0, 7 do
    local u = i / 7
    local o = (hash(seed + i * 1.7) - 0.5) * 2 * amp * sin(u * pi)
    c:pt(x0 + dx * u - dy / len * o, y0 + dy * u + dx / len * o)
  end
  c:stroke(slot, G.arcWidth, WHITE, a, true, picture)
end

local SCREWS = {
  { 8.5, 8.5, "fizzi_screw1" }, { 315.5, 8.5, "fizzi_screw2" },
  { 8.5, 107.5, "fizzi_screw3" }, { 315.5, 107.5, "fizzi_screw4" },
}
local function screws(c, s, t)
  for i = 1, 4 do
    local sc = SCREWS[i]
    local x, y = sc[1], sc[2]
    local r = (s > 0.6 and i % 2 == 0) and 0.2 * jit(t * 3, i) or 0
    c:put(10, "dot", x, y, 11 * G.dot, 11 * G.dot, 0.9, hex("#0a0705"))
    c:mask(sc[3], "dot", x, y, 9 * G.dot, 9 * G.dot)
    c:put(11, T.screw, x, y, 10, 10, 1, WHITE, false, r, sc[3])
  end
end

local function wall(c, p, s, low, dip)
  c:rect(0, 0, 0, 324, 116, "#090d11")
  c:put(1, T.wall, 162, 58, 324, 116, 0.82, hex("#d0ecff"))
  c:grad(2, 0, 0, 324, 116, "V", "#060e16", 0.42, "#05080c", 0.82)
  c:rect(3, 10, 41, 268, 9, "#080b0e")
  c:rect(4, 12, 42.5, 264, 6, mix("#7a5330", "#9c3618", s))
  c:rect(5, 12, 43.2, 264, 1.4, mix("#d6a468", "#ff8048", s))
  -- The coil lights the wall.
  glow(c, 6, G.tx, G.ty, s > 0 and 320 or 280, 260, (low and p * 0.25 or 0.44 + 0.2 * s) * dip,
    s > 0 and mix("#ff962c", "#ff260c", s) or "#3ce6ff")
end

local function tower(c, p, s, low, calm, dip, t)
  local tx = G.tx
  c:rect(180, tx - 16, 76, 32, 26, "#0a0806")
  c:rect(181, tx - 14, 78, 28, 22, "#704b24")
  c:rect(182, tx - 14, 78, 28, 3, "#c8964a")
  c:put(183, T.tube, tx, 46, 24, 66, 1)
  c:put(184, T.tubeRim, tx, 46, 24, 66, 1, hex(s > 0 and "#ff7c3a" or "#7aefff"))
  local coil = mix("#b9823c", "#e65824", s)
  for ry = 24, 64, 10 do
    c:rect(185, tx - 13, ry - 1, 26, 4, "#301d0e")
    c:rect(186, tx - 12, ry, 24, 2, coil)
  end
  -- The plasma filament.
  local len = low and 26 + 24 * p or 54
  local top = 72 - len
  glow(c, 187, tx, top + len / 2, 46, len + 26, (low and 0.42 or 0.88) * dip * ED.Flame(t),
    s > 0 and mix("#ffaa38", "#ff2810", s) or "#5ef2ff")
  local w = low and 2.2 or 3.6
  c:rect(188, tx - w / 2, top, w, len, s > 0 and "#ffe8b4" or "#eaffff", 1, true)
  -- The brass cap and its glint.
  c:put(189, "dot", tx, 14, 16.5 * G.dot, 16.5 * G.dot, 1, hex("#1c1206"))
  c:put(190, "dot", tx, 14, 13.5 * G.dot, 13.5 * G.dot, 1, hex("#a87634"))
  if calm then
    local v = 0.5 - 0.5 * cos((t / 4.2) % 1 * TAU)
    c:put(191, T.star .. "~", tx - 4, 22, 26 + 8 * v, 26 + 8 * v, 0.45 + 0.5 * v, hex("#a0f4ff"), true, 0.2 * v)
  end
end

-- ---- The panel -------------------------------------------------------------

-- This frame's engaged cogs: where each sits and how hot it is.
local PX, PY, ON, HOT = {}, {}, {}, {}

local function art(c, o)
  local n, L, d, F, t, think = o.n, o.L, o.d, o.F, o.t, o.think
  local seat = SEAT[n]
  if not seat then return end
  local mo = ED.Mood(L, n, d)
  local p, s = mo.p, mo.s
  local low, auto, prime = mo.k == "low", mo.k == "auto", mo.k == "prime"
  local K = ED.Worse(s, think)
  local dip = ED.Dip(t, K)
  local sz = seat.sz
  local moving = E:MotionOn()

  wall(c, p, s, low, dip)
  screws(c, s, t)

  local f = turns
  if s > 0.6 then f = keys(f, SLIP) end
  -- A strained train shakes and shudders as one, so its teeth stay in mesh.
  local jx, jy, jr = 0, 0, 0
  if s > 0 then jx, jy, jr = shake(s, K, L, t, 1.15) end
  local phase, lx, ly = 0, 0, 0
  for i = 1, n do
    local on = auto or i <= L
    local h = ED.Hot(i, L, n, d)
    local x, y = seat.x[i], seat.y[i] + (on and 0 or 14)
    -- Engaged cogs climb onto the rail one by one; released ones drop together.
    if moving and on and not auto and F > 0 and i > F then
      y = y + 14 * (1 - bez(0.3, 1.8, 0.5, 1, (o.dt - (i - F - 1) * 0.08) / 0.38))
    elseif moving and not on and i <= (F == 0 and n or F) then -- on Automatic all were on the rail
      y = y - 14 * (1 - bez(0.42, 0, 1, 1, o.dt / 0.28))
    end
    -- An engaged cog past the default sits crooked, and its teeth are set for
    -- where it sits. A parked one hangs still.
    local wx, wy, ang = 0, 0, seat.phase[i]
    if on then
      local cx, cy = 0, 0
      if s > 0 then cx, cy = crooked(ED.Past(i, d) and h or s * 0.22, i, 1.15) end
      local hx, hy = seat.x[i] + cx, seat.y[i] + cy
      phase = i == 1 and 0 or meshed(phase, atan2(hy - ly, hx - lx))
      lx, ly = hx, hy
      -- Neighbours turn against each other.
      ang = phase + (i % 2 == 1 and f * TAU + jr or -f * TAU - jr)
      wx, wy = cx + jx, cy + jy
    end
    PX[i], PY[i], ON[i], HOT[i] = x + wx, y + wy, on, h
    local s0 = 60 + (i - 1) * 20 -- to s0 + 16, with the sparks
    if h > 0 then
      glow(c, s0, x, y, sz * 1.35, sz * 1.35, (0.25 + 0.72 * h) * dip, mix("#ff8814", "#ff2810", h))
    end
    cog(c, s0, x + wx, y + wy, sz, ang, h,
      auto and 0.88 or low and 0.62 + 0.38 * p or prime and 1.12 or 1, not on, (prime or auto) and 0.9 or 0.25)
    if i <= L and h > 0 then
      ED.Sparks(c, s0 + 15, x, y - 6, floor((1 + 4 * h) * (think and 1.5 or 1) + 0.5), h, i, t)
    end
  end

  -- Arcs from cog to cog, and from the last one into the coil.
  for i = 2, n do
    if ON[i - 1] and ON[i] then
      local beat = floor(t * (s > 0 and 14 or 6) + (i - 1) * 3)
      if s > 0 or prime or think or hash(beat) > 0.55 then
        local h = HOT[i]
        arc(c, 170, PX[i - 1] + 6, PY[i - 1], PX[i] - 6, PY[i], beat, h > 0 and 5.5 + 4 * h or 2.6,
          (low and 0.35 or 0.82) * dip, h > 0 and T.hot or T.cool)
      end
    end
  end
  if L > 0 or auto then
    local last = auto and n or L
    arc(c, 171, PX[last] + sz * 0.35, PY[last], G.tx - 14, G.ty, floor(t * (s > 0 and 16 or 7)), s > 0 and 7 or 3,
      (low and 0.32 or 0.88) * dip, s > 0 and T.hot or T.cool)
  end

  tower(c, p, s, low, prime or auto, dip, t)

  -- Steam from the manifold.
  if s > 0.45 then ED.Smoke(c, 200, G.tx - 14, 76, 26 + 12 * s, 0.35 + 0.35 * s, 0.3, t) end
  if s > 0.85 then
    ED.Smoke(c, 200, G.tx + 14, 72, 34, 0.58, 1.5, t)
    ED.Smoke(c, 200, seat.x[L], 14, 48, 0.52, 0.8, t)
  end
  if think and not low then ED.Smoke(c, 200, G.tx, 8, 40 + 8 * s, 0.32 + 0.35 * s, 0.6, t) end

  local hover = o.hv and seat.x[o.hv]
  if hover then glow(c, 210, hover, 60, seat.g * 1.45, 145, 0.16, "#8cf4ff") end
  c:inner(220, 14, 0.7)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

-- The answer burst, in the coil's cyan.
local BOOM = { { 0, 0.2 }, { 0.4, 1.15 }, { 1, 1.5 } }

local function btn(c, o)
  local n, L, t, think = o.n, o.L, o.t, o.think
  local mo = ED.Mood(L, n, o.d)
  local p, s = mo.p, mo.s
  local low = mo.k == "low"
  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, 0, 0, 24, 24, s > 0 and mix("#1e0d08", "#2a0502", s) or "#0b141b")
  -- Two copper prongs in the top corners.
  c:line()
  c:pt(2, 6) c:pt(5, 1) c:cut() c:pt(22, 6) c:pt(19, 1)
  c:stroke(4, 2, "#c88c42", 1)

  local f = 0
  if think then
    f = (t / (low and 3.2 or s > 0 and 1.9 - s or 2)) % 1
    if s > 0.6 then f = keys(f, SLIP) end
  end
  -- Strain shows at rest too: the cog sits crooked and hot.
  local wx, wy, wr = crooked(s, 2, 1)
  local jx, jy, jr = shake(s, think and ED.Worse(s, true) or 0, 2, t, 1)
  cog(c, 5, 12 + wx + jx, 10 + wy + jy, 29, f * TAU + wr + jr, s, low and 0.55 + 0.45 * p or 1.12, false, s > 0 and 0 or 0.85)

  if think and not low then
    arc(c, 20, 5, 1, 19, 1, floor(t * 14), s > 0 and 4 or 2.2, 0.9, s > 0 and T.hot or T.cool)
    if s > 0 then ED.Sparks(c, 22, 12, 3, 2 + floor(3 * s + 0.5), s * 0.5, 2, t) end
    ED.Smoke(c, 24, 18, -8, 20 + 8 * s, 0.35 + 0.4 * s, 0.2, t)
  elseif not low and s == 0 then
    glow(c, 20, 12, 10, 18, 18, 0.45, "#5eeeff")
  end

  ED.Pips(c, 30, L, n, o.d)
  local u = o.boom
  if u > 0 and u < 1 then
    local k = keys(u, BOOM)
    local a = u < 0.4 and 1 or 1 - (u - 0.4) / 0.6
    glow(c, 40, 12, 12, 62 * k, 62 * k, a, "#5eeeff")
    glow(c, 40, 12, 12, 26 * k, 26 * k, a, "#f0feff")
  end
end

E:RegisterLook(ID, {
  name = "Arc-Coil Dynamo Rack",
  textures = textures,
  halfTextures = { [T.spokes] = T.spokesSmall },
  fps = 30,
  tick = tick,
  art = art,
  btn = btn,
  -- A level's name and column are under its cog.
  names = function(i, n)
    local seat = SEAT[n]
    return seat.x[i], 87, seat.g + 8, seat.g
  end,
})
