// Proactive mode: what the app does with a tip (watcher guard, prompt) and the
// addon's rules (Proactive.lua, ZoneLevels.lua), run with the real Lua.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, wowPaths } from '../src/config.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { buildMessages, buildSystem } from '../src/context/prompt.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { runLua } from './helpers.js';

// App side ------------------------------------------------------------------------

test('the prompt asks for a short tip and leaves out the player\'s chat history', () => {
  const normal = buildSystem('', 'fizzi', {});
  const tip = buildSystem('', 'fizzi', { proactive: { kind: 'level', key: 'level:12' } });
  assert.ok(!/Proactive tip/.test(normal));
  assert.match(tip, /## Proactive tip/);
  assert.ok(tip.startsWith(normal), 'the long part stays the same, so it can be cached');
  const history = [{ q: 'hola', a: 'hola!' }];
  assert.equal(buildMessages({ question: 'q', history }).length, 3);
  assert.equal(buildMessages({ question: 'q', history, proactive: { kind: 'level' } }).length, 1);
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-pro-'));
  const wowDir = path.join(dir, '_forever_');
  const stateFile = path.join(dir, 'state.json');
  ensurePool(wowDir, { poolSize: 10 });
  const paths = wowPaths(wowDir);
  const downlink = createDownlink({ wowDir, stateFile, poolSize: 10 });
  return { dir, paths, downlink };
}

test('an unknown tip is dropped; a known one is answered (the game decides which moments are on)', async (t) => {
  const { dir, paths, downlink } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const cfg = { ...DEFAULTS, provider: 'echo' };
  const system = () => { calls.push('system'); return ''; };
  const events = [];
  const dispatcher = createTurnDispatcher({
    cfg, downlink, system, contextCache: {}, transcripts: null, usageLedger: null, log: () => {}, onEvent: (e) => events.push(e),
  });

  const unknown = await dispatcher.submit({ id: 'a1', question: 'x', proactive: { kind: 'nope' } });
  assert.equal(unknown, null);
  assert.deepEqual(calls, [], 'no AI call');
  const slot1 = decodeSlotFont(fs.readFileSync(paths.downlinkSlot(1)));
  assert.equal(slot1.payload.id, 'a1');
  assert.equal(slot1.payload.skipped, true);

  const answered = await dispatcher.submit({ id: 'a2', question: 'We entered Westfall', proactive: { kind: 'zone', key: 'zone:Westfall' } });
  assert.equal(answered.ok, true, 'the game already decided this moment is on');
  assert.equal(events[0].type, 'question');
});

// Addon side ----------------------------------------------------------------------

const LUA_FILES = ['core/Locale.lua', 'core/ZoneLevels.lua', 'core/Proactive.lua', 'core/AmbientSync.lua'];
const LUA_STUBS = `
  NOW = 1000
  GetTime = function() return NOW end
  GetLocale = function() return "enUS" end
  C_Timer = { After = function(_, fn) fn() end }
  LEVEL = 12
  UnitLevel = function() return LEVEL end
  ZONE = "Westfall"
  GetRealZoneText = function() return ZONE end
  SKILLS = {}
  GetNumSkillLines = function() return #SKILLS end
  GetSkillLineInfo = function(i) local s = SKILLS[i]; return s[1], s[2], 0, s[3] end
  ASKED = {}
`;
const SETUP = `
  ns.db = { chats = {}, proactive = ns.Proactive.Sanitize({ enabled = true }) }
  ns.Core = { CharData = function() ns.db.char = ns.db.char or {}; return ns.db.char end }
  ns.Proactive.queue, ns.Proactive.verifying = {}, {}
  local function queued()
    local out = {}
    for _, q in ipairs(ns.Proactive.queue) do out[#out + 1] = q.key end
    return table.concat(out, ",")
  end
`;
const lua = (script) => runLua(SETUP + script, {}, LUA_FILES, LUA_STUBS);

test('the options page loads and waits for the addon to finish loading', () => {
  const out = runLua(`RESULT = "loaded"`, {}, ['core/Locale.lua', 'core/Proactive.lua', 'ui/Options.lua'], `
    CreateFrame = function()
      return { RegisterEvent = function() end, SetScript = function() end, UnregisterEvent = function() end }
    end
  `);
  assert.equal(out, 'loaded');
});

test('levels: every N levels from 2 up to the cap', () => {
  const out = lua(`
    local due = {}
    for _, every in ipairs({ 1, 2, 5 }) do
      local list = {}
      for level = 1, 61 do if ns.Proactive.LevelDue(level, every, 60) then list[#list + 1] = level end end
      due[#due + 1] = table.concat(list, ",", 1, math.min(#list, 4)) .. "/" .. #list
    end
    RESULT = table.concat(due, " ")
  `);
  assert.equal(out, '2,3,4,5/59 2,4,6,8/30 5,10,15,20/12');
});

test('a level-up queues one tip, and only for enabled moments', () => {
  const out = lua(`
    ns.Proactive:OnLevelUp(11)
    local odd = queued()
    ns.Proactive:OnLevelUp(12)
    ns.Proactive:OnLevelUp(12)
    local twice = queued()
    ns.db.char.proactive.seen["level:12"] = true
    ns.Proactive.queue = {}
    ns.Proactive:OnLevelUp(12)
    local seen = queued()
    ns.db.char.proactive.seen = {}
    ns.db.proactive.level = false
    ns.Proactive:OnLevelUp(14)
    local off = queued()
    ns.db.proactive.level = true
    ns.db.proactive.enabled = false
    ns.Proactive:OnLevelUp(14)
    local master = queued()
    ns.db.proactive.enabled = true
    ns.Proactive:Command("off")
    ns.Proactive:OnLevelUp(14)
    local local_ = queued()
    RESULT = table.concat({ odd, twice, seen, off, master, local_ }, "|")
  `);
  assert.equal(out, '|level:12||||');
});

test('zones: only known zones that suit the level, once, after staying a while', () => {
  const out = lua(`
    local results = {}
    local function try(zone, level)
      ZONE, LEVEL = zone, level
      ns.Proactive.queue = {}
      ns.db.char = nil
      ns.Proactive:CheckZone()
      return queued()
    end
    results[1] = try("Westfall", 12)
    results[2] = try("Páramos de Poniente", 12)     -- Spanish name
    results[3] = try("Westfall", 40)                 -- too high
    results[4] = try("Westfall", 5)                  -- too low
    results[5] = try("Stormwind City", 12)           -- not a questing zone
    -- Flying through: gone by the time the wait is over.
    ns.db.char = nil; ns.Proactive.queue = {}
    ZONE, LEVEL = "Westfall", 12
    C_Timer.After = function(_, fn) ZONE = "Duskwood"; fn() end
    ns.Proactive:CheckZone()
    results[6] = queued()
    RESULT = table.concat(results, "|")
  `);
  assert.equal(out, 'zone:Westfall|zone:Páramos de Poniente||||');
});

test('professions: the first scan only takes note, then milestones and new professions give tips', () => {
  const out = lua(`
    SKILLS = { { "Professions", true }, { "Mining", false, 80 }, { "Cooking", false, 20 }, { "Two-Handed Axes", false, 100 } }
    -- First scan: Mining 80 already passed 75. Nothing is asked.
    ns.Proactive:ScanSkills()
    local first = queued()
    -- Mining reaches 150 (having passed 75 before): one tip.
    SKILLS[2][3] = 150
    ns.Proactive:ScanSkills()
    local milestone = queued()
    ns.Proactive.queue = {}
    ns.Proactive:ScanSkills()
    local notSeenYet = queued()       -- not acked yet: it is asked again, never lost
    ns.Proactive.queue = {}
    ns.db.char.proactive.seen["profession:Mining:150"] = true   -- the app acked it
    -- The same skill again: nothing new.
    ns.Proactive:ScanSkills()
    local again = queued()
    -- A jump over two milestones: only the latest.
    SKILLS[2][3] = 230
    ns.Proactive:ScanSkills()
    local jump = queued()
    ns.Proactive.queue = {}
    ns.db.char.proactive.seen["profession:Mining:225"] = true
    -- A new profession (Spanish name too); weapon skills never count.
    SKILLS[#SKILLS + 1] = { "Herrería", false, 1 }
    ns.Proactive:ScanSkills()
    RESULT = table.concat({ first, milestone, notSeenYet, again, jump, queued() }, "|")
  `);
  assert.equal(out, '|profession:Mining:150|profession:Mining:150||profession:Mining:225|profession:Herrería:new');
});

test('talents: the first point gets a tip, then only points left unspent', () => {
  const out = lua(`
    POINTS = 1
    GetUnspentTalentPoints = function() return POINTS end
    ns.Proactive:OnPointsChanged(-1)     -- spent one
    local spent = queued()
    ns.Proactive:OnPointsChanged(1)      -- the character's first talent point
    local first = queued()
    ns.Proactive:OnPointsChanged(1)
    local again = queued()
    -- Next levels: a point that gets spent right away is no news.
    ns.Proactive.queue = {}
    LEVEL = 13; POINTS = 1; ns.Proactive:OnPointsChanged(1)
    local spentRightAway = queued()
    LEVEL = 14; POINTS = 2; ns.Proactive:OnPointsChanged(1)
    local two = queued()
    LEVEL = 15; POINTS = 3; ns.Proactive:OnPointsChanged(1)
    RESULT = table.concat({ spent, first, again, spentRightAway, two, queued() }, "|")
  `);
  assert.equal(out, '|talents:12|talents:12|||talents:15');
});

test('the queue keeps three, dropping old non-level tips first, and sends level-ups first', () => {
  const out = lua(`
    local p = ns.Proactive
    p:Enqueue("zone", "zone:A", {})
    p:Enqueue("profession", "profession:B", {})
    p:Enqueue("talents", "talents:1", {})
    p:Enqueue("level", "level:4", {})
    RESULT = queued()
  `);
  assert.equal(out, 'profession:B,talents:1,level:4');
});

// Sending, with the game and the app faked.
const SEND_STUBS = `
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  UnitIsDeadOrGhost = function() return false end
  UnitOnTaxi = function() return false end
  IsInInstance = function() return false end
  STATE = "ready"
  CHECKS = 0
  UI_SHOWN, CINEMATIC, MOVIE, AFK, MOVE = true, false, false, false, false
  UI_HOOKS = {}
  UIParent = { IsShown = function() return UI_SHOWN end, HookScript = function(_, ev, fn) UI_HOOKS[ev] = fn end }
  InCinematic = function() return CINEMATIC end
  MovieFrame = { IsShown = function() return MOVIE end }
  UnitIsAFK = function() return AFK end
  CALLS, ABORTS = {}, {}
  FRAMES = {}
  CreateFrame = function()
    local f = { events = {} }
    f.RegisterEvent = function(self, e) self.events[e] = true end
    f.SetScript = function(self, name, fn) self[name] = fn end
    FRAMES[#FRAMES + 1] = f
    return f
  end
  C_Timer.NewTicker = function(_, fn) TICKER = fn end
  function fire(event, ...)
    for _, f in ipairs(FRAMES) do
      if f.events[event] and f.OnEvent then f.OnEvent(f, event, ...) end
    end
  end
  -- A tip as the wire sees it: sorted key=value pairs.
  function wire(p)
    local keys = {}
    for k in pairs(p) do keys[#keys + 1] = k end
    table.sort(keys)
    local out = {}
    for _, k in ipairs(keys) do out[#out + 1] = k .. "=" .. tostring(p[k]) end
    return table.concat(out, ",")
  end
`;
const SEND_SETUP = `
  ns.Core.working, ns.Core.HasPending = false, function() return false end
  ns.Core.Ask = function(_, question, extra, chatId, again, opts)
    ASKED[#ASKED + 1] = extra.proactive.key .. ":" .. tostring(opts and opts.silent)
    CALLS[#CALLS + 1] = { question = question, key = extra.proactive.key, wire = wire(extra.proactive), opts = opts }
    return "id" .. #ASKED
  end
  ns.Core.PreemptBackgroundWork = function(_, reason) ABORTS[#ABORTS + 1] = reason return true end
  ns.Uplink = {
    busy = false, preparing = false,
    SetQuietCheck = function(_, fn) QUIET_CHECK = fn end,
  }
  ns.RuneHalo = {
    IsMoveMode = function() return MOVE end,
    OnMoveModeChanged = function(_, fn) MOVE_CB = fn end,
  }
  ns.Personas = { Chosen = function() return true end }
  ns.Live = {
    PollNow = function(_, cb)
      CHECKS = CHECKS + 1
      if ASYNC_PROBE then
        PENDING_PROBE_CB = cb
      elseif cb then
        cb(STATE)
      end
    end,
    AppState = function() return STATE end,
  }
  ns.Proactive.readyAt = 0
  local function tick(n) for _ = 1, n or 1 do NOW = NOW + 2; ns.Proactive:Tick() end end
`;
const send = (script) => runLua(SETUP + SEND_SETUP + script, {}, LUA_FILES, LUA_STUBS + SEND_STUBS);

test('a queued tip waits for one on-demand probe, goes out silently once, and then for the cooldown', () => {
  const out = send(`
    ASYNC_PROBE = true
    ns.Proactive:Enqueue("level", "level:12", {})
    tick(1)
    local early = #ASKED                       -- waiting for the single 2-poll probe to finish
    PENDING_PROBE_CB(STATE)                    -- probe finished (~0.1 s later)
    tick(1)
    local sent = ASKED[1]
    local beforeAck = tostring(ns.db.char.proactive.seen["level:12"])
    ns.Proactive:OnTipResult("id1", "level:12", "acked")
    ASYNC_PROBE = false
    ns.Proactive:Enqueue("zone", "zone:Westfall", { zone = "Westfall" })
    tick(5)                                    -- 10 s: inside the 3 minute cooldown
    local cooling = #ASKED
    NOW = NOW + 200
    tick(1)
    RESULT = table.concat({ early, sent, cooling, #ASKED, ASKED[2], beforeAck, tostring(ns.db.char.proactive.seen["level:12"]), CHECKS }, "|")
  `);
  assert.equal(out, '0|level:12:true|1|2|zone:Westfall:true|nil|true|2', 'a tip is only seen once the app acked it');
});

test('nothing is sent in combat, dead, on a flight path, in a loading screen or while a question is pending', () => {
  const out = send(`
    ns.Proactive:Enqueue("level", "level:12", {})
    local blocked = {}
    local function block(name, undo, fn)
      fn(true)
      tick(6)
      blocked[#blocked + 1] = name .. "=" .. #ASKED
      fn(false)
    end
    block("combat", nil, function(on) InCombatLockdown = function() return on end end)
    block("dead", nil, function(on) UnitIsDeadOrGhost = function() return on end end)
    block("taxi", nil, function(on) UnitOnTaxi = function() return on end end)
    block("loading", nil, function(on) ns.Proactive.loading = on end)
    block("pending", nil, function(on) ns.Core.HasPending = function() return on end end)
    block("working", nil, function(on) ns.Core.working = on end)
    block("building", nil, function(on) ns.Uplink.preparing = on end)
    block("sending", nil, function(on) ns.Uplink.busy = on end)
    tick(4)
    RESULT = table.concat(blocked, ",") .. "|" .. #ASKED
  `);
  assert.equal(out, 'combat=0,dead=0,taxi=0,loading=0,pending=0,working=0,building=0,sending=0|1');
});

test('in an instance only the dungeon tip goes out', () => {
  const out = send(`
    IsInInstance = function() return true, "party" end
    GetInstanceInfo = function() return "The Deadmines" end
    ns.Proactive:Enqueue("level", "level:12", {})
    ns.Proactive:Enqueue("dungeon", "dungeon:Deadmines", { instance = "The Deadmines" })
    tick(6)
    local first = ASKED[1]
    NOW = NOW + 300
    tick(6)
    RESULT = first .. "|" .. #ASKED
  `);
  assert.equal(out, 'dungeon:Deadmines:true|1');
});

test('with the app closed the tips are dropped, with the app starting they wait, and old ones expire', () => {
  const out = send(`
    STATE = "checking"
    ns.Proactive:Enqueue("level", "level:12", {})
    tick(6)
    local waiting = #ASKED .. "/" .. #ns.Proactive.queue
    STATE = "closed"
    tick(3)
    local closed = #ASKED .. "/" .. #ns.Proactive.queue
    STATE = "ready"
    ns.Proactive:Enqueue("level", "level:14", {})
    NOW = NOW + 700
    tick(1)
    RESULT = table.concat({ waiting, closed, #ASKED .. "/" .. #ns.Proactive.queue }, "|")
  `);
  assert.equal(out, '0/1|0/0|0/0');
});

test('/ai proactive reports, and on/off is the same switch as the options page', () => {
  const out = send(`
    ns.db.proactive = nil
    local none = ns.Proactive:Command("")
    ns.db.proactive = ns.Proactive.Sanitize({ enabled = true, zone = false })
    ns.Proactive:Enqueue("level", "level:12", {})
    local on = ns.Proactive:Command("")
    local off = ns.Proactive:Command("off")
    local after = ns.Proactive:Command("") .. "/" .. #ns.Proactive.queue .. "/" .. tostring(ns.db.proactive.enabled)
    ns.Proactive:Enqueue("level", "level:14", {})
    local blocked = #ns.Proactive.queue
    -- Ticking the switch in the options page undoes /ai proactive off.
    ns.db.proactive.enabled = true
    local ticked = tostring(ns.Proactive:Enabled("level"))
    ns.Proactive:Command("off")
    local back = ns.Proactive:Command("on") .. "/" .. tostring(ns.db.proactive.enabled)
    -- A player who typed /ai proactive off in 1.13.0 keeps them off, and the
    -- options' switch shows it (so ticking it turns them on again).
    ns.db.proactive.enabled = true
    ns.db.proactiveOff = true
    ns.Proactive:EnsureSettings()
    local migrated = tostring(ns.db.proactive.enabled) .. "/" .. tostring(ns.db.proactiveOff)
    RESULT = table.concat({ none, on, off, after, blocked, ticked, back, migrated }, "|")
  `);
  const [none, on, off, after, blocked, ticked, back, migrated] = out.split('|');
  assert.match(none, /Options → AddOns → Forever AI Companion/);
  assert.match(on, /on\. Waiting to be sent: 1\. Moments: level, dungeon, profession, talents\./);
  assert.match(off, /^Proactive tips are off\. \/ai proactive on/);
  assert.match(after, /: off\..*\/0\/false$/);
  assert.equal(blocked, '0');
  assert.equal(ticked, 'true');
  assert.match(back, /^Proactive tips are on\..*\/true$/);
  assert.equal(migrated, 'false/nil');
});

test('a tip\'s new chat never pushes out the chat the player has open', () => {
  const out = runLua(`
    ns.db = { chats = {} }
    for i = 1, ns.Chats.MAX_CHATS do
      ns.db.chats[i] = { id = "c" .. i, title = "c" .. i, created = i, updated = i, messages = { { id = "m" .. i, status = "done" } } }
    end
    ns.db.currentChat = "c1"                  -- the oldest one, open in the window
    ns.Chats:NewProactive("We've hit level 12.")
    local open = ns.Chats:Get("c1") and "kept" or "dropped"
    RESULT = open .. "|" .. #ns.db.chats .. "|" .. (ns.Chats:Get("c2") and "c2" or "-")
  `, {}, ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Chats.lua'],
  'GetLocale = function() return "enUS" end; time = os.time; UnitName = function() return "Sharp" end; GetRealmName = function() return "Forever" end');
  assert.equal(out, 'kept|60|-', 'the open chat stays; the next oldest one goes');
});

test('the inbox settings are checked before the addon keeps them', () => {
  const out = lua(`
    ns.Proactive:SetSettings({ enabled = true, level = false, cooldownMin = 500, levelEvery = 3, zone = "x" })
    local s = ns.db.proactive
    ns.Proactive:SetSettings("garbage")
    RESULT = table.concat({ tostring(s.enabled), tostring(s.level), tostring(s.zone), s.cooldownMin, s.levelEvery, tostring(ns.db.proactive == s) }, "|")
  `);
  assert.equal(out, 'true|false|true|60|2|true');
});

// Track 9: Field Notes over any uplink, send-time checks, session pause, abort and retry budget.

test('Field Notes are opt-in: off by default, and a saved "on" stays on', () => {
  const out = lua(`
    ns.db = {}
    local a = tostring(ns.Proactive:EnsureSettings().enabled)
    ns.db = { proactive = { enabled = true, zone = false } }
    ns.Proactive:EnsureSettings()
    local b = tostring(ns.db.proactive.enabled) .. tostring(ns.db.proactive.zone)
    ns.db = { proactive = {} }
    ns.Proactive:EnsureSettings()
    RESULT = table.concat({ a, b, tostring(ns.db.proactive.enabled), tostring(ns.Proactive.Sanitize({}).enabled), tostring(ns.db.ambientSync and ns.db.ambientSync.enabled) }, "|")
  `);
  assert.equal(out, 'false|truefalse|false|false|true');
});

test('a tip goes out with an empty question and the structured fields of its moment', () => {
  const out = send(`
    local out = {}
    local function go(label)
      NOW = NOW + 300
      tick(1)
      local c = CALLS[#CALLS]
      out[#out + 1] = label .. "=" .. (c and (c.wire .. "/" .. tostring(c.question == "") .. "/" .. tostring(c.opts.milestone)) or "none")
      if c then ns.Proactive:OnTipResult("id" .. #CALLS, c.key, "acked") end
    end
    ns.Proactive:OnLevelUp(12)
    go("level")
    ns.Proactive:CheckZone()
    go("zone")
    IsInInstance = function() return true, "party" end
    GetInstanceInfo = function() return "The Deadmines" end
    ns.Proactive:CheckInstance()
    go("dungeon")
    IsInInstance = function() return false end
    POINTS = 1
    GetUnspentTalentPoints = function() return POINTS end
    ns.Proactive:OnPointsChanged(1)
    go("talents")
    SKILLS = { { "Mining", false, 80 } }
    ns.Proactive:ScanSkills()
    SKILLS[1][3] = 150
    ns.Proactive:ScanSkills()
    go("profession")
    SKILLS[2] = { "Herrería", false, 1 }
    ns.Proactive:ScanSkills()
    go("new")
    RESULT = table.concat(out, "|")
  `);
  assert.deepEqual(out.split('|'), [
    'level=key=level:12,kind=level,level=12/true/Reached Level 12',
    'zone=key=zone:Westfall,kind=zone,level=12,zone=Westfall/true/Entered Westfall',
    'dungeon=instance=The Deadmines,key=dungeon:The Deadmines,kind=dungeon,level=12/true/Entered The Deadmines',
    'talents=key=talents:12,kind=talents,level=12,points=1/true/1 Unspent Talent Point',
    'profession=key=profession:Mining:150,kind=profession,level=12,rank=150,skill=Mining/true/Mining Reached 150',
    'new=isNew=true,key=profession:Herrería:new,kind=profession,level=12,rank=1,skill=Herrería/true/Learned Herrería',
  ]);
});

test('a tip that went stale is dropped right before it would be sent, and is not marked as seen', () => {
  const cases = {
    'talents spent meanwhile': `
      POINTS = 1; GetUnspentTalentPoints = function() return POINTS end
      ns.Proactive:OnPointsChanged(1)
      POINTS = 0`,
    'a pile that shrank below the rule': `
      POINTS = 3; GetUnspentTalentPoints = function() return POINTS end
      ns.db.char = { proactive = { seen = {}, talentsAsked = true } }
      ns.Proactive:OnPointsChanged(1)
      POINTS = 2`,
    'left the zone': `
      ns.Proactive:CheckZone()
      ZONE = "Duskwood"`,
    'left the dungeon': `
      IsInInstance = function() return true, "party" end
      GetInstanceInfo = function() return "The Deadmines" end
      ns.Proactive:CheckInstance()
      IsInInstance = function() return false end`,
    'another dungeon': `
      IsInInstance = function() return true, "party" end
      GetInstanceInfo = function() return "The Deadmines" end
      ns.Proactive:CheckInstance()
      GetInstanceInfo = function() return "Wailing Caverns" end`,
  };
  for (const [name, change] of Object.entries(cases)) {
    const out = send(`
      ${change}
      tick(4)
      local keys = {}
      for k in pairs(ns.db.char.proactive.seen) do keys[#keys + 1] = k end
      RESULT = #ASKED .. "/" .. #ns.Proactive.queue .. "/" .. #keys
    `);
    assert.equal(out, '0/0/0', name);
  }
  const still = send(`
    POINTS = 3; GetUnspentTalentPoints = function() return POINTS end
    ns.db.char = { proactive = { seen = {}, talentsAsked = true } }
    ns.Proactive:OnPointsChanged(1)
    tick(2)
    RESULT = #ASKED .. "/" .. CALLS[1].wire
  `);
  assert.equal(still, '1/key=talents:12,kind=talents,level=12,points=3', 'a pile that still holds goes out, with the points it has now');
});

test('the session pause holds tips (and aborts a cast), is not saved and shows in the status', () => {
  const out = send(`
    ns.Proactive:Enqueue("level", "level:12", { level = 12 })
    local before = tostring(ns.Proactive:Paused())
    local said = ns.Proactive:Command("pause")
    tick(6)
    local held = #ASKED .. "/" .. tostring(ns.Proactive:Paused())
    local status = ns.Proactive:Command("")
    local saved = {}
    for k in pairs(ns.db.proactive) do saved[#saved + 1] = k end
    table.sort(saved)
    local resumed = ns.Proactive:Command("resume")
    tick(1)
    RESULT = table.concat({ before, said, held, status, table.concat(saved, ","), resumed, tostring(ns.Proactive:Paused()), #ASKED, ABORTS[1] }, "|")
  `);
  const [before, said, held, status, saved, resumed, after, asked, aborted] = out.split('|');
  assert.equal(before, 'false');
  assert.match(said, /paused/i);
  assert.equal(held, '0/true');
  assert.match(status, /paused/i);
  assert.equal(saved, 'cooldownMin,dungeon,enabled,level,levelEvery,profession,talents,zone', 'nothing about the pause is saved');
  assert.match(resumed, /resumed/i);
  assert.equal(after, 'false');
  assert.equal(asked, '1');
  assert.equal(aborted, 'paused');
});

test('Quiet and VisualQuiet: every gate, and no voice needed', () => {
  const out = send(`
    local out = {}
    local function row(name, set)
      if set then set(true) end
      out[#out + 1] = name .. "=" .. (ns.Proactive:Quiet() and 1 or 0) .. "/" .. (ns.Proactive:VisualQuiet() and 1 or 0)
      if set then set(false) end
    end
    row("base")
    row("altz", function(on) UI_SHOWN = not on end)
    row("cinematic", function(on) CINEMATIC = on end)
    row("movie", function(on) MOVIE = on end)
    row("afk", function(on) AFK = on end)
    row("move", function(on) MOVE = on end)
    row("combat", function(on) InCombatLockdown = function() return on end end)
    row("aggro", function(on) UnitAffectingCombat = function() return on end end)
    row("loading", function(on) ns.Proactive.loading = on end)
    row("dead", function(on) UnitIsDeadOrGhost = function() return on end end)
    row("taxi", function(on) UnitOnTaxi = function() return on end end)
    row("building", function(on) ns.Uplink.preparing = on end)
    row("sending", function(on) ns.Uplink.busy = on end)
    row("pending", function(on) ns.Core.HasPending = function() return on end end)
    RESULT = table.concat(out, ",")
  `);
  assert.equal(out, [
    'base=1/1', 'altz=0/0', 'cinematic=0/0', 'movie=0/0', 'afk=0/0', 'move=0/0', 'combat=0/0', 'aggro=0/0', 'loading=0/0',
    'dead=0/1', 'taxi=0/1', 'building=0/1', 'sending=0/1', 'pending=0/1',
  ].join(','));
});

test('Init wires the uplink quiet check and aborts a background cast on every interruption', () => {
  const out = send(`
    ns.Proactive:Init()
    ns.Proactive.readyAt = 0
    local calm = tostring(QUIET_CHECK())          -- true would mean "give up"
    AFK = true
    local afk = tostring(QUIET_CHECK())
    AFK = false
    fire("PLAYER_REGEN_DISABLED")
    fire("PLAYER_LEAVING_WORLD")
    UI_HOOKS.OnHide()
    MOVE_CB(true)
    MOVE_CB(false)
    RESULT = calm .. "|" .. afk .. "|" .. table.concat(ABORTS, ",")
  `);
  assert.equal(out, 'false|true|combat,loading,hidden,movemode');
});

test('an aborted or skipped tip is requeued with its first enqueue time and without burning the retry', () => {
  const out = send(`
    ns.Proactive:Enqueue("level", "level:12", { level = 12 })
    local r = {}
    tick(1)                                        -- sent (id1)
    ns.Proactive:OnTipResult("id1", "level:12", "skipped")
    r[#r + 1] = queued() .. "@" .. ns.Proactive.queue[1].at .. "/" .. tostring(ns.db.char.proactive.seen["level:12"])
    tick(1)
    r[#r + 1] = #ASKED                             -- a skipped tip waits a few seconds
    tick(2)
    r[#r + 1] = #ASKED                             -- id2
    ns.Proactive:OnTipResult("id2", "level:12", "aborted")
    tick(1)
    r[#r + 1] = #ASKED                             -- id3: no wait after an abort
    ns.Proactive:OnTipResult("id3", "level:12", "failed")      -- first real failure
    NOW = NOW + 16; tick(1)
    r[#r + 1] = #ASKED                             -- id4: the one retry
    ns.Proactive:OnTipResult("id4", "level:12", "failed")
    NOW = NOW + 60; tick(5)
    r[#r + 1] = #ASKED .. "/" .. #ns.Proactive.queue .. "/" .. tostring(ns.db.char.proactive.seen["level:12"])
    RESULT = table.concat(r, "|")
  `);
  assert.equal(out, 'level:12@1000/nil|1|2|3|4|4/0/nil');
});

test('seen is committed only by an ack; a failure retries once after 15 s, then is given up for the session, silently', () => {
  const out = send(`
    local r = {}
    ns.Proactive:Enqueue("level", "level:12", { level = 12 })
    tick(1)                                        -- id1
    r[#r + 1] = tostring(ns.db.char.proactive.seen["level:12"])
    ns.Proactive:OnTipResult("id1", "level:12", "failed")
    r[#r + 1] = queued() .. "/" .. tostring(ns.db.char.proactive.seen["level:12"])
    tick(3)                                        -- 6 s: too early
    r[#r + 1] = #ASKED
    NOW = NOW + 10; tick(1)                        -- past 15 s: cooldown does not hold a retry back
    r[#r + 1] = #ASKED
    ns.Proactive:OnTipResult("id2", "level:12", "failed")
    r[#r + 1] = queued() .. "/" .. tostring(ns.db.char.proactive.seen["level:12"])
    NOW = NOW + 400; tick(5)
    r[#r + 1] = #ASKED
    -- a late or unknown result is ignored
    ns.Proactive:OnTipResult("id9", "level:12", "acked")
    ns.Proactive:OnTipResult("id2", "level:12", "failed")
    RESULT = table.concat(r, "|")
  `);
  assert.equal(out, 'nil|level:12/nil|1|2|/nil|2');
});

test('a tip that failed twice is given up for this session only: seen stays unset (AC3), and a new session can ask again', () => {
  const out = send(`
    local r = {}
    ns.Proactive:Enqueue("level", "level:12", { level = 12 })
    tick(1)
    ns.Proactive:OnTipResult("id1", "level:12", "failed")
    NOW = NOW + 20; tick(1)
    ns.Proactive:OnTipResult("id2", "level:12", "failed")
    r[#r + 1] = tostring(ns.db.char.proactive.seen["level:12"]) .. "/" .. tostring(ns.Proactive.gaveUp["level:12"])
    -- Not asked again this session, whatever re-enqueues it (the level event, a skill scan...).
    r[#r + 1] = tostring(ns.Proactive:Enqueue("level", "level:12", { level = 12 }))
    NOW = NOW + 400; tick(5)
    r[#r + 1] = #ASKED .. "/" .. queued()
    r[#r + 1] = tostring(ns.Proactive:Enqueue("level", "level:14", { level = 14 }))   -- other moments are unaffected
    -- The give-up marker is never saved.
    local saved = {}
    for k in pairs(ns.db.char.proactive) do saved[#saved + 1] = k end
    table.sort(saved)
    r[#r + 1] = table.concat(saved, ",")
    RESULT = table.concat(r, "|")
  `);
  assert.equal(out, 'nil/true|false|2/|true|seen');
  // A new session (a fresh Proactive over the same saved data: seen is unset) may enqueue it again.
  const again = send(`
    RESULT = tostring(ns.Proactive:Enqueue("level", "level:12", { level = 12 })) .. "/" .. tostring(ns.Proactive.gaveUp["level:12"])
  `);
  assert.equal(again, 'true/nil');
});

test('an ack after a retry commits seen; a tip with no result at all is treated as failed', () => {
  const out = send(`
    local r = {}
    ns.Proactive:Enqueue("level", "level:12", { level = 12 })
    tick(1)
    ns.Proactive:OnTipResult("id1", "level:12", "failed")
    NOW = NOW + 20; tick(1)
    ns.Proactive:OnTipResult("id2", "level:12", "acked")
    r[#r + 1] = queued() .. "/" .. tostring(ns.db.char.proactive.seen["level:12"])
    ns.Proactive:Enqueue("zone", "zone:Westfall", { zone = "Westfall" })
    NOW = NOW + 200; tick(1)                       -- id3, never answered
    local sent = #ASKED
    tick(2)                                        -- still in flight: nothing else goes
    r[#r + 1] = sent .. "/" .. #ASKED
    NOW = NOW + 250; tick(1)                       -- far too long: failed, queued for its retry
    r[#r + 1] = queued()
    RESULT = table.concat(r, "|")
  `);
  assert.equal(out, '/true|3/3|zone:Westfall');
});

test('ZoneLevels agrees with the Forever zone table of the guide (outliers aside)', () => {
  const md = fs.readFileSync(new URL('../knowledge-builtin/wow-forever-topics.md', import.meta.url), 'utf8');
  const section = md.split('### Zone level table (all zones)')[1].split('\n### ')[0];
  const rows = [];
  for (const line of section.split('\n')) {
    const m = line.match(/^ {2}- (?:\*\*)?(.+?)(?:\*\*)? \((?:es: )?[^)]*\) \| (\d+)-(\d+)(?: \(outliers\))? \| (\d+) \|/);
    if (m) rows.push({ name: m[1], whMax: Number(m[3]), wtMin: Number(m[4]) });
  }
  assert.ok(rows.length >= 38, `parsed ${rows.length} zone rows`);
  const OUTLIER_MAX = new Set(['Dun Morogh', 'Dustwallow Marsh', 'Feralas', 'Blasted Lands']);
  const out = runLua(`
    local out = {}
    for _, name in ipairs({ ${rows.map((r) => JSON.stringify(r.name)).join(', ')} }) do
      local min, max = ns.ZoneLevels:Range(name)
      out[#out + 1] = name .. ":" .. tostring(min) .. "-" .. tostring(max)
    end
    RESULT = table.concat(out, "|")
  `, {}, ['core/Locale.lua', 'core/ZoneLevels.lua'], 'GetLocale = function() return "enUS" end').split('|');
  rows.forEach((r, i) => {
    const [name, range] = out[i].split(/:(?=[^:]*$)/);
    const [min, max] = range.split('-').map(Number);
    assert.equal(name, r.name);
    assert.equal(min, r.wtMin, `${r.name}: lowest quest level`);
    if (OUTLIER_MAX.has(r.name)) assert.ok(max <= r.whMax, `${r.name}: top (outlier-cut)`);
    else assert.equal(max, r.whMax, `${r.name}: top of the creature levels`);
  });
});
