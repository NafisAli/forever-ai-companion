-- Physical-pixel-snapped rune constellation renderer for the in-game Lab.
-- Respects the Opaque Core Gate:
--   - All read cells (keystone + rune strokes) live in OVERLAY with alpha = 1
--     on exact integer physical pixels during holds.
--   - Ornaments (radial glow, orbiting motes, engraved dark outlines) live in
--     BACKGROUND / BORDER strictly underneath OVERLAY so read pixels are never
--     tinted or blended.
local _, ns = ...

local Renderer = {}
ns.Renderer = Renderer

local Glyphs = ns.Glyphs
local Shapes = ns.Shapes
local floor, min, max, abs, sin, cos, pi = math.floor, math.min, math.max, math.abs, math.sin, math.cos, math.pi
local TAU = pi * 2

local GLOW_TEX = "Interface\\AddOns\\ForeverAICompanionRuneLab\\glow"
local WHITE = "Interface\\Buttons\\WHITE8X8"

-- Timing envelopes: fast (250ms/beat, tuned for WGC 60-144fps + 50ms PrintWindow)
-- vs classic (460ms/beat, matching legacy single-strip hold floor).
Renderer.TIMINGS = {
  fast = {
    preSec  = 0.14,
    holdSec = 0.20,
    holdMinFrames = 4,
    gapSec  = 0.05,
    postSec = 0.20,
  },
  classic = {
    preSec  = 0.22,
    holdSec = 0.35,
    holdMinFrames = 6,
    gapSec  = 0.11,
    postSec = 0.28,
  },
}
Renderer.ENV = Renderer.TIMINGS.fast

function Renderer:SetTiming(name)
  self.ENV = self.TIMINGS[name] or self.TIMINGS.fast
end

local function physicalSize()
  if GetPhysicalScreenSize then
    local w, h = GetPhysicalScreenSize()
    if w and h and w > 0 and h > 0 then return w, h end
  end
  local res = GetCVar and (GetCVar("gxWindowedResolution") or GetCVar("gxFullscreenResolution")) or ""
  local w, h = res:match("(%d+)x(%d+)")
  return tonumber(w) or 1920, tonumber(h) or 1080
end

local function makeFeatheredGlow(frame, layer, sublevel)
  local tex = frame:CreateTexture(nil, layer, nil, sublevel)
  tex:SetTexture(GLOW_TEX)
  tex:SetBlendMode("ADD")
  tex:Hide()
  return tex
end

function Renderer:Init()
  if self.root then return end
  local root = CreateFrame("Frame", "ForeverAICompanionRuneLabCanvas", UIParent)
  root:SetFrameStrata("TOOLTIP")
  root:SetFrameLevel(9000)
  if root.SetToplevel then root:SetToplevel(true) end
  root:EnableMouse(false)
  root:Hide()
  self.root = root
  self.driver = CreateFrame("Frame")
  self.strokePool = {}
  self.outlinePool = {}
  self.glowPool = {}
  self.motePool = {}
  self.linePool = {}
  self.usedStrokes = 0
  self.usedOutlines = 0
  self.usedGlows = 0
  self.usedMotes = 0
  self.usedLines = 0
  self.mode = "idle" -- "idle" | "hold" | "burst"
  self.looping = false
  self.moveMode = false
  self.duiUnlocked = false
end

-- Native DaylightUI mover integration (via semver-gated DaylightUI.API v1,
-- no RegisterPlugin required). Registers an invisible, click-through anchor
-- frame so "Companion Uplink Runes" appears automatically inside DaylightUI
-- Unlocked Mode (/dui unlock) with full magnet snapping, alignment guides,
-- arrow-nudge editor, profile persistence, and live glowing Twin Halo preview!
function Renderer:InitDaylightMover(onUnlockChanged, onAnchorMoved)
  self:Init()
  if self.duiAnchor then return true end
  local dui = _G.DaylightUI
  local api = type(dui) == "table" and dui.API or nil
  if type(api) ~= "table" or api.major ~= 1 or type(api.For) ~= "function" then
    return false
  end
  local okFor, me = pcall(api.For, "ForeverAICompanionRuneLab")
  if not (okFor and type(me) == "table" and type(me.RegisterMover) == "function") then
    return false
  end

  local physW, physH, pxToUi = self:AttachParent()
  local sizeUi = 208 * pxToUi
  local defaultY = -floor(physH * 0.24 * pxToUi + 0.5)

  local anchor = CreateFrame("Frame", "ForeverAICompanionRuneDuiAnchor", UIParent)
  anchor:SetSize(sizeUi, sizeUi)
  anchor:SetPoint("CENTER", UIParent, "TOP", 0, defaultY)
  anchor:SetFrameStrata("TOOLTIP")
  anchor:SetFrameLevel(8999)
  anchor:EnableMouse(false)
  anchor:Show()

  local okReg, regRes = pcall(me.RegisterMover, anchor, "uplink", "Companion Uplink Runes", { "CENTER", UIParent, "TOP", 0, defaultY })
  if not (okReg and regRes ~= false) then
    anchor:Hide()
    return false
  end

  self.duiAnchor = anchor
  self.duiApi = api
  self.duiMe = me
  self.duiTracker = self.duiTracker or CreateFrame("Frame")

  local lastPxX, lastPxY = nil, nil
  local function readAnchorNorm()
    local pw, ph, p2u = self:AttachParent()
    local cx, cy = anchor:GetCenter()
    if not (cx and cy) then return nil end
    local scale = (anchor:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
    local physCx = floor((cx * scale) / p2u + 0.5)
    local physCy = floor(ph - (cy * scale) / p2u + 0.5)
    local nx = max(0.05, min(0.95, physCx / pw))
    local ny = max(0.05, min(0.95, physCy / ph))
    return nx, ny, physCx, physCy
  end

  local function handleUnlock(unlocked)
    self.duiUnlocked = unlocked and true or false
    if self.duiUnlocked then
      if self.moveMode then self:SetMoveMode(false) end
      lastPxX, lastPxY = nil, nil
      local elapsed = 0
      self.duiTracker:SetScript("OnUpdate", function(_, dt)
        if not self.duiUnlocked then return end
        elapsed = elapsed + (dt or 0.016)
        if elapsed < 0.033 then return end
        elapsed = 0
        local nx, ny, px, py = readAnchorNorm()
        if nx and (px ~= lastPxX or py ~= lastPxY) then
          lastPxX, lastPxY = px, py
          if onAnchorMoved then onAnchorMoved(nx, ny) end
        end
      end)
      if onUnlockChanged then onUnlockChanged(true) end
    else
      self.duiTracker:SetScript("OnUpdate", nil)
      -- Keep Opaque Core Gate exact: reset mover scale to 1.0 if wheel-scaled.
      if me.SetMoverScale and anchor.GetScale and abs((anchor:GetScale() or 1) - 1) > 0.01 then
        pcall(me.SetMoverScale, "uplink", 1)
      end
      local nx, ny = readAnchorNorm()
      if nx and onAnchorMoved then onAnchorMoved(nx, ny) end
      if onUnlockChanged then onUnlockChanged(false) end
    end
  end

  if type(api.On) == "function" then
    pcall(api.On, "UnlockChanged", handleUnlock, "ForeverAICompanionRuneLab")
  end
  if type(api.IsUnlocked) == "function" then
    local okU, isU = pcall(api.IsUnlocked)
    if okU and isU then handleUnlock(true) end
  end
  return true
end

function Renderer:SyncDuiAnchorSize(h, cellPx)
  if not self.duiAnchor then return end
  local _, _, pxToUi = self:AttachParent()
  local x0, y0, x1, y1
  if h.keystone == "clasp" then
    x0, y0, x1, y1 = Shapes.Bounds(h)
  else
    x0, y0, x1, y1 = Glyphs.Bounds(h)
  end
  local wPx = max(120, (x1 - x0 + 4) * cellPx)
  local hPx = max(120, (y1 - y0 + 4) * cellPx)
  local scale = (self.duiAnchor:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
  if scale <= 0 then scale = 1 end
  self.duiAnchor:SetSize((wPx * pxToUi) / scale, (hPx * pxToUi) / scale)
end

function Renderer:ResetDuiMover()
  if self.duiMe and type(self.duiMe.ResetMover) == "function" then
    pcall(self.duiMe.ResetMover, "uplink")
  end
end

-- Independent always-on-top movable anchor frame for the Twin Halo.
-- Invisible & 100% click-through during normal play; unlock via Move Halo to
-- drag anywhere over your UI (clamped strictly on-screen, transparent interior
-- with crisp corner brackets + bottom drag pill so runes stay crystal clear).
function Renderer:EnsureMover(onMoved, onLocked)
  self:Init()
  if self.mover then
    if onMoved then self.mover._onMoved = onMoved end
    if onLocked then self.mover._onLocked = onLocked end
    return self.mover
  end
  local m = CreateFrame("Frame", "ForeverAICompanionRuneAnchor", UIParent)
  m:SetFrameStrata("TOOLTIP")
  m:SetFrameLevel(9002)
  if m.SetToplevel then m:SetToplevel(true) end
  m:SetMovable(true)
  m:EnableMouse(true)
  m:SetClampedToScreen(true)
  m:RegisterForDrag("LeftButton")
  m._onMoved = onMoved
  m._onLocked = onLocked
  m:Hide()

  -- Crisp 18px gold/cyan corner brackets (interior stays 100% transparent).
  local function cornerBar(pt, xOff, yOff, w, h)
    local t = m:CreateTexture(nil, "OVERLAY")
    t:SetPoint(pt, m, pt, xOff, yOff)
    t:SetSize(w, h)
    t:SetColorTexture(0.45, 0.88, 1.0, 0.92)
    return t
  end
  local L, T = 22, 2
  cornerBar("TOPLEFT", 0, 0, L, T);     cornerBar("TOPLEFT", 0, 0, T, L)
  cornerBar("TOPRIGHT", 0, 0, L, T);    cornerBar("TOPRIGHT", 0, 0, T, L)
  cornerBar("BOTTOMLEFT", 0, 0, L, T);  cornerBar("BOTTOMLEFT", 0, 0, T, L)
  cornerBar("BOTTOMRIGHT", 0, 0, L, T); cornerBar("BOTTOMRIGHT", 0, 0, T, L)

  -- Subtle outer border whisper so the drag hitbox is obvious.
  local function edgeLine(p1, p2, thick, horiz)
    local t = m:CreateTexture(nil, "BORDER")
    t:SetPoint(p1, m, p1, 0, 0)
    t:SetPoint(p2, m, p2, 0, 0)
    if horiz then t:SetHeight(thick) else t:SetWidth(thick) end
    t:SetColorTexture(0.45, 0.88, 1.0, 0.28)
  end
  edgeLine("TOPLEFT", "TOPRIGHT", 1, true)
  edgeLine("BOTTOMLEFT", "BOTTOMRIGHT", 1, true)
  edgeLine("TOPLEFT", "BOTTOMLEFT", 1, false)
  edgeLine("TOPRIGHT", "BOTTOMRIGHT", 1, false)

  -- Floating label pill tucked strictly BELOW the Halo footprint.
  local pill = CreateFrame("Frame", nil, m)
  pill:SetSize(216, 20)
  pill:SetPoint("TOP", m, "BOTTOM", 0, -4)
  local pbg = pill:CreateTexture(nil, "BACKGROUND")
  pbg:SetAllPoints()
  pbg:SetColorTexture(0.05, 0.08, 0.12, 0.92)
  local ptxt = pill:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  ptxt:SetPoint("CENTER", 0, 0)
  ptxt:SetText("|cff64d7ffDrag Halo|r · Right-Click to Lock")

  local function reportNormalizedPos()
    local physW, physH, pxToUi = self:AttachParent()
    local cx, cy = m:GetCenter()
    if not (cx and cy) then return end
    local scale = (m:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
    local physCx = (cx * scale) / pxToUi
    local physCy = physH - (cy * scale) / pxToUi
    local nx = max(0.05, min(0.95, physCx / physW))
    local ny = max(0.05, min(0.95, physCy / physH))
    if m._onMoved then m._onMoved(nx, ny, true) end
  end

  local dragElapsed = 0
  m:SetScript("OnDragStart", function(selfFrame)
    selfFrame._dragging = true
    selfFrame:StartMoving()
    dragElapsed = 0
    selfFrame:SetScript("OnUpdate", function(_, dt)
      dragElapsed = dragElapsed + (dt or 0.016)
      if dragElapsed < 0.033 then return end
      dragElapsed = 0
      reportNormalizedPos()
    end)
  end)
  m:SetScript("OnDragStop", function(selfFrame)
    selfFrame._dragging = false
    selfFrame:StopMovingOrSizing()
    selfFrame:SetScript("OnUpdate", nil)
    reportNormalizedPos()
  end)
  m:SetScript("OnMouseUp", function(selfFrame, btn)
    if btn == "RightButton" then
      self:SetMoveMode(false)
      if selfFrame._onLocked then selfFrame._onLocked() end
    end
  end)

  self.mover = m
  return m
end

function Renderer:SyncMoverVisual(nx, ny, h, cellPx)
  if not self.mover then return end
  local physW, physH, pxToUi = self:AttachParent()
  local x0, y0, x1, y1
  if h.keystone == "clasp" then
    x0, y0, x1, y1 = Shapes.Bounds(h)
  else
    x0, y0, x1, y1 = Glyphs.Bounds(h)
  end
  local wPx = max(120, (x1 - x0 + 4) * cellPx)
  local hPx = max(120, (y1 - y0 + 4) * cellPx)
  local scale = (self.mover:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
  if scale <= 0 then scale = 1 end
  self.mover:SetSize((wPx * pxToUi) / scale, (hPx * pxToUi) / scale)
  if not self.mover._dragging then
    local physCx = (nx or 0.50) * physW
    local physCy = (ny or 0.24) * physH
    self.mover:ClearAllPoints()
    self.mover:SetPoint("CENTER", UIParent, "TOPLEFT", (physCx * pxToUi) / scale, -(physCy * pxToUi) / scale)
  end
end

function Renderer:SetMoveMode(on, nx, ny, h, cellPx, onMoved, onLocked)
  self.moveMode = on and true or false
  if self.moveMode then
    local m = self:EnsureMover(onMoved, onLocked)
    if h and cellPx then self:SyncMoverVisual(nx, ny, h, cellPx) end
    m:Show()
  elseif self.mover then
    self.mover._dragging = false
    self.mover:SetScript("OnUpdate", nil)
    self.mover:Hide()
  end
end

function Renderer:AttachParent()
  if not self.root then self:Init() end
  local parent = (UIParent and UIParent:IsShown()) and UIParent or WorldFrame
  local physW, physH = physicalSize()
  local uiH = parent:GetHeight()
  if not uiH or uiH <= 0 then uiH = physH end
  local pxToUi = uiH / physH
  if self.root:GetParent() ~= parent then
    self.root:SetParent(parent)
    self.root:SetFrameStrata("TOOLTIP")
    self.root:SetFrameLevel(9000)
  end
  self.root:ClearAllPoints()
  self.root:SetPoint("TOPLEFT", parent, "TOPLEFT", 0, 0)
  self.root:SetSize(physW * pxToUi, uiH)
  self.physW, self.physH, self.pxToUi = physW, physH, pxToUi
  return physW, physH, pxToUi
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

-- Measures the live #26 mock UI window (or production window) in physical pixels.
-- Returns leftPx, topPx, wPx, hPx, isShown (nil if no window is visible).
function Renderer:MeasureActiveWindow()
  local physW, physH, pxToUi = self:AttachParent()
  local protoWin = _G.ForeverAICompanionProtoWindow
  local win = (protoWin and protoWin:IsShown()) and protoWin or _G.ForeverAICompanionFrame
  if not (win and win:IsShown() and win:GetLeft() and win:GetTop() and win:GetRight() and win:GetBottom()) then
    return nil
  end
  local scale = (win:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
  local leftPx = floor((win:GetLeft() * scale) / pxToUi + 0.5)
  local rightPx = floor((win:GetRight() * scale) / pxToUi + 0.5)
  local topPx = floor(physH - (win:GetTop() * scale) / pxToUi + 0.5)
  local botPx = floor(physH - (win:GetBottom() * scale) / pxToUi + 0.5)
  return leftPx, topPx, max(40, rightPx - leftPx), max(24, botPx - topPx)
end

-- Computes an integer physical-pixel keystone origin (kx, ky) for Runes OR any of
-- the 10 Shape paradigms, clamped cleanly on-screen.
-- `lastOrigin` = { kx, ky } preserves "Finish Where Cast" if the window closes mid-send!
function Renderer:ResolveOrigin(anchor, h, cellPx, lastOrigin, moverPos)
  local physW, physH, pxToUi = self:AttachParent()
  local isShape = h.keystone == "clasp"
  local x0, y0, x1, y1
  if isShape then
    x0, y0, x1, y1 = Shapes.Bounds(h)
  else
    x0, y0, x1, y1 = Glyphs.Bounds(h)
  end
  local padPx = (cellPx * 3) + 12

  local function frameToPhys(fr)
    if not (fr and fr:IsShown() and fr:GetCenter()) then return nil end
    local cx, cy = fr:GetCenter()
    local scale = (fr:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
    local top = fr:GetTop()
    local left = fr:GetLeft()
    return floor((cx * scale) / pxToUi + 0.5),
      floor(physH - (cy * scale) / pxToUi + 0.5),
      top and floor(physH - (top * scale) / pxToUi + 0.5) or nil,
      left and floor((left * scale) / pxToUi + 0.5) or nil
  end

  local protoWin = _G.ForeverAICompanionProtoWindow
  local activeWin = (protoWin and protoWin:IsShown()) and protoWin or _G.ForeverAICompanionFrame
  local shapeKind = isShape and (type(h.shape) == "number" and Shapes.IDS[h.shape] or h.shape) or nil

  -- Special window-hugging placement for Arcane Bezel (wraps the exact live window border!)
  if shapeKind == "bezel" then
    local lx, ty, ww, hh = self:MeasureActiveWindow()
    if lx then
      local kx = lx - cellPx
      local ky = ty - cellPx
      local minKx = padPx - x0 * cellPx
      local maxKx = physW - padPx - x1 * cellPx
      local minKy = padPx - y0 * cellPx
      local maxKy = physH - padPx - y1 * cellPx
      if minKx <= maxKx then kx = max(minKx, min(maxKx, kx)) end
      if minKy <= maxKy then ky = max(minKy, min(maxKy, ky)) end
      return floor(kx), floor(ky), true
    elseif lastOrigin then
      return lastOrigin.kx, lastOrigin.ky, false
    end
  end

  -- Special corner-tap placement for Titan Leylines when anchored to Portrait or Window.
  if shapeKind == "leylines" and (anchor == "portrait" or anchor == "window") then
    local lx, ty = self:MeasureActiveWindow()
    if lx then
      local kx = lx + 4
      local ky = ty - 2 * cellPx - 4
      local minKx = padPx - x0 * cellPx
      local maxKx = physW - padPx - x1 * cellPx
      local minKy = padPx - y0 * cellPx
      local maxKy = physH - padPx - y1 * cellPx
      if minKx <= maxKx then kx = max(minKx, min(maxKx, kx)) end
      if minKy <= maxKy then ky = max(minKy, min(maxKy, ky)) end
      return floor(kx), floor(ky), true
    elseif lastOrigin then
      return lastOrigin.kx, lastOrigin.ky, false
    end
  end

  -- Geometric center of the shape/constellation in cell units relative to keystone (0,0).
  local refCx = isShape and floor((x0 + x1) * 0.5) or h.cx
  local refCy = isShape and floor((y0 + y1) * 0.5) or h.cy

  local targetCx = floor(physW * 0.5)
  local targetCy = floor(physH * 0.44)
  local foundLiveAnchor = true

  if anchor == "halo" then
    -- Independent always-on-top movable frame:
    -- 1) Live standalone Move Halo drag box when open,
    -- 2) Native DaylightUI mover anchor when DaylightUI is loaded (tracks /dui unlock & profiles!),
    -- 3) Saved normalized screen coordinates fallback (Blizzard mode).
    local mx, my = frameToPhys(self.mover)
    if not (mx and my) and self.duiAnchor then
      mx, my = frameToPhys(self.duiAnchor)
    end
    if mx and my then
      targetCx, targetCy = mx, my
    else
      local nx = (moverPos and moverPos.x) or 0.50
      local ny = (moverPos and moverPos.y) or 0.24
      targetCx = floor(physW * nx + 0.5)
      targetCy = floor(physH * ny + 0.5)
    end
  elseif anchor == "portrait" then
    local pb = activeWin and activeWin.portraitBtn
    local px, py = frameToPhys(pb)
    if not px then px, py = frameToPhys(activeWin) end
    if px then
      targetCx, targetCy = px, py
    elseif lastOrigin then
      -- Window closed mid-send: Finish Where Cast (stay calmly in place!).
      return lastOrigin.kx, lastOrigin.ky, false
    else
      foundLiveAnchor = false
      targetCx = floor(physW * 0.36)
      targetCy = floor(physH * 0.34)
    end
  elseif anchor == "top" then
    targetCx = floor(physW * 0.5)
    targetCy = floor(physH * 0.14) + floor((refCy - y0) * cellPx)
  elseif anchor == "launcher" then
    local btn = _G.ForeverAICompanionFloatingButton
    local bx, by = frameToPhys(btn)
    if bx then
      targetCx, targetCy = bx, by
    else
      targetCx = floor(physW * 0.86)
      targetCy = floor(physH * 0.20)
    end
  elseif anchor == "window" then
    local wx, _, winTopPx = frameToPhys(activeWin)
    if wx and winTopPx then
      targetCx = wx
      targetCy = winTopPx - 8 + floor((refCy - y1) * cellPx)
    elseif lastOrigin then
      return lastOrigin.kx, lastOrigin.ky, false
    else
      foundLiveAnchor = false
      targetCx = floor(physW * 0.5)
      targetCy = floor(physH * 0.34)
    end
  end

  local kx = floor(targetCx - refCx * cellPx + 0.5)
  local ky = floor(targetCy - refCy * cellPx + 0.5)

  -- Clamp so every keystone + data cell + quiet socket stays strictly on-screen.
  local minKx = padPx - x0 * cellPx
  local maxKx = physW - padPx - x1 * cellPx
  local minKy = padPx - y0 * cellPx
  local maxKy = physH - padPx - y1 * cellPx
  if minKx <= maxKx then kx = max(minKx, min(maxKx, kx)) end
  if minKy <= maxKy then ky = max(minKy, min(maxKy, ky)) end
  return floor(kx), floor(ky), foundLiveAnchor
end

-- Renders one built beat (Runes OR any of the 10 Shape paradigms).
-- When `opaqueHold` is true, read cells snap to integer physical pixels at alpha=1.
function Renderer:DrawBeat(built, pal, opts, anim)
  if built.isShape then
    return self:DrawShapeBeat(built, pal, opts, anim)
  end
  local physW, physH, pxToUi = self:AttachParent()
  local cellPx = opts.cellPx
  local unit = cellPx * pxToUi
  local kx, ky = opts.kx, opts.ky
  local root = self.root

  local prevStrokes = self.usedStrokes
  local prevOutlines = self.usedOutlines
  local prevGlows = self.usedGlows
  local prevMotes = self.usedMotes
  local prevLines = self.usedLines
  local uS, uO, uG, uM, uL = 0, 0, 0, 0, 0

  local opaqueHold = not anim or anim.opaqueHold
  local alpha = (anim and anim.alpha) or 1
  local drAngle = (anim and anim.drAngle) or 0
  local rScale = (anim and anim.rScale) or 1
  local showKey = opaqueHold
  local tNow = (anim and anim.tNow) or (GetTime and GetTime() or 0)

  local function placeRect(tex, px, py, wPx, hPx, r, g, b, a)
    tex:ClearAllPoints()
    tex:SetPoint("TOPLEFT", root, "TOPLEFT", px * pxToUi, -py * pxToUi)
    tex:SetSize(wPx * pxToUi, hPx * pxToUi)
    tex:SetColorTexture(r, g, b, a)
    tex:Show()
  end

  local function strokeTex()
    return root:CreateTexture(nil, "OVERLAY", nil, 6)
  end
  local function outlineTex()
    return root:CreateTexture(nil, "BORDER", nil, 2)
  end

  local dk = Glyphs.RUNE_DARK
  local dR, dG, dB = dk[1] / 255, dk[2] / 255, dk[3] / 255
  local gRgb = pal.glow or pal.swatches[2]
  local glR, glG, glB = gRgb[1] / 255, gRgb[2] / 255, gRgb[3] / 255

  -- Helper: smooth radial/rotational transform for any of the 6 Rune shapes during pre/gap/post.
  local h = built.h
  local cxPx = kx + h.cx * cellPx
  local cyPx = ky + h.cy * cellPx
  local function slotCenterPx(sl, idx)
    local hx = kx + (sl.x + Glyphs.RUNE_G * 0.5) * cellPx
    local hy = ky + (sl.y + Glyphs.RUNE_G * 0.5) * cellPx
    if opaqueHold then return hx, hy end
    local dx = (hx - cxPx) * rScale
    local dy = (hy - cyPx) * rScale
    local ang = (sl.ring == 0) and (-drAngle) or drAngle
    local ca, sa = cos(ang), sin(ang)
    return cxPx + dx * ca - dy * sa,
      cyPx + dx * sa + dy * ca + 2 * sin(tNow * 2.6 + idx * 1.7)
  end

  -- 1. Soft radial glow discs + orbit motes (BACKGROUND — strictly under OVERLAY).
  if opts.showGlow and alpha > 0.02 then
    local breath = 0.78 + 0.22 * sin(tNow * 3.8)
    for i = 1, #built.slots do
      local sx, sy = slotCenterPx(built.slots[i], i)
      local outerD = Glyphs.RUNE_G * cellPx * 2.85
      local innerD = Glyphs.RUNE_G * cellPx * 1.65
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

    -- Subtle crown aura behind capstone/band keystone so it feels part of the set.
    if showKey and h.keystone ~= "bar" then
      local kCx = kx + 5.5 * cellPx
      local kCy = ky + (h.keystone == "capstone" and 4 or 1.5) * cellPx
      local kd = 24 * cellPx
      local gk; gk, uG = acquire(self.glowPool, uG, function() return makeFeatheredGlow(root, "BACKGROUND", -3) end)
      gk:ClearAllPoints()
      gk:SetPoint("TOPLEFT", root, "TOPLEFT", (kCx - kd * 0.5) * pxToUi, -(kCy - kd * 0.5) * pxToUi)
      gk:SetSize(kd * pxToUi, kd * pxToUi)
      gk:SetVertexColor(glR, glG, glB, 0.36 * alpha * breath)
      gk:Show()
    end

    -- Orbiting motes along the constellation arc/ring (dual counter-rotating rings for Twin Halo).
    local step = h.step
    if step == nil then step = floor(64 / h.N) end
    if step == 10 then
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
    else
      local full = (step == 0) or (step * h.N >= 60)
      local a0 = full and 0 or ((TAU * built.slots[1].angle) / 64 - (step * TAU / 64) * 0.65)
      local a1 = full and TAU or ((TAU * built.slots[#built.slots].angle) / 64 + (step * TAU / 64) * 0.65)
      local span = ((a1 - a0) % TAU + TAU) % TAU
      if span < 0.01 then span = TAU end
      for m = 1, 16 do
        local speed = 0.18 + (m % 5) * 0.03
        local frac = (tNow * speed + m * 0.137) % 1
        local th = a0 + frac * span
        local rr = h.R * cellPx * (0.91 + 0.18 * (((m * 37) % 10) / 10))
        local mx = cxPx + cos(th) * rr
        local my = cyPx + sin(th) * rr
        local mSize = max(4, cellPx * 2.4)
        local mt; mt, uM = acquire(self.motePool, uM, function() return makeFeatheredGlow(root, "BACKGROUND", -1) end)
        mt:ClearAllPoints()
        mt:SetPoint("TOPLEFT", root, "TOPLEFT", (mx - mSize * 0.5) * pxToUi, -(my - mSize * 0.5) * pxToUi)
        mt:SetSize(mSize * pxToUi, mSize * pxToUi)
        local tw = 0.35 + 0.45 * sin(tNow * 4.5 + m)
        mt:SetVertexColor(glR, glG, glB, max(0.08, tw) * alpha)
        mt:Show()
      end
    end
  end

  -- 2. Keystone quiet socket + ornamental bronze/dark backing (BORDER layer).
  if showKey then
    local mode = built.h.keystone or "capstone"
    if mode == "bar" then
      -- Baseline C: classic 21x3 bar inside 23x5 quiet socket + thin accent lines outside socket.
      local sock; sock, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(sock, kx - cellPx, ky - cellPx, (Glyphs.KEY_W + 2) * cellPx, 5 * cellPx, dR, dG, dB, 1)
      local topLine; topLine, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(topLine, kx - 3 * cellPx, ky - 2 * cellPx - 1, (Glyphs.KEY_W + 6) * cellPx, 1, glR, glG, glB, 0.55)
      local botLine; botLine, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(botLine, kx - 3 * cellPx, ky + 4 * cellPx + 1, (Glyphs.KEY_W + 6) * cellPx, 1, glR, glG, glB, 0.55)
    elseif mode == "band" then
      -- Treatment B: 11x3 gilded rivet core + curved inlaid bronze wings.
      local core; core, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(core, kx - cellPx, ky - cellPx, (Glyphs.KEY_CORE_W + 2) * cellPx, 5 * cellPx, dR, dG, dB, 1)
      -- Subtle gilded trim strictly outside the quiet socket above the core.
      local crown; crown, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(crown, kx, ky - cellPx - 1, Glyphs.KEY_CORE_W * cellPx, 1, 0.85, 0.70, 0.35, 0.75)
      -- Curved dark-bronze band backing behind each wing cell (1 cell above & below).
      for i = 1, #Glyphs.BAND_ALL_WINGS do
        local w = Glyphs.BAND_ALL_WINGS[i]
        local wb; wb, uO = acquire(self.outlinePool, uO, outlineTex)
        placeRect(wb, kx + w[1] * cellPx, ky + (w[2] - 1) * cellPx, cellPx, 3 * cellPx, 0.08, 0.07, 0.06, 0.92)
      end
    else
      -- Treatment A (Capstone):
      -- With outlines ON: full engraved dark backing behind lintel + arch pillars.
      -- With outlines OFF: whisper-light translucent shadow strictly around the
      -- 11x2 lintel edge (keeps markerAt 100% safe over pure white snow without
      -- any heavy black slab).
      local lintel; lintel, uO = acquire(self.outlinePool, uO, outlineTex)
      if opts.showOutline then
        placeRect(lintel, kx - cellPx, ky - cellPx, (Glyphs.KEY_CORE_W + 2) * cellPx, 4 * cellPx, dR, dG, dB, 0.92)
        for i = 1, #built.key do
          local kc = built.key[i]
          if kc[2] >= 2 then
            local ob; ob, uO = acquire(self.outlinePool, uO, outlineTex)
            placeRect(ob, kx + (kc[1] - 1) * cellPx, ky + (kc[2] - 1) * cellPx, 3 * cellPx, 3 * cellPx, dR, dG, dB, 0.84)
          end
        end
      else
        placeRect(lintel, kx - cellPx, ky - cellPx, (Glyphs.KEY_CORE_W + 2) * cellPx, 3 * cellPx, dR, dG, dB, 0.56)
      end
    end

    -- Paint opaque keystone cells in OVERLAY (integer physical pixels, alpha = 1).
    for i = 1, #built.key do
      local kc = built.key[i]
      local rgb = Glyphs.KeyRgb(pal, kc[3])
      local t; t, uS = acquire(self.strokePool, uS, strokeTex)
      placeRect(t, kx + kc[1] * cellPx, ky + kc[2] * cellPx, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, 1)
    end
  end

  -- 3. Rune slots: optional 1-cell dark engraved outline (BORDER) + stroke cells (OVERLAY).
  for i = 1, #built.slots do
    local sl = built.slots[i]
    local sx, sy = slotCenterPx(sl, i)
    local baseX = opaqueHold and (kx + sl.x * cellPx) or (sx - Glyphs.RUNE_G * cellPx * 0.5)
    local baseY = opaqueHold and (ky + sl.y * cellPx) or (sy - Glyphs.RUNE_G * cellPx * 0.5)
    for j = 1, #sl.cells do
      local sc = sl.cells[j]
      local px = baseX + sc[1] * cellPx
      local py = baseY + sc[2] * cellPx
      if opts.showOutline then
        local ob; ob, uO = acquire(self.outlinePool, uO, outlineTex)
        placeRect(ob, px - cellPx, py - cellPx, 3 * cellPx, 3 * cellPx, dR, dG, dB, 0.82 * alpha)
      end
      local rgb = pal.swatches[sc[3] + 1]
      local st; st, uS = acquire(self.strokePool, uS, strokeTex)
      placeRect(st, px, py, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, opaqueHold and 1 or alpha)
    end
  end

  hideRest(self.strokePool, uS, prevStrokes)
  hideRest(self.outlinePool, uO, prevOutlines)
  hideRest(self.glowPool, uG, prevGlows)
  hideRest(self.motePool, uM, prevMotes)
  hideRest(self.linePool, uL, prevLines)
  self.usedStrokes = uS
  self.usedOutlines = uO
  self.usedGlows = uG
  self.usedMotes = uM
  self.usedLines = uL
  root:Show()
end

-- Renders any of the 10 Shape paradigms with paradigm-specific BACKGROUND glow,
-- gossamer lines, racing sparks, and opaque pixel-snapped OVERLAY cells.
function Renderer:DrawShapeBeat(built, pal, opts, anim)
  local physW, physH, pxToUi = self:AttachParent()
  local cellPx = opts.cellPx
  local kx, ky = opts.kx, opts.ky
  local root = self.root

  local prevStrokes = self.usedStrokes
  local prevOutlines = self.usedOutlines
  local prevGlows = self.usedGlows
  local prevMotes = self.usedMotes
  local prevLines = self.usedLines
  local uS, uO, uG, uM, uL = 0, 0, 0, 0, 0

  local opaqueHold = not anim or anim.opaqueHold
  local alpha = (anim and anim.alpha) or 1
  local rScale = (anim and anim.rScale) or 1
  local showKey = opaqueHold
  local tNow = (anim and anim.tNow) or (GetTime and GetTime() or 0)
  local decor = built.decor or { kind = "bezel", pts = {}, lines = {}, cx = 7, cy = 40 }
  local kind = decor.kind

  local function placeRect(tex, px, py, wPx, hPx, r, g, b, a)
    tex:ClearAllPoints()
    tex:SetPoint("TOPLEFT", root, "TOPLEFT", px * pxToUi, -py * pxToUi)
    tex:SetSize(wPx * pxToUi, hPx * pxToUi)
    tex:SetColorTexture(r, g, b, a)
    tex:Show()
  end
  local function placeGlow(cx, cy, diam, r, g, b, a, poolKind)
    local tex
    if poolKind == "mote" then
      tex, uM = acquire(self.motePool, uM, function() return makeFeatheredGlow(root, "BACKGROUND", -1) end)
    else
      tex, uG = acquire(self.glowPool, uG, function() return makeFeatheredGlow(root, "BACKGROUND", -3) end)
    end
    tex:ClearAllPoints()
    tex:SetPoint("TOPLEFT", root, "TOPLEFT", (cx - diam * 0.5) * pxToUi, -(cy - diam * 0.5) * pxToUi)
    tex:SetSize(diam * pxToUi, diam * pxToUi)
    tex:SetVertexColor(r, g, b, a)
    tex:Show()
  end
  local function placeLine(x1, y1, x2, y2, thick, r, g, b, a)
    if not root.CreateLine then return end
    local ln; ln, uL = acquire(self.linePool, uL, function()
      local ok, l = pcall(root.CreateLine, root, nil, "BACKGROUND", nil, -2)
      if ok and l then l:SetBlendMode("ADD") end
      return ok and l or nil
    end)
    if not ln then return end
    ln:SetColorTexture(r, g, b, a)
    ln:SetThickness(thick * pxToUi)
    ln:SetStartPoint("TOPLEFT", root, x1 * pxToUi, -y1 * pxToUi)
    ln:SetEndPoint("TOPLEFT", root, x2 * pxToUi, -y2 * pxToUi)
    ln:Show()
  end

  local function strokeTex() return root:CreateTexture(nil, "OVERLAY", nil, 6) end
  local function outlineTex() return root:CreateTexture(nil, "BORDER", nil, 2) end

  local dk = Glyphs.RUNE_DARK
  local dR, dG, dB = dk[1] / 255, dk[2] / 255, dk[3] / 255
  local gRgb = pal.glow or pal.swatches[2]
  local glR, glG, glB = gRgb[1] / 255, gRgb[2] / 255, gRgb[3] / 255
  -- Multi-hue Gemini/Aurora accent spectrum derived from persona family (warm vs cool)
  local isWarm = glR > glB
  local spectrum = isWarm
    and { { 1.0, 0.32, 0.16 }, { 1.0, 0.68, 0.18 }, { 0.96, 0.20, 0.45 }, { 1.0, 0.88, 0.45 } }
    or  { { 0.20, 0.86, 1.0 }, { 0.46, 0.36, 1.0 }, { 0.16, 0.94, 0.78 }, { 0.76, 0.56, 1.0 } }

  local cxPx = kx + (decor.cx or 7) * cellPx
  local cyPx = ky + (decor.cy or 40) * cellPx

  -- 1. Custom paradigm BACKGROUND glow / lines / sparks (strictly underneath OVERLAY).
  if opts.showGlow and alpha > 0.02 then
    local breath = 0.80 + 0.20 * sin(tNow * 3.6)
    if kind == "bezel" and decor.W and decor.H then
      -- Gemini / Apple Intelligence liquid multi-hue aura racing smoothly around all 4 window edges!
      local Wpx, Hpx = decor.W * cellPx, decor.H * cellPx
      local perim = 2 * (Wpx + Hpx)
      local function perimPt(dist)
        dist = dist % perim
        if dist < Wpx then return kx + dist, ky end
        dist = dist - Wpx
        if dist < Hpx then return kx + Wpx, ky + dist end
        dist = dist - Hpx
        if dist < Wpx then return kx + Wpx - dist, ky + Hpx end
        dist = dist - Wpx
        return kx, ky + Hpx - dist
      end
      -- 12 overlapping sweeping liquid aura lobes chasing clockwise around the bezel
      for i = 1, 12 do
        local frac = ((tNow * 0.26) + (i - 1) / 12) % 1
        local px, py = perimPt(frac * perim)
        local sc = spectrum[((i - 1) % #spectrum) + 1]
        placeGlow(px, py, 96 * (cellPx / 2), sc[1], sc[2], sc[3], 0.34 * alpha * breath)
        placeGlow(px, py, 40 * (cellPx / 2), sc[1], sc[2], sc[3], 0.42 * alpha, "mote")
      end
      -- Soft persistent corner glow anchors
      for _, c in ipairs({ { 0, 0 }, { Wpx, 0 }, { Wpx, Hpx }, { 0, Hpx } }) do
        placeGlow(kx + c[1], ky + c[2], 64 * (cellPx / 2), glR, glG, glB, 0.22 * alpha * breath)
      end
    elseif kind == "starlight" then
      -- Gossamer constellation filaments + twinkling star blooms
      for i = 1, #(decor.lines or {}) do
        local ln = decor.lines[i]
        placeLine(kx + ln[1] * cellPx, ky + ln[2] * cellPx, kx + ln[3] * cellPx, ky + ln[4] * cellPx, 1.5, glR, glG, glB, 0.34 * alpha * breath)
      end
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        local tw = 0.55 + 0.45 * sin(tNow * 4.2 + i * 1.9)
        local d = (pt[3] and 34 or 22) * (cellPx / 2)
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx, d, glR, glG, glB, 0.42 * alpha * tw)
      end
    elseif kind == "leylines" then
      -- Racing energy packets zipping down each 45° conduit to glowing terminal pads
      for i = 1, #(decor.paths or {}) do
        local path = decor.paths[i]
        local frac = (tNow * (0.45 + (i % 3) * 0.12) + i * 0.19) % 1
        local seg = min(3, floor(frac * 3) + 1)
        local t = (frac * 3) - (seg - 1)
        local a, b = path[seg], path[seg + 1]
        local px = kx + (a[1] + (b[1] - a[1]) * t) * cellPx
        local py = ky + (a[2] + (b[2] - a[2]) * t) * cellPx
        placeGlow(px, py, 26 * (cellPx / 2), glR, glG, glB, 0.65 * alpha, "mote")
        local pad = path[4]
        local padPulse = (frac > 0.82) and 0.65 or 0.28
        placeGlow(kx + pad[1] * cellPx, ky + pad[2] * cellPx, 28 * (cellPx / 2), glR, glG, glB, padPulse * alpha)
      end
    elseif kind == "mandala" then
      local rPx = (decor.R or 48) * cellPx
      placeGlow(cxPx, cyPx, rPx * 2.5, glR, glG, glB, 0.18 * alpha * breath)
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx, 32 * (cellPx / 2), glR, glG, glB, 0.42 * alpha * breath)
      end
      for m = 1, 12 do
        local th = tNow * 1.3 + (m / 12) * TAU
        placeGlow(cxPx + cos(th) * rPx, cyPx + sin(th) * rPx, 16 * (cellPx / 2), glR, glG, glB, 0.55 * alpha, "mote")
      end
    elseif kind == "heptapod" then
      local rPx = (decor.R or 46) * cellPx
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        local tw = 0.65 + 0.35 * sin(tNow * 2.2 + i * 1.4)
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx, 48 * (cellPx / 2), glR, glG, glB, 0.34 * alpha * tw)
      end
      for m = 1, 10 do
        local th = -tNow * 0.45 + (m / 10) * TAU
        placeGlow(cxPx + cos(th) * rPx, cyPx + sin(th) * rPx, 38 * (cellPx / 2), glR, glG, glB, 0.20 * alpha * breath)
      end
    elseif kind == "aurora" then
      -- Flowing multi-tint Siri/Cortana aurora curtains drifting across the waves!
      local lenPx = (decor.len or 200) * cellPx
      for i = 1, 10 do
        local frac = ((tNow * 0.22) + (i - 1) / 10) % 1
        local px = kx + 18 * cellPx + frac * lenPx
        local py = ky + 2 * cellPx + sin(frac * TAU * 1.5 + tNow * 2.4) * (decor.amp or 16) * cellPx * 0.5
        local sc = spectrum[((i - 1) % #spectrum) + 1]
        placeGlow(px, py, 74 * (cellPx / 2), sc[1], sc[2], sc[3], 0.34 * alpha * breath)
        placeGlow(px, py, 24 * (cellPx / 2), sc[1], sc[2], sc[3], 0.40 * alpha, "mote")
      end
    elseif kind == "naaru" then
      local rPx = (decor.R or 46) * cellPx
      placeGlow(cxPx, cyPx, rPx * 2.4, glR, glG, glB, 0.32 * alpha * breath)
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        local d = (pt[3] and 38 or 24) * (cellPx / 2)
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx, d, glR, glG, glB, 0.42 * alpha * breath)
      end
    elseif kind == "helix" then
      local lenPx = (decor.len or 200) * cellPx
      local ampPx = (decor.amp or 15) * cellPx
      for i = 1, 8 do
        local f1 = (tNow * 0.42 + i / 8) % 1
        local f2 = (1 - (tNow * 0.42 + i / 8) % 1)
        local sc = spectrum[((i - 1) % #spectrum) + 1]
        placeGlow(kx + 18 * cellPx + f1 * lenPx, ky + 2 * cellPx + sin(f1 * TAU * 3) * ampPx * 0.7, 36 * (cellPx / 2), sc[1], sc[2], sc[3], 0.45 * alpha, "mote")
        placeGlow(kx + 18 * cellPx + f2 * lenPx, ky + 2 * cellPx - sin(f2 * TAU * 3) * ampPx * 0.7, 36 * (cellPx / 2), glR, glG, glB, 0.38 * alpha)
      end
    elseif kind == "orbs" then
      -- Lush orb halos + 2 mini-satellites orbiting each individual Kael'thas sphere!
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        local ox, oy = kx + pt[1] * cellPx, ky + pt[2] * cellPx
        placeGlow(ox, oy, 46 * (cellPx / 2), glR, glG, glB, 0.38 * alpha * breath)
        for s = 0, 1 do
          local th = tNow * (2.6 + (i % 3) * 0.4) + i * 1.1 + s * pi
          local sr = 11 * cellPx
          placeGlow(ox + cos(th) * sr, oy + sin(th) * sr, 10 * (cellPx / 2), glR, glG, glB, 0.65 * alpha, "mote")
        end
      end
    elseif kind == "sunwell" then
      local rPx = (decor.R or 54) * cellPx
      placeGlow(cxPx, cyPx - rPx * 0.55, rPx * 2.2, glR, glG, glB, 0.28 * alpha * breath)
      for i = 1, #(decor.pts or {}) do
        local pt = decor.pts[i]
        local lift = ((tNow * 14 + i * 7) % 18)
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx, 30 * (cellPx / 2), glR, glG, glB, 0.44 * alpha * breath)
        placeGlow(kx + pt[1] * cellPx, ky + pt[2] * cellPx - lift, 12 * (cellPx / 2), glR, glG, glB, max(0.08, (1 - lift / 18) * 0.6) * alpha, "mote")
      end
    end
  end

  -- 2. Sleek 15x3 Clasp backing + opaque OVERLAY cells.
  if showKey then
    local sock; sock, uO = acquire(self.outlinePool, uO, outlineTex)
    placeRect(sock, kx - cellPx, ky - cellPx, (Shapes.CLASP_W + 2) * cellPx, 5 * cellPx, dR, dG, dB, opts.showOutline and 0.90 or 0.60)
    for i = 1, #built.key do
      local kc = built.key[i]
      local rgb = Glyphs.KeyRgb(pal, kc[3])
      local t; t, uS = acquire(self.strokePool, uS, strokeTex)
      placeRect(t, kx + kc[1] * cellPx, ky + kc[2] * cellPx, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, 1)
    end
  end

  -- 3. Shape data cells: optional crisp engraved outline (BORDER) + opaque cells (OVERLAY).
  local bezelFastOutline = (kind == "bezel") and opts.showOutline and decor.W and decor.H
  if bezelFastOutline then
    -- 4 crisp dark rim frames around the bezel edges instead of 3,000+ per-cell squares.
    local Wpx, Hpx = decor.W * cellPx, decor.H * cellPx
    local b1; b1, uO = acquire(self.outlinePool, uO, outlineTex); placeRect(b1, kx - cellPx, ky - cellPx, Wpx + 2 * cellPx, 4 * cellPx, dR, dG, dB, 0.80 * alpha)
    local b2; b2, uO = acquire(self.outlinePool, uO, outlineTex); placeRect(b2, kx - cellPx, ky + Hpx - 3 * cellPx, Wpx + 2 * cellPx, 4 * cellPx, dR, dG, dB, 0.80 * alpha)
    local b3; b3, uO = acquire(self.outlinePool, uO, outlineTex); placeRect(b3, kx - cellPx, ky - cellPx, 4 * cellPx, Hpx + 2 * cellPx, dR, dG, dB, 0.80 * alpha)
    local b4; b4, uO = acquire(self.outlinePool, uO, outlineTex); placeRect(b4, kx + Wpx - 3 * cellPx, ky - cellPx, 4 * cellPx, Hpx + 2 * cellPx, dR, dG, dB, 0.80 * alpha)
  end
  local floatY = opaqueHold and 0 or (kind == "naaru" and (4 * sin(tNow * 4.5)) or 0)
  for i = 1, #built.cells do
    local sc = built.cells[i]
    local px, py
    if opaqueHold then
      px = kx + sc[1] * cellPx
      py = ky + sc[2] * cellPx
    else
      local rawX = kx + sc[1] * cellPx
      local rawY = ky + sc[2] * cellPx
      local sFactor = (kind == "bezel") and 1 or rScale
      px = cxPx + (rawX - cxPx) * sFactor
      py = cyPx + (rawY - cyPx) * sFactor + floatY
    end
    if opts.showOutline and not bezelFastOutline then
      local ob; ob, uO = acquire(self.outlinePool, uO, outlineTex)
      placeRect(ob, px - cellPx, py - cellPx, 3 * cellPx, 3 * cellPx, dR, dG, dB, 0.78 * alpha)
    end
    local rgb = pal.swatches[sc[3] + 1]
    local st; st, uS = acquire(self.strokePool, uS, strokeTex)
    placeRect(st, px, py, cellPx, cellPx, rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, opaqueHold and 1 or alpha)
  end

  hideRest(self.strokePool, uS, prevStrokes)
  hideRest(self.outlinePool, uO, prevOutlines)
  hideRest(self.glowPool, uG, prevGlows)
  hideRest(self.motePool, uM, prevMotes)
  hideRest(self.linePool, uL, prevLines)
  self.usedStrokes = uS
  self.usedOutlines = uO
  self.usedGlows = uG
  self.usedMotes = uM
  self.usedLines = uL
  root:Show()
end

function Renderer:Stop()
  if not self.root then return end
  self.driver:SetScript("OnUpdate", nil)
  self.root:Hide()
  self.mode = "idle"
  self.active = nil
end

-- Freeze a single built beat indefinitely in an exact opaque Hold (ideal for
-- visual inspection and lossless TGA screenshot verification).
function Renderer:ShowHold(built, pal, opts)
  self:Init()
  self.mode = "hold"
  self.active = { built = built, pal = pal, opts = opts }
  self:DrawBeat(built, pal, opts, { opaqueHold = true, alpha = 1, tNow = GetTime and GetTime() or 0 })
  -- Gently animate only BACKGROUND glow/motes during static Hold without ever
  -- touching the opaque OVERLAY read cells (or re-snap identically).
  if opts.showGlow and GetTime then
    local elapsed = 0
    self.driver:SetScript("OnUpdate", function(_, dt)
      if self.mode ~= "hold" or not self.active then return end
      elapsed = elapsed + (dt or 0.016)
      if elapsed < 0.033 then return end -- ~30 Hz ambient glow pulse
      elapsed = 0
      self:DrawBeat(self.active.built, self.active.pal, self.active.opts, { opaqueHold = true, alpha = 1, tNow = GetTime() })
    end)
  else
    self.driver:SetScript("OnUpdate", nil)
  end
end

-- Plays the full Opaque Core Gate multi-beat animation (pre -> hold -> gap -> hold ... -> post).
function Renderer:PlayBurst(builtBeats, pal, opts, onDone)
  self:Init()
  self.mode = "burst"
  local env = self.ENV
  local nBeats = #builtBeats
  local spans = {}
  local t = 0
  spans[#spans + 1] = { phase = "pre", start = t, stop = t + env.preSec, beat = 1 }
  t = t + env.preSec
  for b = 1, nBeats do
    if b > 1 then
      spans[#spans + 1] = { phase = "gap", start = t, stop = t + env.gapSec, beat = b }
      t = t + env.gapSec
    end
    spans[#spans + 1] = { phase = "hold", start = t, stop = t + env.holdSec, beat = b }
    t = t + env.holdSec
  end
  spans[#spans + 1] = { phase = "post", start = t, stop = t + env.postSec, beat = nBeats }
  local total = t + env.postSec

  local startedAt = GetTime()
  local lockedBeat = 0
  local lastOrigin = { kx = opts.kx, ky = opts.ky }
  local beatOpts = {
    cellPx = opts.cellPx,
    kx = opts.kx,
    ky = opts.ky,
    anchor = opts.anchor,
    moverPos = opts.moverPos,
    showOutline = opts.showOutline,
    showGlow = opts.showGlow,
  }
  local function snapOriginFor(beatIdx)
    if opts.anchor then
      local nx, ny = self:ResolveOrigin(opts.anchor, builtBeats[beatIdx].h, opts.cellPx, lastOrigin, opts.moverPos)
      beatOpts.kx, beatOpts.ky = nx, ny
      lastOrigin.kx, lastOrigin.ky = nx, ny
    end
  end

  self.driver:SetScript("OnUpdate", function()
    local now = GetTime()
    local el = now - startedAt
    if el >= total then
      if self.looping then
        startedAt = now + 1.8 -- idle pause between loops
        lockedBeat = 0
        self.root:Hide()
        return
      end
      self:Stop()
      if onDone then onDone() end
      return
    end
    if el < 0 then
      self.root:Hide()
      return
    end
    local sp = spans[#spans]
    for i = 1, #spans do
      if el < spans[i].stop then sp = spans[i]; break end
    end
    local k = (el - sp.start) / max(0.001, sp.stop - sp.start)
    if sp.phase == "pre" then
      snapOriginFor(1)
      local ease = 1 - (1 - k) * (1 - k) * (1 - k)
      self:DrawBeat(builtBeats[1], pal, beatOpts, {
        opaqueHold = false, alpha = ease, drAngle = -0.55 * (1 - ease), rScale = 1 + 0.28 * (1 - ease), tNow = now,
      })
    elseif sp.phase == "hold" then
      -- Freeze origin for the entire opaque hold; only re-snap when entering a new beat.
      if lockedBeat ~= sp.beat then
        snapOriginFor(sp.beat)
        lockedBeat = sp.beat
      end
      self:DrawBeat(builtBeats[sp.beat], pal, beatOpts, { opaqueHold = true, alpha = 1, tNow = now })
    elseif sp.phase == "gap" then
      -- Keystone disappears completely; runes briefly dissolve & shift toward next beat.
      local bell = sin(k * pi)
      local target = k < 0.5 and builtBeats[sp.beat - 1] or builtBeats[sp.beat]
      if k >= 0.5 then snapOriginFor(sp.beat) end
      self:DrawBeat(target, pal, beatOpts, {
        opaqueHold = false, alpha = max(0.18, 1 - 0.82 * bell), drAngle = (k < 0.5 and 0.14 or -0.14) * bell, rScale = 1 + 0.04 * bell, tNow = now,
      })
    else
      local ease = k * k * k
      self:DrawBeat(builtBeats[nBeats], pal, beatOpts, {
        opaqueHold = false, alpha = max(0, 1 - ease), drAngle = 0.45 * ease, rScale = 1 + 0.32 * ease, tNow = now,
      })
    end
  end)
end

function Renderer:TotalBurstSeconds(nBeats)
  local env = self.ENV
  return env.preSec + nBeats * env.holdSec + max(0, nBeats - 1) * env.gapSec + env.postSec
end
