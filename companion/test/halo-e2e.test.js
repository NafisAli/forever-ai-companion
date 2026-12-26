// Track 8 (#43), integration: the REAL addon (every file the .toc loads, in order, with
// the real transport/RuneHalo.lua and no fake renderer) running under the WoW mock of
// rune-halo-harness.js, talking through composited pixels to the REAL companion
// `startWatcher` (fake screen reader seam + fake clock) and back through CONTROL
// frames delivered the way the Downlink delivers them.
//
//   Core:Ask -> Collect -> Uplink (Beats, retention) -> RuneHalo (draws, holds)
//     -> composite visible textures -> 24-bit TGA -> screen-reader frame
//     -> decodeGrid -> retransmit -> parseRequest -> ack / retransmit / failed
//     -> Downlink slot -> Live -> Core:ApplyControl / Uplink:OnRetransmit
//
// What no mock can prove (WoW's real frame pacing, real Alt+Z, the capture helper's own
// polling) is listed in the hand-off notes, not asserted here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrame } from '../src/uplink/grid.js';
import {
  beatCells, beatLayout, buildBeatCells, capacityBytes, decodeRuneHalo, parseBeat,
} from '../src/uplink/rune-halo.js';
import { rig } from './halo-rig.js';
import { LuaSession, wowMock } from './rune-halo-harness.js';
import { addon, kv } from './halo-addon.js';

// A question the Beat count cannot compress away: pseudo-random words, a few linked items.
function longQuestion(n = 900) {
  let x = 12345;
  const words = [];
  let len = 0;
  while (len < n) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const w = x.toString(36).slice(0, 4 + (x % 5));
    words.push(w);
    len += w.length + 1;
  }
  return `Where can I find ${words.join(' ')}?`;
}

function companion(t) {
  const asked = [];
  const r = rig(t, { askFn: async (cfg, sys, msgs, req) => { asked.push({ id: req.id, question: req.question }); return { text: `answer ${req.id}`, model: 'test' }; } });
  return { ...r, asked };
}

// -------------------------------------------------------------------- a. happy path

test('a manual Core:Ask needing >= 3 Beats reaches the companion intact through composited pixels, and the ack releases the send lock', async (t) => {
  const a = addon();
  const c = companion(t);
  const question = longQuestion();
  const id = a.ask(question);
  const sent = a.last();
  assert.ok(Number(sent.beats) >= 3, `needs >= 3 Beats, got ${sent.beats}`);

  let st = a.state();
  assert.equal(st.busy, 'true', 'a manual cast holds the send lock from Prepare');
  assert.equal(st.retained, 'true');

  const holds = a.capture();
  assert.equal(holds.length, Number(sent.beats), 'one read hold per Beat');
  assert.deepEqual(holds.map((h) => h.j), holds.map((_, i) => i), 'Beats play in order');
  st = a.state();
  assert.equal(st.playing, 'false');
  assert.equal(st.busy, 'true', 'still locked after playback: nothing has acked yet');
  assert.equal(st.retained, 'true', 'the burst stays retained for a retransmit');

  for (const h of holds) c.feed(h.img);
  await c.settle();
  assert.deepEqual(c.asked, [{ id, question }], 'the companion reassembled the same id and question, once');
  assert.deepEqual(c.controls('retransmit'), []);
  const acks = c.controls('ack');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].id, id);

  // The ack travels over the Downlink path back into Live -> Core -> Uplink.
  a.deliver(acks[0]);
  st = a.state();
  assert.equal(st.busy, 'false', 'CONTROL(ack) releases the send lock');
  assert.equal(st.retained, 'false', 'and the retention');
  assert.equal(st.working, 'false');
  assert.equal(a.run('RESULT = tostring(ns.Chats:FindEntry(' + JSON.stringify(id) + ').acked)'), 'true');
  assert.equal(a.waitPlay(5), false, 'an acked burst is never replayed blind');
});

// -------------------------------------------------------------------- b. dropped Beat

test('a dropped Beat 1 is NACKed with the right burstId; the addon replays only Beat 1 and the request completes', async (t) => {
  const a = addon();
  const c = companion(t);
  const question = longQuestion(1100);
  const id = a.ask(question);
  const { beats, burstId } = a.last();
  assert.ok(Number(beats) >= 3, `needs >= 3 Beats, got ${beats}`);

  const holds = a.capture();
  for (const h of holds) if (h.j !== 1) c.feed(h.img); // the capture helper missed Beat 1
  const retx = c.controls('retransmit');
  assert.deepEqual(retx, [{ kind: 'retransmit', burstId: Number(burstId), round: 1, missing: [1] }]);
  assert.deepEqual(c.asked, [], 'not complete yet');

  // Deliver the NACK; the addon replays exactly the missing Beat.
  a.deliver(retx[0], 0.5);
  assert.equal(a.waitPlay(2), true, 'the addon started a replay');
  const replay = a.capture();
  assert.deepEqual(replay.map((h) => h.j), [1], 'only Beat 1 is drawn again');
  const decoded = decodeRuneHalo(replay[0].img);
  const beat = parseBeat(parseFrame(decoded.bytes));
  assert.equal(beat.index, 1);
  assert.equal(beat.burstId, Number(burstId), 'same burst');
  assert.equal(beat.count, Number(beats));
  assert.equal(decoded.header.phase, beatLayout(1).phase, 'same per-Beat motion as the first time');
  assert.equal(decoded.header.seed, beatLayout(1).seed);

  c.feed(replay[0].img);
  await c.settle();
  assert.deepEqual(c.asked, [{ id, question }]);
  const acks = c.controls('ack');
  assert.equal(acks.length, 1);
  a.deliver(acks[0]);
  const st = a.state();
  assert.equal(st.busy, 'false');
  assert.equal(st.retained, 'false');
  c.advance(60000);
  assert.equal(c.controls('retransmit').length, 1, 'no second round after completion');
  assert.deepEqual(c.controls('failed'), []);
});

// -------------------------------------------------------------------- c. cancel mid-burst

test('Stop mid-burst cancels the partial burst; the companion discards it silently and the addon is free to ask again', async (t) => {
  const a = addon();
  const c = companion(t);
  const id = a.ask(longQuestion(1100));
  const { beats } = a.last();
  assert.ok(Number(beats) >= 3, `needs >= 3 Beats, got ${beats}`);

  // Play until Beat 1 has been held, feeding what the capture helper saw, then press Stop.
  const seen = a.capture(1);
  assert.deepEqual(seen.map((h) => h.j), [0, 1]);
  assert.equal(a.state().playing, 'true', 'the burst is still on screen');
  for (const h of seen) c.feed(h.img);
  await c.settle();
  assert.deepEqual(c.controls('retransmit'), [], 'a partial burst is not NACKed while it is still arriving');

  // Stop: Core releases the burst, then sends the 1-Beat cancel.
  a.run(`ns.Core:CancelPending(${JSON.stringify(id)}); RESULT = "ok"`);
  let st = a.state();
  assert.equal(st.working, 'false', 'Stop must not leave the ask machinery stuck in "working"');
  assert.equal(a.waitPlay(1), true, 'the cancel is drawn');
  const cancel = a.capture();
  assert.equal(cancel.length, 1, 'a cancel is one Beat');
  c.feed(cancel[0].img);
  await c.settle();

  // The companion saw a complete single frame: the partial burst is gone without a word.
  c.advance(60000);
  assert.deepEqual(c.controls('retransmit'), []);
  assert.deepEqual(c.controls('failed'), []);
  assert.deepEqual(c.asked, [], 'the cancelled request never started a turn');

  // The send lock is free again for the next question.
  st = a.state();
  assert.equal(st.playing, 'false');
  assert.equal(st.busy, 'false');
  assert.notEqual(a.ask('Is the lock free?'), '', 'a new ask starts after Stop');
});

// -------------------------------------------------------------------- seams: RuneHalo:Play refusals

test('RuneHalo:Play refusals (empty, movemode, hidden, playing) never call onDone, and the accepted Play calls it once', () => {
  const a = addon();
  const out = kv(a.run(`
    DONE_CALLS = 0
    local function onDone() DONE_CALLS = DONE_CALLS + 1 end
    local built = ns.RuneHalo:BuildBeat("x", 0)
    local r = {}
    local function try(name, list)
      local ok, why = ns.RuneHalo:Play(list, { onDone = onDone })
      r[#r + 1] = name .. "=" .. tostring(ok) .. "/" .. tostring(why)
    end
    try("empty", {})
    ns.RuneHalo:SetMoveMode(true); try("movemode", { built }); ns.RuneHalo:SetMoveMode(false)
    UIParent:Hide(); try("hidden", { built }); UIParent:Show()
    try("accepted", { built })
    try("playing", { built })
    local refused = DONE_CALLS
    RUN_FOR(3)
    RESULT = table.concat(r, ";") .. ";refusedDone=" .. refused .. ";finalDone=" .. DONE_CALLS`));
  assert.deepEqual(out, {
    empty: 'false/empty', movemode: 'false/movemode', hidden: 'false/hidden', accepted: 'true/nil', playing: 'false/playing',
    refusedDone: '0', finalDone: '1',
  });
});

for (const [reason, arm, disarm] of [
  ['movemode', 'ns.RuneHalo:SetMoveMode(true)', 'ns.RuneHalo:SetMoveMode(false)'],
  ['hidden', 'UIParent:Hide()', 'UIParent:Show()'],
]) {
  test(`a manual ask the renderer refuses (${reason}) fails with the unreadable cue at once, frees the lock, and the next ask plays`, () => {
    const a = addon();
    a.run(`${arm}; RESULT = "ok"`);
    a.s.setString('Q', longQuestion(400));
    const id = a.run('RESULT = ASK_AND_WAIT(Q)');
    assert.deepEqual(kv(a.run(`RESULT = ENTRY_STATE(${JSON.stringify(id)})`)), { status: 'error', err: 'unreadable' });
    const st = a.state();
    assert.equal(st.busy, 'false');
    assert.equal(st.retained, 'false');
    assert.equal(st.working, 'false');
    a.run(`${disarm}; RESULT = "ok"`);
    assert.ok(a.ask(longQuestion(400)), 'the next ask plays');
  });
}

test('a renderer that is busy with something else fails the ask without hijacking or stopping the other playback', () => {
  const a = addon();
  a.run(`
    FOREIGN_DONE = 0
    ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("x", 0) }, { onDone = function() FOREIGN_DONE = FOREIGN_DONE + 1 end })
    RESULT = "ok"`);
  a.s.setString('Q', longQuestion(400));
  const id = a.run('RESULT = ASK_AND_WAIT(Q)');
  assert.deepEqual(kv(a.run(`RESULT = ENTRY_STATE(${JSON.stringify(id)})`)), { status: 'error', err: 'unreadable' });
  assert.equal(a.state().busy, 'false', 'no wedge');
  assert.equal(a.run('RESULT = FOREIGN_DONE'), '1', 'the other playback ended on its own, once');
  assert.ok(a.ask(longQuestion(400)), 'and the next ask plays');
});

test('a manual ask preempts a background burst that is on screen: no "playing" refusal, one onAbort', () => {
  const a = addon();
  a.run('ABORTS = {}; RESULT = "ok"');
  a.run(`
    local ok = ns.Uplink:Send(ns.Uplink.Frame('{"id":"bg1","tip":true}'), nil, { id = "bg1", background = true, onAbort = function(why) ABORTS[#ABORTS + 1] = why end })
    assert(ok)
    RUN_FOR(0.3)
    RESULT = "ok"`);
  assert.equal(a.state().playing, 'true', 'the tip is on screen');
  const id = a.ask(longQuestion(400));
  assert.ok(id);
  assert.equal(a.run('RESULT = table.concat(ABORTS, ",")'), 'preempted');
  const st = a.state();
  assert.equal(st.playing, 'true', 'the player\'s own burst is playing');
  assert.equal(a.run('RESULT = tostring(ns.Uplink:ActiveBurst().background)'), 'false');
  assert.equal(a.run(`RESULT = ENTRY_STATE(${JSON.stringify(id)})`), 'status=pending;err=nil');
});

// -------------------------------------------------------------------- Core never sticks on "working"

for (const [what, call] of [
  ['CONTROL(ack)', (id) => `ns.Core:ApplyControl({ kind = "ack", id = ${id} })`],
  ['CONTROL(progress)', (id) => `ns.Core:ApplyControl({ kind = "progress", id = ${id}, pseq = 1, cue = "thinking" })`],
  ['REPLY', (id) => `ns.Core:ApplyReply({ id = ${id}, ok = true, text = "hi" })`],
  ['Stop', (id) => `ns.Core:CancelPending(${id})`],
]) {
  test(`${what} landing while the initial play is on screen clears Core's working flag, and the next ask is accepted`, () => {
    const a = addon();
    const id = a.ask(longQuestion(1100));
    a.capture(0); // mid-burst: Beat 0 has been held, the rest is still to come
    assert.equal(a.state().working, 'true');
    assert.equal(a.state().playing, 'true');
    a.run(`${call(JSON.stringify(id))}; RESULT = "ok"`);
    a.run_for(1.5); // lets a Stop's cancel go out too
    const st = a.state();
    assert.equal(st.working, 'false', 'Core must not stay "working" for good');
    assert.equal(st.busy, 'false');
    assert.notEqual(a.run('RESULT = tostring(ns.Core:Ask("is anybody there?"))'), 'nil', 'a second ask is accepted, not WAIT_PREVIOUS');
  });
}

// -------------------------------------------------------------------- d. geometry parity

// fengari's Lua integers are 32-bit, so the checksums stay well below 2^31 / 37.
const SUM_MOD = 1000003;

// A slot's glyph is (seed + 5i) % 12, so seeds 0..11 reach every glyph run; the phase moves
// the rings and is exhaustive (all 64).
const SEEDS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 63];

test('geometry parity: the Lua titan_halo slots equal the JS twin for every phase and every glyph run', () => {
  const s = new LuaSession(['core/Locale.lua', 'core/Json.lua', 'transport/RuneHalo.lua'], wowMock());
  // One checksum per (phase, seed) over every glyph slot (x, y, glyph) and its stroke cells in read order.
  const out = s.run(`
    local M = ${SUM_MOD}
    local sums = {}
    for phase = 0, 63 do
      for _, seed in ipairs({ ${SEEDS.join(',')} }) do
        local acc = 7
        local function step(v) acc = (acc * 37 + v) % M end
        for _, sl in ipairs(ns.RuneHalo:Style("titan_halo").slots(phase, seed)) do
          step(sl.x + 512); step(sl.y + 512); step(sl.glyph)
          for _, m in ipairs(sl.mask) do step(m[1]); step(m[2]) end
        end
        sums[#sums + 1] = acc
      end
    end
    RESULT = table.concat(sums, ",")`).split(',').map(Number);
  assert.equal(out.length, 64 * SEEDS.length);
  const mismatches = [];
  let n = 0;
  for (let phase = 0; phase < 64; phase++) {
    for (const seed of SEEDS) {
      let acc = 7;
      const step = (v) => { acc = (acc * 37 + v) % SUM_MOD; };
      for (const sl of beatCells({ style: 'titan_halo', phase, seed })) {
        step(sl.x + 512); step(sl.y + 512); step(sl.glyph);
        for (const [mx, my] of sl.mask) { step(mx); step(my); }
      }
      if (acc !== out[n++]) mismatches.push(`${phase}/${seed}`);
    }
  }
  assert.deepEqual(mismatches, [], 'Lua and JS disagree on the cell positions at phase/seed');
});

for (const [depth, bits] of [[4, 2], [8, 3]]) test(`geometry parity: per-Beat Capstone cells, data-bearing stroke symbols and CapacityBytes match the JS twin at ${depth}c`, () => {
  const s = new LuaSession(['core/Locale.lua', 'core/Json.lua', 'transport/RuneHalo.lua'], wowMock());
  // A deterministic frame of the full capacity of each Beat, so every stroke cell is data.
  const lines = s.run(`
    ns.RuneHalo:SetDepth(${depth})
    local out = {}
    for j = 0, 127 do
      local cap = ns.RuneHalo:CapacityBytes(j)
      local bytes = {}
      for i = 1, cap do bytes[i] = string.char((i * 37 + j * 11) % 256) end
      local built = ns.RuneHalo:BuildBeat(table.concat(bytes), j)
      local key = {}
      for _, k in ipairs(built.key) do key[#key + 1] = k[1] .. "," .. k[2] .. "," .. tostring(k[3]) end
      local cells = {}
      for _, sl in ipairs(built.slots) do
        local mask = ns.RuneHalo.GlyphMask(sl.glyph)
        for idx, sym in ipairs(sl.syms) do
          local m = mask[idx]
          cells[#cells + 1] = (sl.x + m[1]) .. "," .. (sl.y + m[2]) .. "," .. sym
        end
      end
      out[#out + 1] = j .. "|" .. cap .. "|" .. table.concat(key, ";") .. "|" .. table.concat(cells, ";")
    end
    RESULT = table.concat(out, "\\n")`).split('\n');
  assert.equal(lines.length, 128);
  for (const line of lines) {
    const [jStr, capStr, keyStr, cellStr] = line.split('|');
    const j = Number(jStr);
    assert.equal(Number(capStr), capacityBytes(j, { depth }), `CapacityBytes(${j})`);
    const bytes = Buffer.alloc(capacityBytes(j, { depth }));
    for (let i = 1; i <= bytes.length; i++) bytes[i - 1] = (i * 37 + j * 11) % 256;
    const js = buildBeatCells(bytes, beatLayout(j, { depth }));
    const jsKey = js.key.map(([c, r, v]) => `${c},${r},${v}`).join(';');
    assert.equal(keyStr, jsKey, `Capstone cells of Beat ${j}`);
    // Every stroke cell is in the same place; the symbols of the data-bearing cells (the first
    // 8 * len / bits) agree; the few filler cells after the frame are not part of the contract.
    const jsCells = js.slots.flatMap((sl) => sl.cells.map(([mx, my, sym]) => [sl.x + mx, sl.y + my, sym]));
    const luaCells = cellStr.split(';').map((c) => c.split(',').map(Number));
    assert.equal(luaCells.length, jsCells.length, `stroke cell count of Beat ${j}`);
    const dataCells = Math.ceil((8 * bytes.length) / bits);
    assert.ok(dataCells <= jsCells.length);
    luaCells.forEach(([x, y, sym], i) => {
      assert.deepEqual([x, y], [jsCells[i][0], jsCells[i][1]], `stroke cell ${i} of Beat ${j}`);
      if (i < dataCells) assert.equal(sym, jsCells[i][2], `data symbol ${i} of Beat ${j}`);
    });
  }
});
