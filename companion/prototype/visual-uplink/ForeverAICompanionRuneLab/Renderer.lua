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
local floor, min, max, sin, cos, pi = math.floor, math.min, math.max, math.sin, math.cos, math.pi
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
  root:Hide()
  self.root = root
  self.driver = CreateFrame("Frame")
  self.strokePool = {}
  self.outlinePool = {}
  self.glowPool = {}
  self.motePool = {}
  self.usedStrokes = 0
  self.usedOutlines = 0
  self.usedGlows = 0
  self.usedMotes = 0
  self.mode = "idle" -- "idle" | "hold" | "burst"
  self.looping = false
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

-- Computes an integer physical-pixel keystone origin (kx, ky) for the requested
-- anchor ("portrait", "window", "launcher", "top", "center"), clamped cleanly on-screen.
-- Automatically detects the live #26 mock UI (`ForeverAICompanionProtoWindow`) in both
-- Companion Window and Compact HUD states.
function Renderer:ResolveOrigin(anchor, h, cellPx)
  local physW, physH, pxToUi = self:AttachParent()
  local x0, y0, x1, y1 = Glyphs.Bounds(h)
  local padPx = (cellPx * 3) + 12

  local function frameToPhys(fr)
    if not (fr and fr:IsShown() and fr:GetCenter()) then return nil end
    local cx, cy = fr:GetCenter()
    local scale = (fr:GetEffectiveScale() or 1) / (self.root:GetEffectiveScale() or 1)
    local top = fr:GetTop()
    return floor((cx * scale) / pxToUi + 0.5),
      floor(physH - (cy * scale) / pxToUi + 0.5),
      top and floor(physH - (top * scale) / pxToUi + 0.5) or nil
  end

  local protoWin = _G.ForeverAICompanionProtoWindow
  local activeWin = (protoWin and protoWin:IsShown()) and protoWin or _G.ForeverAICompanionFrame

  -- Target constellation centre in physical pixels (origin top-left, y downward).
  local targetCx = floor(physW * 0.5)
  local targetCy = floor(physH * 0.44)

  if anchor == "portrait" then
    local pb = activeWin and activeWin.portraitBtn
    local px, py = frameToPhys(pb)
    if not px then px, py = frameToPhys(activeWin) end
    if px then
      targetCx, targetCy = px, py
    else
      targetCx = floor(physW * 0.36)
      targetCy = floor(physH * 0.32)
    end
  elseif anchor == "top" then
    targetCx = floor(physW * 0.5)
    targetCy = floor(physH * 0.16) + floor((h.cy - y0) * cellPx)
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
      -- Place the bottom of the arc/ring cleanly just above the window/HUD top edge.
      targetCy = winTopPx - 8 + floor((h.cy - y1) * cellPx)
    else
      targetCx = floor(physW * 0.5)
      targetCy = floor(physH * 0.34)
    end
  end

  local kx = floor(targetCx - h.cx * cellPx + 0.5)
  local ky = floor(targetCy - h.cy * cellPx + 0.5)

  -- Clamp so every keystone + rune cell + quiet socket stays strictly on-screen.
  local minKx = padPx - x0 * cellPx
  local maxKx = physW - padPx - x1 * cellPx
  local minKy = padPx - y0 * cellPx
  local maxKy = physH - padPx - y1 * cellPx
  if minKx <= maxKx then kx = max(minKx, min(maxKx, kx)) end
  if minKy <= maxKy then ky = max(minKy, min(maxKy, ky)) end
  return floor(kx), floor(ky)
end

-- Renders one built beat (opaque hold or alpha-blended transition frame).
-- When `opaqueHold` is true, read cells snap to integer physical pixels at alpha=1.
function Renderer:DrawBeat(built, pal, opts, anim)
  local physW, physH, pxToUi = self:AttachParent()
  local cellPx = opts.cellPx
  local unit = cellPx * pxToUi
  local kx, ky = opts.kx, opts.ky
  local root = self.root

  local prevStrokes = self.usedStrokes
  local prevOutlines = self.usedOutlines
  local prevGlows = self.usedGlows
  local prevMotes = self.usedMotes
  local uS, uO, uG, uM = 0, 0, 0, 0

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

  -- 1. Soft radial glow discs + orbit motes (BACKGROUND — strictly under OVERLAY).
  if opts.showGlow and alpha > 0.02 then
    local breath = 0.78 + 0.22 * sin(tNow * 3.8)
    local h = built.h
    local cxPx = kx + h.cx * cellPx
    local cyPx = ky + h.cy * cellPx

    -- Per-rune dual-ring soft aura (outer faint + inner warm core).
    for i = 1, #built.slots do
      local sl = built.slots[i]
      local sx, sy
      if opaqueHold then
        sx = kx + (sl.x + Glyphs.RUNE_G * 0.5) * cellPx
        sy = ky + (sl.y + Glyphs.RUNE_G * 0.5) * cellPx
      else
        local th = (TAU * sl.angle) / 64 + drAngle
        sx = cxPx + cos(th) * (h.R * cellPx * rScale)
        sy = cyPx + sin(th) * (h.R * cellPx * rScale) + 2 * sin(tNow * 2.6 + i * 1.7)
      end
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

    -- Orbiting motes along the constellation arc/ring.
    local step = h.step
    if step == nil then step = floor(64 / h.N) end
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
  local h = built.h
  local cxPx = kx + h.cx * cellPx
  local cyPx = ky + h.cy * cellPx
  for i = 1, #built.slots do
    local sl = built.slots[i]
    local baseX, baseY
    if opaqueHold then
      baseX = kx + sl.x * cellPx
      baseY = ky + sl.y * cellPx
    else
      local th = (TAU * sl.angle) / 64 + drAngle
      baseX = cxPx + cos(th) * (h.R * cellPx * rScale) - (Glyphs.RUNE_G * cellPx * 0.5)
      baseY = cyPx + sin(th) * (h.R * cellPx * rScale) - (Glyphs.RUNE_G * cellPx * 0.5) + 2 * sin(tNow * 2.6 + i * 1.7)
    end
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
  self.usedStrokes = uS
  self.usedOutlines = uO
  self.usedGlows = uG
  self.usedMotes = uM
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
  local beatOpts = {
    cellPx = opts.cellPx,
    kx = opts.kx,
    ky = opts.ky,
    anchor = opts.anchor,
    showOutline = opts.showOutline,
    showGlow = opts.showGlow,
  }
  local function snapOriginFor(beatIdx)
    if opts.anchor then
      local nx, ny = self:ResolveOrigin(opts.anchor, builtBeats[beatIdx].h, opts.cellPx)
      beatOpts.kx, beatOpts.ky = nx, ny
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
