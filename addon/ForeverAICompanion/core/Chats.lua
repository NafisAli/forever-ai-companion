-- Conversations, like the Claude / Codex apps: several chats, each with its
-- own messages. Only the current chat's earlier turns are sent to the AI.
-- Stored in ForeverAICompanion_DB.chats (account-wide).
local _, ns = ...
local L = ns.L

local Chats = {}
ns.Chats = Chats

Chats.MAX_CHATS = 60
Chats.MAX_MESSAGES = 120
Chats.DEFAULT_TITLE = L.NEW_CHAT
-- Empty chats created in either language still get their title from the first question.
local DEFAULT_TITLES = { [""] = true, ["New chat"] = true, ["Nuevo chat"] = true, [L.NEW_CHAT] = true }

local function newId()
  return string.format("c%d%04d", time(), math.random(0, 9999))
end

-- Topic icons (#57). Mirrors companion/src/context/topic.js exactly
-- (22 gameplay kinds, narrowest-first order, English-first keywords, Vanilla 1.12 / 1.60.1 icons).
Chats.IconKinds = {
  { id = "fishing", label = "Fishing",
    icons = { "Interface\\Icons\\Trade_Fishing", "Interface\\Icons\\INV_Fishingpole_02", "Interface\\Icons\\INV_Misc_Fish_02" },
    keywords = { "fishing", "fish", "bobber", "lure", "angler", "bait", "pole", "deviate" } },
  { id = "cooking", label = "Cooking",
    icons = { "Interface\\Icons\\INV_Misc_Food_15", "Interface\\Icons\\Spell_Fire_Fire", "Interface\\Icons\\INV_Misc_Food_14" },
    keywords = { "cooking", "cook", "campfire", "food", "buff food", "meal", "spice" } },
  { id = "mount", label = "Mounts",
    icons = { "Interface\\Icons\\Ability_Mount_Gryphon_01", "Interface\\Icons\\Ability_Mount_RidingHorse", "Interface\\Icons\\Ability_Mount_JungleTiger" },
    keywords = { "mount", "riding", "steed", "ram", "saber", "kodo", "raptor", "horse", "bridle" } },
  { id = "travel", label = "Travel & Routes",
    icons = { "Interface\\Icons\\INV_Misc_Map_01", "Interface\\Icons\\Spell_Arcane_TeleportStormwind", "Interface\\Icons\\Ability_Mount_Gryphon_01" },
    keywords = { "flight path", "flight", "taxi", "zeppelin", "boat", "hearthstone", "portal", "teleport", "route", "directions", "travel", "map" } },
  { id = "pet", label = "Pets",
    icons = { "Interface\\Icons\\Ability_Hunter_BeastTaming", "Interface\\Icons\\Ability_Hunter_BeastCall", "Interface\\Icons\\Ability_Hunter_MendPet" },
    keywords = { "pet", "tame", "beast", "stable", "feed pet", "happiness", "loyalty", "hunter pet" } },
  { id = "talents", label = "Talents & Builds",
    icons = { "Interface\\Icons\\Ability_Marksmanship", "Interface\\Icons\\Spell_Nature_Lightning", "Interface\\Icons\\INV_Misc_Book_09" },
    keywords = { "talent", "talents", "build", "spec", "specialization", "respec", "rotation", "bis" } },
  { id = "macro", label = "Macros & UI",
    icons = { "Interface\\Icons\\INV_Misc_Gear_01", "Interface\\Icons\\INV_Misc_Wrench_01", "Interface\\Icons\\Trade_Engineering" },
    keywords = { "macro", "keybind", "addon", "weakauras", "ui", "mouseover", "castsequence" } },
  { id = "pvp", label = "PvP",
    icons = { "Interface\\Icons\\INV_Banner_02", "Interface\\Icons\\Ability_DualWield", "Interface\\Icons\\INV_Sword_04" },
    keywords = { "pvp", "battleground", "bg", "warsong", "arathi", "alterac", "honor", "arena", "duel", "gank" } },
  { id = "dungeon", label = "Dungeons & Raids",
    icons = { "Interface\\Icons\\INV_Misc_Key_03", "Interface\\Icons\\Ability_Creature_Cursed_02", "Interface\\Icons\\INV_Helmet_06" },
    keywords = { "dungeon", "raid", "boss", "instance", "deadmines", "wailing caverns", "shadowfang", "stockade", "scarlet", "maraudon", "zul", "molten core", "bwl", "onyx", "scholo", "strath", "attune", "attunement", "party" } },
  { id = "gather", label = "Gathering",
    icons = { "Interface\\Icons\\Trade_Mining", "Interface\\Icons\\Trade_Herbalism", "Interface\\Icons\\INV_Misc_Pelt_Wolf_01" },
    keywords = { "mining", "mine", "ore", "vein", "herbalism", "herb", "flower", "skinning", "pelt", "hide", "gather", "farming node" } },
  { id = "profession", label = "Professions",
    icons = { "Interface\\Icons\\Trade_Tailoring", "Interface\\Icons\\Trade_BlackSmithing", "Interface\\Icons\\Trade_Alchemy", "Interface\\Icons\\Trade_Engraving" },
    keywords = { "profession", "craft", "crafting", "alchemy", "potion", "elixir", "blacksmith", "tailoring", "leatherwork", "enchant", "enchanting", "engineering", "schematic", "reagent", "disenchant" } },
  { id = "gold", label = "Gold & Auction",
    icons = { "Interface\\Icons\\INV_Misc_Coin_01", "Interface\\Icons\\INV_Misc_Coin_02", "Interface\\Icons\\INV_Misc_Bag_08" },
    keywords = { "gold", "silver", "copper", "auction", "ah", "vendor", "merchant", "sell", "buy", "price", "profit", "farm gold", "economy" } },
  { id = "reputation", label = "Reputation",
    icons = { "Interface\\Icons\\INV_Shirt_GuildTabard_01", "Interface\\Icons\\INV_Banner_02", "Interface\\Icons\\INV_Misc_Gift_01" },
    keywords = { "reputation", "rep", "faction", "exalted", "revered", "honored", "tabard", "quartermaster", "guild" } },
  { id = "gear", label = "Gear & Loot",
    icons = { "Interface\\Icons\\INV_Chest_Chain_04", "Interface\\Icons\\INV_Sword_04", "Interface\\Icons\\INV_Shield_04" },
    keywords = { "gear", "weapon", "armor", "sword", "axe", "staff", "shield", "helm", "chest", "ring", "trinket", "upgrade", "equip", "loot", "drop", "stats" } },
  { id = "bank", label = "Bags & Bank",
    icons = { "Interface\\Icons\\INV_Box_02", "Interface\\Icons\\INV_Misc_Bag_08", "Interface\\Icons\\INV_Misc_Bag_10" },
    keywords = { "bank", "bag", "bags", "inventory", "slot", "slots", "storage", "mailbox", "mail", "deposit" } },
  { id = "quest", label = "Quests",
    icons = { "Interface\\Icons\\INV_Misc_Note_02", "Interface\\Icons\\INV_Misc_Note_01", "Interface\\Icons\\INV_Misc_Gift_01" },
    keywords = { "quest", "quests", "objective", "turn in", "turn-in", "chain", "escort", "npc" } },
  { id = "trainer", label = "Class Trainer",
    icons = { "Interface\\Icons\\INV_Misc_Book_09", "Interface\\Icons\\INV_Misc_Book_11", "Interface\\Icons\\Spell_Holy_MagicalSentry" },
    keywords = { "trainer", "train", "rank", "ability", "abilities", "spellbook", "learn", "weapon skill" } },
  { id = "heal", label = "Healing",
    icons = { "Interface\\Icons\\Spell_Holy_Heal", "Interface\\Icons\\Spell_Nature_Rejuvenation", "Interface\\Icons\\INV_Potion_54" },
    keywords = { "heal", "healing", "healer", "bandage", "first aid", "hot", "dispel", "cleanse", "resurrect" } },
  { id = "magic", label = "Spells & Magic",
    icons = { "Interface\\Icons\\Spell_Fire_FireBall02", "Interface\\Icons\\Spell_Frost_FrostBolt02", "Interface\\Icons\\Spell_Shadow_ShadowBolt" },
    keywords = { "spell", "fireball", "frostbolt", "shadow", "arcane", "wand", "caster", "curse", "totem", "aura", "buff" } },
  { id = "combat", label = "Combat",
    icons = { "Interface\\Icons\\Ability_DualWield", "Interface\\Icons\\Ability_Warrior_Charge", "Interface\\Icons\\INV_Sword_04" },
    keywords = { "combat", "fight", "pull", "tank", "dps", "threat", "aggro", "interrupt", "parry", "dodge", "crit", "kill", "solo" } },
  { id = "leveling", label = "Leveling",
    icons = { "Interface\\Icons\\Spell_Holy_FlashHeal", "Interface\\Icons\\INV_Misc_Map_01", "Interface\\Icons\\INV_Misc_Head_Human_01" },
    keywords = { "leveling", "level up", "level", "xp", "exp", "grind", "zone", "where to go", "next zone", "ding" } },
  { id = "lore", label = "Lore & World",
    icons = { "Interface\\Icons\\INV_Misc_Book_09", "Interface\\Icons\\INV_Misc_Map_01", "Interface\\Icons\\INV_Misc_Head_Human_01" },
    keywords = { "lore", "story", "history", "who is", "why does", "kingdom", "azeroth", "titan" } },
}

Chats.IconKindById = {}
for _, k in ipairs(Chats.IconKinds) do
  Chats.IconKindById[k.id] = k
end

-- Deterministic hash (safe in WoW Lua 5.1; stays well within 32-bit float precision).
local function hashSeed(s)
  local h = 5381
  s = tostring(s or "")
  for i = 1, #s do
    h = (h * 33 + string.byte(s, i)) % 65521
  end
  return h
end

function Chats.IconForKind(kind, chatId)
  local entry = type(kind) == "string" and Chats.IconKindById[kind] or nil
  if not entry or not entry.icons or #entry.icons == 0 then return nil end
  local idx = (hashSeed(chatId) % #entry.icons) + 1
  return entry.icons[idx]
end

function Chats.GuessIcon(text, chatId)
  local hay = " " .. tostring(text or ""):lower():gsub("[^a-z0-9%s%-]", " "):gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "") .. " "
  if hay ~= "  " then
    for _, kind in ipairs(Chats.IconKinds) do
      for _, kw in ipairs(kind.keywords) do
        if hay:find(" " .. kw .. " ", 1, true) or hay:find(" " .. kw .. "s ", 1, true) then
          return Chats.IconForKind(kind.id, chatId)
        end
        if #kw >= 6 and not kw:find(" ", 1, true) and hay:find(" " .. kw, 1, true) then
          return Chats.IconForKind(kind.id, chatId)
        end
      end
    end
  end
  local kindIdx = (hashSeed(chatId) % #Chats.IconKinds) + 1
  local entry = Chats.IconKinds[kindIdx]
  return entry and entry.icons[1] or nil
end

-- Returns the texture path only if valid on this client (avoids green boxes on Forever 1.60.1).
function Chats.ResolveIconTexture(iconPath)
  if type(iconPath) ~= "string" or not iconPath:match("^Interface\\Icons\\") then return nil end
  if type(GetFileIDFromPath) == "function" then
    local ok, fid = pcall(GetFileIDFromPath, iconPath)
    if not ok or not fid or fid == 0 then return nil end
  end
  return iconPath
end

function Chats:SetIcon(id, iconPath, manual)
  local chat = self:Get(id)
  if not chat or chat.fieldNotes then return false end
  if not manual and chat.iconManual then return false end
  if type(iconPath) ~= "string" or not iconPath:match("^Interface\\Icons\\") then return false end
  chat.icon = iconPath
  if manual then
    chat.iconManual = true
  else
    chat.iconManual = nil
    chat.iconAuto = iconPath
  end
  return true
end

function Chats:ClearManualIcon(id)
  local chat = self:Get(id)
  if not chat or chat.fieldNotes then return false end
  chat.iconManual = nil
  if type(chat.iconAuto) == "string" and chat.iconAuto:match("^Interface\\Icons\\") then
    chat.icon = chat.iconAuto
    return true
  end
  local first = chat.messages and chat.messages[1]
  if first and type(first.question) == "string" and first.question ~= "" then
    chat.icon = Chats.GuessIcon(first.question, chat.id)
  else
    chat.icon = nil
  end
  return true
end

-- Short title from a question, without cutting a UTF-8 character in half.
local function titleFrom(text)
  text = (text or ""):gsub("%s+", " ")
  text = strtrim and strtrim(text) or text
  if #text <= 36 then return text end
  local cut = text:sub(1, 36):gsub("[\192-\255][\128-\191]*$", "")
  return cut .. "…"
end
Chats.TitleFrom = titleFrom

-- The character's key (see CharKey.lua), or nil until it is known.
function Chats.CharKey()
  return ns.CharKey.Current()
end

function Chats.MilestoneHeader(entry)
  if type(entry) ~= "table" then return L.MILESTONE_NOTE end
  if type(entry.milestone) == "string" and entry.milestone ~= "" then
    return entry.milestone
  end
  local key = type(entry.proactive) == "table" and entry.proactive.key or nil
  if type(key) == "string" then
    local lvl = key:match("^level:(%d+)$")
    if lvl then return string.format(L.MILESTONE_LEVEL, tonumber(lvl)) end
    local z = key:match("^zone:(.+)$")
    if z then return string.format(L.MILESTONE_ZONE, z) end
    local d = key:match("^dungeon:(.+)$")
    if d then return string.format(L.MILESTONE_DUNGEON, d) end
    local pNew = key:match("^profession:(.+):new$")
    if pNew then return string.format(L.MILESTONE_PROFESSION_NEW, pNew) end
    local pName, pRank = key:match("^profession:(.+):(%d+)$")
    if pName and pRank then return string.format(L.MILESTONE_PROFESSION, pName, tonumber(pRank)) end
    local tLvl = key:match("^talents:(%d+)$")
    if tLvl then return string.format(L.MILESTONE_TALENTS_LEVEL, tonumber(tLvl)) end
  end
  local q = tostring(entry.question or "")
  local qLvl = q:match("^We've hit level (%d+)") or q:match("^Llegamos al nivel (%d+)") or q:match("^Wir haben Stufe (%d+)")
  if qLvl then return string.format(L.MILESTONE_LEVEL, tonumber(qLvl)) end
  local qPlace = q:match("^We've entered (.-) at level %d+")
    or q:match("^Entramos en (.-) con nivel %d+")
    or q:match("^Wir haben (.-) auf Stufe %d+")
  if qPlace and qPlace ~= "" then
    if q:find("boss") or q:find("jefes") or q:find("Bosse") then
      return string.format(L.MILESTONE_DUNGEON, qPlace)
    end
    return string.format(L.MILESTONE_ZONE, qPlace)
  end
  local qProf, qRank = q:match("^My (.-) skill just reached (%d+)")
  if not qProf then qProf, qRank = q:match("^Mi habilidad de (.-) acaba de llegar a (%d+)") end
  if not qProf then qProf, qRank = q:match("^Meine Fertigkeit (.-) hat gerade (%d+)") end
  if qProf and qRank then return string.format(L.MILESTONE_PROFESSION, qProf, tonumber(qRank)) end
  local qLearned = q:match("^I just learned ([^%.]+)")
    or q:match("^Acabo de aprender ([^%.]+)")
    or q:match("^Ich habe gerade ([^%.]+) gelernt")
  if qLearned and qLearned ~= "" then return string.format(L.MILESTONE_PROFESSION_NEW, qLearned) end
  local qPts = q:match("^I have (%d+) unspent talent")
    or q:match("^Tengo (%d+) punto")
    or q:match("^Ich habe (%d+) nicht verteilte")
  if qPts then
    local n = tonumber(qPts) or 1
    return n == 1 and L.MILESTONE_TALENTS_ONE or string.format(L.MILESTONE_TALENTS_MANY, n)
  end
  return L.MILESTONE_NOTE
end

-- Single pinned per-character Field Notes chat for proactive tips.
function Chats:FieldNotes(charKey, create)
  local key = charKey or self.CharKey()
  if not key then return nil end
  local chats = ns.db and ns.db.chats or {}
  for _, chat in ipairs(chats) do
    if chat.fieldNotes and chat.charKey == key then
      chat.title = L.FIELD_NOTES
      chat.pinned = true
      chat.proactive = true
      chat.renamed = true
      return chat
    end
  end
  if create == false then return nil end
  local chat = {
    id = "fn:" .. key,
    title = L.FIELD_NOTES,
    fieldNotes = true,
    pinned = true,
    proactive = true,
    charKey = key,
    renamed = true,
    created = time(),
    updated = time(),
    messages = {},
  }
  table.insert(ns.db.chats, chat)
  while #ns.db.chats > self.MAX_CHATS do
    if not self:DropOldest(chat.id) then break end
  end
  return chat
end

-- Consolidates legacy one-chat-per-tip proactive chats into Field Notes.
function Chats:MigrateProactiveChats()
  local chats = ns.db and ns.db.chats
  if type(chats) ~= "table" then return 0 end
  local legacy = {}
  for _, chat in ipairs(chats) do
    if chat.proactive and not chat.fieldNotes then
      legacy[#legacy + 1] = chat
    end
  end
  if #legacy == 0 then return 0 end

  local touched, count = {}, 0
  local defaultKey = self.CharKey()
  for _, old in ipairs(legacy) do
    local msgs = type(old.messages) == "table" and old.messages or {}
    if #msgs > 0 or ns.db.currentChat == old.id then
      local fn = self:FieldNotes(old.charKey or defaultKey, true)
      touched[fn] = true
      for _, m in ipairs(msgs) do
        m.proactive = m.proactive or { kind = "legacy" }
        m.milestone = m.milestone or self.MilestoneHeader(m)
        fn.messages[#fn.messages + 1] = m
        fn.updated = math.max(fn.updated or 0, m.t or old.updated or time())
        count = count + 1
      end
      if old.unread then fn.unread = true end
      if ns.db.currentChat == old.id then
        ns.db.currentChat = fn.id
      end
    end
    for i = #chats, 1, -1 do
      if chats[i] == old then table.remove(chats, i) break end
    end
  end
  for fn in pairs(touched) do
    table.sort(fn.messages, function(a, b) return (a.t or 0) < (b.t or 0) end)
    while #fn.messages > self.MAX_MESSAGES do
      table.remove(fn.messages, 1)
    end
  end
  return count
end

function Chats:Init()
  local db = ns.db
  db.chats = db.chats or {}
  -- Older versions kept one single history: keep it as a chat.
  if type(db.history) == "table" and #db.history > 0 then
    table.insert(db.chats, 1, {
      id = newId(),
      title = L.PREVIOUS_CONVERSATION,
      created = db.history[1].t or time(),
      updated = db.history[#db.history].t or time(),
      messages = db.history,
    })
  end
  db.history = nil
end

-- Once the character key is known (see Core:OnCharacterKey): what depends
-- on which character is playing.
function Chats:InitCharacter()
  local db = ns.db
  self:MigrateProactiveChats()
  local cur = self:Get(db.currentChat)
  local curKey = self.CharKey()
  if not cur or (cur.fieldNotes and cur.charKey and cur.charKey ~= curKey) then
    local all = self:All()
    db.currentChat = all[1] and all[1].id or nil
  end
end

function Chats:Get(id)
  if not id then return nil end
  for _, chat in ipairs(ns.db.chats) do
    if chat.id == id then return chat end
  end
end

-- Most recently used first, with the current character's Field Notes pinned at top.
function Chats:All()
  local curKey = self.CharKey()
  local pinned
  local list = {}
  for _, chat in ipairs(ns.db.chats) do
    if chat.fieldNotes then
      if not chat.charKey or chat.charKey == curKey then
        pinned = chat
      end
    else
      list[#list + 1] = chat
    end
  end
  table.sort(list, function(a, b) return (a.updated or 0) > (b.updated or 0) end)
  if pinned then table.insert(list, 1, pinned) end
  return list
end

-- The open chat; creates one if there is none.
function Chats:Current()
  return self:Get(ns.db.currentChat) or self:New()
end

local function hasPending(chat)
  for _, m in ipairs(chat.messages) do
    if m.status == "pending" then return true end
  end
  return false
end

-- Drops the oldest non-pinned chat that is safe to lose: a legacy proactive
-- chat first, then any other non-pinned chat that is not waiting for an answer.
function Chats:DropOldest(keepId)
  local victim
  for _, chat in ipairs(ns.db.chats) do
    if chat.id ~= keepId and chat.id ~= ns.db.currentChat and not chat.fieldNotes and not chat.pinned and chat.proactive and not hasPending(chat) then
      victim = chat
      break
    end
  end
  if not victim then
    local all = {}
    for _, chat in ipairs(ns.db.chats) do
      if not chat.fieldNotes and not chat.pinned then all[#all + 1] = chat end
    end
    table.sort(all, function(a, b) return (a.updated or 0) > (b.updated or 0) end)
    for i = #all, 1, -1 do
      local chat = all[i]
      if chat.id ~= keepId and chat.id ~= ns.db.currentChat and not hasPending(chat) then victim = chat break end
    end
  end
  if not victim then return false end
  self:Delete(victim.id)
  return true
end

-- Opens a new empty chat (reuses the current one if it is still empty).
function Chats:New()
  local current = self:Get(ns.db.currentChat)
  if current and #current.messages == 0 and not current.proactive and not current.fieldNotes then return current end
  local chat = { id = newId(), title = self.DEFAULT_TITLE, created = time(), updated = time(), messages = {} }
  table.insert(ns.db.chats, chat)
  ns.db.currentChat = chat.id
  while #ns.db.chats > self.MAX_CHATS do
    if not self:DropOldest(chat.id) then break end
  end
  return chat
end

-- Compatibility alias: routes proactive tips into the per-character Field Notes chat.
function Chats:NewProactive(_)
  return self:FieldNotes(nil, true)
end

-- Removes a message by request id (a tip that failed or was dropped).
function Chats:RemoveEntry(id)
  for _, chat in ipairs(ns.db.chats) do
    for i, m in ipairs(chat.messages) do
      if m.id == id then
        table.remove(chat.messages, i)
        -- A non-pinned tip chat that never got an answer should not leave an empty chat behind.
        if chat.proactive and not chat.fieldNotes and #chat.messages == 0 and chat.id ~= ns.db.currentChat then
          self:Delete(chat.id)
        end
        return true
      end
    end
  end
end

function Chats:Select(id)
  local chat = self:Get(id)
  if chat then
    ns.db.currentChat = id
    chat.unread = nil
  end
  return chat
end

function Chats:Rename(id, title)
  local chat = self:Get(id)
  title = strtrim and strtrim(title or "") or (title or "")
  if chat and title ~= "" then
    chat.title = titleFrom(title)
    chat.renamed = true
  end
end

function Chats:Delete(id)
  for i, chat in ipairs(ns.db.chats) do
    if chat.id == id then
      table.remove(ns.db.chats, i)
      break
    end
  end
  if ns.db.currentChat == id then
    local all = self:All()
    ns.db.currentChat = all[1] and all[1].id or nil
  end
end

-- The player's unsent question for this chat (what the composer holds while
-- the chat is open); empty text clears it. Kept in SavedVariables.
function Chats:SetDraft(id, text)
  local chat = self:Get(id)
  if chat then chat.draft = (text and text ~= "") and text or nil end
end

function Chats:AddMessage(chat, entry)
  table.insert(chat.messages, entry)
  if not chat.renamed and (chat.title == self.DEFAULT_TITLE or DEFAULT_TITLES[chat.title or ""]) then
    chat.title = titleFrom(entry.question)
  end
  chat.updated = time()
  while #chat.messages > self.MAX_MESSAGES do table.remove(chat.messages, 1) end
end

-- Finds a message by request id in any chat. Returns entry, chat.
function Chats:FindEntry(id)
  for _, chat in ipairs(ns.db.chats) do
    for _, m in ipairs(chat.messages) do
      if m.id == id then return m, chat end
    end
  end
end

-- fn(entry, chat) for every message of every chat.
function Chats:EachEntry(fn)
  for _, chat in ipairs(ns.db.chats) do
    for _, m in ipairs(chat.messages) do fn(m, chat) end
  end
end
