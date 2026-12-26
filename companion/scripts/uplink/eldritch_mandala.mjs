// The shape of Vespera's Uplink Style, Eldritch Mandala (#152, design: #134 section 2): two
// spell-rings with a band of rune-ticks between them, a hexagram with a socket on each point, and
// a spoked ring round the Capstone. Ported from the prototype (archive/prototype/vespera-ashveil,
// Uplink A). A pose is the hexagram and the core's spokes 15 degrees further: four of them turn the
// hexagram exactly one point. The rings never move, and neither does the band of rune-ticks: it is
// drawn 30 degrees back the other way each pose, which lands every tick on another tick.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 4;

// Everything is drawn around (5, 1); all maths below is relative to it. The core ring keeps every
// cell well clear of the Capstone, and all of it is inside the envelope, so nothing is clipped.
const AXIS_X = 5, AXIS_Y = 1;
const REACH = 65; // no shape goes further than the outer ring
const TAU = Math.PI * 2;

// Rings and bands, each from an inner to an outer radius.
const OUTER_RING = [62.6, 64.4];
const INNER_RING = [53.4, 54.6]; // broken round the sockets
const TICK_BAND = [55.8, 61.4];
const CORE_RING = [21.2, 22.8];
const SPOKES = [23, 27.5];
const HEXAGRAM = { points: 50, within: 53, halfWidth: 0.9 };
// A socket is a ring and a dot on a point of the hexagram. `gap` and `clear` are how far the
// inner ring and the hexagram's lines stay away from its middle.
const SOCKET = { ring: [2.2, 4.4], dot: 1.2, gap: 6, clear: 4.6 };

const between = (r, [from, to]) => r >= from && r < to;

// The way in cells, at radius r, from angle a to the nearest of n evenly spaced angles, the first
// of them at -turn.
function fromSpoke(a, r, n, turn) {
  const step = TAU / n, q = (((a + turn) % step) + step) % step;
  return Math.min(q, step - q) * r;
}

function distToOutline(corners, x, y) {
  let m = Infinity;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
    const [ax, ay] = corners[j], [bx, by] = corners[i], dx = bx - ax, dy = by - ay;
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    m = Math.min(m, Math.hypot(x - ax - u * dx, y - ay - u * dy));
  }
  return m;
}

// The six points of a pose's hexagram, the first straight up before it turns.
const points = (turn) => Array.from({ length: 6 }, (_, k) => [
  Math.cos(turn + (k * TAU) / 6 - TAU / 4) * HEXAGRAM.points,
  Math.sin(turn + (k * TAU) / 6 - TAU / 4) * HEXAGRAM.points,
]);

// The rune-ticks: 24 of them, every other one heavier, and 12 short arcs half way between those.
function isTick(a, r, turn) {
  if (fromSpoke(a, r, 24, turn * 2) < 0.8) return true;
  if (fromSpoke(a, r, 12, turn * 2) < 1.2 && r > 56.4) return true;
  return Math.abs(r - 58.6) < 0.8 && fromSpoke(a, r, 12, turn * 2 + TAU / 24) < 3.4;
}

function isCell(x, y, turn, corners) {
  const r = Math.hypot(x, y), a = Math.atan2(y, x);
  const socket = Math.min(...corners.map(([cx, cy]) => Math.hypot(x - cx, y - cy)));
  if (between(r, OUTER_RING) || between(r, CORE_RING)) return true;
  if (between(r, INNER_RING) && socket > SOCKET.gap) return true;
  if (between(r, TICK_BAND) && isTick(a, r, turn)) return true;
  if (between(r, SPOKES) && fromSpoke(a, r, 12, turn) < 0.8) return true;
  if ((socket > SOCKET.ring[0] && socket < SOCKET.ring[1]) || socket < SOCKET.dot) return true;
  // The hexagram is two triangles, each through every other point.
  return r < HEXAGRAM.within && socket > SOCKET.clear
    && [0, 1].some((t) => distToOutline([corners[t], corners[t + 2], corners[t + 4]], x, y) < HEXAGRAM.halfWidth);
}

export function cells(pose) {
  const turn = (pose * TAU) / 24;
  const corners = points(turn);
  const out = [];
  for (let y = -REACH; y <= REACH; y++) {
    for (let x = -REACH; x <= REACH; x++) {
      if (isCell(x, y, turn, corners)) out.push([AXIS_X + x, AXIS_Y + y]);
    }
  }
  return out;
}

// Ornament pictures. Their sizes in cells are repeated in eldritch_mandala.lua, which places them.
const INNER_ARCS = { cells: 76, radius: 36, count: 3 }; // `cells`: room for the arcs to turn in
const OUTER_ARCS = { cells: 120, radius: 58, count: 6 };
const ARC_WIDTH = 0.7, ARC_SHARE = 0.45; // the part of the way to the next arc that one covers
const MOTE_CELLS = 12; // a glow 10 cells wide, with an empty edge
const MOTE_GLOW = 5;
const MOTE_ALPHA = { haze: 0.49, heart: 0.68 };
// The prototype's mote haze (220, 184, 255) and heart (240, 226, 255), divided by the Bone-White
// swatch (248, 244, 255) that tints them.
const MOTE_HAZE = [226, 192, 255], MOTE_HEART = [247, 236, 255];

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));

// `count` arcs of one circle, evenly spaced, the first clockwise from 3 o'clock.
function arcs({ cells: size, radius, count }) {
  const step = TAU / count;
  return {
    w: 256, h: 256,
    fn: (u, v) => {
      const texel = size / 256;
      const x = (u * size) / 2, y = (v * size) / 2;
      const angle = ((Math.atan2(y, x) % step) + step) % step;
      const across = coverage(ARC_WIDTH / 2 - Math.abs(Math.hypot(x, y) - radius), texel);
      const along = coverage(Math.min(angle, step * ARC_SHARE - angle) * radius, texel);
      return [255, 255, 255, across * along];
    },
  };
}

export const ASSETS = {
  eldritch_mandala_inner_arcs: arcs(INNER_ARCS),
  eldritch_mandala_outer_arcs: arcs(OUTER_ARCS),
  // A soft haze with a bright heart one cell wide. 64 texels keep the heart sharp at 4 px a cell.
  eldritch_mandala_mote: {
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
