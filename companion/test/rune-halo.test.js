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
  buildCapstoneCells,
  capacityBytes,
  capstoneSignature,
  decodeRuneHalo,
  isCapstone,
  locate,
  parseBeat,
  runeCells,
  runeWhite,
  splitBeats,
} from '../src/uplink/rune-halo.js';
import { renderGrid, runLua } from './helpers.js';
import { oldCapstoneCells, oldLayout } from './old-halo.js';
import { beltCells, paintCells, styleDigits } from './style-image.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rune-halo');
// The golden vectors were painted with these. No Persona uses them any more (ADR-0023).
const GOLDEN_PALETTES = JSON.parse(fs.readFileSync(path.join(DIR, 'golden-palettes.json'), 'utf8'));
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
  assert.deepEqual({ ...HALO_LAYOUT }, { N: 16, step: 10, R: 44, cx: 5, cy: 4 });
  assert.deepEqual({ ...TIMINGS }, { preMs: 220, holdMs: 260, holdMinFrames: 4, gapMs: 100, postMs: 280 });
  assert.deepEqual([beatLayout(1).phase, beatLayout(1).seed], [1, 18]);
  assert.deepEqual([beatLayout(85).phase, beatLayout(85).seed], [21, (11 + 595) % 64]);
});

test('bounds at phase 2 / seed 11 match the contract', () => {
  const slots = runeCells({ ...HALO_LAYOUT, phase: 2, seed: 11 });
  const box = [Math.min(...slots.map((s) => s.x)), Math.min(...slots.map((s) => s.y)), Math.max(...slots.map((s) => s.x + RUNE_G)), Math.max(...slots.map((s) => s.y + RUNE_G))];
  assert.deepEqual(box, [-45, -47, 55, 55]);
});

for (const c of VECTORS.cases) {
  test(`golden ${c.name}: locate + decode + reassemble`, () => {
    const single = Buffer.from(c.singleFrameHex, 'hex');
    const chunks = [];
    for (const beat of c.beats) {
      const img = loadTga(beat.tga);
      assert.deepEqual(locate(img), { x: beat.origin.x, y: beat.origin.y, cell: c.cellPx }, `${beat.tga} locate`);
      assert.ok(isCapstone(img, beat.origin.x, beat.origin.y, c.cellPx));
      GOLDEN_PALETTES[c.palette].swatches.forEach((rgb, i) => {
        const at = ((beat.origin.y + c.cellPx) * img.width + beat.origin.x + (i + 1) * c.cellPx) * img.channels;
        assert.deepEqual([...img.data.subarray(at, at + 3)], rgb, `${beat.tga} swatch ${i}`);
      });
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
    const beats = splitBeats(single, BURST_ID, { depth: 4 });
    assert.equal(beats.length, c.beats.length);
    beats.forEach((b, j) => {
      assert.equal(b.index, j);
      assert.deepEqual(b.h, beatLayout(j, { depth: 4 }));
      assert.equal(Buffer.from(b.frame).toString('hex'), c.beats[j].frameHex, `beat ${j}`);
    });
    if (c.beats.length === 1) assert.equal(beats[0].frame, single);
  });

  if (c.beats[0].cells) {
    // The Capstone is the old one; the glyphs, and the bits in them, are where 4c still puts them.
    test(`golden ${c.name}: buildBeatCells matches painted cells`, () => {
      for (const beat of c.beats) {
        const frame = Buffer.from(beat.frameHex, 'hex');
        const built = buildBeatCells(frame, beatLayout(beat.index, { depth: 4 }));
        const oldKey = oldCapstoneCells(oldLayout(beat.index));
        assert.equal(built.bitsUsed, frame.length * 8);
        const gold = parseCells(beat.cells);
        // Key cells come first in the golden dump, in the same order.
        assert.deepEqual(gold.slice(0, oldKey.length), oldKey, `beat ${beat.index} key cells`);
        const strokes = built.slots.flatMap((sl) => sl.cells.map(([mx, my, v]) => [sl.x + mx, sl.y + my, v]));
        const goldStrokes = gold.slice(oldKey.length);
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
  assert.equal(splitBeats(single, 65535, { depth: 4 }).length, 3);
  assert.equal(splitBeats(single, 65535).length, 2, '8c needs fewer');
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

test('capacity per Beat at 4c is within 350..370 bytes for j = 0..13', () => {
  for (let j = 0; j < 14; j++) {
    const cap = capacityBytes(j, { depth: 4 });
    assert.ok(cap >= 350 && cap <= 370, `beat ${j}: ${cap}`);
    assert.equal(cap, Math.floor((runeCells(oldLayout(j)).reduce((n, sl) => n + sl.mask.length, 0) * 2) / 8), 'as before the style header');
  }
  assert.equal(capacityBytes(0, { depth: 4 }), 359);
});

// Slots 0..7 of each Persona's palette and its ornament glow, as approved in #140.
const APPROVED = {
  cyan: ['#007694 #00cee0 #60eeff #e0faff #00c094 #0080e0 #50b8a0 #44a4ec', '#48e0f8'],
  crimson: ['#d80e18 #ff6c68 #ffb2ae #ffeeec #b80a54 #fc420c #f23082 #ac4a34', '#f84c3e'],
  gold: ['#ac6c0e #f8b012 #ffdc76 #fff8d6 #867642 #ea7226 #f8f222 #ceae76', '#f8bc3a'],
  emerald: ['#109654 #24e094 #90f8c8 #e2fff2 #4c8066 #14de4a #1af8d4 #8ebaa2', '#48e090'],
  sapphire: ['#0e3ab2 #18a2ff #8accff #eaf4ff #425470 #5052ff #5490c6 #a2b2cc', '#52a8ff'],
  forge: ['#b53a04 #ff7804 #ffb270 #ffefde #7a4831 #e9472e #d78846 #af937c', '#ff701c'],
  amethyst: ['#7020c4 #d343ff #d59fff #f8f4ff #5d3786 #bb16d2 #895bf4 #a486c5', '#a848ff'],
  beadwork: ['#159aa3 #dc5b53 #e1cc5a #f8f6ec #6f3658 #59d7c8 #d09c1f #baaaa0', '#f0d6ac'],
};
const rgbList = (s) => s.split(' ').map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));

test('the palettes are the eight approved ones, colour for colour', () => {
  assert.deepEqual(Object.keys(PALETTES), Object.keys(APPROVED));
  for (const [id, [slots, glow]] of Object.entries(APPROVED)) {
    assert.deepEqual({ ...PALETTES[id] }, { id, swatches: rgbList(slots), glow: rgbList(glow)[0] }, id);
  }
});

const lum = (c) => (c[0] + c[1] + c[2]) / 3;
const closestPair = (sw) => Math.min(...sw.flatMap((a, i) => sw.slice(i + 1).map((b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))));
const darkest = (sw) => Math.min(...sw.map(lum));
const hueOf = ([r, g, b]) => {
  const max = Math.max(r, g, b);
  const chroma = max - Math.min(r, g, b);
  if (!chroma) return 0;
  const sector = max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  return (sector * 60 + 360) % 360;
};
// The smallest arc of the colour wheel that holds every swatch: 360 minus the widest gap.
const hueSpan = (sw) => {
  const hues = sw.map(hueOf).sort((a, b) => a - b);
  let gap = hues[0] + 360 - hues.at(-1);
  for (let i = 1; i < hues.length; i++) gap = Math.max(gap, hues[i] - hues[i - 1]);
  return 360 - gap;
};
// Torga's multi-colour beadwork is the one accepted exception to the hue rule (ADR-0023).
const HUE_EXCEPTIONS = ['beadwork'];

test('every palette passes the 4c and 8c contrast limits and stays within a 40 degree hue span', () => {
  const over = [];
  for (const [id, pal] of Object.entries(PALETTES)) {
    const { swatches } = pal;
    assert.equal(swatches.length, 8, id);
    const white = swatches[3];
    assert.equal(swatches.filter((c) => lum(c) >= lum(white)).length, 1, `${id}: slot 3 is the brightest, so the ruler W`);
    assert.deepEqual(runeWhite(pal), white, id);
    assert.ok(lum(white) >= 180, `${id}: white ${lum(white)} >= 180`);

    const four = swatches.slice(0, 4);
    assert.ok(closestPair(four) >= 70, `${id}: 4c closest pair ${closestPair(four)} >= 70`);
    assert.ok(darkest(four) >= 80, `${id}: 4c darkest ${darkest(four)} >= 80`);
    assert.ok(closestPair(swatches) >= 56, `${id}: 8c closest pair ${closestPair(swatches)} >= 56`);
    assert.ok(darkest(swatches) >= 75, `${id}: 8c darkest ${darkest(swatches)} >= 75`);

    // Capstone locator: `D` must read dark against the ruler, and the four calibration cells apart.
    assert.ok(lum(RUNE_DARK) < lum(white) / 4, `${id}: RUNE_DARK against white`);
    assert.ok(closestPair(four) >= lum(white) / 6, `${id}: calibration distance against white`);

    if (hueSpan(swatches) > 40) over.push(id);
  }
  assert.deepEqual(over, HUE_EXCEPTIONS, 'only beadwork may exceed the hue span');
});

test('buildCapstoneCells layout', () => {
  const key = buildCapstoneCells(beatLayout(0, { depth: 4 }));
  assert.equal(key.length, 11 + 2 + 8 + 3 + 9 + 28);
  // At 4c the calibration row repeats slots 0..3, even though the palette has eight colours.
  assert.deepEqual(key.filter(([c, r]) => r === 1 && c >= 1 && c <= 8).map(([, , v]) => v), [0, 1, 2, 3, 0, 1, 2, 3]);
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

test('capstoneSignature of the new header is FNV-1a over the nine row-2 digits', () => {
  const signatureOf = (fields, extra = []) => {
    const img = paintCells([...beltCells(styleDigits(fields)), ...extra], { cell: 3 });
    return capstoneSignature(img, img.origin.x, img.origin.y, 3);
  };
  // Depth 2, wireId 5 = 0,1,1, phase 27 = 1,2,3, first seed digit 2, then the marker 3.
  let hash = 2166136261;
  for (const digit of [2, 0, 1, 1, 1, 2, 3, 2, 3]) hash = Math.imul(hash ^ digit, 16777619) >>> 0;
  const beat = { bitsCode: 2, wireId: 5, phase: 27, seed: 32 };
  assert.equal(signatureOf(beat), hash);
  assert.notEqual(signatureOf({ ...beat, phase: 28 }), hash, 'the next Beat differs');
  assert.equal(signatureOf(beat, [[5, 5, 3], [8, 7, 1]]), hash, 'the silhouette is not hashed');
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

test('locate skips a ruler without the Capstone signature and finds the real one after it', () => {
  // A Move Mode preview above the real Capstone: every marker cell is right, the signature is not.
  const digits = styleDigits({ phase: 4, seed: 9 });
  const decoy = beltCells(digits, { signed: false }).map(([c, r, v]) => [c, r - 20, v]);
  for (const cell of [2, 3, 4]) {
    const img = paintCells([...decoy, ...beltCells(digits)], { cell });
    assert.deepEqual(locate(img), { ...img.origin, cell }, `${cell} px per cell`);
    assert.equal(locate(paintCells(decoy, { cell })), null, `${cell} px per cell: the decoy alone is nothing`);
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
