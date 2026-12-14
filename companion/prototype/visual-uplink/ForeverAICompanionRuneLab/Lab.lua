-- Forever AI Companion — Rune Lab (throwaway in-game prototype).
-- Slash command: /runelab
-- Lets you test keystone treatments (A: Capstone, B: Studded Band, C: 21x3 Bar),
-- lore glyph sets (Titan-forged, Tinker schematics), palettes, layouts, anchors,
-- and trigger lossless TGA screenshots for external Node decode verification.
local _, ns = ...

local Codec = ns.Codec
local Glyphs = ns.Glyphs
local Shapes = ns.Shapes
local Renderer = ns.Renderer

local Lab = {}
ns.Lab = Lab

local floor, min, max = math.floor, math.min, math.max

local PARADIGM_ORDER = {
  "runes", "bezel", "starlight", "leylines", "mandala", "heptapod",
  "aurora", "naaru", "helix", "orbs", "sunwell",
}
local PARADIGM_LABELS = {
  runes     = "Runes",
  bezel     = "Bezel",
  starlight = "Starlight",
  leylines  = "Leylines",
  mandala   = "Mandala",
  heptapod  = "Ink Ring",
  aurora    = "Aurora",
  naaru     = "Naaru",
  helix     = "Helix",
  orbs      = "Orbs",
  sunwell   = "Sunwell",
}

local DEFAULTS = {
  paradigm    = "bezel",    -- "runes" | "bezel" | "starlight" | "leylines" | "mandala" | "heptapod" | "aurora" | "naaru" | "helix" | "orbs" | "sunwell"
  keystone    = "capstone", -- "capstone" (A) | "band" (B) | "bar" (C)
  glyphSet    = "titan",    -- "titan" | "tinker"
  palette     = "fizzi4",   -- 4c default per live feedback (outline ON + glow ON)
  layout      = "ring12",   -- "arc8" | "arc12" | "arc16" | "ring8" | "ring12" | "ring16" | "halo16" | "wings12" | "diamond12" | "pillars12"
  cellPx      = 2,          -- 2 | 3 | 4
  anchor      = "portrait", -- "portrait" | "window" | "launcher" | "top" | "center"
  payload     = "ask",      -- "cancel" | "tip" | "ask" | "context" | "turn1"
  timing      = "fast",     -- "fast" (250ms/beat) | "classic" (460ms/beat)
  showOutline = true,       -- 4c + outline ON + feathered glow ON
  showGlow    = true,
  beatIdx     = 1,
}

-- Realistic payloads calibrated to live Packetloss- context-cache.json LZW wire sizes:
--   cancel  : ~35 B wire   (out-of-band cancel)
--   tip     : ~245 B wire  (proactive tip with compact sync)
--   ask     : ~660 B wire  (normal delta ask — ~85-90% of all turns)
--   context : ~1.1 KB wire (medium delta: +inventory changed)
--   turn1   : ~4.7 KB wire (cold Turn-1 Tier 1+2 character snapshot)
local function buildTurn1Payload()
  local items = {}
  local names = {
    "Linen Cloth", "Wool Cloth", "Silk Cloth", "Peacebloom", "Silverleaf", "Earthroot",
    "Mageroyal", "Briarthorn", "Minor Healing Potion", "Lesser Healing Potion",
    "Refreshing Spring Water", "Darnassian Bleu", "Tough Jerky", "Rough Stone",
    "Coarse Stone", "Copper Ore", "Tin Ore", "Light Leather", "Medium Leather",
    "Hearthstone", "Mining Pick", "Skinning Knife", "Soul Shard", "Flash Powder",
  }
  for i = 1, #names do
    items[#items + 1] = string.format('{"id":%d,"n":"%s","q":%d,"ilvl":%d,"qual":"common"}', 2500 + i * 17, names[i], (i * 3) % 19 + 1, 5 + (i % 18))
  end
  local quests = {}
  local qtitles = {
    "The Defias Brotherhood", "The Collector", "Wanted: Hogger", "Redridge Goulash",
    "A Baying of Gnolls", "Blackrock Menace", "The Price of Shoes", "Hilary's Necklace",
    "Selling Fish", "Murloc Poachers", "Messenger to Stormwind", "Dry Times",
    "The Legend of Stalvan", "Raven Hill", "The Totem of Infliction", "Look To The Stars",
  }
  for i = 1, #qtitles do
    quests[#quests + 1] = string.format('{"id":%d,"t":"%s","lv":%d,"done":%s,"obj":["Slay targets %d/10","Collect proofs %d/6"],"zone":"Westfall"}',
      100 + i * 13, qtitles[i], 14 + (i % 8), (i % 3 == 0) and "true" or "false", i % 10, i % 6)
  end
  local gear = {}
  local slots = { "head","neck","shoulder","back","chest","wrist","hands","waist","legs","feet","finger1","finger2","trinket1","mainHand","offHand","ranged" }
  for i = 1, #slots do
    gear[#gear + 1] = string.format('"%s":{"id":%d,"n":"Sturdy %s of the Owl","ilvl":%d,"stats":{"STA":%d,"INT":%d,"SPI":%d}}',
      slots[i], 4100 + i * 29, slots[i], 18 + (i % 7), 3 + (i % 6), 4 + (i % 5), 2 + (i % 4))
  end
  return '{"id":1,"chat":"c-1","q":"What is the fastest route to level 25 and which dungeon upgrades should I chase first?","prefs":{"thoughts":true,"length":"normal"},'
    .. '"context":{"character":{"name":"Packetloss","race":"Gnome","class":"Mage","level":18,"zone":"Westfall","subzone":"Sentinel Hill","hp":482,"mp":910,"gold":"4g 25s 18c"},'
    .. '"position":{"map":"Westfall","x":56.4,"y":47.2,"facing":1.84,"resting":true},"target":{"name":"Gryan Stoutmantle","level":30,"hostile":false},'
    .. '"buffs":["Arcane Intellect R2 (24m)","Frost Armor R2 (21m)","Well Fed (+4 STA/SPI)"],"professions":["Tailoring 85/150","Enchanting 62/150","First Aid 75/150"],'
    .. '"gear":{' .. table.concat(gear, ",") .. '},"inventory":[' .. table.concat(items, ",") .. '],"quests":[' .. table.concat(quests, ",") .. ']}}'
end

local PAYLOADS = {
  cancel = '{"id":42,"cancel":true}',
  tip = '{"id":43,"chat":"fn-1","q":"__PROACTIVE__:zone:Westfall","sync":1,"context":{"position":{"map":"Westfall","sub":"Sentinel Hill","x":56.4,"y":47.2,"resting":true},"character":{"lv":18,"xpPct":72}}}',
  ask = '{"id":44,"chat":"c-1","q":"Where should I turn in The Collector and what upgrades should I grab next?","prefs":{"thoughts":true,"length":"normal"},"sync":1,"context":{"position":{"map":"Elwynn Forest","sub":"Goldshire","x":42.1,"y":65.8,"facing":2.41,"resting":true},"target":{"name":"Marshal Dughan","level":35,"reaction":"friendly","questGiver":true},"buffs":[{"name":"Arcane Intellect","rank":2,"remMin":22},{"name":"Frost Armor","rank":2,"remMin":19},{"name":"Well Fed","stat":"STA+4","remMin":14},{"name":"Blessing of Wisdom","remMin":4}],"recentErrors":["Not enough mana","Target not in line of sight"],"screen":{"open":"merchant","npc":"Brother Danil","repair":true,"items":["Linen Bag","Refreshing Spring Water","Simple Wood","Flint and Tinder"]}}}',
  context = '{"id":45,"chat":"c-1","q":"What should I do with all these Linen Cloth stacks and which vendor pays best?","prefs":{"thoughts":true,"length":"normal"},"sync":1,"context":{"position":{"map":"Westfall","sub":"Sentinel Hill","x":56.4,"y":47.2,"resting":true},"target":{"name":"Bryan Cross","level":25,"reaction":"friendly"},"buffs":["Arcane Intellect R2","Frost Armor R2","Well Fed"],"inventory":[{"id":2589,"n":"Linen Cloth","q":20},{"id":2589,"n":"Linen Cloth","q":20},{"id":2589,"n":"Linen Cloth","q":18},{"id":2592,"n":"Wool Cloth","q":11},{"id":159,"n":"Refreshing Spring Water","q":14},{"id":2070,"n":"Darnassian Bleu","q":8},{"id":6948,"n":"Hearthstone","q":1},{"id":2835,"n":"Rough Stone","q":12},{"id":2447,"n":"Peacebloom","q":7},{"id":765,"n":"Silverleaf","q":9},{"id":118,"n":"Minor Healing Potion","q":5},{"id":858,"n":"Lesser Healing Potion","q":3},{"id":2996,"n":"Bolt of Linen Cloth","q":6},{"id":2320,"n":"Coarse Thread","q":10},{"id":1434,"n":"Glowing Wax Stick","q":4},{"id":2046,"n":"Battered Leather Belt","q":1,"qual":"uncommon","ilvl":16},{"id":3184,"n":"Defias Rapier","q":1,"qual":"uncommon","ilvl":19}]}}',
  turn1 = buildTurn1Payload(),
}

local CFG_VERSION = 2

local function db()
  if not ForeverAICompanionRuneLab_DB then ForeverAICompanionRuneLab_DB = {} end
  if ForeverAICompanionRuneLab_DB._v ~= CFG_VERSION then
    ForeverAICompanionRuneLab_DB._v = CFG_VERSION
    ForeverAICompanionRuneLab_DB.paradigm = DEFAULTS.paradigm
    ForeverAICompanionRuneLab_DB.palette = DEFAULTS.palette
    ForeverAICompanionRuneLab_DB.showOutline = DEFAULTS.showOutline
    ForeverAICompanionRuneLab_DB.showGlow = DEFAULTS.showGlow
  end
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

-- Computes the constellation layout table `h` for Runes (6 shapes + 2px Capstone gap).
function Lab:MakeLayout(cfg)
  local mode = cfg.keystone
  local cx = (mode == "bar") and 10 or 5
  -- +2 cells (cy = R + 18) guarantees an exact 2px clear air gap between the
  -- Capstone outline (row 8) and the topmost rune outline (row 10) at cellPx = 2.
  local capPad = (mode == "capstone") and 18 or ((mode == "band") and 16 or 14)

  if cfg.layout == "halo16" or cfg.layout == "halo12" then
    local N = (cfg.layout == "halo16") and 16 or 12
    local R = (N == 16) and 48 or 42
    return { N = N, step = 10, R = R, cx = cx, cy = R + capPad, phase = 2, keystone = mode, glyphSet = cfg.glyphSet }
  elseif cfg.layout == "wings12" or cfg.layout == "wings8" then
    local N = (cfg.layout == "wings12") and 12 or 8
    return { N = N, step = 11, R = 40, cx = cx, cy = 22, phase = 1, keystone = mode, glyphSet = cfg.glyphSet }
  elseif cfg.layout == "diamond12" or cfg.layout == "diamond8" then
    local N = (cfg.layout == "diamond12") and 12 or 8
    local R = (N == 12) and 46 or 34
    return { N = N, step = 12, R = R, cx = cx, cy = R + capPad, phase = 1, keystone = mode, glyphSet = cfg.glyphSet }
  elseif cfg.layout == "pillars12" or cfg.layout == "pillars8" then
    local N = (cfg.layout == "pillars12") and 12 or 8
    return { N = N, step = 13, R = 42, cx = cx, cy = 54, phase = 1, keystone = mode, glyphSet = cfg.glyphSet }
  end

  local isRing = cfg.layout == "ring8" or cfg.layout == "ring12" or cfg.layout == "ring16"
  local N = 8
  if cfg.layout == "arc12" or cfg.layout == "ring12" then N = 12
  elseif cfg.layout == "arc16" or cfg.layout == "ring16" then N = 16 end

  if isRing then
    -- step = 0 distributes N runes evenly around 360° (no 3-o'clock gap on Ring 12).
    local R = (N == 16) and 48 or ((N == 12) and 38 or 28)
    local phase = (N == 16) and 2 or ((N == 12) and 3 or 4)
    local cy = R + capPad
    return { N = N, step = 0, R = R, cx = cx, cy = cy, phase = phase, keystone = mode, glyphSet = cfg.glyphSet }
  else
    -- Crown arc centred at angle 48 (straight UP in COS64/SIN64).
    local step = (N == 8) and 3 or 2
    local R = (N == 16) and 96 or ((N == 12) and 76 or 62)
    local halfSpan = floor(((N - 1) * step) / 2)
    local phase = (48 - halfSpan + 64) % 64
    local cy = R + capPad
    return { N = N, step = step, R = R, cx = cx, cy = cy, phase = phase, keystone = mode, glyphSet = cfg.glyphSet }
  end
end

-- Computes layout parameters for any of the 10 Shape paradigms (measuring live UI window for Bezel!).
function Lab:MakeShapeLayout(cfg)
  local sh = cfg.paradigm
  local cellPx = cfg.cellPx or 2
  if sh == "bezel" then
    local _, _, wPx, hPx = Renderer:MeasureActiveWindow()
    local pA, pB
    if wPx and hPx then
      -- Fit exact live Companion Window or Compact HUD border!
      pA = max(24, min(240, floor((wPx / cellPx + 2) / 4)))
      pB = max(12, min(180, floor((hPx / cellPx + 2) / 4)))
    else
      -- Compact fallback gem-frame when no window is open
      pA, pB = 40, 18
    end
    return { keystone = "clasp", shape = "bezel", paramA = pA, paramB = pB, phase = 0, seed = 11 }
  elseif sh == "starlight" then
    return { keystone = "clasp", shape = "starlight", paramA = 96, paramB = 42, phase = 4, seed = 11 }
  elseif sh == "leylines" then
    return { keystone = "clasp", shape = "leylines", paramA = 128, paramB = 48, phase = 2, seed = 11 }
  elseif sh == "mandala" then
    return { keystone = "clasp", shape = "mandala", paramA = 50, paramB = 0, phase = 0, seed = 11 }
  elseif sh == "heptapod" then
    return { keystone = "clasp", shape = "heptapod", paramA = 46, paramB = 0, phase = 2, seed = 11 }
  elseif sh == "aurora" then
    return { keystone = "clasp", shape = "aurora", paramA = 132, paramB = 18, phase = 0, seed = 11 }
  elseif sh == "naaru" then
    return { keystone = "clasp", shape = "naaru", paramA = 46, paramB = 3, phase = 1, seed = 11 }
  elseif sh == "helix" then
    return { keystone = "clasp", shape = "helix", paramA = 126, paramB = 16, phase = 0, seed = 11 }
  elseif sh == "orbs" then
    return { keystone = "clasp", shape = "orbs", paramA = 68, paramB = 7, phase = 1, seed = 11 }
  else
    return { keystone = "clasp", shape = "sunwell", paramA = 54, paramB = 11, phase = 0, seed = 11 }
  end
end

function Lab:BuildAll()
  local cfg = db()
  Renderer:SetTiming(cfg.timing or "fast")
  local pal = Glyphs.PALETTES[cfg.palette] or Glyphs.PALETTES.fizzi4
  local text = PAYLOADS[cfg.payload] or PAYLOADS.ask
  local single = Codec.Frame(text)
  local paradigm = cfg.paradigm or "runes"
  local layout, beats, builtBeats, capBytes, perRune

  if paradigm ~= "runes" and Shapes.BY_NAME[paradigm] then
    layout = self:MakeShapeLayout(cfg)
    local effBits = min(pal.bits, 3)
    beats = Shapes.Beats(single, layout, effBits, 7)
    builtBeats = {}
    for i = 1, #beats do
      builtBeats[i] = Shapes.Build(beats[i].frame, beats[i].h, pal, i + 2)
    end
    capBytes = floor(Shapes.CapacityBits(beats[1].h, effBits) / 8)
    perRune = 0
  else
    layout = self:MakeLayout(cfg)
    beats = Glyphs.RuneBeats(single, layout, pal.bits, 7)
    builtBeats = {}
    for i = 1, #beats do
      builtBeats[i] = Glyphs.BuildRunes(beats[i].frame, beats[i].h, pal, i + 2)
    end
    capBytes = floor(Glyphs.CapacityBits(beats[1].h, pal.bits) / 8)
    perRune = floor(capBytes / layout.N)
  end

  local kx, ky = Renderer:ResolveOrigin(cfg.anchor, beats[1].h, cfg.cellPx)
  local opts = {
    cellPx = cfg.cellPx,
    kx = kx,
    ky = ky,
    anchor = cfg.anchor,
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

local function runProto(arg)
  if SlashCmdList and SlashCmdList.FAINPROTO then
    SlashCmdList.FAINPROTO(arg or "")
    return true
  end
  chat("Mock Addon UI (/aiproto) not found — enable ForeverAICompanionNext alongside RuneLab.")
  return false
end

function Lab:CycleParadigm(delta)
  local cfg = db()
  local idx = 1
  for i = 1, #PARADIGM_ORDER do
    if PARADIGM_ORDER[i] == cfg.paradigm then idx = i; break end
  end
  idx = ((idx - 1 + delta) % #PARADIGM_ORDER) + 1
  cfg.paradigm = PARADIGM_ORDER[idx]
  cfg.beatIdx = 1
  self:Refresh(true)
end

function Lab:BuildPanel()
  if self.panel then return self.panel end
  local f = CreateFrame("Frame", "ForeverAICompanionRuneLabPanel", UIParent, BACKDROP_TEMPLATE)
  f:SetSize(392, 526)
  f:SetPoint("BOTTOMLEFT", UIParent, "BOTTOMLEFT", 20, 86)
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
  title:SetText("Visual Uplink — 11-Paradigm Gallery + Mock UI")

  local close = CreateFrame("Button", nil, f, "UIPanelCloseButton")
  close:SetSize(24, 24)
  close:SetPoint("TOPRIGHT", -3, -3)
  close:SetScript("OnClick", function() f:Hide() end)

  self.groups = {}
  local y = -32
  local rowW = 368

  -- Direct controls for the #26 Mock Addon UI (/aiproto) so both are tested together!
  local protoLbl = f:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  protoLbl:SetPoint("TOPLEFT", 12, y)
  protoLbl:SetTextColor(0.95, 0.80, 0.45)
  protoLbl:SetText("Mock Addon UI (/aiproto) — live together")
  y = y - 14
  local protoBtns = {
    { "Window", function()
      runProto("")
      if C_Timer and C_Timer.After then C_Timer.After(0.05, function() self:Refresh(false) end) end
    end },
    { "HUD", function()
      runProto("hud")
      if C_Timer and C_Timer.After then C_Timer.After(0.05, function() self:Refresh(false) end) end
    end },
    { "Send Turn!", function()
      local win = _G.ForeverAICompanionProtoWindow
      if not (win and win:IsShown()) then runProto("") end
      runProto("turn")
      if C_Timer and C_Timer.After then C_Timer.After(0.05, function() self:PlayBurst(false) end) else self:PlayBurst(false) end
    end },
    { "Bubble", function()
      runProto("bubble 1")
      local cfg = db()
      local prev = cfg.payload
      cfg.payload = "tip"; cfg.beatIdx = 1
      self:PlayBurst(false)
      cfg.payload = prev
    end },
  }
  local pbw = floor((rowW - 4 * (#protoBtns - 1)) / #protoBtns)
  local px = 12
  for _, item in ipairs(protoBtns) do
    local b = makeChip(f, item[1], pbw, 20, item[2])
    b:SetPoint("TOPLEFT", px, y)
    if b.SetBackdropColor then
      b:SetBackdropColor(0.22, 0.17, 0.09, 0.94)
      b:SetBackdropBorderColor(0.85, 0.68, 0.34, 0.95)
    end
    px = px + pbw + 4
  end
  y = y - 26

  -- 11-Paradigm Gallery (Prev / Next + 2 compact button rows + live inspiration subtitle)
  local pLbl = f:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  pLbl:SetPoint("TOPLEFT", 12, y)
  pLbl:SetTextColor(0.65, 0.90, 1.0)
  pLbl:SetText("Visual Uplink Paradigm (11 modes — click or < / >)")
  local bPrev = makeChip(f, "<", 24, 16, function() self:CycleParadigm(-1) end)
  bPrev:SetPoint("TOPRIGHT", f, "TOPRIGHT", -40, y + 2)
  local bNext = makeChip(f, ">", 24, 16, function() self:CycleParadigm(1) end)
  bNext:SetPoint("TOPRIGHT", f, "TOPRIGHT", -12, y + 2)
  y = y - 16

  self.groups.paradigm = {}
  local pRows = {
    { "runes", "bezel", "starlight", "leylines", "mandala", "heptapod" },
    { "aurora", "naaru", "helix", "orbs", "sunwell" },
  }
  for _, row in ipairs(pRows) do
    local x = 12
    local bw = floor((rowW - 3 * (#row - 1)) / #row)
    for _, key in ipairs(row) do
      local btn = makeChip(f, PARADIGM_LABELS[key] or key, bw, 20, function()
        local cfg = db()
        cfg.paradigm = key
        cfg.beatIdx = 1
        self:Refresh(true)
      end)
      btn:SetPoint("TOPLEFT", x, y)
      self.groups.paradigm[key] = btn
      x = x + bw + 3
    end
    y = y - 23
  end

  local sub = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  sub:SetPoint("TOPLEFT", 12, y)
  sub:SetWidth(rowW)
  sub:SetJustifyH("LEFT")
  sub:SetTextColor(0.95, 0.85, 0.55)
  self.paradigmSub = sub
  y = y - 16

  local function addRow(label, key, items)
    local lbl = f:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    lbl:SetPoint("TOPLEFT", 12, y)
    lbl:SetTextColor(0.75, 0.75, 0.82)
    lbl:SetText(label)
    y = y - 14
    local x = 12
    local gap = 3
    local bw = floor((rowW - gap * (#items - 1)) / #items)
    self.groups[key] = {}
    for _, item in ipairs(items) do
      local val, txt = item[1], item[2]
      local btn = makeChip(f, txt, bw, 20, function()
        local cfg = db()
        cfg[key] = val
        if key == "layout" then cfg.paradigm = "runes" end
        cfg.beatIdx = 1
        self:Refresh(true)
      end)
      btn:SetPoint("TOPLEFT", x, y)
      self.groups[key][val] = btn
      x = x + bw + gap
    end
    y = y - 24
  end

  addRow("Rune constellation shapes (6 shapes, 2px Capstone gap)", "layout", {
    { "arc12",     "Arc" },
    { "ring12",    "Ring" },
    { "halo16",    "Twin Halo" },
    { "wings12",   "Wings" },
    { "diamond12", "Diamond" },
    { "pillars12", "Pillars" },
  })
  addRow("Palette (4c default; Clasp shapes use 4c/8c)", "palette", {
    { "fizzi4",   "Fiz 4c" },
    { "rizzik4",  "Riz 4c" },
    { "fizzi8",   "Fiz 8c" },
    { "rizzik8",  "Riz 8c" },
    { "fizzi16",  "Fiz 16c" },
    { "rizzik16", "Riz 16c" },
  })
  addRow("Anchor (Bezel hugs live window; close finishes in place)", "anchor", {
    { "portrait", "Portrait" },
    { "window",   "Win Top" },
    { "launcher", "Launcher" },
    { "top",      "Top" },
    { "center",   "Center" },
  })
  addRow("Real Packetloss- wire payloads (LZW compressed)", "payload", {
    { "cancel",  "Cancel" },
    { "tip",     "Tip" },
    { "ask",     "Ask 660B" },
    { "context", "Delta 1K" },
    { "turn1",   "Turn1 5K" },
  })

  -- Style & speed toggles (Outline, Glow, Beat Cadence, CellPx)
  local togOut = makeChip(f, "Outline", 88, 20, function()
    local cfg = db()
    cfg.showOutline = not cfg.showOutline
    self:Refresh(true)
  end)
  togOut:SetPoint("TOPLEFT", 12, y)
  local togGlow = makeChip(f, "Glow", 88, 20, function()
    local cfg = db()
    cfg.showGlow = not cfg.showGlow
    self:Refresh(true)
  end)
  togGlow:SetPoint("TOPLEFT", 104, y)
  local togFast = makeChip(f, "Fast 250ms", 92, 20, function()
    local cfg = db()
    cfg.timing = (cfg.timing == "fast") and "classic" or "fast"
    self:Refresh(true)
  end)
  togFast:SetPoint("TOPLEFT", 196, y)
  local togCell = makeChip(f, "Cell: 2px", 88, 20, function()
    local cfg = db()
    cfg.cellPx = (cfg.cellPx == 2) and 3 or 2
    self:Refresh(true)
  end)
  togCell:SetPoint("TOPLEFT", 292, y)
  self.togOut, self.togGlow, self.togFast, self.togCell = togOut, togGlow, togFast, togCell
  y = y - 26

  -- Telemetry readout box
  local info = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  info:SetPoint("TOPLEFT", 12, y)
  info:SetWidth(rowW)
  info:SetJustifyH("LEFT")
  info:SetTextColor(0.86, 0.92, 0.98)
  self.infoText = info
  y = y - 40

  -- Action buttons
  local actY = y
  local bHold = makeChip(f, "Hold", 68, 22, function() self:ShowHold() end)
  bHold:SetPoint("TOPLEFT", 12, actY)
  local bBurst = makeChip(f, "Burst", 68, 22, function() self:PlayBurst(false) end)
  bBurst:SetPoint("TOPLEFT", 84, actY)
  local bLoop = makeChip(f, "Loop", 64, 22, function()
    if Renderer.looping then self:ShowHold() else self:PlayBurst(true) end
  end)
  bLoop:SetPoint("TOPLEFT", 156, actY)
  local bBeat = makeChip(f, "Beat+", 64, 22, function()
    local st = self.state or self:BuildAll()
    st.cfg.beatIdx = (st.cfg.beatIdx % #st.builtBeats) + 1
    self:ShowHold()
  end)
  bBeat:SetPoint("TOPLEFT", 224, actY)
  local bHide = makeChip(f, "Hide", 88, 22, function() self:HideConstellation() end)
  bHide:SetPoint("TOPLEFT", 292, actY)

  local bShot = makeChip(f, "Capture Lossless TGA Screenshot (Decode Check)", rowW, 24, function()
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
  local isFast = (cfg.timing or "fast") == "fast"
  self.togFast:SetActive(isFast)
  self.togFast.label:SetText(isFast and "Fast 250ms" or "Classic 460ms")
  self.togCell:SetActive(cfg.cellPx == 3)
  self.togCell.label:SetText("Cell: " .. tostring(cfg.cellPx) .. "px")
  self.bHold:SetActive(Renderer.mode == "hold")
  self.bBurst:SetActive(Renderer.mode == "burst" and not Renderer.looping)
  self.bLoop:SetActive(Renderer.mode == "burst" and Renderer.looping)

  local paradigm = cfg.paradigm or "runes"
  local meta = Shapes.META[paradigm]
  if meta then
    self.paradigmSub:SetText(meta.name .. " — " .. meta.sub)
  else
    self.paradigmSub:SetText("Titan-forged Runes — 6 constellation shapes with 2px Capstone gap")
  end

  local dur = Renderer:TotalBurstSeconds(#st.builtBeats)
  local effBits = (paradigm == "runes") and st.pal.bits or min(st.pal.bits, 3)
  self.infoText:SetText(string.format(
    "%s · %dbpc · %d B/beat · JSON %dB -> %dB LZW\nBeat %d/%d (%.2fs burst) · origin (%d,%d)px @ %dx%d · %s",
    PARADIGM_LABELS[paradigm] or paradigm, effBits, st.capBytes, #st.text, #st.single,
    cfg.beatIdx, #st.builtBeats, dur,
    st.opts.kx, st.opts.ky, Renderer.physW or 0, Renderer.physH or 0, cfg.anchor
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
  elseif cmd == "next" then
    Lab:CycleParadigm(1)
  elseif cmd == "prev" then
    Lab:CycleParadigm(-1)
  elseif cmd == "mode" and (args[2] == "runes" or Shapes.BY_NAME[args[2]]) then
    cfg.paradigm = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "layout" and (args[2] == "arc8" or args[2] == "arc12" or args[2] == "arc16" or args[2] == "ring8" or args[2] == "ring12" or args[2] == "ring16" or args[2] == "halo12" or args[2] == "halo16" or args[2] == "wings8" or args[2] == "wings12" or args[2] == "diamond8" or args[2] == "diamond12" or args[2] == "pillars8" or args[2] == "pillars12") then
    cfg.paradigm = "runes"; cfg.layout = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "cell" and (args[2] == "2" or args[2] == "3" or args[2] == "4") then
    cfg.cellPx = tonumber(args[2]); Lab:Refresh(true)
  elseif cmd == "anchor" and (args[2] == "portrait" or args[2] == "window" or args[2] == "launcher" or args[2] == "top" or args[2] == "center") then
    cfg.anchor = args[2]; Lab:Refresh(true)
  elseif cmd == "payload" and PAYLOADS[args[2]] then
    cfg.payload = args[2]; cfg.beatIdx = 1; Lab:Refresh(true)
  elseif cmd == "timing" and (args[2] == "fast" or args[2] == "classic") then
    cfg.timing = args[2]; Lab:Refresh(true)
  else
    chat("Usage: /runelab [show|hide|burst|loop|shot] | pal rizzik8|rizzik16|fizzi8|fizzi16|rizzik4|fizzi4 | layout arc8|arc12|arc16|ring8|ring12|ring16 | anchor portrait|window|launcher|top|center | payload cancel|tip|ask|context|turn1 | timing fast|classic")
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
