// Pictures of Fizzi's Arc-Coil Dynamo Rack (#116): what goes over and under a
// game cog, the glass of the vacuum coil and the arcs. Pure mathematical shapes —
// zero Blizzard art. The cog overlays are those of the old gear design (#102).
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v) => Math.max(0, Math.min(1, v));
const sm = (a, b, v) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// Linear through the stops [at, value].
function ramp(t, list) {
  let i = 1;
  while (i < list.length - 1 && t > list[i][0]) i++;
  const [a, va] = list[i - 1], [b, vb] = list[i];
  return va + (vb - va) * clamp((t - a) / (b - a));
}

// ---- The spoked wheel inside a cog, drawn on a 128 x 128 sheet ----

const INK = rgb('#1c1204');
const BAR = [[60, 32], [68, 32], [69, 96], [59, 96]];

const segment = (px, py, [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const u = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - ax - dx * u, py - ay - dy * u);
};
const inside = (px, py, poly) => poly.every(([ax, ay], i) => {
  const [bx, by] = poly[(i + 1) % poly.length];
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax) >= 0;
});
const disc = (r, x, y) => Math.hypot(x - 64, y - 64) <= r;
const rim = (r, width, x, y) => Math.abs(Math.hypot(x - 64, y - 64) - r) <= width / 2;

// Painted in this order: [covers(x, y), [r, g, b], alpha].
const SPOKES = [[(x, y) => disc(31, x, y), rgb('#120d08'), 0.6]];
for (const deg of [22.5, 67.5, 112.5, 157.5]) {
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  // The bar is drawn upright; a point is turned back into its frame.
  const turned = (fn) => (x, y) => fn(64 + (x - 64) * cs + (y - 64) * sn, 64 - (x - 64) * sn + (y - 64) * cs);
  SPOKES.push(
    [turned((x, y) => inside(x, y, BAR)), rgb('#8a5f12'), 1],
    [turned((x, y) => BAR.some((p, i) => segment(x, y, p, BAR[(i + 1) % 4]) <= 1)), INK, 1],
    [turned((x, y) => y >= 33 && y <= 95 && Math.abs(x - 61.5) <= 0.8), rgb('#e0b94e'), 1],
  );
}
SPOKES.push(
  [(x, y) => disc(13, x, y), rgb('#a87716'), 1],
  [(x, y) => rim(13, 2.5, x, y), INK, 1],
  [(x, y) => disc(8, x, y), rgb('#dcb043'), 1],
  [(x, y) => disc(4.5, x, y), rgb('#1a1106'), 1],
);

// Sixteen samples a pixel, so that the half-size copy is as clean as the big one.
function spokes(size) {
  return (u, v) => {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        const x = (u + 1 + (((i + 0.5) / 4 - 0.5) * 2) / size) * 64;
        const y = (v + 1 + (((j + 0.5) / 4 - 0.5) * 2) / size) * 64;
        let pr = 0, pg = 0, pb = 0, pa = 0;
        for (const [covers, c, alpha] of SPOKES) {
          if (!covers(x, y)) continue;
          pr = c[0] * alpha + pr * (1 - alpha);
          pg = c[1] * alpha + pg * (1 - alpha);
          pb = c[2] * alpha + pb * (1 - alpha);
          pa = alpha + pa * (1 - alpha);
        }
        r += pr; g += pg; b += pb; a += pa;
      }
    }
    return a > 0 ? [r / a, g / a, b / a, a / 16] : [0, 0, 0, 0];
  };
}

// ---- The fixed light on a cog: lit from the upper left, it never turns ----

const band = (r) => sm(0.455, 0.475, r) * (1 - sm(0.64, 0.655, r));
const lit = (x, y) => 0.5 + (0.5 * x * 64 + 0.866 * y * 64) / 113.65;
const shine = (x, y) => [255, 248, 205, band(Math.hypot(x, y)) * ramp(lit(x, y), [[0, 0.42], [0.38, 0.08], [0.55, 0], [1, 0]])];
const shade = (x, y) => [20, 8, 0, band(Math.hypot(x, y)) * ramp(lit(x, y), [[0, 0], [0.38, 0], [0.55, 0.06], [1, 0.5]])];
const cogshadow = (x, y) => {
  const r = Math.hypot(x, y);
  return [0, 0, 0, sm(0.36, 0.5, r) * (1 - sm(0.74, 1, r))];
};

// ---- The glass of the vacuum coil: 22 x 64 units in a picture of 24 x 66 ----

// Units outside the tube's rounded outline (negative inside).
function outline(u, v) {
  const qx = Math.abs(u * 12) - 1, qy = Math.abs(v * 33) - 22;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 10;
}
const SOFT = 0.4; // units: about one pixel

function tube(u, v) {
  const t = clamp((u * 12 + 11) / 22);
  const stops = [[0, [18, 36, 48, 0.92]], [0.45, [42, 88, 108, 0.52]], [1, [12, 24, 34, 0.94]]];
  const [r, g, b, a] = [0, 1, 2, 3].map((k) => ramp(t, stops.map(([at, c]) => [at, c[k]])));
  return [r, g, b, a * clamp(0.5 - outline(u, v) / SOFT)];
}
const tubeRim = (u, v) => [255, 255, 255, clamp(0.5 + (0.6 - Math.abs(outline(u, v))) / SOFT)];

// ---- An arc: the cross-section of a bolt, 6 units wide ----

// A thin bright core inside a coloured edge, both added to what lies under them,
// so one stroke of one picture does the work of two.
function arc(outer, inner) {
  const out = rgb(outer), core = rgb(inner);
  return (u, v) => {
    const d = Math.abs(v) * 3;
    const halo = clamp((2.1 - d) / 0.6 + 0.5), mid = clamp((0.72 - d) / 0.4 + 0.5);
    if (halo <= 0) return [...out, 0];
    return [...out.map((c, i) => Math.min(255, (c * 0.55 * halo + core[i] * mid) / halo)), halo];
  };
}

export const ASSETS = {
  arc_coil_dynamo_spokes: { w: 128, h: 128, fn: spokes(128) },
  arc_coil_dynamo_spokes_s: { w: 64, h: 64, fn: spokes(64) },
  arc_coil_dynamo_shine: { w: 128, h: 128, fn: shine },
  arc_coil_dynamo_shade: { w: 128, h: 128, fn: shade },
  arc_coil_dynamo_cogshadow: { w: 128, h: 128, fn: cogshadow },
  arc_coil_dynamo_vacuum_tube: { w: 64, h: 128, fn: tube },
  arc_coil_dynamo_vacuum_rim: { w: 64, h: 128, fn: tubeRim },
  arc_coil_dynamo_arc_cool: { w: 8, h: 32, fn: arc('#00d8ff', '#e6feff') },
  arc_coil_dynamo_arc_hot: { w: 8, h: 32, fn: arc('#ff4a14', '#ffe8a8') },
};
