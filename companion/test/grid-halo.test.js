// decodeGrid() dispatch (Track 8, #43): a Rune Halo crop and a legacy Obsidian
// strip both decode through the one entry point; neither is mistaken for the
// other. Goldens: test/fixtures/rune-halo (contract in its README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decodeTGA } from '../src/uplink/image.js';
import { GridUnreadableError, decodeGrid, parseFrame } from '../src/uplink/grid.js';
import { decodeRuneHalo, parseBeat } from '../src/uplink/rune-halo.js';
import { renderGrid, runLua } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rune-halo');
const VECTORS = JSON.parse(fs.readFileSync(path.join(DIR, 'vectors.json'), 'utf8'));
const loadTga = (name) => decodeTGA(zlib.gunzipSync(fs.readFileSync(path.join(DIR, name))));

for (const c of VECTORS.cases) {
  test(`decodeGrid reads golden ${c.name} (${c.beats.length} Beat${c.beats.length > 1 ? 's' : ''})`, () => {
    const chunks = [];
    for (const beat of c.beats) {
      const payload = decodeGrid(loadTga(beat.tga));
      assert.ok(Buffer.isBuffer(payload), `${beat.tga} did not decode`);
      if (c.beats.length === 1) {
        assert.equal(payload.toString('utf8'), c.text);
        assert.equal(parseBeat(payload), null);
      } else {
        // A multi-Beat payload comes back as-is (0x1E 0x42 header); reassembly is not grid.js's job.
        assert.deepEqual([payload[0], payload[1]], [0x1e, 0x42]);
        const pb = parseBeat(payload);
        assert.equal(pb.index, beat.index);
        assert.equal(pb.count, c.beats.length);
        chunks[pb.index] = pb.chunk;
      }
    }
    if (c.beats.length > 1) {
      assert.equal(parseFrame(Buffer.concat(chunks)).toString('utf8'), c.text);
    }
  });
}

// A legacy strip as the addon draws it (rendered by the real Lua).
function legacyStrip(json, { levels = [0, 85, 170, 255], noise = 0, seed = 1 } = {}) {
  const out = runLua(
    `local json = ${JSON.stringify(json)}
     local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
     RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`,
    {},
  );
  const [W, H, ...cells] = out.split(',').map(Number);
  return renderGrid(W, H, cells, { pitch: 6, noise, levels, width: 2560, height: 160, seed });
}

test('legacy Obsidian strips still decode exactly as before (varied lengths, palettes, noise)', () => {
  const texts = [
    '{"id":"17630000001234","question":"hello"}',
    JSON.stringify({ id: '17630000009999', question: 'What should I upgrade first? '.repeat(6) }),
    JSON.stringify({ id: '1', question: 'x', context: { gear: Array.from({ length: 9 }, (_, i) => ({ slot: i, ilvl: 400 + i })) } }),
  ];
  let seed = 1;
  for (const text of texts) {
    for (const levels of [[0, 85, 170, 255], [0, 40, 80, 120]]) {
      const img = legacyStrip(text, { levels, noise: 2, seed: seed++ });
      assert.equal(decodeRuneHalo(img), null, 'a legacy strip must never look like a Capstone');
      assert.equal(decodeGrid(img).toString('utf8'), text);
    }
  }
});

test('a damaged Capstone crop (halo cells wiped) throws GridUnreadableError', () => {
  const c = VECTORS.cases.find((x) => x.name.startsWith('ask-fizzi4'));
  const b = c.beats[0];
  const img = loadTga(b.tga);
  const px = c.cellPx;
  const dmg = { ...img, data: Buffer.from(img.data) };
  // Paint over the glyph ring below the Capstone; keep the Capstone itself.
  for (let y = b.origin.y + 10 * px; y < b.origin.y + 40 * px; y++) {
    for (let x = b.origin.x - 40 * px; x < b.origin.x + 50 * px; x++) {
      if (x < 0 || x >= img.width || y >= img.height) continue;
      const i = (y * img.width + x) * 3;
      dmg.data[i] = 0; dmg.data[i + 1] = 0; dmg.data[i + 2] = 0;
    }
  }
  assert.ok(decodeRuneHalo(dmg), 'sanity: the Capstone is still found');
  assert.throws(() => decodeGrid(dmg), GridUnreadableError);
});

test('a Capstone whose halo is cut off the image throws GridUnreadableError', () => {
  const b = VECTORS.cases[0].beats[0];
  const img = loadTga(b.tga);
  const h = b.origin.y + 8 * 2 + 4;
  const cut = { width: img.width, height: h, channels: 3, data: img.data.subarray(0, img.width * h * 3) };
  assert.throws(() => decodeGrid(cut), GridUnreadableError);
});

test('images with neither format decode to null', () => {
  assert.equal(decodeGrid(renderGrid(0, 0, [], { width: 400, height: 300 })), null);
  const flat = { width: 300, height: 200, channels: 3, data: Buffer.alloc(300 * 200 * 3, 120) };
  assert.equal(decodeGrid(flat), null);
  const white = { width: 300, height: 200, channels: 3, data: Buffer.alloc(300 * 200 * 3, 255) };
  assert.equal(decodeGrid(white), null);
});

test('a Rune Halo crop is not mistaken for a legacy strip, even over a bright top-left corner', () => {
  // The goldens are composited over bright snow, so pixel (1,1) is bright:
  // exactly the condition under which the legacy path would start looking.
  for (const c of VECTORS.cases) {
    for (const beat of c.beats) {
      const img = loadTga(beat.tga);
      assert.ok(img.data[(1 * img.width + 1) * 3] > 150, 'fixture precondition: bright corner');
      assert.doesNotThrow(() => decodeGrid(img), beat.tga);
    }
  }
});

test('painted Beats (test helper) decode through decodeGrid and reassemble to the request', async () => {
  const { paintRequest } = await import('./halo-image.js');
  const req = { id: '17630000001234', question: 'Where do I find Linen Cloth? '.repeat(40) };
  const beats = paintRequest(req);
  assert.ok(beats.length >= 3, `expected a multi-Beat burst, got ${beats.length}`);
  const chunks = beats.map((b) => parseBeat(decodeGrid(b.img)).chunk);
  assert.deepEqual(JSON.parse(parseFrame(Buffer.concat(chunks)).toString('utf8')), req);
  const one = paintRequest({ id: '1', cancel: true });
  assert.equal(one.length, 1);
  assert.deepEqual(JSON.parse(decodeGrid(one[0].img).toString('utf8')), { id: '1', cancel: true });
});
