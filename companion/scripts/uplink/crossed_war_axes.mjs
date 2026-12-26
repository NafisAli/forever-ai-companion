// The shape of Korgath's Uplink Style, Crossed War-Axes (#151, design: #133 section 2): two
// twin-bit great-axes crossed behind the Capstone, a hollow blade point below it and a barb
// outside each lower bit. Ported from the prototype (archive/prototype/korgath-ironbrow, variant
// B). A pose is one step of the leather wrapping that winds down the hafts, and the hot edge of the
// bits is a cell deeper in every second one. Nothing comes near the Capstone, so nothing is clipped.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 4;

// Everything is mirrored about this column, the Capstone's middle one. Every x below is an offset
// from it; every y is a row, as usual.
const AXIS_X = 5;

// The axe on the right: its head's middle, the direction along its haft towards the top, and the
// direction across it.
const HEAD = [38, -34], ALONG = [0.66, -0.751], ACROSS = [0.751, 0.66];
const onAxe = (a, b) => [HEAD[0] + a * ALONG[0] + b * ACROSS[0], HEAD[1] + a * ALONG[1] + b * ACROSS[1]];

// The haft runs from `from` to `to` cells below the head, as two strokes so that its cells follow
// from the same samples as in the prototype. The wrapping leaves a gap of `gap` cells in every
// `period`, below the first `plain` cells; each pose has it `step` cells further on.
const HAFT = { from: -12, to: 130, thick: 3 };
const WRAP = { plain: 24, period: 8, gap: 2, step: 2 };

// A bit: its cutting edge, then the way back to the haft, as onAxe() offsets on one side of it.
const EDGE = [[-24, 14], [-19, 22], [-10, 27], [0, 29], [10, 27], [19, 22], [24, 14]];
const BACK = [[13, 13], [6, 9], [6, 4], [-6, 4], [-6, 9], [-13, 13]];
const BIT_WALL = 1.4;
const HOT_EDGE = 4; // cells deep, one more in every second pose

const TOP_SPIKE = [[12, -4], [30, 0], [12, 4]].map(([a, b]) => onAxe(a, b));
const POMMEL = [[-126, -6], [-116, 0], [-126, 6], [-138, 0]].map(([a, b]) => onAxe(a, b));
const LOWER_BLADE = { half: [[0, 68], [8, 50], [4, 24]], wall: 1.8 };
const BARB = [[36, -4], [58, 2], [36, 8], [42, 2]];

const lerp = (a, b, u) => a + (b - a) * u;

// The closed shape that a half from the axis to the axis and its mirror image make.
const mirrored = (half) => [...half, ...half.slice().reverse().filter(([x]) => x !== 0).map(([x, y]) => [-x, y])];

// Is (x, y) inside the polygon `pts`?
function inPolygon(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// How far (x, y) is from the outline of the polygon `pts`; two points make one line.
function outlineDistance(pts, x, y) {
  let nearest = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[j], [bx, by] = pts[i], dx = bx - ax, dy = by - ay;
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    nearest = Math.min(nearest, Math.hypot(x - ax - u * dx, y - ay - u * dy));
  }
  return nearest;
}

// The cells of an iron plate: those inside `pts` that `keep` accepts.
function plate(pts, keep = () => true) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const out = [];
  for (let y = Math.floor(Math.min(...ys)); y <= Math.max(...ys); y++) {
    for (let x = Math.floor(Math.min(...xs)); x <= Math.max(...xs); x++) {
      if (inPolygon(pts, x + 0.01, y + 0.01) && keep(x, y)) out.push([x, y]);
    }
  }
  return out;
}

// A plate with its middle cut out, `wall` cells thick.
const hollowPlate = (pts, wall) => plate(pts, (x, y) => outlineDistance(pts, x, y) <= wall);

// A straight stroke `thick` cells wide from at(0) to at(1). `gap(s, u)` leaves out what lies s
// cells along it.
function stroke(at, thick, gap) {
  const out = [];
  let s = 0, [px, py] = at(0);
  for (let i = 0; i <= 420; i++) {
    const u = i / 420, [x, y] = at(u);
    s += Math.hypot(x - px, y - py);
    [px, py] = [x, y];
    if (gap(s, u)) continue;
    const [x2, y2] = at(Math.min(1, u + 0.004)), [x1, y1] = at(Math.max(0, u - 0.004)), l = Math.hypot(x2 - x1, y2 - y1) || 1;
    for (let o = -thick / 2; o <= thick / 2; o += 0.5) out.push([x - ((y2 - y1) / l) * o, y + ((x2 - x1) / l) * o]);
  }
  return out;
}

// The wrapped haft. Where it would pass the Capstone there is none of it.
function haft(pose) {
  const along = (u) => onAxe(-lerp(HAFT.from, HAFT.to, u), 0);
  const length = HAFT.to - HAFT.from;
  return [[0, 0.5], [0.5, 1]].flatMap(([u0, u1]) => {
    const part = (u) => along(lerp(u0, u1, u));
    return stroke(part, HAFT.thick, (s, u) => {
      const [x, y] = part(u);
      const down = s + u0 * length; // cells below the haft's top
      return (Math.abs(x) < 12 && y > -12 && y < 15) || (down > WRAP.plain && (down + pose * WRAP.step) % WRAP.period < WRAP.gap);
    });
  });
}

// One of the head's two bits: a hollow plate with a band of hot iron along its cutting edge.
function bit(side, pose) {
  const edge = EDGE.map(([a, b]) => onAxe(a, b * side));
  const pts = [...edge, ...BACK.map(([a, b]) => onAxe(a, b * side))];
  const deep = HOT_EDGE + (pose % 2);
  return plate(pts, (x, y) => (
    outlineDistance(pts, x, y) <= BIT_WALL || edge.some((end, i) => i > 0 && outlineDistance([edge[i - 1], end], x, y) < deep)
  ));
}

export function cells(pose) {
  const half = [
    ...haft(pose),
    ...bit(1, pose), ...bit(-1, pose),
    ...plate(TOP_SPIKE), ...plate(POMMEL),
    ...hollowPlate(mirrored(LOWER_BLADE.half), LOWER_BLADE.wall),
    ...plate(BARB),
  ];
  return half.flatMap(([x, y]) => [[AXIS_X + Math.round(x), Math.round(y)], [AXIS_X - Math.round(x), Math.round(y)]]);
}

// Ornament pictures. Their sizes and the rings' radii are repeated in crossed_war_axes.lua, which
// places and drives them.

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));
// A colour to be tinted with the White-Hot Iron swatch (255, 239, 222), so that it shows as `rgb`.
const onWhiteHot = (rgb) => rgb.map((c, i) => Math.min(255, Math.round((c * 255) / [255, 239, 222][i])));

// A forge ring grows from RING_FROM to RING_TO cells in a texture that never changes its size, so
// its picture is zoomed into. One picture would grow its line four times as thick on the way:
// there are four, a quarter of the sheet each, and the ring goes from one to the next. Each shows
// its ring at the radius where its band begins, with a line that is 1 cell thick half way through.
const RING_CELLS = 150, RING_FROM = 18, RING_TO = 74, BANDS = 4;
const RING_TEXELS = 256; // of a quarter

function ringSheet(u, v) {
  const column = u < 0 ? 0 : 1, row = v < 0 ? 0 : 1;
  const growth = (RING_TO / RING_FROM) ** (1 / BANDS);
  const radius = RING_FROM * growth ** (row * 2 + column);
  // cells from the middle of this quarter
  const x = (2 * u + 1 - 2 * column) * (RING_CELLS / 2), y = (2 * v + 1 - 2 * row) * (RING_CELLS / 2);
  const width = 1 / Math.sqrt(growth);
  return [255, 255, 255, coverage(width / 2 - Math.abs(Math.hypot(x, y) - radius), RING_CELLS / RING_TEXELS)];
}

// A forge ember: a haze 10 cells wide with a bright heart of one cell, and an empty edge.
const MOTE_CELLS = 12;
const HAZE_RADIUS = 5, HAZE_ALPHA = 0.72;
const HAZE_COLOUR = onWhiteHot([255, 196, 138]), HEART_COLOUR = onWhiteHot([255, 236, 210]);

export const ASSETS = {
  crossed_war_axes_ring: { w: 2 * RING_TEXELS, h: 2 * RING_TEXELS, fn: ringSheet },
  // 64 texels keep the heart sharp at 4 px a cell.
  crossed_war_axes_mote: {
    w: 64, h: 64,
    fn: (u, v) => {
      const x = (u * MOTE_CELLS) / 2, y = (v * MOTE_CELLS) / 2;
      const texel = MOTE_CELLS / 64;
      const heart = coverage(0.5 - Math.abs(x), texel) * coverage(0.5 - Math.abs(y), texel);
      const haze = SHARED_ASSETS.glow.fn(x / HAZE_RADIUS, y / HAZE_RADIUS)[3] * HAZE_ALPHA;
      const colour = HAZE_COLOUR.map((c, i) => c + (HEART_COLOUR[i] - c) * heart);
      return [...colour, haze + (1 - haze) * heart];
    },
  },
};
