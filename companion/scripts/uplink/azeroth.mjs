// The shape of Torga's Uplink Style, Azeroth (#146, design: #135 section 2): the world map as
// solid shapes, with the Capstone where the Maelstrom is. Ported from the prototype
// (archive/prototype/torga-earthspeaker). A pose is a quarter turn of the sun and the moon and
// 30 degrees of the whirlpool. Ring, land and isles never move.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 4;

// Everything is drawn around (5, 1), the middle of the Capstone; all maths below is relative to
// it. The whirlpool starts 11.5 cells out, which keeps every cell clear of the Capstone.
const AXIS_X = 5, AXIS_Y = 1;
const REACH = 57; // no shape goes further than the tips of the sun's rays

const SUN_ORBIT = 65;
const RING = { inner: 48.8, outer: 50.4 };
const LAND_EDGE = 46.2; // nothing inside the ring comes closer to it than this
const MAELSTROM = { inner: 11.5, outer: 20 };
const MAP_SCALE = 0.915;
const COAST_TRIM = 1.15;

const CONTINENTS = [
  // Kalimdor
  [[-36, -30], [-31, -34], [-25, -33], [-21, -29], [-23, -25], [-18, -23], [-16, -19], [-20, -17], [-24, -16], [-25, -11], [-23, -6], [-24, -1], [-20, 3], [-18, 7], [-22, 10], [-21, 14], [-18, 19], [-20, 26], [-24, 31], [-29, 34], [-35, 33], [-38, 28], [-37, 22], [-40, 18], [-44, 13], [-43, 6], [-39, 3], [-42, -2], [-46, -6], [-42, -11], [-38, -14], [-40, -19], [-38, -25]],
  // Eastern Kingdoms
  [[33, -34], [37, -36], [40, -32], [38, -27], [42, -22], [40, -17], [35, -15], [37, -11], [33, -8], [31, -5], [35, -3], [41, -2], [44, 3], [40, 7], [37, 10], [38, 15], [35, 19], [38, 23], [39, 29], [35, 33], [32, 29], [30, 26], [29, 32], [26, 38], [23, 35], [24, 28], [20, 25], [21, 20], [26, 17], [24, 12], [20, 8], [21, 2], [25, -2], [27, -6], [24, -10], [22, -15], [18, -19], [19, -25], [24, -28], [29, -27], [31, -31]],
  // Northrend
  [[-20, -37], [-22, -41], [-17, -45], [-9, -48], [0, -49], [9, -48], [15, -45], [19, -42], [20, -37], [17, -33], [12, -35], [7, -38], [1, -37], [-4, -34], [-9, -36], [-14, -34]],
  // Pandaria
  [[-13, 37], [-7, 32], [2, 31], [9, 33], [14, 37], [11, 42], [5, 46], [-4, 47], [-10, 44], [-14, 41]],
];
// [x, y, radius]
const ISLES = [[-41, -31, 3.2], [-2, -24, 3.4], [3, -22, 2.2], [14, 23, 2.4], [-12, 23, 2.8], [-47, -14, 2.2], [46, 13, 2.2]];
const THANDOL_STRAIT = [[20, -6.6], [38, -6.6]];

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smoothstep = (a, b, v) => { const u = clamp01((v - a) / (b - a)); return u * u * (3 - 2 * u); };
const mod = (a, b) => ((a % b) + b) % b;

function insidePolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distanceToSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const u = clamp01(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1));
  return Math.hypot(x - ax - u * dx, y - ay - u * dy);
}

const distanceToCoast = (points, x, y) => Math.min(...points.map((p, i) => distanceToSegment(x, y, points.at(i - 1), p)));

// A disc with eight rays.
function sun(dx, dy) {
  const r = Math.hypot(dx, dy);
  if (r < 5) return true;
  const fromRay = Math.abs(mod(Math.atan2(dy, dx) / (Math.PI / 4) + 0.5, 1) - 0.5) * (Math.PI / 4) * r;
  return r > 6.8 && r < 10.6 && fromRay < 1;
}

// A crescent: inside one circle, outside another.
const moon = (dx, dy) => Math.hypot(dx, dy) < 7.4 && Math.hypot(dx - 3.4, dy + 2.4) > 6.2;

// The sun starts at the upper left, the moon opposite it; a quarter turn per pose.
function skyBody(shape, x, y, quarter) {
  const angle = -Math.PI * 0.75 + (quarter * Math.PI) / 2;
  return shape(x - Math.cos(angle) * SUN_ORBIT, y - Math.sin(angle) * SUN_ORBIT);
}

// Three thin spiral arms that thin out towards the rim.
function whirlpool(r, angle, pose) {
  const across = mod((angle / (Math.PI * 2)) * 3 - Math.log(r / 11) * 2.1 + pose * 0.25, 1);
  return across < 0.3 * (1 - smoothstep(14, MAELSTROM.outer, r) * 0.55);
}

// The continents, with a small fixed wobble of the coasts, and the isles around them.
function land(x, y) {
  const wobble = (0.9 * Math.sin(x * 0.83 + y * 0.31) + 0.7 * Math.sin(y * 1.07 - x * 0.45 + 2)) * 0.55;
  const mx = x / MAP_SCALE + wobble, my = y / MAP_SCALE + wobble * 0.7;
  const continent = CONTINENTS.find((points) => insidePolygon(points, mx, my));
  if (continent) return distanceToCoast(continent, mx, my) > COAST_TRIM && distanceToSegment(mx, my, ...THANDOL_STRAIT) >= 1.3;
  return ISLES.some(([ix, iy, radius]) => Math.hypot(mx - ix, my - iy) < radius - 0.4);
}

function isCell(x, y, pose) {
  const r = Math.hypot(x, y);
  if (r > RING.outer) return skyBody(sun, x, y, pose) || skyBody(moon, x, y, pose + 2);
  if (r > RING.inner && r < RING.outer) return true;
  if (r > LAND_EDGE || r < MAELSTROM.inner) return false;
  if (r < MAELSTROM.outer) return whirlpool(r, Math.atan2(y, x), pose);
  return land(x, y);
}

export function cells(pose) {
  const out = [];
  for (let y = -REACH; y <= REACH; y++) {
    for (let x = -REACH; x <= REACH; x++) if (isCell(x, y, pose)) out.push([AXIS_X + x, AXIS_Y + y]);
  }
  return out;
}

// Ornament pictures. Their sizes in cells are repeated in azeroth.lua, which places them.
const ARC_CELLS = 116; // room for the arc to turn in
const ARC = { radius: 54, width: 1.4, sweep: 2.2 };
const MOTE_CELLS = 12; // a glow 10 cells wide, with an empty edge
const MOTE_GLOW = 5;
const MOTE_ALPHA = { haze: 0.52, heart: 0.85 };
// The mote's colours, divided by the bone swatch (248, 246, 236) that tints it.
const MOTE_HAZE = [255, 249, 225], MOTE_HEART = [255, 255, 231];

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => clamp01(inside / texel + 0.5);

export const ASSETS = {
  // Part of a circle, clockwise from 3 o'clock.
  azeroth_arc: {
    w: 256, h: 256,
    fn: (u, v) => {
      const texel = ARC_CELLS / 256;
      const x = (u * ARC_CELLS) / 2, y = (v * ARC_CELLS) / 2;
      const angle = mod(Math.atan2(y, x), Math.PI * 2);
      const across = coverage(ARC.width / 2 - Math.abs(Math.hypot(x, y) - ARC.radius), texel);
      const along = coverage(Math.min(angle, ARC.sweep - angle) * ARC.radius, texel);
      return [255, 255, 255, across * along];
    },
  },
  // A soft haze with a bright heart one cell wide. 64 texels keep the heart sharp at 4 px a cell.
  azeroth_mote: {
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
