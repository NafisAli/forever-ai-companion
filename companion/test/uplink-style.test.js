// The Uplink Style format (#143, ADR-0023; wire contract in fixtures/rune-halo/README.md) on
// the companion side: the registry, the header around the Capstone belt, both colour depths,
// the geometry rules every Beat must keep, and what the reader refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parseFrame } from '../src/uplink/grid.js';
import { decodeTGA } from '../src/uplink/image.js';
import {
  PALETTES,
  RuneHaloReadError,
  UPLINK_STYLES,
  beatCells,
  beatLayout,
  buildBeatCells,
  buildCapstoneCells,
  capacityBytes,
  decodeRuneHalo,
  frameV1,
  parseBeat,
  registerUplinkStyle,
  runeKeyRgb,
  splitBeats,
  uplinkStyle,
} from '../src/uplink/rune-halo.js';
import TEST_BEACON from './fixtures/uplink/test_beacon.js';
import { cells as drawBeacon } from './fixtures/uplink/test_beacon.mjs';
import { paintBeat } from './halo-image.js';
import { paintCells, styleDigits } from './style-image.js';

// A style of five fixed poses, which only the tests know.
registerUplinkStyle(TEST_BEACON);

// The Compass Rose as designed (#130, section 2.3): `#` carries a header digit, a number is fixed.
const COMPASS_ROSE = {
  above: ['.....#.....', '.....#.....', '....###....', '...##.##...', '..##.#.##..'],
  below: ['..##.#.11..', '...22.22...', '....222....', '.....2.....', '.....2.....'],
};
const cellsOf = (rows, top) => rows.flatMap((row, i) => [...row].flatMap((v, c) => (v === '.' ? [] : [[c, top + i, v]])));
const ROSE_CELLS = [...cellsOf(COMPASS_ROSE.above, -5), ...cellsOf(COMPASS_ROSE.below, 3)];

test('titan_halo is wireId 0, revision 0, and is found by id and by wireId', () => {
  const s = uplinkStyle('titan_halo');
  assert.deepEqual([s.id, s.wireId, s.rev], ['titan_halo', 0, 0]);
  assert.equal(uplinkStyle(0), s);
  assert.equal(uplinkStyle('nope'), null);
  assert.equal(uplinkStyle(63), null);
});

test('a style whose wireId, id, revision or header digits are wrong is refused', () => {
  const ok = { ...TEST_BEACON, id: 'other', wireId: 61 };
  const { above, below } = ok.capstone;
  for (const [change, why] of [
    [{ wireId: 62 }, /taken/], [{ id: 'test_beacon' }, /taken/], [{ wireId: 64 }, /0\.\.63/], [{ rev: 4 }, /0\.\.3/],
    [{ capstone: { above, below: below.slice(1) } }, /12 header digits/],
  ]) assert.throws(() => registerUplinkStyle({ ...ok, ...change }), why);
  assert.equal(uplinkStyle('other'), null);
});

test('a style of fixed poses: the cells every pose has come first, then its own, each in reading order', () => {
  const at = (phase) => beatCells({ style: 'test_beacon', phase, seed: 7 })[0];
  const { x, y, mask } = at(1); // (2 + 3 x 1) % 5 = pose 0
  assert.deepEqual([x, y], [0, 0]);
  assert.deepEqual(mask.slice(0, 2), [[-75, -66], [-74, -66]]);
  assert.deepEqual(mask.at(-1), [54, 40], 'the last stud, which only some poses have');
  const text = (cells) => [...new Set(cells.map((c) => c.join()))].sort();
  for (const [phase, pose] of [[0, 2], [1, 0], [2, 3], [3, 1], [4, 4], [5, 2]]) {
    assert.deepEqual(text(at(phase).mask), text(drawBeacon(pose)), `phase ${phase}`);
  }
});

test('phase counts Beats and the seed steps by 7, whatever the style', () => {
  assert.deepEqual(beatLayout(0), { style: 'titan_halo', depth: 8, phase: 0, seed: 11 });
  assert.deepEqual(beatLayout(3, { depth: 4 }), { style: 'titan_halo', depth: 4, phase: 3, seed: 32 });
  assert.deepEqual([beatLayout(65).phase, beatLayout(65).seed], [1, (11 + 7 * 65) % 64]);
});

test('Capstone cells: ruler, swatches per depth, belt digits, and the Compass Rose with the other 17 digits', () => {
  for (const depth of [4, 8]) {
    // Phase 27 = 1,2,3 and seed 57 = 3,2,1 in base 4.
    const cells = new Map(buildCapstoneCells({ style: 'titan_halo', depth, phase: 27, seed: 57 }).map(([c, r, v]) => [`${c},${r}`, v]));
    const row = (r) => Array.from({ length: 11 }, (_, c) => cells.get(`${c},${r}`));
    assert.deepEqual(row(0), ['W', 'D', 'W', 'D', 'W', 'D', 'W', 'D', 'W', 'D', 'W']);
    assert.deepEqual(row(1), ['D', ...(depth === 8 ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3, 0, 1, 2, 3]), 2, 3]);
    assert.deepEqual(row(2), ['W', depth === 8 ? 2 : 1, 0, 0, 0, 1, 2, 3, 3, 3, 1]);
    // Around the belt: d5 = 0, d10 = 2, d11 = 1, then fourteen zeroes, then the fixed fill.
    const digits = [0, 2, 1, ...Array(14).fill(0)];
    for (const [c, r, v] of ROSE_CELLS) assert.equal(cells.get(`${c},${r}`), v === '#' ? digits.shift() : Number(v), `${c},${r}`);
    assert.equal(digits.length, 0, 'every digit has a cell');
    assert.equal(ROSE_CELLS.length, 28);
    assert.equal(cells.size, 61, 'belt and rose, nothing else');
    assert.ok(!cells.has('0,-1'), '(0,-1) stays dark');
  }
});

// A text no Beat can hold by itself, whatever the style and depth.
const LONG = JSON.stringify({ id: '17630000001234', question: Array.from({ length: 260 }, (_, i) => (i * 7919).toString(36)).join(' ') });
const SHORT = '{"id":"1","cancel":true}';

const symbolsOf = (bytes, bits) => {
  const s = Array.from(bytes, (b) => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: Math.floor(s.length / bits) }, (_, i) => parseInt(s.slice(i * bits, (i + 1) * bits), 2));
};

// Every palette in the Rune Halo, and every style at every size.
const ROUND_TRIPS = [
  ...Object.keys(PALETTES).map((palette) => ({ style: 'titan_halo', cell: 2, palette })),
  ...UPLINK_STYLES.flatMap(({ id }) => [2, 3, 4].map((cell) => ({ style: id, cell, palette: 'gold' }))),
];
for (const { style, cell, palette } of ROUND_TRIPS) {
  test(`painted Beats read back without one wrong colour, at 4c and 8c (${style}, ${cell} px, ${palette})`, () => {
    for (const [depth, bits] of [[4, 2], [8, 3]]) {
      for (const text of [SHORT, LONG]) {
        const beats = splitBeats(frameV1(text), 0xa5c3, { style, depth });
        assert.equal(beats.length > 1, text === LONG);
        const chunks = beats.map(({ index, h, frame }) => {
          const dec = decodeRuneHalo(paintBeat(frame, h, { palette, cell }));
          assert.deepEqual(dec.header, { style, rev: uplinkStyle(style).rev, depth, phase: index, seed: (11 + 7 * index) % 64, paramA: 0, paramB: 0 });
          // Every data cell, the filler after the frame included.
          const read = symbolsOf(dec.bytes, bits);
          const painted = buildBeatCells(frame, h).slots.flatMap((sl) => sl.cells.map(([, , v]) => v));
          assert.ok(painted.length - read.length < 8, `${read.length} of ${painted.length} cells read`);
          assert.deepEqual(read, painted.slice(0, read.length));
          const payload = parseFrame(dec.bytes);
          return beats.length === 1 ? payload : parseBeat(payload).chunk;
        });
        const whole = Buffer.concat(chunks);
        assert.equal((beats.length === 1 ? whole : parseFrame(whole)).toString('utf8'), text);
      }
    }
  });
}

test('8c carries half as much again per Beat, and 4c exactly what it always did', () => {
  assert.equal(capacityBytes(0, { depth: 4 }), 359);
  assert.ok(capacityBytes(0, { depth: 8 }) >= 538);
  assert.equal(capacityBytes(0), capacityBytes(0, { depth: 8 }), '8c is the default');
  for (let j = 0; j < 64; j++) assert.ok(capacityBytes(j) >= 531, `Beat ${j}`);
});

test('geometry of every style over every phase and seed: enough cells, none shared or cut off, clear of the Capstone and of each other', () => {
  const OFF = 100, SIZE = 220;
  const grid = new Uint8Array(SIZE * SIZE);
  for (const style of UPLINK_STYLES) {
    const near = new Uint8Array(SIZE * SIZE); // closer than 2 cells to the Capstone
    for (const [c, r] of buildCapstoneCells({ style: style.id, depth: 8, phase: 0, seed: 0 })) {
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) near[(r + y + OFF) * SIZE + c + x + OFF] = 1;
    }
    const { x0, y0, x1, y1 } = style.bounds;
    const seen = [Infinity, Infinity, -Infinity, -Infinity];
    const checked = new Set(); // a fixed pose comes back many times
    for (let phase = 0; phase < 64; phase++) {
      for (let seed = 0; seed < 64; seed++) {
        const tag = `${style.id} p${phase} s${seed}`;
        const slots = beatCells({ style: style.id, phase, seed });
        if (checked.has(slots)) continue;
        checked.add(slots);
        grid.fill(0);
        const cells = slots.flatMap((sl, i) => sl.mask.map(([mx, my]) => [sl.x + mx, sl.y + my, i + 1]));
        if (cells.length < 1280) assert.fail(`${cells.length} data cells ${tag}`);
        for (const [x, y, id] of cells) {
          const at = (y + OFF) * SIZE + x + OFF;
          if (grid[at]) assert.fail(`shared cell ${x},${y} ${tag}`);
          if (near[at]) assert.fail(`cell ${x},${y} touches the Capstone ${tag}`);
          if (x < x0 || x >= x1 || y < y0 || y >= y1) assert.fail(`cell ${x},${y} outside the style's bounds ${tag}`);
          grid[at] = id;
          seen[0] = Math.min(seen[0], x); seen[1] = Math.min(seen[1], y);
          seen[2] = Math.max(seen[2], x + 1); seen[3] = Math.max(seen[3], y + 1);
        }
        for (const [x, y, id] of cells) {
          for (let oy = -2; oy <= 2; oy++) {
            for (let ox = -2; ox <= 2; ox++) {
              const o = grid[(y + oy + OFF) * SIZE + x + ox + OFF];
              if (o !== 0 && o !== id) assert.fail(`glyphs ${id - 1}/${o - 1} closer than 3 cells at ${x},${y} ${tag}`);
            }
          }
        }
      }
    }
    assert.deepEqual(seen, [x0, y0, x1, y1], `${style.id}: the bounds hold all Beats together, and no more`);
    assert.ok(x0 >= -75 && x1 <= 85 && y0 >= -66 && y1 <= 74, `${style.id} stays inside 160 x 140`);
  }
});

// The locators take eight evenly spaced light/dark flips in a row of pixels for the ruler, and
// find its top left corner by the dark cell above it.
test('no silhouette is shaped like the ruler: at most 7 light/dark flips per row, and (0,-1) dark', () => {
  for (const { id, capstone: { above, below } } of UPLINK_STYLES) {
    for (const row of [...above, ...below]) {
      assert.match(row, /^[.#0-3]{11}$/, `${id}: ${row}`);
      const line = `.${row}.`;
      const flips = [...line].filter((v, i) => i > 0 && (v === '.') !== (line[i - 1] === '.')).length;
      assert.ok(flips <= 7, `${id}: ${flips} flips in ${row}`);
    }
    assert.equal(above.at(-1)?.[0] ?? '.', '.', `${id}: (0,-1) stays dark`);
  }
});

// Rendered by the addon's Lua (generator/gen-styles.mjs). An addon that is already installed
// draws exactly these, so they have to stay readable.
const GOLDEN = new URL('./fixtures/rune-halo/', import.meta.url);
const VECTORS = JSON.parse(fs.readFileSync(new URL('style-vectors.json', GOLDEN), 'utf8'));
for (const c of VECTORS.cases) {
  test(`golden ${c.name} reads back`, () => {
    const chunks = c.beats.map((beat) => {
      const img = decodeTGA(zlib.gunzipSync(fs.readFileSync(new URL(beat.tga, GOLDEN))));
      const dec = decodeRuneHalo(img);
      assert.deepEqual([dec.origin, dec.cell], [beat.origin, c.cellPx], beat.tga);
      assert.deepEqual(dec.header, { style: c.style, rev: c.rev, depth: c.depth, phase: beat.phase, seed: beat.seed, paramA: 0, paramB: 0 }, beat.tga);
      assert.equal(dec.bytes.subarray(0, beat.frameHex.length / 2).toString('hex'), beat.frameHex, beat.tga);
      const payload = parseFrame(dec.bytes);
      if (c.beats.length === 1) return payload;
      const { burstId, index, count, chunk } = parseBeat(payload);
      assert.deepEqual([burstId, index, count], [VECTORS.burstId, beat.index, c.beats.length], beat.tga);
      return chunk;
    });
    const whole = Buffer.concat(chunks);
    if (c.beats.length > 1) assert.equal(whole.toString('hex'), c.singleFrameHex);
    assert.equal((c.beats.length > 1 ? parseFrame(whole) : whole).toString('utf8'), c.text);
  });
}

test('the golden Beats cover one-Beat and multi-Beat casts at both depths', () => {
  for (const depth of [4, 8]) {
    const counts = VECTORS.cases.filter((c) => c.depth === depth).map((c) => c.beats.length);
    assert.ok(counts.includes(1) && counts.some((n) => n > 1), `${depth}c`);
  }
});

// Repaints the header of a real 8c Beat with other digits, as an addon of another version would.
function withHeader(fields) {
  const cell = 2, margin = 20;
  const { bounds } = uplinkStyle('titan_halo');
  const img = paintBeat(frameV1(SHORT), beatLayout(0), { cell, margin });
  const d = styleDigits({ bitsCode: 2, seed: 11, ...fields });
  const at = [0, 2, 3, 4, 6, 7, 8, 9, 1].map((k, i) => [i + 1, 2, k]);
  const rose = ROSE_CELLS.filter(([, , v]) => v === '#');
  [5, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25].forEach((k, i) => at.push([rose[i][0], rose[i][1], k]));
  for (const [c, r, k] of at) {
    const left = margin + (c - bounds.x0) * cell, top = margin + (r - bounds.y0) * cell;
    for (let y = top; y < top + cell; y++) for (let x = left; x < left + cell; x++) img.data.set(runeKeyRgb(PALETTES.cyan, d[k]), (y * img.width + x) * 3);
  }
  return img;
}

test('an unknown style, revision or colour depth raises RuneHaloReadError', () => {
  assert.equal(parseFrame(decodeRuneHalo(withHeader({})).bytes).toString('utf8'), SHORT, 'sanity: the same header reads fine');
  for (const [fields, why] of [
    [{ wireId: 40 }, /Style 40\b/], [{ wireId: 63 }, /Style 63\b/],
    [{ rev: 1 }, /revision 1\b/], [{ rev: 3 }, /revision 3\b/],
    [{ bitsCode: 0 }, /depth code 0/], [{ bitsCode: 3 }, /depth code 3/],
  ]) {
    assert.throws(() => decodeRuneHalo(withHeader(fields)), (e) => e instanceof RuneHaloReadError && why.test(e.message), JSON.stringify(fields));
  }
});

test('paramA and paramB come back as numbers', () => {
  const { header } = decodeRuneHalo(withHeader({ paramA: 201, paramB: 78 }));
  assert.deepEqual([header.paramA, header.paramB], [201, 78]);
});

test('a Capstone without its halo raises RuneHaloReadError', () => {
  const img = paintCells(buildCapstoneCells(beatLayout(0)), { cell: 2, swatches: PALETTES.cyan.swatches });
  assert.throws(() => decodeRuneHalo(img), RuneHaloReadError);
});
