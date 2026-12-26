// The shape of Veyra's Uplink Style, Skywall Shards (#150, design: #132 section 2): a crystal
// spire above and below the Capstone, three pairs of swept wings beside it and four diamond
// chimes in the corners. Ported from the prototype (archive/prototype/veyra-windcaller, variant
// A). A pose moves one wing pair out (or the middle one back), stretches or shortens the spire
// and shifts the chimes. Nothing comes near the Capstone, so nothing is clipped.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 4;

// Everything is mirrored about x = 5, the middle of the Capstone, and centred on y = 2.
const AXIS_X = 5, AXIS_Y = 2;

// Per pose: how much further from the Capstone the two halves of the spire and the chimes are,
// and each wing pair (inner, middle, outer).
const SPIRE_PULSE = [0, 2, 0, -1];
const CHIME_SHIFT = [-1, 0, 1, 2];
const RIPPLE = [[3, 0, 0], [0, 3, 0], [0, 0, 3], [0, -2, 0]];

// One half of the spire: two nested diamonds and the ridge through them, `reach` from y = 2.
const SPIRE = { reach: 39, ridge: 22, outer: [13, 24, 2], inner: [6, 13, 1] };

// Inner to outer: where a wing starts, how far its tip reaches and its half height. The inner
// bevel is a second, thinner chevron inside it; both end in a bar along the belt row.
const WINGS = [{ root: 22, tip: 36, h: 40 }, { root: 41, tip: 56, h: 31 }, { root: 59, tip: 72, h: 20 }];
const BEVEL = { root: 5, tip: 6, height: 0.68 };

// Where the upper and lower chimes hang, from (5, 2).
const CHIMES = [[-42, -46], [42, -46], [-42, 48], [42, 48]];
const CHIME = { rx: 6, ry: 9, thick: 2, heart: 1.8 };

// A line, `thick` cells wide towards the right and downwards.
function line(x0, y0, x1, y1, thick) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.6));
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const x = Math.round(x0 + (x1 - x0) * u), y = Math.round(y0 + (y1 - y0) * u);
    for (let dy = 0; dy < thick; dy++) for (let dx = 0; dx < thick; dx++) out.push([x + dx, y + dy]);
  }
  return out;
}

const diamond = (cx, cy, rx, ry, thick) => [
  [cx, cy - ry], [cx + rx, cy], [cx, cy + ry], [cx - rx, cy],
].flatMap(([x, y], i, corners) => line(x, y, ...corners[(i + 1) % 4], thick));

function disc(cx, cy, r) {
  const out = [];
  for (let dy = -Math.ceil(r); dy <= Math.ceil(r); dy++) {
    for (let dx = -Math.ceil(r); dx <= Math.ceil(r); dx++) if (dx * dx + dy * dy <= r * r) out.push([cx + dx, cy + dy]);
  }
  return out;
}

// `side` is -1 above the Capstone, 1 below it.
function spire(side, pulse) {
  const y = AXIS_Y + side * (SPIRE.reach + pulse);
  return [
    ...diamond(AXIS_X, y, ...SPIRE.outer),
    ...diamond(AXIS_X, y, ...SPIRE.inner),
    ...line(AXIS_X, y - SPIRE.ridge, AXIS_X, y + SPIRE.ridge, 1),
  ];
}

// One chevron, pointing away from the Capstone on `side` (-1 left, 1 right).
function chevron(side, root, tip, h, thick) {
  const rootX = AXIS_X + side * root, tipX = AXIS_X + side * tip;
  return [...line(rootX, AXIS_Y - h, tipX, AXIS_Y, thick), ...line(tipX, AXIS_Y, rootX, AXIS_Y + h, thick)];
}

function wing(side, { root, tip, h }, out) {
  const bevelTip = tip + out - BEVEL.tip;
  return [
    ...chevron(side, root + out, tip + out, h, 2),
    ...chevron(side, root + out - BEVEL.root, bevelTip, Math.round(h * BEVEL.height), 1),
    ...line(AXIS_X + side * bevelTip, AXIS_Y, AXIS_X + side * (tip + out), AXIS_Y, 2),
  ];
}

function chime(dx, dy, shift) {
  const x = AXIS_X + dx, y = AXIS_Y + dy + shift * Math.sign(dy);
  return [...diamond(x, y, CHIME.rx, CHIME.ry, CHIME.thick), ...disc(x, y, CHIME.heart)];
}

export function cells(pose) {
  return [
    ...spire(-1, SPIRE_PULSE[pose]),
    ...spire(1, SPIRE_PULSE[pose]),
    ...WINGS.flatMap((w, i) => [-1, 1].flatMap((side) => wing(side, w, RIPPLE[pose][i]))),
    ...CHIMES.flatMap(([dx, dy]) => chime(dx, dy, CHIME_SHIFT[pose])),
  ];
}

// Ornament pictures. Their sizes in cells are repeated in skywall_shards.lua, which places them.

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));

// The wave: the outline of a diamond whose corners are WAVE_REACH from the middle of the picture
// (-1..1). The addon stretches it to the wave's size, so the line grows with it.
const WAVE_REACH = 0.9;
const WAVE_LINE = 0.0154; // its width, in the picture's units: 0.7 cells when 41 cells wide each way

const MOTE_CELLS = 12; // a glow 10 cells wide, with an empty edge
const MOTE_GLOW = 5;
const MOTE_ALPHA = { haze: 0.48, heart: 0.8 };
// The mote's colours, divided by the silver swatch (234, 244, 255) that tints it.
const MOTE_HAZE = [214, 240, 255], MOTE_HEART = [246, 255, 255];

export const ASSETS = {
  skywall_shards_wave: {
    w: 256, h: 256,
    fn: (u, v) => {
      const distance = Math.abs(Math.abs(u) + Math.abs(v) - WAVE_REACH) / Math.SQRT2;
      return [255, 255, 255, coverage(WAVE_LINE / 2 - distance, 2 / 256)];
    },
  },
  // A soft haze with a bright heart one cell wide. 64 texels keep the heart sharp at 4 px a cell.
  skywall_shards_mote: {
    w: 64, h: 64,
    fn: (u, v) => {
      const texel = MOTE_CELLS / 64;
      const x = (u * MOTE_CELLS) / 2, y = (v * MOTE_CELLS) / 2;
      const heart = coverage(0.5 - Math.abs(x), texel) * coverage(0.5 - Math.abs(y), texel);
      const haze = SHARED_ASSETS.glow.fn(x / MOTE_GLOW, y / MOTE_GLOW)[3] * MOTE_ALPHA.haze;
      const colour = MOTE_HAZE.map((c, i) => c + (MOTE_HEART[i] - c) * heart);
      return [...colour, haze + (MOTE_ALPHA.heart - haze) * heart];
    },
  },
};
