// Pictures of The Drowned Séance, Vespera's Effort Look (#157, design in #134
// section 1). Everything is computed from plain shapes and noise — zero Blizzard art.
// Written by: node companion/scripts/gen-effort-assets.mjs
import { SHEET, bakeSheet, bakeSheetSync } from './drowned_seance/veil.mjs';

const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, u) => a + (b - a) * u;
const sm = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const white = (a) => [255, 255, 255, clamp(a)];

// The veil sheet: nine depths of the drowned woman, two breaths each. Baked once,
// on worker threads when the generator asks for it first.
let sheet = null;
const veil = {
  w: SHEET,
  h: SHEET,
  bits: 24, // no plate needs alpha (#142)
  prepare: async () => { sheet ??= await bakeSheet(); },
  fn: (u, v) => {
    sheet ??= bakeSheetSync();
    const o = (Math.round(((v + 1) / 2) * SHEET - 0.5) * SHEET + Math.round(((u + 1) / 2) * SHEET - 0.5)) * 4;
    return [sheet[o], sheet[o + 1], sheet[o + 2], 1];
  },
};

// A ripple ring: hollow, with a soft crest near its edge.
const RING = [[0, 0], [0.62, 0], [0.86, 0.85], [0.93, 0.25], [1, 0]];
function ring(u, v) {
  const r = (Math.hypot(u, v) * 64) / 63;
  const i = RING.findIndex(([p]) => r <= p);
  if (i < 0) return white(0);
  const [p0, a0] = RING[Math.max(0, i - 1)], [p1, a1] = RING[i];
  return white(p1 > p0 ? lerp(a0, a1, (r - p0) / (p1 - p0)) : a1);
}

// A bubble: a thin skin, bright at the rim, with one glint.
function bead(u, v) {
  const x = (u * 16) / 15, y = (v * 16) / 15, q = Math.hypot(x, y);
  if (q >= 1) return white(0);
  return white(clamp(0.22 + 0.7 * q ** 5 + sm(0.3, 0.1, Math.hypot(x + 0.38, y + 0.4))) * clamp((1 - q) * 9));
}

// ---- The candle ----------------------------------------------------------------

// How much of the pixel box around (x, y) lies inside a polygon.
function cover(pts, x, y, dx, dy) {
  let hit = 0;
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const px = x + ((i - 1.5) / 4) * dx, py = y + ((j - 1.5) / 4) * dy;
    let inside = false;
    for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
      const [ax, ay] = pts[a], [bx, by] = pts[b];
      if ((by > py) !== (ay > py) && px < ((ax - bx) * (py - by)) / (ay - by) + bx) inside = !inside;
    }
    if (inside) hit++;
  }
  return hit / 16;
}
const steps = (n) => Array.from({ length: n + 1 }, (_, k) => k / n);
const cubic = (p0, p1, p2, p3) => steps(24).map((u) => {
  const w = 1 - u;
  return [0, 1].map((k) => w * w * w * p0[k] + 3 * w * w * u * p1[k] + 3 * w * u * u * p2[k] + u * u * u * p3[k]);
});

// The stub of wax, in art units from the middle of its foot: 4.4 wide, 3.8 high,
// rounded below, its top melted askew.
const WAX = [
  ...steps(24).map((u) => [2.2 * Math.cos(u * Math.PI), 1.2 * Math.sin(u * Math.PI)]),
  [-2.2, -3],
  ...steps(16).map((u) => {
    const w = 1 - u;
    return [w * w * -2.2 + 2 * w * u * -0.88 + u * u * 2.2, w * w * -3 + 2 * w * u * -4.4 + u * u * -3.8];
  }),
];
// Both wax pictures show a box of 6 x 6 units, the foot's middle 4.6 below its top.
const waxAt = (u, v) => [u * 3, v * 3 - 1.6];
const wax = (u, v) => {
  const [x, y] = waxAt(u, v);
  return white(cover(WAX, x, y, 6 / 32, 6 / 32));
};
// The light from above on the wax: full at the top, gone at the foot.
const waxlight = (u, v) => {
  const [x, y] = waxAt(u, v);
  return white(cover(WAX, x, y, 6 / 32, 6 / 32) * clamp(-y / 3.8));
};

// One tongue of flame, 7.4 high and 3.2 wide, drawn three times, one inside the other.
// The picture is a box of 4 x 8.4 units, the flame's foot 7.7 below its top.
const FLAME = [
  ...cubic([0, -7.4], [0.8, -4.44], [2.24, -2.22], [0, 0.4]),
  ...cubic([0, 0.4], [-2.24, -2.22], [-0.8, -4.44], [0, -7.4]),
];
const flame = (u, v) => white(cover(FLAME, u * 2, v * 4.2 - 3.5, 4 / 32, 8.4 / 64));

export const ASSETS = {
  drowned_seance_veil: veil,
  drowned_seance_ring: { w: 128, h: 128, fn: ring },
  drowned_seance_bead: { w: 32, h: 32, fn: bead },
  drowned_seance_wax: { w: 32, h: 32, fn: wax },
  drowned_seance_waxlight: { w: 32, h: 32, fn: waxlight },
  drowned_seance_flame: { w: 32, h: 64, fn: flame },
};
