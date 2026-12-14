-- Lore glyph sets (Titan-forged & Tinker schematics), keystone layouts
-- (A: Capstone rune, B: Studded core + curved band, C: 21x3 baseline bar),
-- palettes, and deterministic rune constellation encoder.
-- Mirrors companion/prototype/visual-uplink/uplink-proto.js cell-for-cell.
local _, ns = ...

local Glyphs = {}
ns.Glyphs = Glyphs

local floor, min, max = math.floor, math.min, math.max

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
  local out = {}
  for i = 0, h.N - 1 do
    local a
    if step == 0 then
      a = (h.phase + floor((i * 64 + floor(h.N / 2)) / h.N)) % 64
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
  local full = (step == 0) or (step * layout.N >= 60)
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
