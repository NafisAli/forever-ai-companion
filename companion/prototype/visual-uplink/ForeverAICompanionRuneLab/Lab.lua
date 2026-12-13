-- Forever AI Companion — Rune Lab (throwaway in-game prototype).
-- Slash command: /runelab
-- Lets you test keystone treatments (A: Capstone, B: Studded Band, C: 21x3 Bar),
-- lore glyph sets (Titan-forged, Tinker schematics), palettes, layouts, anchors,
-- and trigger lossless TGA screenshots for external Node decode verification.
local _, ns = ...

local Codec = ns.Codec
local Glyphs = ns.Glyphs
local Renderer = ns.Renderer

local Lab = {}
ns.Lab = Lab

local floor = math.floor

local DEFAULTS = {
  keystone    = "capstone", -- "capstone" (A) | "band" (B) | "bar" (C)
  glyphSet    = "titan",    -- "titan" | "tinker"
  palette     = "rizzik8",  -- "rizzik4" | "rizzik8" | "fizzi4" | "fizzi8" | "prism"
  layout      = "arc8",     -- "arc8" | "arc12" | "ring8" | "ring12"
  cellPx      = 2,          -- 2 | 3 | 4
  anchor      = "center",   -- "center" | "top" | "launcher" | "window"
  payload     = "ask",      -- "tip" | "ask" | "context"
  showOutline = true,
  showGlow    = true,
  beatIdx     = 1,
}

-- Realistic JSON payloads matching the workbench presets (proactive tip, delta ask, initial context).
local PAYLOADS = {
  tip = '{"t":"tip","z":"Elwynn Forest","lv":9,"q":"Hogger is up near the southwest camp — bring a group or kite him to the fence."}',
  ask = '{"t":"ask","q":"Where should I turn in The Collector and what upgrades should I grab next?","z":"Elwynn Forest","lv":10,"cls":"MAGE","hp":218,"mp":395,"quests":["The Collector","Bounty on Garrick Padfoot","Report to Goldshire"],"gold":4250}',
  context = '{"t":"ctx","q":"What is the fastest route to level 15 from Goldshire?","z":"Elwynn Forest","sub":"Goldshire","lv":10,"cls":"MAGE","race":"Gnome","talents":"Frost 1","hp":218,"mp":395,"gold":4250,"gear":["Apprentice Robe","Bent Staff","Linen Boots","Worn Cloak","Frayed Bracers","Cracked Wand"],"bags":["Linen Cloth x18","Refreshing Spring Water x12","Darnassian Bleu x6","Hearthstone","Rough Stone x9","Peacebloom x4","Silverleaf x7","Minor Healing Potion x3"],"quests":[{"id":33,"t":"Wolves Across the Border","done":true},{"id":60,"t":"Kobold Candles","done":false,"p":"5/8"},{"id":47,"t":"Gold Dust Exchange","done":false,"p":"3/10"},{"id":123,"t":"The Collector","done":true},{"id":176,"t":"Wanted: Hogger","done":false},{"id":112,"t":"Collecting Kelp","done":false},{"id":62,"t":"The Fargodeep Mine","done":true}],"spells":["Fireball R2","Frostbolt R2","Arcane Intellect R1","Frost Armor R1","Conjure Water R1","Polymorph R1","Fire Blast R1"],"profs":["Herbalism 35","Alchemy 20","First Aid 40"],"note":"First-turn full character snapshot used to measure multi-beat capacity and visual pacing in WoW Classic Forever."}',
}

local function db()
  if not ForeverAICompanionRuneLab_DB then ForeverAICompanionRuneLab_DB = {} end
  for k, v in pairs(DEFAULTS) do
    if ForeverAICompanionRuneLab_DB[k] == nil then ForeverAICompanionRuneLab_DB[k] = v end
  end
  return ForeverAICompanionRuneLab_DB
end

local function chat(msg)
  if DEFAULT_CHAT_FRAME and DEFAULT_CHAT_FRAME.AddMessage then
    DEFAULT_CHAT_FRAME:AddMessage("|cff64d7ff[RuneLab]|r " .. msg)
  else
    print("[RuneLab] " .. msg)
  end
end

-- Computes the constellation layout table `h` for the current settings.
function Lab:MakeLayout(cfg)
  local mode = cfg.keystone
  local cx = (mode == "bar") and 10 or 5
  local isRing = cfg.layout == "ring8" or cfg.layout == "ring12"
  local N = (cfg.layout == "arc12" or cfg.layout == "ring12") and 12 or 8

  if isRing then
    local R = (N == 12) and 38 or 28
    local cy = R + (mode == "capstone" and 16 or 14)
    return { N = N, step = floor(64 / N), R = R, cx = cx, cy = cy, phase = 5, keystone = mode, glyphSet = cfg.glyphSet }
  else
    -- Crown arc centred at angle 48 (straight UP in COS64/SIN64).
    local step = (N == 12) and 2 or 3
    local R = (N == 12) and 74 or 62
    local halfSpan = floor(((N - 1) * step) / 2)
    local phase = (48 - halfSpan + 64) % 64
    local cy = R + (mode == "capstone" and 16 or (mode == "band" and 15 or 12))
    return { N = N, step = step, R = R, cx = cx, cy = cy, phase = phase, keystone = mode, glyphSet = cfg.glyphSet }
  end
end

function Lab:BuildAll()
  local cfg = db()
  local pal = Glyphs.PALETTES[cfg.palette] or Glyphs.PALETTES.rizzik8
  local text = PAYLOADS[cfg.payload] or PAYLOADS.ask
  local single = Codec.Frame(text)
  local layout = self:MakeLayout(cfg)
  local beats = Glyphs.RuneBeats(single, layout, pal.bits, 7)
  local builtBeats = {}
  for i = 1, #beats do
    builtBeats[i] = Glyphs.BuildRunes(beats[i].frame, beats[i].h, pal, i + 2)
  end
  local capBytes = floor(Glyphs.CapacityBits(beats[1].h, pal.bits) / 8)
  local perRune = floor(capBytes / layout.N)
  local kx, ky = Renderer:ResolveOrigin(cfg.anchor, beats[1].h, cfg.cellPx)
  local opts = {
    cellPx = cfg.cellPx,
    kx = kx,
    ky = ky,
    showOutline = cfg.showOutline,
    showGlow = cfg.showGlow,
  }
  if cfg.beatIdx > #builtBeats then cfg.beatIdx = 1 end
  self.state = {
    cfg = cfg,
    pal = pal,
    text = text,
    single = single,
    layout = layout,
    beats = beats,
    builtBeats = builtBeats,
    capBytes = capBytes,
    perRune = perRune,
    opts = opts,
  }
  return self.state
end

function Lab:Refresh(autoShow)
  local st = self:BuildAll()
  self:UpdatePanel()
  if autoShow or Renderer.mode == "hold" then
    Renderer.looping = false
    Renderer:ShowHold(st.builtBeats[st.cfg.beatIdx], st.pal, st.opts)
  elseif Renderer.mode == "burst" then
    Renderer:PlayBurst(st.builtBeats, st.pal, st.opts)
  end
end

function Lab:ShowHold()
  local st = self:BuildAll()
  Renderer.looping = false
  Renderer:ShowHold(st.builtBeats[st.cfg.beatIdx], st.pal, st.opts)
  self:UpdatePanel()
end

function Lab:PlayBurst(loop)
  local st = self:BuildAll()
  Renderer.looping = loop and true or false
  Renderer:PlayBurst(st.builtBeats, st.pal, st.opts, function()
    self:UpdatePanel()
  end)
  self:UpdatePanel()
end

function Lab:HideConstellation()
  Renderer.looping = false
  Renderer:Stop()
  self:UpdatePanel()
end

-- Captures a lossless TGA screenshot during a guaranteed opaque integer-pixel Hold.
function Lab:TakeDecodeShot()
  local st = self:BuildAll()
  Renderer.looping = false
  -- Hide the lab control panel briefly if it might overlap the constellation.
  local panelWasShown = self.panel and self.panel:IsShown()
  if panelWasShown then self.panel:Hide() end
  Renderer:ShowHold(st.builtBeats[st.cfg.beatIdx], st.pal, st.opts)

  local prevFmt = GetCVar and GetCVar("screenshotFormat") or nil
  if SetCVar then pcall(SetCVar, "screenshotFormat", "tga") end

  -- Wait 2 rendered frames so the opaque Hold is guaranteed in the framebuffer.
  local waitFrames = 0
  local shotDriver = self.shotDriver or CreateFrame("Frame")
  self.shotDriver = shotDriver
  shotDriver:SetScript("OnUpdate", function(f)
    waitFrames = waitFrames + 1
    if waitFrames < 3 then return end
    f:SetScript("OnUpdate", nil)
    if Screenshot then Screenshot() end
    chat(string.format(
      "TGA shot taken! key=%s glyphs=%s pal=%s cell=%dpx beat=%d/%d origin=(%d,%d) frame=%dB (payload %dB). Run: node companion/prototype/visual-uplink/decode-shot.mjs",
      st.cfg.keystone, st.cfg.glyphSet, st.cfg.palette, st.cfg.cellPx,
      st.cfg.beatIdx, #st.builtBeats, st.opts.kx, st.opts.ky, #st.single, #st.text
    ))
    -- Restore screenshot format and panel after a short delay so WoW finishes writing TGA.
    local restore = function()
      if SetCVar and prevFmt and prevFmt ~= "" then pcall(SetCVar, "screenshotFormat", prevFmt) end
      if panelWasShown and self.panel then self.panel:Show() end
    end
    if C_Timer and C_Timer.After then
      C_Timer.After(0.5, restore)
    else
      restore()
    end
  end)
end

-- ----------------------------------------------------------- Control Panel ---

local BACKDROP_TEMPLATE = BackdropTemplateMixin and "BackdropTemplate" or nil

local function makeChip(parent, text, w, h, onClick)
  local b = CreateFrame("Button", nil, parent, BACKDROP_TEMPLATE)
  b:SetSize(w, h)
  if b.SetBackdrop then
    b:SetBackdrop({
      bgFile = "Interface\\Buttons\\WHITE8X8",
      edgeFile = "Interface\\Tooltips\\UI-Tooltip-Border",
      edgeSize = 10,
      insets = { left = 2, right = 2, top = 2, bottom = 2 },
    })
  end
  local fs = b:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  fs:SetPoint("CENTER", 0, 0)
  fs:SetText(text)
  b.label = fs
  b:SetScript("OnClick", onClick)
  function b:SetActive(active)
    if self.SetBackdropColor then
      if active then
        self:SetBackdropColor(0.20, 0.44, 0.62, 0.95)
        self:SetBackdropBorderColor(0.55, 0.85, 1.0, 1)
      else
        self:SetBackdropColor(0.11, 0.11, 0.14, 0.9)
        self:SetBackdropBorderColor(0.35, 0.35, 0.42, 0.85)
      end
    end
  end
  b:SetActive(false)
  return b
end

function Lab:BuildPanel()
  if self.panel then return self.panel end
  local f = CreateFrame("Frame", "ForeverAICompanionRuneLabPanel", UIParent, BACKDROP_TEMPLATE)
  f:SetSize(356, 442)
  f:SetPoint("BOTTOMLEFT", UIParent, "BOTTOMLEFT", 28, 120)
  f:SetFrameStrata("DIALOG")
  f:SetFrameLevel(40)
  f:SetMovable(true)
  f:EnableMouse(true)
  f:SetClampedToScreen(true)
  f:RegisterForDrag("LeftButton")
  f:SetScript("OnDragStart", f.StartMoving)
  f:SetScript("OnDragStop", f.StopMovingOrSizing)
  if f.SetBackdrop then
    f:SetBackdrop({
      bgFile = "Interface\\Buttons\\WHITE8X8",
      edgeFile = "Interface\\Tooltips\\UI-Tooltip-Border",
      edgeSize = 14,
      insets = { left = 3, right = 3, top = 3, bottom = 3 },
    })
    f:SetBackdropColor(0.06, 0.06, 0.08, 0.94)
    f:SetBackdropBorderColor(0.75, 0.62, 0.36, 0.95)
  end

  local title = f:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  title:SetPoint("TOPLEFT", 12, -10)
  title:SetText("Visual Uplink — Rune Lab")

  local close = CreateFrame("Button", nil, f, "UIPanelCloseButton")
  close:SetSize(24, 24)
  close:SetPoint("TOPRIGHT", -3, -3)
  close:SetScript("OnClick", function() f:Hide() end)

  self.groups = {}
  local y = -34

  local function addRow(label, key, items)
    local lbl = f:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    lbl:SetPoint("TOPLEFT", 12, y)
    lbl:SetTextColor(0.75, 0.75, 0.82)
    lbl:SetText(label)
    y = y - 14
    local x = 12
    local rowW = 332
    local gap = 4
    local bw = floor((rowW - gap * (#items - 1)) / #items)
    self.groups[key] = {}
    for _, item in ipairs(items) do
      local val, txt = item[1], item[2]
      local btn = makeChip(f, txt, bw, 20, function()
        local cfg = db()
        cfg[key] = val
        cfg.beatIdx = 1
        self:Refresh(true)
      end)
      btn:SetPoint("TOPLEFT", x, y)
      self.groups[key][val] = btn
      x = x + bw + gap
    end
    y = y - 26
  end

  addRow("Keystone treatment (A / B / C)", "keystone", {
    { "capstone", "A: Capstone" },
    { "band",     "B: Studded Band" },
    { "bar",      "C: 21x3 Bar" },
  })
  addRow("Glyph family (14x14 lore sets)", "glyphSet", {
    { "titan",  "Titan-forged" },
    { "tinker", "Tinker schematics" },
  })
  addRow("Palette", "palette", {
    { "rizzik4", "Riz 4c" },
    { "rizzik8", "Riz 8c" },
    { "fizzi4",  "Fiz 4c" },
    { "fizzi8",  "Fiz 8c" },
    { "prism",   "Gems 8c" },
  })
  addRow("Constellation", "layout", {
    { "arc8",   "Arc 8" },
    { "arc12",  "Arc 12" },
    { "ring8",  "Ring 8" },
    { "ring12", "Ring 12" },
  })
  addRow("Physical cell size", "cellPx", {
    { 2, "2 px" },
    { 3, "3 px" },
    { 4, "4 px" },
  })
  addRow("Anchor", "anchor", {
    { "center",   "Center" },
    { "top",      "Top" },
    { "launcher", "Launcher" },
    { "window",   "Window" },
  })
  addRow("Payload", "payload", {
    { "tip",     "Tip ~120B" },
    { "ask",     "Ask ~260B" },
    { "context", "Ctx ~1.1KB" },
  })

  -- Style toggles (Outline, Glow)
  local togOut = makeChip(f, "Engraved Outline", 164, 20, function()
    local cfg = db()
    cfg.showOutline = not cfg.showOutline
    self:Refresh(true)
  end)
  togOut:SetPoint("TOPLEFT", 12, y)
  local togGlow = makeChip(f, "Glow + Motes", 164, 20, function()
    local cfg = db()
    cfg.showGlow = not cfg.showGlow
    self:Refresh(true)
  end)
  togGlow:SetPoint("TOPLEFT", 180, y)
  self.togOut, self.togGlow = togOut, togGlow
  y = y - 26

  -- Telemetry readout box
  local info = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  info:SetPoint("TOPLEFT", 12, y)
  info:SetWidth(332)
  info:SetJustifyH("LEFT")
  info:SetTextColor(0.86, 0.92, 0.98)
  self.infoText = info
  y = y - 34

  -- Action buttons
  local actY = y
  local bHold = makeChip(f, "Hold", 62, 22, function() self:ShowHold() end)
  bHold:SetPoint("TOPLEFT", 12, actY)
  local bBurst = makeChip(f, "Burst", 62, 22, function() self:PlayBurst(false) end)
  bBurst:SetPoint("TOPLEFT", 78, actY)
  local bLoop = makeChip(f, "Loop", 54, 22, function()
    if Renderer.looping then self:ShowHold() else self:PlayBurst(true) end
  end)
  bLoop:SetPoint("TOPLEFT", 144, actY)
  local bBeat = makeChip(f, "Beat+", 54, 22, function()
    local st = self.state or self:BuildAll()
    st.cfg.beatIdx = (st.cfg.beatIdx % #st.builtBeats) + 1
    self:ShowHold()
  end)
  bBeat:SetPoint("TOPLEFT", 202, actY)
  local bHide = makeChip(f, "Hide", 84, 22, function() self:HideConstellation() end)
  bHide:SetPoint("TOPLEFT", 260, actY)

  local bShot = makeChip(f, "Capture Lossless TGA Screenshot (Decode Check)", 332, 24, function()
    self:TakeDecodeShot()
  end)
  bShot:SetPoint("TOPLEFT", 12, actY - 28)
  if bShot.SetBackdropColor then
    bShot:SetBackdropColor(0.16, 0.42, 0.26, 0.95)
    bShot:SetBackdropBorderColor(0.42, 0.85, 0.56, 1)
  end

  self.bHold, self.bBurst, self.bLoop = bHold, bBurst, bLoop
  self.panel = f
  f:Hide()
  return f
end

function Lab:UpdatePanel()
  if not self.panel then return end
  local st = self.state or self:BuildAll()
  local cfg = st.cfg
  for key, btns in pairs(self.groups) do
    for val, btn in pairs(btns) do
      btn:SetActive(cfg[key] == val)
    end
  end
  self.togOut:SetActive(cfg.showOutline)
  self.togGlow:SetActive(cfg.showGlow)
  self.bHold:SetActive(Renderer.mode == "hold")
  self.bBurst:SetActive(Renderer.mode == "burst" and not Renderer.looping)
  self.bLoop:SetActive(Renderer.mode == "burst" and Renderer.looping)

  local set = Glyphs.SETS[cfg.glyphSet] or Glyphs.SETS.titan
  local dur = Renderer:TotalBurstSeconds(#st.builtBeats)
  self.infoText:SetText(string.format(
    "%s (%d cells/glyph avg) · %d B/beat (~%d B/rune)\nPayload %dB -> %dB frame · beat %d/%d (%.2fs burst) · origin (%d,%d)px @ %dx%d",
    set.name, floor(set.avgCells + 0.5), st.capBytes, st.perRune,
    #st.text, #st.single, cfg.beatIdx, #st.builtBeats, dur,
    st.opts.kx, st.opts.ky, Renderer.physW or 0, Renderer.physH or 0
  ))
end

function Lab:Toggle()
  local p = self:BuildPanel()
  if p:IsShown() then
    p:Hide()
  else
    p:Show()
    self:ShowHold()
  end
end

-- ---------------------------------------------------------- Slash Commands ---

local function handleSlash(msg)
  local args = {}
  for w in (msg or ""):gmatch("%S+") do args[#args + 1] = w:lower() end
  local cmd = args[1]
  if not cmd or cmd == "" then
    Lab:Toggle()
    return
  end
  local cfg = db()
  if cmd == "show" or cmd == "hold" then
    Lab:BuildPanel():Show()
    Lab:ShowHold()
  elseif cmd == "hide" then
    Lab:HideConstellation()
  elseif cmd == "burst" then
    Lab:PlayBurst(false)
  elseif cmd == "loop" then
    Lab:PlayBurst(true)
  elseif cmd == "shot" then
    Lab:TakeDecodeShot()
  elseif cmd == "key" and (args[2] == "capstone" or args[2] == "band" or args[2] == "bar") then
    cfg.keystone = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "glyphs" and Glyphs.SETS[args[2]] then
    cfg.glyphSet = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "pal" and Glyphs.PALETTES[args[2]] then
    cfg.palette = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "layout" and (args[2] == "arc8" or args[2] == "arc12" or args[2] == "ring8" or args[2] == "ring12") then
    cfg.layout = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "cell" and (args[2] == "2" or args[2] == "3" or args[2] == "4") then
    cfg.cellPx = tonumber(args[2]); Lab:Refresh(true)
  elseif cmd == "anchor" and (args[2] == "center" or args[2] == "top" or args[2] == "launcher" or args[2] == "window") then
    cfg.anchor = args[2]; Lab:Refresh(true)
  elseif cmd == "payload" and PAYLOADS[args[2]] then
    cfg.payload = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  else
    chat("Usage: /runelab [show|hide|burst|loop|shot] | key capstone|band|bar | glyphs titan|tinker | pal rizzik4|rizzik8|fizzi4|fizzi8|prism | layout arc8|arc12|ring8|ring12 | cell 2|3|4 | anchor center|top|launcher|window")
  end
end

if SlashCmdList then
  SLASH_FOREVERAICOMPANIONRUNELAB1 = "/runelab"
  SLASH_FOREVERAICOMPANIONRUNELAB2 = "/rlab"
  SlashCmdList.FOREVERAICOMPANIONRUNELAB = handleSlash
end

if CreateFrame then
  local ev = CreateFrame("Frame")
  ev:RegisterEvent("PLAYER_LOGIN")
  ev:SetScript("OnEvent", function()
    db()
    chat("Loaded. Type /runelab to open the Visual Uplink Rune Lab.")
  end)
end
