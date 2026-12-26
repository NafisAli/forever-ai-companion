// What Fizzi's Uplink Style, Gnomish Blueprint Conduits (#147), promises on top of the checks
// every style gets: its Capstone carries the Beat number where the capture helper looks, and its
// bezel picture keeps clear of the data cells.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { capstoneSignature, beatCells, locate } from '../src/uplink/rune-halo.js';
import { LuaSession, RUNE_HALO_FILES, compositeRects, parseRects, wowMock } from './rune-halo-harness.js';

const STYLE = 'gnomish_conduits';
const BEZEL = path.join(import.meta.dirname, '..', '..', 'addon', 'ForeverAICompanion', 'assets', 'uplink', `${STYLE}_bezel.tga`);

// Casts n Beats at 2 px per cell and hands back what `look` (Lua) returns in each hold.
function holds(n, look) {
  const s = new LuaSession(RUNE_HALO_FILES, wowMock());
  s.run(`ns.db = { runeCellPx = 2 }; SET_PERSONA("test", "cyan", "${STYLE}")`);
  return s.run(`
    local list, out, done = {}, {}, nil
    for j = 0, ${n - 1} do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      TICK(1 / 60)
      local p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = (function() ${look} end)() end
    end
    assert(done == true)
    RESULT = table.concat(out, "\\n")`).split('\n');
}

test('two Beats in a row get different Capstone signatures, read off the screen', () => {
  const signatures = holds(6, 'return DUMP_HALO()').map((dump) => {
    const img = compositeRects(parseRects(dump), 1920, 1080);
    const at = locate(img);
    return capstoneSignature(img, at.x, at.y, at.cell);
  });
  assert.equal(signatures.length, 6);
  for (let i = 1; i < signatures.length; i++) assert.notEqual(signatures[i], signatures[i - 1], `Beat ${i}`);
});

test('no data cell sits on the bezel picture', () => {
  // Where the addon puts the picture, in cells from the Capstone's (0, 0).
  const [left, top, width, height] = holds(1, `
    local rh, toPx = ns.RuneHalo, EFF_SCALE(ns.RuneHalo.root)
    local x0, y0 = REL_ROOT(rh.rig.capCells[1])
    local found
    WALK_HALO_TEXTURES(function(t)
      if t._path and t._path:find("${STYLE}_bezel", 1, true) then
        local x, y = REL_ROOT(t)
        found = table.concat({ (x - x0) * toPx / 2, (y0 - y) * toPx / 2, t._w * toPx / 2, t._h * toPx / 2 }, ",")
      end
    end)
    return found`)[0].split(',').map(Number);
  assert.ok(width > 11 && height > 8, `a bezel round the Capstone, ${width} x ${height} cells`);

  const file = fs.readFileSync(BEZEL);
  const w = file.readUInt16LE(12), h = file.readUInt16LE(14);
  const painted = (x, y) => file[18 + (y * w + x) * 4 + 3] > 0; // top-down, BGRA
  // The cells the picture paints anything into.
  const covered = new Set();
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      if (!painted(tx, ty)) continue;
      for (const x of [left + (tx / w) * width, left + ((tx + 1) / w) * width - 1e-9]) {
        for (const y of [top + (ty / h) * height, top + ((ty + 1) / h) * height - 1e-9]) covered.add(`${Math.floor(x)},${Math.floor(y)}`);
      }
    }
  }
  assert.ok(covered.has('5,-2') && covered.has('-2,4'), 'it frames the Capstone');
  for (let phase = 0; phase < 4; phase++) {
    const on = beatCells({ style: STYLE, phase, seed: 0 })[0].mask.filter(([x, y]) => covered.has(`${x},${y}`));
    assert.deepEqual(on, [], `phase ${phase}`);
  }
});
