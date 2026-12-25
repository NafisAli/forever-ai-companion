// Shared fengari harness for the Track 9 addon tests: the real core/Core.lua,
// transport/Live.lua and transport/Uplink.lua under a WoW mock with a scripted
// collector, the fake Rune Halo renderer and the invisible voice. Used by
// context-sync-addon.test.js and context-sync-seams.test.js.
import { runLua } from './helpers.js';
import { FAKE_RUNEHALO } from './fake-runehalo.js';
import { parseFrame } from '../src/uplink/grid.js';

export const LUA_FILES = [
  'core/Locale.lua', 'core/Json.lua', 'core/Collect.lua', 'transport/Uplink.lua', 'transport/Voice.lua',
  'transport/DownlinkCodec.lua', 'transport/Live.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua',
  'ui/Theme.lua', 'ui/Window.lua', 'core/Core.lua',
];

export const HARNESS = `
  local function noop() end
  local function newRegion(kind, parent)
    local r = { kind = kind, parent = parent, shown = false, scripts = {} }
    return setmetatable(r, { __index = function(t, k)
      if k == "Show" then return function(self) self.shown = true; if self.scripts.OnShow then self.scripts.OnShow(self) end end end
      if k == "Hide" then return function(self) self.shown = false; if self.scripts.OnHide then self.scripts.OnHide(self) end end end
      if k == "IsShown" then return function(self) return self.shown end end
      if k == "SetShown" then return function(self, v) if v then self:Show() else self:Hide() end end end
      if k == "SetText" then return function(self, v) self.textValue = v end end
      if k == "GetText" then return function(self) return self.textValue or "" end end
      if k == "SetScript" then return function(self, name, fn) self.scripts[name] = fn end end
      if k == "Click" then return function(self, btn) if self.scripts.OnClick then self.scripts.OnClick(self, btn or "LeftButton") end end end
      if k == "HookScript" then return function(self, name, fn)
        local prev = self.scripts[name]
        self.scripts[name] = function(...) if prev then prev(...) end fn(...) end
      end end
      if k == "CreateTexture" then return function(self) return newRegion("Texture", self) end end
      if k == "CreateFontString" then return function(self) return newRegion("FontString", self) end end
      if k == "GetStringWidth" or k == "GetUnboundedStringWidth" then return function() return 100 end end
      if k == "GetStringHeight" then return function() return 14 end end
      if k == "GetVerticalScrollRange" then return function() return 0 end end
      if k == "GetWidth" then return function() return 800 end end
      if k == "GetHeight" then return function() return 600 end end
      return noop
    end })
  end
  FRAMES = {}
  CreateFrame = function(kind, name, parent)
    local f = newRegion(kind, parent)
    FRAMES[#FRAMES + 1] = f
    if name then _G[name] = f end
    return f
  end
  CreateFont = function() return newRegion("Font") end
  WorldFrame = newRegion("Frame"); WorldFrame.h = 768
  UIParent = newRegion("Frame"); UIParent.h = 768; UIParent.shown = true
  UISpecialFrames = {}
  tinsert = table.insert
  SlashCmdList = {}
  GetLocale = function() return "enUS" end
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  date = os.date
  print = function(...) PRINTED[#PRINTED + 1] = table.concat({ ... }, " ") end
  PRINTED = {}
  UnitName = function() return "Sharp" end
  GetRealmName = function() return "Forever" end
  UnitFactionGroup = function() return "Alliance" end
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  GetPhysicalScreenSize = function() return 1920, 1080 end
  GetAddOnMetadata = function() return "1.13.1" end
  -- A fake profiler clock: every call costs 0.5 ms, so a 4 ms frame budget is about 8 steps.
  local fakeMs = 0
  debugprofilestop = function() fakeMs = fakeMs + 0.5; return fakeMs end

  NOW = 1000
  EPOCH = 1700000000
  GetTime = function() return NOW end
  time = function() return math.floor(EPOCH) end
  TIMERS = {}
  C_Timer = {
    After = function(delay, fn) TIMERS[#TIMERS + 1] = { at = NOW + delay, delay = delay, fn = fn } end,
    NewTicker = function() end,
  }
  function ADVANCE(dt)
    local target = NOW + dt
    while true do
      local bestIdx, bestAt = nil, nil
      for i, t in ipairs(TIMERS) do
        if t.at <= target + 1e-9 and (not bestAt or t.at < bestAt) then bestIdx, bestAt = i, t.at end
      end
      if not bestIdx then break end
      local job = table.remove(TIMERS, bestIdx)
      local step = math.max(0, job.at - NOW)
      NOW = job.at
      EPOCH = EPOCH + step
      job.fn()
    end
    local rem = math.max(0, target - NOW)
    NOW = target
    EPOCH = EPOCH + rem
  end

  -- The invisible voice: HAS_VOICE toggles whether the game lists it.
  HAS_VOICE = false
  SPOKEN = {}
  C_VoiceChat = {
    GetTtsVoices = function() return HAS_VOICE and { { voiceID = 7, name = "ForeverAICompanionNext" } } or {} end,
    SpeakText = function(_, text) SPOKEN[#SPOKEN + 1] = text; return true end,
  }

  -- Scripted collector: SECTIONS name -> value. The hash is the real Json.Hash of the encoded section.
  SECTIONS = {}
  GATHER_ERROR = nil
  function SECTION(name, value)
    SECTIONS[name] = value
  end
  local function installCollect()
    ns.Collect.Gather = function(_, step)
      step = step or function() end
      for _ = 1, 20 do step() end
      if GATHER_ERROR then error(GATHER_ERROR) end
      local snap, meta = {}, {}
      for k, v in pairs(SECTIONS) do
        snap[k] = v
        local json = ns.Json.Encode(v)
        meta[k] = { value = v, json = json, hash = ns.Json.Hash(json) }
      end
      snap.localTime = "2026-01-01 10:00"
      return snap, meta, {}
    end
  end

  -- Recorders for what the other Track 9 modules would be told.
  TIPRES, SYNCRES, STATUS, SENT = {}, {}, {}, {}
  function RECORDERS()
    ns.Proactive = {
      OnTipResult = function(_, id, key, result) TIPRES[#TIPRES + 1] = id .. ":" .. tostring(key) .. ":" .. result end,
      Command = function(_, rest) COMMANDS_SEEN[#COMMANDS_SEEN + 1] = "proactive:" .. rest; return "proactive reply" end,
    }
    ns.AmbientSync = {
      OnSyncResult = function(_, id, result) SYNCRES[#SYNCRES + 1] = id .. ":" .. result end,
      Command = function(_, rest) COMMANDS_SEEN[#COMMANDS_SEEN + 1] = "ambient:" .. rest; return "ambient reply" end,
    }
    COMMANDS_SEEN = {}
  end

  local function hex(s) return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end)) end
  function SETUP(opts)
    opts = opts or {}
    local ck = ns.CharKey.Current()
    ns.db = { personas = ck and { [ck] = "fizzi" } or {} }
    ns.Chats:Init()
    ns.Core:ResetRestoreSession(ck)
    installCollect()
    if not opts.real then RECORDERS() end -- (real: the genuine ns.Proactive / ns.AmbientSync stay)
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb) cb({ status = "empty" }) end,
      clock = { getTime = function() return NOW end, epoch = function() return EPOCH end, after = function(d, fn) C_Timer.After(d, fn) end },
    })
    ns.Live:Init()
    ns.Live:SetAppState("ready")
    ADVANCE(5)
    ns.Uplink:Init()
    FAKE = INSTALL_FAKE_RUNEHALO(opts.fake)
    HAS_VOICE = opts.voice and true or false
    -- What the companion would read: the frame of every voice send and every Rune Halo cast.
    local voiceSend = ns.Voice.Send
    ns.Voice.Send = function(self, frame, id, step)
      local ok = voiceSend(self, frame, id, step)
      if ok then SENT[#SENT + 1] = { via = "voice", id = id, hex = hex(frame) } end
      return ok
    end
    local prepare = ns.Uplink.Prepare
    ns.Uplink.Prepare = function(self, frame, step, o)
      local ok, err = prepare(self, frame, step, o)
      if ok then SENT[#SENT + 1] = { via = "halo", id = o and o.id, background = o and o.background and true or false, hex = hex(FAKE.Reassemble(FAKE.burst)) } end
      return ok, err
    end
    local setStatus = ns.UI.SetStatus
    ns.UI.SetStatus = function(self, s) STATUS[#STATUS + 1] = s end
    return FAKE
  end

  -- Pumps the preparation coroutine one frame at a time until it is done (or n frames).
  function PUMP(n)
    for i = 1, n or 400 do
      local f = ns.Uplink.driver
      local g = ns.Core.checkDriver
      if f and f.scripts.OnUpdate then
        f.scripts.OnUpdate(f, 0.016)
      elseif g and g.scripts.OnUpdate then
        g.scripts.OnUpdate(g, 0.016)
      else
        return i - 1
      end
    end
    return n or 400
  end
  function CONTROL(payload)
    payload.ts = EPOCH
    return { type = 2, seq = 0, fin = true, messageId = 1, payload = payload }
  end
  function KV(t)
    local keys = {}
    for k in pairs(t) do keys[#keys + 1] = k end
    table.sort(keys)
    local out = {}
    for _, k in ipairs(keys) do out[#out + 1] = k .. "=" .. tostring(t[k]) end
    return table.concat(out, ";")
  end
  function JS(list) return table.concat(list or {}, ",") end
  function FINISH(r)
    local lines = {}
    for i, s in ipairs(SENT) do
      lines[i] = table.concat({ s.via, tostring(s.id), tostring(s.background), s.hex }, "|")
    end
    RESULT = KV(r) .. "\\2" .. table.concat(lines, "\\n") .. "\\2" .. JS(TIPRES, "/") .. "\\2" .. JS(SYNCRES) .. "\\2" .. #STATUS
  end
  -- Entries of the pinned Field Notes chat.
  function TIPS()
    local list = {}
    ns.Chats:EachEntry(function(e, c) if c.fieldNotes then list[#list + 1] = e end end)
    return list
  end
  function MANUALS()
    local list = {}
    ns.Chats:EachEntry(function(e, c) if not c.fieldNotes then list[#list + 1] = e end end)
    return list
  end
  function TIP(key)
    return ns.Core:Ask("", { proactive = { kind = "level", key = key or "level:12", level = 12 } }, nil, nil, { silent = true })
  end
`;

export const PRELUDE = HARNESS + FAKE_RUNEHALO;

export function run(script, files = LUA_FILES, extraPrelude = '') {
  const out = runLua(script, {}, files, PRELUDE + extraPrelude);
  const [kvPart, sentPart, tipPart, syncPart, statusCount] = out.split('\x02');
  const r = {};
  for (const part of kvPart.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) r[part.slice(0, i)] = part.slice(i + 1);
  }
  const sent = sentPart === '' ? [] : sentPart.split('\n').map((line) => {
    const [via, id, background, hex] = line.split('|');
    const payload = parseFrame(Buffer.from(hex, 'hex'));
    return { via, id, background: background === 'true', req: JSON.parse(payload.toString('utf8')) };
  });
  return { r, sent, tips: tipPart ? tipPart.split(',') : [], syncs: syncPart ? syncPart.split(',') : [], statusCalls: Number(statusCount) };
}


export const SECTIONS_LUA = `
  SECTION("character", { name = "Sharp", level = 12 })
  SECTION("gear", { head = "Helm" })
  SECTION("quests", { { title = "Deadmines" } })
  SECTION("bank", { items = 3 })
`;

