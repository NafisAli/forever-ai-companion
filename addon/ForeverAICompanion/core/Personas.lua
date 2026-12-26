-- The player's personal assistant in Azeroth (ADR-0012, ADR-0021).
-- Each character picks a built-in Persona the first time the window opens and
-- can switch anytime. Selection and faction allegiance are stored per character
-- in SavedVariables (`ns.db.personas[charKey]`, `ns.db.allegiances[charKey]`).
--
-- Parallel data-driven registry kept in lockstep with
-- `companion/src/context/personas.js` via automated cross-runtime parity tests.
-- New presets author a concise identity set plus optional signature overrides;
-- every other diegetic copy field resolves through shared `{name}` / `{device}`
-- fallback templates from Locale.lua while keeping Fizzi and Rizzik's full
-- `en`/`es`/`de` bespoke tables intact.
local _, ns = ...
local L = ns.L

local Personas = {}
ns.Personas = Personas

Personas.DEFAULT_ID = "fizzi"
Personas.ORDER = {}
Personas.list = {}

Personas.ALLEGIANCE_ORDER = { "auto", "Alliance", "Horde", "Neutral" }
local ALLEGIANCE_BY_LOWER = {
  auto = "auto",
  alliance = "Alliance",
  horde = "Horde",
  neutral = "Neutral",
}

Personas.CUE_CODES = {
  "compacting",
  "web_search",
  "web_read",
  "memory_save",
  "memory_forget",
  "window",
  "storage",
  "recipes",
  "abilities",
  "world",
  "guide",
  "memory_read",
  "thinking",
  "streaming",
}

Personas.ERR_CODES = {
  "rate_limit",
  "quota",
  "auth",
  "overloaded",
  "refused",
  "timeout",
  "unreadable",
  "too_big",
  "busy_sending",
  "slots_exhausted",
  "unknown",
}

local FALLBACK_SCALARS = {
  sub = "PERSONA_FALLBACK_SUB",
  online = "PERSONA_FALLBACK_ONLINE",
  statusOnline = "PERSONA_FALLBACK_STATUS_ONLINE",
  notifyOk = "PERSONA_FALLBACK_NOTIFY_OK",
  notifyFail = "PERSONA_FALLBACK_NOTIFY_FAIL",
  errorIntro = "PERSONA_FALLBACK_ERROR_INTRO",
  whatsNewTitle = "PERSONA_FALLBACK_WHATS_NEW_TITLE",
  versionNewer = "PERSONA_FALLBACK_VERSION_NEWER",
  versionOlder = "PERSONA_FALLBACK_VERSION_OLDER",
  tooltipThinking = "PERSONA_FALLBACK_TOOLTIP_THINKING",
  cancelling = "PERSONA_FALLBACK_CANCELLING",
  cancelledPartial = "PERSONA_FALLBACK_CANCELLED_PARTIAL",
  cancelledEmpty = "PERSONA_FALLBACK_CANCELLED_EMPTY",
  combatHold = "PERSONA_FALLBACK_COMBAT_HOLD",
  restoreTitle = "PERSONA_FALLBACK_RESTORE_TITLE",
  restoreOfferOne = "PERSONA_FALLBACK_RESTORE_OFFER_ONE",
  restoreOfferMany = "PERSONA_FALLBACK_RESTORE_OFFER_MANY",
  restoreWorking = "PERSONA_FALLBACK_RESTORE_WORKING",
  restoreStalled = "PERSONA_FALLBACK_RESTORE_STALLED",
  restoredOne = "PERSONA_FALLBACK_RESTORED_ONE",
  restoredMany = "PERSONA_FALLBACK_RESTORED_MANY",
}

local function interpolate(template, p)
  if type(template) ~= "string" then return template end
  local name = (p and p.name) or "Fizzi"
  local device = (p and p.device) or ""
  return (template
    :gsub("{name}", function() return name end)
    :gsub("{device}", function() return device end))
end

local function resolveField(p, field)
  local val = p and p[field]
  if type(val) == "string" and val ~= "" then
    return interpolate(val, p)
  end
  local key = FALLBACK_SCALARS[field]
  if key and type(L[key]) == "string" then
    return interpolate(L[key], p)
  end
  return ""
end

function Personas:Register(spec)
  if type(spec) ~= "table" or type(spec.id) ~= "string" or spec.id == "" then return nil end
  spec.palette = (type(spec.palette) == "string" and spec.palette ~= "") and spec.palette or "cyan"
  for field in pairs(FALLBACK_SCALARS) do
    if type(spec[field]) ~= "string" or spec[field] == "" then
      spec[field] = resolveField(spec, field)
    end
  end
  -- ADR-0023: the Persona's Effort Look id (ns.Effort). nil means the plain picker.
  spec.effortLook = (type(spec.effortLook) == "string" and spec.effortLook ~= "") and spec.effortLook or nil
  -- And its Uplink Style id (ns.RuneHalo:RegisterStyle). Missing or unknown means the Rune Halo.
  spec.uplinkStyle = (type(spec.uplinkStyle) == "string" and spec.uplinkStyle ~= "") and spec.uplinkStyle or "titan_halo"
  if not self.list[spec.id] then
    self.ORDER[#self.ORDER + 1] = spec.id
  end
  self.list[spec.id] = spec
  return spec
end

local BUILTINS = {
  {
    id = "fizzi",
    name = "Fizzi",
    fullName = L.FIZZI_FULLNAME,
    role = L.FIZZI_ROLE,
    palette = "cyan",
    effortLook = "arc_coil_dynamo",
    uplinkStyle = "gnomish_conduits",
    -- Best first: race icons of the character creator, then icon files.
    portraits = {
      { atlas = "raceicon128-gnome-female" },
      { atlas = "raceicon-gnome-female" },
      { file = "Interface\\Icons\\Achievement_Character_Gnome_Female" },
    },
    gadget = "Interface\\Icons\\INV_Misc_Gear_01",
    device = L.FIZZI_DEVICE,
    nameColor = "|cff5fd8f5",
    pitch = L.FIZZI_PITCH,
    sample = L.FIZZI_SAMPLE,
    online = L.FIZZI_ONLINE,
    hello = L.FIZZI_HELLO,
    helloNoName = L.FIZZI_HELLO_NONAME,
    sub = L.FIZZI_SUB,
    placeholder = L.FIZZI_PLACEHOLDER,
    thinking = L.FIZZI_THINKING,
    notifyOk = L.FIZZI_NOTIFY_OK,
    notifyFail = L.FIZZI_NOTIFY_FAIL,
    errorIntro = L.FIZZI_ERROR_INTRO,
    whatsNewTitle = L.FIZZI_WHATS_NEW_TITLE,
    versionNewer = L.FIZZI_VERSION_NEWER,
    versionOlder = L.FIZZI_VERSION_OLDER,
    tooltipThinking = L.FIZZI_TOOLTIP_THINKING,
    statusOnline = L.FIZZI_STATUS_ONLINE,
    cancelling = L.FIZZI_CANCELLING,
    cancelledPartial = L.FIZZI_CANCELLED_PARTIAL,
    cancelledEmpty = L.FIZZI_CANCELLED_EMPTY,
    combatHold = L.FIZZI_COMBAT_HOLD,
    restoredOne = L.FIZZI_RESTORED_ONE,
    restoredMany = L.FIZZI_RESTORED_MANY,
    restoreTitle = L.FIZZI_RESTORE_TITLE,
    restoreOfferOne = L.FIZZI_RESTORE_OFFER_ONE,
    restoreOfferMany = L.FIZZI_RESTORE_OFFER_MANY,
    restoreWorking = L.FIZZI_RESTORE_WORKING,
    restoreStalled = L.FIZZI_RESTORE_STALLED,
    cues = L.FIZZI_CUES,
    errors = L.FIZZI_ERRORS,
    colors = {
      window   = { 0.055, 0.067, 0.078, 0.97 },
      sidebar  = { 0.039, 0.047, 0.056, 1 },
      header   = { 0.071, 0.086, 0.1, 1 },
      line     = { 0.3, 0.85, 1, 0.2 },
      user     = { 0.09, 0.27, 0.34, 0.95 },
      ai       = { 0.12, 0.14, 0.165, 0.95 },
      accent   = { 0.25, 0.8, 0.95, 1 },
      onAccent = { 0.02, 0.08, 0.1, 1 },
      button   = { 0.14, 0.17, 0.2, 1 },
      chip     = { 0.11, 0.14, 0.17, 1 },
      input    = { 0.085, 0.1, 0.12, 1 },
      selected = { 0.3, 0.85, 1, 0.13 },
      ring     = { 0.45, 0.8, 0.95 },
      badge    = { 0.2, 0.72, 0.9, 1 },
    },
  },
  {
    id = "rizzik",
    name = "Rizzik",
    fullName = L.RIZZIK_FULLNAME,
    role = L.RIZZIK_ROLE,
    palette = "crimson",
    effortLook = "cartel_poker_hand",
    uplinkStyle = "royal_hand",
    portraits = {
      { atlas = "raceicon128-goblin-male" },
      { atlas = "raceicon-goblin-male" },
      { file = "Interface\\Icons\\Achievement_Character_Goblin_Male" },
      { file = "Interface\\Icons\\Achievement_Goblinhead" },
    },
    gadget = "Interface\\Icons\\INV_Misc_Coin_01",
    device = L.RIZZIK_DEVICE,
    nameColor = "|cffff4b3a",
    pitch = L.RIZZIK_PITCH,
    sample = L.RIZZIK_SAMPLE,
    online = L.RIZZIK_ONLINE,
    hello = L.RIZZIK_HELLO,
    helloNoName = L.RIZZIK_HELLO_NONAME,
    sub = L.RIZZIK_SUB,
    placeholder = L.RIZZIK_PLACEHOLDER,
    thinking = L.RIZZIK_THINKING,
    notifyOk = L.RIZZIK_NOTIFY_OK,
    notifyFail = L.RIZZIK_NOTIFY_FAIL,
    errorIntro = L.RIZZIK_ERROR_INTRO,
    whatsNewTitle = L.RIZZIK_WHATS_NEW_TITLE,
    versionNewer = L.RIZZIK_VERSION_NEWER,
    versionOlder = L.RIZZIK_VERSION_OLDER,
    tooltipThinking = L.RIZZIK_TOOLTIP_THINKING,
    statusOnline = L.RIZZIK_STATUS_ONLINE,
    cancelling = L.RIZZIK_CANCELLING,
    cancelledPartial = L.RIZZIK_CANCELLED_PARTIAL,
    cancelledEmpty = L.RIZZIK_CANCELLED_EMPTY,
    combatHold = L.RIZZIK_COMBAT_HOLD,
    restoredOne = L.RIZZIK_RESTORED_ONE,
    restoredMany = L.RIZZIK_RESTORED_MANY,
    restoreTitle = L.RIZZIK_RESTORE_TITLE,
    restoreOfferOne = L.RIZZIK_RESTORE_OFFER_ONE,
    restoreOfferMany = L.RIZZIK_RESTORE_OFFER_MANY,
    restoreWorking = L.RIZZIK_RESTORE_WORKING,
    restoreStalled = L.RIZZIK_RESTORE_STALLED,
    cues = L.RIZZIK_CUES,
    errors = L.RIZZIK_ERRORS,
    colors = {
      window   = { 0.07, 0.055, 0.052, 0.97 },
      sidebar  = { 0.052, 0.04, 0.038, 1 },
      header   = { 0.1, 0.07, 0.065, 1 },
      line     = { 0.85, 0.2, 0.15, 0.3 },
      user     = { 0.26, 0.15, 0.1, 0.95 },
      ai       = { 0.15, 0.12, 0.115, 0.95 },
      accent   = { 0.8, 0.16, 0.12, 1 },
      onAccent = { 1, 0.95, 0.9, 1 },
      button   = { 0.22, 0.15, 0.13, 1 },
      chip     = { 0.16, 0.115, 0.105, 1 },
      input    = { 0.11, 0.08, 0.075, 1 },
      selected = { 0.85, 0.2, 0.15, 0.16 },
      ring     = { 1, 0.3, 0.22 },
      badge    = { 0.85, 0.18, 0.13, 1 },
    },
  },
  {
    id = "bram",
    name = "Bram",
    fullName = L.BRAM_FULLNAME,
    role = L.BRAM_ROLE,
    palette = "gold",
    effortLook = "uldaman_rune_circle",
    uplinkStyle = "titan_halo",
    portraits = {
      { atlas = "raceicon128-dwarf-male" },
      { atlas = "raceicon-dwarf-male" },
      { file = "Interface\\Icons\\Achievement_Character_Dwarf_Male" },
      { file = "Interface\\Icons\\INV_Misc_Book_09" },
    },
    gadget = "Interface\\Icons\\INV_Misc_Map_01",
    device = L.BRAM_DEVICE,
    nameColor = "|cfff5be4f",
    pitch = L.BRAM_PITCH,
    sample = L.BRAM_SAMPLE,
    hello = L.BRAM_HELLO,
    helloNoName = L.BRAM_HELLO_NONAME,
    placeholder = L.BRAM_PLACEHOLDER,
    thinking = L.BRAM_THINKING,
    whatsNewTitle = L.BRAM_WHATS_NEW_TITLE,
    combatHold = L.BRAM_COMBAT_HOLD,
    colors = {
      window   = { 0.072, 0.064, 0.048, 0.97 },
      sidebar  = { 0.054, 0.047, 0.036, 1 },
      header   = { 0.105, 0.09, 0.064, 1 },
      line     = { 0.94, 0.72, 0.24, 0.26 },
      user     = { 0.28, 0.21, 0.08, 0.95 },
      ai       = { 0.15, 0.135, 0.11, 0.95 },
      accent   = { 0.94, 0.72, 0.24, 1 },
      onAccent = { 0.1, 0.07, 0.02, 1 },
      button   = { 0.21, 0.175, 0.12, 1 },
      chip     = { 0.16, 0.135, 0.095, 1 },
      input    = { 0.11, 0.095, 0.07, 1 },
      selected = { 0.94, 0.72, 0.24, 0.16 },
      ring     = { 0.96, 0.76, 0.30 },
      badge    = { 0.88, 0.65, 0.18, 1 },
    },
  },
  {
    id = "sylvara",
    name = "Sylvara",
    fullName = L.SYLVARA_FULLNAME,
    role = L.SYLVARA_ROLE,
    palette = "emerald",
    effortLook = "sentinel_moonglaive",
    uplinkStyle = "moonglaive_star",
    portraits = {
      { atlas = "raceicon128-nightelf-female" },
      { atlas = "raceicon-nightelf-female" },
      { file = "Interface\\Icons\\Achievement_Character_Nightelf_Female" },
      { file = "Interface\\Icons\\Spell_Nature_Rejuvenation" },
    },
    gadget = "Interface\\Icons\\Trade_Herbalism",
    device = L.SYLVARA_DEVICE,
    nameColor = "|cff5ce090",
    pitch = L.SYLVARA_PITCH,
    sample = L.SYLVARA_SAMPLE,
    hello = L.SYLVARA_HELLO,
    helloNoName = L.SYLVARA_HELLO_NONAME,
    placeholder = L.SYLVARA_PLACEHOLDER,
    thinking = L.SYLVARA_THINKING,
    whatsNewTitle = L.SYLVARA_WHATS_NEW_TITLE,
    combatHold = L.SYLVARA_COMBAT_HOLD,
    colors = {
      window   = { 0.048, 0.072, 0.058, 0.97 },
      sidebar  = { 0.036, 0.052, 0.043, 1 },
      header   = { 0.064, 0.1, 0.078, 1 },
      line     = { 0.32, 0.82, 0.50, 0.24 },
      user     = { 0.09, 0.26, 0.16, 0.95 },
      ai       = { 0.11, 0.15, 0.125, 0.95 },
      accent   = { 0.32, 0.82, 0.50, 1 },
      onAccent = { 0.02, 0.1, 0.05, 1 },
      button   = { 0.12, 0.19, 0.15, 1 },
      chip     = { 0.1, 0.155, 0.125, 1 },
      input    = { 0.075, 0.11, 0.09, 1 },
      selected = { 0.32, 0.82, 0.50, 0.15 },
      ring     = { 0.42, 0.88, 0.58 },
      badge    = { 0.24, 0.72, 0.42, 1 },
    },
  },
  {
    id = "veyra",
    name = "Veyra",
    fullName = L.VEYRA_FULLNAME,
    role = L.VEYRA_ROLE,
    palette = "sapphire",
    effortLook = "skywall_wind_prisms",
    uplinkStyle = "skywall_shards",
    portraits = {
      { atlas = "raceicon128-skyborne-female" },
      { atlas = "raceicon-skyborne-female" },
      { atlas = "raceicon128-skyborne-male" },
      { atlas = "raceicon-skyborne-male" },
      { file = "Interface\\Icons\\Spell_Nature_Lightning" },
    },
    gadget = "Interface\\Icons\\Spell_Nature_Lightning",
    device = L.VEYRA_DEVICE,
    nameColor = "|cff8ec8ff",
    pitch = L.VEYRA_PITCH,
    sample = L.VEYRA_SAMPLE,
    hello = L.VEYRA_HELLO,
    helloNoName = L.VEYRA_HELLO_NONAME,
    placeholder = L.VEYRA_PLACEHOLDER,
    thinking = L.VEYRA_THINKING,
    whatsNewTitle = L.VEYRA_WHATS_NEW_TITLE,
    combatHold = L.VEYRA_COMBAT_HOLD,
    colors = {
      window   = { 0.052, 0.064, 0.086, 0.97 },
      sidebar  = { 0.038, 0.048, 0.066, 1 },
      header   = { 0.07, 0.09, 0.122, 1 },
      line     = { 0.46, 0.74, 0.96, 0.24 },
      user     = { 0.11, 0.21, 0.34, 0.95 },
      ai       = { 0.115, 0.135, 0.175, 0.95 },
      accent   = { 0.46, 0.74, 0.96, 1 },
      onAccent = { 0.03, 0.07, 0.12, 1 },
      button   = { 0.135, 0.17, 0.23, 1 },
      chip     = { 0.11, 0.14, 0.19, 1 },
      input    = { 0.08, 0.1, 0.135, 1 },
      selected = { 0.46, 0.74, 0.96, 0.15 },
      ring     = { 0.58, 0.82, 0.98 },
      badge    = { 0.36, 0.64, 0.90, 1 },
    },
  },
  {
    id = "korgath",
    name = "Korgath",
    fullName = L.KORGATH_FULLNAME,
    role = L.KORGATH_ROLE,
    palette = "forge",
    effortLook = "war_forge_braziers",
    uplinkStyle = "crossed_war_axes",
    portraits = {
      { atlas = "raceicon128-orc-male" },
      { atlas = "raceicon-orc-male" },
      { file = "Interface\\Icons\\Achievement_Character_Orc_Male" },
      { file = "Interface\\Icons\\INV_Banner_02" },
    },
    gadget = "Interface\\Icons\\INV_Misc_Horn_03",
    device = L.KORGATH_DEVICE,
    nameColor = "|cffe8704a",
    pitch = L.KORGATH_PITCH,
    sample = L.KORGATH_SAMPLE,
    hello = L.KORGATH_HELLO,
    helloNoName = L.KORGATH_HELLO_NONAME,
    placeholder = L.KORGATH_PLACEHOLDER,
    thinking = L.KORGATH_THINKING,
    whatsNewTitle = L.KORGATH_WHATS_NEW_TITLE,
    combatHold = L.KORGATH_COMBAT_HOLD,
    colors = {
      window   = { 0.074, 0.056, 0.05, 0.97 },
      sidebar  = { 0.055, 0.042, 0.038, 1 },
      header   = { 0.105, 0.074, 0.064, 1 },
      line     = { 0.86, 0.36, 0.22, 0.28 },
      user     = { 0.28, 0.13, 0.09, 0.95 },
      ai       = { 0.155, 0.125, 0.115, 0.95 },
      accent   = { 0.86, 0.36, 0.22, 1 },
      onAccent = { 1, 0.95, 0.9, 1 },
      button   = { 0.22, 0.145, 0.12, 1 },
      chip     = { 0.165, 0.115, 0.1, 1 },
      input    = { 0.115, 0.082, 0.074, 1 },
      selected = { 0.86, 0.36, 0.22, 0.16 },
      ring     = { 0.92, 0.44, 0.28 },
      badge    = { 0.82, 0.30, 0.18, 1 },
    },
  },
  {
    id = "vespera",
    name = "Vespera",
    fullName = L.VESPERA_FULLNAME,
    role = L.VESPERA_ROLE,
    palette = "amethyst",
    effortLook = "drowned_seance",
    uplinkStyle = "eldritch_mandala",
    portraits = {
      { atlas = "raceicon128-undead-female" },
      { atlas = "raceicon-undead-female" },
      { atlas = "raceicon128-scourge-female" },
      { atlas = "raceicon-scourge-female" },
      { file = "Interface\\Icons\\Achievement_Character_Undead_Female" },
      { file = "Interface\\Icons\\Spell_Shadow_ShadowBolt" },
    },
    gadget = "Interface\\Icons\\Trade_Alchemy",
    device = L.VESPERA_DEVICE,
    nameColor = "|cffc58cff",
    pitch = L.VESPERA_PITCH,
    sample = L.VESPERA_SAMPLE,
    hello = L.VESPERA_HELLO,
    helloNoName = L.VESPERA_HELLO_NONAME,
    placeholder = L.VESPERA_PLACEHOLDER,
    thinking = L.VESPERA_THINKING,
    whatsNewTitle = L.VESPERA_WHATS_NEW_TITLE,
    combatHold = L.VESPERA_COMBAT_HOLD,
    colors = {
      window   = { 0.064, 0.052, 0.082, 0.97 },
      sidebar  = { 0.048, 0.038, 0.062, 1 },
      header   = { 0.092, 0.072, 0.118, 1 },
      line     = { 0.72, 0.46, 0.94, 0.26 },
      user     = { 0.22, 0.12, 0.30, 0.95 },
      ai       = { 0.14, 0.12, 0.17, 0.95 },
      accent   = { 0.72, 0.46, 0.94, 1 },
      onAccent = { 0.08, 0.03, 0.12, 1 },
      button   = { 0.185, 0.14, 0.23, 1 },
      chip     = { 0.145, 0.115, 0.18, 1 },
      input    = { 0.1, 0.08, 0.125, 1 },
      selected = { 0.72, 0.46, 0.94, 0.16 },
      ring     = { 0.78, 0.56, 0.98 },
      badge    = { 0.64, 0.38, 0.88, 1 },
    },
  },
  {
    id = "torga",
    name = "Torga",
    fullName = L.TORGA_FULLNAME,
    role = L.TORGA_ROLE,
    palette = "beadwork",
    effortLook = "azeroth_dawn",
    uplinkStyle = "azeroth",
    portraits = {
      { atlas = "raceicon128-tauren-male" },
      { atlas = "raceicon-tauren-male" },
      { file = "Interface\\Icons\\Achievement_Character_Tauren_Male" },
      { file = "Interface\\Icons\\Spell_Nature_Rejuvenation" },
    },
    gadget = "Interface\\Icons\\INV_Relics_TotemofRebirth",
    device = L.TORGA_DEVICE,
    nameColor = "|cffe6b86a",
    pitch = L.TORGA_PITCH,
    sample = L.TORGA_SAMPLE,
    hello = L.TORGA_HELLO,
    helloNoName = L.TORGA_HELLO_NONAME,
    placeholder = L.TORGA_PLACEHOLDER,
    thinking = L.TORGA_THINKING,
    whatsNewTitle = L.TORGA_WHATS_NEW_TITLE,
    combatHold = L.TORGA_COMBAT_HOLD,
    colors = {
      window   = { 0.07, 0.062, 0.05, 0.97 },
      sidebar  = { 0.052, 0.046, 0.038, 1 },
      header   = { 0.098, 0.085, 0.066, 1 },
      line     = { 0.86, 0.66, 0.34, 0.26 },
      user     = { 0.26, 0.19, 0.10, 0.95 },
      ai       = { 0.15, 0.135, 0.115, 0.95 },
      accent   = { 0.86, 0.66, 0.34, 1 },
      onAccent = { 0.1, 0.07, 0.03, 1 },
      button   = { 0.2, 0.165, 0.125, 1 },
      chip     = { 0.155, 0.13, 0.1, 1 },
      input    = { 0.108, 0.092, 0.074, 1 },
      selected = { 0.86, 0.66, 0.34, 0.16 },
      ring     = { 0.90, 0.72, 0.40 },
      badge    = { 0.78, 0.58, 0.26, 1 },
    },
  },
}

for _, spec in ipairs(BUILTINS) do
  Personas:Register(spec)
end

-- The first portrait this client has: an atlas the game knows, or an icon
-- file that exists. Without a way to check, the first icon file is used. If
-- none exists, the persona's gadget icon.
local function exists(img)
  if img.atlas then
    if not (C_Texture and C_Texture.GetAtlasInfo) then return false end
    local ok, info = pcall(C_Texture.GetAtlasInfo, img.atlas)
    return ok and type(info) == "table"
  end
  if not GetFileIDFromPath then return true end
  local ok, id = pcall(GetFileIDFromPath, img.file)
  return ok and id ~= nil
end

function Personas.Portrait(p)
  if not p.resolved then
    for _, img in ipairs(p.portraits or {}) do
      if exists(img) then p.resolved = img break end
    end
    p.resolved = p.resolved or { file = p.gadget }
  end
  return p.resolved
end

-- Shows the persona's portrait on a texture (icons are trimmed of their border).
function Personas.SetPortrait(texture, p)
  local img = Personas.Portrait(p)
  if img.atlas and texture.SetAtlas then
    texture:SetAtlas(img.atlas)
  else
    texture:SetTexture(img.file)
    if texture.SetTexCoord then texture:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
  end
end

-- "atlas raceicon128-goblin-male" (for /ia status).
function Personas.PortraitName(p)
  local img = Personas.Portrait(p)
  return img.atlas and ("atlas " .. img.atlas) or (L.PORTRAIT_FILE .. tostring(img.file))
end

local function charKey()
  return ns.CharKey.Current()
end

local function store()
  ns.db = ns.db or {}
  ns.db.personas = ns.db.personas or {}
  return ns.db.personas
end

local function allegianceStore()
  ns.db = ns.db or {}
  ns.db.allegiances = ns.db.allegiances or {}
  return ns.db.allegiances
end

-- First-run default: Fizzi for Alliance, Rizzik for Horde, else Fizzi.
function Personas:Suggested()
  local faction = UnitFactionGroup and UnitFactionGroup("player")
  if faction == "Horde" and self.list.rizzik then return self.list.rizzik end
  return self.list[self.DEFAULT_ID] or self.list.fizzi
end

-- Has this character picked a known assistant yet?
function Personas:Chosen()
  local key = charKey()
  local id = key and store()[key]
  return type(id) == "string" and self.list[id] ~= nil
end

function Personas:Current()
  local key = charKey()
  local id = key and store()[key]
  return (type(id) == "string" and self.list[id]) or self:Suggested()
end

function Personas:Set(id)
  local key = charKey()
  if type(id) ~= "string" or not self.list[id] or not key then return end
  local wasChosen = self:Chosen()
  store()[key] = id
  if not wasChosen and ns.Core and ns.Core.OnFirstAssistant then
    ns.Core:OnFirstAssistant(key, id)
  end
  if ns.UI and ns.UI.ApplyPersona then ns.UI:ApplyPersona() end
  if ns.Button and ns.Button.ApplyPersona then ns.Button:ApplyPersona() end
  if ns.Effort and ns.Effort.ApplyPersona then ns.Effort:ApplyPersona() end
  if ns.RuneHalo and ns.RuneHalo.ApplyPersona then ns.RuneHalo:ApplyPersona() end
end

-- Per-character faction allegiance ("auto" | "Alliance" | "Horde" | "Neutral").
function Personas.NormalizeAllegiance(mode)
  if type(mode) ~= "string" then return nil end
  return ALLEGIANCE_BY_LOWER[mode:lower()]
end

function Personas:Allegiance()
  local key = charKey()
  local raw = key and allegianceStore()[key]
  return Personas.NormalizeAllegiance(raw) or "auto"
end

function Personas:SetAllegiance(mode)
  local norm = Personas.NormalizeAllegiance(mode)
  if not norm then return self:Allegiance() end
  local key = charKey()
  if not key then return norm end
  local map = allegianceStore()
  if norm == "auto" then
    map[key] = nil
  else
    map[key] = norm
  end
  return norm
end

function Personas:ResolvedAllegiance()
  local mode = self:Allegiance()
  if mode ~= "auto" then return mode end
  local faction = UnitFactionGroup and UnitFactionGroup("player")
  if faction == "Alliance" or faction == "Horde" then return faction end
  return "Neutral"
end

function Personas.AllegianceLabel(mode)
  local norm = Personas.NormalizeAllegiance(mode) or "auto"
  if norm == "Alliance" then return L.FACTION_ALLIANCE end
  if norm == "Horde" then return L.FACTION_HORDE end
  if norm == "Neutral" then return L.ALLEGIANCE_NEUTRAL end
  return L.ALLEGIANCE_AUTO
end

-- "Counting the profits..." : a new phrase every ~2.7 s, dots every tick.
function Personas:ThinkingText(tick)
  tick = tick or 0
  local list = self:Current().thinking
  return list[math.floor(tick / 6) % #list + 1] .. string.rep(".", tick % 3 + 1)
end

-- Maps a semantic cue code (+ optional short arg) into persona-owned microcopy,
-- falling back to shared interpolated ADR-0012 templates before ThinkingText.
function Personas:CueText(cue, arg, tick)
  local p = self:Current()
  local tmpl = nil
  if type(cue) == "string" then
    tmpl = (p.cues and p.cues[cue]) or (L.PERSONA_FALLBACK_CUES and L.PERSONA_FALLBACK_CUES[cue])
  end
  if not tmpl then
    return self:ThinkingText(tick)
  end
  local text
  if type(tmpl) == "table" then
    if type(arg) == "string" and arg ~= "" and type(tmpl.withArg) == "string" then
      text = interpolate(tmpl.withArg, p):gsub("{arg}", function() return arg end)
    else
      text = interpolate(tmpl.base or "", p)
    end
  else
    text = interpolate(tostring(tmpl), p)
  end
  local dots = string.rep(".", ((tick ~= nil and tick or 2) % 3) + 1)
  return text .. dots
end

-- Maps a structured errCode into two-tier diegetic headline + 1 plain recovery line.
function Personas:ErrorCopy(errCode, detail)
  local p = self:Current()
  local own = p.errors or {}
  local fb = L.PERSONA_FALLBACK_ERRORS or {}
  local known = type(errCode) == "string" and (own[errCode] ~= nil or fb[errCode] ~= nil)
  local resolved = known and errCode or "unknown"
  local entry = own[resolved] or fb[resolved] or own.unknown or fb.unknown or {}
  local headline = entry.headline and interpolate(entry.headline, p) or resolveField(p, "errorIntro")
  if headline == "" then headline = L.SOMETHING_WRONG end
  local recovery = entry.recovery and interpolate(entry.recovery, p) or L.TRY_AGAIN
  return headline, recovery, resolved, detail
end

function Personas:CombatHoldCopy(p)
  return resolveField(p or self:Current(), "combatHold")
end

-- Two-tier copy for a companion/addon version mismatch: a persona headline and
-- one plain recovery line. companionNewer: the companion is newer than the
-- running addon (new files are on disk, so /reload); otherwise it is older.
function Personas:VersionCopy(companionNewer)
  local p = self:Current()
  if companionNewer then
    return resolveField(p, "versionNewer"), L.VERSION_NEWER_RECOVERY
  end
  return resolveField(p, "versionOlder"), L.VERSION_OLDER_RECOVERY
end

function Personas:CancelledCopy(hadPartial)
  local p = self:Current()
  return resolveField(p, hadPartial and "cancelledPartial" or "cancelledEmpty")
end

function Personas:RestoredCopy(count)
  local p = self:Current()
  local n = tonumber(count) or 0
  if n == 1 then return resolveField(p, "restoredOne") end
  return string.format(resolveField(p, "restoredMany"), n)
end

function Personas:RestoreOfferCopy(count)
  local p = self:Current()
  local n = tonumber(count) or 0
  local body = n == 1 and resolveField(p, "restoreOfferOne") or string.format(resolveField(p, "restoreOfferMany"), n)
  return resolveField(p, "restoreTitle"), body
end

function Personas:RestoreWorkingCopy()
  local p = self:Current()
  return resolveField(p, "restoreTitle"), resolveField(p, "restoreWorking")
end

function Personas:RestoreStalledCopy()
  local p = self:Current()
  return resolveField(p, "restoreTitle"), resolveField(p, "restoreStalled")
end
