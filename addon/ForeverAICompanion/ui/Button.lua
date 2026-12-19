-- Minimap button & DaylightUI DataText / Drawer integration (ADR-0010).
-- Exposes b.icon / b.border / b.background on ForeverAICompanionFloatingButton,
-- keeps badge clipped inside 24x24 drawer cells, suppresses hop/reset when
-- drawer-owned, and registers a DaylightUI DataText slot when available.
local _, ns = ...
local L = ns.L
local floor = math.floor

local Button = {}
ns.Button = Button

local min, max = math.min, math.max
local SIZE = 36
local RING = SIZE * 1.62
local DEFAULT_ANGLE = 200
local RADIUS = 5
local atan2 = math.atan2 or math.atan

local SHAPES = {
  ROUND = { true, true, true, true },
  SQUARE = { false, false, false, false },
  ["CORNER-TOPLEFT"] = { false, false, false, true },
  ["CORNER-TOPRIGHT"] = { false, false, true, false },
  ["CORNER-BOTTOMLEFT"] = { false, true, false, false },
  ["CORNER-BOTTOMRIGHT"] = { true, false, false, false },
  ["SIDE-LEFT"] = { false, true, false, true },
  ["SIDE-RIGHT"] = { true, false, true, false },
  ["SIDE-TOP"] = { false, false, true, true },
  ["SIDE-BOTTOM"] = { true, true, false, false },
  ["TRICORNER-TOPLEFT"] = { false, true, true, true },
  ["TRICORNER-TOPRIGHT"] = { true, false, true, true },
  ["TRICORNER-BOTTOMLEFT"] = { true, true, false, true },
  ["TRICORNER-BOTTOMRIGHT"] = { true, true, true, false },
}
local CIRCLE_MASK = "Interface\\CharacterFrame\\TempPortraitAlphaMask"

local function round(frame, texture)
  local mask = frame.CreateMaskTexture and frame:CreateMaskTexture()
  if not mask then return end
  mask:SetTexture(CIRCLE_MASK, "CLAMPTOBLACKADDITIVE", "CLAMPTOBLACKADDITIVE")
  mask:SetAllPoints(texture)
  texture:AddMaskTexture(mask)
end

local function settings()
  ns.db = ns.db or {}
  ns.db.button = ns.db.button or { shown = true }
  return ns.db.button
end

local function place(b, angle)
  local s = settings()
  angle = angle or s.angle or DEFAULT_ANGLE
  b:ClearAllPoints()
  local map = _G.Minimap
  if not map then
    b:SetPoint("TOPRIGHT", UIParent, "TOPRIGHT", -230, -18)
    return
  end
  local rad = math.rad(angle)
  local x, y, q = math.cos(rad), math.sin(rad), 1
  if x < 0 then q = q + 1 end
  if y > 0 then q = q + 2 end
  local shape = SHAPES[GetMinimapShape and GetMinimapShape() or "ROUND"] or SHAPES.ROUND
  local w = (map:GetWidth() / 2) + RADIUS
  local h = (map:GetHeight() / 2) + RADIUS
  if shape[q] then
    x, y = x * w, y * h
  else
    local dw, dh = math.sqrt(2 * w * w) - 10, math.sqrt(2 * h * h) - 10
    x = max(-w, min(x * dw, w))
    y = max(-h, min(y * dh, h))
  end
  b:SetPoint("CENTER", map, "CENTER", x, y)
end

local function cursorAngle()
  local map = _G.Minimap
  local mx, my = map:GetCenter()
  local px, py = GetCursorPosition()
  local scale = map:GetEffectiveScale()
  return math.deg(atan2(py / scale - my, px / scale - mx)) % 360
end

local function setRing(ring, level)
  if ring and ring.SetVertexColor then
    ring:SetVertexColor(min(1, level), min(1, level * 0.95), min(1, level * 0.8))
  end
end

local function rotate(texture, angle)
  if texture and texture.SetRotation then pcall(texture.SetRotation, texture, angle) end
end

function Button:IsInDrawer()
  local b = self.frame
  if not b or not _G.Minimap then return false end
  local parent = b.GetParent and b:GetParent()
  if not parent then return false end
  return parent ~= _G.Minimap and parent ~= UIParent
end

function Button:SyncDrawerLayout()
  local b = self.frame
  if not b then return end
  local inDrawer = self:IsInDrawer()
  if self.badge then
    self.badge:ClearAllPoints()
    if inDrawer then
      -- Fit cleanly inside DaylightUI InfoPanel's 24x24 clipped drawer cell.
      self.badge:SetSize(12, 12)
      self.badge:SetPoint("TOPRIGHT", b, "TOPRIGHT", 0, 0)
    else
      self.badge:SetSize(15, 15)
      self.badge:SetPoint("TOPRIGHT", b, "TOPRIGHT", 1, 1)
    end
  end
  if self.gadgetFrame then
    self.gadgetFrame:SetShown(not inDrawer)
  end
  if inDrawer then
    self.hopUntil = nil
  end
end

function Button:RegisterDataText()
  if not (ns.Theme and ns.Theme.RegisterDataText) then return false end
  self.dataTextRegistered = ns.Theme:RegisterDataText("companion", {
    label = L.DATATEXT_LABEL,
    text = function()
      local p = ns.Personas and ns.Personas:Current()
      local unread, pending = Button:Counts()
      local name = (p and p.name) or "Companion"
      local suffix = pending > 0 and "..." or (unread > 0 and (" +" .. unread) or "")
      return L.DATATEXT_LABEL, name .. suffix
    end,
    tooltip = function(tip)
      local p = ns.Personas and ns.Personas:Current()
      local unread, pending = Button:Counts()
      if tip and tip.Line and p then
        tip.Line(p.fullName or p.name, p.device or "")
      elseif tip and tip.AddLine and p then
        tip:AddLine(p.fullName or p.name)
      end
      if pending > 0 and tip and tip.Line then
        tip.Line(p.tooltipThinking or "", "")
      end
      if unread > 0 and tip and tip.Line then
        tip.Line(string.format(unread == 1 and L.UNREAD_ONE or L.UNREAD_MANY, unread), "")
      end
      if tip and tip.Hint then tip.Hint(L.DATATEXT_HINT) end
    end,
    click = function(arg1, arg2, arg3)
      if type(arg3) == "table" then
        Button.dataSlot = arg3
      elseif type(arg2) == "table" then
        Button.dataSlot = arg2
      elseif type(arg1) == "table" then
        Button.dataSlot = arg1
      end
      local mouse = (type(arg2) == "string" and arg2) or (type(arg3) == "string" and arg3) or "LeftButton"
      if mouse == "RightButton" then
        ns.Chats:New()
        ns.UI:Show()
        ns.UI:Refresh()
        if ns.UI.input and ns.UI.input.SetFocus then ns.UI.input:SetFocus() end
      else
        ns.UI:Toggle()
      end
      if ns.Notify then ns.Notify:HideAll() end
      Button:Update()
    end,
  })
  return self.dataTextRegistered
end

function Button:Init()
  if self.frame then return end
  local map = _G.Minimap
  local b = CreateFrame("Button", "ForeverAICompanionFloatingButton", map or UIParent)
  b:SetSize(SIZE, SIZE)
  b:SetFrameStrata("MEDIUM")
  b:SetFrameLevel(map and ((map:GetFrameLevel() or 0) + 8) or 20)
  b:SetClampedToScreen(true)
  b:EnableMouse(true)
  b:RegisterForClicks("LeftButtonUp", "RightButtonUp")
  b:RegisterForDrag("LeftButton")

  local bg = b:CreateTexture(nil, "BACKGROUND")
  bg:SetTexture("Interface\\Minimap\\UI-Minimap-Background")
  bg:SetSize(SIZE * 0.72, SIZE * 0.72)
  bg:SetPoint("CENTER", 0, 0)
  bg:SetVertexColor(0.07, 0.08, 0.09, 1)

  local icon = b:CreateTexture(nil, "ARTWORK")
  icon:SetSize(SIZE * 0.62, SIZE * 0.62)
  icon:SetPoint("CENTER", 0, 0)
  if icon.SetTexCoord then icon:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
  round(b, icon)

  local ring = b:CreateTexture(nil, "OVERLAY")
  ring:SetTexture("Interface\\Minimap\\MiniMap-TrackingBorder")
  ring:SetSize(RING, RING)
  ring:SetPoint("TOPLEFT", 0, 0)
  setRing(ring, 1)

  b:SetHighlightTexture("Interface\\Minimap\\UI-Minimap-ZoomButton-Highlight")

  -- Expose standard LibDBIcon / DaylightUI Drawer region properties on frame `b`.
  b.icon = icon
  b.border = ring
  b.background = bg

  -- Gadget disc kept tight on bottom-left; hidden when inside 24x24 drawer.
  local gadgetFrame = CreateFrame("Frame", nil, b)
  gadgetFrame:SetSize(14, 14)
  gadgetFrame:SetPoint("BOTTOMLEFT", -2, -2)
  gadgetFrame:SetFrameLevel((b:GetFrameLevel() or 20) + 4)
  local gadgetEdge = gadgetFrame:CreateTexture(nil, "BACKGROUND")
  gadgetEdge:SetAllPoints()
  gadgetEdge:SetColorTexture(0.067, 0.067, 0.082, 1)
  round(gadgetFrame, gadgetEdge)
  local gadget = gadgetFrame:CreateTexture(nil, "ARTWORK")
  gadget:SetPoint("TOPLEFT", 1.5, -1.5)
  gadget:SetPoint("BOTTOMRIGHT", -1.5, 1.5)
  if gadget.SetTexCoord then gadget:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
  round(gadgetFrame, gadget)

  -- Unread badge kept inside bounds (12x12 inside drawer, 15x15 outside).
  local badge = CreateFrame("Frame", nil, b)
  badge:SetSize(15, 15)
  badge:SetPoint("TOPRIGHT", b, "TOPRIGHT", 1, 1)
  badge:SetFrameLevel((b:GetFrameLevel() or 20) + 5)
  local badgeEdge = badge:CreateTexture(nil, "BACKGROUND")
  badgeEdge:SetAllPoints()
  badgeEdge:SetColorTexture(0.067, 0.067, 0.082, 1)
  round(badge, badgeEdge)
  local badgeBg = badge:CreateTexture(nil, "BORDER")
  badgeBg:SetPoint("TOPLEFT", 1.5, -1.5)
  badgeBg:SetPoint("BOTTOMRIGHT", -1.5, 1.5)
  self.badgeBg = badgeBg
  round(badge, badgeBg)
  local badgeText = badge:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  badgeText:SetPoint("CENTER", 0, 0)
  badge:Hide()

  b:SetScript("OnDragStart", function(selfBtn)
    if Button:IsInDrawer() or not _G.Minimap then return end
    selfBtn.dragging = true
    selfBtn.moving = true
    if GameTooltip then GameTooltip:Hide() end
  end)
  b:SetScript("OnDragStop", function(selfBtn)
    if not selfBtn.moving then return end
    selfBtn.moving = false
    settings().angle = floor(cursorAngle() * 10 + 0.5) / 10
    place(selfBtn)
    C_Timer.After(0, function() selfBtn.dragging = false end)
  end)

  b:SetScript("OnClick", function(selfBtn, mouse)
    if selfBtn.dragging then return end
    if mouse == "RightButton" then
      if IsShiftKeyDown and IsShiftKeyDown() then
        Button:SetShown(false)
        print("|cff2ee59dForever AI Next:|r " .. L.BUTTON_HIDDEN)
        return
      end
      ns.Chats:New()
      ns.UI:Show()
      ns.UI:Refresh()
      if ns.UI.input and ns.UI.input.SetFocus then ns.UI.input:SetFocus() end
    else
      ns.UI:Toggle()
    end
    if ns.Notify then ns.Notify:HideAll() end
    Button:Update()
  end)

  b:SetScript("OnEnter", function(selfBtn)
    selfBtn.hovered = true
    if not GameTooltip then return end
    GameTooltip:SetOwner(selfBtn, "ANCHOR_LEFT")
    local p = ns.Personas:Current()
    GameTooltip:AddLine(p.nameColor .. p.name .. "|r  |cff999999· " .. (p.device or p.role) .. "|r")
    local unread, pending = Button:Counts()
    if pending > 0 then GameTooltip:AddLine(p.tooltipThinking, 1, 0.82, 0.35) end
    if unread > 0 then
      GameTooltip:AddLine(string.format(unread == 1 and L.UNREAD_ONE or L.UNREAD_MANY, unread), 0.4, 0.75, 1)
    end
    GameTooltip:AddLine(" ")
    GameTooltip:AddDoubleLine(L.TIP_CLICK, L.TIP_OPEN_CHATS, 1, 1, 1, 0.7, 0.7, 0.7)
    GameTooltip:AddDoubleLine(L.TIP_RIGHT_CLICK, L.TIP_NEW_CHAT, 1, 1, 1, 0.7, 0.7, 0.7)
    if not Button:IsInDrawer() then
      GameTooltip:AddDoubleLine(L.TIP_DRAG, L.TIP_MOVE, 1, 1, 1, 0.7, 0.7, 0.7)
    end
    GameTooltip:AddDoubleLine(L.TIP_SHIFT_RIGHT_CLICK, L.TIP_HIDE, 1, 1, 1, 0.7, 0.7, 0.7)
    GameTooltip:Show()
  end)
  b:SetScript("OnLeave", function(selfBtn)
    selfBtn.hovered = false
    if GameTooltip then GameTooltip:Hide() end
  end)

  local t, angle = 0, 0
  b:SetScript("OnUpdate", function(selfBtn, elapsed)
    elapsed = elapsed or 0
    t = t + elapsed
    local inDrawer = Button:IsInDrawer()
    if selfBtn.moving and not inDrawer then place(selfBtn, cursorAngle()) end
    if Button.thinking then
      local wave = math.abs(math.sin(t * 2.2))
      setRing(ring, 0.5 + 0.5 * wave)
      if not inDrawer then
        angle = (angle - elapsed * 3) % (2 * math.pi)
        rotate(gadget, angle)
      end
    else
      setRing(ring, 1)
      if angle ~= 0 then angle = 0; rotate(gadget, 0) end
    end
    if Button.hopUntil and not inDrawer then
      local left = Button.hopUntil - (GetTime and GetTime() or 0)
      icon:ClearAllPoints()
      if left <= 0 then
        Button.hopUntil = nil
        icon:SetPoint("CENTER", 0, 0)
      else
        icon:SetPoint("CENTER", 0, math.abs(math.sin(left * 9)) * 4 * left)
      end
    elseif inDrawer and Button.hopUntil then
      Button.hopUntil = nil
    end
  end)

  if hooksecurefunc and b.SetParent then
    pcall(hooksecurefunc, b, "SetParent", function() Button:SyncDrawerLayout() end)
  end

  b.hovered, b.dragging, b.moving = false, false, false
  self.frame, self.icon, self.ring, self.gadget = b, icon, ring, gadget
  self.gadgetFrame, self.badge, self.badgeText = gadgetFrame, badge, badgeText

  self:ApplyPersona()
  place(b)
  self:SyncDrawerLayout()
  b:SetShown(settings().shown ~= false)
  self:Update()
  self:RegisterDataText()
  C_Timer.NewTicker(1, function() Button:Update() end)
end

function Button:ApplyPersona()
  if not self.frame then return end
  local p = ns.Personas:Current()
  ns.Personas.SetPortrait(self.icon, p)
  self.gadget:SetTexture(p.gadget)
  local c = p.colors.badge
  self.badgeBg:SetColorTexture(c[1], c[2], c[3], c[4] or 1)
  setRing(self.ring, 1)
end

function Button:Counts()
  local unread, pending = 0, 0
  local curKey = ns.Chats and ns.Chats.CharKey and ns.Chats.CharKey()
  for _, chat in ipairs(ns.db and ns.db.chats or {}) do
    if not chat.fieldNotes or not chat.charKey or chat.charKey == curKey then
      if chat.unread then unread = unread + 1 end
      for _, m in ipairs(chat.messages or {}) do
        if m.status == "pending" then pending = pending + 1 end
      end
    end
  end
  return unread, pending
end

function Button:Update()
  if not self.frame then return end
  self:SyncDrawerLayout()
  local unread, pending = self:Counts()
  self.thinking = pending > 0
  if unread > 0 then
    self.badgeText:SetText(unread > 9 and "9+" or tostring(unread))
    self.badge:Show()
  else
    self.badge:Hide()
  end
end

function Button:Celebrate()
  if not self:IsInDrawer() then
    self.hopUntil = (GetTime and GetTime() or 0) + 0.6
  else
    self.hopUntil = nil
  end
  self:Update()
end

function Button:SetShown(shown)
  settings().shown = shown and true or false
  if self.frame then self.frame:SetShown(shown) end
end

function Button:Toggle()
  self:SetShown(not (self.frame and self.frame:IsShown()))
end

function Button:Reset()
  local s = settings()
  s.angle = nil
  s.point, s.relPoint, s.x, s.y = nil, nil, nil, nil
  if self.frame and not self:IsInDrawer() then
    place(self.frame)
  end
  self:SyncDrawerLayout()
  self:SetShown(true)
end
