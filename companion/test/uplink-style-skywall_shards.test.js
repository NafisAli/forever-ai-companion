// What #150 asks of Veyra's Uplink Style beyond uplink-style-expected.test.js: her six wings
// ripple outwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LuaSession, RUNE_HALO_FILES, wowMock } from './rune-halo-harness.js';

const OVERLAY = 4;

// The read cells on screen in the second frame of each hold of an n-Beat cast, in cells from the
// Capstone's (0, 0).
function holds(n) {
  const s = new LuaSession(RUNE_HALO_FILES, `${wowMock()}
  function CELLS()
    local rh, out = ns.RuneHalo, {}
    local opts, toPx = rh.playing.opts, EFF_SCALE(rh.root)
    WALK_HALO_TEXTURES(function(t, f)
      if not (t._shown and IS_VISIBLE(f) and (LAYER_ORDER_MAP[t._layer] or 3) == ${OVERLAY}) then return end
      local x, y = REL_ROOT(t)
      out[#out + 1] = math.floor((x * toPx - opts.kx) / 2 * 100 + 0.5) / 100 .. "," .. math.floor((-y * toPx - opts.ky) / 2 * 100 + 0.5) / 100
    end)
    return table.concat(out, ";")
  end`);
  return s.run(`
    ns.db = { runeCellPx = 2 }
    SET_PERSONA("test", "gold", "skywall_shards")
    local list, out, done = {}, {}, nil
    for j = 0, ${n - 1} do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      TICK(1 / 60)
      local p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = CELLS() end
    end
    assert(done == true)
    RESULT = table.concat(out, "\\n")`).split('\n').map((line) => line.split(';').map((cell) => {
    const [x, y] = cell.split(',').map(Number);
    return { x, y };
  }));
}

// #150: on the row of the belt, away from the Capstone, lie only the tips of Veyra's six wings.
// A tip is 36, 56 or 72 cells from x = 5 (and two cells thick). Each Beat one wing is 3 cells
// further out, inner to outer, then the middle one is 2 cells further in (#132 section 2.1).
test('skywall_shards: the wings ripple outwards, one step per Beat', () => {
  const tips = holds(12).map((shown) => {
    const xs = new Set(shown.filter((t) => t.y === 2 && Math.abs(t.x - 5) > 12).map((t) => t.x));
    // The outer ends of the runs of cells on one side (-1 left, 1 right), inner wing first.
    const ends = (side) => [...xs].filter((x) => side * (x - 5) > 0 && !xs.has(x + side)).sort((a, b) => side * (a - b));
    return { left: ends(-1), right: ends(1) };
  });
  const steps = [
    { left: [-34, -51, -67], right: [45, 62, 78] },
    { left: [-31, -54, -67], right: [42, 65, 78] },
    { left: [-31, -51, -70], right: [42, 62, 81] },
    { left: [-31, -49, -67], right: [42, 60, 78] },
  ];
  assert.deepEqual(tips, [...steps, ...steps, ...steps]);
});
