// Renders the Uplink Style golden vectors (style-vectors.json and its *.tga.gz) with the addon's
// own Lua, under the harness the tests use, and reads each one back before writing it.
//
//   node companion/test/fixtures/rune-halo/generator/gen-styles.mjs
//
// A golden shows what an addon that is already installed draws, so the companion has to keep
// reading it: don't regenerate one because a test fails. When a style changes what its cells
// mean, give it a new `rev` and add cases for that.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseFrame } from '../../../../src/uplink/grid.js';
import { decodeRuneHalo, frameV1, splitBeats, uplinkStyle } from '../../../../src/uplink/rune-halo.js';
import { encodeTGA } from '../../../helpers.js';
import { HEX_LUA, LuaSession, RUNE_HALO_FILES, compositeRects, parseRects, wowMock } from '../../../rune-halo-harness.js';

const OUT = path.join(import.meta.dirname, '..');
const BURST_ID = 0xa5c3;
const MARGIN = 20;
const textOf = (name) => JSON.parse(fs.readFileSync(path.join(OUT, 'vectors.json'), 'utf8')).cases.find((c) => c.name === name).text;

const CASES = [
  { style: 'titan_halo', depth: 8, cellPx: 2, palette: 'gold', text: 'cancel-fizzi4-c2' },
  { style: 'titan_halo', depth: 8, cellPx: 2, palette: 'gold', text: 'context-rizzik4-c2' },
  { style: 'titan_halo', depth: 8, cellPx: 3, palette: 'beadwork', text: 'ask-fizzi4-c2' },
  { style: 'titan_halo', depth: 4, cellPx: 2, palette: 'gold', text: 'cancel-fizzi4-c2' },
  { style: 'titan_halo', depth: 4, cellPx: 3, palette: 'crimson', text: 'ask-fizzi4-c2' },
];

const s = new LuaSession(RUNE_HALO_FILES, `${wowMock()}${HEX_LUA}`);
const cases = CASES.map(({ style, depth, cellPx, palette, text: source }) => {
  const name = `${style}-${depth}c-c${cellPx}-${palette}-${source.split('-')[0]}`;
  const text = textOf(source);
  const single = frameV1(text);
  const beats = splitBeats(single, BURST_ID, { style, depth }).map(({ index, h, frame }) => {
    const [kx, ky, cells, dump] = s.run(`
      ns.db = { runeCellPx = ${cellPx} }
      SET_PERSONA("golden", "${palette}")
      local rh = ns.RuneHalo
      local built = rh:BuildBeat(FROM_HEX("${frame.toString('hex')}"), ${index}, nil, { style = rh:Style("${style}"), depth = ${depth} })
      assert(built.style.id == "${style}" and rh:Play({ built }, {}))
      repeat TICK(0.04) until rh.playing.holdFrames == 3
      local cells = {}
      for _, k in ipairs(built.key) do cells[#cells + 1] = table.concat(k, ",") end
      for _, sl in ipairs(built.slots) do
        for n, sym in ipairs(sl.syms) do cells[#cells + 1] = (sl.x + sl.mask[n][1]) .. "," .. (sl.y + sl.mask[n][2]) .. "," .. sym end
      end
      RESULT = table.concat({ rh.playing.opts.kx, rh.playing.opts.ky, table.concat(cells, ";"), DUMP_HALO() }, "|")
      rh:Stop()`).split('|');
    const b = uplinkStyle(style).bounds;
    const box = { x: Number(kx) + b.x0 * cellPx - MARGIN, y: Number(ky) + b.y0 * cellPx - MARGIN };
    const size = { w: (b.x1 - b.x0) * cellPx + 2 * MARGIN, h: (b.y1 - b.y0) * cellPx + 2 * MARGIN };
    const full = compositeRects(parseRects(dump), 1920, 1080, 4000);
    const data = Buffer.concat(Array.from({ length: size.h }, (_, y) => {
      const at = ((box.y + y) * full.width + box.x) * 3;
      return full.data.subarray(at, at + size.w * 3);
    }));
    const img = { width: size.w, height: size.h, channels: 3, data };
    const dec = decodeRuneHalo(img);
    assert.deepEqual([dec.header.style, dec.header.depth, dec.header.phase, dec.cell], [style, depth, h.phase, cellPx], name);
    assert.deepEqual(parseFrame(dec.bytes), parseFrame(frame), name);
    const tga = `${name}.b${index}.tga.gz`;
    fs.writeFileSync(path.join(OUT, tga), zlib.gzipSync(encodeTGA(img), { level: 9 }));
    return { index, phase: h.phase, seed: h.seed, frameHex: frame.toString('hex'), tga, origin: { x: Number(kx) - box.x, y: Number(ky) - box.y }, size, cells };
  });
  console.log(`${name}: ${beats.length} Beat(s)`);
  return { name, style, rev: uplinkStyle(style).rev, depth, palette, cellPx, text, singleFrameHex: single.toString('hex'), beats };
});
fs.writeFileSync(path.join(OUT, 'style-vectors.json'), `${JSON.stringify({ burstId: BURST_ID, cases }, null, 1)}\n`);
