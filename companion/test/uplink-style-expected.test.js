// What each Uplink Style's ticket promises beyond the rules every style keeps (#146 to #152):
// the numbers of its table, the order of its poses, its ornaments, what it costs per frame, a
// Move Mode preview that can't be read and a long message that arrives whole. A style adds one entry to EXPECTED; every check here
// runs for every entry. Geometry, round trips and parity are in the other uplink-style tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UPLINK_STYLES, beatCells, buildCapstoneCells, capacityBytes, decodeRuneHalo, parseBeat, uplinkStyle } from '../src/uplink/rune-halo.js';
import { LuaSession, RUNE_HALO_FILES, compositeRects, parseRects, wowMock } from './rune-halo-harness.js';
import { addon } from './halo-addon.js';
import { PERSONAS } from '../src/context/personas.js';
import { parseFrame } from '../src/uplink/grid.js';

// From the ticket of each style:
//   cells      fewest and most data cells of a Beat
//   poseCells  data cells of each pose, in the same order as `poses`: a Beat's room is its own pose's
//   size       cells wide and high that hold every Beat
//   bytes      frame bytes every Beat has room for, per colour depth
//   capstone   Capstone cells, belt and silhouette
//   poses      one per pose, in the order the prototype shows them from Beat 0 on: a data cell
//              that only this pose has
//   lacks      instead of `poses`, where no pose has a cell of its own: per pose a data cell that
//              only this pose has not
//   pictures   every picture behind the cells of a hold, and how often it is there
//   moving     those of them that change during a cast
const EXPECTED = {
  // #146
  azeroth: {
    cells: [2999, 3000],
    poseCells: [3000, 3000, 3000, 2999],
    size: [113, 113],
    bytes: { 8: 1124, 4: 749 },
    capstone: 95,
    // The sun: upper left, upper right, lower right, lower left.
    poses: [[-41, -45], [51, -45], [51, 47], [-41, 47]],
    // The wide glow, the globe's and the Capstone's; the arc that orbits it and the motes.
    pictures: { glow: 3, azeroth_arc: 1, azeroth_mote: 14 },
    moving: ['azeroth_arc', 'azeroth_mote'],
  },
  // #147
  gnomish_conduits: {
    cells: [1632, 1640],
    poseCells: [1640, 1640, 1632, 1640],
    size: [131, 118],
    bytes: { 8: 612, 4: 408 },
    capstone: 57,
    // One cell of each jumper pair (#128): a Beat steps three times round the four of them.
    poses: [[45, 26], [52, 24], [27, 18], [32, 15]],
    // The wide glow and the Capstone's; the relay core's bezel and the current pulses.
    pictures: { glow: 2, gnomish_conduits_bezel: 1, gnomish_conduits_mote: 24 },
    moving: ['gnomish_conduits_mote'],
  },
  // #148
  royal_hand: {
    cells: [2447, 2457],
    poseCells: [2448, 2451, 2454, 2447, 2457],
    size: [130, 93],
    bytes: { 8: 917, 4: 611 },
    capstone: 71,
    // The lifted card of Beats 0 to 4: the third, first, fourth, second, fifth.
    poses: [[-5, -57], [-60, -23], [29, -55], [-37, -46], [58, -39]],
    // The wide glow and the Capstone's; the motes that glide over the hand.
    pictures: { glow: 2, royal_hand_mote: 3 },
    moving: ['royal_hand_mote'],
  },
  // #149
  moonglaive_star: {
    cells: [2027, 2041],
    poseCells: [2037, 2027, 2031, 2041, 2031, 2033],
    size: [126, 125],
    bytes: { 8: 760, 4: 506 },
    capstone: 75,
    // The leading blade near its tip, 58 cells from (5, 2): 20 degrees further each Beat.
    poses: [[46, 44], [29, 55], [9, 60], [-11, 58], [-29, 49], [-43, 35]],
    // The wide glow and the Capstone's; the three slash arcs on one picture and the star motes.
    pictures: { glow: 2, moonglaive_star_arcs: 1, moonglaive_star_mote: 6 },
    moving: ['moonglaive_star_arcs', 'moonglaive_star_mote'],
  },
  // #150
  skywall_shards: {
    cells: [2544, 2545],
    poseCells: [2545, 2544, 2545, 2545],
    size: [152, 132],
    bytes: { 8: 954, 4: 636 },
    capstone: 71,
    // The top of the wing that has moved in Beats 0 to 3: the inner, middle and outer one out,
    // then the middle one back.
    poses: [[30, -38], [49, -29], [67, -18], [44, -29]],
    // The wide glow and the Capstone's; the two diamond waves and the motes that orbit them.
    pictures: { glow: 2, skywall_shards_wave: 2, skywall_shards_mote: 8 },
    moving: ['skywall_shards_wave', 'skywall_shards_mote'],
  },
  // #151
  crossed_war_axes: {
    cells: [2696, 2890],
    poseCells: [2696, 2890, 2716, 2884],
    size: [133, 132],
    bytes: { 8: 1011, 4: 674 },
    capstone: 83,
    // Beats 0 to 3: each is one winding step of the haft wrapping, which leaves its own gaps.
    lacks: [[16, 25], [-11, 29], [21, 26], [19, 25]],
    // The wide glow and the Capstone's; the two forge rings and the embers that rise.
    pictures: { glow: 2, crossed_war_axes_ring: 2, crossed_war_axes_mote: 12 },
    moving: ['crossed_war_axes_ring', 'crossed_war_axes_mote'],
  },
  // #152
  eldritch_mandala: {
    cells: [2708, 2756],
    poseCells: [2708, 2756, 2708, 2756],
    size: [129, 129],
    bytes: { 8: 1015, 4: 677 },
    capstone: 93,
    // Beats 0 to 3: the hexagram and the core's spokes, 15 degrees further each.
    poses: [[2, -52], [16, -51], [-20, -46], [-7, -51]],
    // The wide glow and the Capstone's; the two rings of arcs and the ash motes.
    pictures: { glow: 2, eldritch_mandala_inner_arcs: 1, eldritch_mandala_outer_arcs: 1, eldritch_mandala_mote: 12 },
    moving: ['eldritch_mandala_inner_arcs', 'eldritch_mandala_outer_arcs', 'eldritch_mandala_mote'],
  },
};

const CELL_PX = 2;

// A session that casts in `style`. SHOWN lists every texture on screen, placed in cells from
// the Capstone's (0, 0); CAST plays n Beats and calls each(p) after every frame.
function session(style) {
  const s = new LuaSession(RUNE_HALO_FILES, `${wowMock()}
  function SHOWN()
    local rh, out = ns.RuneHalo, {}
    if not IS_VISIBLE(rh.root) then return "" end
    local kx, ky
    if rh.playing then kx, ky = rh.playing.opts.kx, rh.playing.opts.ky
    else kx, ky = rh:ResolveOrigin(rh:Style(), ${CELL_PX}) end
    local toPx = EFF_SCALE(rh.root)
    WALK_HALO_TEXTURES(function(t, f)
      if not (t._shown and IS_VISIBLE(f)) then return end
      local x, y = REL_ROOT(t)
      local c, uv = t._color or t._vertex, t._uv or { 0, 1, 0, 1 }
      out[#out + 1] = table.concat({
        f._level, LAYER_ORDER_MAP[t._layer] or 3, t._blend, t._path and t._path:match("([^\\\\]+)$") or "",
        math.floor((x * toPx - kx) / ${CELL_PX} * 100 + 0.5) / 100, math.floor((-y * toPx - ky) / ${CELL_PX} * 100 + 0.5) / 100,
        (c[1] + c[2] + c[3]) / 3, (c[4] or 1) * (t._alpha or 1) * FRAME_ALPHA(f),
        t._rot or 0, uv[1], uv[3],
      }, ",")
    end)
    return table.concat(out, ";")
  end
  function CAST(n, each)
    local list, done = {}, nil
    for j = 0, n - 1 do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      TICK(1 / 60)
      each(ns.RuneHalo.playing)
    end
    assert(done == true)
  end`);
  s.run(`ns.db = { runeCellPx = ${CELL_PX} }; SET_PERSONA("test", "gold", "${style}")`);
  return s;
}

const BACKGROUND = 1, OVERLAY = 4;
const SIGNATURE = [[9, 1], [10, 1], [10, 2]];
const parseShown = (text) => text.split(';').map((line) => {
  const f = line.split(',');
  const [level, layer] = f.slice(0, 2).map(Number);
  const [x, y, light, alpha, rot, u, v] = f.slice(4).map(Number);
  return { level, layer, blend: f[2], picture: f[3], x, y, light, alpha, rot, u, v };
});
const at = ([x, y]) => `${x},${y}`;

// What is on screen in the second frame of each hold of an n-Beat cast.
const holds = (s, n) => s.run(`
  local out = {}
  CAST(${n}, function(p) if p and p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = SHOWN() end end)
  RESULT = table.concat(out, "\\n")`).split('\n').map(parseShown);

const PHASES = Array.from({ length: 64 }, (_, phase) => phase);
const range = (values) => [Math.min(...values), Math.max(...values)];

test('every Uplink Style of fixed poses has its expectations here', () => {
  assert.deepEqual(UPLINK_STYLES.map((x) => x.id).filter((id) => id !== 'titan_halo').sort(), Object.keys(EXPECTED).sort());
});

for (const [style, expected] of Object.entries(EXPECTED)) {
  test(`${style}: data cells, size, bytes per Beat and Capstone are the ticket's`, () => {
    const count = (phase) => beatCells({ style, phase, seed: 0 }).reduce((n, slot) => n + slot.mask.length, 0);
    assert.deepEqual(range(PHASES.map(count)), expected.cells);
    const { x0, y0, x1, y1 } = uplinkStyle(style).bounds;
    assert.deepEqual([x1 - x0, y1 - y0], expected.size);
    for (const [depth, bytes] of Object.entries(expected.bytes)) {
      assert.equal(Math.min(...PHASES.map((j) => capacityBytes(j, { style, depth: Number(depth) }))), bytes, `${depth}c`);
    }
    assert.equal(buildCapstoneCells({ style, depth: 8, phase: 0, seed: 0 }).length, expected.capstone);
  });
}

for (const [style, { poses, lacks }] of Object.entries(EXPECTED)) {
  const marks = poses ?? lacks;
  test(`${style}: every pose comes up, in the prototype's order, over one long cast`, () => {
    const beats = 2 * marks.length + 1;
    const seen = holds(session(style), beats).map((shown) => {
      const read = new Set(shown.filter((t) => t.layer === OVERLAY).map((t) => at([t.x, t.y])));
      return marks.flatMap((cell, pose) => (read.has(at(cell)) === !lacks ? [pose] : []));
    });
    assert.deepEqual(seen, Array.from({ length: beats }, (_, j) => [j % marks.length]));
  });
}

for (const [style, { pictures, moving }] of Object.entries(EXPECTED)) {
  test(`${style}: its glows and motion are all there, and stay under the read cells`, () => {
    // The first frame of every phase of a 3-Beat cast, and a later one of each.
    const frames = session(style).run(`
      local out, last, n = {}, nil, 0
      CAST(3, function(p)
        if not (p and p.ready) then return end
        if p.phase ~= last then last, n = p.phase, 0 end
        n = n + 1
        if n == 1 or n == 4 then out[#out + 1] = p.phase .. ":" .. SHOWN() end
      end)
      RESULT = table.concat(out, "\\n")`).split('\n').map((line) => {
      const [phase, shown] = line.split(':');
      return { phase, shown: parseShown(shown) };
    });
    assert.deepEqual([...new Set(frames.map((f) => f.phase))], ['pre', 'hold', 'gap', 'post']);
    const depth = (t) => t.level * 10 + t.layer;
    for (const { phase, shown } of frames) {
      const read = shown.filter((t) => t.layer === OVERLAY);
      assert.equal(read.length > 0, phase === 'hold', `read cells during ${phase}`);
      assert.ok(read.every((t) => !t.picture && t.alpha === 1 && t.blend !== 'ADD'), 'a read cell is a plain, opaque colour');
      const lowest = Math.min(...read.map(depth));
      for (const t of shown) if (t.picture || t.blend === 'ADD') assert.ok(depth(t) < lowest, `${t.picture} is over a read cell`);
    }
    const [first, second] = frames.filter((f) => f.phase === 'hold').map((f) => f.shown);
    const of = (shown, picture) => shown.filter((t) => t.picture === picture && t.layer === BACKGROUND);
    for (const [picture, count] of Object.entries(pictures)) assert.equal(of(first, picture).length, count, picture);
    for (const picture of moving) {
      const look = (shown) => of(shown, picture).map((t) => [t.rot, t.u, t.v, t.alpha].join());
      assert.ok(look(second).every((v, i) => v !== look(first)[i]), `${picture} stands still`);
    }
  });
}

for (const style of Object.keys(EXPECTED)) {
  test(`${style}: no frame of a cast makes over 600 drawing calls, and only the Capstone is moved, once`, () => {
    const s = session(style);
    const peak = () => Math.max(...s.run(`
      local out = {}
      DRAW_CALLS, LAYOUT_CALLS = 0, {}
      CAST(6, function() out[#out + 1] = DRAW_CALLS; DRAW_CALLS = 0 end)
      RESULT = table.concat(out, ",")`).split(',').map(Number));
    // Not built yet, as right after a switch: the cast waits and builds before `pre`.
    const cold = peak();
    assert.ok(cold <= 600, `cold: ${cold}`);
    for (const cellPx of [4, 2]) {
      s.run(`ns.RuneHalo:SetSize(${cellPx}); ns.RuneHalo:Warmup(); while ns.RuneHalo.warming do TICK(1 / 60) end`);
      const warm = peak();
      assert.ok(warm <= 600, `${cellPx} px: ${warm}`);
      assert.equal(s.run('RESULT = #LAYOUT_CALLS .. "," .. tostring(LAYOUT_CALLS[1] == ns.RuneHalo.rig.cap)'), '1,true', `${cellPx} px`);
    }
  });
}

for (const style of Object.keys(EXPECTED)) {
  test(`${style}: the Move Mode preview shows the Capstone without its signature, so no reader takes it for a Beat`, () => {
    const s = session(style);
    const signatureLight = (shown) => SIGNATURE.map(([x, y]) => shown.find((t) => t.layer === OVERLAY && t.x === x && t.y === y).light > 0.2);
    const [cast] = holds(s, 1);
    assert.deepEqual(signatureLight(cast), [true, true, true], 'a cast has it');
    const [shown, dump] = s.run('ns.RuneHalo:SetMoveMode(true); RESULT = SHOWN() .. "\\n" .. DUMP_HALO()').split('\n');
    assert.deepEqual(signatureLight(parseShown(shown)), [false, false, false]);
    assert.equal(decodeRuneHalo(compositeRects(parseRects(dump), 1920, 1080)), null);
  });
}

// A question of `items` pseudo-random words, about 5 bytes each.
const longQuestion = (items) => `Where is ${Array.from({ length: items }, (_, i) => ((i * 7919 * 7919) % 999983).toString(36)).join(' ')}?`;

for (const [style, { poseCells }] of Object.entries(EXPECTED)) {
  for (const depth of [4, 8]) {
    test(`${style} at ${depth}c: a long message arrives whole, every Beat carries what its own pose has room for, no more and no less`, () => {
      const rooms = poseCells.map((cells) => Math.floor((cells * (depth === 8 ? 3 : 2)) / 8));
      // Long enough for a full Beat of every pose and more.
      const question = longQuestion(Math.ceil(((rooms.length + 1) * Math.max(...rooms)) / 4.5));
      const a = addon();
      const persona = Object.values(PERSONAS).find((p) => p.uplinkStyle === style).id;
      a.run(`ns.Personas:Set("${persona}"); assert(ns.RuneHalo:SetDepth(${depth})); RESULT = "ok"`);
      a.ask(question);
      const holds = a.capture();
      assert.ok(holds.length > rooms.length, `${holds.length} Beats for ${rooms.length} poses`);
      const chunks = holds.map(({ img }, j) => {
        const { header, bytes } = decodeRuneHalo(img);
        assert.deepEqual([header.style, header.phase, header.depth], [style, j, depth]);
        const room = rooms[j % rooms.length];
        assert.equal(bytes.length, room, `Beat ${j}: the companion reads the pose's own room`);
        assert.equal(capacityBytes(j, { style, depth }), room, `Beat ${j}: and expects it`);
        assert.equal(a.run(`RESULT = tostring(ns.RuneHalo:CapacityBytes(${j}))`), String(room), `Beat ${j}: as the addon does`);
        const { chunk, count } = parseBeat(parseFrame(bytes));
        assert.equal(count, holds.length);
        // 12 bytes of framing and a 6-byte Beat header: every Beat but the last is full to the byte.
        if (j < count - 1) assert.equal(chunk.length, room - 18, `Beat ${j} is full`);
        else assert.ok(chunk.length > 0 && chunk.length < room - 18, `the last Beat is short: ${chunk.length} of ${room - 18}`);
        return chunk;
      });
      assert.equal(JSON.parse(parseFrame(Buffer.concat(chunks)).toString('utf8')).question, question);
    });
  }
}
