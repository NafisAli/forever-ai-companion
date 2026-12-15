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
  paradigm    = "runes",    -- Winner: Titan Runes Twin Halo + Centered Capstone + 4c
  keystone    = "capstone", -- "capstone" (A) | "band" (B) | "bar" (C)
  glyphSet    = "titan",    -- "titan" | "tinker"
  palette     = "fizzi4",   -- 4c default per live feedback (outline ON + glow ON)
  layout      = "halo16",   -- Winner: Twin Halo (6 inner + 10 outer, Capstone centered)
  cellPx      = 2,          -- 2 | 3 | 4
  anchor      = "halo",     -- "halo" (independent movable always-on-top) | "portrait" | "window" | "launcher" | "top" | "center"
  payload     = "ask",      -- "cancel" | "tip" | "ask" | "context" | "turn1"
  timing      = "fast",     -- "fast" (250ms/beat) | "classic" (460ms/beat)
  showOutline = true,       -- 4c + outline ON + feathered glow ON
  showGlow    = true,
  beatIdx     = 1,
  moverX      = 0.50,       -- Saved normalized screen X for independent movable Halo frame
  moverY      = 0.24,       -- Saved normalized screen Y (upper-center, clear of bars & frames)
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

local function db()
  if not ForeverAICompanionRuneLab_DB then ForeverAICompanionRuneLab_DB = {} end
  if (ForeverAICompanionRuneLab_DB.paradigm == nil and ForeverAICompanionRuneLab_DB._v ~= 3)
     or ForeverAICompanionRuneLab_DB._v == 2 then
    ForeverAICompanionRuneLab_DB._v = 3
    ForeverAICompanionRuneLab_DB.paradigm = DEFAULTS.paradigm
    ForeverAICompanionRuneLab_DB.layout = DEFAULTS.layout
    ForeverAICompanionRuneLab_DB.keystone = DEFAULTS.keystone
    ForeverAICompanionRuneLab_DB.glyphSet = DEFAULTS.glyphSet
    ForeverAICompanionRuneLab_DB.palette = DEFAULTS.palette
    ForeverAICompanionRuneLab_DB.anchor = DEFAULTS.anchor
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
    -- Winner layout: Twin Halo with Capstone centered dead-middle (cx=5, cy=4).
    -- R=44, rIn=23 (53%): 0 stroke clips, 0 outline touches, 0 Capstone touches across all 64 phases!
    local N = (cfg.layout == "halo16") and 16 or 12
    local R = (N == 16) and 44 or 42
    local cyCenter = (mode == "capstone") and 4 or 1
    return { N = N, step = 10, R = R, cx = cx, cy = cyCenter, phase = 2, keystone = mode, glyphSet = cfg.glyphSet }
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

  local moverPos = { x = cfg.moverX or 0.50, y = cfg.moverY or 0.24 }
  local kx, ky = Renderer:ResolveOrigin(cfg.anchor, beats[1].h, cfg.cellPx, nil, moverPos)
  local opts = {
    cellPx = cfg.cellPx,
    kx = kx,
    ky = ky,
    anchor = cfg.anchor,
    moverPos = moverPos,
    showOutline = cfg.showOutline,
    showGlow = cfg.showGlow,
  }
  if Renderer.moveMode and Renderer.mover then
    Renderer:SyncMoverVisual(cfg.moverX, cfg.moverY, beats[1].h, cfg.cellPx)
  end
  if Renderer.duiAnchor then
    Renderer:SyncDuiAnchorSize(beats[1].h, cfg.cellPx)
  end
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

function Lab:Refresh(autoShow, preferBurst)
  local st = self:BuildAll()
  self:UpdatePanel()
  if preferBurst or Renderer.mode == "burst" then
    local keepLoop = Renderer.looping and not preferBurst
    Renderer.looping = keepLoop
    Renderer:PlayBurst(st.builtBeats, st.pal, st.opts, function()
      self:UpdatePanel()
    end)
  elseif autoShow or Renderer.mode == "hold" then
    Renderer.looping = false
    Renderer:ShowHold(st.builtBeats[st.cfg.beatIdx], st.pal, st.opts)
  end
end

function Lab:ShowHold()
  self:StopTour()
  local st = self:BuildAll()
  Renderer.looping = false
  Renderer:ShowHold(st.builtBeats[st.cfg.beatIdx], st.pal, st.opts)
  self:UpdatePanel()
end

function Lab:PlayBurst(loop)
  if loop then self:StopTour() end
  local st = self:BuildAll()
  Renderer.looping = loop and true or false
  Renderer:PlayBurst(st.builtBeats, st.pal, st.opts, function()
    self:UpdatePanel()
  end)
  self:UpdatePanel()
end

function Lab:HideConstellation()
  self:StopTour()
  Renderer:SetMoveMode(false)
  Renderer.looping = false
  Renderer:Stop()
  self:UpdatePanel()
end

-- Hands-free Auto-Tour: cycles through all 11 paradigms live, playing a crisp
-- animated burst of each one right onto your Mock Addon UI!
function Lab:StopTour()
  self.touring = false
  if self.tourDriver then self.tourDriver:SetScript("OnUpdate", nil) end
end

function Lab:StartTour()
  self.touring = true
  self.tourDriver = self.tourDriver or CreateFrame("Frame")
  local waitUntil = 0
  local function stepTour()
    if not self.touring then return end
    local st = self:BuildAll()
    self:UpdatePanel()
    Renderer.looping = false
    Renderer:PlayBurst(st.builtBeats, st.pal, st.opts, function()
      self:UpdatePanel()
    end)
    local dur = Renderer:TotalBurstSeconds(#st.builtBeats)
    waitUntil = (GetTime and GetTime() or 0) + max(2.2, dur + 0.9)
  end
  stepTour()
  self.tourDriver:SetScript("OnUpdate", function()
    if not self.touring then return end
    if (GetTime and GetTime() or 0) >= waitUntil then
      local cfg = db()
      local idx = 1
      for i = 1, #PARADIGM_ORDER do
        if PARADIGM_ORDER[i] == cfg.paradigm then idx = i; break end
      end
      cfg.paradigm = PARADIGM_ORDER[(idx % #PARADIGM_ORDER) + 1]
      cfg.beatIdx = 1
      stepTour()
    end
  end)
  self:UpdatePanel()
end

function Lab:ToggleTour()
  if self.touring then
    self:StopTour()
    self:UpdatePanel()
  else
    self:StartTour()
  end
end

-- Captures a lossless TGA screenshot during a guaranteed opaque integer-pixel Hold.
function Lab:ToggleMoveMode(forceOn)
  self:StopTour()
  local cfg = db()
  local nextOn = (forceOn ~= nil) and forceOn or (not Renderer.moveMode)
  if nextOn then
    cfg.anchor = "halo"
    local st = self:BuildAll()
    Renderer.looping = false
    Renderer:SetMoveMode(true, cfg.moverX, cfg.moverY, st.beats[st.cfg.beatIdx].h, cfg.cellPx,
      function(nx, ny)
        cfg.moverX, cfg.moverY = nx, ny
        if Renderer.duiAnchor then
          local pw, ph, p2u = Renderer:AttachParent()
          local scale = (Renderer.duiAnchor:GetEffectiveScale() or 1) / (Renderer.root:GetEffectiveScale() or 1)
          if scale <= 0 then scale = 1 end
          Renderer.duiAnchor:ClearAllPoints()
          Renderer.duiAnchor:SetPoint("CENTER", UIParent, "TOPLEFT", (nx * pw * p2u) / scale, -(ny * ph * p2u) / scale)
        end
        if self.state then
          local kx, ky = Renderer:ResolveOrigin("halo", self.state.beats[cfg.beatIdx].h, cfg.cellPx, nil, { x = nx, y = ny })
          self.state.opts.kx, self.state.opts.ky = kx, ky
          self.state.opts.moverPos = { x = nx, y = ny }
          Renderer:ShowHold(self.state.builtBeats[cfg.beatIdx], self.state.pal, self.state.opts)
        end
      end,
      function()
        if Renderer.duiMe and Renderer.duiMe.SaveMover then
          pcall(Renderer.duiMe.SaveMover, "uplink")
        end
        self:PlayBurst(false)
      end
    )
    self:ShowHold()
  else
    Renderer:SetMoveMode(false)
    self:PlayBurst(false)
  end
  self:UpdatePanel()
end

function Lab:TakeDecodeShot()
  local wasMoving = Renderer.moveMode
  if wasMoving then Renderer:SetMoveMode(false) end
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

-- ------------------------------------------------ Floating Studio Bar UI ---

local BACKDROP_TEMPLATE = BackdropTemplateMixin and "BackdropTemplate" or nil
local ANCHOR_ORDER = { "halo", "portrait", "window", "launcher", "top", "center" }
local ANCHOR_LABELS = { halo = "Movable", portrait = "Portrait", window = "Win Top", launcher = "Launcher", top = "Top", center = "Center" }

local function styleBox(f, bgR, bgG, bgB, bgA, bdR, bdG, bdB, bdA, edge)
  if not f.SetBackdrop then return end
  f:SetBackdrop({
    bgFile = "Interface\\Buttons\\WHITE8X8",
    edgeFile = "Interface\\Tooltips\\UI-Tooltip-Border",
    edgeSize = edge or 10,
    insets = { left = 2, right = 2, top = 2, bottom = 2 },
  })
  f:SetBackdropColor(bgR, bgG, bgB, bgA)
  f:SetBackdropBorderColor(bdR, bdG, bdB, bdA)
end

local function makeChip(parent, text, w, h, onClick, accent)
  local b = CreateFrame("Button", nil, parent, BACKDROP_TEMPLATE)
  b:SetSize(w, h)
  styleBox(b, 0.10, 0.11, 0.14, 0.92, 0.32, 0.34, 0.42, 0.85, 10)
  local fs = b:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  fs:SetPoint("CENTER", 0, 0)
  fs:SetText(text)
  b.label = fs
  b.accent = accent
  b:SetScript("OnClick", onClick)
  b:SetScript("OnEnter", function(self)
    if self.SetBackdropBorderColor then self:SetBackdropBorderColor(0.82, 0.90, 1.0, 1) end
  end)
  b:SetScript("OnLeave", function(self) self:SetActive(self._active) end)
  function b:SetActive(active)
    self._active = active and true or false
    if not self.SetBackdropColor then return end
    if self._active then
      if self.accent == "gold" then
        self:SetBackdropColor(0.38, 0.27, 0.10, 0.96)
        self:SetBackdropBorderColor(0.98, 0.80, 0.36, 1)
      elseif self.accent == "green" then
        self:SetBackdropColor(0.14, 0.42, 0.28, 0.96)
        self:SetBackdropBorderColor(0.42, 0.92, 0.62, 1)
      else
        self:SetBackdropColor(0.16, 0.40, 0.58, 0.96)
        self:SetBackdropBorderColor(0.48, 0.86, 1.0, 1)
      end
    else
      if self.accent == "gold" then
        self:SetBackdropColor(0.18, 0.14, 0.08, 0.92)
        self:SetBackdropBorderColor(0.62, 0.50, 0.26, 0.9)
      elseif self.accent == "green" then
        self:SetBackdropColor(0.10, 0.26, 0.18, 0.94)
        self:SetBackdropBorderColor(0.32, 0.68, 0.48, 0.95)
      else
        self:SetBackdropColor(0.10, 0.11, 0.14, 0.92)
        self:SetBackdropBorderColor(0.32, 0.34, 0.42, 0.85)
      end
    end
  end
  b:SetActive(false)
  return b
end

local function makeSwatchPill(parent, label, r, g, bCol, w, h, onClick)
  local b = makeChip(parent, "", w, h, onClick)
  local dot = b:CreateTexture(nil, "OVERLAY")
  dot:SetSize(10, 10)
  dot:SetPoint("LEFT", b, "LEFT", 7, 0)
  dot:SetColorTexture(r, g, bCol, 1)
  b.label:ClearAllPoints()
  b.label:SetPoint("LEFT", dot, "RIGHT", 5, 0)
  b.label:SetText(label)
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

local function paletteParts(palId)
  local persona = (palId and palId:sub(1, 6) == "rizzik") and "rizzik" or "fizzi"
  local depth = (palId and palId:match("16$")) and "16" or ((palId and palId:match("8$")) and "8" or "4")
  return persona, depth
end

function Lab:CycleParadigm(delta)
  self:StopTour()
  local cfg = db()
  local idx = 1
  for i = 1, #PARADIGM_ORDER do
    if PARADIGM_ORDER[i] == cfg.paradigm then idx = i; break end
  end
  idx = ((idx - 1 + delta) % #PARADIGM_ORDER) + 1
  cfg.paradigm = PARADIGM_ORDER[idx]
  cfg.beatIdx = 1
  -- Play live animated burst when browsing (unless user explicitly froze Hold)!
  self:Refresh(true, Renderer.mode ~= "hold")
end

function Lab:BuildPanel()
  if self.panel then return self.panel end
  local W = 588
  local f = CreateFrame("Frame", "ForeverAICompanionRuneLabPanel", UIParent, BACKDROP_TEMPLATE)
  f:SetSize(W, 108)
  f:SetPoint("BOTTOM", UIParent, "BOTTOM", 0, 58)
  f:SetFrameStrata("DIALOG")
  f:SetFrameLevel(40)
  f:SetMovable(true)
  f:EnableMouse(true)
  f:SetClampedToScreen(true)
  f:RegisterForDrag("LeftButton")
  f:SetScript("OnDragStart", f.StartMoving)
  f:SetScript("OnDragStop", f.StopMovingOrSizing)
  styleBox(f, 0.05, 0.06, 0.09, 0.94, 0.72, 0.60, 0.34, 0.95, 14)

  self.groups = {}

  -- === ROW 1: Hero Spell Carousel (scroll-wheel enabled!) ===
  local y1 = -10
  local bPrev = makeChip(f, "<", 28, 30, function() self:CycleParadigm(-1) end)
  bPrev:SetPoint("TOPLEFT", 10, y1)

  local hero = CreateFrame("Button", nil, f, BACKDROP_TEMPLATE)
  hero:SetSize(336, 30)
  hero:SetPoint("LEFT", bPrev, "RIGHT", 4, 0)
  styleBox(hero, 0.09, 0.13, 0.19, 0.96, 0.44, 0.74, 0.92, 0.95, 10)
  hero:EnableMouseWheel(true)
  hero:SetScript("OnMouseWheel", function(_, delta)
    self:CycleParadigm(delta > 0 and -1 or 1)
  end)
  hero:SetScript("OnClick", function()
    self:StopTour()
    self:PlayBurst(false)
  end)
  local heroTitle = hero:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  heroTitle:SetPoint("TOP", hero, "TOP", 0, -3)
  heroTitle:SetTextColor(1.0, 0.90, 0.56)
  local heroSub = hero:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  heroSub:SetPoint("BOTTOM", hero, "BOTTOM", 0, 3)
  heroSub:SetTextColor(0.72, 0.84, 0.94)
  self.heroTitle, self.heroSub = heroTitle, heroSub

  local bNext = makeChip(f, ">", 28, 30, function() self:CycleParadigm(1) end)
  bNext:SetPoint("LEFT", hero, "RIGHT", 4, 0)

  local bTour = makeChip(f, "Auto-Tour", 74, 30, function() self:ToggleTour() end, "gold")
  bTour:SetPoint("LEFT", bNext, "RIGHT", 6, 0)

  local bDrawer = makeChip(f, "All v", 52, 30, function()
    self.drawerOpen = not self.drawerOpen
    if self.drawer then
      if self.drawerOpen then self.drawer:Show() else self.drawer:Hide() end
    end
    self:UpdatePanel()
  end)
  bDrawer:SetPoint("LEFT", bTour, "RIGHT", 4, 0)

  local bClose = makeChip(f, "X", 24, 30, function()
    self:StopTour()
    Renderer:SetMoveMode(false)
    f:Hide()
  end)
  bClose:SetPoint("LEFT", bDrawer, "RIGHT", 4, 0)

  -- === ROW 2: Big Tactile Play + Swatches + Live Mock UI ===
  local y2 = -46
  local bCast = makeChip(f, "Cast + Turn", 88, 24, function()
    self:StopTour()
    local win = _G.ForeverAICompanionProtoWindow
    if win and win:IsShown() then runProto("turn") end
    self:PlayBurst(false)
  end, "green")
  bCast:SetPoint("TOPLEFT", 10, y2)

  local bLoop = makeChip(f, "Loop", 44, 24, function()
    if Renderer.looping then self:ShowHold() else self:PlayBurst(true) end
  end)
  bLoop:SetPoint("LEFT", bCast, "RIGHT", 4, 0)

  local bHold = makeChip(f, "Freeze", 48, 24, function() self:ShowHold() end)
  bHold:SetPoint("LEFT", bLoop, "RIGHT", 4, 0)

  local bFiz = makeSwatchPill(f, "Fizzi", 0.25, 0.85, 1.0, 56, 24, function()
    local cfg = db()
    local _, depth = paletteParts(cfg.palette)
    cfg.palette = "fizzi" .. depth
    self:Refresh(true, Renderer.mode ~= "hold")
  end)
  bFiz:SetPoint("LEFT", bHold, "RIGHT", 8, 0)

  local bRiz = makeSwatchPill(f, "Rizzik", 1.0, 0.38, 0.20, 60, 24, function()
    local cfg = db()
    local _, depth = paletteParts(cfg.palette)
    cfg.palette = "rizzik" .. depth
    self:Refresh(true, Renderer.mode ~= "hold")
  end)
  bRiz:SetPoint("LEFT", bFiz, "RIGHT", 3, 0)

  local bDepth = makeChip(f, "4c", 32, 24, function()
    local cfg = db()
    local persona, depth = paletteParts(cfg.palette)
    local nextD = (depth == "4") and "8" or ((depth == "8") and "16" or "4")
    cfg.palette = persona .. nextD
    self:Refresh(true, Renderer.mode ~= "hold")
  end)
  bDepth:SetPoint("LEFT", bRiz, "RIGHT", 3, 0)

  local bWin = makeChip(f, "Window", 56, 24, function()
    runProto("")
    if C_Timer and C_Timer.After then C_Timer.After(0.06, function() self:Refresh(false) end) end
  end, "gold")
  bWin:SetPoint("LEFT", bDepth, "RIGHT", 8, 0)

  local bHud = makeChip(f, "HUD", 40, 24, function()
    runProto("hud")
    if C_Timer and C_Timer.After then C_Timer.After(0.06, function() self:Refresh(false) end) end
  end, "gold")
  bHud:SetPoint("LEFT", bWin, "RIGHT", 3, 0)

  local bCloseWin = makeChip(f, "Close UI", 60, 24, function()
    local win = _G.ForeverAICompanionProtoWindow
    if win and win:IsShown() then win:Hide() else runProto("") end
    if C_Timer and C_Timer.After then C_Timer.After(0.06, function() self:UpdatePanel() end) end
  end, "gold")
  bCloseWin:SetPoint("LEFT", bHud, "RIGHT", 3, 0)

  local bHide = makeChip(f, "Hide", 40, 24, function() self:HideConstellation() end)
  bHide:SetPoint("LEFT", bCloseWin, "RIGHT", 4, 0)

  -- === ROW 3: Crisp Inline Toggles + Live Readout + TGA Shot ===
  local y3 = -76
  local togOut = makeChip(f, "Outline", 56, 20, function()
    local cfg = db(); cfg.showOutline = not cfg.showOutline; self:Refresh(true)
  end)
  togOut:SetPoint("TOPLEFT", 10, y3)

  local togGlow = makeChip(f, "Glow", 44, 20, function()
    local cfg = db(); cfg.showGlow = not cfg.showGlow; self:Refresh(true)
  end)
  togGlow:SetPoint("LEFT", togOut, "RIGHT", 3, 0)

  local togFast = makeChip(f, "Fast", 40, 20, function()
    local cfg = db(); cfg.timing = (cfg.timing == "fast") and "classic" or "fast"; self:Refresh(true)
  end)
  togFast:SetPoint("LEFT", togGlow, "RIGHT", 3, 0)

  local bMove = makeChip(f, "Move Halo", 74, 20, function()
    self:ToggleMoveMode()
  end, "gold")
  bMove:SetPoint("LEFT", togFast, "RIGHT", 4, 0)

  local bAnchor = makeChip(f, "Movable", 64, 20, function()
    local cfg = db()
    if Renderer.moveMode then Renderer:SetMoveMode(false) end
    local idx = 1
    for i = 1, #ANCHOR_ORDER do if ANCHOR_ORDER[i] == cfg.anchor then idx = i; break end end
    cfg.anchor = ANCHOR_ORDER[(idx % #ANCHOR_ORDER) + 1]
    self:Refresh(true, Renderer.mode ~= "hold")
  end)
  bAnchor:SetPoint("LEFT", bMove, "RIGHT", 3, 0)

  local bShot = makeChip(f, "TGA Shot", 62, 20, function() self:TakeDecodeShot() end, "green")
  bShot:SetPoint("TOPRIGHT", f, "TOPRIGHT", -10, y3)

  local info = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  info:SetPoint("LEFT", bAnchor, "RIGHT", 8, 0)
  info:SetPoint("RIGHT", bShot, "LEFT", -6, 0)
  info:SetJustifyH("LEFT")
  info:SetTextColor(0.76, 0.86, 0.94)
  self.infoText = info

  -- === COLLAPSIBLE POP-UP DRAWER ("All v") anchored cleanly ABOVE the Studio Bar ===
  local dr = CreateFrame("Frame", "ForeverAICompanionRuneLabDrawer", f, BACKDROP_TEMPLATE)
  dr:SetSize(W, 152)
  dr:SetPoint("BOTTOM", f, "TOP", 0, 6)
  styleBox(dr, 0.05, 0.06, 0.09, 0.95, 0.56, 0.52, 0.36, 0.95, 12)
  dr:Hide()
  self.drawer = dr
  self.drawerOpen = false

  local dy = -10
  local innerW = W - 20

  -- All 11 Paradigms in 2 crisp rows
  self.groups.paradigm = {}
  local pRows = {
    { "bezel", "starlight", "leylines", "mandala", "heptapod", "runes" },
    { "aurora", "naaru", "helix", "orbs", "sunwell" },
  }
  for _, row in ipairs(pRows) do
    local x = 10
    local bw = floor((innerW - 4 * (#row - 1)) / #row)
    for _, key in ipairs(row) do
      local btn = makeChip(dr, PARADIGM_LABELS[key] or key, bw, 22, function()
        self:StopTour()
        local cfg = db()
        cfg.paradigm = key
        cfg.beatIdx = 1
        self:Refresh(true, Renderer.mode ~= "hold")
      end)
      btn:SetPoint("TOPLEFT", x, dy)
      self.groups.paradigm[key] = btn
      x = x + bw + 4
    end
    dy = dy - 26
  end

  -- 6 Rune constellation shapes row
  local rLbl = dr:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  rLbl:SetPoint("TOPLEFT", 10, dy)
  rLbl:SetTextColor(0.75, 0.78, 0.85)
  rLbl:SetText("Rune shapes (2px Capstone gap):")
  dy = dy - 14
  self.groups.layout = {}
  local rItems = {
    { "arc12", "Arc" }, { "ring12", "Ring" }, { "halo16", "Twin Halo" },
    { "wings12", "Wings" }, { "diamond12", "Diamond" }, { "pillars12", "Pillars" },
  }
  local rbw = floor((innerW - 4 * (#rItems - 1)) / #rItems)
  local rx = 10
  for _, it in ipairs(rItems) do
    local btn = makeChip(dr, it[2], rbw, 20, function()
      self:StopTour()
      local cfg = db()
      cfg.paradigm = "runes"; cfg.layout = it[1]; cfg.beatIdx = 1
      self:Refresh(true, Renderer.mode ~= "hold")
    end)
    btn:SetPoint("TOPLEFT", rx, dy)
    self.groups.layout[it[1]] = btn
    rx = rx + rbw + 4
  end
  dy = dy - 26

  -- Payloads + Utilities row
  local payLbl = dr:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  payLbl:SetPoint("TOPLEFT", 10, dy)
  payLbl:SetTextColor(0.75, 0.78, 0.85)
  payLbl:SetText("Real Packetloss- payloads & tools:")
  dy = dy - 14
  self.groups.payload = {}
  local payItems = {
    { "cancel", "Cancel" }, { "tip", "Tip" }, { "ask", "Ask 660B" },
    { "context", "Delta 1K" }, { "turn1", "Turn1 5K" },
  }
  local px = 10
  for _, it in ipairs(payItems) do
    local btn = makeChip(dr, it[2], 68, 20, function()
      local cfg = db(); cfg.payload = it[1]; cfg.beatIdx = 1
      self:Refresh(true, Renderer.mode ~= "hold")
    end)
    btn:SetPoint("TOPLEFT", px, dy)
    self.groups.payload[it[1]] = btn
    px = px + 71
  end
  local bCell = makeChip(dr, "2px", 40, 20, function()
    local cfg = db(); cfg.cellPx = (cfg.cellPx == 2) and 3 or 2; self:Refresh(true)
  end)
  bCell:SetPoint("TOPLEFT", px + 4, dy)
  local bBeat = makeChip(dr, "Beat+", 48, 20, function()
    local st = self.state or self:BuildAll()
    st.cfg.beatIdx = (st.cfg.beatIdx % #st.builtBeats) + 1
    self:ShowHold()
  end)
  bBeat:SetPoint("LEFT", bCell, "RIGHT", 4, 0)
  local bBub = makeChip(dr, "Bubble", 54, 20, function()
    runProto("bubble 1")
    local cfg = db(); local prev = cfg.payload; cfg.payload = "tip"; cfg.beatIdx = 1
    self:PlayBurst(false); cfg.payload = prev
  end, "gold")
  bBub:SetPoint("LEFT", bBeat, "RIGHT", 4, 0)
  local bTheme = makeChip(dr, "Theme", 52, 20, function()
    runProto("theme auto")
  end, "gold")
  bTheme:SetPoint("LEFT", bBub, "RIGHT", 4, 0)

  self.bTour, self.bDrawer = bTour, bDrawer
  self.bHold, self.bCast, self.bLoop = bHold, bCast, bLoop
  self.bFiz, self.bRiz, self.bDepth = bFiz, bRiz, bDepth
  self.togOut, self.togGlow, self.togFast, self.bMove, self.bAnchor, self.togCell = togOut, togGlow, togFast, bMove, bAnchor, bCell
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

  local paradigm = cfg.paradigm or "runes"
  local idx = 1
  for i = 1, #PARADIGM_ORDER do if PARADIGM_ORDER[i] == paradigm then idx = i; break end end
  local meta = Shapes.META[paradigm]
  local titleStr = meta and meta.name or ((cfg.layout == "halo16" or cfg.layout == "halo12") and "Titan Runes · Twin Halo" or "Titan Runes")
  local subStr = meta and meta.sub or ((cfg.layout == "halo16" or cfg.layout == "halo12") and "Centered Capstone · 4c · Always-on-top movable frame" or "6 constellation shapes · Capstone keystone")
  self.heroTitle:SetText(string.format("[ %d / %d ]  %s", idx, #PARADIGM_ORDER, titleStr))
  self.heroSub:SetText(subStr .. "  (wheel to browse)")

  local persona, depth = paletteParts(cfg.palette)
  self.bFiz:SetActive(persona == "fizzi")
  self.bRiz:SetActive(persona == "rizzik")
  self.bDepth.label:SetText(depth .. "c")
  self.bDepth:SetActive(depth ~= "4")

  self.bTour:SetActive(self.touring)
  self.bTour.label:SetText(self.touring and "Stop Tour" or "Auto-Tour")
  self.bDrawer:SetActive(self.drawerOpen)
  self.bDrawer.label:SetText(self.drawerOpen and "All ^" or "All v")

  self.togOut:SetActive(cfg.showOutline)
  self.togGlow:SetActive(cfg.showGlow)
  local isFast = (cfg.timing or "fast") == "fast"
  self.togFast:SetActive(isFast)
  self.togFast.label:SetText(isFast and "Fast" or "Slow")
  if self.bMove then
    self.bMove:SetActive(Renderer.moveMode)
    self.bMove.label:SetText(Renderer.moveMode and "Lock Halo" or "Move Halo")
  end
  self.bAnchor.label:SetText(ANCHOR_LABELS[cfg.anchor] or cfg.anchor)
  self.bAnchor:SetActive(cfg.anchor == "halo")
  self.togCell:SetActive(cfg.cellPx == 3)
  self.togCell.label:SetText(tostring(cfg.cellPx) .. "px")

  self.bHold:SetActive(Renderer.mode == "hold")
  self.bCast:SetActive(Renderer.mode == "burst" and not Renderer.looping)
  self.bLoop:SetActive(Renderer.mode == "burst" and Renderer.looping)

  local dur = Renderer:TotalBurstSeconds(#st.builtBeats)
  self.infoText:SetText(string.format("%d B/b · %d/%d beats · %.2fs", st.capBytes, cfg.beatIdx, #st.builtBeats, dur))
end

function Lab:Toggle()
  local p = self:BuildPanel()
  if p:IsShown() then
    self:StopTour()
    p:Hide()
  else
    p:Show()
    self:PlayBurst(false)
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
  elseif cmd == "tour" then
    Lab:BuildPanel():Show()
    Lab:ToggleTour()
  elseif cmd == "move" then
    Lab:BuildPanel():Show()
    Lab:ToggleMoveMode()
  elseif cmd == "resetpos" then
    cfg.moverX, cfg.moverY = DEFAULTS.moverX, DEFAULTS.moverY
    cfg.anchor = "halo"
    Renderer:ResetDuiMover()
    Lab:Refresh(true)
    chat("Twin Halo position reset to upper-center (50%, 24%).")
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
  elseif cmd == "anchor" and (args[2] == "halo" or args[2] == "portrait" or args[2] == "window" or args[2] == "launcher" or args[2] == "top" or args[2] == "center") then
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
    local cfg = db()
    local hookedDui = Renderer:InitDaylightMover(
      function(unlocked)
        if unlocked then
          cfg.anchor = "halo"
          Lab:ShowHold()
        else
          Lab:PlayBurst(false)
        end
      end,
      function(nx, ny)
        cfg.moverX, cfg.moverY = nx, ny
        if Renderer.duiUnlocked and Lab.state then
          local kx, ky = Renderer:ResolveOrigin("halo", Lab.state.beats[cfg.beatIdx].h, cfg.cellPx, nil, { x = nx, y = ny })
          Lab.state.opts.kx, Lab.state.opts.ky = kx, ky
          Lab.state.opts.moverPos = { x = nx, y = ny }
          Renderer:ShowHold(Lab.state.builtBeats[cfg.beatIdx], Lab.state.pal, Lab.state.opts)
        end
      end
    )
    if hookedDui then
      chat("Loaded + registered \"Companion Uplink Runes\" in DaylightUI Unlock Mode (/dui unlock). Type /runelab for controls.")
    else
      chat("Loaded. Type /runelab to open the Visual Uplink Rune Lab.")
    end
  end)
end
