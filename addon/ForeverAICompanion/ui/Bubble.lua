-- Companion Bubble (ADR-0010, ADR-0012).
-- Queued 1-at-a-time portrait-and-speech card, held during combat and anchored
-- with DaylightUI-aware IsVisible() fallback so DaylightUI's minimap drawer
-- never orphans it. Aliased to ns.Notify for existing Core callers and tests.
local _, ns = ...
local L = ns.L

local Bubble = {}
ns.Bubble = Bubble
ns.Notify = Bubble

local WIDTH = 308
local MIN_HEIGHT = 68
local FADE_SECONDS = 0.6

Bubble.queue = {}
Bubble.cards = {}

local function settings()
  ns.db = ns.db or {}
  ns.db.ui = ns.db.ui or {}
  if ns.db.ui.sound == nil then ns.db.ui.sound = true end
  return ns.db.ui
end

local function plain(v)
  return v ~= nil and not (issecretvalue and issecretvalue(v))
end

local function regionVisible(r)
  if not r then return false end
  if type(r.IsVisible) == "function" then
    local v = r:IsVisible()
    if v ~= nil then return v == true end
  end
  return type(r.IsShown) == "function" and r:IsShown() == true or false
end

local function preview(text, chars)
  if ns.RichText and type(ns.RichText.Plain) == "function" then
    local ok, plainText = pcall(ns.RichText.Plain, text)
    if ok and type(plainText) == "string" then
      text = plainText
    end
  elseif ns.Window and ns.Window.PlainAnswer then
    text = ns.Window.PlainAnswer(text)
  end
  text = tostring(text or ""):gsub("\r\n", "\n"):gsub("\n+", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
  text = text:gsub("|", "||")
  if #text <= chars then return text end
  return text:sub(1, chars):gsub("[\192-\255][\128-\191]*$", "") .. "…"
end

function Bubble:InCombat()
  if self.inCombat then return true end
  if InCombatLockdown then
    local ok, v = pcall(InCombatLockdown)
    if ok and plain(v) and v then return true end
  end
  if UnitAffectingCombat then
    local ok, v = pcall(UnitAffectingCombat, "player")
    if ok and plain(v) and v then return true end
  end
  return false
end

function Bubble:BuildCard()
  if self.frame then return self.frame end
  local T = ns.Theme
  T:Init()
  local tok = T.tokens

  local b = CreateFrame("Button", "ForeverAICompanionBubbleFrame", UIParent, BackdropTemplateMixin and "BackdropTemplate" or nil)
  b:SetSize(WIDTH, MIN_HEIGHT)
  b:SetFrameStrata("HIGH")
  b:SetClampedToScreen(true)
  b:RegisterForClicks("LeftButtonUp", "RightButtonUp")
  T:StyleCard(b, "bubble", true)

  local portrait = T:CreatePortrait(b, 40)
  portrait:SetPoint("TOPLEFT", 10, -12)
  if portrait.EnableMouse then portrait:EnableMouse(false) end
  b.portrait = portrait
  b.icon = portrait.icon

  local badge = T:CreateText(b, "tiny", tok.accent)
  badge:SetPoint("TOPRIGHT", -10, -10)
  b.badge = badge

  local title = T:CreateText(b, "head", tok.title)
  title:SetPoint("TOPLEFT", portrait, "TOPRIGHT", 10, 0)
  title:SetPoint("RIGHT", badge, "LEFT", -6, 0)
  if title.SetWordWrap then title:SetWordWrap(false) end
  b.title = title

  local body = T:CreateText(b, "body", tok.text)
  body:SetPoint("TOPLEFT", title, "BOTTOMLEFT", 0, -4)
  body:SetWidth(WIDTH - 76)
  if body.SetWordWrap then body:SetWordWrap(true) end
  if body.SetMaxLines then body:SetMaxLines(3) end
  b.body = body
  b.text = body

  local hint = T:CreateText(b, "tiny", tok.off)
  hint:SetPoint("BOTTOMRIGHT", -10, 6)
  hint:SetText(L.CLICK_TO_OPEN)
  b.hint = hint

  b:SetScript("OnEnter", function(selfBtn)
    Bubble.pausedAt = GetTime and GetTime() or 0
    if selfBtn.SetAlpha then selfBtn:SetAlpha(1) end
  end)
  b:SetScript("OnLeave", function()
    if Bubble.pausedAt and Bubble.expires then
      local now = GetTime and GetTime() or 0
      Bubble.expires = Bubble.expires + math.max(0, now - Bubble.pausedAt)
    end
    Bubble.pausedAt = nil
  end)
  b:SetScript("OnClick", function(selfBtn, mouse)
    if mouse ~= "RightButton" and selfBtn.chatId then
      if ns.Chats then ns.Chats:Select(selfBtn.chatId) end
      if ns.Window then
        if ns.Window.IsCollapsed and ns.Window:IsCollapsed() then
          ns.Window:Expand()
        else
          ns.Window:Show()
        end
        ns.Window:Refresh()
      end
    end
    Bubble:Dismiss()
  end)

  b:SetScript("OnUpdate", function(selfBtn)
    if Bubble.showing and Bubble:InCombat() then
      if Bubble.activeItem then
        table.insert(Bubble.queue, 1, Bubble.activeItem)
        Bubble.activeItem = nil
      end
      Bubble.showing = false
      Bubble.expires = nil
      Bubble.pausedAt = nil
      selfBtn:Hide()
      return
    end
    if not Bubble.showing or not Bubble.expires or Bubble.pausedAt then return end
    local now = GetTime and GetTime() or 0
    local left = Bubble.expires - now
    if left <= 0 then
      Bubble:Dismiss()
    elseif left < FADE_SECONDS and selfBtn.SetAlpha then
      selfBtn:SetAlpha(math.max(0, left / FADE_SECONDS))
    end
  end)

  b.chatId = false
  b:Hide()
  self.frame = b
  self.cards[1] = b
  return b
end

-- Anchors based on DaylightUI presence (never Theme Mode) + IsVisible().
function Bubble:Place(b)
  local T = ns.Theme
  b:ClearAllPoints()

  local btn = ns.Button and ns.Button.frame
  local onMinimap = btn and ((not _G.Minimap) or (btn.GetParent and btn:GetParent() == _G.Minimap))
  if btn and onMinimap and regionVisible(btn) and btn.GetCenter then
    local cx = btn:GetCenter()
    local sw = (UIParent and UIParent.GetWidth and UIParent:GetWidth()) or 1024
    if type(cx) == "number" and type(sw) == "number" and cx > sw / 2 then
      b:SetPoint("TOPRIGHT", btn, "BOTTOMLEFT", 4, 4)
    else
      b:SetPoint("TOPLEFT", btn, "BOTTOMRIGHT", -4, 4)
    end
    return "launcher"
  end

  if T:HasDaylight() then
    local slot = ns.Button and ns.Button.dataSlot
    if slot and regionVisible(slot) then
      b:SetPoint("TOPRIGHT", slot, "BOTTOMRIGHT", 0, -6)
      return "datatext"
    end

    local panel = T:GetDaylightFrame("infopanel")
    if panel and regionVisible(panel) and panel.GetLeft and panel:GetLeft() then
      local s = (b.GetEffectiveScale and b:GetEffectiveScale()) or 1
      local ps = ((panel.GetEffectiveScale and panel:GetEffectiveScale()) or s) / s
      local x = panel:GetLeft() * ps - 8
      local y = ((panel.GetTop and panel:GetTop()) or 600) * ps
      local where = "infopanel"
      for _, key in ipairs({ "buffs", "debuffs" }) do
        local row = T:GetDaylightFrame(key)
        if row and regionVisible(row) and row.GetBottom and row:GetBottom() then
          local rs = ((row.GetEffectiveScale and row:GetEffectiveScale()) or s) / s
          local rr = (row.GetRight and row:GetRight() or 0) * rs
          local rl = (row.GetLeft and row:GetLeft() or 0) * rs
          local bw = (b.GetWidth and b:GetWidth()) or WIDTH
          if rr > (x - bw) and rl < x then
            y = math.min(y, row:GetBottom() * rs - 8)
            where = "infopanel:" .. key
          end
        end
      end
      b:SetPoint("TOPRIGHT", UIParent, "BOTTOMLEFT", x, y)
      return where
    end
  end

  b:SetPoint("TOP", UIParent, "TOP", 0, -110)
  return "top-center"
end

function Bubble:UpdateBadge()
  if not self.frame or not self.frame.badge then return end
  local n = #self.queue
  self.frame.badge:SetText(n > 0 and ("+" .. n) or "")
end

function Bubble:Show(entry, chatData)
  local ok = entry and entry.status == "done"
  local p = ns.Personas and ns.Personas:Current() or {
    name = "Fizzi", notifyOk = "Fizzi has an answer!", notifyFail = "The communicator is smoking",
    colors = { accent = { 0.25, 0.8, 0.95, 1 } },
  }
  local titleText
  if entry and entry.proactive and ns.Chats and ns.Chats.MilestoneHeader then
    titleText = ns.Chats.MilestoneHeader(entry)
  elseif ok then
    titleText = p.notifyOk
  else
    titleText = p.notifyFail
  end

  local bodyText
  if ok then
    local short = type(entry.summary) == "string" and entry.summary:match("%S") and entry.summary or entry.answer
    bodyText = preview(short, 130)
  elseif entry and type(entry.errCode) == "string" and entry.errCode ~= "" and ns.Personas and ns.Personas.ErrorCopy then
    local headline = ns.Personas:ErrorCopy(entry.errCode, entry.errDetail)
    bodyText = preview(headline, 130)
  else
    bodyText = preview((entry and entry.answer) or L.ERROR, 130)
  end

  self.queue[#self.queue + 1] = {
    ok = ok and true or false,
    title = titleText,
    body = bodyText,
    chatId = chatData and chatData.id or false,
    entry = entry,
  }
  self:Pump()
end

function Bubble:Pump()
  if self.showing then
    self:UpdateBadge()
    return
  end
  if #self.queue == 0 then return end
  if self:InCombat() then return end
  if ns.Theme and ns.Theme:IsSuppressedOverlay() then return end

  local item = table.remove(self.queue, 1)
  local b = self:BuildCard()
  local T = ns.Theme
  local tok = T.tokens
  local p = ns.Personas and ns.Personas:Current()

  T:StyleCard(b, "bubble", item.ok)
  if p and ns.Personas and ns.Personas.SetPortrait then
    ns.Personas.SetPortrait(b.icon, p)
  end
  if type(b.portrait) == "table" and type(b.portrait.rim) == "table" then
    T.PaintColor(b.portrait.rim, tok.persona, 0.75)
  end

  b.chatId = item.chatId
  b.title:SetText(item.title or "")
  T.Ink(b.title, item.ok and tok.title or tok.bad)
  b.body:SetText(item.body or "")
  T.Ink(b.body, tok.text)

  local bodyH = (b.body.GetStringHeight and b.body:GetStringHeight()) or 28
  local titleH = (b.title.GetStringHeight and b.title:GetStringHeight()) or 16
  b:SetHeight(math.max(MIN_HEIGHT, bodyH + titleH + 34))

  b.anchor = self:Place(b)
  self:UpdateBadge()

  self.activeItem = item
  self.showing = true
  self.pausedAt = nil
  local now = GetTime and GetTime() or 0
  self.expires = now + math.min(16, 8 + #(item.body or "") / 45)
  b:SetAlpha(1)
  b:Show()

  if settings().sound and PlaySound and SOUNDKIT then
    PlaySound(item.ok and (SOUNDKIT.TELL_MESSAGE or 3081) or (SOUNDKIT.IG_PLAYER_INVITE_DECLINE or 3082))
  end
  if ns.Button and ns.Button.Celebrate then
    ns.Button:Celebrate()
  end
end

function Bubble:Dismiss()
  if not self.frame then return end
  self.showing = false
  self.activeItem = nil
  self.expires = nil
  self.pausedAt = nil
  self.frame:Hide()
  if C_Timer and C_Timer.After then
    C_Timer.After(0.3, function() Bubble:Pump() end)
  else
    self:Pump()
  end
end

function Bubble:HideAll()
  self.queue = {}
  self.showing = false
  self.activeItem = nil
  self.expires = nil
  self.pausedAt = nil
  if self.frame then self.frame:Hide() end
end

function Bubble:ToggleSound()
  local s = settings()
  s.sound = not (s.sound ~= false)
  return s.sound
end

function Bubble:SetCombat(on)
  self.inCombat = on and true or false
  if self.inCombat then
    if self.showing and self.frame then
      if self.activeItem then
        table.insert(self.queue, 1, self.activeItem)
        self.activeItem = nil
      end
      self.showing = false
      self.expires = nil
      self.pausedAt = nil
      self.frame:Hide()
    end
  else
    self:Pump()
  end
end

function Bubble:Init()
  if self.initialized then return end
  self.initialized = true
  local T = ns.Theme
  if T and T.me and type(T.me.On) == "function" then
    T:CallMe("On", "SetupClosed", function() Bubble:Pump() end)
    T:CallMe("On", "AfkScreenHidden", function() Bubble:Pump() end)
  end
end

local combatEvents = CreateFrame and CreateFrame("Frame")
if combatEvents then
  pcall(combatEvents.RegisterEvent, combatEvents, "PLAYER_REGEN_DISABLED")
  pcall(combatEvents.RegisterEvent, combatEvents, "PLAYER_REGEN_ENABLED")
  combatEvents:SetScript("OnEvent", function(_, event)
    if event == "PLAYER_REGEN_DISABLED" then
      Bubble:SetCombat(true)
    elseif event == "PLAYER_REGEN_ENABLED" then
      Bubble:SetCombat(false)
    end
  end)
end
