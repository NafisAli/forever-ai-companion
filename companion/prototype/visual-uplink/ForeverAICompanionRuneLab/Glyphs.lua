-- Lore glyph sets (Titan-forged & Tinker schematics), keystone layouts
-- (A: Capstone rune, B: Studded core + curved band, C: 21x3 baseline bar),
-- palettes, and deterministic rune constellation encoder.
-- Mirrors companion/prototype/visual-uplink/uplink-proto.js cell-for-cell.
local _, ns = ...

local Glyphs = {}
ns.Glyphs = Glyphs

local floor, min, max, abs = math.floor, math.min, math.max, math.abs

Glyphs.RUNE_G = 14
Glyphs.KEY_W = 21
Glyphs.KEY_CORE_W = 11
Glyphs.RUNE_DARK = { 8, 9, 11 }

-- Exact integer trig table matching Math.round(1024 * cos/sin(2*pi*a/64)) in JS.
-- Indexed 1..64 for angle a = 0..63.
local COS64 = {
  1024, 1019, 1004, 980, 946, 903, 851, 792,
  724, 650, 569, 483, 392, 297, 200, 100,
  0, -100, -200, -297, -392, -483, -569, -650,
  -724, -792, -851, -903, -946, -980, -1004, -1019,
  -1024, -1019, -1004, -980, -946, -903, -851, -792,
  -724, -650, -569, -483, -392, -297, -200, -100,
  0, 100, 200, 297, 392, 483, 569, 650,
  724, 792, 851, 903, 946, 980, 1004, 1019,
}
local SIN64 = {
  0, 100, 200, 297, 392, 483, 569, 650,
  724, 792, 851, 903, 946, 980, 1004, 1019,
  1024, 1019, 1004, 980, 946, 903, 851, 792,
  724, 650, 569, 483, 392, 297, 200, 100,
  0, -100, -200, -297, -392, -483, -569, -650,
  -724, -792, -851, -903, -946, -980, -1004, -1019,
  -1024, -1019, -1004, -980, -946, -903, -851, -792,
  -724, -650, -569, -483, -392, -297, -200, -100,
}
Glyphs.COS64 = COS64
Glyphs.SIN64 = SIN64

local function parseBitmap(rows)
  local cells = {}
  for cy = 0, 13 do
    local row = rows[cy + 1]
    for cx = 0, 13 do
      if row:sub(cx + 1, cx + 1) == "#" then
        cells[#cells + 1] = { cx, cy }
      end
    end
  end
  return cells
end

local TITAN_RAW = {
  -- 0: Vault Arch
  {
    "...########...",
    "..##########..",
    ".####....####.",
    "###........###",
    "##....##....##",
    "##...####...##",
    "##....##....##",
    "##....##....##",
    "##....##....##",
    "##..........##",
    "##..........##",
    "####......####",
    "####......####",
    "..............",
  },
  -- 1: Norgannon Disc
  {
    "....######....",
    "..##########..",
    ".###..##..###.",
    "###...##...###",
    "##....##....##",
    "##....##....##",
    "##..######..##",
    "##..######..##",
    "##....##....##",
    "##....##....##",
    "###...##...###",
    ".###..##..###.",
    "..##########..",
    "....######....",
  },
  -- 2: Vault Anvil
  {
    "##############",
    "##############",
    "..###....###..",
    "...###..###...",
    "....######....",
    "....##..##....",
    "....##..##....",
    "....######....",
    "...###..###...",
    "..###....###..",
    ".###......###.",
    "##############",
    "##############",
    "..............",
  },
  -- 3: Waygate Pillars
  {
    ".###......###.",
    ".###......###.",
    ".############.",
    ".############.",
    ".###......###.",
    ".###..##..###.",
    ".###..##..###.",
    ".###..##..###.",
    ".###......###.",
    ".############.",
    ".############.",
    ".###......###.",
    ".###......###.",
    "..............",
  },
  -- 4: Astral Diamond
  {
    "......##......",
    ".....####.....",
    "....######....",
    "...###..###...",
    "..###....###..",
    ".###..##..###.",
    "###..####..###",
    "###..####..###",
    ".###..##..###.",
    "..###....###..",
    "...###..###...",
    "....######....",
    ".....####.....",
    "......##......",
  },
  -- 5: Console Meander
  {
    "############..",
    "############..",
    "..........##..",
    "..........##..",
    "..######..##..",
    "..######..##..",
    "..##..##..##..",
    "..##..##..##..",
    "..##......##..",
    "..##......##..",
    "..##########..",
    "..##########..",
    "..............",
    "..............",
  },
  -- 6: Keeper Lens
  {
    "..............",
    "....######....",
    "..##########..",
    ".###......###.",
    "###...##...###",
    "##....##....##",
    "##....##....##",
    "##....##....##",
    "##....##....##",
    "###...##...###",
    ".###......###.",
    "..##########..",
    "....######....",
    "..............",
  },
  -- 7: Keeper Trident
  {
    ".##...##...##.",
    ".##...##...##.",
    ".##...##...##.",
    ".##...##...##.",
    ".###..##..###.",
    "..###.##.###..",
    "...########...",
    "....######....",
    "......##......",
    "......##......",
    "......##......",
    "..##########..",
    "..##########..",
    "..............",
  },
  -- 8: Earthen Crest
  {
    ".....####.....",
    "....######....",
    "...###..###...",
    "..###....###..",
    ".###......###.",
    "###...##...###",
    "##...####...##",
    "....######....",
    "......##......",
    "......##......",
    ".############.",
    ".############.",
    "..............",
    "..............",
  },
  -- 9: Bastion Shield
  {
    ".############.",
    ".############.",
    ".##...##...##.",
    ".##...##...##.",
    ".##...##...##.",
    ".##...##...##.",
    ".##...##...##.",
    "..##..##..##..",
    "..###.##.###..",
    "...########...",
    "....######....",
    ".....####.....",
    "......##......",
    "..............",
  },
  -- 10: Titan Sigil (replaces earlier stick-figure-like Titan Key)
  {
    "####......####",
    "####......####",
    "..###....###..",
    "..###.##.###..",
    "..###.##.###..",
    "....######....",
    "....##..##....",
    "....######....",
    "..###.##.###..",
    "..###.##.###..",
    "..###....###..",
    ".####....####.",
    ".####....####.",
    "..............",
  },
  -- 11: Obelisk Cross
  {
    "####......####",
    "####......####",
    "##.##....##.##",
    "...###..###...",
    "....######....",
    ".....####.....",
    ".....####.....",
    "....######....",
    "...###..###...",
    "##.##....##.##",
    "####......####",
    "####......####",
    "..............",
    "..............",
  },
}

local TINKER_RAW = {
  -- 0: Cogwheel
  {
    ".....####.....",
    ".....####.....",
    "..##########..",
    "..###....###..",
    "..##......##..",
    "####......####",
    "####......####",
    "####......####",
    "####......####",
    "..##......##..",
    "..###....###..",
    "..##########..",
    ".....####.....",
    ".....####.....",
  },
  -- 1: Spark Bolt
  {
    ".......#####..",
    "......#####...",
    ".....#####....",
    "....#####.....",
    "...#####......",
    "..###########.",
    "..###########.",
    ".......#####..",
    "......#####...",
    ".....#####....",
    "....#####.....",
    "...#####......",
    "..#####.......",
    "..............",
  },
  -- 2: Spanner
  {
    "........###...",
    ".......###..##",
    "......###..###",
    "......###.###.",
    "......######..",
    ".....######...",
    "....####......",
    "...####.......",
    "..####........",
    ".####.........",
    "####..........",
    "##.##.........",
    "####..........",
    "..............",
  },
  -- 3: Tesla Coil
  {
    ".##........##.",
    "..##......##..",
    "...###..###...",
    ".....####.....",
    "..##########..",
    "......##......",
    ".############.",
    "......##......",
    "...########...",
    "......##......",
    "....######....",
    "......##......",
    "..##########..",
    "..##########..",
  },
  -- 4: Pressure Gauge
  {
    "....######....",
    "..##########..",
    ".###......###.",
    "###........###",
    "##.......##.##",
    "##......##..##",
    "##.....##...##",
    "##....###...##",
    "##....##....##",
    "##..........##",
    "##############",
    "##############",
    "..............",
    "..............",
  },
  -- 5: Goggles
  {
    "..............",
    "..............",
    "..............",
    ".####....####.",
    "######..######",
    "##..##..##..##",
    "##..######..##",
    "##..######..##",
    "##..##..##..##",
    "######..######",
    ".####....####.",
    "..............",
    "..............",
    "..............",
  },
  -- 6: Piston
  {
    "..##########..",
    "..##########..",
    "......##......",
    "......##......",
    ".##...##...##.",
    ".##.######.##.",
    ".##.######.##.",
    ".##........##.",
    ".##........##.",
    ".##........##.",
    ".############.",
    ".############.",
    "..............",
    "..............",
  },
  -- 7: Transceiver
  {
    "......##......",
    "..##..##..##..",
    ".##...##...##.",
    "##....##....##",
    "##....##....##",
    ".##...##...##.",
    "..##..##..##..",
    "......##......",
    ".....####.....",
    "....##..##....",
    "...##....##...",
    "..##########..",
    "..##########..",
    "..............",
  },
  -- 8: Circuit Chip
  {
    "....##..##....",
    "....##..##....",
    "..##########..",
    "..##########..",
    "####......####",
    "####..##..####",
    "..##..##..##..",
    "..##..##..##..",
    "####..##..####",
    "####......####",
    "..##########..",
    "..##########..",
    "....##..##....",
    "....##..##....",
  },
  -- 9: Coil Spring
  {
    ".############.",
    ".############.",
    ".........###..",
    "....######....",
    "..###.........",
    "....######....",
    ".........###..",
    "....######....",
    "..###.........",
    "....######....",
    ".........###..",
    ".############.",
    ".############.",
    "..............",
  },
  -- 10: Turbine
  {
    ".....#####....",
    ".....#####....",
    ".....##.......",
    ".....##....##.",
    "##...##...###.",
    "###.#####.###.",
    "#############.",
    ".#############",
    ".###.#####.###",
    ".###...##...##",
    ".##....##.....",
    ".......##.....",
    "....#####.....",
    "....#####.....",
  },
  -- 11: Capacitor
  {
    "..............",
    "..............",
    "...##....##...",
    "...##....##...",
    "...##....##...",
    "...##.##.##...",
    "#####.##.#####",
    "#####.##.#####",
    "...##.##.##...",
    "...##....##...",
    "...##....##...",
    "...##....##...",
    "..............",
    "..............",
  },
}

local function compileSet(id, idx, name, raw)
  local masks = {}
  local total = 0
  for i = 1, #raw do
    masks[i] = parseBitmap(raw[i])
    total = total + #masks[i]
  end
  return { id = id, idx = idx, name = name, masks = masks, avgCells = total / #raw }
end

Glyphs.SETS = {
  titan  = compileSet("titan",  1, "Titan-forged",      TITAN_RAW),
  tinker = compileSet("tinker", 2, "Tinker schematics", TINKER_RAW),
}

-- Keystone treatment A ('capstone'): 26 header digits arranged as an 11x8 crown arch.
Glyphs.CAPSTONE_HDR = {
  {1, 2}, {9, 2},
  {0, 3}, {1, 3}, {5, 3}, {9, 3}, {10, 3},
  {0, 4}, {1, 4}, {4, 4}, {5, 4}, {6, 4}, {9, 4}, {10, 4},
  {0, 5}, {1, 5}, {5, 5}, {9, 5}, {10, 5},
  {1, 6}, {2, 6}, {8, 6}, {9, 6},
  {2, 7}, {5, 7}, {8, 7},
}

-- Extra 8 calibration swatches (indices 8..15) tucked inside the Capstone inner arch for 16c (4 bits/cell).
Glyphs.CAPSTONE_SWATCHES_HI = {
  {2, 2}, {3, 2}, {4, 2}, {6, 2}, {7, 2}, {8, 2},
  {4, 3}, {6, 3},
}

-- Keystone treatment B ('band'): 11x3 studded core + curved integer-stepped wings.
function Glyphs.BandWingCell(side, k)
  local dx = 6 + k
  local r = 1 + floor((dx * dx - 36) / 36)
  local c = side < 0 and (-1 - k) or (11 + k)
  return c, r
end

Glyphs.BAND_HDR = {}
for i = 1, 9 do Glyphs.BAND_HDR[#Glyphs.BAND_HDR + 1] = { i, 2 } end
for k = 1, 9 do local c, r = Glyphs.BandWingCell(-1, k); Glyphs.BAND_HDR[#Glyphs.BAND_HDR + 1] = { c, r } end
for k = 1, 8 do local c, r = Glyphs.BandWingCell(1, k); Glyphs.BAND_HDR[#Glyphs.BAND_HDR + 1] = { c, r } end

Glyphs.BAND_ALL_WINGS = {}
for k = 1, 9 do local c, r = Glyphs.BandWingCell(-1, k); Glyphs.BAND_ALL_WINGS[#Glyphs.BAND_ALL_WINGS + 1] = { c, r } end
for k = 1, 9 do local c, r = Glyphs.BandWingCell(1, k); Glyphs.BAND_ALL_WINGS[#Glyphs.BAND_ALL_WINGS + 1] = { c, r } end

-- Exact swatch RGBs matching uplink-proto.js (checkRunePalette minD >= 57).
Glyphs.PALETTES = {
  rizzik4 = {
    id = "rizzik4", name = "Rizzik Glow (4c)", bits = 2, glow = { 255, 96, 52 },
    swatches = { {204, 36, 20}, {255, 105, 64}, {255, 176, 128}, {255, 238, 217} },
  },
  rizzik8 = {
    id = "rizzik8", name = "Rizzik Twin Flame (8c)", bits = 3, glow = { 255, 140, 52 },
    swatches = {
      {184, 24, 9}, {255, 105, 64}, {255, 176, 128}, {255, 241, 224},
      {191, 143, 0}, {230, 200, 34}, {255, 247, 97}, {250, 255, 153},
    },
  },
  fizzi4 = {
    id = "fizzi4", name = "Fizzi Glow (4c)", bits = 2, glow = { 95, 214, 245 },
    swatches = { {20, 191, 204}, {64, 215, 255}, {128, 207, 255}, {217, 234, 255} },
  },
  fizzi8 = {
    id = "fizzi8", name = "Fizzi Twin Flame (8c)", bits = 3, glow = { 110, 180, 255 },
    swatches = {
      {9, 171, 184}, {64, 215, 255}, {128, 207, 255}, {224, 238, 255},
      {52, 0, 191}, {107, 34, 230}, {171, 97, 255}, {211, 153, 255},
    },
  },
  rizzik16 = {
    id = "rizzik16", name = "Rizzik Twin Flame (16c)", bits = 4, glow = { 255, 140, 52 },
    swatches = {
      {184, 20, 10}, {255, 96, 42}, {255, 174, 128}, {255, 246, 232},
      {152, 114, 0}, {202, 186, 0}, {255, 248, 46}, {242, 255, 152},
      {224, 58, 0}, {255, 146, 0}, {255, 200, 78}, {184, 118, 86},
      {162, 24, 88}, {234, 48, 122}, {255, 126, 176}, {232, 194, 214},
    },
  },
  fizzi16 = {
    id = "fizzi16", name = "Fizzi Twin Flame (16c)", bits = 4, glow = { 110, 180, 255 },
    swatches = {
      {8, 166, 182}, {52, 224, 255}, {140, 216, 255}, {236, 248, 255},
      {56, 10, 192}, {114, 44, 242}, {174, 108, 255}, {228, 162, 255},
      {14, 90, 212}, {48, 154, 255}, {116, 146, 255}, {104, 106, 186},
      {18, 224, 158}, {128, 255, 210}, {172, 46, 208}, {246, 118, 232},
    },
  },
  prism = {
    id = "prism", name = "Gemstones (8c)", bits = 3, glow = { 175, 130, 245 },
    swatches = {
      {225, 45, 80}, {245, 150, 40}, {250, 225, 100}, {50, 200, 110},
      {60, 215, 230}, {70, 110, 245}, {175, 85, 235}, {240, 236, 250},
    },
  },
}

local function lumOf(c) return (c[1] + c[2] + c[3]) / 3 end

function Glyphs.White(pal)
  local best = pal.swatches[1]
  for i = 2, #pal.swatches do
    if lumOf(pal.swatches[i]) > lumOf(best) then best = pal.swatches[i] end
  end
  return best
end

function Glyphs.KeyRgb(pal, v)
  if v == "W" then return Glyphs.White(pal) end
  if v == "D" then return Glyphs.RUNE_DARK end
  return pal.swatches[v + 1]
end

local function digits4(n, k)
  local out = {}
  for i = k, 1, -1 do
    out[i] = n % 4
    n = floor(n / 4)
  end
  return out
end

local function appendAll(dst, src)
  for i = 1, #src do dst[#dst + 1] = src[i] end
end

local function claimedSet(mode)
  local claimed = {}
  local function mark(c, r) claimed[c .. "," .. r] = true end
  if mode == "capstone" then
    for r = -1, 8 do for c = -1, Glyphs.KEY_CORE_W do mark(c, r) end end
  elseif mode == "band" then
    for r = -1, 3 do for c = -1, Glyphs.KEY_CORE_W do mark(c, r) end end
    for i = 1, #Glyphs.BAND_ALL_WINGS do
      local w = Glyphs.BAND_ALL_WINGS[i]
      for dy = -1, 1 do for dx = -1, 1 do mark(w[1] + dx, w[2] + dy) end end
    end
  else
    for r = -1, 3 do for c = -1, Glyphs.KEY_W do mark(c, r) end end
  end
  return claimed
end

function Glyphs.Slots(h)
  local step = h.step
  if step == nil then step = floor(64 / h.N) end
  local halfG = floor(Glyphs.RUNE_G / 2)
  local N = h.N
  local out = {}
  if step == 10 then
    -- Concentric Twin Halo: counter-rotating inner + outer rings (rIn=53% -> 0 overlap @ R=44, centered Capstone).
    local nIn = max(4, floor((N * 2) / 5))
    local nOut = N - nIn
    local rIn = max(16, floor((h.R * 53) / 100))
    local phIn = (64 - (h.phase % 64)) % 64
    for i = 0, nIn - 1 do
      local a = (phIn + floor((i * 64 + floor(nIn / 2)) / nIn)) % 64
      local x = h.cx + floor((rIn * COS64[a + 1]) / 1024 + 0.5) - halfG
      local y = h.cy + floor((rIn * SIN64[a + 1]) / 1024 + 0.5) - halfG
      out[#out + 1] = { x = x, y = y, glyph = (h.seed + i * 5) % 12, angle = a, ring = 0 }
    end
    for j = 0, nOut - 1 do
      local i = nIn + j
      local a = (h.phase + floor((j * 64 + floor(nOut / 2)) / nOut)) % 64
      local x = h.cx + floor((h.R * COS64[a + 1]) / 1024 + 0.5) - halfG
      local y = h.cy + floor((h.R * SIN64[a + 1]) / 1024 + 0.5) - halfG
      out[#out + 1] = { x = x, y = y, glyph = (h.seed + i * 5) % 12, angle = a, ring = 1 }
    end
    return out
  elseif step == 11 then
    -- Winged Crest: twin swept V-wings flaring left & right of Capstone.
    local half = floor(N / 2)
    local sway = (h.phase % 4) - 1
    local dxStep = 17
    for i = 0, N - 1 do
      local side = i < half and -1 or 1
      local k = i < half and (half - 1 - i) or (i - half)
      local dx = side * (16 + k * dxStep)
      local dy = -floor((k * k * 5) / 4) + k * 2 + sway * ((k % 2 == 0) and 1 or -1)
      out[#out + 1] = { x = h.cx + dx - halfG, y = h.cy + dy - halfG, glyph = (h.seed + i * 5) % 12, angle = side < 0 and 32 or 0 }
    end
    return out
  elseif step == 12 then
    -- Diamond Ward: sharp 4-sided Titan diamond framing center.
    local R = h.R
    for i = 0, N - 1 do
      local idx = (i + (h.phase % N)) % N
      local side = min(3, floor((idx * 4) / N))
      local lo = floor((side * N) / 4)
      local hi = floor(((side + 1) * N) / 4)
      local span = max(1, hi - lo)
      local t = floor(((idx - lo) * 256) / span)
      local rx, ry
      if side == 0 then rx = floor((R * t) / 256); ry = -R + floor((R * t) / 256)
      elseif side == 1 then rx = R - floor((R * t) / 256); ry = floor((R * t) / 256)
      elseif side == 2 then rx = -floor((R * t) / 256); ry = R - floor((R * t) / 256)
      else rx = -R + floor((R * t) / 256); ry = -floor((R * t) / 256) end
      out[#out + 1] = { x = h.cx + rx - halfG, y = h.cy + ry - halfG, glyph = (h.seed + i * 5) % 12, angle = (48 + floor((idx * 64) / N)) % 64 }
    end
    return out
  elseif step == 13 then
    -- Twin Summoning Pillars: two vertical columns flanking left & right.
    local half = floor(N / 2)
    local sway = (h.phase % 4) - 1
    local colX = h.R
    local pitchY = 17
    local startY = h.cy - floor(((half - 1) * pitchY) / 2)
    for i = 0, N - 1 do
      local isRight = i >= half
      local row = isRight and (i - half) or i
      local dx = (isRight and colX or -colX) + ((row % 2 == 0) and 0 or (isRight and 2 or -2))
      local dy = startY + row * pitchY + sway
      out[#out + 1] = { x = h.cx + dx - halfG, y = dy - halfG, glyph = (h.seed + i * 5) % 12, angle = isRight and 0 or 32 }
    end
    return out
  end
  for i = 0, N - 1 do
    local a
    if step == 0 then
      a = (h.phase + floor((i * 64 + floor(N / 2)) / N)) % 64
    else
      a = (h.phase + i * step) % 64
    end
    local x = h.cx + floor((h.R * COS64[a + 1]) / 1024 + 0.5) - halfG
    local y = h.cy + floor((h.R * SIN64[a + 1]) / 1024 + 0.5) - halfG
    local glyph = (h.seed + i * 5) % 12 -- 0..11
    out[i + 1] = { x = x, y = y, glyph = glyph, angle = a }
  end
  return out
end

function Glyphs.Cells(h)
  local mode = h.keystone or "capstone"
  local set = Glyphs.SETS[h.glyphSet] or Glyphs.SETS.titan
  local claimed = claimedSet(mode)
  local slots = Glyphs.Slots(h)
  for i = 1, #slots do
    local sl = slots[i]
    local raw = set.masks[sl.glyph + 1]
    local mask = {}
    for j = 1, #raw do
      local m = raw[j]
      local k = (sl.x + m[1]) .. "," .. (sl.y + m[2])
      if not claimed[k] then
        claimed[k] = true
        mask[#mask + 1] = m
      end
    end
    sl.mask = mask
  end
  return slots
end

function Glyphs.CapacityBits(h, bits)
  local slots = Glyphs.Cells(h)
  local n = 0
  for i = 1, #slots do n = n + #slots[i].mask * bits end
  return n
end

function Glyphs.Bounds(h)
  local mode = h.keystone or "capstone"
  local x0 = mode == "band" and -10 or 0
  local y0 = 0
  local x1 = mode == "capstone" and Glyphs.KEY_CORE_W or Glyphs.KEY_W
  local y1 = mode == "capstone" and 8 or (mode == "band" and 7 or 3)
  local slots = Glyphs.Slots(h)
  for i = 1, #slots do
    local sl = slots[i]
    x0 = min(x0, sl.x)
    y0 = min(y0, sl.y)
    x1 = max(x1, sl.x + Glyphs.RUNE_G)
    y1 = max(y1, sl.y + Glyphs.RUNE_G)
  end
  return x0, y0, x1, y1
end

local function packHeader26(h, bits)
  local set = Glyphs.SETS[h.glyphSet] or Glyphs.SETS.titan
  local step = h.step
  if step == nil then step = floor(64 / h.N) end
  local bitsCode = bits == 4 and 3 or (bits == 3 and 2 or 1)
  local nCode = h.N == 16 and 0 or h.N
  local out = { bitsCode, set.idx }
  appendAll(out, digits4(nCode, 2))
  appendAll(out, digits4(step, 2))
  appendAll(out, digits4(h.phase, 3))
  appendAll(out, digits4(h.seed, 3))
  appendAll(out, digits4(h.R, 4))
  appendAll(out, digits4(h.cx + 512, 5))
  appendAll(out, digits4(h.cy + 512, 5))
  return out
end

local function buildKeystoneCells(h, pal)
  local mode = h.keystone or "capstone"
  local bits = pal.bits
  local key = {}
  local swCount = #pal.swatches
  if mode == "capstone" or mode == "band" then
    for c = 0, Glyphs.KEY_CORE_W - 1 do
      key[#key + 1] = { c, 0, (c % 2 == 0) and "W" or "D" }
    end
    key[#key + 1] = { 0, 1, "D" }
    key[#key + 1] = { 0, 2, "W" }
    for c = 1, 8 do
      key[#key + 1] = { c, 1, (c - 1) % swCount }
    end
    if mode == "capstone" and bits == 4 then
      for i = 1, #Glyphs.CAPSTONE_SWATCHES_HI do
        local sc = Glyphs.CAPSTONE_SWATCHES_HI[i]
        key[#key + 1] = { sc[1], sc[2], 7 + i }
      end
    end
    if mode == "capstone" then
      key[#key + 1] = { 9, 1, 2 }
      key[#key + 1] = { 10, 1, 3 }
      key[#key + 1] = { 10, 2, 1 }
    else
      key[#key + 1] = { 9, 1, 1 }
      key[#key + 1] = { 10, 1, 3 }
      key[#key + 1] = { 10, 2, 2 }
    end
    local hdr = packHeader26(h, bits)
    local coords = mode == "capstone" and Glyphs.CAPSTONE_HDR or Glyphs.BAND_HDR
    for i = 1, #coords do
      key[#key + 1] = { coords[i][1], coords[i][2], hdr[i] }
    end
    if mode == "band" then
      local sc, sr = Glyphs.BandWingCell(1, 9)
      key[#key + 1] = { sc, sr, h.seed % 4 }
    end
    return key
  end

  -- Treatment C: 21x3 baseline bar (with glyphSet in r2 c18 + v2 tag 3 in r2 c19).
  local set = Glyphs.SETS[h.glyphSet] or Glyphs.SETS.titan
  local step = h.step
  if step == nil then step = floor(64 / h.N) end
  local nCode = h.N == 16 and 0 or h.N
  local row1 = { 3, 1, 2, bits == 3 and 2 or 1 }
  appendAll(row1, digits4(nCode, 2))
  appendAll(row1, digits4(step, 2))
  appendAll(row1, digits4(h.phase, 3))
  local row2 = {}
  appendAll(row2, digits4(h.seed, 3))
  appendAll(row2, digits4(h.R, 4))
  appendAll(row2, digits4(h.cx + 512, 5))
  appendAll(row2, digits4(h.cy + 512, 5))
  row2[#row2 + 1] = set.idx
  row2[#row2 + 1] = 3

  for r = 0, 2 do
    for c = 0, Glyphs.KEY_W - 1 do
      local v
      if r == 0 then v = (c % 2 == 0) and "W" or "D"
      elseif c == 0 then v = (r % 2 == 0) and "W" or "D"
      elseif r == 1 then
        if c <= 8 then v = (c - 1) % swCount
        else v = row1[c - 8] or ((c * 7) % 4) end
      else
        v = row2[c] or ((c * 7) % 4)
      end
      key[#key + 1] = { c, r, v }
    end
  end
  return key
end

function Glyphs.BuildRunes(frameBytes, h, pal, fillSeed)
  local bits = pal.bits
  local modSym = 2 ^ bits
  local rnd = (fillSeed or 1) % 2147483647
  if rnd == 0 then rnd = 1 end
  local function filler()
    rnd = (rnd * 1103515245 + 12345) % 2147483648
    return floor(rnd / 65536) % modSym
  end

  local totalBits = #frameBytes * 8
  local k = 0
  local function nextSym()
    if k >= totalBits then
      k = k + bits
      return filler()
    end
    local v = 0
    for _ = 1, bits do
      local bit = 0
      if k < totalBits then
        local byteVal = frameBytes:byte(floor(k / 8) + 1)
        local shift = 7 - (k % 8)
        bit = floor(byteVal / (2 ^ shift)) % 2
      end
      v = v * 2 + bit
      k = k + 1
    end
    return v
  end

  local slots = Glyphs.Cells(h)
  for i = 1, #slots do
    local sl = slots[i]
    local cells = {}
    for j = 1, #sl.mask do
      local m = sl.mask[j]
      cells[j] = { m[1], m[2], nextSym() }
    end
    sl.cells = cells
  end
  local key = buildKeystoneCells(h, pal)
  return { h = h, key = key, slots = slots, bitsUsed = totalBits, bitsCap = k }
end

function Glyphs.RuneBeats(singleFrame, layout, bits, beatId)
  local step = layout.step
  if step == nil then step = floor(64 / layout.N) end
  local full = (step == 0) or (step == 10) or (step == 12) or (step * layout.N >= 60)
  local sway = { 0, 1, 0, -1 }
  local function hdrFor(j)
    local delta = full and (j * 3) or sway[(j % 4) + 1]
    return {
      N = layout.N,
      step = step,
      R = layout.R,
      cx = layout.cx,
      cy = layout.cy,
      keystone = layout.keystone,
      glyphSet = layout.glyphSet,
      phase = ((layout.phase or 0) + delta + 64) % 64,
      seed = (11 + j * 7) % 64,
    }
  end
  local function cap(j)
    return floor(Glyphs.CapacityBits(hdrFor(j), bits) / 8)
  end
  if cap(0) >= #singleFrame then
    return { { h = hdrFor(0), frame = singleFrame } }
  end
  local chunks = {}
  local off = 1
  local j = 0
  while off <= #singleFrame do
    local per = cap(j) - ns.Codec.V1_OVERHEAD - ns.Codec.BEAT_HEADER
    if per < 8 then error("ring too small for a beat") end
    chunks[#chunks + 1] = singleFrame:sub(off, off + per - 1)
    off = off + per
    j = j + 1
    if j > 255 then error("too many beats") end
  end
  local beats = {}
  local id = beatId or 7
  for i = 1, #chunks do
    beats[i] = {
      h = hdrFor(i - 1),
      frame = ns.Codec.BeatFrame(id, i - 1, #chunks, chunks[i]),
    }
  end
  return beats
end

-- =============================================================================
-- Unified 10-Paradigm Shape Engine (ns.Shapes)
-- Mirrors uplink-proto.js shapeCells / decodeClaspDetailed cell-for-cell.
-- All 10 non-QR paradigms share the sleek 15x3 locator clasp (30x6 px @ 2px).
-- =============================================================================

local Shapes = {}
ns.Shapes = Shapes

Shapes.CLASP_W = 15
Shapes.IDS = {
  [1] = "bezel",
  [2] = "starlight",
  [3] = "leylines",
  [4] = "mandala",
  [5] = "heptapod",
  [6] = "aurora",
  [7] = "naaru",
  [8] = "helix",
  [9] = "orbs",
  [10] = "sunwell",
}
Shapes.BY_NAME = {}
for id, name in pairs(Shapes.IDS) do Shapes.BY_NAME[name] = id end

Shapes.META = {
  bezel     = { id = 1,  name = "Arcane Bezel",     sub = "Gemini / Apple liquid window-edge glow" },
  starlight = { id = 2,  name = "Algalon Starlight", sub = "Ulduar celestial star-map & gossamer filaments" },
  leylines  = { id = 3,  name = "Titan Leylines",   sub = "Sheikah / Gnomish 45° branching circuit conduits" },
  mandala   = { id = 4,  name = "Eldritch Mandala", sub = "Doctor Strange / Dalaran concentric spell circle" },
  heptapod  = { id = 5,  name = "Heptapod Ink",     sub = "Arrival calligraphic thick-thin brush logogram" },
  aurora    = { id = 6,  name = "Aurora Ribbons",   sub = "Siri / Cortana 3-strand braided light waves" },
  naaru     = { id = 7,  name = "Naaru Shards",     sub = "Shattrath Naaru floating crystal spire & wings" },
  helix     = { id = 8,  name = "Arcane Helix",     sub = "Mass Effect / Titan twin intertwined energy strand" },
  orbs      = { id = 9,  name = "Verdant Orbs",     sub = "Kael'thas / Mage faceted spheres & satellites" },
  sunwell   = { id = 10, name = "Sunwell Crown",    sub = "Elden Ring / Sunwell radiant sunburst diadem" },
}

Shapes.CLASP_HDR = {
  {11, 1}, {12, 1}, {13, 1}, {14, 1},
  {1, 2}, {2, 2}, {3, 2}, {4, 2}, {5, 2}, {6, 2}, {7, 2}, {8, 2}, {9, 2},
  {11, 2}, {12, 2}, {13, 2}, {14, 2},
}

local function cos128(k)
  local m = k % 128
  local a = floor(m / 2)
  if (m % 2) == 0 then return COS64[a + 1] end
  return floor((COS64[a + 1] + COS64[((a + 1) % 64) + 1]) / 2)
end

local function sin128(k)
  local m = k % 128
  local a = floor(m / 2)
  if (m % 2) == 0 then return SIN64[a + 1] end
  return floor((SIN64[a + 1] + SIN64[((a + 1) % 64) + 1]) / 2)
end

local function makeCanvas()
  local claimed = {}
  for r = -1, 3 do
    for c = -1, Shapes.CLASP_W do
      claimed[c .. "," .. r] = true
    end
  end
  local cells = {}
  local function put(x, y)
    local k = x .. "," .. y
    if claimed[k] then return end
    claimed[k] = true
    cells[#cells + 1] = { x, y }
  end
  local function putThick(x, y, rad)
    if rad <= 0 then put(x, y); return end
    for dy = 0, rad do for dx = 0, rad do put(x + dx, y + dy) end end
  end
  local function line(x0, y0, x1, y1, rad)
    rad = rad or 0
    local x, y = x0, y0
    local dx, dy = abs(x1 - x0), abs(y1 - y0)
    local sx = (x0 < x1) and 1 or -1
    local sy = (y0 < y1) and 1 or -1
    local err = dx - dy
    for _ = 1, 2000 do
      putThick(x, y, rad)
      if x == x1 and y == y1 then break end
      local e2 = err * 2
      if e2 > -dy then err = err - dy; x = x + sx end
      if e2 < dx then err = err + dx; y = y + sy end
    end
  end
  local function star(cx, cy, r)
    for d = -r, r do put(cx + d, cy); put(cx, cy + d) end
    for dy = -1, 1 do for dx = -1, 1 do put(cx + dx, cy + dy) end end
    if r >= 3 then put(cx - 2, cy - 1); put(cx + 2, cy - 1); put(cx - 2, cy + 1); put(cx + 2, cy + 1) end
  end
  local function diamond(cx, cy, rx, ry, hollow)
    for dy = -ry, ry do
      local span = floor((rx * (ry - abs(dy))) / max(1, ry))
      for dx = -span, span do
        if (not hollow) or abs(dx) >= span - 1 or abs(dy) >= ry - 1 then
          put(cx + dx, cy + dy)
        end
      end
    end
  end
  return { cells = cells, put = put, putThick = putThick, line = line, star = star, diamond = diamond }
end

-- Returns (cells, decor) where `cells` matches JS shapeCells(h) bit-for-bit,
-- and `decor` holds purely ornamental coordinates for BACKGROUND glows/lines/sparks.
function Shapes.Cells(h)
  local cv = makeCanvas()
  local id = type(h.shape) == "number" and h.shape or (Shapes.BY_NAME[h.shape] or 1)
  local pA = h.paramA or 60
  local pB = h.paramB or 40
  local phase = (h.phase or 0) % 64
  local seed = (h.seed or 0) % 64
  local decor = { kind = Shapes.IDS[id] or "bezel", pts = {}, lines = {}, cx = 7, cy = 40 }

  if id == 1 then
    local W = max(40, pA * 4)
    local H = max(24, pB * 4)
    for x = 16, W - 1 do cv.put(x, 0); cv.put(x, 1) end
    for y = 2, H - 1 do cv.put(W - 1, y); cv.put(W - 2, y) end
    for x = W - 3, 0, -1 do cv.put(x, H - 1); cv.put(x, H - 2) end
    for y = H - 3, 4, -1 do cv.put(0, y); cv.put(1, y) end
    decor.W, decor.H = W, H
    decor.cx, decor.cy = floor(W / 2), floor(H / 2)
  elseif id == 2 then
    local rx = max(36, pA)
    local ry = max(18, pB)
    local cx, cy = 7, ry + 11
    decor.cx, decor.cy, decor.rx, decor.ry = cx, cy, rx, ry
    local pts = {}
    for i = 0, 17 do
      local a = (phase + i * 11 + seed * 3) % 64
      local rr = 38 + ((i * 29 + seed * 7) % 63)
      local px = cx + floor((rx * rr * COS64[a + 1]) / 102400)
      local py = cy + floor((ry * rr * SIN64[a + 1]) / 102400)
      pts[#pts + 1] = { px, py, i % 3 == 0 }
      cv.star(px, py, (i % 3 == 0) and 3 or 2)
    end
    decor.pts = pts
    for i = 1, #pts do
      local a = pts[i]
      local b = pts[(i % #pts) + 1]
      decor.lines[#decor.lines + 1] = { a[1], a[2], b[1], b[2] }
      for s = 1, 5 do
        local bx = floor((a[1] * (6 - s) + b[1] * s) / 6)
        local by = floor((a[2] * (6 - s) + b[2] * s) / 6)
        cv.putThick(bx, by, 1)
      end
    end
  elseif id == 3 then
    local span = max(60, pA)
    local rows = max(24, pB)
    decor.cx, decor.cy = floor(span / 2), floor(rows / 2) + 8
    decor.paths = {}
    for i = 0, 6 do
      local y0 = 6 + i * 6
      local bendX = 18 + ((i * 19 + phase * 3) % max(24, floor(span * 0.45)))
      local drop = ((i % 2 == 0) and 1 or -1) * (6 + (i % 3) * 4)
      local y1 = max(5, min(rows + 22, y0 + drop))
      local diag = abs(y1 - y0)
      local xEnd = min(span + 20, bendX + diag + 26 + (i % 4) * 14)
      cv.line(2, y0, bendX, y0, 1)
      cv.line(bendX, y0, bendX + diag, y1, 1)
      cv.line(bendX + diag, y1, xEnd, y1, 1)
      cv.diamond(xEnd + 3, y1, 3, 3, true)
      cv.put(xEnd + 3, y1)
      decor.pts[#decor.pts + 1] = { xEnd + 3, y1, true }
      decor.paths[#decor.paths + 1] = { { 2, y0 }, { bendX, y0 }, { bendX + diag, y1 }, { xEnd + 3, y1 } }
    end
  elseif id == 4 then
    local R = max(28, pA)
    local rIn = floor((R * 68) / 100)
    local cx, cy = 7, R + 10
    decor.cx, decor.cy, decor.R, decor.rIn = cx, cy, R, rIn
    for k = 0, 127 do
      if ((k + phase * 2) % 8) < 6 then
        local c, s = cos128(k), sin128(k)
        for dr = 0, 1 do
          cv.put(cx + floor(((R - dr) * c) / 1024), cy + floor(((R - dr) * s) / 1024))
        end
      end
      if (k % 2) == 0 then
        local c, s = cos128(k), sin128(k)
        cv.putThick(cx + floor((rIn * c) / 1024), cy + floor((rIn * s) / 1024), 1)
      end
      if (k % 8) == 0 then
        local c, s = cos128(k), sin128(k)
        cv.line(
          cx + floor(((rIn + 2) * c) / 1024), cy + floor(((rIn + 2) * s) / 1024),
          cx + floor(((R - 3) * c) / 1024), cy + floor(((R - 3) * s) / 1024), 0
        )
      end
    end
    local v6 = {}
    for i = 0, 5 do
      local k = (phase * 2 + floor((i * 128) / 6)) % 128
      local vx = cx + floor(((rIn - 2) * cos128(k)) / 1024)
      local vy = cy + floor(((rIn - 2) * sin128(k)) / 1024)
      v6[i + 1] = { vx, vy }
      decor.pts[#decor.pts + 1] = { vx, vy, true }
      cv.diamond(vx, vy, 2, 2, false)
    end
    for i = 0, 2 do
      local a1, b1 = v6[i * 2 + 1], v6[((i * 2 + 2) % 6) + 1]
      local a2, b2 = v6[i * 2 + 2], v6[((i * 2 + 3) % 6) + 1]
      cv.line(a1[1], a1[2], b1[1], b1[2], 1)
      cv.line(a2[1], a2[2], b2[1], b2[2], 1)
    end
  elseif id == 5 then
    local R = max(26, pA)
    local cx, cy = 7, R + 18
    decor.cx, decor.cy, decor.R = cx, cy, R
    for k = 0, 127 do
      local a1 = floor(((k + phase * 2) % 128) / 2)
      local a2 = floor(((k * 2 + seed * 3) % 128) / 2)
      local a3 = floor(((k * 3 + phase * 5) % 128) / 2)
      local swell = floor((COS64[a1 + 1] * 22 + SIN64[a2 + 1] * 18 + COS64[a3 + 1] * 14) / 10240)
      local thick = max(2, min(7, 4 + swell))
      local wob = floor((SIN64[a2 + 1] * 3) / 1024)
      local c, s = cos128(k), sin128(k)
      for t = 0, thick - 1 do
        local rr = R + wob + t - floor(thick / 2)
        cv.put(cx + floor((rr * c) / 1024), cy + floor((rr * s) / 1024))
      end
      if (k % 21) == ((seed * 3) % 21) then
        decor.pts[#decor.pts + 1] = { cx + floor(((R + 6) * c) / 1024), cy + floor(((R + 6) * s) / 1024), true }
        for w = 1, 9 do
          local kk = (k + floor(w / 2)) % 128
          local rr = R + 3 + w
          cv.putThick(cx + floor((rr * cos128(kk)) / 1024), cy + floor((rr * sin128(kk)) / 1024), (w < 5) and 1 or 0)
        end
      end
    end
  elseif id == 6 then
    local len = max(80, pA * 2)
    local amp = max(10, pB)
    local cy = 2
    decor.cx, decor.cy, decor.len, decor.amp = 18 + floor(len / 2), cy, len, amp
    local strands = { { 128, 0 }, { 192, 21 }, { 256, 42 } }
    for si = 1, 3 do
      local mult, shift = strands[si][1], strands[si][2]
      for t = 0, len do
        local env = floor((amp * 4 * t * (len - t)) / (len * len))
        local a = (phase + shift + floor((t * mult) / len)) % 64
        local y = cy + floor((env * SIN64[a + 1]) / 1024)
        local thick = (env > floor(amp / 3)) and 2 or 1
        for dy = 0, thick - 1 do cv.put(18 + t, y + dy) end
        if si == 1 and (t % 24) == 12 then decor.pts[#decor.pts + 1] = { 18 + t, y, true } end
      end
    end
  elseif id == 7 then
    local S = max(24, pA)
    local cx, cy = 7, S + 10
    decor.cx, decor.cy, decor.R = cx, cy, S
    cv.diamond(cx, cy, floor(S * 0.24), floor(S * 0.72), true)
    cv.diamond(cx, cy, floor(S * 0.12), floor(S * 0.36), false)
    decor.pts[#decor.pts + 1] = { cx, cy, true }
    local lift = (phase % 4) - 1
    for w = 1, 3 do
      local offX = floor(S * (0.28 + w * 0.24))
      local hW = floor(S * (0.76 - w * 0.16))
      local tipX = offX + floor(S * 0.16)
      for _, side in ipairs({ -1, 1 }) do
        cv.line(cx + side * offX, cy - hW + lift, cx + side * tipX, cy + lift, 1)
        cv.line(cx + side * tipX, cy + lift, cx + side * offX, cy + hW + lift, 1)
        cv.line(cx + side * (offX + 4), cy - floor(hW * 0.6) + lift, cx + side * (tipX + 4), cy + lift, 0)
        cv.line(cx + side * (tipX + 4), cy + lift, cx + side * (offX + 4), cy + floor(hW * 0.6) + lift, 0)
        decor.pts[#decor.pts + 1] = { cx + side * tipX, cy + lift, false }
      end
    end
    local px, py = floor(S * 0.52), floor(S * 0.64)
    for _, d in ipairs({ { -px, -py }, { px, -py }, { -px, py }, { px, py } }) do
      cv.diamond(cx + d[1], cy + d[2], 3, 4, false)
      decor.pts[#decor.pts + 1] = { cx + d[1], cy + d[2], true }
    end
  elseif id == 8 then
    local len = max(80, pA * 2)
    local amp = max(10, pB)
    local cy = 2
    decor.cx, decor.cy, decor.len, decor.amp = 18 + floor(len / 2), cy, len, amp
    for t = 0, len do
      local env = max(3, floor((amp * 4 * t * (len - t)) / (len * len)))
      local a = (phase * 2 + floor((t * 192) / len)) % 64
      local dy = floor((env * SIN64[a + 1]) / 1024)
      local y1, y2 = cy + dy, cy - dy
      cv.putThick(18 + t, y1, 1)
      cv.putThick(18 + t, y2, 1)
      if t > 6 and t < len - 6 and (t % 10) == 0 then
        cv.line(18 + t, y1, 18 + t, y2, 1)
        if (t % 20) == 0 then decor.pts[#decor.pts + 1] = { 18 + t, cy, true } end
      end
    end
  elseif id == 9 then
    local R = max(34, pA)
    local count = max(5, min(9, pB))
    local cx, cy = 7, R + 16
    decor.cx, decor.cy, decor.R = cx, cy, R
    local step = 4
    local startA = (48 - floor(((count - 1) * step) / 2) + ((phase % 4) - 1) + 64) % 64
    for i = 0, count - 1 do
      local a = (startA + i * step) % 64
      local ox = cx + floor((R * COS64[a + 1]) / 1024)
      local oy = cy + floor((R * SIN64[a + 1]) / 1024)
      decor.pts[#decor.pts + 1] = { ox, oy, true }
      for dy = -7, 7 do
        for dx = -7, 7 do
          local d2 = dx * dx + dy * dy
          if d2 <= 49 and not (d2 >= 14 and d2 <= 21 and dx > 0) then
            cv.put(ox + dx, oy + dy)
          end
        end
      end
    end
  elseif id == 10 then
    local R = max(34, pA)
    local rays = max(7, min(13, pB))
    local cx, cy = 7, R + 28
    decor.cx, decor.cy, decor.R = cx, cy, R
    for k = 66, 126 do
      local c, s = cos128(k), sin128(k)
      for dr = 0, 2 do
        cv.put(cx + floor(((R - dr) * c) / 1024), cy + floor(((R - dr) * s) / 1024))
      end
    end
    local spanK = 54
    local k0 = 96 - floor(spanK / 2)
    for i = 0, rays - 1 do
      local k = k0 + floor((i * spanK) / max(1, rays - 1))
      local isLong = (i % 2) == 0
      local rEnd = R + (isLong and 19 or 11)
      local c, s = cos128(k), sin128(k)
      cv.line(
        cx + floor(((R + 2) * c) / 1024), cy + floor(((R + 2) * s) / 1024),
        cx + floor((rEnd * c) / 1024), cy + floor((rEnd * s) / 1024),
        isLong and 1 or 0
      )
      if isLong then
        local jx = cx + floor(((rEnd + 5) * c) / 1024)
        local jy = cy + floor(((rEnd + 5) * s) / 1024)
        cv.diamond(jx, jy, 2, 2, false)
        decor.pts[#decor.pts + 1] = { jx, jy, true }
      end
    end
  end

  return cv.cells, decor
end

function Shapes.Bounds(h)
  local cells = Shapes.Cells(h)
  local x0, y0, x1, y1 = 0, 0, Shapes.CLASP_W, 3
  for i = 1, #cells do
    local c = cells[i]
    if c[1] < x0 then x0 = c[1] end
    if c[2] < y0 then y0 = c[2] end
    if c[1] + 1 > x1 then x1 = c[1] + 1 end
    if c[2] + 1 > y1 then y1 = c[2] + 1 end
  end
  return x0, y0, x1, y1
end

function Shapes.CapacityBits(h, bits)
  local cells = Shapes.Cells(h)
  return #cells * bits
end

local function buildClaspKey(h, pal, bits)
  local key = {}
  local swCount = min(#pal.swatches, 2 ^ bits)
  for c = 0, Shapes.CLASP_W - 1 do
    key[#key + 1] = { c, 0, (c % 2 == 0) and "W" or "D" }
  end
  key[#key + 1] = { 0, 1, "D" }
  key[#key + 1] = { 0, 2, "W" }
  for c = 1, 8 do
    key[#key + 1] = { c, 1, (c - 1) % swCount }
  end
  -- Unique Clasp signature: (9,1)=3, (10,1)=2, (10,2)=1
  key[#key + 1] = { 9, 1, 3 }
  key[#key + 1] = { 10, 1, 2 }
  key[#key + 1] = { 10, 2, 1 }
  local shapeId = type(h.shape) == "number" and h.shape or (Shapes.BY_NAME[h.shape] or 1)
  local hdr = { bits == 3 and 2 or 1 }
  appendAll(hdr, digits4(shapeId, 2))
  appendAll(hdr, digits4(h.paramA or 60, 4))
  appendAll(hdr, digits4(h.paramB or 40, 4))
  appendAll(hdr, digits4((h.phase or 0) % 64, 3))
  appendAll(hdr, digits4((h.seed or 0) % 64, 3))
  for i = 1, #Shapes.CLASP_HDR do
    local cc = Shapes.CLASP_HDR[i]
    key[#key + 1] = { cc[1], cc[2], hdr[i] }
  end
  return key
end

function Shapes.Build(frameBytes, h, pal, fillSeed)
  local bits = min(pal.bits, 3) -- Clasp supports 4c (2b) and 8c (3b)
  local modSym = 2 ^ bits
  local rnd = (fillSeed or 1) % 2147483647
  if rnd == 0 then rnd = 1 end
  local function filler()
    rnd = (rnd * 1103515245 + 12345) % 2147483648
    return floor(rnd / 65536) % modSym
  end
  local totalBits = #frameBytes * 8
  local k = 0
  local function nextSym()
    if k >= totalBits then
      k = k + bits
      return filler()
    end
    local v = 0
    for _ = 1, bits do
      local bit = 0
      if k < totalBits then
        local byteVal = frameBytes:byte(floor(k / 8) + 1)
        local shift = 7 - (k % 8)
        bit = floor(byteVal / (2 ^ shift)) % 2
      end
      v = v * 2 + bit
      k = k + 1
    end
    return v
  end
  local rawCells, decor = Shapes.Cells(h)
  local cells = {}
  for i = 1, #rawCells do
    local c = rawCells[i]
    cells[i] = { c[1], c[2], nextSym() }
  end
  local key = buildClaspKey(h, pal, bits)
  return {
    isShape = true,
    h = h,
    key = key,
    cells = cells,
    decor = decor,
    bits = bits,
    bitsUsed = totalBits,
    bitsCap = k,
  }
end

function Shapes.Beats(singleFrame, layout, bits, beatId)
  bits = min(bits, 3)
  local function hdrFor(j)
    return {
      keystone = "clasp",
      shape = layout.shape,
      paramA = layout.paramA,
      paramB = layout.paramB,
      phase = ((layout.phase or 0) + j * 4) % 64,
      seed = (11 + j * 7) % 64,
    }
  end
  local function cap(j)
    return floor(Shapes.CapacityBits(hdrFor(j), bits) / 8)
  end
  if cap(0) >= #singleFrame then
    return { { h = hdrFor(0), frame = singleFrame } }
  end
  local chunks = {}
  local off = 1
  local j = 0
  while off <= #singleFrame do
    local per = cap(j) - ns.Codec.V1_OVERHEAD - ns.Codec.BEAT_HEADER
    if per < 8 then error("shape too small for a beat") end
    chunks[#chunks + 1] = singleFrame:sub(off, off + per - 1)
    off = off + per
    j = j + 1
    if j > 255 then error("too many beats") end
  end
  local beats = {}
  local id = beatId or 7
  for i = 1, #chunks do
    beats[i] = {
      h = hdrFor(i - 1),
      frame = ns.Codec.BeatFrame(id, i - 1, #chunks, chunks[i]),
    }
  end
  return beats
end
