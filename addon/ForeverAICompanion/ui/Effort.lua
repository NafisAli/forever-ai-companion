-- In-game Effort button, floating picker panel, plain fallback, and pluggable
-- Effort Look registry (ADR-0022).
--
-- Everything except look-specific art lives here and in ui/EffortDraw.lua.
-- A look plugs in via `ns.Effort:RegisterLook(id, def)` as one removable file,
-- ui/effort/<slug>.lua, and a Persona names it (`effortLook`, ADR-0023).
-- Outside 3..5 levels, when the Persona's look is unset or not registered, or
-- when its game textures are missing on this client, the picker shows the
-- plain level bar and list.
local _, ns = ...
local L = ns.L

local floor, ceil, max, min = math.floor, math.ceil, math.max, math.min

local Effort = {}
ns.Effort = Effort

local BTN_SIZE = 24
local BURST_DUR = 0.65
local PANEL_W = 350
local ART_W, ART_H = 324, 116 -- every look's picture (the panel minus its insets)
local PLAIN_ROW_H = 26
local PLAIN_ROW_GAP = 2
local PLAIN_LIST_PAD = 6
local HEADER_H = 20
local SECTION_GAP = 7
local HELP_LINK_H = 16
local BULLET_INDENT = 15
local BULLET_GAP = 4

Effort.looks = {}
Effort.lookOrder = {}
Effort.helpOpen = false
Effort.btnDrawCount = 0
Effort.panelDrawCount = 0
Effort.hovered = nil
Effort.prevLevel = 0
Effort.changedAt = 0
Effort.burstAt = nil
Effort.burstDur = BURST_DUR

local function nowTime()
  return GetTime and GetTime() or 0
end

local function personaName()
  local p = ns.Personas and ns.Personas:Current()
  return (p and p.name) or "Fizzi"
end

local function measureTextHeight(fs, text, width, fallback)
  if type(fs) ~= "table" then return fallback or 17 end
  if fs.SetWidth then fs:SetWidth(max(20, width)) end
  fs:SetText(text or "")
  local ok, h = pcall(fs.GetStringHeight, fs)
  h = ok and tonumber(h) or 0
  if h and h > 1 then return ceil(h) end
  return fallback or 17
end

local function measureTextWidth(fs, text, fallback)
  if type(fs) ~= "table" then return fallback or (#(text or "") * 6) end
  local fn = fs.GetUnboundedStringWidth or fs.GetStringWidth
  if type(fn) ~= "function" then return fallback or (#(text or "") * 6) end
  local ok, w = pcall(fn, fs)
  w = ok and tonumber(w) or 0
  if w and w > 0 then return ceil(w) end
  return fallback or (#(text or "") * 6)
end

-- ---- Look plugin registry --------------------------------------------------

function Effort:RegisterLook(id, def)
  if type(id) ~= "string" or id == "" or type(def) ~= "table" then return nil end
  def.id = id
  local ED = ns.EffortDraw
  if ED and ED.Tex then
    if type(def.textures) == "table" then ED.Tex.Register(def.textures) end
    if type(def.halfTextures) == "table" then
      for k, v in pairs(def.halfTextures) do ED.Tex.RegisterHalf(k, v) end
    end
  end
  if not self.looks[id] then
    self.lookOrder[#self.lookOrder + 1] = id
  end
  self.looks[id] = def
  if self.btn then self:Refresh() end
  return def
end

function Effort:UnregisterLook(id)
  if not self.looks[id] then return false end
  self.looks[id] = nil
  for i = #self.lookOrder, 1, -1 do
    if self.lookOrder[i] == id then
      table.remove(self.lookOrder, i)
    end
  end
  if self.btn then
    if self.btnCanvas then self.btnCanvas:clear() end
    if self.artCanvas then self.artCanvas:clear() end
    self:Refresh()
  end
  return true
end

-- Every registered look in registration order, as a fresh { id, name } list.
function Effort:RegisteredLooks()
  local out = {}
  for i, id in ipairs(self.lookOrder) do
    out[i] = { id = id, name = self.looks[id].name or id }
  end
  return out
end

function Effort:IsLookTexturesAvailable(look)
  if type(look) ~= "table" then return false end
  local ED = ns.EffortDraw
  if not (ED and ED.Tex) then return false end
  if type(look.requiredGameTextures) == "table" and #look.requiredGameTextures > 0 then
    return ED.Tex.AllAvailable(look.requiredGameTextures)
  end
  if type(look.textures) == "table" then
    for _, entry in pairs(look.textures) do
      local path = type(entry) == "table" and entry[1] or entry
      if type(path) == "string" and not ED.Tex.GamePathExists(path) then
        return false
      end
    end
  end
  return true
end

-- The Persona's look, or nil for the plain bar and list: its id is unset or not
-- registered, or its game pictures don't exist. Never another Persona's look.
function Effort:CurrentLookId()
  local p = ns.Personas and ns.Personas:Current()
  local id = p and p.effortLook
  local look = id and self.looks[id]
  if look and self:IsLookTexturesAvailable(look) then return id end
  return nil
end

function Effort:CurrentLook()
  local id = self:CurrentLookId()
  return id and self.looks[id] or nil
end

-- Returns the look to draw for `spec`, or nil for the plain list/bar fallback.
function Effort:ActiveLookForSpec(spec)
  if not (spec and spec.available) then return nil end
  local n = #(spec.levels or {})
  if n < 3 or n > 5 then return nil end
  return self:CurrentLook()
end

-- ---- State & copy helpers --------------------------------------------------

function Effort:CurrentChat()
  if not (ns.Chats and ns.db) then return nil end
  return ns.Chats:Get(ns.db.currentChat)
end

function Effort:Resolve()
  if not ns.Chats or not ns.Chats.ResolveEffort then
    return { available = false, levels = {} }
  end
  return ns.Chats:ResolveEffort(self:CurrentChat())
end

function Effort:IsAvailable()
  local spec = self:Resolve()
  return spec.available == true and #(spec.levels or {}) > 0
end

function Effort:IsThinking()
  local chat = self:CurrentChat()
  local msgs = chat and chat.messages
  local last = msgs and msgs[#msgs]
  return (type(last) == "table" and last.status == "pending") and true or false
end

function Effort:IsBurstActive(now)
  if not self.burstAt then return false end
  local t = now or nowTime()
  return (t - self.burstAt) < self.burstDur
end

function Effort:MotionOn()
  local tok = ns.Theme and ns.Theme.EffortTokens and ns.Theme:EffortTokens()
  if not tok then return true end
  return tok.motionOn == true
end

function Effort:IsOpen()
  return self.panel ~= nil and self.panel:IsShown() == true
end

function Effort:SentenceFor(spec, levelIndex)
  local levels = (spec and spec.levels) or {}
  local n = #levels
  local d = spec and spec.defaultIndex or nil
  levelIndex = tonumber(levelIndex) or 0

  if levelIndex >= 1 and levelIndex <= n then
    local lvl = levels[levelIndex]
    if type(lvl) == "table" and type(lvl.desc) == "string" and lvl.desc ~= "" then
      return lvl.desc
    end
  end

  if levelIndex < 1 then
    return L.EFFORT_SENTENCE_AUTO
  end
  if not d then
    return string.format(L.EFFORT_SENTENCE_UNKNOWN_DEFAULT, personaName())
  end
  if levelIndex < d then
    return L.EFFORT_SENTENCE_LOW
  end
  if levelIndex == d then
    return L.EFFORT_SENTENCE_DEFAULT
  end
  local m = ns.EffortDraw.Mood(levelIndex, n, d)
  if m.s >= 0.999 then
    return L.EFFORT_SENTENCE_OVER_MAX
  elseif levelIndex - d == 1 then
    return L.EFFORT_SENTENCE_OVER_1
  end
  return L.EFFORT_SENTENCE_OVER_2
end

function Effort:HelpBullets(spec)
  local hasDefault = (spec and spec.defaultIndex ~= nil)
  return hasDefault and L.EFFORT_HELP_DEFAULT or L.EFFORT_HELP_UNKNOWN
end

-- ---- Draw options & plain button art ---------------------------------------

function Effort:BuildDrawState(spec, now)
  local ED = ns.EffortDraw
  local tok = ns.Theme:EffortTokens()
  local levels = (spec and spec.levels) or {}
  local n = #levels
  local d = spec and spec.defaultIndex or nil
  local L_idx = (spec and spec.index) or 0
  ED.SetContext(n, d, L_idx)
  ED.fx.strain(0, "v") -- no tint carried over from an earlier draw or look

  local t = now or nowTime()
  local boom = 0
  if self.burstAt then
    local u = (t - self.burstAt) / self.burstDur
    if u >= 1 then
      self.burstAt = nil
    elseif u > 0 then
      boom = u
    end
  end

  return {
    n = n,
    L = L_idx,
    d = d,
    F = self.prevLevel or L_idx,
    dt = max(0, t - (self.changedAt or t)),
    t = t,
    think = self:IsThinking(),
    hv = self.hovered,
    boom = boom,
    light = self:IsOpen() and ED.fx.hex(tok.accentHex) or nil,
    bars = true,
    isBlizzard = tok.isBlizzard,
    theme = tok.isBlizzard and "bz" or "day",
  }
end

local function drawPlainButton(c, o)
  local ED = ns.EffortDraw
  local fx = ED.fx
  local m = ED.Mood(o.L, o.n, o.d)
  local s, low, prime, auto = m.s, m.k == "low", m.k == "prime", m.k == "auto"

  ED.Plate(c, o.light, o.isBlizzard)
  local bg = s > 0 and fx.mix("#201008", "#2d0704", s)
    or prime and "#22170a"
    or auto and "#18130c"
    or "#13100d"
  c:rect(3, 0, 0, 24, 24, bg)
  c:grad(4, 0, 0, 24, 2, "V", "#ffffff", 0.24, "#ffffff", 0)

  -- Simple stepped level bars above the pip strip so the plain button still
  -- conveys calm -> gold default -> strained orange/red at a glance.
  local n = o.n
  if n > 0 then
    local barAreaW = 16
    local gap = n > 6 and 1 or 2
    local bw = max(1.5, (barAreaW - gap * (n - 1)) / n)
    local x0 = 12 - (n * bw + (n - 1) * gap) / 2
    local pulse = (o.think and not low)
      and (s > 0 and ED.Dip(o.t, ED.Worse(s, true)) or ED.Flame(o.t))
      or 1
    if o.think then
      local gc = s > 0 and fx.mix("#ff8c28", "#ff3410", s) or fx.hex("#ffb848")
      c:put(5, "glow", 12, 10, 24, 20, (low and 0.25 or 0.55) * pulse, gc, true)
    end
    for i = 1, n do
      local frac = n > 1 and (i - 1) / (n - 1) or 1
      local bh = 4 + floor(frac * 7 + 0.5)
      local bx = x0 + (i - 1) * (bw + gap)
      local by = 15 - bh
      local ms = ED.Mood(i, n, o.d).s
      local on = i <= o.L
      local col
      if auto then
        col = "#b98a43"
      elseif on then
        col = ms > 0 and fx.mix("#ff9c50", "#ff381c", max(0, (ms - 0.35) / 0.65)) or "#ffd75e"
      else
        col = ms > 0 and "#4a2a20" or "#473f36"
      end
      c:rect(6 + i, bx, by, bw, bh, col, (on or auto) and pulse or 0.9)
    end
  end

  ED.Pips(c, 30, o.L, o.n, o.d)
  ED.Boom(c, 40, o.boom, 12, 12)
end

-- ---- Button creation & zero-cost-at-rest driver ----------------------------

function Effort:CreateButton(parent)
  if self.btn then return self.btn end
  local btn = CreateFrame("Button", "ForeverAICompanionEffortButton", parent)
  btn:SetSize(BTN_SIZE, BTN_SIZE)
  btn:EnableMouse(true)
  btn:Hide()

  local canvas = ns.EffortDraw.NewCanvas(btn, BTN_SIZE, BTN_SIZE, false)
  canvas.root:SetPoint("TOPLEFT", btn, "TOPLEFT", 0, 0)
  if canvas.root.EnableMouse then canvas.root:EnableMouse(false) end

  btn:SetScript("OnClick", function() Effort:Toggle() end)
  btn:SetScript("OnEnter", function(selfBtn)
    if Effort:IsOpen() or not GameTooltip then return end
    local spec = Effort:Resolve()
    if not spec.available then return end
    local lvlName = (spec.level and spec.level.name) or L.EFFORT_AUTOMATIC
    GameTooltip:SetOwner(selfBtn, "ANCHOR_TOP")
    GameTooltip:SetText(string.format(L.EFFORT_TIP_TITLE, lvlName), 1, 1, 1)
    GameTooltip:AddLine(string.format(L.EFFORT_TIP_DESC, personaName()), 0.92, 0.88, 0.80, true)
    GameTooltip:AddLine(L.EFFORT_TIP_CLICK, 1, 0.82, 0, true)
    GameTooltip:Show()
  end)
  btn:SetScript("OnLeave", function()
    if GameTooltip then GameTooltip:Hide() end
  end)
  btn:HookScript("OnHide", function()
    Effort:SyncButtonDriver()
  end)

  self.btn = btn
  self.btnCanvas = canvas
  self:EnsureScaleListener()
  return btn
end

function Effort:DrawButton(now)
  if not (self.btn and self.btnCanvas) then return false end
  local spec = self:Resolve()
  if not spec.available then
    self.btnCanvas:clear()
    return false
  end
  local o = self:BuildDrawState(spec, now)
  local look = self:ActiveLookForSpec(spec)
  self.btnCanvas:measure()
  if look and type(look.btn) == "function" then
    look.btn(self.btnCanvas, o)
  else
    drawPlainButton(self.btnCanvas, o)
  end
  self.btnCanvas:done()
  self.btnDrawCount = self.btnDrawCount + 1
  return true
end

function Effort:SyncButtonDriver()
  local btn = self.btn
  if not btn then return end
  local active = btn:IsShown()
    and self:IsAvailable()
    and self:MotionOn()
    and (self:IsThinking() or self:IsBurstActive())
  if active then
    if not self.btnTicking then
      self.btnTicking = true
      btn:SetScript("OnUpdate", function()
        local t = nowTime()
        Effort:DrawButton(t)
        Effort:SyncButtonDriver()
      end)
    end
  elseif self.btnTicking then
    self.btnTicking = false
    btn:SetScript("OnUpdate", nil)
  end
end

function Effort:TriggerBurst()
  if not (self.btn and self.btn:IsShown() and self:IsAvailable()) then return false end
  if not self:MotionOn() then return false end
  self.burstAt = nowTime()
  self:DrawButton(self.burstAt)
  self:SyncButtonDriver()
  return true
end

-- ---- Panel construction ----------------------------------------------------

local function makeHeaderResetButton(parent, onClick)
  local btn = CreateFrame("Button", nil, parent)
  btn:SetHeight(18)
  btn.text = ns.Theme:CreateEffortText(btn, 12, ns.Theme:EffortTokens().accent, "RIGHT")
  btn.text:SetPoint("RIGHT", 0, 0)
  if btn.text.SetWordWrap then btn.text:SetWordWrap(false) end
  btn:SetScript("OnClick", function(s)
    if s.clickable and onClick then onClick() end
  end)
  btn:SetScript("OnEnter", function(s)
    if s.clickable then ns.Theme.Ink(s.text, ns.Theme:EffortTokens().hover) end
  end)
  btn:SetScript("OnLeave", function(s)
    local tok = ns.Theme:EffortTokens()
    ns.Theme.Ink(s.text, s.clickable and tok.accent or tok.label)
  end)
  return btn
end

local function makeHelpToggle(parent, onClick)
  local btn = CreateFrame("Button", nil, parent)
  btn:SetHeight(HELP_LINK_H)
  btn.chevron = btn:CreateTexture(nil, "ARTWORK")
  btn.chevron:SetSize(12, 12)
  btn.chevron:SetPoint("LEFT", 0, 0)
  btn.text = ns.Theme:CreateEffortText(btn, 13, ns.Theme:EffortTokens().accent, "LEFT")
  btn.text:SetPoint("LEFT", btn.chevron, "RIGHT", 4, 0)
  btn.text:SetText(L.EFFORT_HOW_IT_WORKS)
  if btn.text.SetWordWrap then btn.text:SetWordWrap(false) end
  btn:SetScript("OnClick", onClick)
  btn:SetScript("OnEnter", function(s) ns.Theme.Ink(s.text, ns.Theme:EffortTokens().hover) end)
  btn:SetScript("OnLeave", function(s) ns.Theme.Ink(s.text, ns.Theme:EffortTokens().accent) end)
  return btn
end

function Effort:BuildPanel()
  if self.panel then return self.panel end
  local T = ns.Theme
  local tok = T:EffortTokens()
  local ED = ns.EffortDraw

  local p = T:CreateEffortPanelShell("ForeverAICompanionEffortPanel", {
    strata = "HIGH",
    onRefresh = function()
      if Effort.panel then Effort:Refresh() end
    end,
  })
  p:SetSize(PANEL_W, 220)

  -- Hidden measure FontStrings for exact height reservation across all levels.
  p.measureStd = T:CreateEffortText(p, 13, tok.sentence, "LEFT")
  if p.measureStd.SetWordWrap then p.measureStd:SetWordWrap(true) end
  p.measureStd:Hide()
  -- 1. Standard header (20px high)
  local stdHeader = CreateFrame("Frame", nil, p)
  stdHeader:SetHeight(HEADER_H)
  stdHeader.title = T:CreateEffortText(stdHeader, 15, tok.title, "LEFT")
  stdHeader.title:SetPoint("LEFT", 0, 0)
  stdHeader.title:SetText(L.EFFORT_TITLE)
  stdHeader.chip = T:CreateEffortChip(stdHeader)
  stdHeader.chip:SetPoint("LEFT", stdHeader.title, "RIGHT", 8, 0)
  stdHeader.resetBtn = makeHeaderResetButton(stdHeader, function() Effort:ResetToDefault() end)
  stdHeader.resetBtn:SetPoint("RIGHT", 0, 0)
  p.stdHeader = stdHeader

  -- 2. Art container (for 3..5 levels with the Persona's look)
  local artBox = CreateFrame("Frame", nil, p)
  artBox:SetSize(ART_W, ART_H)
  T:StyleEffortArtFrame(artBox)
  local artCanvas = ED.NewCanvas(artBox, ART_W, ART_H, true)
  artCanvas.root:SetPoint("TOPLEFT", artBox, "TOPLEFT", 0, 0)
  if artCanvas.root.EnableMouse then artCanvas.root:EnableMouse(false) end
  local hitOverlay = CreateFrame("Frame", nil, artBox)
  hitOverlay:SetAllPoints(artBox)
  hitOverlay:SetFrameLevel((artBox:GetFrameLevel() or 1) + 20)
  -- Level names at a large text size end below the picture: the box then grows under it.
  artBox.foot = artBox:CreateTexture(nil, "BACKGROUND")
  artBox.foot:SetPoint("BOTTOMLEFT", artBox, "BOTTOMLEFT", 0, 0)
  artBox.foot:SetColorTexture(0.04, 0.03, 0.02, 1)
  artBox.canvas = artCanvas
  artBox.hitOverlay = hitOverlay
  artBox.hits = {}
  artBox:Hide()
  p.artBox = artBox
  self.artCanvas = artCanvas

  -- 3. Plain list container (fallback: no look, <3 or >5 levels, or missing game textures)
  local listBox = CreateFrame("Frame", nil, p)
  listBox:SetSize(ART_W, ART_H)
  listBox.bg = listBox:CreateTexture(nil, "BACKGROUND")
  listBox.bg:SetAllPoints()
  T.PaintColor(listBox.bg, tok.listBg)
  T:StyleEffortArtFrame(listBox)
  listBox.rows = {}
  listBox:Hide()
  p.listBox = listBox

  -- 4. Body (sentence / help + help link)
  local bodyBox = CreateFrame("Frame", nil, p)
  bodyBox.sentenceFS = T:CreateEffortText(bodyBox, 13, tok.sentence, "LEFT")
  bodyBox.sentenceFS:SetPoint("TOPLEFT", 0, 0)
  if bodyBox.sentenceFS.SetWordWrap then bodyBox.sentenceFS:SetWordWrap(true) end
  if bodyBox.sentenceFS.SetJustifyV then bodyBox.sentenceFS:SetJustifyV("TOP") end
  bodyBox.helpBox = CreateFrame("Frame", nil, bodyBox)
  bodyBox.helpBox:SetPoint("TOPLEFT", 0, 0)
  bodyBox.helpBox.items = {}
  bodyBox.helpBox:Hide()
  bodyBox.helpBtn = makeHelpToggle(bodyBox, function() Effort:ToggleHelp() end)
  p.bodyBox = bodyBox

  p:HookScript("OnShow", function()
    if GameTooltip then GameTooltip:Hide() end
    Effort:DrawButton()
    Effort:SyncPanelDriver()
  end)
  p:HookScript("OnHide", function()
    Effort.hovered = nil
    Effort:SyncPanelDriver()
    Effort:DrawButton()
    if GameTooltip then GameTooltip:Hide() end
  end)

  self.panel = p
  return p
end

-- ---- Panel layout, text measurement, and rendering -------------------------

local function ensurePlainRow(listBox, i)
  local row = listBox.rows[i]
  if row then return row end
  local T = ns.Theme
  local tok = T:EffortTokens()
  row = CreateFrame("Button", nil, listBox)
  row:SetHeight(PLAIN_ROW_H)
  row.bg = row:CreateTexture(nil, "BACKGROUND")
  row.bg:SetAllPoints()
  row.dot = row:CreateTexture(nil, "ARTWORK")
  row.dot:SetSize(8, 8)
  row.dot:SetPoint("LEFT", 10, 0)
  row.dot:SetTexture(ns.EffortDraw.Tex.Get("dot")[1])
  row.defTag = T:CreateEffortText(row, 10.5, tok.accent, "RIGHT")
  row.defTag:SetPoint("RIGHT", -10, 0)
  row.defTag:SetText(L.EFFORT_DEFAULT_TAG)
  if row.defTag.SetWordWrap then row.defTag:SetWordWrap(false) end
  row.nameFS = T:CreateEffortText(row, 12.5, tok.label, "LEFT")
  row.nameFS:SetPoint("LEFT", row.dot, "RIGHT", 8, 0)
  row.nameFS:SetPoint("RIGHT", row.defTag, "LEFT", -8, 0)
  if row.nameFS.SetWordWrap then row.nameFS:SetWordWrap(false) end
  row:SetScript("OnEnter", function(s)
    Effort.hovered = s.levelIndex
    Effort:RefreshPanelVisuals()
  end)
  row:SetScript("OnLeave", function(s)
    if Effort.hovered == s.levelIndex then Effort.hovered = nil end
    Effort:RefreshPanelVisuals()
  end)
  row:SetScript("OnClick", function(s)
    Effort:PickLevel(s.levelIndex)
  end)
  listBox.rows[i] = row
  return row
end

local function ensureArtHit(artBox, i)
  local hit = artBox.hits[i]
  if hit then return hit end
  local T = ns.Theme
  local tok = T:EffortTokens()
  hit = CreateFrame("Button", nil, artBox.hitOverlay)
  hit.nameFS = T:CreateEffortText(hit, 12.5, tok.label, "CENTER")
  if hit.nameFS.SetWordWrap then hit.nameFS:SetWordWrap(false) end
  hit.defFS = T:CreateEffortText(hit, 10.5, tok.accent, "CENTER")
  hit.defFS:SetText(L.EFFORT_DEFAULT_TAG)
  if hit.defFS.SetWordWrap then hit.defFS:SetWordWrap(false) end
  hit.rankFS = T:CreateEffortText(hit, 10, tok.picked, "CENTER")
  if hit.rankFS.SetWordWrap then hit.rankFS:SetWordWrap(false) end
  hit.rankFS:Hide()
  hit:SetScript("OnEnter", function(s)
    Effort.hovered = s.levelIndex
    Effort:RefreshPanelVisuals()
  end)
  hit:SetScript("OnLeave", function(s)
    if Effort.hovered == s.levelIndex then Effort.hovered = nil end
    Effort:RefreshPanelVisuals()
  end)
  hit:SetScript("OnClick", function(s)
    Effort:PickLevel(s.levelIndex)
  end)
  artBox.hits[i] = hit
  return hit
end

local function layoutHelpBullets(helpBox, bullets, width, tok)
  local T = ns.Theme
  local y = 0
  local textW = max(40, width - BULLET_INDENT)
  for i, line in ipairs(bullets) do
    local item = helpBox.items[i]
    if not item then
      item = CreateFrame("Frame", nil, helpBox)
      item.bullet = T:CreateEffortText(item, 12.5, tok.accent, "LEFT")
      item.bullet:SetPoint("TOPLEFT", 2, 0)
      item.bullet:SetText("-")
      item.text = T:CreateEffortText(item, 12.5, tok.help, "LEFT")
      item.text:SetPoint("TOPLEFT", BULLET_INDENT, 0)
      if item.text.SetWordWrap then item.text:SetWordWrap(true) end
      if item.text.SetJustifyV then item.text:SetJustifyV("TOP") end
      helpBox.items[i] = item
    end
    T:ApplyEffortFontSize(item.bullet, 12.5)
    T:ApplyEffortFontSize(item.text, 12.5)
    T.Ink(item.bullet, tok.accent)
    T.Ink(item.text, tok.help)
    local h = measureTextHeight(item.text, line, textW, 16)
    item:ClearAllPoints()
    item:SetPoint("TOPLEFT", helpBox, "TOPLEFT", 0, -y)
    item:SetSize(width, h)
    item.text:SetWidth(textW)
    item:Show()
    y = y + h + BULLET_GAP
  end
  for i = #bullets + 1, #helpBox.items do
    helpBox.items[i]:Hide()
  end
  local totalH = max(0, y - (y > 0 and BULLET_GAP or 0))
  helpBox:SetSize(width, totalH)
  return totalH
end

-- Measures the tallest sentence across EVERY level of this model (plus
-- Automatic when default is unknown) so the panel never changes height when
-- switching levels.
function Effort:ReserveSentenceHeight(spec, width)
  local fs = self.panel.measureStd
  ns.Theme:ApplyEffortFontSize(fs, 13)
  local maxH = 34
  local n = #(spec.levels or {})
  for i = 1, n do
    local h = measureTextHeight(fs, self:SentenceFor(spec, i), width, maxH)
    if h > maxH then maxH = h end
  end
  if not spec.defaultIndex then
    local h = measureTextHeight(fs, self:SentenceFor(spec, 0), width, maxH)
    if h > maxH then maxH = h end
  end
  return maxH + 2
end

local function configureResetButton(btn, spec, tok)
  local d = spec.defaultIndex
  local L_idx = spec.index or 0
  if d and L_idx == d then
    btn.clickable = false
    btn.text:SetText(L.EFFORT_HEADER_DEFAULT)
    ns.Theme.Ink(btn.text, tok.label)
    btn:SetWidth(max(40, measureTextWidth(btn.text, L.EFFORT_HEADER_DEFAULT, 44) + 4))
    btn:Show()
  elseif d then
    local defName = (spec.defaultLevel and spec.defaultLevel.name) or spec.default or ""
    local txt = string.format(L.EFFORT_RESET_TO, defName)
    btn.clickable = true
    btn.text:SetText(txt)
    ns.Theme.Ink(btn.text, tok.accent)
    btn:SetWidth(max(50, measureTextWidth(btn.text, txt, 90) + 4))
    btn:Show()
  elseif L_idx >= 1 then
    btn.clickable = true
    btn.text:SetText(L.EFFORT_RESET_AUTO)
    ns.Theme.Ink(btn.text, tok.accent)
    btn:SetWidth(max(60, measureTextWidth(btn.text, L.EFFORT_RESET_AUTO, 108) + 4))
    btn:Show()
  else
    btn.clickable = false
    btn:Hide()
  end
end

-- Computes panel geometry and text layout for the current spec and look.
function Effort:LayoutPanel()
  local p = self.panel
  if not p then return end
  local spec = self:Resolve()
  if not spec.available then
    self:Close()
    return
  end

  local T = ns.Theme
  local ED = ns.EffortDraw
  local tok = T:EffortTokens()
  local pad = tok.panelInset
  local look = self:ActiveLookForSpec(spec)
  local levels = spec.levels or {}
  local n = #levels
  local d = spec.defaultIndex
  local L_idx = spec.index or 0
  local mood = ED.Mood(L_idx, n, d)

  local innerW = PANEL_W - pad * 2
  local lvlName = (spec.level and spec.level.name) or L.EFFORT_AUTOMATIC

  -- Header chip/name colour: gold at default, orange-to-red under strain, normal otherwise.
  local chipColor
  if mood.s > 0 then
    local wc = ED.Warn(mood.s)
    chipColor = { wc[1], wc[2], wc[3], 1 }
  elseif mood.k == "prime" then
    chipColor = tok.chipDefault
  else
    chipColor = tok.chipNormal
  end

  p.stdHeader:ClearAllPoints()
  p.stdHeader:SetPoint("TOPLEFT", p, "TOPLEFT", pad, -pad)
  p.stdHeader:SetSize(innerW, HEADER_H)
  T:ApplyEffortFontSize(p.stdHeader.title, 15)
  T:ApplyEffortFontSize(p.stdHeader.chip.text, 12)
  T:ApplyEffortFontSize(p.stdHeader.resetBtn.text, 12)
  T.Ink(p.stdHeader.title, tok.title)
  p.stdHeader.chip:SetState(lvlName, chipColor, mood.s)
  configureResetButton(p.stdHeader.resetBtn, spec, tok)

  local contentTopY = pad + HEADER_H + SECTION_GAP
  local middleH
  if look then
    p.listBox:Hide()
    p.artBox:ClearAllPoints()
    p.artBox:SetPoint("TOPLEFT", p, "TOPLEFT", pad, -contentTopY)
    T:StyleEffortArtFrame(p.artBox)
    p.artBox:Show()
    middleH = self:LayoutArtHits(look, spec, tok)
  else
    p.artBox:Hide()
    local rowH = max(PLAIN_ROW_H, ceil(measureTextHeight(p.measureStd, "Ag", innerW, 14) + 10))
    local listH = PLAIN_LIST_PAD * 2 + n * rowH + max(0, n - 1) * PLAIN_ROW_GAP
    p.listBox:ClearAllPoints()
    p.listBox:SetPoint("TOPLEFT", p, "TOPLEFT", pad, -contentTopY)
    p.listBox:SetSize(innerW, listH)
    T.PaintColor(p.listBox.bg, tok.listBg)
    T:StyleEffortArtFrame(p.listBox)
    self:LayoutPlainRows(spec, tok, innerW, rowH)
    p.listBox:Show()
    middleH = listH
  end

  local bodyTopY = contentTopY + middleH + 9
  p.bodyBox:ClearAllPoints()
  p.bodyBox:SetPoint("TOPLEFT", p, "TOPLEFT", pad, -bodyTopY)
  T:ApplyEffortFontSize(p.bodyBox.sentenceFS, 13)
  T:ApplyEffortFontSize(p.bodyBox.helpBtn.text, 13)
  T:StyleDrawerChevron(p.bodyBox.helpBtn.chevron, self.helpOpen)
  T.Ink(p.bodyBox.helpBtn.text, tok.accent)

  local reservedSentH = self:ReserveSentenceHeight(spec, innerW)
  local slotH
  if self.helpOpen then
    p.bodyBox.sentenceFS:Hide()
    local helpH = layoutHelpBullets(p.bodyBox.helpBox, self:HelpBullets(spec), innerW, tok)
    p.bodyBox.helpBox:Show()
    slotH = max(reservedSentH, helpH)
  else
    p.bodyBox.helpBox:Hide()
    p.bodyBox.sentenceFS:SetWidth(innerW)
    p.bodyBox.sentenceFS:SetText(self:SentenceFor(spec, L_idx))
    T.Ink(p.bodyBox.sentenceFS, tok.sentence)
    p.bodyBox.sentenceFS:Show()
    slotH = reservedSentH
  end

  local helpBtnW = measureTextWidth(p.bodyBox.helpBtn.text, L.EFFORT_HOW_IT_WORKS, 120) + 20
  p.bodyBox.helpBtn:ClearAllPoints()
  p.bodyBox.helpBtn:SetPoint("TOPLEFT", p.bodyBox, "TOPLEFT", 0, -(slotH + 6))
  p.bodyBox.helpBtn:SetWidth(helpBtnW)
  local bodyH = slotH + 6 + HELP_LINK_H
  p.bodyBox:SetSize(innerW, bodyH)
  p.bodyBox:Show()

  p:SetSize(PANEL_W, bodyTopY + bodyH + pad)
  if p.SyncShellTexCoords then p:SyncShellTexCoords() end
  self:PositionPanel()
end

function Effort:LayoutPlainRows(spec, tok, listW, rowH)
  local listBox = self.panel.listBox
  local ED = ns.EffortDraw
  local T = ns.Theme
  local levels = spec.levels or {}
  local n = #levels
  local d = spec.defaultIndex
  local L_idx = spec.index or 0
  local rowW = max(40, listW - PLAIN_LIST_PAD * 2)

  for i = 1, n do
    local lvl = levels[i]
    local row = ensurePlainRow(listBox, i)
    row.levelIndex = i
    row:ClearAllPoints()
    row:SetPoint("TOPLEFT", listBox, "TOPLEFT", PLAIN_LIST_PAD, -(PLAIN_LIST_PAD + (i - 1) * (rowH + PLAIN_ROW_GAP)))
    row:SetSize(rowW, rowH)

    T:ApplyEffortFontSize(row.nameFS, 12.5)
    T:ApplyEffortFontSize(row.defTag, 10.5)
    local isPicked = (i == L_idx)
    local isHovered = (i == self.hovered)
    local isDef = (d ~= nil and i == d)
    local m = ED.Mood(i, n, d)

    if isPicked then
      T.PaintColor(row.bg, m.s > 0 and tok.rowPickedStrain or tok.rowPicked)
    elseif isHovered then
      T.PaintColor(row.bg, tok.rowHover)
    else
      T.PaintColor(row.bg, { 0, 0, 0, 0 })
    end

    -- Status dot colour: calm / gold / strained (never strained if default unknown).
    local dotCol
    if L_idx < 1 then
      dotCol = ED.fx.hex("#b98a43")
    elseif i <= L_idx then
      dotCol = m.s > 0 and ED.Warn(m.s) or ED.fx.hex("#ffd75e")
    else
      dotCol = m.s > 0 and ED.fx.hex("#5c362a") or ED.fx.hex("#554c42")
    end
    if row.dot.SetVertexColor then
      row.dot:SetVertexColor(dotCol[1], dotCol[2], dotCol[3], (i <= L_idx or L_idx < 1) and 1 or 0.7)
    end

    row.nameFS:SetText(lvl.name)
    T.Ink(row.nameFS, isHovered and tok.hover or (isPicked and tok.picked or tok.label))

    if isDef then
      row.defTag:Show()
      T.Ink(row.defTag, tok.accent)
      local defW = measureTextWidth(row.defTag, L.EFFORT_DEFAULT_TAG, 36) + 2
      row.defTag:SetWidth(defW)
      row.nameFS:ClearAllPoints()
      row.nameFS:SetPoint("LEFT", row.dot, "RIGHT", 8, 0)
      row.nameFS:SetPoint("RIGHT", row.defTag, "LEFT", -8, 0)
    else
      row.defTag:Hide()
      row.nameFS:ClearAllPoints()
      row.nameFS:SetPoint("LEFT", row.dot, "RIGHT", 8, 0)
      row.nameFS:SetPoint("RIGHT", row, "RIGHT", -10, 0)
    end
    row:Show()
  end
  for i = n + 1, #listBox.rows do
    listBox.rows[i]:Hide()
  end
end

function Effort:LayoutArtHits(look, spec, tok)
  local artBox = self.panel.artBox
  local T = ns.Theme
  local levels = spec.levels or {}
  local n = #levels
  local d = spec.defaultIndex
  local L_idx = spec.index or 0
  local bottom = ART_H -- of the lowest label, or of the picture

  for i = 1, n do
    local lvl = levels[i]
    local hit = ensureArtHit(artBox, i)
    hit.levelIndex = i
    T:ApplyEffortFontSize(hit.nameFS, 12.5)
    T:ApplyEffortFontSize(hit.defFS, 10.5)
    T:ApplyEffortFontSize(hit.rankFS, 10)

    local isPicked = (i == L_idx)
    local isHovered = (i == self.hovered)
    local isDef = (d ~= nil and i == d)
    local nameInk = isHovered and tok.hover or (isPicked and tok.picked or tok.label)
    hit.nameFS:SetText(lvl.name)
    T.Ink(hit.nameFS, nameInk)
    T.Ink(hit.defFS, tok.accent)

    hit:ClearAllPoints()
    hit.nameFS:ClearAllPoints()
    hit.defFS:ClearAllPoints()
    hit.rankFS:Hide()

    local labelY, labelW
    if type(look.slotLayout) == "function" then
      local sl = look.slotLayout(i, n, ART_W, ART_H)
      hit:SetPoint("TOPLEFT", artBox.hitOverlay, "TOPLEFT", sl.x or 0, -(sl.y or 0))
      hit:SetSize(sl.w or 40, sl.h or 40)
      hit.nameFS:SetJustifyH(sl.align or "CENTER")
      labelY, labelW = sl.labelY or sl.y or 0, sl.labelW or (sl.w or 40)
      hit.nameFS:SetWidth(labelW)
      hit.nameFS:SetPoint("TOPLEFT", artBox.hitOverlay, "TOPLEFT", sl.labelX or sl.x or 0, -(sl.labelY or sl.y or 0))
      if isDef then
        hit.defFS:SetJustifyH(sl.align or "CENTER")
        hit.defFS:SetWidth(sl.labelW or (sl.w or 40))
        hit.defFS:SetPoint("TOP", hit.nameFS, "BOTTOM", 0, -1)
        hit.defFS:Show()
      else
        hit.defFS:Hide()
      end
      if sl.rankX and sl.rankY then
        hit.rankFS:SetText(tostring(i))
        T.Ink(hit.rankFS, i <= L_idx and tok.picked or tok.label)
        hit.rankFS:ClearAllPoints()
        hit.rankFS:SetPoint("CENTER", artBox.hitOverlay, "TOPLEFT", sl.rankX, -sl.rankY)
        hit.rankFS:Show()
      end
    else
      local cx, ny, nameW, hitW
      if type(look.names) == "function" then
        cx, ny, nameW, hitW = look.names(i, n)
      else
        cx = ns.EffortDraw.ColX(i, n, ART_W / 2)
        ny = ART_H - 29
        hitW = ns.EffortDraw.GAP[n] or floor(ART_W / max(1, n))
        nameW = hitW + 12
      end
      hit:SetPoint("TOPLEFT", artBox.hitOverlay, "TOPLEFT", cx - hitW / 2, -2)
      hit:SetSize(hitW, ART_H - 4)
      hit.nameFS:SetJustifyH("CENTER")
      labelY, labelW = ny, nameW
      hit.nameFS:SetWidth(nameW)
      hit.nameFS:SetPoint("TOP", artBox.hitOverlay, "TOPLEFT", cx, -ny)
      if isDef then
        hit.defFS:SetJustifyH("CENTER")
        hit.defFS:SetWidth(nameW)
        hit.defFS:SetPoint("TOP", hit.nameFS, "BOTTOM", 0, -1)
        hit.defFS:Show()
      else
        hit.defFS:Hide()
      end
    end
    -- Room for the default tag under every name, so picking never changes the height.
    bottom = max(bottom, labelY + measureTextHeight(hit.nameFS, lvl.name, labelW)
      + 1 + measureTextHeight(hit.defFS, L.EFFORT_DEFAULT_TAG, labelW))
    hit:Show()
  end
  for i = n + 1, #artBox.hits do
    artBox.hits[i]:Hide()
  end

  local below = bottom - ART_H
  artBox:SetSize(ART_W, bottom)
  artBox.foot:SetSize(ART_W, below)
  artBox.foot:SetShown(below > 0)
  return bottom
end

function Effort:DrawPanel(now, dt)
  local p = self.panel
  if not (p and p:IsShown()) then return false end
  local spec = self:Resolve()
  if not spec.available then return false end
  local look = self:ActiveLookForSpec(spec)
  if not look then return false end

  local o = self:BuildDrawState(spec, now)
  if type(look.tick) == "function" and dt and dt > 0 then
    look.tick(o, dt)
  end
  if type(look.art) == "function" and self.artCanvas then
    self.artCanvas:measure()
    look.art(self.artCanvas, o)
    self.artCanvas:done()
  end
  self.panelDrawCount = self.panelDrawCount + 1
  return true
end

function Effort:RefreshPanelVisuals()
  if not self:IsOpen() then return end
  local spec = self:Resolve()
  if not spec.available then self:Close() return end
  local tok = ns.Theme:EffortTokens()
  local look = self:ActiveLookForSpec(spec)
  if look then
    self:LayoutArtHits(look, spec, tok)
    self:DrawPanel(nowTime(), 0)
  else
    local rowH = max(PLAIN_ROW_H, ceil(measureTextHeight(self.panel.measureStd, "Ag", self.panel.listBox:GetWidth(), 14) + 10))
    self:LayoutPlainRows(spec, tok, self.panel.listBox:GetWidth(), rowH)
  end
end

function Effort:SyncPanelDriver()
  local p = self.panel
  if not p then return end
  local spec = self:Resolve()
  local look = self:ActiveLookForSpec(spec)
  local active = p:IsShown() and look ~= nil and self:MotionOn()
  if active then
    if not self.panelTicking then
      self.panelTicking = true
      local acc = 0
      p:SetScript("OnUpdate", function(_, elapsed)
        elapsed = elapsed or 0
        local curSpec = Effort:Resolve()
        local curLook = Effort:ActiveLookForSpec(curSpec)
        if not curLook then Effort:SyncPanelDriver() return end
        local fps = tonumber(curLook.fps)
        if fps and fps > 0 then
          acc = acc + elapsed
          local step = 1 / fps
          if acc < step then return end
          elapsed = acc
          acc = 0
        end
        Effort:DrawPanel(nowTime(), elapsed)
      end)
    end
  elseif self.panelTicking then
    self.panelTicking = false
    p:SetScript("OnUpdate", nil)
  end
end

function Effort:PositionPanel()
  local p = self.panel
  if not p then return end
  local W = ns.Window
  local winFrame = W and W.frame
  if not winFrame then return end
  local tok = ns.Theme:EffortTokens()
  local panelH = p:GetHeight() or 220
  local screenH = UIParent and UIParent.GetHeight and UIParent:GetHeight()

  p:ClearAllPoints()
  if W:IsCollapsed() then
    p:SetFrameStrata("HIGH")
    p:SetFrameLevel((winFrame:GetFrameLevel() or 1) + 30)
    local gap = tok.hudTopOffset
    local top = winFrame.GetTop and winFrame:GetTop()
    local bottom = winFrame.GetBottom and winFrame:GetBottom()
    local flip = false
    if top and screenH and top + panelH + gap > screenH then
      flip = not (bottom and bottom < screenH - top)
    end
    if flip then
      p:SetPoint("TOPRIGHT", winFrame, "BOTTOMRIGHT", tok.hudRightOffset, -gap)
      self.flipped = true
    else
      p:SetPoint("BOTTOMRIGHT", winFrame, "TOPRIGHT", tok.hudRightOffset, gap)
      self.flipped = false
    end
  else
    p:SetFrameStrata("DIALOG")
    p:SetFrameLevel((winFrame:GetFrameLevel() or 1) + 40)
    local anchor = self.btn or winFrame
    local gap = tok.windowTopOffset
    local top = anchor.GetTop and anchor:GetTop()
    local bottom = anchor.GetBottom and anchor:GetBottom()
    local flip = false
    if top and screenH and top + panelH + gap > screenH then
      flip = not (bottom and bottom < screenH - top)
    end
    if flip then
      p:SetPoint("TOPRIGHT", anchor, "BOTTOMLEFT", tok.windowLeftOffset, -gap)
      self.flipped = true
    else
      p:SetPoint("BOTTOMRIGHT", anchor, "TOPLEFT", tok.windowLeftOffset, gap)
      self.flipped = false
    end
  end
end

-- ---- User actions & lifecycle ----------------------------------------------

function Effort:PickLevel(levelIndex)
  local chat = self:CurrentChat() or (ns.Chats and ns.Chats.Current and ns.Chats:Current())
  if not chat then return false end
  local spec = self:Resolve()
  if not spec.available then return false end

  local oldIndex = spec.index or 0
  local ok
  if not levelIndex or levelIndex < 1 then
    ok = ns.Chats:SetEffort(chat.id, nil)
  else
    local lvl = spec.levels and spec.levels[levelIndex]
    if not lvl then return false end
    ok = ns.Chats:SetEffort(chat.id, lvl.id)
  end
  if not ok then return false end

  self.prevLevel = oldIndex
  self.changedAt = nowTime()
  self:Refresh()
  return true
end

function Effort:ResetToDefault()
  local spec = self:Resolve()
  if not spec.available then return false end
  if spec.defaultIndex then
    return self:PickLevel(spec.defaultIndex)
  end
  return self:PickLevel(nil)
end

function Effort:ToggleHelp()
  self.helpOpen = not self.helpOpen
  if self:IsOpen() then
    self:LayoutPanel()
    self:DrawPanel(nowTime(), 0)
  end
  return self.helpOpen
end

function Effort:Open()
  if not self:IsAvailable() then return false end
  if ns.Window and ns.Window.InCombat and ns.Window:InCombat() then return false end
  if ns.Window and ns.Window.ClosePeek then ns.Window:ClosePeek() end
  if ns.Window and ns.Window:IsCollapsed() then ns.Window:Wake() end
  local p = self:BuildPanel()
  local wasOpen = p:IsShown()
  self:LayoutPanel()
  ns.Theme:ShowDismissible(p)
  self:DrawPanel(nowTime(), 0)
  if wasOpen then self:DrawButton() end
  self:SyncPanelDriver()
  return true
end

function Effort:Close()
  if self.panel and self.panel:IsShown() then
    self.panel:Hide()
  end
end

function Effort:Toggle()
  if self:IsOpen() then
    self:Close()
  else
    self:Open()
  end
end

function Effort:Refresh()
  if not self:IsAvailable() then
    self:Close()
    if self.btnCanvas then self.btnCanvas:clear() end
    self:SyncButtonDriver()
    return
  end
  if self.btn and self.btn:IsShown() then
    self:DrawButton()
  end
  self:SyncButtonDriver()
  if self:IsOpen() then
    self:LayoutPanel()
    self:DrawPanel(nowTime(), 0)
    self:SyncPanelDriver()
  end
end

-- Personas:Set calls this: drop everything the previous Persona's look drew or
-- started, then redraw the button, and the panel too when it is open.
function Effort:ApplyPersona()
  self.hovered = nil
  self.burstAt = nil
  self.prevLevel = self:Resolve().index or 0
  self.changedAt = 0 -- long ago: no pick transition into the new look
  if self.btnCanvas then self.btnCanvas:clear() end
  if self.artCanvas then self.artCanvas:clear() end
  self:Refresh()
end

function Effort:OnCatalogChanged()
  if not self:IsAvailable() then
    self:Close()
  end
  if ns.Window and ns.Window.SyncEffortLayout then
    ns.Window:SyncEffortLayout()
  else
    self:Refresh()
  end
end

function Effort:EnsureScaleListener()
  if self.scaleFrame or not CreateFrame then return end
  local ef = CreateFrame("Frame")
  pcall(ef.RegisterEvent, ef, "UI_SCALE_CHANGED")
  pcall(ef.RegisterEvent, ef, "DISPLAY_SIZE_CHANGED")
  ef:SetScript("OnEvent", function()
    if Effort:IsOpen() then
      Effort:LayoutPanel()
      Effort:DrawPanel(nowTime(), 0)
    elseif Effort.btn and Effort.btn:IsShown() then
      Effort:DrawButton()
    end
  end)
  self.scaleFrame = ef
end
