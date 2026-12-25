-- Rune Halo: the Visual Uplink renderer (Track 8, #43; wire contract in
-- companion/test/fixtures/rune-halo/README.md, ADR-0015 and ADR-0017).
--
-- A Beat is one Twin Halo of 16 Titan-forged 14x14 glyphs (6 inner, 10 outer,
-- counter-rotating) around an 11x8-cell Capstone keystone. The frame bytes live
-- ONLY in the glyphs' stroke cells at 2 bits per cell; the Capstone carries the
-- locator ruler, four calibration swatches and a 26-digit layout header. The
-- companion's JS twin (src/uplink/rune-halo.js) must land on the same cells.
--
-- Ported from the live-verified prototype (origin/prototype/visual-uplink,
-- ForeverAICompanionRuneLab/{Glyphs,Renderer}.lua), keeping only the production
-- layout: Titan glyphs, capstone keystone, Twin Halo (step 10), fizzi4 / rizzik4
-- palettes and the fast timing envelope. The integer maths, the pool/texture
-- choreography and the Opaque Core Gate are intentionally unchanged:
--   * BACKGROUND: feathered glow.tga discs + dual counter-rotating motes;
--   * BORDER:     dark engraved 3x3-cell outlines under every read cell;
--   * OVERLAY:    read cells, alpha exactly 1.0 on integer physical pixels,
--                 visible ONLY during `hold`. During pre/gap/post the runes are
--                 drawn as fading BORDER "ghosts" (no keystone, no OVERLAY).
--
-- WoW Lua 5.1: no goto, no bitwise operators, no `//`, `unpack` not table.unpack.
local ADDON, ns = ...
local ADDON_FOLDER = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"
local L = ns.L

local RuneHalo = {}
ns.RuneHalo = RuneHalo

local floor, min, max, abs, sin, cos, pi = math.floor, math.min, math.max, math.abs, math.sin, math.cos, math.pi
local TAU = pi * 2

local GLOW_TEX = "Interface\\AddOns\\" .. ADDON_FOLDER .. "\\assets\\glow"
RuneHalo.GLOW_TEX = GLOW_TEX

RuneHalo.RUNE_G = 14
RuneHalo.KEY_CORE_W = 11
RuneHalo.RUNE_DARK = { 8, 9, 11 }
local RUNE_G, KEY_CORE_W, RUNE_DARK = RuneHalo.RUNE_G, RuneHalo.KEY_CORE_W, RuneHalo.RUNE_DARK

-- Default centre of the halo, normalized from the top-left of the screen.
RuneHalo.DEFAULT_X = 0.50
RuneHalo.DEFAULT_Y = 0.24

-- Playback envelope in seconds (contract section 3): pre -> (hold, gap)... -> post.
RuneHalo.ENV = {
  preSec = 0.14,
  holdSec = 0.20,
  holdMinFrames = 4,
  gapSec = 0.05,
  postSec = 0.20,
}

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

-- The 12 Titan-forged glyphs, copied verbatim from the prototype.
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

local TITAN_MASKS = {}
for i = 1, #TITAN_RAW do TITAN_MASKS[i] = parseBitmap(TITAN_RAW[i]) end

-- Curated 4c Visual Uplink palettes (ADR-0015, ADR-0021): swatches 1..4 are the
-- 2-bit symbols 0..3; the brightest (4) is the ruler `W`. `glow` tints the
-- BACKGROUND ornaments (never read). Kept in lockstep with src/uplink/rune-halo.js.
RuneHalo.PALETTES = {
  fizzi4 = {
    id = "fizzi4", bits = 2, glow = { 95, 214, 245 },
    swatches = { { 20, 191, 204 }, { 64, 215, 255 }, { 128, 207, 255 }, { 217, 234, 255 } },
  },
  rizzik4 = {
    id = "rizzik4", bits = 2, glow = { 255, 96, 52 },
    swatches = { { 204, 36, 20 }, { 255, 105, 64 }, { 255, 176, 128 }, { 255, 238, 217 } },
  },
  gold4 = {
    id = "gold4", bits = 2, glow = { 248, 188, 58 },
    swatches = { { 196, 118, 16 }, { 245, 176, 36 }, { 255, 214, 118 }, { 255, 244, 204 } },
  },
  verdant4 = {
    id = "verdant4", bits = 2, glow = { 72, 218, 134 },
    swatches = { { 20, 148, 72 }, { 48, 208, 116 }, { 132, 236, 168 }, { 216, 252, 224 } },
  },
  violet4 = {
    id = "violet4", bits = 2, glow = { 182, 108, 245 },
    swatches = { { 126, 44, 188 }, { 178, 96, 238 }, { 212, 162, 255 }, { 242, 222, 255 } },
  },
  storm4 = {
    id = "storm4", bits = 2, glow = { 122, 186, 248 },
    swatches = { { 42, 108, 196 }, { 86, 164, 240 }, { 156, 206, 252 }, { 226, 240, 255 } },
  },
}

-- Capstone header digit cells (26 base-4 digits, in header order).
local CAPSTONE_HDR = {
  { 1, 2 }, { 9, 2 },
  { 0, 3 }, { 1, 3 }, { 5, 3 }, { 9, 3 }, { 10, 3 },
  { 0, 4 }, { 1, 4 }, { 4, 4 }, { 5, 4 }, { 6, 4 }, { 9, 4 }, { 10, 4 },
  { 0, 5 }, { 1, 5 }, { 5, 5 }, { 9, 5 }, { 10, 5 },
  { 1, 6 }, { 2, 6 }, { 8, 6 }, { 9, 6 },
  { 2, 7 }, { 5, 7 }, { 8, 7 },
}

-- Geometry ----------------------------------------------------------------------

local function lumOf(c) return (c[1] + c[2] + c[3]) / 3 end

local function white(pal)
  local best = pal.swatches[1]
  for i = 2, #pal.swatches do
    if lumOf(pal.swatches[i]) > lumOf(best) then best = pal.swatches[i] end
  end
  return best
end

-- RGB of a key-cell value ("W" | "D" | swatch index 0..3).
local function keyRgb(pal, v)
  if v == "W" then return white(pal) end
  if v == "D" then return RUNE_DARK end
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

-- Layout of Beat j (0-based): the ring rotates 3 steps and the glyph run shifts
-- 7 per Beat. Everything else is the one production layout.
local function beatLayout(j)
  return { N = 16, step = 10, R = 44, cx = 5, cy = 4, phase = (2 + 3 * j) % 64, seed = (11 + 7 * j) % 64 }
end
RuneHalo.Layout = beatLayout

-- The 16 glyph slots of a Twin Halo (step 10): inner ring first (counter-
-- rotating), then the outer ring. x/y = the glyph's top-left cell relative to
-- the Capstone origin.
local function slotsOf(h)
  local halfG = floor(RUNE_G / 2)
  local N = h.N
  local out = {}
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
end

-- Cells the Capstone claims (block + 1-cell margin). A glyph cell that lands on
-- a claimed cell is dropped; for this layout that never happens (tested).
local function claimedSet()
  local claimed = {}
  for r = -1, 8 do
    for c = -1, KEY_CORE_W do claimed[c .. "," .. r] = true end
  end
  return claimed
end

-- Slots plus `mask` = the stroke cells that carry data, in read order.
local function cellsOf(h)
  local claimed = claimedSet()
  local slots = slotsOf(h)
  for i = 1, #slots do
    local sl = slots[i]
    local raw = TITAN_MASKS[sl.glyph + 1]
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
RuneHalo.Cells = cellsOf

local function capacityBits(h)
  local slots = cellsOf(h)
  local n = 0
  for i = 1, #slots do n = n + #slots[i].mask * 2 end
  return n
end

-- Bounding box of the halo (Capstone included) in cells, relative to its origin.
-- Returns four values (x0, y0, x1, y1); never pack them with unpack() (Lua 5.1).
local function boundsOf(h)
  local x0, y0, x1, y1 = 0, 0, KEY_CORE_W, 8
  local slots = slotsOf(h)
  for i = 1, #slots do
    local sl = slots[i]
    x0 = min(x0, sl.x)
    y0 = min(y0, sl.y)
    x1 = max(x1, sl.x + RUNE_G)
    y1 = max(y1, sl.y + RUNE_G)
  end
  return x0, y0, x1, y1
end
RuneHalo.Bounds = boundsOf

-- 26 header digits: bitsCode(1)=1 (2 bits), glyphSet(1)=1 (titan), N(2, 0 = 16),
-- step(2), phase(3), seed(3), R(4), cx+512(5), cy+512(5); all MSB-first base 4.
local function packHeader26(h)
  local nCode = h.N == 16 and 0 or h.N
  local out = { 1, 1 }
  appendAll(out, digits4(nCode, 2))
  appendAll(out, digits4(h.step, 2))
  appendAll(out, digits4(h.phase, 3))
  appendAll(out, digits4(h.seed, 3))
  appendAll(out, digits4(h.R, 4))
  appendAll(out, digits4(h.cx + 512, 5))
  appendAll(out, digits4(h.cy + 512, 5))
  return out
end

-- Capstone cells as { col, row, v } (v = "W" | "D" | swatch index), origin = top-left.
local function buildKeystoneCells(h)
  local key = {}
  for c = 0, KEY_CORE_W - 1 do
    key[#key + 1] = { c, 0, (c % 2 == 0) and "W" or "D" }
  end
  key[#key + 1] = { 0, 1, "D" }
  key[#key + 1] = { 0, 2, "W" }
  for c = 1, 8 do
    key[#key + 1] = { c, 1, (c - 1) % 4 }
  end
  key[#key + 1] = { 9, 1, 2 } -- Capstone signature: the decoder identifies the keystone from these
  key[#key + 1] = { 10, 1, 3 }
  key[#key + 1] = { 10, 2, 1 }
  local hdr = packHeader26(h)
  for i = 1, #CAPSTONE_HDR do
    key[#key + 1] = { CAPSTONE_HDR[i][1], CAPSTONE_HDR[i][2], hdr[i] }
  end
  return key
end

-- Public API: sizing and building -------------------------------------------------

local capCache = {}

-- Whole frame bytes Beat j (0-based) can carry at 2 bits per stroke cell.
function RuneHalo:CapacityBytes(j)
  local c = capCache[j]
  if not c then
    c = floor(capacityBits(beatLayout(j)) / 8)
    capCache[j] = c
  end
  return c
end

-- Builds Beat j's cells for `frameBytes` (a Lua string): the Capstone plus every
-- slot's stroke cells with their 2-bit symbols (MSB-first, slot by slot, raster
-- order inside a glyph). Cells past the frame get LCG filler (not part of the
-- contract; the decoder ignores it). `step`, when given, is called once per slot
-- so the caller can spread the work over frames. Palette-independent: colours are
-- resolved at Play. Returns an opaque `built` for Play.
function RuneHalo:BuildBeat(frameBytes, j, step)
  local h = beatLayout(j)
  local modSym = 4
  local rnd = (j + 3) % 2147483647
  if rnd == 0 then rnd = 1 end
  local function filler()
    rnd = (rnd * 1103515245 + 12345) % 2147483648
    return floor(rnd / 65536) % modSym
  end

  local totalBits = #frameBytes * 8
  local k = 0
  local function nextSym()
    if k >= totalBits then
      k = k + 2
      return filler()
    end
    local v = 0
    for _ = 1, 2 do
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

  local slots = cellsOf(h)
  for i = 1, #slots do
    local sl = slots[i]
    local cells = {}
    for n = 1, #sl.mask do
      local m = sl.mask[n]
      cells[n] = { m[1], m[2], nextSym() }
    end
    sl.cells = cells
    sl.mask = nil
    if step then step() end
  end
  return { j = j, h = h, key = buildKeystoneCells(h), slots = slots, bitsUsed = totalBits }
end

-- Screen helpers --------------------------------------------------------------------

local function physicalSize()
  if GetPhysicalScreenSize then
    local w, h = GetPhysicalScreenSize()
    if w and h and w > 0 and h > 0 then return w, h end
  end
  local res = GetCVar and (GetCVar("gxWindowedResolution") or GetCVar("gxFullscreenResolution")) or ""
  local w, h = res:match("(%d+)x(%d+)")
  return tonumber(w) or 1920, tonumber(h) or 1080
end

RuneHalo.MIN_CELL, RuneHalo.MAX_CELL = 2, 4

local function validCell(v)
  return type(v) == "number" and v == floor(v) and v >= RuneHalo.MIN_CELL and v <= RuneHalo.MAX_CELL
end

-- Auto size: 2 physical pixels per cell, 3 on 4K (contract section 2).
function RuneHalo:AutoCellPx()
  local _, h = physicalSize()
  return (h >= 2160) and 3 or 2
end

-- The stored whole-pixel size (ns.db.runeCellPx: 2, 3 or 4), else Auto.
function RuneHalo:CellPx()
  return self:GetSize() or self:AutoCellPx()
end

-- The chosen size as 2 / 3 / 4, or nil for Auto.
function RuneHalo:GetSize()
  local v = ns.db and ns.db.runeCellPx
  if validCell(v) then return v end
  return nil
end

-- Resizes the mover anchor and the drag handle to the current size, measured at scale 1
-- so it does not depend on when DaylightUI applies a mover scale. The Move Mode preview
-- redraws itself at ~30 Hz and picks the size up there; an idle halo is not drawn at all.
-- A burst already playing keeps the size it started with (`playing.cellPx`).
function RuneHalo:ApplySize()
  if not self.root then return end
  local cellPx = self:CellPx()
  if self.duiAnchor then self.duiAnchor:SetSize(self:FootprintSize(self.duiAnchor, cellPx, true)) end
  if self.handle then self.handle:SetSize(self:FootprintSize(self.handle, cellPx, true)) end
end

-- Stores a size (2, 3 or 4; anything else means Auto) and applies it from the next cast.
function RuneHalo:SetSize(v)
  if not ns.db then return end
  ns.db.runeCellPx = validCell(v) and v or nil
  self:ApplySize()
end

-- Auto -> Small (2) -> Normal (3) -> Large (4) -> Auto. Returns the new setting.
function RuneHalo:CycleSize()
  local cur = self:GetSize()
  self:SetSize(cur == nil and 2 or (cur < 4 and cur + 1 or nil))
  return self:GetSize()
end

-- The active persona's palette (via persona.palette, falling back to fizzi4).
function RuneHalo:Palette()
  local persona = ns.Personas and ns.Personas:Current()
  local palId = persona and persona.palette
  if type(palId) == "string" and self.PALETTES[palId] then
    return self.PALETTES[palId]
  end
  return self.PALETTES.fizzi4
end

local function clamp01(v)
  return max(0.05, min(0.95, v))
end

-- SavedVariables: moverX / moverY ---------------------------------------------------

local function validNorm(v)
  return type(v) == "number" and v == v and v >= 0 and v <= 1
end

-- Drops non-numeric or out-of-range saved positions so the defaults apply.
function RuneHalo:MigrateSettings(db)
  db = db or ns.db
  if type(db) ~= "table" then return end
  if db.moverX ~= nil and not validNorm(db.moverX) then db.moverX = nil end
  if db.moverY ~= nil and not validNorm(db.moverY) then db.moverY = nil end
  if db.runeCellPx ~= nil and not validCell(db.runeCellPx) then db.runeCellPx = nil end
end

-- The saved normalized centre of the halo (defaults when unset).
function RuneHalo:GetMoverPos()
  local db = ns.db
  local x = db and validNorm(db.moverX) and db.moverX or self.DEFAULT_X
  local y = db and validNorm(db.moverY) and db.moverY or self.DEFAULT_Y
  return x, y
end

function RuneHalo:StorePos(nx, ny)
  if not ns.db then return end
  ns.db.moverX, ns.db.moverY = nx, ny
end

-- Frames and pools -----------------------------------------------------------------

local function makeFeatheredGlow(root, layer, sublevel)
  local tex = root:CreateTexture(nil, layer, nil, sublevel)
  tex:SetTexture(GLOW_TEX)
  tex:SetBlendMode("ADD")
  tex:Hide()
  return tex
end

local function makeStroke(root)
  local t = root:CreateTexture(nil, "OVERLAY", nil, 6)
  t._haloLayer = "OVERLAY"
  t:Hide()
  return t
end

local function makeOutline(root)
  local t = root:CreateTexture(nil, "BORDER", nil, 2)
  t:Hide()
  return t
end

local function acquire(pool, used, factory)
  used = used + 1
  local tex = pool[used]
  if not tex then
    tex = factory()
    pool[used] = tex
  end
  return tex, used
end

local function hideRest(pool, from, prev)
  for i = from + 1, prev do
    if pool[i] then pool[i]:Hide() end
  end
end

RuneHalo.moveListeners = {}

-- Creates the halo frame, the playback driver and the pools once. The halo is a
-- full-screen, click-through frame on UIParent (so Alt+Z hides it) in TOOLTIP
-- strata; every texture is placed on integer physical pixels relative to it.
function RuneHalo:EnsureFrames()
  if self.root then return end
  local root = CreateFrame("Frame", ADDON_FOLDER .. "RuneHalo", UIParent)
  root:SetFrameStrata("TOOLTIP")
  root:SetFrameLevel(9000)
  root:SetToplevel(true)
  root:EnableMouse(false)
  root:Hide()
  self.root = root
  -- The drivers are deliberately NOT children of UIParent: a frame under a hidden
  -- UIParent (Alt+Z) gets no OnUpdate, and playback must notice that to abort.
  self.driver = CreateFrame("Frame")
  self.previewDriver = CreateFrame("Frame")
  self.strokePool = {}
  self.outlinePool = {}
  self.glowPool = {}
  self.motePool = {}
  self.usedStrokes, self.usedOutlines, self.usedGlows, self.usedMotes = 0, 0, 0, 0
end

-- Sizes the halo frame to the screen and returns physW, physH and the UI-units
-- per physical pixel factor.
function RuneHalo:Attach()
  if not self.root then self:EnsureFrames() end
  local physW, physH = physicalSize()
  local uiH = UIParent:GetHeight()
  if not uiH or uiH <= 0 then uiH = physH end
  local pxToUi = uiH / physH
  local root = self.root
  root:ClearAllPoints()
  root:SetPoint("TOPLEFT", UIParent, "TOPLEFT", 0, 0)
  root:SetSize(physW * pxToUi, uiH)
  self.physW, self.physH, self.pxToUi = physW, physH, pxToUi
  return physW, physH, pxToUi
end

-- Builds the textures in the background so the first Beat doesn't hitch.
local WARM = { strokes = 1550, outlines = 1550, glows = 40, motes = 18 }
local WARM_PER_FRAME = 120

function RuneHalo:Warmup()
  self:EnsureFrames()
  self:InitDaylightMover()
  if self.warmed or self.warming then return end
  self.warming = true
  local root = self.root
  self.warmFrame = self.warmFrame or CreateFrame("Frame")
  self.warmFrame:SetScript("OnUpdate", function()
    local made = 0
    local function grow(pool, target, factory)
      while #pool < target and made < WARM_PER_FRAME do
        pool[#pool + 1] = factory()
        made = made + 1
      end
      return #pool >= target
    end
    local a = grow(self.strokePool, WARM.strokes, function() return makeStroke(root) end)
    local b = grow(self.outlinePool, WARM.outlines, function() return makeOutline(root) end)
    local c = grow(self.glowPool, WARM.glows, function() return makeFeatheredGlow(root, "BACKGROUND", -3) end)
    local d = grow(self.motePool, WARM.motes, function() return makeFeatheredGlow(root, "BACKGROUND", -1) end)
    if a and b and c and d then
      self.warmFrame:SetScript("OnUpdate", nil)
      self.warming = false
      self.warmed = true
    end
  end)
end

-- Origin ----------------------------------------------------------------------------

-- Computes the integer physical-pixel Capstone origin (kx, ky) for layout `h`,
-- clamped so every cell stays on screen. The halo centre comes from, in order:
--   1) the standalone drag handle while it is open;
--   2) the DaylightUI mover anchor when DaylightUI is loaded;
--   3) the saved normalized (moverX, moverY), default (0.50, 0.24).
function RuneHalo:ResolveOrigin(h, cellPx)
  local physW, physH, pxToUi = self:Attach()
  local x0, y0, x1, y1 = boundsOf(h)
  local padPx = (cellPx * 3) + 12
  local root = self.root

  local function frameToPhys(fr)
    if not (fr and fr:IsShown() and fr:GetCenter()) then return nil end
    local cx, cy = fr:GetCenter()
    local scale = (fr:GetEffectiveScale() or 1) / (root:GetEffectiveScale() or 1)
    return floor((cx * scale) / pxToUi + 0.5), floor(physH - (cy * scale) / pxToUi + 0.5)
  end

  local targetCx, targetCy = frameToPhys(self.handle)
  if not targetCx and self.duiAnchor then
    targetCx, targetCy = frameToPhys(self.duiAnchor)
  end
  if not targetCx then
    local nx, ny = self:GetMoverPos()
    targetCx = floor(physW * nx + 0.5)
    targetCy = floor(physH * ny + 0.5)
  end

  local kx = floor(targetCx - h.cx * cellPx + 0.5)
  local ky = floor(targetCy - h.cy * cellPx + 0.5)

  local minKx = padPx - x0 * cellPx
  local maxKx = physW - padPx - x1 * cellPx
  local minKy = padPx - y0 * cellPx
  local maxKy = physH - padPx - y1 * cellPx
  if minKx <= maxKx then kx = max(minKx, min(maxKx, kx)) end
  if minKy <= maxKy then ky = max(minKy, min(maxKy, ky)) end
  return floor(kx), floor(ky)
end

-- Drawing -----------------------------------------------------------------------------

-- Renders one built Beat. With anim == nil (or anim.opaqueHold) the read cells
-- are painted opaque (alpha 1) in OVERLAY on exact physical pixels; otherwise
-- (pre/gap/post) only ornaments animate: the Capstone is hidden and the runes
-- are faded BORDER ghosts, never OVERLAY.
function RuneHalo:DrawBeat(built, pal, opts, anim)
  local physW, physH, pxToUi = self:Attach()
  local cellPx = opts.cellPx
  local kx, ky = opts.kx, opts.ky
  local root = self.root

  local prevStrokes, prevOutlines = self.usedStrokes, self.usedOutlines
  local prevGlows, prevMotes = self.usedGlows, self.usedMotes
  local uS, uO, uG, uM = 0, 0, 0, 0

  local opaqueHold = not anim or anim.opaqueHold
  local alpha = (anim and anim.alpha) or 1
  local drAngle = (anim and anim.drAngle) or 0
  local rScale = (anim and anim.rScale) or 1
  local showKey = opaqueHold
  -- A held Beat does not move: its read cells and outlines (about 1.4k textures each) are
  -- placed on the first hold frame and left alone while the Beat, the origin, the cell size,
  -- the scale and the palette stay the same; only glows and motes animate. Anything that is
  -- not an opaque hold (pre/gap/post) restyles the cells, so it forgets the placement.
  local cs = self.cellSig
  local placed = false
  if opaqueHold then
    placed = cs ~= nil and cs.built == built and cs.kx == kx and cs.ky == ky and cs.cellPx == cellPx
      and cs.pal == pal and cs.pxToUi == pxToUi
    if not placed then
      cs = cs or {}
      cs.built, cs.kx, cs.ky, cs.cellPx, cs.pal, cs.pxToUi = built, kx, ky, cellPx, pal, pxToUi
      self.cellSig = cs
    end
  else
    self.cellSig = nil
  end
  local tNow = (anim and anim.tNow) or (GetTime and GetTime() or 0)

  local function placeRect(tex, px, py, wPx, hPx, r, g, b, a)
    tex:ClearAllPoints()
    tex:SetPoint("TOPLEFT", root, "TOPLEFT", px * pxToUi, -py * pxToUi)
    tex:SetSize(wPx * pxToUi, hPx * pxToUi)
    tex:SetColorTexture(r, g, b, a)
    tex:Show()
  end

  local function strokeTex() return makeStroke(root) end
  local function outlineTex() return makeOutline(root) end
  -- Read cells live in OVERLAY (alpha 1) during holds, and drop to BORDER as
  -- ghosts otherwise, so no OVERLAY cell is ever visible outside a hold.
  local wantLayer, wantSub = "OVERLAY", 6
  if not opaqueHold then wantLayer, wantSub = "BORDER", 3 end
  local function layerStroke(t)
    if t._haloLayer ~= wantLayer then
      t:SetDrawLayer(wantLayer, wantSub)
      t._haloLayer = wantLayer
    end
  end

  local dR, dG, dB = RUNE_DARK[1] / 255, RUNE_DARK[2] / 255, RUNE_DARK[3] / 255
  local gRgb = pal.glow or pal.swatches[2]
  local glR, glG, glB = gRgb[1] / 255, gRgb[2] / 255, gRgb[3] / 255

  local h = built.h
  local cxPx = kx + h.cx * cellPx
  local cyPx = ky + h.cy * cellPx
  local function slotCenterPx(sl, idx)
    local hx = kx + (sl.x + RUNE_G * 0.5) * cellPx
    local hy = ky + (sl.y + RUNE_G * 0.5) * cellPx
    if opaqueHold then return hx, hy end
    local dx = (hx - cxPx) * rScale
    local dy = (hy - cyPx) * rScale
    local ang = (sl.ring == 0) and (-drAngle) or drAngle
    local ca, sa = cos(ang), sin(ang)
    return cxPx + dx * ca - dy * sa,
      cyPx + dx * sa + dy * ca + 2 * sin(tNow * 2.6 + idx * 1.7)
  end

  -- 1. Soft radial glow discs + orbit motes (BACKGROUND, strictly under OVERLAY).
  if alpha > 0.02 then
    local breath = 0.78 + 0.22 * sin(tNow * 3.8)
    for i = 1, #built.slots do
      local sx, sy = slotCenterPx(built.slots[i], i)
      local outerD = RUNE_G * cellPx * 2.85
      local innerD = RUNE_G * cellPx * 1.65
      local g1; g1, uG = acquire(self.glowPool, uG, function() return makeFeatheredGlow(root, "BACKGROUND", -3) end)
      g1:ClearAllPoints()
      g1:SetPoint("TOPLEFT", root, "TOPLEFT", (sx - outerD * 0.5) * pxToUi, -(sy - outerD * 0.5) * pxToUi)
      g1:SetSize(outerD * pxToUi, outerD * pxToUi)
      g1:SetVertexColor(glR, glG, glB, 0.30 * alpha * breath)
      g1:Show()

      local g2; g2, uG = acquire(self.glowPool, uG, function() return makeFeatheredGlow(root, "BACKGROUND", -2) end)
      g2:ClearAllPoints()
      g2:SetPoint("TOPLEFT", root, "TOPLEFT", (sx - innerD * 0.5) * pxToUi, -(sy - innerD * 0.5) * pxToUi)
      g2:SetSize(innerD * pxToUi, innerD * pxToUi)
      g2:SetVertexColor(glR, glG, glB, 0.42 * alpha * breath)
      g2:Show()
    end

    -- Subtle crown aura behind the Capstone so it feels part of the set.
    if showKey then
      local kCx = kx + 5.5 * cellPx
      local kCy = ky + 4 * cellPx
      local kd = 24 * cellPx
      local gk; gk, uG = acquire(self.glowPool, uG, function() return makeFeatheredGlow(root, "BACKGROUND", -3) end)
      gk:ClearAllPoints()
      gk:SetPoint("TOPLEFT", root, "TOPLEFT", (kCx - kd * 0.5) * pxToUi, -(kCy - kd * 0.5) * pxToUi)
      gk:SetSize(kd * pxToUi, kd * pxToUi)
      gk:SetVertexColor(glR, glG, glB, 0.36 * alpha * breath)
      gk:Show()
    end

    -- Dual counter-rotating mote rings (Twin Halo).
    local rInPx = max(16, floor((h.R * 53) / 100)) * cellPx
    local rOutPx = h.R * cellPx
    for m = 1, 18 do
      local isInner = (m <= 8)
      local speed = (isInner and -0.24 or 0.18) + (m % 4) * (isInner and -0.025 or 0.025)
      local th = ((tNow * speed + m * 0.137) % 1) * TAU
      local baseR = isInner and rInPx or rOutPx
      local rr = baseR * (0.93 + 0.14 * (((m * 37) % 10) / 10))
      local mx = cxPx + cos(th) * rr
      local my = cyPx + sin(th) * rr
      local mSize = max(4, cellPx * (isInner and 2.1 or 2.5))
      local mt; mt, uM = acquire(self.motePool, uM, function() return makeFeatheredGlow(root, "BACKGROUND", -1) end)
      mt:ClearAllPoints()
      mt:SetPoint("TOPLEFT", root, "TOPLEFT", (mx - mSize * 0.5) * pxToUi, -(my - mSize * 0.5) * pxToUi)
      mt:SetSize(mSize * pxToUi, mSize * pxToUi)
      local tw = 0.35 + 0.45 * sin(tNow * 4.5 + m)
      mt:SetVertexColor(glR, glG, glB, max(0.08, tw) * alpha)
      mt:Show()
    end
  end

  if placed then
    uS, uO = prevStrokes, prevOutlines -- still in place from the last frame
  else
    -- 2. Capstone: full engraved dark backing behind the lintel and arch pillars
    -- (BORDER), then its opaque cells (OVERLAY, integer pixels, alpha 1).
    if showKey then
      local lintel; lintel, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(lintel, kx - cellPx, ky - cellPx, (KEY_CORE_W + 2) * cellPx, 4 * cellPx, dR, dG, dB, 0.92)
      for i = 1, #built.key do
        local kc = built.key[i]
        if kc[2] >= 2 then
          local ob; ob, uO = acquire(self.outlinePool, uO, outlineTex)
          placeRect(ob, kx + (kc[1] - 1) * cellPx, ky + (kc[2] - 1) * cellPx, 3 * cellPx, 3 * cellPx, dR, dG, dB, 0.84)
        end
      end
      for i = 1, #built.key do
        local kc = built.key[i]
        local rgb = keyRgb(pal, kc[3])
        local t; t, uS = acquire(self.strokePool, uS, strokeTex)
        layerStroke(t)
        placeRect(t, kx + kc[1] * cellPx, ky + kc[2] * cellPx, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, 1)
      end
    end

    -- 3. Rune slots: 1-cell dark engraved outline (BORDER) + stroke cells.
    for i = 1, #built.slots do
      local sl = built.slots[i]
      local sx, sy = slotCenterPx(sl, i)
      local baseX = opaqueHold and (kx + sl.x * cellPx) or (sx - RUNE_G * cellPx * 0.5)
      local baseY = opaqueHold and (ky + sl.y * cellPx) or (sy - RUNE_G * cellPx * 0.5)
      for j = 1, #sl.cells do
        local sc = sl.cells[j]
        local px = baseX + sc[1] * cellPx
        local py = baseY + sc[2] * cellPx
        local ob; ob, uO = acquire(self.outlinePool, uO, outlineTex)
        placeRect(ob, px - cellPx, py - cellPx, 3 * cellPx, 3 * cellPx, dR, dG, dB, 0.82 * alpha)
        local rgb = pal.swatches[sc[3] + 1]
        local st; st, uS = acquire(self.strokePool, uS, strokeTex)
        layerStroke(st)
        placeRect(st, px, py, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, opaqueHold and 1 or alpha)
      end
    end
  end

  hideRest(self.strokePool, uS, prevStrokes)
  hideRest(self.outlinePool, uO, prevOutlines)
  hideRest(self.glowPool, uG, prevGlows)
  hideRest(self.motePool, uM, prevMotes)
  self.usedStrokes, self.usedOutlines, self.usedGlows, self.usedMotes = uS, uO, uG, uM
  root:Show()
end

-- Hides everything the halo drew (read cells included) and clears the counters.
function RuneHalo:HideAll()
  if not self.root then return end
  hideRest(self.strokePool, 0, self.usedStrokes)
  hideRest(self.outlinePool, 0, self.usedOutlines)
  hideRest(self.glowPool, 0, self.usedGlows)
  hideRest(self.motePool, 0, self.usedMotes)
  self.usedStrokes, self.usedOutlines, self.usedGlows, self.usedMotes = 0, 0, 0, 0
  self.cellSig = nil
  self.root:Hide()
end

-- Playback ----------------------------------------------------------------------------

function RuneHalo:IsPlaying()
  return self.playing ~= nil
end

-- Plays `builtList` (from BuildBeat): pre, (hold, gap)... , post. Returns true, or
-- false plus a reason ("playing" | "empty" | "movemode" | "hidden"). opts.onDone(ok,
-- reason) fires exactly once: ok = true after post; false when Stop() aborted it.
function RuneHalo:Play(builtList, opts)
  if self.playing then return false, "playing" end
  if type(builtList) ~= "table" or #builtList == 0 then return false, "empty" end
  if self:IsMoveMode() then return false, "movemode" end
  if not UIParent:IsShown() then return false, "hidden" end
  self:EnsureFrames()
  self.playing = {
    list = builtList,
    pal = self:Palette(),
    cellPx = self:CellPx(),
    onDone = opts and opts.onDone or nil,
    phase = "pre",
    phaseStart = GetTime(),
    beat = 1,
    holdFrames = 0,
    lockedBeat = 0,
    kx = 0, ky = 0,
  }
  self.playing.opts = { cellPx = self.playing.cellPx }
  self.driver:SetScript("OnUpdate", function() self:Tick() end)
  return true
end

-- Ends playback: clears the state first (so onDone may start another Play), then
-- reports once.
function RuneHalo:Finish(ok, reason)
  local p = self.playing
  if not p then return false end
  self.playing = nil
  self.driver:SetScript("OnUpdate", nil)
  self:HideAll()
  if p.onDone then p.onDone(ok, reason) end
  return true
end

-- Aborts playback immediately (read cells vanish); onDone(false, reason).
function RuneHalo:Stop(reason)
  return self:Finish(false, reason or "stopped")
end

function RuneHalo:Tick()
  local p = self.playing
  if not p then return end
  -- Alt+Z hides UIParent (and the halo with it); the driver is not under UIParent
  -- so it still ticks and can abort.
  if not UIParent:IsShown() then
    self:Stop("hidden")
    return
  end
  local env = self.ENV
  local list = p.list
  local n = #list
  local now = GetTime()
  local el = now - p.phaseStart
  local opts = p.opts

  local function snapOriginFor(beatIdx)
    p.kx, p.ky = self:ResolveOrigin(list[beatIdx].h, p.cellPx)
  end
  local function draw(built, anim)
    opts.kx, opts.ky = p.kx, p.ky
    self:DrawBeat(built, p.pal, opts, anim)
  end

  if p.phase == "pre" then
    if el < env.preSec then
      snapOriginFor(1)
      local k = max(0, el) / env.preSec
      local ease = 1 - (1 - k) * (1 - k) * (1 - k)
      draw(list[1], { opaqueHold = false, alpha = ease, drAngle = -0.55 * (1 - ease), rScale = 1 + 0.28 * (1 - ease), tNow = now })
      return
    end
    p.phase, p.phaseStart, p.beat, p.holdFrames = "hold", now, 1, 0
    return self:Tick()
  end

  if p.phase == "gap" then
    if el < env.gapSec then
      local k = max(0, el) / env.gapSec
      local bell = sin(k * pi)
      -- Dissolve the Beat just held, then the next one condenses at its own origin.
      local target = k < 0.5 and list[p.beat - 1] or list[p.beat]
      if k >= 0.5 then snapOriginFor(p.beat) end
      draw(target, { opaqueHold = false, alpha = max(0.18, 1 - 0.82 * bell), drAngle = (k < 0.5 and 0.14 or -0.14) * bell, rScale = 1 + 0.04 * bell, tNow = now })
      return
    end
    p.phase, p.phaseStart, p.holdFrames = "hold", now, 0
    return self:Tick()
  end

  if p.phase == "hold" then
    -- Hold lasts holdSec AND at least holdMinFrames rendered frames, so a slow
    -- frame rate stretches it instead of starving the capture.
    if el < env.holdSec or p.holdFrames < env.holdMinFrames then
      -- Freeze the origin for the whole opaque hold; only re-snap entering a Beat.
      if p.lockedBeat ~= p.beat then
        snapOriginFor(p.beat)
        p.lockedBeat = p.beat
      end
      draw(list[p.beat], { opaqueHold = true, alpha = 1, tNow = now })
      p.holdFrames = p.holdFrames + 1
      return
    end
    if p.beat < n then
      p.phase, p.phaseStart = "gap", now
      p.beat = p.beat + 1
    else
      p.phase, p.phaseStart = "post", now
    end
    return self:Tick()
  end

  -- post
  if el < env.postSec then
    local k = max(0, el) / env.postSec
    local ease = k * k * k
    draw(list[n], { opaqueHold = false, alpha = max(0, 1 - ease), drAngle = 0.45 * ease, rScale = 1 + 0.32 * ease, tNow = now })
    return
  end
  self:Finish(true)
end

-- Move Mode (standalone drag handle + DaylightUI unlock) ------------------------------

-- True while the standalone Move Uplink Runes handle or DaylightUI's unlock mode is
-- active. Playback is refused (and aborted) while it is.
function RuneHalo:IsMoveMode()
  return self.moveMode == true or self.duiUnlocked == true
end

function RuneHalo:IsStandaloneMoving()
  return self.moveMode == true
end

-- fn(on) is called whenever Move Mode turns on or off.
function RuneHalo:OnMoveModeChanged(fn)
  self.moveListeners[#self.moveListeners + 1] = fn
end

-- Reports a Move Mode transition: aborts playback, shows/hides the hold preview,
-- then tells the listeners. Does nothing when the overall state didn't change.
function RuneHalo:NotifyMoveMode()
  local on = self:IsMoveMode()
  if on == (self.moveNotified or false) then return end
  self.moveNotified = on
  if on then
    self:Stop("movemode")
    self:ShowPreview()
  else
    self:HidePreview()
  end
  local ls = self.moveListeners
  for i = 1, #ls do ls[i](on) end
end

-- The preview must look like the halo but never read as one: a real Capstone on
-- screen would be picked up by the capture helper, fail to parse and could fail a
-- pending ask as unreadable. The three signature cells every reader checks
-- ((9,1)=2, (10,1)=3, (10,2)=1) are painted dark instead.
local function breakSignature(built)
  for i = 1, #built.key do
    local k = built.key[i]
    if (k[1] == 9 and k[2] == 1) or (k[1] == 10 and (k[2] == 1 or k[2] == 2)) then k[3] = "D" end
  end
  return built
end

-- A frozen hold of an empty Beat so the player sees exactly where the halo sits.
function RuneHalo:ShowPreview()
  self:EnsureFrames()
  self.previewBuilt = self.previewBuilt or breakSignature(self:BuildBeat("", 0))
  local built = self.previewBuilt
  local opts = { cellPx = self:CellPx() }
  local function draw()
    opts.cellPx = self:CellPx()
    opts.kx, opts.ky = self:ResolveOrigin(built.h, opts.cellPx)
    self:DrawBeat(built, self:Palette(), opts, { opaqueHold = true, alpha = 1, tNow = GetTime() })
  end
  draw()
  local elapsed = 0
  self.previewDriver:SetScript("OnUpdate", function(_, dt)
    elapsed = elapsed + (dt or 0.016)
    if elapsed < 0.033 then return end -- ~30 Hz ambient glow pulse and position follow
    elapsed = 0
    draw()
  end)
end

function RuneHalo:HidePreview()
  if not self.root then return end
  self.previewDriver:SetScript("OnUpdate", nil)
  if not self.playing then self:HideAll() end
end

-- Normalized (0.05..0.95) centre of `frame` on screen, or nil without a centre.
function RuneHalo:ReadNorm(frame)
  local physW, physH, pxToUi = self:Attach()
  local cx, cy = frame:GetCenter()
  if not (cx and cy) then return nil end
  local scale = (frame:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
  local physCx = (cx * scale) / pxToUi
  local physCy = physH - (cy * scale) / pxToUi
  return clamp01(physCx / physW), clamp01(physCy / physH)
end

-- Puts `frame`'s centre at normalized (nx, ny) of the screen.
function RuneHalo:PlaceCenter(frame, nx, ny)
  local physW, physH, pxToUi = self:Attach()
  local scale = (frame:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
  if scale <= 0 then scale = 1 end
  frame:ClearAllPoints()
  frame:SetPoint("CENTER", UIParent, "TOPLEFT", (nx * physW * pxToUi) / scale, -(ny * physH * pxToUi) / scale)
end

-- Where the halo centre is now: the open handle, else the DaylightUI anchor, else saved.
function RuneHalo:CurrentNorm()
  local f = self.handle
  if f and f:IsShown() then
    local nx, ny = self:ReadNorm(f)
    if nx then return nx, ny end
  end
  if self.duiAnchor then
    local nx, ny = self:ReadNorm(self.duiAnchor)
    if nx then return nx, ny end
  end
  return self:GetMoverPos()
end

-- Frame size covering the halo footprint, in UI units of `frame`'s own scale.
-- With `atUnitScale` the frame's own scale (a DaylightUI wheel scale) is ignored, so the
-- result is the size the frame needs once that scale is back at 1.
function RuneHalo:FootprintSize(frame, cellPx, atUnitScale)
  local _, _, pxToUi = self:Attach()
  local x0, y0, x1, y1 = boundsOf(beatLayout(0))
  local wPx = max(120, (x1 - x0 + 4) * cellPx)
  local hPx = max(120, (y1 - y0 + 4) * cellPx)
  local frameScale = frame:GetEffectiveScale() or 1
  if atUnitScale and frame.GetScale then
    local own = frame:GetScale() or 1
    if own > 0 then frameScale = frameScale / own end
  end
  local scale = frameScale / (self.root:GetEffectiveScale() or 1)
  if scale <= 0 then scale = 1 end
  return (wPx * pxToUi) / scale, (hPx * pxToUi) / scale
end

-- Standalone drag handle (Blizzard fallback): invisible but for corner brackets,
-- it only exists while Move Uplink Runes is on.
function RuneHalo:EnsureHandle()
  self:EnsureFrames()
  if self.handle then return self.handle end
  local m = CreateFrame("Frame", ADDON_FOLDER .. "RuneHandle", UIParent)
  m:SetFrameStrata("TOOLTIP")
  m:SetFrameLevel(9002)
  m:SetToplevel(true)
  m:SetMovable(true)
  m:EnableMouse(true)
  m:SetClampedToScreen(true)
  m:RegisterForDrag("LeftButton")
  m:Hide()

  local function cornerBar(pt, w, h)
    local t = m:CreateTexture(nil, "OVERLAY")
    t:SetPoint(pt, m, pt, 0, 0)
    t:SetSize(w, h)
    t:SetColorTexture(0.45, 0.88, 1.0, 0.92)
    return t
  end
  local Len, Th = 22, 2
  cornerBar("TOPLEFT", Len, Th); cornerBar("TOPLEFT", Th, Len)
  cornerBar("TOPRIGHT", Len, Th); cornerBar("TOPRIGHT", Th, Len)
  cornerBar("BOTTOMLEFT", Len, Th); cornerBar("BOTTOMLEFT", Th, Len)
  cornerBar("BOTTOMRIGHT", Len, Th); cornerBar("BOTTOMRIGHT", Th, Len)

  local pill = CreateFrame("Frame", nil, m)
  pill:SetSize(216, 20)
  pill:SetPoint("TOP", m, "BOTTOM", 0, -4)
  local pbg = pill:CreateTexture(nil, "BACKGROUND")
  pbg:SetAllPoints()
  pbg:SetColorTexture(0.05, 0.08, 0.12, 0.92)
  local ptxt = pill:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  ptxt:SetPoint("CENTER", 0, 0)
  ptxt:SetText(L.UPLINK_MOVE_PILL)

  m:SetScript("OnDragStart", function(selfFrame)
    selfFrame._dragging = true
    selfFrame:StartMoving()
  end)
  m:SetScript("OnDragStop", function(selfFrame)
    selfFrame._dragging = false
    selfFrame:StopMovingOrSizing()
    local nx, ny = self:ReadNorm(selfFrame)
    if nx then self:StorePos(nx, ny) end
  end)
  m:SetScript("OnMouseUp", function(_, btn)
    if btn == "RightButton" then self:SetMoveMode(false) end
  end)

  self.handle = m
  return m
end

-- Turns the standalone Move Uplink Runes mode on or off (Blizzard fallback; also
-- usable next to DaylightUI). Right-click on the handle locks it.
function RuneHalo:SetMoveMode(on)
  on = on and true or false
  if on == (self.moveMode == true) then return end
  if on then
    self.moveMode = true
    local m = self:EnsureHandle()
    local cellPx = self:CellPx()
    local nx, ny = self:CurrentNorm()
    m:SetSize(self:FootprintSize(m, cellPx))
    self:PlaceCenter(m, nx, ny)
    m:Show()
  else
    self.moveMode = false
    local m = self.handle
    if m then
      local nx, ny = self:ReadNorm(m)
      m._dragging = false
      m:Hide()
      if nx then
        self:StorePos(nx, ny)
        -- Keep the DaylightUI mover (and its profile) in step with the handle.
        if self.duiAnchor then
          self:PlaceCenter(self.duiAnchor, nx, ny)
          if ns.Theme then ns.Theme:SaveMover("uplink") end
        end
      end
    end
  end
  self:NotifyMoveMode()
end

-- Toggles the standalone Move Mode. Returns the new state, or false and "dui"
-- when DaylightUI's unlock mode is active (move it there instead).
function RuneHalo:ToggleMoveMode()
  if self.duiUnlocked then return false, "dui" end
  self:SetMoveMode(not self.moveMode)
  return self.moveMode == true
end

-- Puts the halo back at (0.50, 0.24): forgets the saved position and resets the
-- DaylightUI mover when there is one.
function RuneHalo:Reset()
  if ns.db then ns.db.moverX, ns.db.moverY = nil, nil end
  local nx, ny = self.DEFAULT_X, self.DEFAULT_Y
  if self.duiAnchor then
    local reset = ns.Theme and ns.Theme:ResetMover("uplink")
    self:PlaceCenter(self.duiAnchor, nx, ny)
    -- No ResetMover in this DaylightUI: save the default position ourselves, or the
    -- old one comes back after a /reload.
    if ns.Theme and not reset then ns.Theme:SaveMover("uplink") end
  end
  if self.handle and self.moveMode then self:PlaceCenter(self.handle, nx, ny) end
  return nx, ny
end

-- DaylightUI mover ---------------------------------------------------------------------

-- Registers an invisible click-through anchor as "Companion Uplink Runes" so it
-- shows up in DaylightUI's unlock mode (/dui unlock). Never calls RegisterPlugin.
function RuneHalo:InitDaylightMover()
  if self.duiAnchor then return true end
  local T = ns.Theme
  if not T then return false end
  if not T.initialized then T:Init() end
  if not T.hasDaylight then return false end
  self:EnsureFrames()
  local _, physH, pxToUi = self:Attach()
  local defaultY = -floor(physH * self.DEFAULT_Y * pxToUi + 0.5)

  local anchor = CreateFrame("Frame", ADDON_FOLDER .. "RuneDuiAnchor", UIParent)
  anchor:SetSize(self:FootprintSize(anchor, self:CellPx()))
  anchor:SetPoint("CENTER", UIParent, "TOP", 0, defaultY)
  anchor:SetFrameStrata("TOOLTIP")
  anchor:SetFrameLevel(8999)
  anchor:EnableMouse(false)
  anchor:Show()
  if not T:RegisterMover(anchor, "uplink", "Companion Uplink Runes", { "CENTER", UIParent, "TOP", 0, defaultY }) then
    anchor:Hide()
    return false
  end
  self.duiAnchor = anchor
  T:OnUnlockChanged(function(unlocked) self:HandleUnlock(unlocked) end, ADDON_FOLDER)
  if T:IsUnlocked() then self:HandleUnlock(true) end
  return true
end

-- DaylightUI unlock mode entered/left.
function RuneHalo:HandleUnlock(unlocked)
  unlocked = unlocked and true or false
  if unlocked == (self.duiUnlocked == true) then return end
  local anchor = self.duiAnchor
  self.duiUnlocked = unlocked
  if unlocked then
    -- DaylightUI owns positioning now: drop the standalone handle without flapping Move Mode.
    if self.moveMode then
      self.moveMode = false
      if self.handle then
        self.handle._dragging = false
        self.handle:Hide()
      end
    end
    if anchor then anchor:SetSize(self:FootprintSize(anchor, self:CellPx())) end
  elseif anchor then
    -- Keep the Opaque Core Gate exact: a wheel scale becomes the nearest whole-pixel
    -- size, then the mover goes back to exactly 1.0.
    local scale = anchor.GetScale and anchor:GetScale() or 1
    if abs(scale - 1) > 0.01 then
      local cur = self:CellPx()
      local step = floor(cur * scale + 0.5)
      step = max(self.MIN_CELL, min(self.MAX_CELL, step))
      -- Auto stays Auto unless the wheel really moved the size.
      if ns.db and (step ~= cur or self:GetSize() ~= nil) then ns.db.runeCellPx = step end
      ns.Theme:SetMoverScale("uplink", 1)
      self:ApplySize()
    end
    local nx, ny = self:ReadNorm(anchor)
    if nx then self:StorePos(nx, ny) end
  end
  self:NotifyMoveMode()
end

-- Setup -------------------------------------------------------------------------------

-- Called once SavedVariables are loaded: heals bad saved positions and hooks
-- PLAYER_LOGIN to register the DaylightUI mover once its API is ready.
function RuneHalo:Init()
  self:MigrateSettings()
  if self.loginHook then return end
  local ev = CreateFrame("Frame")
  ev:RegisterEvent("PLAYER_LOGIN")
  ev:SetScript("OnEvent", function()
    pcall(self.InitDaylightMover, self)
  end)
  self.loginHook = ev
end
