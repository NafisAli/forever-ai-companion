-- Shared drawing helpers, colour/curve math, texture pool (Canvas), and common
-- visual primitives (bar/pips, answer burst, plate, sparks, smoke, column spacing)
-- for the in-game Effort picker and pluggable Effort Looks (ADR-0022).
local ADDON, ns = ...
local ADDON_FOLDER = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"

local floor, max, min, sqrt = math.floor, math.max, math.min, math.sqrt
local sin, cos, pi = math.sin, math.cos, math.pi
local TAU = pi * 2

local ED = {}
ns.EffortDraw = ED

ED.TAU = TAU
ED.ASSET_ROOT = "Interface\\AddOns\\" .. ADDON_FOLDER .. "\\assets\\effort\\"

-- ---- Colours and curves (fx) -----------------------------------------------

local fx = {}
ED.fx = fx

function fx.clamp(v, a, b)
  a, b = a or 0, b or 1
  if v < a then return a elseif v > b then return b end
  return v
end

function fx.lerp(a, b, u)
  return a + (b - a) * u
end

function fx.ease(u)
  return 1 - (1 - u) ^ 3
end

function fx.round(v)
  return floor(v + 0.5)
end

function fx.hash(n)
  local v = sin(n * 127.1 + 3.7) * 43758.5453
  return v - floor(v)
end

-- Smooth unrest between -1 and 1.
function fx.jit(t, k)
  return 0.5 * sin(t * 3.1 + k * 1.7)
    + 0.32 * sin(t * 5.3 + k * 4.1)
    + 0.18 * sin(t * 8.9 + k * 2.9)
end

-- Uneven light: 1, with dips that grow with strain, about once a second.
function fx.flick(t, s, k)
  k = k or 0
  return 1 - s * 0.62 * fx.clamp(sin(t * 5.2 + k) * sin(t * 2.1 + k * 1.7) * 1.5 - 0.2)
end

-- Reads a piecewise-linear keyframe list `{ { u0, v0 }, ... }` at u in [0, 1].
function fx.keys(u, list)
  for i = 2, #list do
    local b = list[i]
    if u <= b[1] then
      local a = list[i - 1]
      local span = b[1] - a[1]
      if span <= 0 then return b[2] end
      return a[2] + (b[2] - a[2]) * (u - a[1]) / span
    end
  end
  return list[#list][2]
end

-- CSS cubic-bezier solver.
function fx.bez(x1, y1, x2, y2, x)
  if x <= 0 then return 0 elseif x >= 1 then return 1 end
  local lo, hi, t = 0, 1, x
  for _ = 1, 16 do
    t = (lo + hi) / 2
    if 3 * (1 - t) ^ 2 * t * x1 + 3 * (1 - t) * t ^ 2 * x2 + t ^ 3 < x then
      lo = t
    else
      hi = t
    end
  end
  return 3 * (1 - t) ^ 2 * t * y1 + 3 * (1 - t) * t ^ 2 * y2 + t ^ 3
end

local HEX = {}
local function hex(s)
  if type(s) == "table" then return s end
  local c = HEX[s]
  if not c then
    c = {
      (tonumber(s:sub(2, 3), 16) or 255) / 255,
      (tonumber(s:sub(4, 5), 16) or 255) / 255,
      (tonumber(s:sub(6, 7), 16) or 255) / 255,
    }
    HEX[s] = c
  end
  return c
end
fx.hex = hex

local WHITE, BLACK = hex("#ffffff"), hex("#000000")
fx.WHITE, fx.BLACK = WHITE, BLACK

local MIX = {}
-- Quantised colour blend (40 steps) so repeated per-frame calls allocate nothing.
function fx.mix(a, b, t)
  local q = floor(fx.clamp(t) * 40 + 0.5)
  local x = MIX[a]
  if not x then x = {}; MIX[a] = x end
  local y = x[b]
  if not y then y = {}; x[b] = y end
  local c = y[q]
  if not c then
    local ca, cb, u = hex(a), hex(b), q / 40
    c = { ca[1] + (cb[1] - ca[1]) * u, ca[2] + (cb[2] - ca[2]) * u, ca[3] + (cb[3] - ca[3]) * u }
    y[q] = c
  end
  return c
end

local GREY = {}
function fx.grey(v)
  local q = floor(fx.clamp(v) * 100 + 0.5)
  local c = GREY[q]
  if not c then
    c = { q / 100, q / 100, q / 100 }
    GREY[q] = c
  end
  return c
end

-- Strain colour shift: HX in [0, 1] turns blue light fel green (kind "v") or
-- gold light red (kind "r").
local HX, VK, VXC = 0, "v", { v = {}, r = {} }
function fx.strain(h, kind)
  HX = h or 0
  if kind then VK = kind end
end

function fx.vx(c)
  if type(c) == "string" then c = hex(c) end
  if HX <= 0 then return c end
  local q = floor(HX * 40 + 0.5)
  local bucket = VXC[VK]
  if not bucket then bucket = {}; VXC[VK] = bucket end
  local m = bucket[c]
  if not m then m = {}; bucket[c] = m end
  local o = m[q]
  if o then return o end
  local r, g, b, h, L, cl = c[1], c[2], c[3], q / 40, fx.lerp, fx.clamp
  if VK == "v" then
    if b < r or b < 60 / 255 then
      o = c
    else
      o = {
        L(r, r * 0.35 + b * 0.34, h),
        L(g, g * 0.4 + b * 0.52, min(1, h * 1.3)),
        L(b, b * 0.1 + min(r, g) * 0.4, min(1, h * 1.15)),
      }
    end
  elseif r < b then
    o = c
  else
    o = { r, L(g, g * 0.42, h), L(b, b * 0.4, h) }
  end
  o[1], o[2], o[3] = cl(o[1]), cl(o[2]), cl(o[3])
  m[q] = o
  return o
end

-- ---- Mood, power, strain, and warning colours ------------------------------

local ctxN, ctxD, ctxL = 0, nil, 0

-- Updates the active level context so looks can call ED.Mood(i) without
-- repeating (n, d) on every call.
function ED.SetContext(n, d, L)
  ctxN = tonumber(n) or 0
  ctxD = tonumber(d) or nil
  ctxL = tonumber(L) or 0
end

local moodCache = {}

-- Power `p` (1 at default, less below it) and strain `s` (0 up to default or
-- when default is unknown, rising to 1 at the top level above default).
function ED.Mood(l, n, d)
  l = l ~= nil and l or ctxL
  n = n ~= nil and n or ctxN
  if n <= 0 then return { p = 1, s = 0, k = "auto" } end
  if d == nil and l == l then d = ctxD end
  local key = tostring(n) .. ":" .. tostring(d or "?") .. ":" .. tostring(l)
  local m = moodCache[key]
  if m then return m end
  if l < 1 then
    m = { p = 1, s = 0, k = "auto" }
  elseif not d then
    m = { p = 0.45 + 0.3 * (n > 1 and (l - 1) / (n - 1) or 1), s = 0, k = "low" }
  elseif l < d then
    m = { p = 0.35 + 0.4 * l / d, s = 0, k = "low" }
  elseif l == d then
    m = { p = 1, s = 0, k = "prime" }
  else
    local a, b = l - d, n - d
    m = { p = 1, s = b == 1 and 0.8 or 0.35 + 0.65 * (a - 1) / (b - 1), k = "over" }
  end
  moodCache[key] = m
  return m
end

function ED.Past(i, d)
  if d == nil then d = ctxD end
  return d ~= nil and i > d
end

-- Strain of part `i` while level `L` is picked: pushing further heats everything
-- past the default.
function ED.Hot(i, L, n, d)
  L = L ~= nil and L or ctxL
  n = n ~= nil and n or ctxN
  if d == nil then d = ctxD end
  if i > L or not ED.Past(i, d) then return 0 end
  if i == L then return ED.Mood(L, n, d).s end
  return 0.9 * (0.6 * ED.Mood(i, n, d).s + 0.4 * ED.Mood(L, n, d).s)
end

-- How a strained part moves: 1 occasional hiccup, 2 often, 3 never settles.
-- Thinking pushes it one step worse.
function ED.Worse(s, think)
  if s <= 0 then return 0 end
  return min(3, (s < 0.5 and 1 or s < 0.9 and 2 or 3) + (think and 1 or 0))
end

-- Accent colour for strained words: gold up to default, orange to red past it.
function ED.Warn(s)
  if s > 0 then
    return fx.mix("#ffa03c", "#ff6040", max(0, (s - 0.35) / 0.65))
  end
  return fx.hex("#ffd75e")
end

-- ---- Column spacing (shared by Rune circle, World-soul, etc.) --------------

ED.GAP = { [5] = 64, [4] = 76, [3] = 96 }

function ED.ColX(i, n, center)
  local gap = ED.GAP[n] or (n > 0 and floor(310 / n) or 64)
  return (center or 162) + (i - 1 - (n - 1) / 2) * gap
end

-- ---- Texture registry & game-texture availability probe --------------------

local Tex = {}
ED.Tex = Tex

local WHITE_TEX = (ns.Theme and ns.Theme.WHITE) or "Interface\\Buttons\\WHITE8X8"
local REG = {
  white = { WHITE_TEX, 0, 1, 0, 1 },
  grad  = { WHITE_TEX, 0, 1, 0, 1 },
  glow  = { ED.ASSET_ROOT .. "glow.tga", 0, 1, 0, 1 },
  dot   = { ED.ASSET_ROOT .. "dot.tga", 0, 1, 0, 1 },
}
local HALF = {}
local GREY_CACHE = {}

function Tex.AssetPath(file)
  return ED.ASSET_ROOT .. tostring(file or "")
end

-- Registers one or many texture entries:
--   key = { path, l, r, t, b }  or  key = path (defaults to 0, 1, 0, 1)
function Tex.Register(entries)
  if type(entries) ~= "table" then return end
  for key, val in pairs(entries) do
    if type(val) == "string" then
      REG[key] = { val, 0, 1, 0, 1 }
    elseif type(val) == "table" and type(val[1]) == "string" then
      REG[key] = { val[1], val[2] or 0, val[3] or 1, val[4] or 0, val[5] or 1 }
    end
    GREY_CACHE[key .. "~"] = nil
  end
end

-- Registers a half-resolution swap used when drawn under 64 physical pixels
-- (e.g. Gear registers "spokes" -> "spokes_s").
function Tex.RegisterHalf(key, smallKey)
  if type(key) == "string" and type(smallKey) == "string" then
    HALF[key] = smallKey
    HALF[key .. "~"] = smallKey .. "~"
  end
end

function Tex.Get(key)
  local info = REG[key]
  if info then return info end
  if type(key) == "string" and key:sub(-1) == "~" then
    local g = GREY_CACHE[key]
    if g then return g end
    local base = REG[key:sub(1, -2)]
    if base then
      g = { base[1], base[2], base[3], base[4], base[5], grey = true }
      GREY_CACHE[key] = g
      return g
    end
  end
  return REG.white
end
Tex.get = Tex.Get

local probeFrame, probeTex, probeCanUseFileId
local pathCheckCache = {}

function Tex.ClearProbeCache()
  for k in pairs(pathCheckCache) do pathCheckCache[k] = nil end
  probeCanUseFileId = nil
end

local function ensureProbe()
  if not probeFrame and CreateFrame and UIParent then
    probeFrame = CreateFrame("Frame", nil, UIParent)
    probeFrame:Hide()
    probeTex = probeFrame:CreateTexture(nil, "BACKGROUND")
  end
  if probeCanUseFileId == nil then
    if probeTex and type(probeTex.SetTexture) == "function" and type(probeTex.GetTextureFileID) == "function" then
      probeTex:SetTexture(nil)
      probeTex:SetTexture(WHITE_TEX)
      local fid = probeTex:GetTextureFileID()
      probeCanUseFileId = (fid ~= nil and fid ~= 0)
    else
      probeCanUseFileId = false
    end
  end
end

-- Checks whether a WoW game texture path exists on this client using
-- SetTexture + GetTextureFileID (falling back to GetFileIDFromPath when
-- GetTextureFileID is absent or unimplemented in a headless test harness).
function Tex.GamePathExists(path)
  if type(path) ~= "string" or path == "" then return false end
  -- Looked up before anything that allocates: this is asked about every frame.
  if pathCheckCache[path] ~= nil then return pathCheckCache[path] end
  -- Addon-bundled files live under Interface\AddOns\ and are not game textures.
  if path:lower():find("^interface\\addons\\") then
    pathCheckCache[path] = true
    return true
  end

  ensureProbe()
  local ok = true
  if probeCanUseFileId and probeTex then
    probeTex:SetTexture(nil)
    probeTex:SetTexture(path)
    local fid = probeTex:GetTextureFileID()
    ok = (fid ~= nil and fid ~= 0)
  elseif type(GetFileIDFromPath) == "function" then
    local callOk, fid = pcall(GetFileIDFromPath, path)
    ok = (callOk and fid ~= nil and fid ~= 0)
  end
  pathCheckCache[path] = ok
  return ok
end

-- Returns true if every listed texture key or path exists on this client.
function Tex.AllAvailable(keysOrPaths)
  if type(keysOrPaths) ~= "table" or #keysOrPaths == 0 then return true end
  for _, item in ipairs(keysOrPaths) do
    local path = item
    if type(item) == "string" and REG[item] then
      path = REG[item][1]
    end
    if not Tex.GamePathExists(path) then
      return false
    end
  end
  return true
end

-- ---- Canvas (texture pool, masks, rotation, lines, gradients) --------------

local LAYERS = { "BACKGROUND", "BORDER", "ARTWORK", "OVERLAY" }
local Canvas = {}
Canvas.__index = Canvas

function ED.NewCanvas(parent, w, h, clip)
  local root = CreateFrame("Frame", nil, parent)
  root:SetSize(w, h)
  if clip and root.SetClipsChildren then root:SetClipsChildren(true) end
  local c = setmetatable({
    root = root,
    w = w,
    h = h,
    frames = {},
    pools = {},
    list = {},
    masks = {},
    px = {},
    py = {},
    nx = {},
    ny = {},
    brk = {},
    np = 0,
    count = 0,
    dots = 1,
  }, Canvas)
  return c
end

function Canvas:frame(k)
  local f = self.frames[k]
  if not f then
    f = CreateFrame("Frame", nil, self.root)
    f:SetAllPoints(self.root)
    f:SetFrameLevel((self.root:GetFrameLevel() or 1) + 1 + k)
    if f.EnableMouse then f:EnableMouse(false) end
    self.frames[k] = f
  end
  return f
end

local function pickHalf(self, key, w)
  local s = HALF[key]
  return (s and w * self.dots < 64) and s or key
end

function Canvas:measure()
  local _, h = 0, 1080
  if GetPhysicalScreenSize then _, h = GetPhysicalScreenSize() end
  local eff = (self.root.GetEffectiveScale and self.root:GetEffectiveScale()) or 1
  if eff <= 0 then eff = 1 end
  self.dots = eff * (h or 1080) / 768
end

local function loadTex(t, key)
  local i = Tex.Get(key)
  t:SetTexture(i[1])
  if t.SetTexCoord then t:SetTexCoord(i[2], i[3], i[4], i[5]) end
  if t.SetDesaturated then t:SetDesaturated(i.grey and true or false) end
end

function Canvas:make(slot, key, mask)
  local k = floor(slot / 60)
  local s = slot - k * 60
  local f = self:frame(k)
  local t = f:CreateTexture(nil, LAYERS[floor(s / 15) + 1], nil, s % 15 - 7)
  t._key = key
  loadTex(t, key)
  if t.SetSnapToPixelGrid then
    t:SetSnapToPixelGrid(false)
    if t.SetTexelSnappingBias then t:SetTexelSnappingBias(0) end
  end
  if mask then
    local m = self.masks[mask]
    if m and t.AddMaskTexture and f.CreateMaskTexture then
      if not m.by[k] then
        m.by[k] = f:CreateMaskTexture()
        m.dirty = true
      end
      if m.by[k] then t:AddMaskTexture(m.by[k]) end
    end
  end
  return t
end

function Canvas:mask(name, key, x, y, w, h)
  local m = self.masks[name]
  if not m then m = { by = {} }; self.masks[name] = m end
  if m.dirty or m.key ~= key or m.x ~= x or m.y ~= y or m.w ~= w or m.h ~= h then
    local file = Tex.Get(key)[1]
    for _, t in pairs(m.by) do
      if m.dirty or m.key ~= key then
        t:SetTexture(file, "CLAMPTOBLACKADDITIVE", "CLAMPTOBLACKADDITIVE")
      end
      t:SetSize(w, h)
      t:ClearAllPoints()
      t:SetPoint("CENTER", self.root, "TOPLEFT", x, -y)
    end
    m.key, m.x, m.y, m.w, m.h, m.dirty = key, x, y, w, h, false
  end
end

function Canvas:fixMasks()
  for name, m in pairs(self.masks) do
    if m.dirty and m.key then
      local k, x, y, w, h = m.key, m.x, m.y, m.w, m.h
      self:mask(name, k, x, y, w, h)
    end
  end
end

function Canvas:get(slot, key, mask)
  local a = self.pools[slot]
  if not a then a = {}; self.pools[slot] = a end
  local b = a[key]
  if not b then b = {}; a[key] = b end
  local p = b[mask or 0]
  if not p then
    p = { n = 0, shown = 0 }
    b[mask or 0] = p
    self.list[#self.list + 1] = p
  end
  local n = p.n + 1
  p.n = n
  local t = p[n]
  if not t then
    t = self:make(slot, key, mask)
    p[n] = t
    if n > p.shown then p.shown = n end
  elseif n > p.shown then
    t:Show()
    p.shown = n
  end
  return t
end

function Canvas:done()
  local total = 0
  for i = 1, #self.list do
    local p = self.list[i]
    for j = p.n + 1, p.shown do p[j]:Hide() end
    p.shown = p.n
    total = total + p.n
    p.n = 0
  end
  self.count = total
  self:fixMasks()
  return total
end

-- Hides all pooled textures immediately (used when switching look or clearing).
function Canvas:clear()
  for i = 1, #self.list do
    local p = self.list[i]
    for j = 1, p.shown do p[j]:Hide() end
    p.shown = 0
    p.n = 0
  end
  self.count = 0
  self.tf = nil
end

local function paint(t, c, a, add)
  if a > 1 then a = 1 end
  if t._c ~= c or t._a ~= a then
    if t.SetVertexColor then t:SetVertexColor(c[1], c[2], c[3], a) end
    t._c, t._a = c, a
  end
  if t._add ~= add then
    if t.SetBlendMode then t:SetBlendMode(add and "ADD" or "BLEND") end
    t._add = add
  end
end

local function place(self, t, x, y, w, h)
  if t._w ~= w or t._h ~= h then
    t:SetSize(w, h)
    t._w, t._h = w, h
  end
  if t._x ~= x or t._y ~= y then
    t:ClearAllPoints()
    t:SetPoint("CENTER", self.root, "TOPLEFT", x, -y)
    t._x, t._y = x, y
  end
end

-- Writes the four corner offsets, only when they differ from what the texture has.
local function offsets(t, ax, ay, bx, by, cx, cy, dx, dy)
  local o = t._o
  if not o then o = {}; t._o = o end
  if t._v and o[1] == ax and o[2] == ay and o[3] == bx and o[4] == by
    and o[5] == cx and o[6] == cy and o[7] == dx and o[8] == dy then
    return
  end
  o[1], o[2], o[3], o[4], o[5], o[6], o[7], o[8] = ax, ay, bx, by, cx, cy, dx, dy
  t:SetVertexOffset(1, ax, ay)
  t:SetVertexOffset(2, bx, by)
  t:SetVertexOffset(3, cx, cy)
  t:SetVertexOffset(4, dx, dy)
  t._v = true
end

local function flat(t)
  if t._v and t.SetVertexOffset then
    for v = 1, 4 do t:SetVertexOffset(v, 0, 0) end
    t._v = nil
  end
end

local function corners(self, t, x, y, ux, uy, vx_, vy_)
  local tf = self.tf
  if tf then
    local dx, dy, cs, sn = x - tf.x, y - tf.y, tf.cs, tf.sn
    x, y = tf.x + dx * cs - dy * sn, tf.y + dx * sn + dy * cs
    ux, uy = ux * cs - uy * sn, ux * sn + uy * cs
    vx_, vy_ = vx_ * cs - vy_ * sn, vx_ * sn + vy_ * cs
  end
  local hw, hh = max(0.05, sqrt(ux * ux + uy * uy)), max(0.05, sqrt(vx_ * vx_ + vy_ * vy_))
  place(self, t, x, y, 2 * hw, 2 * hh)
  if not t.SetVertexOffset then return end
  offsets(t, -ux - vx_ + hw, uy + vy_ - hh, -ux + vx_ + hw, uy - vy_ + hh,
    ux - vx_ - hw, -uy + vy_ - hh, ux + vx_ - hw, -uy - vy_ + hh)
end

function Canvas:tilt(rot, k, x, y)
  if not rot then self.tf = nil return end
  local tf = self.spareTilt or {} -- one table per canvas: a strained look tilts every frame
  self.spareTilt = tf
  tf.cs, tf.sn, tf.x, tf.y = cos(rot) * k, sin(rot) * k, x, y
  self.tf = tf
end

function Canvas:put(slot, key, x, y, w, h, a, c, add, rot, mask)
  if not (a and a > 0.004) or not (w and w > 0) or not (h and h > 0) then return end
  local t = self:get(slot, pickHalf(self, key, w), mask)
  paint(t, c or WHITE, a, add and true or false)
  rot = rot or 0
  if rot ~= 0 or self.tf then
    local cs, sn = cos(rot), sin(rot)
    corners(self, t, x, y, w / 2 * cs, w / 2 * sn, -h / 2 * sn, h / 2 * cs)
  else
    flat(t)
    place(self, t, x, y, w, h)
  end
  return t
end

function Canvas:affine(slot, key, x, y, ux, uy, wx, wy, a, c, add)
  if not (a and a > 0.004) then return end
  local t = self:get(slot, pickHalf(self, key, 2 * sqrt(ux * ux + uy * uy)))
  paint(t, c or WHITE, a, add and true or false)
  corners(self, t, x, y, ux, uy, wx, wy)
end

function Canvas:bright(slot, key, x, y, w, h, a, c, br, rot, mask)
  self:put(slot, key, x, y, w, h, a, c, false, rot, mask)
  if br > 1 then
    self:put(slot + 1, key, x, y, w, h, a * (br - 1), c, true, rot, mask)
  end
end

function Canvas:floor(slot, key, x, y, w, h, rot, a, c, add)
  if not (a and a > 0.004) or not (w and w > 0) then return end
  local t, sq, cs, sn = self:get(slot, key), h / w, cos(rot), sin(rot)
  paint(t, c or WHITE, a, add and true or false)
  corners(self, t, x, y, w / 2 * cs, w / 2 * sn * sq, -w / 2 * sn, w / 2 * cs * sq)
end

function Canvas:glow(slot, x, y, rx, ry, c, a, dark, mask)
  if not (rx and rx > 0) or not (ry and ry > 0) then return end
  if not dark then c = fx.vx(c) end
  self:put(slot, "glow", x, y, rx * 2, ry * 2, a, type(c) == "string" and hex(c) or c, not dark, 0, mask)
end

local OFF = { { -1, -1 }, { 1, -1 }, { -1, 1 }, { 1, 1 } }
function Canvas:fine(slot, key, x, y, w, h, c)
  local q = 0.25 / (self.dots > 0 and self.dots or 1)
  for k = 1, 4 do
    self:put(slot + k - 1, key, x + OFF[k][1] * q, y + OFF[k][2] * q, w, h, 1 / k, c)
  end
end

function Canvas:rect(slot, x, y, w, h, c, a, add)
  self:put(slot, "white", x + w / 2, y + h / 2, w, h, a or 1, type(c) == "string" and hex(c) or c, add)
end

function Canvas:grad(slot, x, y, w, h, way, c1, a1, c2, a2)
  local t = self:get(slot, "grad")
  if t._add ~= false then
    if t.SetBlendMode then t:SetBlendMode("BLEND") end
    t._add = false
  end
  flat(t)
  place(self, t, x + w / 2, y + h / 2, w, h)
  if t._g1 ~= c1 or t._g2 ~= c2 or t._a1 ~= a1 or t._a2 ~= a2 or t._way ~= way then
    local p, q, pa, qa = hex(c1), hex(c2), a1, a2
    if way == "V" then p, q, pa, qa = q, p, qa, pa end
    local name = way == "V" and "VERTICAL" or "HORIZONTAL"
    if CreateColor and t.SetGradient then
      t:SetGradient(name, CreateColor(p[1], p[2], p[3], pa), CreateColor(q[1], q[2], q[3], qa))
    elseif t.SetGradientAlpha then
      t:SetGradientAlpha(name, p[1], p[2], p[3], pa, q[1], q[2], q[3], qa)
    elseif t.SetVertexColor then
      local mid = hex(c1)
      t:SetVertexColor(mid[1], mid[2], mid[3], a1 or 1)
    end
    t._g1, t._g2, t._a1, t._a2, t._way = c1, c2, a1, a2, way
  end
end

function Canvas:quad(slot, key, x1, y1, x2, y2, x3, y3, x4, y4, a, c, add)
  if not (a and a > 0.004) then return end
  local t = self:get(slot, key)
  if not t.SetVertexOffset then return end
  paint(t, c or WHITE, a, add and true or false)
  local tf = self.tf
  if tf then
    local cs, sn, ox, oy = tf.cs, tf.sn, tf.x, tf.y
    x1, y1 = ox + (x1 - ox) * cs - (y1 - oy) * sn, oy + (x1 - ox) * sn + (y1 - oy) * cs
    x2, y2 = ox + (x2 - ox) * cs - (y2 - oy) * sn, oy + (x2 - ox) * sn + (y2 - oy) * cs
    x3, y3 = ox + (x3 - ox) * cs - (y3 - oy) * sn, oy + (x3 - ox) * sn + (y3 - oy) * cs
    x4, y4 = ox + (x4 - ox) * cs - (y4 - oy) * sn, oy + (x4 - ox) * sn + (y4 - oy) * cs
  end
  local x, y = (x1 + x2 + x3 + x4) / 4, (y1 + y2 + y3 + y4) / 4
  place(self, t, x, y, 2, 2)
  offsets(t, x1 - x + 1, -(y1 - y) - 1, x4 - x + 1, -(y4 - y) + 1,
    x2 - x - 1, -(y2 - y) - 1, x3 - x - 1, -(y3 - y) + 1)
  return t
end

function Canvas:line()
  self.np = 0
  self.fresh = true
end

function Canvas:pt(x, y)
  local n = self.np + 1
  self.np = n
  self.px[n], self.py[n], self.brk[n] = x, y, false
  self.fresh = true
end

function Canvas:cut()
  if self.np > 0 then self.brk[self.np] = true end
end

function Canvas:stroke(slot, w, c, a, add, key)
  local n, X, Y, NX, NY, B = self.np, self.px, self.py, self.nx, self.ny, self.brk
  if n < 2 then return end
  if self.fresh then
    for i = 1, n do
      local i0 = (i > 1 and not B[i - 1]) and i - 1 or i
      local i1 = (i < n and not B[i]) and i + 1 or i
      local dx, dy = X[i1] - X[i0], Y[i1] - Y[i0]
      local l = sqrt(dx * dx + dy * dy)
      if l < 0.001 then l = 1 end
      NX[i], NY[i] = -dy / l, dx / l
    end
    self.fresh = false
  end
  local h = w / 2
  if type(c) == "string" then c = hex(c) end
  for i = 1, n - 1 do
    if not B[i] then
      local ax, ay, bx, by = NX[i] * h, NY[i] * h, NX[i + 1] * h, NY[i + 1] * h
      self:quad(slot, key or "beam",
        X[i] - ax, Y[i] - ay,
        X[i + 1] - bx, Y[i + 1] - by,
        X[i + 1] + bx, Y[i + 1] + by,
        X[i] + ax, Y[i] + ay,
        a, c, add)
    end
  end
end

function Canvas:bolt(slot, x0, y0, x1, y1, seed, amp, a)
  if a <= 0 then return end
  local dx, dy = x1 - x0, y1 - y0
  local l = sqrt(dx * dx + dy * dy)
  if l < 1 then return end
  self:line()
  for i = 0, 7 do
    local u = i / 7
    local o = (fx.hash(seed + i * 1.7) - 0.5) * 2 * amp * sin(u * pi)
    self:pt(x0 + dx * u - dy / l * o, y0 + dy * u + dx / l * o)
  end
  self:stroke(slot, 7, "#46dc0a", 0.6 * a, true)
  self:stroke(slot, 2.6, "#e6ffb4", a, true)
end

function Canvas:motes(slot, t, n, x0, x1, y0, y1, c, size, speed)
  c = fx.vx(c)
  for i = 0, n - 1 do
    local k = (i * 0.6180339) % 1
    local q = (t * speed * (0.6 + k * 0.8) + i * 0.377) % 1
    local x = x0 + (x1 - x0) * ((k * 7.31) % 1) + sin(t * 0.7 + i * 2.1) * 3
    local y = y0 - (y0 - y1) * q
    local a = sin(q * pi)
    self:put(slot, "glow", x, y, size * 6.4, size * 6.4, a * 0.55, c, true)
    self:put(slot, "dot", x, y, size * 1.2, size * 1.2, a * 0.8, WHITE, true)
  end
end

function Canvas:inner(slot, d, a)
  local w, h = self.w, self.h
  self:grad(slot, 0, 0, w, d, "V", "#000000", a, "#000000", 0)
  self:grad(slot, 0, h - d, w, d, "V", "#000000", 0, "#000000", a)
  self:grad(slot, 0, 0, d, h, "H", "#000000", a, "#000000", 0)
  self:grad(slot, w - d, 0, d, h, "H", "#000000", 0, "#000000", a)
end

-- ---- Shared visual parts (dip, flame, smoke, sparks, burst, bar, plate) ----

local FK = { { 0, 1 }, { 0.56, 1 }, { 0.60, 0.62 }, { 0.64, 0.96 }, { 0.78, 1 }, { 0.83, 0.74 }, { 0.88, 1 }, { 1, 1 } }
local FKK = { { 0, 1 }, { 0.09, 0.55 }, { 0.16, 0.92 }, { 0.38, 1 }, { 0.47, 0.42 }, { 0.55, 0.86 }, { 0.72, 1 }, { 0.80, 0.66 }, { 1, 1 } }

function ED.Dip(t, K)
  if K <= 0 then return 1 end
  local d = K == 1 and 4.2 or K == 2 and 2.5 or 2.1
  return fx.keys((t / d) % 1, K == 3 and FKK or FK)
end

local FL = { { 0, 0.75 }, { 0.4, 1 }, { 0.7, 0.82 }, { 1, 0.95 } }
function ED.Flame(t)
  local u = (t / 1.7) % 2
  if u > 1 then u = 2 - u end
  return fx.keys(u, FL)
end

function ED.Smoke(c, slot, x, y, size, a, off, t)
  if a <= 0.01 then return end
  local f = floor(((t + off) % 2.8) / 0.0875) % 32
  local i = Tex.Get("smoke")
  local col, row = f % 8, floor(f / 8)
  for k = 0, 1 do
    local tex = c:put(slot + k, "smoke", x, y, size, size, k == 0 and a or a * 0.6, nil, k == 1)
    if tex and tex._f ~= f and tex.SetTexCoord then
      local w, h = (i[3] - i[2]) / 8, (i[5] - i[4]) / 4
      tex:SetTexCoord(i[2] + col * w, i[2] + (col + 1) * w, i[4] + row * h, i[4] + (row + 1) * h)
      tex._f = f
    end
  end
end

local SP = { { 0, 0 }, { 0.03, 1 }, { 0.24, 0.9 }, { 0.36, 0 }, { 1, 0 } }
local SM = hex("#ff7a20")
function ED.Sparks(c, slot, x, y, n, s, k, t)
  for i = 0, n - 1 do
    local a = (i * 2.4 + k) % 6.28
    local r = 9 + ((i * 7 + k * 5) % 9) * 1.5 * (0.6 + s)
    local d = 2.3 - 1.2 * s + (i * 0.31) % 0.7
    local u = ((t + (i * 0.53 + k * 0.29) % 2.3) / d) % 1
    local o = fx.keys(u, SP)
    if o > 0 then
      local v = fx.ease(min(1, u / 0.36))
      local px, py = x + cos(a) * r * v, y + (sin(a) * r - 6) * v
      c:put(slot, "glow", px, py, 9, 9, o * 0.8, SM, true)
      c:put(slot + 1, "dot", px, py, 2, 2, o, hex("#fff0b8"))
    end
  end
end

-- Answer burst on the button. u runs 0..1 over 0.65 s.
local BOOM_K = { { 0, 0.2 }, { 0.4, 1.15 }, { 1, 1.5 } }
function ED.Boom(c, slot, u, x, y)
  if not u or u <= 0 or u >= 1 then return end
  local k = fx.keys(u, BOOM_K)
  local a = u < 0.4 and 1 or 1 - (u - 0.4) / 0.6
  c:put(slot, "glow", x, y, 62 * k, 62 * k, a, hex("#ff9a30"), true)
  c:put(slot, "glow", x, y, 26 * k, 26 * k, a, hex("#fffbe0"), true)
end

-- A pip past the default in a look's own colours: orange to red by the strain of
-- its own level. Kept per (n, d, i), so a frame builds nothing.
local PAST_PIP = {}
local function pastPip(i, n, d)
  local key = (n * 100 + d) * 100 + i
  local col = PAST_PIP[key]
  if not col then
    col = fx.mix("#ffa03c", "#ff4c32", max(0, (ED.Mood(i, n, d).s - 0.35) / 0.65))
    PAST_PIP[key] = col
  end
  return col
end

-- The prototypes' drawButtonPips: a flat colour per pip on a thinner bar.
local function ownPips(c, slot, L, n, d, own)
  c:rect(slot, 1, 19.6, 22, 3.8, "#000000", 0.85)
  local gap = n > 8 and 0.5 or 1.4
  local w = max(0.5, (20 - gap * (n - 1)) / n)
  local auto = L < 1
  local lit = L == d and own.prime or own.calm
  for i = 1, n do
    local col = own.off
    if auto then
      col = own.auto
    elseif i <= L then
      col = ED.Past(i, d) and pastPip(i, n, d) or lit
    end
    c:rect(slot + 1 + i, 2 + (i - 1) * (w + gap), 20.5, w, 2, col)
  end
end

-- Level bar on the button: one piece per level, gold up to the default, orange
-- to red above it; all pieces dull gold on Automatic (L < 1). A look with its
-- own calm colours passes them as `own` = { off =, auto =, prime =, calm = }:
-- prime while the default is picked, calm for the lit pips up to the default
-- otherwise.
function ED.Pips(c, slot, L, n, d, own)
  n = n or ctxN
  if n <= 0 then return end
  if d == nil then d = ctxD end
  L = L or 0
  if own then return ownPips(c, slot, L, n, d, own) end
  c:rect(slot, 1, 18, 22, 5, "#000000", 0.86)
  local gap = n > 10 and 0.5 or 1
  local w = max(1, (20 - gap * (n - 1)) / n)
  for i = 1, n do
    local s = ED.Mood(i, n, d).s
    local on = i <= L
    local x = 2 + (i - 1) * (w + gap)
    local top, low
    if L < 1 then
      top, low = "#b98a43", "#b98a43"
    elseif on then
      top = s > 0 and (s > 0.9 and "#ff8a66" or s > 0.6 and "#ff9c6c" or "#ffad74") or "#ffe48a"
      low = s > 0 and (s > 0.9 and "#e01c08" or s > 0.6 and "#ea4110" or "#f46419") or "#f39a2c"
    else
      top = s > 0 and "#4c2b20" or "#4c443a"
      low = top
    end
    c:grad(slot + 1 + i, x, 19, w, 3, "V", top, 1, low, 1)
  end
end

-- Button outer plate frame. `light` is the accent colour when the panel is open.
function ED.Plate(c, light, isBlizzard)
  if isBlizzard == nil then
    isBlizzard = not (ns.Theme and ns.Theme.EffortTokens and ns.Theme:EffortTokens().isDaylight)
  end
  if light then
    c:put(0, "glow", 12, 12, 46, 46, 0.55, light, true)
    c:rect(1, -2, -2, 28, 28, light)
  elseif isBlizzard then
    c:rect(1, -2, -2, 28, 28, "#7a6a48")
  end
  c:rect(2, -1, -1, 26, 26, "#050403")
end
