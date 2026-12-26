// What Korgath's Uplink Style, Crossed War-Axes (#151), needs beyond the shared Uplink Style
// tests: its four poses differ in how many cells they have (2,696 to 2,890), so every Beat of a
// cast has room for another number of bytes, and no cell belongs to one pose alone.
// The numbers and digests here are from the prototype (archive/prototype/korgath-ironbrow,
// variant B), not from the generator.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseFrame } from '../src/uplink/grid.js';
import { buildCapstoneCells, capacityBytes, decodeRuneHalo, parseBeat } from '../src/uplink/rune-halo.js';
import { addon } from './halo-addon.js';

const STYLE = 'crossed_war_axes';
// Per pose, in the prototype's order: its data cells, and a digest of exactly which they are.
const POSES = [
  { cells: 2696, digest: 'ae942a8256858df8' },
  { cells: 2890, digest: 'e9a819be90ff8b0c' },
  { cells: 2716, digest: '5ccc78e361054e06' },
  { cells: 2884, digest: 'b64a501ddb895e9f' },
];
const digest = (cells) => crypto.createHash('sha1').update([...cells].sort().join(' ')).digest('hex').slice(0, 16);

const QUESTION = `Where is ${Array.from({ length: 1000 }, (_, i) => ((i * 7919 * 7919) % 999983).toString(36)).join(' ')}?`;

function korgath(depth) {
  // The OVERLAY cells on screen, in cells from the Capstone's (0, 0).
  const a = addon(`
    function READ_CELLS()
      local rh, out = ns.RuneHalo, {}
      local o, toPx = rh.playing.opts, EFF_SCALE(rh.root)
      WALK_HALO_TEXTURES(function(t, f)
        if not (t._shown and IS_VISIBLE(f) and t._layer == "OVERLAY") then return end
        local x, y = REL_ROOT(t)
        out[#out + 1] = math.floor((x * toPx - o.kx) / o.cellPx + 0.5) .. "," .. math.floor((-y * toPx - o.ky) / o.cellPx + 0.5)
      end)
      return table.concat(out, " ")
    end`);
  a.run(`ns.Personas:Set("korgath"); assert(ns.RuneHalo:SetDepth(${depth})); RESULT = "ok"`);
  return a;
}

test('over one long cast the screen shows the four poses of the prototype, one per Beat, in its order', () => {
  const a = korgath(8);
  a.ask(QUESTION);
  const shown = a.run(`
    local out, seen = {}, {}
    while ns.RuneHalo.playing do
      STEP()
      local p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames == 3 and not seen[p.beat] then
        seen[p.beat] = true
        out[#out + 1] = READ_CELLS()
      end
    end
    RESULT = table.concat(out, "\\n")`).split('\n');
  assert.ok(shown.length >= 5, `${shown.length} Beats`);
  const capstone = new Set(buildCapstoneCells({ style: STYLE, depth: 8, phase: 0, seed: 0 }).map(([x, y]) => `${x},${y}`));
  shown.forEach((frame, j) => {
    const data = frame.split(' ').filter((c) => !capstone.has(c));
    assert.deepEqual({ cells: data.length, digest: digest(data) }, POSES[j % 4], `Beat ${j}`);
  });
});

for (const depth of [4, 8]) {
  test(`a long message arrives whole at ${depth}c: every Beat carries what its own pose has room for, no more and no less`, () => {
    const a = korgath(depth);
    a.ask(QUESTION);
    const holds = a.capture();
    // Beats 0 and 1 are the smallest and the largest pose, so both take part.
    assert.ok(holds.length >= 5, `${holds.length} Beats`);
    const chunks = holds.map(({ img }, j) => {
      const { header, bytes } = decodeRuneHalo(img);
      assert.deepEqual([header.style, header.phase, header.depth], [STYLE, j, depth]);
      const room = Math.floor((POSES[j % 4].cells * (depth === 8 ? 3 : 2)) / 8);
      assert.equal(bytes.length, room, `Beat ${j}: the companion reads the pose's own room`);
      assert.equal(capacityBytes(j, { style: STYLE, depth }), room, `Beat ${j}: and expects it`);
      assert.equal(a.run(`RESULT = tostring(ns.RuneHalo:CapacityBytes(${j}))`), String(room), `Beat ${j}: as the addon does`);
      const { chunk, count } = parseBeat(parseFrame(bytes));
      assert.equal(count, holds.length);
      // 12 bytes of framing and a 6-byte Beat header: every Beat but the last is full to the byte.
      if (j < count - 1) assert.equal(chunk.length, room - 18, `Beat ${j} is full`);
      else assert.ok(chunk.length > 0 && chunk.length <= room - 18, `the last Beat: ${chunk.length} of ${room - 18}`);
      return chunk;
    });
    assert.equal(JSON.parse(parseFrame(Buffer.concat(chunks)).toString('utf8')).question, QUESTION);
  });
}
