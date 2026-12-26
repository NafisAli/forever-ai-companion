// The whole drawing path of an Uplink Style (#143): the addon's real Lua builds and plays a
// cast, its visible textures are composited over snow, saved as a TGA and read back by the
// companion. Every data cell must come back with the colour the addon meant.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseFrame } from '../src/uplink/grid.js';
import { decodeTGA } from '../src/uplink/image.js';
import { PALETTES, decodeRuneHalo, frameV1, parseBeat, splitBeats } from '../src/uplink/rune-halo.js';
import { encodeTGA } from './helpers.js';
import { HEX_LUA, LuaSession, RUNE_HALO_FILES, compositeRects, parseRects, wowMock } from './rune-halo-harness.js';

const SHORT = '{"id":"1","cancel":true}';
const LONG = JSON.stringify({ id: '17630000001234', question: Array.from({ length: 160 }, (_, i) => (i * 7919).toString(36)).join(' ') });

const session = () => new LuaSession(RUNE_HALO_FILES, `${wowMock()}${HEX_LUA}
  -- Plays a cast to its end and returns one "symbols TAB picture" line per hold.
  function CAST(frames)
    local list, out, seen, done = {}, {}, {}, nil
    for i, hex in ipairs(frames) do list[i] = ns.RuneHalo:BuildBeat(FROM_HEX(hex), i - 1) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      TICK(0.04)
      local p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames == 3 and not seen[p.beat] then
        seen[p.beat] = true
        local syms = {}
        for _, sl in ipairs(list[p.beat].slots) do syms[#syms + 1] = table.concat(sl.syms) end
        out[#out + 1] = table.concat(syms) .. "\\t" .. DUMP_HALO()
      end
    end
    assert(done == true)
    return table.concat(out, "\\n")
  end`);

const symbolsOf = (bytes, bits) => {
  const s = Array.from(bytes, (b) => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: Math.floor(s.length / bits) }, (_, i) => parseInt(s.slice(i * bits, (i + 1) * bits), 2)).join('');
};

test('the Lua still builds the golden Beats cell for cell', () => {
  const { cases } = JSON.parse(fs.readFileSync(new URL('./fixtures/rune-halo/style-vectors.json', import.meta.url), 'utf8'));
  const s = session();
  for (const c of cases) {
    for (const b of c.beats) {
      const ours = s.run(`
        local style = ns.RuneHalo:Style("${c.style}")
        local built = ns.RuneHalo:BuildBeat(FROM_HEX("${b.frameHex}"), ${b.index}, nil, { style = style, depth = ${c.depth} })
        local cells = {}
        for _, k in ipairs(built.key) do cells[#cells + 1] = table.concat(k, ",") end
        KEYS = #cells
        for _, sl in ipairs(built.slots) do
          for n, sym in ipairs(sl.syms) do cells[#cells + 1] = (sl.x + sl.mask[n][1]) .. "," .. (sl.y + sl.mask[n][2]) .. "," .. sym end
        end
        RESULT = table.concat(cells, ";")`).split(';');
      const golden = b.cells.split(';');
      assert.equal(ours.length, golden.length, b.tga);
      // The filler after the frame is not part of the contract, only where it sits.
      const carried = Number(s.run('RESULT = KEYS')) + Math.ceil((b.frameHex.length * 4) / (c.depth === 8 ? 3 : 2));
      const known = (cells) => cells.map((v, i) => (i < carried ? v : v.replace(/,\d+$/, '')));
      assert.deepEqual(known(ours), known(golden), b.tga);
    }
  }
});

for (const depth of [4, 8]) {
  test(`every palette at ${depth}c: Lua to TGA to Node without one wrong colour, for one Beat and for several`, () => {
    const s = session();
    s.run(`ns.db = {}; assert(ns.RuneHalo:SetDepth(${depth}))`);
    for (const palette of Object.keys(PALETTES)) {
      s.run(`SET_PERSONA("test", "${palette}")`);
      for (const text of [SHORT, LONG]) {
        const beats = splitBeats(frameV1(text), 0xa5c3, { depth });
        assert.equal(beats.length > 1, text === LONG);
        const holds = s.run(`RESULT = CAST({ ${beats.map((b) => `"${b.frame.toString('hex')}"`).join(',')} })`).split('\n');
        assert.equal(holds.length, beats.length);
        const chunks = holds.map((line, j) => {
          const who = `${palette} Beat ${j} of ${beats.length}`;
          const [syms, dump] = line.split('\t');
          const dec = decodeRuneHalo(decodeTGA(encodeTGA(compositeRects(parseRects(dump), 1920, 1080))));
          assert.deepEqual(dec.header, { style: 'titan_halo', rev: 0, depth, phase: j, seed: (11 + 7 * j) % 64, paramA: 0, paramB: 0 }, who);
          const read = symbolsOf(dec.bytes, depth === 8 ? 3 : 2);
          assert.ok(syms.length >= 1280 && syms.length - read.length < 8, `${who}: ${read.length} of ${syms.length} cells read`);
          assert.equal(read, syms.slice(0, read.length), who);
          const payload = parseFrame(dec.bytes);
          return beats.length === 1 ? payload : parseBeat(payload).chunk;
        });
        const whole = Buffer.concat(chunks);
        assert.equal((beats.length === 1 ? whole : parseFrame(whole)).toString('utf8'), text, palette);
      }
    }
  });
}
