-- Character key: the name per-character data is stored under, in the
-- addon's SavedVariables (chats, Field Notes, remembered data, persona) and
-- in the companion (memory notes, context cache). See GLOSSARY.md.
--
-- WoW Forever has no realms (GetRealmName() is "") and two-part names where
-- only first name + surname is unique: UnitFullName("player") returns the
-- first name and the surname there. So the key is "First-Surname" on Forever
-- and "Name-Realm" on a real-realm client, where UnitFullName's second value
-- is the realm itself.
local _, ns = ...

local CharKey = {}
ns.CharKey = CharKey

-- Right after login the surname may not be known yet: try again for a while
-- before deciding the character has none.
CharKey.RETRIES = 20
CharKey.RETRY_DELAY = 0.5

local function text(v)
  return type(v) == "string" and v ~= "" and v or nil
end

-- The key every version before #48 used: "Packetloss-" on Forever.
function CharKey.Legacy()
  return (UnitName and UnitName("player") or "?") .. "-" .. (GetRealmName and GetRealmName() or "?")
end

-- The Forever surname, or nil (not known yet, none, or a real-realm client
-- whose UnitFullName gives the realm instead).
function CharKey.Surname()
  if not UnitFullName then return nil end
  local _, second = UnitFullName("player")
  second = text(second)
  if second and second ~= text(GetRealmName and GetRealmName())
      and second ~= text(GetNormalizedRealmName and GetNormalizedRealmName()) then
    return second
  end
  return nil
end

-- The character's key, or nil while it is not known yet (no keyed data then).
function CharKey.Current()
  local name = text(UnitFullName and (UnitFullName("player"))) or text(UnitName and UnitName("player"))
  if not name or name == (UNKNOWNOBJECT or "Unknown") then return nil end
  local surname = CharKey.Surname()
  if surname then return name .. "-" .. surname end
  local realm = text(GetRealmName and GetRealmName())
  if realm then return name .. "-" .. realm end
  if CharKey.surnameless then return name .. "-" end
  return nil
end

-- Calls fn(key) once the key is known.
function CharKey:WhenReady(fn)
  local tries = 0
  local function try()
    local key = CharKey.Current()
    if not key then
      tries = tries + 1
      if tries <= CharKey.RETRIES and C_Timer and C_Timer.After then
        C_Timer.After(CharKey.RETRY_DELAY, try)
        return
      end
      CharKey.surnameless = true
      key = CharKey.Current()
    end
    if key then fn(key) end
  end
  try()
end

-- The old key whose data this character took over, if any (the companion
-- moves its own data under it too, see migrateCharKey in the companion).
function CharKey.ClaimedLegacy(db, key)
  for legacy, owner in pairs(type(db) == "table" and db.charKeyClaims or {}) do
    if owner == key then return legacy end
  end
  return nil
end

local function fillMissing(into, from)
  for k, v in pairs(from) do
    if into[k] == nil then into[k] = v end
  end
end

-- Moves the Field Notes `old` into `into`, oldest message first.
local function mergeFieldNotes(db, into, old)
  into.messages = into.messages or {}
  for _, m in ipairs(old.messages or {}) do into.messages[#into.messages + 1] = m end
  table.sort(into.messages, function(a, b) return (a.t or 0) < (b.t or 0) end)
  local max = ns.Chats and ns.Chats.MAX_MESSAGES or 120
  while #into.messages > max do table.remove(into.messages, 1) end
  if old.unread then into.unread = true end
  into.draft = into.draft or old.draft
  into.updated = math.max(into.updated or 0, old.updated or 0)
  if db.currentChat == old.id then db.currentChat = into.id end
end

-- Moves data saved under `legacy` to `key`. The first character to log in
-- with that old key claims it; later ones (another "Packetloss" on the
-- account) get nothing. Returns true when something was moved.
function CharKey.Migrate(db, key, legacy)
  if type(db) ~= "table" or not key or not legacy or key == legacy then return false end
  local owner = db.charKeyClaims and db.charKeyClaims[legacy]
  if owner and owner ~= key then return false end
  local chars, personas, allegiances, chats = db.chars or {}, db.personas or {}, db.allegiances or {}, db.chats or {}
  local oldChats = {}
  for _, chat in ipairs(chats) do
    if chat.charKey == legacy then oldChats[#oldChats + 1] = chat end
  end
  if chars[legacy] == nil and personas[legacy] == nil and allegiances[legacy] == nil and #oldChats == 0 then return false end

  db.charKeyClaims = db.charKeyClaims or {}
  db.charKeyClaims[legacy] = key
  if chars[legacy] ~= nil then
    if type(chars[key]) == "table" and type(chars[legacy]) == "table" then
      fillMissing(chars[key], chars[legacy])
    elseif chars[key] == nil then
      chars[key] = chars[legacy]
    end
    chars[legacy] = nil
  end
  if personas[legacy] ~= nil then
    if personas[key] == nil then personas[key] = personas[legacy] end
    personas[legacy] = nil
  end
  if allegiances[legacy] ~= nil then
    if allegiances[key] == nil then allegiances[key] = allegiances[legacy] end
    allegiances[legacy] = nil
  end
  local fieldNotes
  for _, chat in ipairs(chats) do
    if chat.fieldNotes and chat.charKey == key then fieldNotes = chat break end
  end
  for _, chat in ipairs(oldChats) do
    if chat.fieldNotes and fieldNotes then
      mergeFieldNotes(db, fieldNotes, chat)
      for i = #chats, 1, -1 do
        if chats[i] == chat then table.remove(chats, i) break end
      end
    else
      -- The chat id stays: pending replies and the open chat refer to it.
      chat.charKey = key
      if chat.fieldNotes then fieldNotes = chat end
    end
  end
  return true
end
