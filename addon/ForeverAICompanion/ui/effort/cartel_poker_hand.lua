-- Rizzik's Effort Look, the Cartel Poker Hand (#153; design in #129 section 1):
-- one playing card per level on crimson velvet, face up as far as the level you
-- pick, and the dealer's puck on the right. Past the default the cards run red
-- hot and the puck turns from DEALER to ALL-IN.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end
local fx = ED.fx

local sin, cos, floor, abs, max, pi = math.sin, math.cos, math.floor, math.abs, math.max, math.pi
local TAU = ED.TAU
local clamp, keys, jit, hex = fx.clamp, fx.keys, fx.jit, fx.hex
local WHITE, BLACK = fx.WHITE, fx.BLACK

-- ---- Pictures --------------------------------------------------------------

local ID = "cartel_poker_hand"
local P = ID .. "_"
local function own(name) return ED.Tex.AssetPath(P .. name .. ".tga") end

local BACK, LINE, SCREW, STAR = P .. "card_back", P .. "line", P .. "screw", P .. "star"
local DEALER, ALLIN = P .. "dealer", P .. "allin"
local GOLD, RED, BLAZE = P .. "mini_gold", P .. "mini_red", P .. "mini_hot"

local textures = {
  [BACK] = own("card_back"),
  -- A slice through the middle of the glow: a line with soft edges.
  [LINE] = { ED.ASSET_ROOT .. "glow.tga", 0.5, 0.5, 0, 1 },
  [SCREW] = { "Interface\\Glues\\Models\\UI_Gnome\\UI_GNOMEMETALBITSB", 0.52187, 0.59492, 0.77187, 0.84492 },
  [STAR] = "Interface\\Cooldown\\star4",
  smoke = { "Interface\\Glues\\Models\\UI_MAINMENU_BURNINGCRUSADE\\ToonSmoke16", 0, 1, 0, 0.5 },
  [DEALER] = { own("dealer_puck"), 0, 0.5, 0, 1 },
  [ALLIN] = { own("dealer_puck"), 0.5, 1, 0, 1 },
}

-- One texture name for every face, so that turning a card swaps textures and
-- never leaves a crop behind. The sheet (scripts/effort/) is 8 x 2 cells.
local function cell(name, col, row)
  textures[name] = { own("card_face"), col / 8, (col + 1) / 8, row / 2, (row + 1) / 2 }
  return name
end
local CALM, HOT = {}, {}
for k, rank in ipairs({ "10", "j", "q", "k", "a" }) do
  CALM[rank] = cell(P .. "face_" .. rank, k - 1, 0)
  HOT[rank] = cell(P .. "hot_" .. rank, k - 1, 1)
end
cell(GOLD, 5, 0)
cell(RED, 6, 0)
cell(BLAZE, 7, 0)

-- ---- Geometry --------------------------------------------------------------

local RANKS = { [3] = { "j", "q", "a" }, [4] = { "10", "j", "k", "a" }, [5] = { "10", "j", "q", "k", "a" } }
local GAP = { [3] = 68, [4] = 54, [5] = 44 }

local function colX(i, n)
  local g = GAP[n]
  return (238 - (n - 1) * g) / 2 + 12 + (i - 1) * g
end

local G = {
  px = 286, py = 49,            -- the puck
  dot = 1 / 0.945,              -- "dot" fills this much of its picture
  bw = 42 / 38, bh = 58 / 54,   -- the back's picture, per unit of card
  faceW = 42, faceH = 58,       -- a face's picture on the panel
  miniW = 22, miniH = 36,       -- and on the button
}

-- ---- Strain ----------------------------------------------------------------

local OX, OY, OR = { 1.1, -0.9, 1 }, { -1.3, 1.5, -1.7 }, { 2.4, -3, 3.4 }

-- How crooked card `i` sits at strain `s`, and how it shudders: now and then,
-- and without rest when strain is worst.
local function wobble(s, K, i, t)
  if s <= 0 then return 0, 0, 0 end
  local j = (i - 1) % 3 + 1
  local w = s < 0.3 and 2 * s or 0.5 + 1.3 * s
  if K == 0 then
    w = 0
  elseif K < 3 then
    local u = (t / (K == 1 and 3.4 or 1.7) + i * 0.17) % 1
    w = w * ((u > 0.58 and u < 0.86) and sin((u - 0.58) / 0.28 * pi) or 0)
  end
  return OX[j] * s + w * jit(t * 4.2, i),
    OY[j] * s + w * jit(t * 4.7, i + 7),
    (OR[j] * s + w * 1.3 * jit(t * 3.9, i + 13)) * pi / 180
end

-- ---- A card ----------------------------------------------------------------

-- A card `w` x `h` with its picture of `pw` x `ph`, turned by `rot` and squeezed
-- to `sq` of its width while it flips. Slots `slot` and `slot + 1`.
local function card(c, slot, x, y, w, h, key, pw, ph, rot, sq)
  local cs, sn = cos(rot), sin(rot)
  local sx, sy = 2.5 * sq, 3.5 -- its shadow, down and to the right
  c:put(slot, BACK, x + sx * cs - sy * sn, y + sx * sn + sy * cs, w * G.bw * sq, h * G.bh, 0.55, BLACK, false, rot)
  c:put(slot + 1, key, x, y, pw * sq, ph, 1, WHITE, false, rot)
end

-- ---- Panel parts -----------------------------------------------------------

local function glow(c, slot, x, y, w, h, a, col)
  c:put(slot, "glow", x, y, w, h, a, hex(col), true)
end

local function velvet(c, s)
  c:rect(0, 0, 0, 324, 116, "#0e0506")
  c:put(1, "glow", 154, 54, 520, 520, 1, hex(s > 0 and "#71110e" or "#500f15"))
  -- Two inlaid gold arcs of the dealer's side of the table.
  c:line()
  for r = 158, 148, -10 do
    for k = 0, 20 do
      local a = -0.78 * pi + 0.56 * pi * k / 20
      c:pt(138 + r * cos(a), 168 + r * sin(a))
    end
    c:cut()
  end
  c:stroke(2, 3.4, s > 0 and "#ff7038" or "#e1b452", s > 0 and 0.62 or 0.43, false, LINE)
end

local RIVETS = {
  { 8, 8, P .. "rivet1" }, { 316, 8, P .. "rivet2" },
  { 8, 108, P .. "rivet3" }, { 316, 108, P .. "rivet4" },
}
local function rivets(c, s, t)
  for i = 1, 4 do
    local v = RIVETS[i]
    local x, y = v[1], v[2]
    local r = (s > 0.6 and i % 2 == 0) and 0.22 * jit(t * 3, i - 1) or 0
    c:put(10, "dot", x, y, 9.6 * G.dot, 9.6 * G.dot, 0.9, hex("#0a0604"))
    c:mask(v[3], "dot", x, y, 7.6 * G.dot, 7.6 * G.dot)
    c:put(11, SCREW, x, y, 9, 9, 1, hex("#f0c87c"), false, r, v[3])
  end
end

local function puck(c, s, low, dip, t)
  local x, y, past = G.px, G.py, s > 0
  local size = past and 78 or 58
  glow(c, 130, x, y, size, size, (low and 0.28 or 0.65 + 0.25 * s) * dip * ED.Flame(t), past and "#ff2414" or "#f0b840")
  c:put(131, "dot", x + 2, y + 4, 48 * G.dot, 48 * G.dot, 0.6, BLACK)
  c:put(132, past and ALLIN or DEALER, x, y, 50, 50, 1)
end

-- ---- The panel -------------------------------------------------------------

local function art(c, o)
  local n, L, d, F, t, think = o.n, o.L, o.d, o.F, o.t, o.think
  local ranks = RANKS[n]
  if not ranks then return end
  local mo = ED.Mood(L, n, d)
  local s = mo.s
  local low, auto, prime = mo.k == "low", mo.k == "auto", mo.k == "prime"
  local K = ED.Worse(s, think)
  local dip = ED.Dip(t, K)
  local moving = E:MotionOn()

  velvet(c, s)
  rivets(c, s, t)

  for i = 1, n do
    local on = auto or i <= L
    local h = ED.Hot(i, L, n, d)
    local x = colX(i, n)
    local fan = ((i - 1) / (n - 1) - 0.5) * 2
    local y = 47 + abs(fan) * 6 + (on and -4 or 5)

    -- Newly picked cards turn up one after the other; released ones turn down
    -- together. After Automatic every card was up.
    local up, sq = on, 1
    local u
    if moving and on and not auto and F > 0 and i > F then
      u = clamp((o.dt - (i - F - 1) * 0.07) / 0.32)
      up = u >= 0.5
    elseif moving and not on and i <= (F == 0 and n or F) then
      u = clamp(o.dt / 0.26)
      up = u < 0.5
    end
    if u then sq = max(0.06, abs(cos(u * pi))) end

    local wx, wy, wr = 0, 0, 0
    if on and s > 0 then wx, wy, wr = wobble(ED.Past(i, d) and h or s * 0.2, K, i, t) end
    local bob = (think and on) and sin(t * 6.5 + i * 0.9) * 1.6 or 0
    local lift = o.hv == i and -4 or 0

    local s0 = 60 + (i - 1) * 8
    if h > 0 then glow(c, s0, x, y, 64, 78, (0.28 + 0.65 * h) * dip, "#ff2610") end
    local rank = ranks[i]
    local key = not up and BACK or h > 0 and HOT[rank] or CALM[rank]
    card(c, s0 + 1, x + wx, y + wy + lift + bob, 38, 54, key, G.faceW, G.faceH, fan * 0.14 + wr, sq)
    if on and (prime or auto) and i == L then
      local v = 0.5 - 0.5 * cos((t / 4) % 1 * TAU)
      c:put(s0 + 3, STAR, x + 10, y - 20, 20 + 5 * v, 20 + 5 * v, 0.45 + 0.5 * v, WHITE, true, 0.18 * v)
    end
    if i <= L and h > 0 then
      ED.Sparks(c, s0 + 4, x, y - 22, floor((1 + 3.5 * h) * (think and 1.5 or 1) + 0.5), h, i, t)
    end
  end

  puck(c, s, low, dip, t)

  -- Back-room haze.
  if s > 0.45 then ED.Smoke(c, 150, G.px - 12, 18, 28 + 10 * s, 0.36 + 0.32 * s, 0.4, t) end
  if s > 0.85 then ED.Smoke(c, 150, colX(L, n), 12, 44, 0.52, 1.3, t) end
  if think and not low then ED.Smoke(c, 150, G.px, 14, 34 + 8 * s, 0.28 + 0.32 * s, 0.2, t) end
  c:inner(170, 14, 0.72)
end

-- ---- The button, 24 x 24 ---------------------------------------------------

-- The answer burst, in crimson and gold.
local BOOM = { { 0, 0.2 }, { 0.4, 1.15 }, { 1, 1.5 } }

local function btn(c, o)
  local n, L, t, think = o.n, o.L, o.t, o.think
  local mo = ED.Mood(L, n, o.d)
  local s = mo.s
  ED.Plate(c, o.light, o.isBlizzard)
  c:rect(3, 0, 0, 24, 24, s > 0 and "#320606" or "#1b080a")

  -- A king and an ace fanned over the button. Strain shows at rest too.
  local wx, wy = wobble(s, think and ED.Worse(s, true) or 0, 2, t)
  wx, wy = wx * 0.75, wy * 0.75
  local fan = think and sin(t * 7) * 0.08 or 0
  card(c, 4, 8.5 + wx * 0.5, 9 + wy * 0.4, 13, 18, s > 0 and BLAZE or GOLD, G.miniW, G.miniH, -0.22 - fan, 1)
  card(c, 6, 15.5 + wx, 8 + wy * 0.5, 13, 18, s > 0 and BLAZE or RED, G.miniW, G.miniH, 0.22 + fan, 1)

  if think and s > 0 then
    ED.Sparks(c, 20, 12, 1, 2 + floor(3 * s + 0.5), s * 0.45, 1, t)
    ED.Smoke(c, 24, 18, -7, 18 + 8 * s, 0.35 + 0.4 * s, 0.1, t)
  end

  ED.Pips(c, 30, L, n, o.d)
  local u = o.boom
  if u > 0 and u < 1 then
    local k = keys(u, BOOM)
    local a = u < 0.4 and 1 or 1 - (u - 0.4) / 0.6
    glow(c, 40, 12, 12, 62 * k, 62 * k, a, "#ff5c44")
    glow(c, 40, 12, 12, 32 * k, 32 * k, a, "#ffe48a")
  end
end

E:RegisterLook(ID, {
  name = "Cartel Poker Hand",
  textures = textures,
  fps = 30,
  art = art,
  btn = btn,
  -- A level's name and column are under its card, below the cards that lie face down.
  names = function(i, n)
    local g = GAP[n]
    return colX(i, n), 91, g + 8, g
  end,
})
