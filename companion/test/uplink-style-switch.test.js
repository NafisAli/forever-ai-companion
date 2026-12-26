// The Uplink Style follows the Persona (#144): the next cast has the new one, a cast that has
// begun keeps the old one to its last resent Beat, the place on screen stays, and getting a
// new style ready never costs a long frame. Proven with a style that exists only in the tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_NAME } from '../src/config.js';
import { parseFrame } from '../src/uplink/grid.js';
import { decodeRuneHalo, parseBeat, registerUplinkStyle } from '../src/uplink/rune-halo.js';
import TEST_BEACON from './fixtures/uplink/test_beacon.js';
import { addon } from './halo-addon.js';
import { DAYLIGHT_MOCK, LuaSession, RUNE_HALO_FILES, TEST_STYLE_FILE, compositeRects, parseRects, tocFiles, wowMock } from './rune-halo-harness.js';

registerUplinkStyle(TEST_BEACON);

const QUESTION = `Where is ${Array.from({ length: 420 }, (_, i) => ((i * 7919) % 99991).toString(36)).join(' ')}?`;

// The whole addon, with the test style where the .toc has the real ones. Fizzi casts the Rune
// Halo and Rizzik the test style.
const GIVE_RIZZIK = `
  for _, p in pairs(ns.Personas.list) do p.uplinkStyle = p.id == "rizzik" and "test_beacon" or "titan_halo" end
  RESULT = "ok"`;
const PLACE = `
  function PLACE() local o = ns.RuneHalo.playing.opts; return o.kx .. "," .. o.ky end`;
function game(files = tocFiles().flatMap((f) => (f === 'transport/RuneHalo.lua' ? [f, TEST_STYLE_FILE] : [f]))) {
  const a = addon(PLACE, files);
  a.run(GIVE_RIZZIK);
  return a;
}
const choose = (a, id) => a.run(`ns.Personas:Set("${id}"); RESULT = "ok"`);
const styleOf = (hold) => decodeRuneHalo(hold.img).header.style;
const cancel = (a, id) => { a.run(`ns.Core:CancelPending(${JSON.stringify(id)}); RESULT = "ok"`); assert.equal(a.waitPlay(1), true, 'the cancel is cast'); return a.capture(); };
function questionIn(holds) {
  const chunks = holds.map((h) => parseBeat(parseFrame(decodeRuneHalo(h.img).bytes)).chunk);
  return JSON.parse(parseFrame(Buffer.concat(chunks)).toString('utf8')).question;
}

test('switching the Persona changes the shape of the next cast, back and forth, without a /reload', () => {
  const a = game();
  for (const [persona, style] of [['fizzi', 'titan_halo'], ['rizzik', 'test_beacon'], ['fizzi', 'titan_halo']]) {
    choose(a, persona);
    const id = a.ask(QUESTION);
    const holds = a.capture();
    assert.ok(holds.length >= 2, `${holds.length} Beats`);
    assert.deepEqual(holds.map(styleOf), holds.map(() => style));
    assert.equal(questionIn(holds), QUESTION);
    assert.deepEqual(cancel(a, id).map(styleOf), [style]);
  }
});

test('picking a Persona changes an open Move Mode preview and starts building its style', () => {
  const a = game();
  a.run('ns.RuneHalo:SetMoveMode(true); RUN_FOR(1); RESULT = "ok"');
  const shown = () => a.run('RESULT = ns.RuneHalo.rig.style.id .. "," .. tostring(ns.RuneHalo.root:IsShown())');
  assert.equal(shown(), 'titan_halo,true');
  choose(a, 'rizzik');
  a.run('RUN_FOR(1); RESULT = "ok"');
  assert.equal(shown(), 'test_beacon,true');
  a.run('ns.RuneHalo:SetMoveMode(false); RESULT = "ok"');
  const b = game();
  b.run('RUN_FOR(5); RESULT = "ok"'); // the login warm-up
  choose(b, 'rizzik');
  b.run('RUN_FOR(3); RESULT = "ok"');
  assert.equal(b.run('local r = ns.RuneHalo.rigs.test_beacon; RESULT = tostring(r and r.built and r.laidOut == #r.layout)'), 'true');
});

for (const [from, to, style, next] of [['fizzi', 'rizzik', 'titan_halo', 'test_beacon'], ['rizzik', 'fizzi', 'test_beacon', 'titan_halo']]) {
  test(`a switch in the middle of a ${style} cast loses no Beat: the rest and every resend keep the style, the colours and the place`, () => {
    const a = game();
    choose(a, from);
    // Near a corner the two styles do not even stand in the same place.
    a.run('ns.db.moverX, ns.db.moverY = 0.95, 0.95; RESULT = "ok"');
    const id = a.ask(QUESTION);
    const { burstId, beats } = a.last();
    assert.ok(Number(beats) >= 3, `needs >= 3 Beats, got ${beats}`);
    const holds = a.capture(0);
    const place = a.run('RESULT = PLACE()');
    choose(a, to);
    holds.push(...a.capture().filter((h) => h.j > 0));
    assert.deepEqual(holds.map((h) => [h.j, styleOf(h)]), Array.from({ length: Number(beats) }, (_, j) => [j, style]));
    assert.equal(questionIn(holds), QUESTION);

    // The companion asks for some again, in two rounds, while the new style is being built.
    for (const [round, missing] of [[1, [1, 2]], [2, [2]]]) {
      a.deliver({ kind: 'retransmit', burstId: Number(burstId), round, missing }, 0.1);
      assert.equal(a.waitPlay(2), true, `round ${round} is cast`);
      const again = a.capture(missing.at(-1));
      assert.equal(a.run('RESULT = PLACE()'), place, 'on the same pixel');
      assert.deepEqual(again.map((h) => [h.j, styleOf(h)]), missing.map((j) => [j, style]));
      for (const h of again) {
        const first = decodeRuneHalo(holds[h.j].img), now = decodeRuneHalo(h.img);
        assert.deepEqual(now.bytes, first.bytes, 'the very same Beat');
        const swatch = ({ img, dec }) => [...img.data.subarray(((dec.origin.y + 3) * img.width + dec.origin.x + 3) * 3).subarray(0, 3)];
        assert.deepEqual(swatch({ img: h.img, dec: now }), swatch({ img: holds[h.j].img, dec: first }), 'in the old colours');
      }
      a.capture();
    }
    assert.deepEqual(cancel(a, id).map(styleOf), [next], 'the next cast has the new style');
  });
}

test('a switch while the Beats are still being built does not split the cast between two styles', () => {
  const a = game();
  a.run(`
    local steps = 0
    assert(ns.Uplink:Prepare(ns.Uplink.Frame(ns.Json.Encode({ id = "1", question = ${JSON.stringify(QUESTION)} })), function()
      steps = steps + 1
      if steps == 3 then ns.Personas:Set("rizzik") end
    end, { id = "1", onFail = function() end }))
    assert(ns.RuneHalo:Style().id == "test_beacon")
    ns.Uplink:Reveal()
    RESULT = "ok"`);
  const holds = a.capture();
  assert.deepEqual(holds.map(styleOf), holds.map(() => 'titan_halo'));
  assert.equal(questionIn(holds), QUESTION);
});

// ---- getting ready -------------------------------------------------------------------------

const session = (extra = '', files = [...RUNE_HALO_FILES, TEST_STYLE_FILE]) => new LuaSession(files, `${wowMock()}
  ${extra}
  local function counted(fn) DRAW_CALLS = 0; fn(); return DRAW_CALLS end
  function WARM()
    local out = {}
    ns.RuneHalo:Warmup()
    while ns.RuneHalo.warming do out[#out + 1] = counted(function() TICK(1 / 60) end) end
    return table.concat(out, ",")
  end
  -- Plays n Beats and returns "phase:drawing calls" per rendered frame.
  function CAST(n, dt, each)
    local list, done, out = {}, nil, {}
    for j = 0, n - 1 do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      local calls = counted(function() TICK(dt) end)
      local p = ns.RuneHalo.playing
      out[#out + 1] = (p and (p.ready and p.phase or "wait") or "done") .. ":" .. calls
      if each then each(p) end
    end
    assert(done == true)
    return table.concat(out, ",")
  end`);
const frames = (out) => out.split(',').map((f) => { const [phase, calls] = f.split(':'); return { phase, calls: Number(calls) }; });

test('a style of 3,000 cells stays within 600 drawing calls per frame, and nothing moves during a cast but the Capstone, once', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "test_beacon")');
  s.run('WARM()');
  for (const cellPx of [2, 4]) {
    s.run(`ns.RuneHalo:SetSize(${cellPx}); while ns.RuneHalo.warming do TICK(1 / 60) end; LAYOUT_CALLS = {}`);
    const cast = frames(s.run('RESULT = CAST(6, 1 / 60)'));
    assert.ok(cast.every((f) => f.phase !== 'wait'), 'warmed up: it starts at once');
    const peak = cast.reduce((a, b) => (b.calls > a.calls ? b : a));
    assert.ok(peak.calls <= 600, `${peak.calls} drawing calls in one frame of ${peak.phase}`);
    assert.equal(s.run('RESULT = #LAYOUT_CALLS .. "," .. tostring(LAYOUT_CALLS[1] == ns.RuneHalo.rig.cap)'), '1,true');
  }
});

test('the first cast right after a switch does not hitch: the style is built in small pieces before `pre`', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM(); SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()');
  const cast = frames(s.run('RESULT = CAST(2, 1 / 60)'));
  const waited = cast.filter((f) => f.phase === 'wait').length;
  assert.ok(waited > 0 && waited <= 40, `${waited} frames of waiting`);
  assert.ok(cast.slice(0, waited).every((f) => f.phase === 'wait'), 'all of them before `pre`');
  assert.ok(Math.max(...cast.map((f) => f.calls)) <= 600, `at most ${Math.max(...cast.map((f) => f.calls))} drawing calls in a frame`);
  // `pre` still has its full length after the wait.
  assert.ok(cast.filter((f) => f.phase === 'pre').length >= 13, 'pre is as long as ever');
});

test('in the background a new style takes about 240 calls per frame, is built once and then kept', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM()');
  const count = () => Number(s.run('RESULT = TOTAL_HALO_TEXTURES()'));
  const before = count();
  const calls = s.run('SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona(); RESULT = WARM()').split(',').map(Number);
  assert.ok(Math.max(...calls) <= 260, `${Math.max(...calls)} calls in one frame`);
  assert.ok(calls.length <= 120, `${calls.length} frames`);
  const both = count();
  assert.ok(both > before + 3000);
  for (const style of ['titan_halo', 'test_beacon', 'titan_halo']) {
    s.run(`SET_PERSONA("test", "gold", "${style}"); ns.RuneHalo:ApplyPersona()`);
    const cast = frames(s.run('RESULT = CAST(1, 1 / 60)'));
    assert.ok(cast.every((f) => f.phase !== 'wait'), `${style} is still there`);
  }
  assert.equal(count(), both);
});

test('a switch while a cast is playing builds the new style afterwards, not on top of it', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM()');
  const most = s.run(`
    local before, switched, most = TOTAL_HALO_TEXTURES(), false, 0
    CAST(3, 1 / 60, function(p)
      if p and p.phase == "hold" and not switched then
        switched = true
        SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()
      end
      if p then most = math.max(most, TOTAL_HALO_TEXTURES()) end
    end)
    RESULT = most .. "," .. before`).split(',').map(Number);
  assert.equal(most[0], most[1], 'nothing was built during the cast');
  s.run('while ns.RuneHalo.warming do TICK(1 / 60) end');
  assert.ok(frames(s.run('RESULT = CAST(1, 1 / 60)')).every((f) => f.phase !== 'wait'), 'it is ready for the next one');
});

// ---- the Move Mode preview ------------------------------------------------------------------

// Frames of an open preview until it shows `id`: the drawing calls of each, and what was on
// screen before it.
const UNTIL_SHOWN = `
  function UNTIL_SHOWN(id, first)
    local function counted(fn) DRAW_CALLS = 0; fn(); return DRAW_CALLS end
    local calls, seen = { counted(first) }, {}
    while not (ns.RuneHalo.rig and ns.RuneHalo.rig.style.id == id and ns.RuneHalo.root:IsShown()) do
      local r = ns.RuneHalo
      seen[r.root and r.root:IsShown() and r.rig.style.id or "nothing"] = true
      assert(#calls < 200, "never shown")
      calls[#calls + 1] = counted(function() TICK(1 / 60) end)
    end
    local names = {}
    for name in pairs(seen) do names[#names + 1] = name end
    return table.concat(calls, ",") .. ";" .. table.concat(names, ",")
  end`;
const untilShown = (s, id, first) => {
  const [calls, before] = s.run(`RESULT = UNTIL_SHOWN("${id}", function() ${first} end)`).split(';');
  return { calls: calls.split(',').map(Number), before };
};
const PICK_BEACON = 'SET_PERSONA("test", "crimson", "test_beacon"); ns.RuneHalo:ApplyPersona()';

test('switching with the preview open builds the new style in small steps, keeps the old preview until then, and swaps', () => {
  const s = session(UNTIL_SHOWN);
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM(); ns.RuneHalo:SetMoveMode(true)');
  const { calls, before } = untilShown(s, 'test_beacon', PICK_BEACON);
  assert.ok(Math.max(...calls) <= 600, `at most ${Math.max(...calls)} drawing calls in a frame`);
  assert.ok(calls.length > 10 && calls.length <= 60, `${calls.length} frames`);
  assert.equal(before, 'titan_halo', 'the old preview stayed on screen');
  const img = compositeRects(parseRects(s.run('RESULT = DUMP_HALO()')), 1920, 1080);
  assert.equal(decodeRuneHalo(img), null);
  // Both are built now: either way the swap takes no frame at all.
  for (const [id, pick] of [['titan_halo', 'SET_PERSONA("test", "gold", "titan_halo"); ns.RuneHalo:ApplyPersona()'], ['test_beacon', PICK_BEACON]]) {
    assert.equal(untilShown(s, id, pick).calls.length, 1, `${id} at once`);
  }
});

test('opening Move Mode before the warm-up is done shows the preview after a few small steps', () => {
  const s = session(UNTIL_SHOWN);
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:Warmup(); TICK(1 / 60)');
  const { calls, before } = untilShown(s, 'test_beacon', 'ns.RuneHalo:SetMoveMode(true)');
  assert.ok(Math.max(...calls) <= 600, `at most ${Math.max(...calls)} drawing calls in a frame`);
  assert.ok(calls.length <= 60, `${calls.length} frames`);
  assert.equal(before, 'nothing');
});

test('a preview that is closed before the new style is ready shows nothing afterwards', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM(); ns.RuneHalo:SetMoveMode(true)');
  s.run(`SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona(); TICK(1 / 60); ns.RuneHalo:SetMoveMode(false)`);
  s.run('for _ = 1, 100 do TICK(1 / 60) end');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.root:IsShown()) .. "," .. tostring(ns.RuneHalo.previewDriver:GetScript("OnUpdate"))'), 'false,nil');
});

// ---- place and size ------------------------------------------------------------------------

const HANDLE = `
  function BOX(f)
    local x, y = f:GetCenter()
    return table.concat({ math.floor(x * 1000 + 0.5), math.floor(y * 1000 + 0.5), math.floor(f:GetWidth() + 0.5), math.floor(f:GetHeight() + 0.5) }, ",")
  end
  function SHOWN() return ns.RuneHalo.rig.style.id .. "," .. tostring(ns.RuneHalo.root:IsShown()) end`;

test('an open Move Mode preview gets a bigger box at once around the same centre, then the new style, and the saved place and size stay', () => {
  const s = session(HANDLE);
  s.run('ns.db = { moverX = 0.4, moverY = 0.5, runeCellPx = 3 }; SET_PERSONA("test", "gold", "titan_halo"); WARM(); ns.RuneHalo:SetMoveMode(true)');
  const look = () => s.run('RESULT = SHOWN() .. ";" .. BOX(ns.RuneHalo.handle)').split(';');
  const [shown, box] = look();
  assert.equal(shown, 'titan_halo,true');
  s.run('SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()');
  const [, bigger] = look();
  s.run('for _ = 1, 60 do TICK(1 / 60) end');
  assert.equal(look()[0], 'test_beacon,true');
  const [x, y, w, h] = box.split(',').map(Number), [x2, y2, w2, h2] = bigger.split(',').map(Number);
  assert.deepEqual([x2, y2], [x, y]);
  assert.ok(w2 > w && h2 > h, `${w}x${h} -> ${w2}x${h2}`);
  // It looks like the style and still cannot be read as a Beat.
  const img = compositeRects(parseRects(s.run('RESULT = DUMP_HALO()')), 1920, 1080);
  assert.equal(decodeRuneHalo(img), null);
  s.run('ns.RuneHalo:SetMoveMode(false)');
  assert.equal(s.run('RESULT = ns.db.moverX .. "," .. ns.db.moverY .. "," .. ns.db.runeCellPx .. "," .. tostring(ns.RuneHalo.root:IsShown())'), '0.4,0.5,3,false');
});

// The client keeps a box on screen (SetClampedToScreen): near an edge, the bigger box of another
// style has another centre.
const CLAMP = `
  function CLAMP(f)
    local raw = f.GetCenter
    function f:GetCenter()
      local x, y = raw(self)
      if not x then return nil end
      local eff = self:GetEffectiveScale()
      local hw, hh = self:GetWidth() / 2, self:GetHeight() / 2
      return math.max(hw, math.min(PHYS_W / eff - hw, x)), math.max(hh, math.min(PHYS_H / eff - hh, y))
    end
  end
  function DRAG(f, nx, ny)
    local eff = f:GetEffectiveScale()
    f._cx, f._cy = nx * PHYS_W / eff, (1 - ny) * PHYS_H / eff
  end
  function AT() return string.format("%.3f,%.3f", ns.db.moverX, ns.db.moverY) end`;
const SWITCH = 'SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()';

test('a switch to a bigger style cannot change the saved place, however near the edge the dragged handle is', () => {
  const s = session(HANDLE + CLAMP);
  s.run(`
    ns.db = {}; SET_PERSONA("test", "gold", "titan_halo"); WARM(); ns.RuneHalo:SetMoveMode(true)
    local m = ns.RuneHalo.handle
    CLAMP(m)
    m._scripts.OnDragStart(m); DRAG(m, 0.93, 0.88); m._scripts.OnDragStop(m)`);
  const saved = s.run('RESULT = AT()');
  const before = s.run('RESULT = BOX(ns.RuneHalo.handle)');
  s.run(SWITCH);
  assert.notEqual(s.run('RESULT = BOX(ns.RuneHalo.handle)').split(',').slice(0, 2).join(), before.split(',').slice(0, 2).join(), 'the clamp moved the bigger box');
  s.run('ns.RuneHalo:SetMoveMode(false)');
  assert.equal(s.run('RESULT = AT()'), saved);
});

test('nor the place of the DaylightUI mover, dragged before the switch or not at all', () => {
  const s = session(`${DAYLIGHT_MOCK}${HANDLE}${CLAMP}`);
  s.run(`
    ns.db = { moverX = 0.4, moverY = 0.5 }
    SET_PERSONA("test", "gold", "titan_halo"); WARM()
    ns.RuneHalo:InitDaylightMover()
    local a = ns.RuneHalo.duiAnchor
    CLAMP(a); ns.RuneHalo:PlaceCenter(a, 0.93, 0.88)
    DUI.unlockCb(true)`);
  s.run(`${SWITCH}; DUI.unlockCb(false)`);
  assert.equal(s.run('RESULT = AT()'), '0.400,0.500', 'nothing was dragged');

  // Dragged, then switched while still unlocked: the place it was dropped on is what counts.
  s.run(`
    SET_PERSONA("test", "gold", "titan_halo"); ns.RuneHalo:ApplyPersona()
    DUI.unlockCb(true); DRAG(ns.RuneHalo.duiAnchor, 0.92, 0.87)`);
  const dropped = s.run('ns.RuneHalo:StorePos(ns.RuneHalo:ReadNorm(ns.RuneHalo.duiAnchor)); RESULT = AT()');
  s.run('ns.db.moverX, ns.db.moverY = 0.4, 0.5');
  s.run(`${SWITCH}; DUI.unlockCb(false)`);
  assert.equal(s.run('RESULT = AT()'), dropped);
});

test('a handle that was only opened and closed stores nothing, one that was dragged stores where it is', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:SetMoveMode(true)');
  // The client pushes the box back on screen, so its centre isn't the default place any more.
  s.run('local m = ns.RuneHalo.handle; local x, y = m:GetCenter(); m._cx, m._cy = x, y - 40; ns.RuneHalo:SetMoveMode(false)');
  assert.equal(s.run('RESULT = tostring(ns.db.moverX) .. "," .. tostring(ns.db.moverY)'), 'nil,nil');
  s.run(`
    ns.RuneHalo:SetMoveMode(true)
    local m = ns.RuneHalo.handle
    m._scripts.OnDragStart(m)
    m._cx, m._cy = 0.25 * PHYS_W / UI_SCALE, 0.5 * PHYS_H / UI_SCALE
    ns.RuneHalo:SetMoveMode(false)`);
  assert.equal(s.run('RESULT = string.format("%.3f,%.3f", ns.db.moverX, ns.db.moverY)'), '0.250,0.500');
});

test('the DaylightUI mover grows around its centre too, whichever corner it hangs from, and DaylightUI saves that', () => {
  const s = session(`${DAYLIGHT_MOCK}${HANDLE}`);
  s.run(`
    ns.db = { runeCellPx = 2 }
    SET_PERSONA("test", "gold", "titan_halo")
    ns.RuneHalo:InitDaylightMover()`);
  const anchor = () => s.run('RESULT = BOX(ns.RuneHalo.duiAnchor)').split(',').map(Number);
  // From the default CENTER point nothing has to be saved.
  const [x, y, w] = anchor();
  s.run('SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()');
  assert.deepEqual(anchor().slice(0, 2), [x, y]);
  assert.ok(anchor()[2] > w);
  assert.equal(s.run('RESULT = #DUI.saveCalls'), '0');
  s.run('local a = ns.RuneHalo.duiAnchor; a:ClearAllPoints(); a:SetPoint("TOPLEFT", UIParent, "TOPLEFT", 300, -400)');
  const [x2, y2] = anchor();
  s.run('SET_PERSONA("test", "gold", "titan_halo"); ns.RuneHalo:ApplyPersona()');
  assert.deepEqual(anchor(), [x2, y2, w, anchor()[3]]);
  assert.equal(s.run('RESULT = #DUI.saveCalls .. "," .. DUI.saveCalls[1]'), '1,uplink');
  // In unlock mode the preview follows as well.
  s.run('DUI.unlockCb(true); SET_PERSONA("test", "gold", "test_beacon"); ns.RuneHalo:ApplyPersona()');
  s.run('for _ = 1, 60 do TICK(1 / 60) end');
  assert.equal(s.run('RESULT = SHOWN()'), 'test_beacon,true');
});

// ---- after an update, before WoW restarts ----------------------------------------------------

test('after a /reload without a WoW restart the .toc names style files the client has not loaded: the Rune Halo casts, without errors', () => {
  const a = game(tocFiles().filter((f) => !f.startsWith('transport/styles/')));
  choose(a, 'rizzik');
  assert.equal(a.run('RESULT = ns.Personas:Current().uplinkStyle .. "," .. ns.RuneHalo:Style().id'), 'test_beacon,titan_halo');
  a.ask(QUESTION);
  const holds = a.capture();
  assert.deepEqual(holds.map(styleOf), holds.map(() => 'titan_halo'));
  assert.equal(questionIn(holds), QUESTION);
});

test('while the client does not know a style\'s pictures yet, none of them is shown and the cast still decodes', () => {
  const s = session('function GetFileIDFromPath(p) return p:match("assets\\\\glow$") and 1234 or 0 end');
  const holds = s.run(`
    ns.db = {}; SET_PERSONA("test", "gold", "test_beacon")
    local out, shown = {}, {}
    CAST(2, 0.04, function(p)
      if not p then return end
      WALK_HALO_TEXTURES(function(t, f) if t._path and t._shown and IS_VISIBLE(f) then shown[t._path] = true end end)
      if p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = DUMP_HALO() end
    end)
    local paths = {}
    for path in pairs(shown) do paths[#paths + 1] = path end
    RESULT = table.concat(paths, ",") .. "\\n" .. table.concat(out, "\\n")`).split('\n');
  assert.equal(holds.shift(), `Interface\\AddOns\\${ADDON_NAME}\\assets\\glow`);
  assert.deepEqual(holds.map((dump) => decodeRuneHalo(compositeRects(parseRects(dump), 1920, 1080)).header.phase), [0, 1]);
});

test('with its pictures a style shows its own ornaments and the outline and ghost of the pose it is in', () => {
  const s = session();
  const seen = s.run(`
    ns.db = {}; SET_PERSONA("test", "gold", "test_beacon")
    local sheet = ns.RuneHalo:Style().sheet
    local out, last = {}, nil
    CAST(3, 1 / 60, function(p)
      if not (p and p.ready) then return end
      local line, n = {}, 0
      WALK_HALO_TEXTURES(function(t, f)
        local name = t._path and t._shown and IS_VISIBLE(f) and t._path:match("assets\\\\uplink\\\\(.+)$")
        if name == "test_beacon_ring" then line[#line + 1] = "ring" end
        if name == "test_beacon" and t._w > 100 then
          local x, y = t._uv[1] * sheet.w, t._uv[3] * sheet.h
          for i, at in ipairs(sheet.poses) do
            if math.abs(at[1] - x) < 1e-6 and math.abs(at[2] - y) < 1e-6 then line[#line + 1] = t._blend .. (i - 1) end
          end
        end
      end)
      local text = p.phase .. " " .. table.concat(line, " ")
      if text ~= last then out[#out + 1] = text; last = text end
    end)
    RESULT = table.concat(out, "|")`);
  // Beats 0, 1, 2 are poses 2, 0, 3; the ghost of the last Beat lingers for half the gap.
  assert.deepEqual(seen.split('|'), [
    'pre ring BLEND2 ADD2', 'hold ring BLEND2', 'gap ring BLEND2 ADD2', 'gap ring BLEND0 ADD0',
    'hold ring BLEND0', 'gap ring BLEND0 ADD0', 'gap ring BLEND3 ADD3', 'hold ring BLEND3', 'post ring BLEND3 ADD3',
  ]);
});
