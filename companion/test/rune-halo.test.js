// Rune Halo (Track 8, #43): geometry, framing and decoding against the golden
// vectors in test/fixtures/rune-halo (rendered by the live-verified prototype
// Lua renderer; contract in that folder's README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decodeTGA } from '../src/uplink/image.js';
import { decodeGrid, parseFrame } from '../src/uplink/grid.js';
import {
  BEAT_HEADER,
  CAPSTONE_HDR,
  HALO_LAYOUT,
  KEY_CORE_W,
  PALETTES,
  RUNE_DARK,
  RUNE_G,
  RuneHaloReadError,
  TITAN_MASKS,
  TIMINGS,
  V1_OVERHEAD,
  beatLayout,
  buildBeatCells,
  buildKeystoneCells,
  capacityBytes,
  capstoneSignature,
  decodeRuneHalo,
  isCapstone,
  locate,
  parseBeat,
  runeBounds,
  runeCapacityBits,
  runeCells,
  runeSlots,
  runeWhite,
  splitBeats,
} from '../src/uplink/rune-halo.js';
import { renderGrid, runLua } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rune-halo');
const VECTORS = JSON.parse(fs.readFileSync(path.join(DIR, 'vectors.json'), 'utf8'));
const BURST_ID = 0xa5c3;
const loadTga = (name) => decodeTGA(zlib.gunzipSync(fs.readFileSync(path.join(DIR, name))));

// "x,y,v;x,y,v;..." -> [[x, y, v], ...] with v = 'W' | 'D' | swatch index.
const parseCells = (s) => s.split(';').map((t) => {
  const [x, y, v] = t.split(',');
  return [Number(x), Number(y), v === 'W' || v === 'D' ? v : Number(v)];
});

test('contract constants', () => {
  assert.equal(RUNE_G, 14);
  assert.equal(KEY_CORE_W, 11);
  assert.deepEqual([...RUNE_DARK], [8, 9, 11]);
  assert.equal(BEAT_HEADER, 6);
  assert.equal(V1_OVERHEAD, 12);
  assert.equal(CAPSTONE_HDR.length, 26);
  assert.deepEqual({ ...HALO_LAYOUT }, { N: 16, step: 10, R: 44, cx: 5, cy: 4, phase: 2, keystone: 'capstone', glyphSet: 'titan' });
  assert.deepEqual({ ...TIMINGS }, { preMs: 140, holdMs: 200, holdMinFrames: 4, gapMs: 50, postMs: 200 });
  assert.deepEqual(beatLayout(0), { ...HALO_LAYOUT, seed: 11 });
  assert.deepEqual([beatLayout(1).phase, beatLayout(1).seed], [5, 18]);
  assert.deepEqual([beatLayout(21).phase, beatLayout(21).seed], [(2 + 63) % 64, (11 + 147) % 64]);
  assert.deepEqual(PALETTES.fizzi4.swatches, [[20, 191, 204], [64, 215, 255], [128, 207, 255], [217, 234, 255]]);
  assert.deepEqual(PALETTES.fizzi4.glow, [95, 214, 245]);
  assert.deepEqual(PALETTES.rizzik4.swatches, [[204, 36, 20], [255, 105, 64], [255, 176, 128], [255, 238, 217]]);
  assert.deepEqual(PALETTES.rizzik4.glow, [255, 96, 52]);
});

test('bounds at phase 2 / seed 11 match the contract', () => {
  const b = runeBounds(beatLayout(0));
  assert.ok(b.x0 === -45 && b.x1 === 55 && b.y0 === -47 && b.y1 === 55, JSON.stringify(b));
});

for (const c of VECTORS.cases) {
  test(`golden ${c.name}: locate + decode + reassemble`, () => {
    const single = Buffer.from(c.singleFrameHex, 'hex');
    const chunks = [];
    for (const beat of c.beats) {
      const img = loadTga(beat.tga);
      assert.deepEqual(locate(img), { x: beat.origin.x, y: beat.origin.y, cell: c.cellPx }, `${beat.tga} locate`);
      assert.ok(isCapstone(img, beat.origin.x, beat.origin.y, c.cellPx));
      const dec = decodeRuneHalo(img);
      assert.ok(dec, `${beat.tga} not detected`);
      assert.deepEqual(dec.origin, beat.origin);
      assert.equal(dec.cell, c.cellPx);
      assert.equal(dec.header.phase, beat.phase);
      assert.equal(dec.header.seed, beat.seed);
      const want = Buffer.from(beat.frameHex, 'hex');
      assert.ok(Buffer.isBuffer(dec.bytes));
      assert.equal(dec.bytes.subarray(0, want.length).toString('hex'), beat.frameHex, `${beat.tga} bytes`);
      const payload = parseFrame(dec.bytes);
      if (c.beats.length === 1) {
        assert.equal(dec.bytes.subarray(0, single.length).toString('hex'), c.singleFrameHex);
        assert.equal(payload.toString('utf8'), c.text);
      } else {
        const pb = parseBeat(payload);
        assert.ok(pb, `${beat.tga} is not a Beat`);
        assert.equal(pb.burstId, BURST_ID);
        assert.equal(pb.index, beat.index);
        assert.equal(pb.count, c.beats.length);
        assert.deepEqual(beat.header, { burstId: pb.burstId, index: pb.index, count: pb.count });
        chunks[pb.index] = pb.chunk;
      }
    }
    if (c.beats.length > 1) {
      const whole = Buffer.concat(chunks);
      assert.equal(whole.toString('hex'), c.singleFrameHex);
      assert.equal(parseFrame(whole).toString('utf8'), c.text);
    }
  });

  test(`golden ${c.name}: splitBeats reproduces the Beat frames`, () => {
    const single = Buffer.from(c.singleFrameHex, 'hex');
    const beats = splitBeats(single, BURST_ID);
    assert.equal(beats.length, c.beats.length);
    beats.forEach((b, j) => {
      assert.equal(b.index, j);
      assert.deepEqual(b.h, beatLayout(j));
      assert.equal(Buffer.from(b.frame).toString('hex'), c.beats[j].frameHex, `beat ${j}`);
    });
    if (c.beats.length === 1) assert.equal(beats[0].frame, single);
  });

  if (c.beats[0].cells) {
    test(`golden ${c.name}: buildBeatCells matches painted cells`, () => {
      const pal = PALETTES[c.palette];
      for (const beat of c.beats) {
        const frame = Buffer.from(beat.frameHex, 'hex');
        const h = beatLayout(beat.index);
        const built = buildBeatCells(frame, h, pal);
        assert.equal(built.bitsUsed, frame.length * 8);
        const gold = parseCells(beat.cells);
        // Key cells come first in the golden dump, in the same order.
        assert.deepEqual(gold.slice(0, built.key.length), built.key, `beat ${beat.index} key cells`);
        const strokes = built.slots.flatMap((sl) => sl.cells.map(([mx, my, v]) => [sl.x + mx, sl.y + my, v]));
        const goldStrokes = gold.slice(built.key.length);
        assert.equal(goldStrokes.length, strokes.length, 'stroke cell count');
        const data = Math.ceil((frame.length * 8) / 2);
        assert.deepEqual(strokes.slice(0, data), goldStrokes.slice(0, data), `beat ${beat.index} data cells`);
      }
    });
  }
}

test('splitBeats rejects bad burst ids', () => {
  const single = Buffer.alloc(900, 1);
  assert.throws(() => splitBeats(single, 0), RangeError);
  assert.throws(() => splitBeats(single, 65536), RangeError);
  assert.equal(splitBeats(single, 65535).length, 3);
});

test('geometry invariant over every phase x seed', () => {
  // One typed grid of "glyph slot + 1" per Beat layout; cells are offset so negatives index.
  const OFF = 100, SIZE = 220;
  const grid = new Uint8Array(SIZE * SIZE);
  for (let phase = 0; phase < 64; phase++) {
    for (let seed = 0; seed < 64; seed++) {
      const tag = `p${phase} s${seed}`;
      const slots = runeCells({ ...HALO_LAYOUT, phase, seed });
      assert.equal(slots.length, 16);
      grid.fill(0);
      const cells = [];
      for (const [si, sl] of slots.entries()) {
        assert.equal(sl.mask.length, TITAN_MASKS[sl.glyph].length, `clipped stroke cells in slot ${si} ${tag}`);
        for (const [mx, my] of sl.mask) {
          const x = sl.x + mx, y = sl.y + my;
          if (grid[(y + OFF) * SIZE + x + OFF] !== 0) assert.fail(`overlapping stroke cells at ${x},${y} ${tag}`);
          grid[(y + OFF) * SIZE + x + OFF] = si + 1;
          cells.push([x, y, si + 1]);
        }
      }
      for (const [x, y, id] of cells) {
        // >= 6 from the Capstone block [0,10] x [0,7] (Chebyshev).
        const dx = x < 0 ? -x : x > 10 ? x - 10 : 0;
        const dy = y < 0 ? -y : y > 7 ? y - 7 : 0;
        if (Math.max(dx, dy) < 6) assert.fail(`too close to the Capstone: ${x},${y} ${tag}`);
        // >= 3 from any other glyph's stroke cell: nothing within Chebyshev 2.
        for (let oy = -2; oy <= 2; oy++) {
          for (let ox = -2; ox <= 2; ox++) {
            const o = grid[(y + oy + OFF) * SIZE + x + ox + OFF];
            if (o !== 0 && o !== id) assert.fail(`glyphs ${id - 1}/${o - 1} within 2 cells at ${x},${y} ${tag}`);
          }
        }
      }
    }
  }
});

test('capacity per Beat is within 350..370 bytes for j = 0..13', () => {
  for (let j = 0; j < 14; j++) {
    const cap = capacityBytes(j);
    assert.ok(cap >= 350 && cap <= 370, `beat ${j}: ${cap}`);
    assert.equal(cap, Math.floor(runeCapacityBits(beatLayout(j), 2) / 8));
  }
  assert.equal(capacityBytes(0), 359);
});

test('palettes keep swatches apart and satisfy all Capstone contrast invariants', () => {
  assert.deepEqual(
    Object.keys(PALETTES).sort(),
    ['fizzi4', 'gold4', 'rizzik4', 'storm4', 'verdant4', 'violet4'],
    'all 6 curated 4c palettes registered',
  );
  const darkLum = (RUNE_DARK[0] + RUNE_DARK[1] + RUNE_DARK[2]) / 3;
  for (const [id, pal] of Object.entries(PALETTES)) {
    assert.equal(pal.swatches.length, 4, id);
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    let min = Infinity;
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) {
      min = Math.min(min, dist(pal.swatches[a], pal.swatches[b]));
    }
    assert.ok(min >= 48, `${id} min swatch distance ${min} >= 48 (safety margin >= 45)`);
    const white = runeWhite(pal);
    assert.deepEqual(white, pal.swatches[3], `${id} brightest swatch is index 3`);
    const whiteLum = (white[0] + white[1] + white[2]) / 3;
    assert.ok(whiteLum >= 50, `${id} white luminance ${whiteLum} >= 50`);
    assert.ok(darkLum < whiteLum / 4, `${id} RUNE_DARK lum ${darkLum} < white / 4 (${whiteLum / 4})`);
    assert.ok(min >= whiteLum / 6, `${id} calibration min ${min} >= white / 6 (${whiteLum / 6})`);
  }
});

test('buildKeystoneCells layout', () => {
  const key = buildKeystoneCells(beatLayout(0), PALETTES.fizzi4);
  assert.equal(key.length, 11 + 2 + 8 + 3 + 26);
  assert.deepEqual(key.filter(([, r]) => r === 0).map(([, , v]) => v), ['W', 'D', 'W', 'D', 'W', 'D', 'W', 'D', 'W', 'D', 'W']);
});

test('capstoneSignature: stable, and different for every consecutive Beat', () => {
  for (const c of VECTORS.cases) {
    const sigs = c.beats.map((b) => {
      const img = loadTga(b.tga);
      const s = capstoneSignature(img, b.origin.x, b.origin.y, c.cellPx);
      assert.equal(s, capstoneSignature(img, b.origin.x, b.origin.y, c.cellPx));
      assert.ok(Number.isInteger(s) && s >= 0 && s <= 0xffffffff);
      return s;
    });
    for (let i = 1; i < sigs.length; i++) assert.notEqual(sigs[i], sigs[i - 1], `${c.name} beats ${i - 1}/${i}`);
  }
});

test('capstoneSignature is FNV-1a over the 26 header digits', () => {
  const b = VECTORS.cases[2].beats[0];
  const img = loadTga(b.tga);
  // Independent computation straight from the golden cells' header digits.
  const gold = new Map(parseCells(b.cells).map(([x, y, v]) => [`${x},${y}`, v]));
  let hash = 2166136261;
  for (const [c, r] of CAPSTONE_HDR) {
    hash ^= gold.get(`${c},${r}`);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  assert.equal(capstoneSignature(img, b.origin.x, b.origin.y, 2), hash >>> 0);
});

test('parseBeat validation', () => {
  const ok = Buffer.from([0x1e, 0x42, 0xa5, 0xc3, 1, 3, 9, 8, 7]);
  const p = parseBeat(ok);
  assert.deepEqual({ burstId: p.burstId, index: p.index, count: p.count, background: p.background }, { burstId: 0xa5c3, index: 1, count: 3, background: false });
  assert.deepEqual([...p.chunk], [9, 8, 7]);
  const bg = parseBeat(Buffer.from([0x1e, 0x62, 0xa5, 0xc3, 1, 3, 9, 8, 7]));
  assert.deepEqual({ ...bg, chunk: [...bg.chunk] }, { burstId: 0xa5c3, index: 1, count: 3, background: true, chunk: [9, 8, 7] });
  assert.deepEqual([...parseBeat(Buffer.from([0x1e, 0x42, 0, 1, 0, 1])).chunk], []);
  assert.equal(parseBeat(Buffer.from([0x1e, 0x42, 0xa5, 0xc3, 1])), null, 'too short');
  assert.equal(parseBeat(Buffer.from([0x1e, 0x43, 0xa5, 0xc3, 0, 1, 1])), null, 'wrong tag');
  assert.equal(parseBeat(Buffer.from([0x7b, 0x42, 0xa5, 0xc3, 0, 1, 1])), null, 'json');
  assert.equal(parseBeat(Buffer.from([0x1e, 0x42, 0, 0, 0, 1, 1])), null, 'burstId 0');
  assert.equal(parseBeat(Buffer.from([0x1e, 0x42, 0, 1, 0, 0, 1])), null, 'count 0');
  assert.equal(parseBeat(Buffer.from([0x1e, 0x42, 0, 1, 2, 2, 1])), null, 'index >= count');
});

test('no Capstone: blank or noisy images decode to null', () => {
  const noise = renderGrid(0, 0, [], { width: 400, height: 300 });
  assert.equal(locate(noise), null);
  assert.equal(decodeRuneHalo(noise), null);
  const flat = { width: 300, height: 200, channels: 3, data: Buffer.alloc(300 * 200 * 3, 120) };
  assert.equal(decodeRuneHalo(flat), null);
});

test('a legacy Obsidian strip is not mistaken for a Capstone', () => {
  const out = runLua(
    `local json = '{"id":"17630000001234","question":"hello"}'
     local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
     RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`,
    {},
  );
  const [W, H, ...cells] = out.split(',').map(Number);
  for (const levels of [[0, 40, 80, 120], [0, 85, 170, 255]]) {
    const img = renderGrid(W, H, cells, { pitch: 6, noise: 2, levels, width: 2560, height: 160 });
    assert.ok(decodeGrid(img), 'sanity: the legacy decoder still reads this strip');
    assert.equal(decodeRuneHalo(img), null, 'strip misread as Rune Halo');
  }
});

test('a Capstone with the rune off-image throws RuneHaloReadError', () => {
  const b = VECTORS.cases[0].beats[0];
  const img = loadTga(b.tga);
  // Keep the Capstone but cut the image just below it: the halo cells are gone.
  const h = b.origin.y + 8 * 2 + 4;
  const cut = { width: img.width, height: h, channels: 3, data: img.data.subarray(0, img.width * h * 3) };
  assert.throws(() => decodeRuneHalo(cut), RuneHaloReadError);
});
