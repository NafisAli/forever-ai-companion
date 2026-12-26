// The shape of Sylvara's Uplink Style, Sentinel Moonglaive Star (#149, design: #131 section 2):
// a glaive of three curved crescent blades round the Capstone, between them a star-feather arc
// and a four-point star each, inside and outside two thin moon rings. Ported from the prototype
// (archive/prototype/sylvara-starwhisper, Uplink C). A pose is the glaive 20 degrees further:
// six of them make the third of a turn after which three blades look the same again. The rings
// never move; the stars go round with the glaive and keep their points upright.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 6;

// Everything turns about (5, 2). All of it stays well clear of the Capstone and inside the
// envelope, so nothing is clipped.
const AXIS_X = 5, AXIS_Y = 2;
const TAU = Math.PI * 2;
const POSE_TURN = Math.PI / 9;

const MOON_RINGS = [24, 32];
const BLADE = { from: 26, length: 36, sweep: 0.92, curve: 1.35, width: 6.5, steps: 95 };
// Seen from the start of its blade: where the feather arc and the star sit, in radians.
const BETWEEN = 1.38;
const FEATHER = { radius: 52, half: 0.28 };
const STAR = { radius: 44, outer: 6, inner: 2.5 };

// A stroke is two cells square, from the cell nearest to (x, y).
function dab(x, y) {
  const cx = Math.round(x), cy = Math.round(y);
  return [[cx, cy], [cx + 1, cy], [cx, cy + 1], [cx + 1, cy + 1]];
}

// Part of a circle round the axis, from angle a0 to a1 (clockwise from 3 o'clock).
function arc(radius, a0, a1) {
  const steps = Math.max(20, Math.ceil(radius * Math.abs(a1 - a0) * 2.4));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const a = a0 + (a1 - a0) * (i / steps);
    return dab(AXIS_X + Math.cos(a) * radius, AXIS_Y + Math.sin(a) * radius);
  }).flat();
}

function segment(x0, y0, x1, y1) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.5));
  return Array.from({ length: steps + 1 }, (_, i) => dab(x0 + (x1 - x0) * (i / steps), y0 + (y1 - y0) * (i / steps))).flat();
}

// Four points, up, right, down and left, round a small disc.
function star(cx, cy) {
  const out = [];
  const corner = (angle, radius) => [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    const tip = corner(a, STAR.outer), waist = corner(a + Math.PI / 4, STAR.inner), nextTip = corner(a + Math.PI / 2, STAR.outer);
    out.push(...segment(...tip, ...waist), ...segment(...waist, ...nextTip));
  }
  const r = Math.max(1.5, STAR.inner * 0.7);
  for (let dy = -Math.ceil(r); dy <= Math.ceil(r); dy++) {
    for (let dx = -Math.ceil(r); dx <= Math.ceil(r); dx++) {
      if (dx * dx + dy * dy <= r * r) out.push([Math.round(cx + dx), Math.round(cy + dy)]);
    }
  }
  return out;
}

// A crescent blade from angle a0: it curves on as it goes out, thick in the middle and one cell
// at both ends.
function blade(a0) {
  const out = [];
  for (let i = 0; i <= BLADE.steps; i++) {
    const u = i / BLADE.steps;
    const radius = BLADE.from + u * BLADE.length;
    const angle = a0 + Math.pow(u, BLADE.curve) * BLADE.sweep;
    const width = Math.max(1, Math.round(Math.sin(u * Math.PI) * BLADE.width));
    const px = AXIS_X + Math.cos(angle) * radius, py = AXIS_Y + Math.sin(angle) * radius;
    const nx = -Math.sin(angle), ny = Math.cos(angle); // across the blade
    for (let t = -Math.floor(width / 2); t <= Math.ceil(width / 2); t++) {
      out.push([Math.round(px + nx * t), Math.round(py + ny * t)], [Math.round(px + nx * t + 1), Math.round(py + ny * t)]);
    }
  }
  return out;
}

export function cells(pose) {
  const out = MOON_RINGS.flatMap((radius) => arc(radius, 0, TAU));
  for (let k = 0; k < 3; k++) {
    const a0 = pose * POSE_TURN + (k * TAU) / 3;
    const between = a0 + BETWEEN;
    out.push(
      ...blade(a0),
      ...arc(FEATHER.radius, between - FEATHER.half, between + FEATHER.half),
      ...star(AXIS_X + Math.cos(between) * STAR.radius, AXIS_Y + Math.sin(between) * STAR.radius),
    );
  }
  return out;
}

// Ornament pictures. Their sizes in cells are repeated in moonglaive_star.lua, which places them.
const ARCS_CELLS = 116; // room for the slash arcs to turn in
const SLASH = { radius: 56, width: 0.8, sweep: 0.75 };
const MOTE_CELLS = 12; // a glow 10 cells wide, with an empty edge
const MOTE_GLOW = 5;
const MOTE_ALPHA = { haze: 0.48, heart: 0.7 };
// The prototype's mote haze (180, 255, 216), divided by the Starlit swatch (226, 255, 242) that
// tints it; its heart is that swatch.
const MOTE_HAZE = [203, 255, 228], MOTE_HEART = [255, 255, 255];

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));

export const ASSETS = {
  // Three slashes of one circle, a third of a turn apart, the first clockwise from 3 o'clock.
  moonglaive_star_arcs: {
    w: 256, h: 256,
    fn: (u, v) => {
      const texel = ARCS_CELLS / 256;
      const x = (u * ARCS_CELLS) / 2, y = (v * ARCS_CELLS) / 2;
      const angle = ((Math.atan2(y, x) % (TAU / 3)) + TAU / 3) % (TAU / 3);
      const across = coverage(SLASH.width / 2 - Math.abs(Math.hypot(x, y) - SLASH.radius), texel);
      const along = coverage(Math.min(angle, SLASH.sweep - angle) * SLASH.radius, texel);
      return [255, 255, 255, across * along];
    },
  },
  // A soft haze with a bright heart one cell wide. 64 texels keep the heart sharp at 4 px a cell.
  moonglaive_star_mote: {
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
