// Character key (#48): WoW Forever has no realms and two-part names, so the
// key is "First-Surname" there and "Name-Realm" on real-realm clients. Data
// saved under the old "First-" key moves to the new key, in the addon's
// SavedVariables at login and in the companion's memory.json and
// context-cache.json on the next request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_NAME, ADDON_SRC, loadConfig } from '../src/config.js';
import { CompanionMemory } from '../src/context/memory.js';
import { migrateCharKey } from '../src/context/charkey.js';
import { resolveCharKey } from '../src/context/compactor.js';
import { createDownlink } from '../src/downlink/pool.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { runLua } from './helpers.js';

// --- Addon --------------------------------------------------------------------

// A WoW Forever 1.60.1 client: no realm, UnitFullName gives first name and surname.
const forever = (first = 'Packetloss', surname = 'Protocol') => `
  GetRealmName = function() return "" end
  GetNormalizedRealmName = function() return "" end
  UnitName = function(u) if u == "player" then return "${first}" end end
  UnitFullName = function(u) if u == "player" then return "${first}", SURNAME end end
  SURNAME = ${surname === null ? 'nil' : `"${surname}"`}
  GetLocale = function() return "enUS" end
  time = os.time
`;

// A real-realm client: UnitFullName gives the name and the normalized realm.
const realmClient = `
  GetRealmName = function() return "Argent Dawn" end
  GetNormalizedRealmName = function() return "ArgentDawn" end
  UnitName = function(u) if u == "player" then return "Sharp" end end
  UnitFullName = function(u) if u == "player" then return "Sharp", "ArgentDawn" end end
  GetLocale = function() return "enUS" end
  time = os.time
`;

const KEY_FILES = ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua'];

test('character key is first name + surname on Forever and name-realm on a real-realm client', () => {
  assert.equal(runLua('RESULT = ns.CharKey.Current()', {}, KEY_FILES, forever()), 'Packetloss-Protocol');
  assert.equal(runLua('RESULT = ns.CharKey.Legacy()', {}, KEY_FILES, forever()), 'Packetloss-');
  // Real realms keep the key every earlier version used, so nothing moves there.
  assert.equal(runLua('RESULT = ns.CharKey.Current() .. "|" .. ns.CharKey.Legacy()', {}, KEY_FILES, realmClient),
    'Sharp-Argent Dawn|Sharp-Argent Dawn');
  // A future Forever build that reports a realm still keys by the unique full name.
  assert.equal(runLua('RESULT = ns.CharKey.Current()', {}, KEY_FILES, `${forever()}
    GetRealmName = function() return "Ruleset" end
    GetNormalizedRealmName = function() return "Ruleset" end`), 'Packetloss-Protocol');
});

test('every per-character store uses the shared key helper', () => {
  const out = runLua(`
    ns.db = { chats = {} }
    ns.Personas:Set("rizzik")
    local fn = ns.Chats:FieldNotes(nil, true)
    RESULT = ns.Chats.CharKey() .. "|" .. tostring(ns.db.personas["Packetloss-Protocol"]) .. "|" .. fn.charKey`,
  {}, KEY_FILES, forever());
  assert.equal(out, 'Packetloss-Protocol|rizzik|Packetloss-Protocol');
  // No inline "UnitName .. '-' .. GetRealmName" copies left outside CharKey.lua.
  for (const file of ['core/Chats.lua', 'core/Core.lua', 'core/Personas.lua', 'ui/Button.lua']) {
    const src = fs.readFileSync(path.join(ADDON_SRC, file), 'utf8');
    assert.doesNotMatch(src, /UnitName\(\s*"player"\s*\)[^\n]*GetRealmName/, `${file} builds its own character key`);
  }
});

test('no key (and no keyed data) until the surname is known; a surname-less character falls back after the retries', () => {
  const timers = `
    TIMERS = {}
    C_Timer = { After = function(d, fn) TIMERS[#TIMERS + 1] = fn end }
    function TICK() local t = TIMERS; TIMERS = {}; for _, fn in ipairs(t) do fn() end end
  `;
  // Surname arrives on the third try: the callback sees only the full key.
  const late = runLua(`
    local seen = {}
    ns.db = { chats = {} }
    RESULT_BEFORE = tostring(ns.CharKey.Current()) .. "," .. tostring(ns.Chats:FieldNotes(nil, true))
    ns.CharKey:WhenReady(function(key) seen[#seen + 1] = key end)
    TICK()
    SURNAME = "Protocol"
    TICK()
    TICK()
    RESULT = RESULT_BEFORE .. "|" .. table.concat(seen, ",") .. "|" .. #ns.db.chats`,
  {}, KEY_FILES, forever('Packetloss', null) + timers);
  assert.equal(late, 'nil,nil|Packetloss-Protocol|0');

  // Never any surname: after the retries the old "First-" form is used.
  const none = runLua(`
    local seen = {}
    ns.CharKey:WhenReady(function(key) seen[#seen + 1] = key end)
    for i = 1, ns.CharKey.RETRIES + 2 do TICK() end
    RESULT = table.concat(seen, ",") .. "|" .. tostring(ns.CharKey.Current())`,
  {}, KEY_FILES, forever('Packetloss', null) + timers);
  assert.equal(none, 'Packetloss-|Packetloss-');
});

// SavedVariables as the user's 1.60.1 client wrote them, under "Packetloss-".
const LEGACY_DB = `
  ForeverAICompanionNext_DB = {
    currentChat = "fn:Packetloss-",
    chars = { ["Packetloss-"] = { recipes = { Tailoring = { profession = "Tailoring" } }, acked = { bank = "h1" } } },
    personas = { ["Packetloss-"] = "rizzik" },
    prices = { ["-Horde"] = { [2589] = { name = "Linen Cloth", unit = 12 } } },
    chats = {
      { id = "fn:Packetloss-", fieldNotes = true, pinned = true, charKey = "Packetloss-", updated = 5,
        messages = { { id = "a", t = 1, question = "We've hit level 12." } } },
      { id = "c1", title = "Bags", updated = 4, messages = {} },
    },
  }
`;

// Loads the addon files Core needs, with just enough of the game for its
// ADDON_LOADED and PLAYER_LOGIN handlers.
const CORE_FILES = [...KEY_FILES, 'core/Core.lua'];
const CORE_PRELUDE = `
  local function noop() end
  local function stub() return setmetatable({ scripts = {} }, { __index = function(t, k)
    if k == "SetScript" then return function(self, name, fn) self.scripts[name] = fn end end
    return noop
  end }) end
  FRAMES = {}
  CreateFrame = function() local f = stub(); FRAMES[#FRAMES + 1] = f; return f end
  SlashCmdList = {}
  date = os.date
  print = noop
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  UnitFactionGroup = function() return "Horde" end
  GetTime = os.clock
  TIMERS = {}
  C_Timer = { After = function(d, fn) TIMERS[#TIMERS + 1] = fn end }
  function TICK() local t = TIMERS; TIMERS = {}; for _, fn in ipairs(t) do fn() end end
  function FIRE(event, arg1)
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent then f.scripts.OnEvent(f, event, arg1) end
    end
  end
  function STUB_GAME()
    ns.Uplink = { busy = false, Init = noop, Warmup = noop, PreemptBackground = noop, Release = noop, ReleaseBurst = noop, CancelPrepare = noop }
    ns.Live = { Init = noop, RequestFields = function() return {} end }
    ns.Voice = { Available = function() return false end }
    ns.UI = stub()
    ns.Collect = { Links = function() return nil end, Clean = function(s) return s end }
  end
`;
// Loads the SavedVariables, then logs in like the game does.
function loginLua(script, prelude, db = LEGACY_DB) {
  return runLua(`
    STUB_GAME()
    ${db}
    FIRE("ADDON_LOADED", "${ADDON_NAME}")
    FIRE("PLAYER_LOGIN")
    TICK()
    ${script}`, {}, CORE_FILES, CORE_PRELUDE + prelude);
}

test('login migrates chats, Field Notes, remembered data and persona from the old "First-" key', () => {
  const out = loginLua(`
    local db = ns.db
    local fn = ns.Chats:FieldNotes(nil, false)
    local all = ns.Chats:All()
    RESULT = table.concat({
      tostring(db.chars["Packetloss-"]), db.chars["Packetloss-Protocol"].recipes.Tailoring.profession,
      db.chars["Packetloss-Protocol"].acked.bank,
      tostring(db.personas["Packetloss-"]), db.personas["Packetloss-Protocol"],
      fn and fn.charKey or "no field notes", #fn.messages, all[1].id, db.currentChat,
      db.charKeyClaims["Packetloss-"], ns.Personas:Current().id,
      tostring(db.prices["-Horde"] ~= nil),
    }, "|")`, forever());
  assert.equal(out, [
    'nil', 'Tailoring', 'h1', 'nil', 'rizzik',
    'Packetloss-Protocol', '1', 'fn:Packetloss-', 'fn:Packetloss-',
    'Packetloss-Protocol', 'rizzik', 'true',
  ].join('|'));
});

test('migration runs once: a second "Packetloss" cannot take the claimed data, and re-running changes nothing', () => {
  const out = loginLua(`
    local db = ns.db
    -- The same SavedVariables, next login, with a second character also named Packetloss.
    local again = ns.CharKey.Migrate(db, "Packetloss-Protocol", "Packetloss-")
    db.chars["Packetloss-"] = { stray = true }
    local other = ns.CharKey.Migrate(db, "Packetloss-Overflow", "Packetloss-")
    RESULT = table.concat({ tostring(again), tostring(other), tostring(db.chars["Packetloss-Overflow"]),
      db.charKeyClaims["Packetloss-"], tostring(ns.CharKey.ClaimedLegacy(db, "Packetloss-Overflow")),
      ns.CharKey.ClaimedLegacy(db, "Packetloss-Protocol") }, "|")`, forever());
  assert.equal(out, 'false|false|nil|Packetloss-Protocol|nil|Packetloss-');
});

test('migration merges into Field Notes that already exist under the new key', () => {
  const out = runLua(`
    local db = {
      currentChat = "fn:Packetloss-",
      chars = { ["Packetloss-"] = { bank = "old", flightPaths = { A = true } }, ["Packetloss-Protocol"] = { bank = "new" } },
      chats = {
        { id = "fn:Packetloss-", fieldNotes = true, charKey = "Packetloss-", unread = true,
          messages = { { id = "a", t = 1 }, { id = "c", t = 3 } } },
        { id = "fn:Packetloss-Protocol", fieldNotes = true, charKey = "Packetloss-Protocol",
          messages = { { id = "b", t = 2 } } },
      },
    }
    ns.CharKey.Migrate(db, "Packetloss-Protocol", "Packetloss-")
    local ids = {}
    for _, m in ipairs(db.chats[1].messages) do ids[#ids + 1] = m.id end
    RESULT = table.concat({ #db.chats, db.chats[1].id, table.concat(ids, ","), tostring(db.chats[1].unread),
      db.currentChat, db.chars["Packetloss-Protocol"].bank, tostring(db.chars["Packetloss-Protocol"].flightPaths.A) }, "|")`,
  {}, KEY_FILES, forever());
  assert.equal(out, '1|fn:Packetloss-Protocol|a,b,c|true|fn:Packetloss-Protocol|new|true');
});

test('a fresh character or a real-realm client claims nothing', () => {
  const fresh = loginLua('RESULT = tostring(ns.db.charKeyClaims) .. "|" .. tostring(ns.CharKey.ClaimedLegacy(ns.db, "Packetloss-Protocol"))',
    forever(), 'ForeverAICompanionNext_DB = nil');
  assert.equal(fresh, 'nil|nil');
  const realm = loginLua(`
    RESULT = tostring(ns.db.charKeyClaims) .. "|" .. ns.db.personas["Sharp-Argent Dawn"]`,
  realmClient, 'ForeverAICompanionNext_DB = { personas = { ["Sharp-Argent Dawn"] = "fizzi" } }');
  assert.equal(realm, 'nil|fizzi');
});

test('requests carry the new key, plus the old one only from the character that claimed it', () => {
  const ask = `
    local sent
    ns.Core.BuildFrame = function(_, req) sent = req; return nil, "stop" end
    ns.Core:Ask("Where is Hogger?")
    for _, f in ipairs(FRAMES) do if f.scripts.OnUpdate then f.scripts.OnUpdate(f) end end
    RESULT = tostring(sent.charKey) .. "|" .. tostring(sent.legacyCharKey)`;
  assert.equal(loginLua(ask, forever()), 'Packetloss-Protocol|Packetloss-');
  assert.equal(loginLua(ask, forever(), 'ForeverAICompanionNext_DB = nil'), 'Packetloss-Protocol|nil');
  assert.equal(loginLua(ask, realmClient, 'ForeverAICompanionNext_DB = nil'), 'Sharp-Argent Dawn|nil');
});

// --- Companion ----------------------------------------------------------------

const note = (id, text, updatedAt = '2026-12-19T00:00:00.000Z', source = 'explicit') =>
  ({ id, category: 'goal', text, source, createdAt: updatedAt, updatedAt });

test('companion moves memory notes and cached sections from the old key to the new one, once', () => {
  const memory = new CompanionMemory({ filePath: null });
  memory._saveStore({
    memoryRev: 3,
    account: [],
    characters: { 'Packetloss-': [note('m_1', 'Reach level 20 for Shadowfang Keep')] },
  });
  const cache = { 'Packetloss-': { bank: { hash: 'h1', value: [1] }, knownRecipes: { hash: 'h2', value: [2] } } };
  const req = { charKey: 'Packetloss-Protocol', legacyCharKey: 'Packetloss-' };

  const res = migrateCharKey(req, { contextCache: cache, memory });
  assert.deepEqual(res, { notes: 1, sections: 2 });
  const list = memory.list({ scope: 'character', charKey: 'Packetloss-Protocol' });
  assert.deepEqual(list.characters['Packetloss-Protocol'].map((n) => n.text), ['Reach level 20 for Shadowfang Keep']);
  assert.deepEqual(list.characterKeys, ['Packetloss-Protocol']);
  assert.ok(memory.getRev() > 3, 'memoryRev bumps so live sessions re-read memory');
  assert.deepEqual(Object.keys(cache), ['Packetloss-Protocol']);
  assert.equal(cache['Packetloss-Protocol'].bank.hash, 'h1');

  // Idempotent, and ignores requests without an old key or with a bad one.
  assert.deepEqual(migrateCharKey(req, { contextCache: cache, memory }), { notes: 0, sections: 0 });
  assert.deepEqual(migrateCharKey({ charKey: 'Sharp-Argent Dawn' }, { contextCache: cache, memory }), { notes: 0, sections: 0 });
  assert.deepEqual(migrateCharKey({ charKey: 'X-Y', legacyCharKey: 'bad\nkey' }, { contextCache: cache, memory }), { notes: 0, sections: 0 });
});

test('companion merge keeps notes already under the new key and the character note cap', () => {
  const memory = new CompanionMemory({ filePath: null });
  const old = Array.from({ length: 10 }, (_, i) => note(`m_o${i}`, `old ${i}`, `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, 'inferred'));
  const cur = Array.from({ length: 10 }, (_, i) => note(`m_n${i}`, `new ${i}`));
  memory._saveStore({ memoryRev: 1, account: [], characters: { 'Packetloss-': old, 'Packetloss-Protocol': cur } });
  const cache = { 'Packetloss-': { bank: { hash: 'old' }, spells: { hash: 's' } }, 'Packetloss-Protocol': { bank: { hash: 'new' } } };

  migrateCharKey({ charKey: 'Packetloss-Protocol', legacyCharKey: 'Packetloss-' }, { contextCache: cache, memory });
  const notes = memory.list({ scope: 'character', charKey: 'Packetloss-Protocol' }).characters['Packetloss-Protocol'];
  assert.equal(notes.length, 15);
  assert.equal(notes.filter((n) => n.text.startsWith('new')).length, 10, 'every note already under the new key stays');
  assert.deepEqual(notes.filter((n) => n.text.startsWith('old')).map((n) => n.text), ['old 5', 'old 6', 'old 7', 'old 8', 'old 9']);
  assert.equal(cache['Packetloss-Protocol'].bank.hash, 'new');
  assert.equal(cache['Packetloss-Protocol'].spells.hash, 's');
  assert.equal(cache['Packetloss-'], undefined);
});

test('createTurnDispatcher migrates before reading the cache, and the fallback key uses the surname', async (t) => {
  const wowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-wow-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-data-'));
  t.after(() => {
    fs.rmSync(wowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir, provider: 'echo' };
  const downlink = createDownlink({ wowDir, stateFile: path.join(dataDir, 'state.json'), poolSize: 10 });
  const memory = new CompanionMemory({ filePath: null });
  memory._saveStore({ memoryRev: 0, account: [], characters: { 'Packetloss-': [note('m_1', 'Find a Tailoring trainer')] } });
  const contextCache = { 'Packetloss-': { bank: { hash: 'h1', value: [{ name: 'Linen Cloth' }] } } };
  const logs = [];
  const req = {
    v: 2, id: 'k48', question: 'What is in my bank?', charKey: 'Packetloss-Protocol', legacyCharKey: 'Packetloss-',
    same: { bank: 'h1' }, context: { character: { name: 'Packetloss', surname: 'Protocol', realm: '' } },
  };
  const dispatcher = createTurnDispatcher({
    cfg, downlink, system: '', contextCache, memory, transcripts: null, usageLedger: null, log: (m) => logs.push(m),
  });
  await dispatcher.submit(req);
  assert.deepEqual(req.context.bank, [{ name: 'Linen Cloth' }], 'the skipped section came from the migrated cache');
  assert.ok(!logs.some((m) => m.startsWith('Missing from the cache')), logs.join('\n'));
  assert.ok(logs.includes('Moved 1 memory note and 1 cached section from Packetloss- to Packetloss-Protocol.'), logs.join('\n'));
  assert.equal(memory.list({ scope: 'character', charKey: 'Packetloss-Protocol' }).characters['Packetloss-Protocol'].length, 1);

  assert.equal(resolveCharKey({ character: { name: 'Packetloss', surname: 'Protocol', realm: '' } }), 'Packetloss-Protocol');
  assert.equal(resolveCharKey({ character: { name: 'Sharp', realm: 'Argent Dawn' } }), 'Sharp-Argent Dawn');
});
