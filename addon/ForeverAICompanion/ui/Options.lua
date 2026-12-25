-- Game Settings canvas: Esc -> Options -> AddOns -> Forever AI Companion.
-- Exposes Theme Mode (with hardware-event /reload prompt), Assistant, Reply
-- Length, Thought Whispers, Turn History Retention, Alert Sound, Field Notes
-- (proactive tips, off by default) and Ambient Sync (on by default).
local ADDON, ns = ...
local L = ns.L

local Options = {}
ns.Options = Options

local THEME_VALUES = { "auto", "blizzard", "daylight" }
local ALLEGIANCE_FALLBACK = { "auto", "Alliance", "Horde", "Neutral" }
local LENGTH_VALUES = { "short", "balanced", "detailed" }
local RETENTION_VALUES = { "sources", "minimal", "all" }
local ECHO_VALUES = { "summary", "full", "off" }
local LEVEL_STEPS = { 1, 2, 5, 10 }
local COOLDOWNS = { 1, 3, 5, 10, 15, 30 }

local PAD = 16
local CHECK = 26
local GAP = 8

local function proTableRef()
  if ns.Proactive then ns.Proactive:EnsureSettings() end
  ns.db = ns.db or {}
  ns.db.proactive = ns.db.proactive or {}
  return ns.db.proactive
end

local function ambientTableRef()
  if ns.AmbientSync then return ns.AmbientSync:EnsureSettings() end
  ns.db = ns.db or {}
  ns.db.ambientSync = ns.db.ambientSync or { enabled = true }
  return ns.db.ambientSync
end

local function uiTableRef()
  ns.db = ns.db or {}
  ns.db.ui = ns.db.ui or {}
  if ns.db.ui.sound == nil then ns.db.ui.sound = true end
  if ns.db.ui.theme == nil then ns.db.ui.theme = "auto" end
  return ns.db.ui
end

local function textHeight(fs, width)
  if fs.SetWidth then fs:SetWidth(width) end
  local h = fs.GetStringHeight and fs:GetStringHeight() or 0
  if h and h > 1 then return h end
  local sw = fs.GetStringWidth and fs:GetStringWidth() or 0
  local lines = math.max(1, math.ceil((sw and sw > 0 and sw or width) / math.max(1, width)))
  return lines * 16
end

local function paint(fs, enabled)
  if fs.SetFontObject then
    fs:SetFontObject(enabled and "GameFontNormal" or "GameFontDisable")
  end
end

local function showTip(owner, label, tip)
  if not GameTooltip then return end
  GameTooltip:SetOwner(owner, "ANCHOR_RIGHT")
  GameTooltip:SetText(label or "", 1, 1, 1, 1, true)
  if tip and tip ~= "" then GameTooltip:AddLine(tip, 1, 0.82, 0, true) end
  GameTooltip:Show()
end

local function addHeading(panel, rows, textValue, topGap)
  local fs = panel:CreateFontString(nil, "ARTWORK", "GameFontNormalLarge")
  if fs.SetJustifyH then fs:SetJustifyH("LEFT") end
  if fs.SetWordWrap then fs:SetWordWrap(true) end
  fs:SetText(textValue)
  rows[#rows + 1] = { kind = "heading", fs = fs, topGap = topGap or 0 }
  return fs
end

local function addCheck(panel, rows, label, tip, indent, opts)
  local cb = CreateFrame("CheckButton", nil, panel, "UICheckButtonTemplate")
  cb:SetSize(CHECK, CHECK)
  local builtin = (type(cb.Text) == "table" and cb.Text) or (cb.GetName and cb:GetName() and _G[cb:GetName() .. "Text"])
  if builtin then builtin:SetText(""); builtin:Hide() end

  local text = panel:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  if text.SetJustifyH then text:SetJustifyH("LEFT") end
  if text.SetJustifyV then text:SetJustifyV("TOP") end
  if text.SetWordWrap then text:SetWordWrap(true) end
  text:SetText(label)

  local hit = CreateFrame("Button", nil, panel)
  hit:SetScript("OnClick", function()
    if cb.IsEnabled and cb:IsEnabled() then cb:Click() end
  end)

  cb:SetScript("OnEnter", function(self) showTip(self, label, tip) end)
  cb:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  hit:SetScript("OnEnter", function(self) showTip(self, label, tip) end)
  hit:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  cb:SetScript("OnClick", function(self)
    local checked = self:GetChecked() and true or false
    if opts.set then opts.set(checked) end
    if panel.Refresh then panel:Refresh() end
  end)

  rows[#rows + 1] = {
    kind = "check", cb = cb, text = text, hit = hit,
    indent = indent or 0, get = opts.get, enabled = opts.enabled,
  }
end

local function addChoice(panel, rows, caption, tip, values, labelFor, indent, opts)
  local text = panel:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  if text.SetJustifyH then text:SetJustifyH("LEFT") end
  if text.SetJustifyV then text:SetJustifyV("MIDDLE") end
  if text.SetWordWrap then text:SetWordWrap(true) end
  text:SetText(caption)

  local button = CreateFrame("Button", nil, panel, "UIPanelButtonTemplate")
  button:SetHeight(22)
  button:SetScript("OnClick", function()
    local list = type(values) == "function" and values() or values
    if type(list) ~= "table" or #list == 0 then return end
    local cur = opts.get and opts.get()
    local index = 1
    for i, value in ipairs(list) do
      if value == cur then index = i break end
    end
    local nextVal = list[index % #list + 1]
    if opts.set then opts.set(nextVal, button) end
    if panel.Refresh then panel:Refresh() end
  end)
  if tip then
    button:SetScript("OnEnter", function(self) showTip(self, caption, tip) end)
    button:SetScript("OnLeave", function() if GameTooltip then GameTooltip:Hide() end end)
  end

  local row = {
    kind = "choice", text = text, button = button, values = values,
    labelFor = labelFor, indent = indent or 0,
    get = opts.get, enabled = opts.enabled, visible = opts.visible,
  }

  if opts.withReloadBtn then
    local reloadBtn = CreateFrame("Button", nil, panel, "UIPanelButtonTemplate")
    reloadBtn:SetHeight(22)
    reloadBtn:SetText(L.THEME_RELOAD_BTN)
    -- 1.60.1 refuses ReloadUI() from addon code even inside a click: secure /reload overlay.
    if ns.Theme and ns.Theme.WireReload then ns.Theme:WireReload(reloadBtn, panel) end
    reloadBtn:Hide()
    row.reloadBtn = reloadBtn
  end

  rows[#rows + 1] = row
  return row
end

function Options:BuildPanel()
  if self.panel then return self.panel end
  local panel = CreateFrame("Frame")
  panel.name = L.WINDOW_TITLE
  local rows = {}

  addHeading(panel, rows, L.OPT_APPEARANCE_TITLE, 0)

  addChoice(panel, rows, L.OPT_THEME, L.OPT_THEME_TIP, THEME_VALUES, function(v)
    return ns.Theme and ns.Theme:ModeLabel(v) or tostring(v)
  end, 0, {
    withReloadBtn = true,
    get = function()
      return (ns.Theme and ns.Theme:WantMode()) or uiTableRef().theme or "auto"
    end,
    set = function(v)
      if ns.Theme and ns.Theme.SetWantMode then
        ns.Theme:SetWantMode(v)
      else
        uiTableRef().theme = v
      end
      if ns.Window and ns.Window.RefreshStatusBar then ns.Window:RefreshStatusBar() end
    end,
  })

  addChoice(panel, rows, L.OPT_EFFORT_LOOK, L.OPT_EFFORT_LOOK_TIP, function()
    local out = {}
    if ns.Effort and ns.Effort.AvailableLooks then
      for _, item in ipairs(ns.Effort:AvailableLooks()) do
        out[#out + 1] = item.id
      end
    end
    return out
  end, function(v)
    return (ns.Effort and ns.Effort.LookLabel and ns.Effort:LookLabel(v)) or tostring(v or "")
  end, 0, {
    visible = function()
      return (ns.Effort and ns.Effort.CanChooseLook and ns.Effort:CanChooseLook()) and true or false
    end,
    get = function()
      return (ns.Effort and ns.Effort.CurrentLookId and ns.Effort:CurrentLookId()) or ""
    end,
    set = function(v)
      if ns.Effort and ns.Effort.SetLook then ns.Effort:SetLook(v) end
    end,
  })

  addChoice(panel, rows, L.OPT_ASSISTANT, L.OPT_ASSISTANT_TIP, (ns.Personas and ns.Personas.ORDER) or { "fizzi" }, function(v)
    local p = ns.Personas and ns.Personas.list and ns.Personas.list[v]
    return (p and (p.fullName or p.name)) or tostring(v)
  end, 0, {
    get = function()
      return (ns.Personas and ns.Personas:Current().id) or "fizzi"
    end,
    set = function(v)
      if ns.Personas and ns.Personas.Set then ns.Personas:Set(v) end
    end,
  })

  addChoice(panel, rows, L.OPT_ALLEGIANCE, L.OPT_ALLEGIANCE_TIP, (ns.Personas and ns.Personas.ALLEGIANCE_ORDER) or ALLEGIANCE_FALLBACK, function(v)
    if ns.Personas and ns.Personas.AllegianceLabel then
      return ns.Personas.AllegianceLabel(v)
    end
    return tostring(v)
  end, 0, {
    get = function()
      return (ns.Personas and ns.Personas.Allegiance and ns.Personas:Allegiance()) or "auto"
    end,
    set = function(v)
      if ns.Personas and ns.Personas.SetAllegiance then ns.Personas:SetAllegiance(v) end
    end,
  })

  addChoice(panel, rows, L.OPT_REPLY_LENGTH, L.OPT_REPLY_LENGTH_TIP, LENGTH_VALUES, function(v)
    if v == "short" then return L.REPLY_SHORT end
    if v == "detailed" then return L.REPLY_DETAILED end
    return L.REPLY_BALANCED
  end, 0, {
    get = function()
      return (ns.Core and ns.Core.ReplyLength and ns.Core:ReplyLength()) or "balanced"
    end,
    set = function(v)
      if ns.Core and ns.Core.SetReplyLength then ns.Core:SetReplyLength(v) end
    end,
  })

  addCheck(panel, rows, L.OPT_THOUGHTS, L.OPT_THOUGHTS_TIP, 0, {
    get = function()
      return not (ns.Core and ns.Core.ThoughtsEnabled) or ns.Core:ThoughtsEnabled()
    end,
    set = function(checked)
      if ns.Core and ns.Core.SetThoughtsEnabled then
        ns.Core:SetThoughtsEnabled(checked)
      else
        ns.db = ns.db or {}
        ns.db.prefs = ns.db.prefs or {}
        ns.db.prefs.thoughts = checked
      end
      if ns.Window and ns.Window.RefreshConversation then ns.Window:RefreshConversation(true) end
    end,
  })

  addChoice(panel, rows, L.OPT_RETENTION, L.OPT_RETENTION_TIP, RETENTION_VALUES, function(v)
    if v == "minimal" then return L.RETENTION_MINIMAL end
    if v == "all" then return L.RETENTION_ALL end
    return L.RETENTION_SOURCES
  end, 0, {
    get = function()
      return (ns.Core and ns.Core.RetentionMode and ns.Core:RetentionMode()) or "sources"
    end,
    set = function(v)
      if ns.Core and ns.Core.SetRetentionMode then ns.Core:SetRetentionMode(v) end
    end,
  })

  addChoice(panel, rows, L.OPT_ECHO, L.OPT_ECHO_TIP, ECHO_VALUES, function(v)
    if v == "full" then return L.ECHO_FULL end
    if v == "off" then return L.ECHO_OFF end
    return L.ECHO_SUMMARY
  end, 0, {
    get = function()
      return (ns.Core and ns.Core.EchoMode and ns.Core:EchoMode()) or "summary"
    end,
    set = function(v)
      if ns.Core and ns.Core.SetEchoMode then ns.Core:SetEchoMode(v) end
    end,
  })

  addCheck(panel, rows, L.OPT_SOUND, L.OPT_SOUND_TIP, 0, {
    get = function() return uiTableRef().sound ~= false end,
    set = function(checked) uiTableRef().sound = checked end,
  })

  -- Field Notes (proactive tips) section
  addHeading(panel, rows, L.OPT_PRO_TITLE, 14)

  local function proOn(key, needs)
    return function()
      local s = proTableRef()
      if key == "enabled" then return true end
      if s.enabled ~= true then return false end
      if needs and s[needs] ~= true then return false end
      return true
    end
  end

  addCheck(panel, rows, L.OPT_PRO_MASTER, L.OPT_PRO_MASTER_TIP, 0, {
    get = function() return proTableRef().enabled == true end,
    set = function(v) proTableRef().enabled = v end,
  })
  addCheck(panel, rows, L.OPT_PRO_LEVEL, L.OPT_PRO_LEVEL_TIP, 1, {
    get = function() return proTableRef().level == true end,
    set = function(v) proTableRef().level = v end,
    enabled = proOn("level"),
  })
  addChoice(panel, rows, L.OPT_PRO_LEVEL_EVERY, L.OPT_PRO_LEVEL_EVERY_TIP, LEVEL_STEPS, function(n)
    return n == 1 and L.OPT_PRO_EVERY_1 or string.format(L.OPT_PRO_EVERY_N, n)
  end, 2, {
    get = function() return proTableRef().levelEvery end,
    set = function(v) proTableRef().levelEvery = v end,
    enabled = proOn("levelEvery", "level"),
  })
  for _, key in ipairs({ "zone", "dungeon", "profession", "talents" }) do
    addCheck(panel, rows, L["OPT_PRO_" .. key:upper()], L["OPT_PRO_" .. key:upper() .. "_TIP"], 1, {
      get = function() return proTableRef()[key] == true end,
      set = function(v) proTableRef()[key] = v end,
      enabled = proOn(key),
    })
  end
  addChoice(panel, rows, L.OPT_PRO_COOLDOWN, L.OPT_PRO_COOLDOWN_TIP, COOLDOWNS, function(n)
    return string.format(L.OPT_PRO_MINUTES, n)
  end, 1, {
    get = function() return proTableRef().cooldownMin end,
    set = function(v) proTableRef().cooldownMin = v end,
    enabled = proOn("cooldownMin"),
  })

  -- Ambient Sync section: its own switch, apart from Field Notes
  addHeading(panel, rows, L.OPT_AMBIENT_TITLE, 14)
  addCheck(panel, rows, L.OPT_AMBIENT, L.OPT_AMBIENT_TIP, 0, {
    get = function() return ambientTableRef().enabled == true end,
    set = function(v) ambientTableRef().enabled = v end,
  })

  function panel:Layout()
    if self.layingOut == true then return end
    self.layingOut = true
    local width = self:GetWidth()
    if not width or width < 200 then width = 560 end
    local y = -PAD

    for _, row in ipairs(rows) do
      local shown = (not row.visible) or (row.visible() == true)
      if not shown then
        if row.fs then row.fs:Hide() end
        if row.cb then row.cb:Hide() end
        if row.text then row.text:Hide() end
        if row.hit then row.hit:Hide() end
        if row.button then row.button:Hide() end
        if row.reloadBtn then row.reloadBtn:Hide() end
      elseif row.kind == "heading" then
        row.fs:Show()
        y = y - (row.topGap or 0)
        row.fs:ClearAllPoints()
        row.fs:SetPoint("TOPLEFT", PAD, y)
        row.fs:SetWidth(width - PAD * 2)
        y = y - textHeight(row.fs, width - PAD * 2) - 10
      elseif row.kind == "check" then
        row.cb:Show()
        row.text:Show()
        row.hit:Show()
        local x = PAD + row.indent * 20
        local textW = math.max(80, width - x - CHECK - GAP - PAD)
        row.cb:ClearAllPoints()
        row.cb:SetPoint("TOPLEFT", x, y)
        row.text:ClearAllPoints()
        row.text:SetPoint("TOPLEFT", row.cb, "TOPRIGHT", GAP, -4)
        local h = textHeight(row.text, textW)
        row.hit:ClearAllPoints()
        row.hit:SetPoint("TOPLEFT", row.text, "TOPLEFT", 0, 0)
        row.hit:SetSize(textW, math.max(h, CHECK))
        y = y - math.max(CHECK, h + 4) - 8
      else
        row.text:Show()
        row.button:Show()
        local x = PAD + row.indent * 20
        local textW = math.max(80, width - x - PAD)
        row.text:ClearAllPoints()
        row.text:SetPoint("TOPLEFT", x, y - 2)
        local capW = math.min(180, textW * 0.42)
        local h = textHeight(row.text, capW)
        row.button:ClearAllPoints()
        row.button:SetPoint("LEFT", row.text, "RIGHT", GAP, 0)
        if row.reloadBtn then
          row.reloadBtn:ClearAllPoints()
          row.reloadBtn:SetPoint("LEFT", row.button, "RIGHT", GAP, 0)
        end
        y = y - math.max(22, h) - 8
      end
    end

    local needed = -y + PAD
    if math.abs((self:GetHeight() or 0) - needed) > 1 then
      self:SetHeight(needed)
    end
    self.layingOut = false
  end

  function panel:Refresh()
    local visChanged = false
    for _, row in ipairs(rows) do
      local shown = (not row.visible) or (row.visible() == true)
      if row._lastShown ~= shown then
        row._lastShown = shown
        visChanged = true
      end
      if shown then
        local on = (not row.enabled) or row.enabled()
        if row.kind == "check" then
          row.cb:SetChecked(row.get() == true)
          row.cb:SetEnabled(on)
          row.hit:SetEnabled(on)
          paint(row.text, on)
        elseif row.kind == "choice" then
          local valueText = row.labelFor(row.get())
          row.button:SetText(valueText)
          local fs = row.button.GetFontString and row.button:GetFontString()
          local w = fs and fs:GetStringWidth() or 0
          row.button:SetWidth(math.max(120, (w > 0 and w or 80) + 28))
          row.button:SetEnabled(on)
          paint(row.text, on)
          if row.reloadBtn then
            local needsReload = ns.Theme and ns.Theme.NeedsReload and ns.Theme:NeedsReload()
            row.reloadBtn:SetWidth(96)
            row.reloadBtn:SetShown(needsReload and true or false)
          end
        end
      end
    end
    if visChanged then self:Layout() end
  end

  panel.rows = rows
  panel:SetScript("OnShow", function(self)
    self:Layout()
    self:Refresh()
  end)
  panel:SetScript("OnSizeChanged", function(self)
    if self:IsShown() then self:Layout() end
  end)

  self.panel = panel
  return panel
end

function Options:Init()
  if self.registered then return self.panel end
  if not ns.db then return nil end
  if ns.Proactive then ns.Proactive:EnsureSettings() end
  if ns.AmbientSync then ns.AmbientSync:EnsureSettings() end
  local panel = self:BuildPanel()
  if Settings and Settings.RegisterCanvasLayoutCategory then
    local category = Settings.RegisterCanvasLayoutCategory(panel, L.WINDOW_TITLE)
    Settings.RegisterAddOnCategory(category)
    self.category = category
  elseif InterfaceOptions_AddCategory then
    InterfaceOptions_AddCategory(panel)
  end
  self.registered = true
  return panel
end

function Options:Open()
  local panel = self:Init()
  if Settings and Settings.OpenToCategory and self.category and self.category.GetID then
    pcall(Settings.OpenToCategory, self.category:GetID())
  elseif InterfaceOptionsFrame_OpenToCategory and panel then
    pcall(InterfaceOptionsFrame_OpenToCategory, panel)
  end
end

local frame = CreateFrame("Frame")
frame:RegisterEvent("ADDON_LOADED")
frame:SetScript("OnEvent", function(_, _, name)
  if name ~= ADDON then return end
  frame:UnregisterEvent("ADDON_LOADED")
  Options:Init()
end)
