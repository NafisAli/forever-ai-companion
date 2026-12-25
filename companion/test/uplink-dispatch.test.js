// #90: the one way a request leaves the addon. Uplink:Dispatch (outcomes, the send
// check, preemption at every stage) driven directly, then Core:SendHello and the
// deleted-chat bookkeeping (inflightForget) on top of it. Core:Ask and Core:Sync have
// their own suites (send, context-sync-addon, context-sync-seams, uplink-burst).
import test from 'node:test';
import assert from 'node:assert/strict';
import { run as runHarness } from './context-sync-harness.js';

const DRIVER = `
  LOG = {}
  -- Dispatches a small request and logs what its owner hears. A callback that runs
  -- inside Dispatch, or before the send let go, is logged as such.
  function SEND(id, opts)
    opts = opts or {}
    local inside = true
    local function log(s) LOG[#LOG + 1] = id .. ":" .. (inside and "INSIDE:" or "") .. s end
    ns.Uplink:Dispatch({
      id = id, background = opts.background, voice = opts.voice,
      build = opts.build or function(step) coroutine.yield(); return ns.Uplink.Frame('{"id":"' .. id .. '"}', step) end,
      onReady = function(info) log("ready/" .. info.channel .. "/" .. tostring(info.burstId ~= nil)) end,
      onOutcome = function(o)
        log(o.result .. (o.reason and "/" .. o.reason or "") .. (o.errCode and "/" .. o.errCode or "") .. (o.crashed and "/crashed" or ""))
        if ns.Uplink.job or ns.Uplink.preparing or FAKE.playing then log("STILL-HELD") end
        if opts.after then opts.after() end
      end,
      onLost = function(reason, errCode) log("lost/" .. tostring(reason) .. "/" .. tostring(errCode)) end,
    })
    inside = false
  end
  -- A renderer that takes a frame per Beat, so a test can stop while one is being built.
  function SLOW_BEATS()
    local build = FAKE.BuildBeat
    FAKE.BuildBeat = function(self, frame, j, step)
      local built = build(self, frame, j, step)
      coroutine.yield()
      return built
    end
  end
  function UNTIL_BUILDING()
    for _ = 1, 200 do
      if ns.Uplink.preparing then return end
      PUMP(1)
    end
    error("no cast was ever built")
  end
  function CAN() return (ns.Uplink:CanSend() and "manual" or "-") .. "/" .. (ns.Uplink:CanSend(true) and "background" or "-") end
  function LOGGED() return table.concat(LOG, ",") end
`;
const lua = (script) => runHarness(script, undefined, DRIVER).r;
const both = [['manual', 'false'], ['background', 'true']];

// --- Outcomes --------------------------------------------------------------------------------

for (const [kind, background] of both) {
  test(`${kind} send: the voice takes it, or its cast plays to the end: "sent" once, never inside Dispatch`, () => {
    const r = lua(`
      SETUP({ voice = true })
      local r = {}
      SEND("v", { voice = true, background = ${background} })
      r.before = LOGGED(); PUMP(); r.voice = LOGGED(); r.channel = ns.Uplink.lastChannel
      LOG = {}
      SEND("h", { background = ${background} })        -- the voice is there, but not for this one
      PUMP(); r.playing = LOGGED()
      r.none = tostring(ns.Uplink.lastUplinkAt == NOW)
      NOW = NOW + 5
      FAKE:Finish(true); r.halo = LOGGED(); r.channel2 = ns.Uplink.lastChannel
      r.at = tostring(ns.Uplink.lastUplinkAt == NOW)
      FINISH(r)
    `);
    assert.equal(r.before, '');
    assert.equal(r.voice, 'v:ready/voice/false,v:sent');
    assert.equal(r.channel, 'voice');
    assert.equal(r.playing, 'h:ready/strip/true', 'the owner knows its burst before anything can be acked');
    assert.equal(r.halo, 'h:ready/strip/true,h:sent');
    assert.equal(r.channel2, 'strip');
    assert.equal(r.at, 'true');
  });

  test(`${kind} send: an ack during its first playback is "confirmed", and is not counted as sent`, () => {
    const r = lua(`
      SETUP({ voice = false })
      local sent = 0
      ns.Live.OnSent = function() sent = sent + 1 end
      SEND("a", { background = ${background} }); PUMP()
      ns.Uplink:Release("a", "ack")
      local r = { log = LOGGED(), can = CAN(), sent = sent, at = tostring(ns.Uplink.lastUplinkAt) }
      FINISH(r)
    `);
    assert.deepEqual(r, { log: 'a:ready/strip/true,a:confirmed/ack', can: 'manual/background', sent: '0', at: 'nil' });
  });

  test(`${kind} send: stopped while collecting, building or playing is "aborted" once, and nothing more is drawn`, () => {
    const r = lua(`
      SETUP({ voice = false }); SLOW_BEATS()
      local r = {}
      local function stop(name, reach)
        LOG = {}
        local plays = #FAKE.plays
        SEND(name, { background = ${background} })
        reach()
        ns.Uplink:Release(name, "cancelled")
        local after = #FAKE.plays
        PUMP()
        r[name] = LOGGED() .. "|" .. CAN() .. "|" .. (after - plays) .. "/" .. (#FAKE.plays - plays)
      end
      stop("fresh", function() end)
      stop("collecting", function() PUMP(1); assert(ns.Uplink.cast == nil) end)
      stop("building", UNTIL_BUILDING)
      stop("playing", PUMP)
      FINISH(r)
    `);
    assert.equal(r.fresh, 'fresh:aborted/cancelled|manual/background|0/0');
    assert.equal(r.collecting, 'collecting:aborted/cancelled|manual/background|0/0');
    assert.equal(r.building, 'building:aborted/cancelled|manual/background|0/0');
    assert.equal(r.playing, 'playing:ready/strip/true,playing:aborted/cancelled|manual/background|1/1');
  });

  test(`${kind} send: a build that errors, says why not, or errors half way through a cast is "failed" once and holds nothing`, () => {
    const r = lua(`
      SETUP({ voice = false })
      local r = {}
      SEND("why", { background = ${background}, build = function() return nil, "too many bytes" end }); PUMP()
      r.why = LOGGED() .. "|" .. CAN(); LOG = {}
      SEND("boom", { background = ${background}, build = function() error("boom", 0) end }); PUMP()
      r.boom = LOGGED() .. "|" .. CAN(); LOG = {}
      FAKE.BuildBeat = function() error("texture", 0) end
      SEND("half", { background = ${background} }); PUMP()
      r.half = LOGGED() .. "|" .. CAN() .. "|" .. tostring(ns.Uplink.cast)
      FINISH(r)
    `);
    assert.equal(r.why, 'why:failed/too many bytes|manual/background');
    assert.equal(r.boom, 'boom:failed/boom/crashed|manual/background');
    assert.equal(r.half, 'half:failed/texture/crashed|manual/background|nil');
  });
}

test('a cast the game cuts short is "aborted": only a manual one gets an error code, and none hears "lost" as well', () => {
  const r = lua(`
    SETUP({ voice = false })
    local r = {}
    SEND("m"); PUMP(); FAKE:Finish(false, "movemode")
    r.manual = LOGGED() .. "|" .. CAN(); LOG = {}
    SEND("b", { background = true }); PUMP(); FAKE:Finish(false, "movemode")
    r.background = LOGGED() .. "|" .. CAN(); LOG = {}
    FAKE.refuse = "hidden"
    SEND("r"); PUMP()
    r.refused = LOGGED() .. "|" .. CAN()
    FINISH(r)
  `);
  assert.equal(r.manual, 'm:ready/strip/true,m:aborted/movemode/unreadable|manual/background');
  assert.equal(r.background, 'b:ready/strip/true,b:aborted/movemode|manual/background');
  assert.equal(r.refused, 'r:ready/strip/true,r:aborted/hidden/unreadable|manual/background');
});

test('losing the burst after "sent" is its own notice, not a second outcome; an ack is no loss', () => {
  const r = lua(`
    SETUP({ voice = false })
    local r = {}
    SEND("b", { background = true }); PUMP(); FAKE:Finish(true)
    ns.Uplink:AbortBackground("preempted")
    r.background = LOGGED(); LOG = {}
    SEND("m"); PUMP(); FAKE:Finish(true)
    ADVANCE(3.1); FAKE:Finish(true); ADVANCE(4.1)      -- the blind replay, then nobody answers
    r.manual = LOGGED(); LOG = {}
    SEND("a", { background = true }); PUMP(); FAKE:Finish(true)
    ns.Uplink:Release("a", "ack")
    r.acked = LOGGED()
    FINISH(r)
  `);
  assert.equal(r.background, 'b:ready/strip/true,b:sent,b:lost/preempted/nil');
  assert.equal(r.manual, 'm:ready/strip/true,m:sent,m:lost/timeout/timeout');
  assert.equal(r.acked, 'a:ready/strip/true,a:sent');
});

test('the owner may send again from inside its outcome', () => {
  const r = lua(`
    SETUP({ voice = false })
    SEND("one", { background = true, after = function() SEND("two", { background = true }) end })
    PUMP(); ns.Uplink:AbortBackground("combat")
    PUMP(); FAKE:Finish(true)
    FINISH({ log = LOGGED() })
  `);
  assert.equal(r.log, 'one:ready/strip/true,one:aborted/combat,two:ready/strip/true,two:sent');
});

// --- The send check and preemption --------------------------------------------------------------

test('CanSend: what each state blocks, for a manual and for a background send', () => {
  const r = lua(`
    SETUP({ voice = false }); SLOW_BEATS()
    local r = { idle = CAN() }
    SEND("m"); r.mCollecting = CAN()
    UNTIL_BUILDING(); r.mBuilding = CAN()
    PUMP(); r.mPlaying = CAN()
    FAKE:Finish(true); r.mHeld = CAN()
    ns.Uplink:Release("m", "ack"); r.mAcked = CAN()
    SEND("b", { background = true }); r.bCollecting = CAN()
    UNTIL_BUILDING(); r.bBuilding = CAN()
    PUMP(); r.bPlaying = CAN()
    FAKE:Finish(true); r.bHeld = CAN()
    ns.Uplink:OnRetransmit({ burstId = ns.Uplink.last.burstId, round = 1, missing = { 0 } }); r.bReplaying = CAN()
    ns.Uplink:Release("b", "ack")
    FAKE.BuildBeat = function(_, frame, j) return { frame = frame, j = j } end
    ns.Uplink:SendCancel("x", nil); r.cancel = CAN()
    FAKE:Finish(true); r.cancelled = CAN()
    FINISH(r)
  `);
  assert.deepEqual(r, {
    idle: 'manual/background',
    mCollecting: '-/-', mBuilding: '-/-', mPlaying: '-/-', mHeld: '-/-', mAcked: 'manual/background',
    bCollecting: '-/-', bBuilding: '-/-', bPlaying: '-/-', bHeld: 'manual/background', bReplaying: 'manual/-',
    cancel: '-/-', cancelled: 'manual/background',
  });
});

test('a second Dispatch over a send under way is refused outright and leaves the first alone', () => {
  const r = lua(`
    SETUP({ voice = false })
    SEND("one")
    local ok = pcall(SEND, "two")
    PUMP(); FAKE:Finish(true)
    FINISH({ ok = tostring(ok), log = LOGGED() })
  `);
  assert.deepEqual(r, { ok: 'false', log: 'one:ready/strip/true,one:sent' });
});

test('AbortBackgroundDrawing leaves a played cast to its ack; AbortBackground does not; neither touches a manual send', () => {
  const r = lua(`
    SETUP({ voice = false })
    local r = {}
    SEND("m")
    r.manual = tostring(ns.Uplink:AbortBackgroundDrawing("x")) .. tostring(ns.Uplink:AbortBackground("x"))
    ns.Uplink:Release("m", "ack"); LOG = {}
    SEND("b", { background = true })
    r.collecting = tostring(ns.Uplink:AbortBackgroundDrawing("x")) .. "|" .. LOGGED(); LOG = {}
    SEND("b2", { background = true }); PUMP(); FAKE:Finish(true); LOG = {}
    r.held = tostring(ns.Uplink:AbortBackgroundDrawing("x")) .. "|" .. LOGGED()
    r.all = tostring(ns.Uplink:AbortBackground("x")) .. "|" .. LOGGED()
    FINISH(r)
  `);
  assert.deepEqual(r, { manual: 'falsefalse', collecting: 'true|b:aborted/x', held: 'false|', all: 'true|b2:lost/x/nil' });
});

test('Stop while a question is still being collected: no cast of it is ever drawn, only the cancel', () => {
  const r = lua(`
    SETUP({ voice = false })
    local id = ns.Core:Ask("never mind")
    PUMP(1)
    local collecting = tostring(ns.Uplink.job ~= nil and ns.Uplink.cast == nil)
    ns.Core:CancelPending(id)
    FAKE:Finish(true); PUMP()
    local e = ns.Chats:FindEntry(id)
    FINISH({ collecting = collecting, plays = #FAKE.plays, status = e.status .. "/" .. tostring(e.cancelling), can = CAN() })
  `);
  assert.deepEqual(r, { collecting: 'true', plays: '1', status: 'pending/true', can: 'manual/background' });
});

test('the voice copy is acked while its Rune Halo copy is being built: the copy is dropped, the question is not failed', () => {
  const r = lua(`
    SETUP({ voice = true }); SLOW_BEATS()
    local id = ns.Core:Ask("still there?"); PUMP()
    ADVANCE(9); ns.Core:HasPending(); ADVANCE(1)       -- unacked for 8 s: it is drawn as well
    UNTIL_BUILDING()
    ns.Core:ApplyControl({ kind = "ack", id = id }); PUMP()
    local e = ns.Chats:FindEntry(id)
    FINISH({ plays = #FAKE.plays, status = e.status, acked = tostring(e.acked), can = CAN() })
  `);
  assert.deepEqual(r, { plays: '0', status: 'pending', acked: 'true', can: 'manual/background' });
});

// --- Core:SendHello ---------------------------------------------------------------------------------

const HELLO = `
  FAILS = 0
  LAST_WAS_SENT = nil
  function FRESH(opts)
    SETUP(opts)
    ns.Live.app = { state = "ready" }
    ns.db.pendingForget = { "c-old" }
    ns.Core:ResetRestoreSession(ns.CharKey.Current())
    ns.Core:CharData().restore = "open"
  end
  function SAY_HELLO(mode)
    HELLO_ID, WHY = ns.Core:SendHello(mode or "check", function(wasSent)
      FAILS = FAILS + 1
      LAST_WAS_SENT = wasSent
    end)
    return HELLO_ID
  end
  function HELLO_STATE()
    return FAILS .. "/" .. tostring(ns.Core.hello ~= nil) .. "/" .. tostring(next(ns.Core.inflightForget) ~= nil)
      .. "/" .. (ns.db.pendingForget and #ns.db.pendingForget or 0)
  end
`;
const hello = (script) => runHarness(script, undefined, DRIVER + HELLO);

test('hello goes by the voice, or else as a background cast, with restore="check" and forget; the ack settles deleted chats and clears Core.hello', () => {
  for (const voice of [true, false]) {
    const { r, sent } = hello(`
      FRESH({ voice = ${voice} })
      SAY_HELLO("check"); PUMP()
      local r = {}
      if not ${voice} then r.early = HELLO_STATE(); FAKE:Finish(true) end
      r.sent = HELLO_STATE()
      r.unacked = tostring(ns.Core:HasUnackedPending())
      r.again = tostring(select(2, ns.Core:SendHello("check")))
      ns.Core:ApplyControl({ kind = "ack", id = HELLO_ID, op = "hello", restore = "none" })
      r.acked = HELLO_STATE()
      r.unackedAfter = tostring(ns.Core:HasUnackedPending())
      FINISH(r)
    `);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].via, voice ? 'voice' : 'halo');
    assert.equal(sent[0].background, !voice);
    assert.equal(sent[0].req.op, 'hello');
    assert.equal(sent[0].req.restore, 'check');
    assert.equal(sent[0].req.dbFresh, undefined);
    assert.deepEqual(sent[0].req.forget, ['c-old']);
    assert.equal(sent[0].req.context, undefined, 'no character context');
    if (!voice) assert.equal(r.early, '0/true/true/1', 'tracked in Core.hello while playing');
    assert.equal(r.sent, '0/true/true/1', 'waiting for the ack');
    assert.equal(r.unacked, 'true', 'HasUnackedPending stays true so Live keeps reading Slots');
    assert.equal(r.again, 'in-flight');
    assert.equal(r.acked, '0/false/false/0');
    assert.equal(r.unackedAfter, 'false');
  }
});

test('hello preempted at any stage calls onFail(false) once and keeps the deleted chats for the next request', () => {
  const reach = { fresh: '', building: 'UNTIL_BUILDING()', playing: 'PUMP()' };
  const abort = {
    combat: 'ns.Uplink:AbortBackgroundDrawing("combat")',
    ask: 'ns.Core:Ask("a real question"); ns.Uplink:Release(nil, "cancelled")',
  };
  for (const [stage, get] of Object.entries(reach)) {
    for (const [why, fire] of Object.entries(abort)) {
      const { r } = hello(`
        FRESH({ voice = false }); SLOW_BEATS()
        SAY_HELLO("check"); ${get}
        ${fire}
        PUMP()
        FINISH({ state = HELLO_STATE(), wasSent = tostring(LAST_WAS_SENT), can = CAN() })
      `);
      assert.equal(r.state, '1/false/false/1', `${stage}, ${why}`);
      assert.equal(r.wasSent, 'false', `${stage}, ${why}: aborted before send does not count as sent`);
      assert.equal(r.can, 'manual/background', `${stage}, ${why}`);
    }
  }
});

test('hello that turns out not to be quiet, or cannot be prepared, calls onFail(false) once', () => {
  const { r } = hello(`
    FRESH({ voice = false })
    local busy = false
    ns.Uplink:SetQuietCheck(function() return busy end)
    SAY_HELLO("check"); busy = true; PUMP()
    local r = { quiet = HELLO_STATE() .. "/" .. tostring(LAST_WAS_SENT) .. "/" .. #FAKE.plays }
    busy, FAILS, LAST_WAS_SENT = false, 0, nil
    FAKE.BuildBeat = function() error("texture", 0) end
    SAY_HELLO("check"); PUMP()
    r.failed = HELLO_STATE() .. "/" .. tostring(LAST_WAS_SENT)
    FINISH(r)
  `);
  assert.deepEqual(r, { quiet: '1/false/false/1/false/0', failed: '1/false/false/1/false' });
});

test('hello acked while it is still being drawn is a success: no onFail, deleted chats settled', () => {
  const { r } = hello(`
    FRESH({ voice = false })
    SAY_HELLO("check"); PUMP()
    local playing = tostring(FAKE.playing)
    ns.Core:ApplyControl({ kind = "ack", id = HELLO_ID, op = "hello", restore = "none" })
    FINISH({ playing = playing, state = HELLO_STATE() })
  `);
  assert.deepEqual(r, { playing: 'true', state: '0/false/false/0' });
});

test('hello is refused as "busy" over another send or an unacked one, and as "quiet" when nothing may be drawn', () => {
  const { r } = hello(`
    FRESH({ voice = false })
    local r = {}
    SEND("m"); SAY_HELLO("check"); r.sending = tostring(HELLO_ID) .. "/" .. WHY
    ns.Uplink:Release("m", "ack")
    SEND("b", { background = true }); PUMP(); FAKE:Finish(true)
    SAY_HELLO("check"); r.unacked = tostring(HELLO_ID) .. "/" .. WHY
    ns.Uplink:Release("b", "ack")
    ns.Uplink:SetQuietCheck(function() return true end)
    SAY_HELLO("check"); r.quiet = tostring(HELLO_ID) .. "/" .. WHY
    r.state = HELLO_STATE()
    FINISH(r)
  `);
  assert.deepEqual(r, { sending: 'nil/busy', unacked: 'nil/busy', quiet: 'nil/quiet', state: '0/false/false/1' });
});

test('login retries an open restore hello that combat interrupted while it was being prepared without costing a try', () => {
  const { r, sent } = hello(`
    FRESH({ voice = false })
    ns.Core:OnCharacterKey(ns.CharKey.Current())
    ADVANCE(0.1)
    local first = tostring(ns.Uplink.job ~= nil)
    ns.Uplink:AbortBackgroundDrawing("combat")
    local triesAfterAbort = ns.Core.restore.tries
    ADVANCE(6.1); PUMP(); FAKE:Finish(true)
    FINISH({ first = first, triesAfterAbort = triesAfterAbort, inFlight = tostring(ns.Core.hello ~= nil) })
  `);
  assert.deepEqual(r, { first: 'true', triesAfterAbort: '0', inFlight: 'true' });
  assert.deepEqual(sent.map((s) => s.req.op), ['hello']);
});

// --- inflightForget -----------------------------------------------------------------------------------

test('deleted chats: a dropped background burst gives its record up, a question given up waiting keeps it for a late answer', () => {
  const { r } = hello(`
    FRESH({ voice = false })
    ns.Core:CharData().restore = "done"
    local function state(id) return tostring(ns.Core.inflightForget[id] ~= nil) .. "/" .. (ns.db.pendingForget and #ns.db.pendingForget or 0) end
    local r = {}
    local s = ns.Core:Sync("x"); PUMP(); FAKE:Finish(true)
    r.syncSent = state(s)
    ns.Uplink:AbortBackground("combat")
    r.syncLost = state(s)
    local q = ns.Core:Ask("hello?"); PUMP(); FAKE:Finish(true)
    ADVANCE(3.1); FAKE:Finish(true); ADVANCE(4.1)
    r.askLost = ns.Chats:FindEntry(q).status .. "/" .. state(q)
    ns.Core:ApplyReply({ id = q, ok = true, text = "Here." })
    r.answered = ns.Chats:FindEntry(q).status .. "/" .. state(q)
    FINISH(r)
  `);
  assert.deepEqual(r, { syncSent: 'true/1', syncLost: 'false/1', askLost: 'error/true/1', answered: 'done/false/0' });
});
