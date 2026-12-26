// What #149 asks of Sylvara's Uplink Style beyond uplink-style-expected.test.js: the glaive is
// seen to turn, so six Beats in a row show six different poses, 20 degrees apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LuaSession, RUNE_HALO_FILES, wowMock } from './rune-halo-harness.js';

const AXIS = [5, 2]; // the glaive turns about the middle of the Capstone
const STEP = 20;

// The data cells the addon shows in the hold of each Beat of an n-Beat cast, as sets of "x,y"
// in cells from the Capstone origin.
function shownPerBeat(n) {
  const s = new LuaSession(RUNE_HALO_FILES, `${wowMock()}
  function CELLS()
    local rh, out = ns.RuneHalo, {}
    local toPx, opts = EFF_SCALE(rh.root), rh.playing.opts
    WALK_HALO_TEXTURES(function(t, f)
      if not (t._shown and IS_VISIBLE(f) and t._layer == "OVERLAY") or f == rh.rig.cap then return end
      local x, y = REL_ROOT(t)
      out[#out + 1] = math.floor((x * toPx - opts.kx) / 2 + 0.5) .. "," .. math.floor((-y * toPx - opts.ky) / 2 + 0.5)
    end)
    return table.concat(out, " ")
  end`);
  return s.run(`
    ns.db = { runeCellPx = 2 }
    SET_PERSONA("test", "emerald", "moonglaive_star")
    local list, out, done = {}, {}, false
    for j = 0, ${n - 1} do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function() done = true end }))
    while not done do
      TICK(1 / 60)
      local p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = CELLS() end
    end
    RESULT = table.concat(out, "\\n")`).split('\n').map((line) => new Set(line.split(' ')));
}

// The share of `cells` that, turned by `degrees` (clockwise on screen), land within a cell and a
// half of a cell of `other`. The four-point stars keep their points upright, so not quite all do.
function lands(cells, other, degrees) {
  const a = (degrees * Math.PI) / 180;
  let hits = 0;
  for (const cell of cells) {
    const [x, y] = cell.split(',').map(Number).map((v, i) => v - AXIS[i]);
    const tx = Math.round(AXIS[0] + x * Math.cos(a) - y * Math.sin(a));
    const ty = Math.round(AXIS[1] + x * Math.sin(a) + y * Math.cos(a));
    if ([-1, 0, 1].some((dx) => [-1, 0, 1].some((dy) => other.has(`${tx + dx},${ty + dy}`)))) hits++;
  }
  return hits / cells.size;
}

test('moonglaive_star: six Beats in a row show six different poses, each the last one turned 20 degrees', () => {
  const beats = shownPerBeat(12);
  assert.equal(beats.length, 12);
  const looks = beats.map((cells) => [...cells].sort().join(' '));
  for (let j = 0; j + 6 <= beats.length; j++) assert.equal(new Set(looks.slice(j, j + 6)).size, 6, `Beats ${j}..${j + 5}`);
  for (let j = 1; j < beats.length; j++) {
    const turned = lands(beats[j - 1], beats[j], STEP);
    assert.ok(turned > 0.97, `Beat ${j} is Beat ${j - 1} turned ${STEP} degrees: ${turned}`);
    for (const other of [-STEP, 0, 2 * STEP]) {
      const wrong = lands(beats[j - 1], beats[j], other);
      assert.ok(wrong < 0.9, `Beat ${j} is not Beat ${j - 1} turned ${other} degrees: ${wrong}`);
    }
  }
});
