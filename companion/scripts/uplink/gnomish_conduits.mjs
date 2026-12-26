// The shape of Fizzi's Uplink Style, Gnomish Blueprint Conduits (#147, design: #128 section 2):
// a blueprint circuit of 2-cell conduits and diamond capacitors, mirrored four ways round the
// Capstone. Ported from the prototype (archive/prototype/fizzi-sparkwrench). A pose is one pair
// of jumper bridges; everything else never moves.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 4;

// Everything below is drawn in one quadrant: (qx, qy) counts outwards from the Capstone's middle.
const mirrored = (qx, qy) => [[5 + qx, 4 + qy], [5 - qx, 4 + qy], [5 + qx, 3 - qy], [5 - qx, 3 - qy]];

// A stroke two cells wide through the points, each leg level, upright or at 45 degrees. A
// diagonal is widened sideways along its own direction, a level leg downwards (outwards).
function trace(...points) {
  return points.slice(1).flatMap(([x1, y1], leg) => {
    const [x0, y0] = points[leg];
    const dx = Math.sign(x1 - x0), dy = Math.sign(y1 - y0);
    const [wx, wy] = dx && dy ? [dx, 0] : dx ? [0, 1] : [1, 0];
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    return Array.from({ length: steps + 1 }, (_, s) => {
      const x = x0 + dx * s, y = y0 + dy * s;
      return [...mirrored(x, y), ...mirrored(x + wx, y + wy)];
    }).flat();
  });
}

// A capacitor node: a diamond ring two cells thick round a small plus.
function diamond(cx, cy, radius) {
  const out = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const m = Math.abs(dx) + Math.abs(dy);
      if (m === radius || m === radius - 1 || m <= 1) out.push(...mirrored(cx + dx, cy + dy));
    }
  }
  return out;
}

const conduits = () => [
  // the chamfered collar round the Capstone
  ...trace([11, 2], [11, 5], [6, 10], [2, 10]),
  // the level wing trunk and its capacitor
  ...trace([13, 3], [27, 3], [36, 12], [52, 12]), ...diamond(59, 12, 6),
  // the diagonal spine, its capacitor and the spur beyond it
  ...trace([11, 11], [26, 26]), ...diamond(33, 33, 6), ...trace([40, 33], [49, 33], [55, 39]),
  // the upright crown conduit and its capacitor
  ...trace([4, 12], [4, 24], [14, 34], [14, 46]), ...diamond(14, 53, 5),
];

// The jumper bridges: one pair per pose.
const JUMPERS = [
  [[[20, 12], [25, 17]], [[23, 45], [29, 45]]],
  [[[18, 26], [24, 26]], [[44, 20], [50, 20]]],
  [[[10, 38], [10, 44]], [[37, 22], [43, 22]]],
  [[[24, 11], [30, 11]], [[24, 39], [30, 45]]],
];

export const cells = (pose) => [...conduits(), ...JUMPERS[pose].flatMap((bridge) => trace(...bridge))];

// Ornament pictures. Their sizes in cells are repeated in gnomish_conduits.lua, which places them.

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));
// A colour to be tinted with the Arc-White swatch (224, 250, 255), so that it shows as `rgb`.
const onWhite = (rgb) => rgb.map((c, i) => Math.min(255, Math.round((c * 255) / [224, 250, 255][i])));
// `top` over `bottom`, both [r, g, b, a].
const over = (bottom, top) => {
  const a = top[3] + bottom[3] * (1 - top[3]);
  if (!a) return bottom;
  return [...[0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a), a];
};

// The Riveted Relay Core's bezel, BEZEL_W x BEZEL_H cells round the middle of the Capstone: an
// octagonal plate with a steel rim, a brass ring inside it and a cyan bolt in each corner.
const BEZEL_W = 18, BEZEL_H = 16;
const PLATE = { halfW: 8.5, halfH: 7, chamfer: 3, rim: 0.75 };
const BRASS = { halfW: 6.9, halfH: 5.4, width: 0.45, alpha: 0.75 };
const BOLT = { x: 5.95, y: 4.45, radius: 0.75, hole: 0.35 };
const PLATE_COLOUR = onWhite([12, 19, 25]), RIM_COLOUR = onWhite([115, 184, 204]);
const BRASS_COLOUR = onWhite([205, 162, 86]), BOLT_COLOUR = onWhite([94, 238, 255]), HOLE_COLOUR = onWhite([9, 16, 22]);

function bezel(x, y, texel) {
  const ax = Math.abs(x), ay = Math.abs(y);
  // cells inside the plate's edge, negative outside it
  const inside = Math.min(PLATE.halfW - ax, PLATE.halfH - ay, (PLATE.halfW - ax + PLATE.halfH - ay - PLATE.chamfer) / Math.SQRT2);
  const ring = Math.max(ax - BRASS.halfW, ay - BRASS.halfH); // cells outside the brass ring's path
  const bolt = Math.hypot(ax - BOLT.x, ay - BOLT.y);
  return [
    [...RIM_COLOUR, coverage(PLATE.rim / 2 - Math.abs(inside), texel)],
    [...BRASS_COLOUR, BRASS.alpha * coverage(BRASS.width / 2 - Math.abs(ring), texel)],
    [...BOLT_COLOUR, coverage(BOLT.radius - bolt, texel)],
    [...HOLE_COLOUR, coverage(BOLT.hole - bolt, texel)],
  ].reduce(over, [...PLATE_COLOUR, coverage(inside, texel)]);
}

// A current pulse: a haze 10 cells wide with a bright heart of one cell, and an empty edge.
const MOTE_CELLS = 12;
const HAZE_RADIUS = 5, HAZE_ALPHA = 0.72, HEART_ALPHA = 0.9;
const HAZE_COLOUR = onWhite([72, 232, 255]), HEART_COLOUR = onWhite([232, 254, 255]);

export const ASSETS = {
  gnomish_conduits_bezel: {
    w: 128, h: 128,
    fn: (u, v) => bezel((u * BEZEL_W) / 2, (v * BEZEL_H) / 2, BEZEL_W / 128),
  },
  // 64 texels keep the heart sharp at 4 px a cell.
  gnomish_conduits_mote: {
    w: 64, h: 64,
    fn: (u, v) => {
      const x = (u * MOTE_CELLS) / 2, y = (v * MOTE_CELLS) / 2;
      const texel = MOTE_CELLS / 64;
      const heart = coverage(0.5 - Math.abs(x), texel) * coverage(0.5 - Math.abs(y), texel);
      const haze = SHARED_ASSETS.glow.fn(x / HAZE_RADIUS, y / HAZE_RADIUS)[3] * HAZE_ALPHA;
      const colour = HAZE_COLOUR.map((c, i) => c + (HEART_COLOUR[i] - c) * heart);
      return [...colour, haze + (HEART_ALPHA - haze) * heart];
    },
  },
};
