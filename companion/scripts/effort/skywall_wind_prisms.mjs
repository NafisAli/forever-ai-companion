// Pictures of Veyra's Skywall Wind-Prisms (#155; design in #132 section 1): the
// three states of the crystal prism, the wind-rings round it and the lines of
// wind. Pure mathematical shapes — zero Blizzard art. The shapes and colours are
// those of the prototype's canvas code.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v) => Math.max(0, Math.min(1, v));
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const WHITE = [255, 255, 255];

// ---- A small painter: shapes over each other, sixteen samples a texel ----

// A shape is { covers(x, y), paint(x, y) -> [r, g, b], alpha }.
function inside(x, y, pts) {
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[j];
    if ((ay > y) !== (by > y) && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) hit = !hit;
  }
  return hit;
}
function toSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const u = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(x - ax - dx * u, y - ay - dy * u);
}
const flat = (c) => () => c;
const fill = (pts, paint, alpha = 1) => ({
  covers: (x, y) => inside(x, y, pts),
  paint: typeof paint === 'function' ? paint : flat(paint),
  alpha,
});
// One stroke of several segments: where they cross it is not painted twice.
const lines = (segments, width, paint, alpha = 1) => ({
  covers: (x, y) => segments.some(([a, b]) => toSegment(x, y, a, b) <= width / 2),
  paint: flat(paint),
  alpha,
});
const outline = (pts, width, paint, alpha = 1) => lines(pts.map((p, i) => [p, pts[(i + 1) % pts.length]]), width, paint, alpha);

// Linear through the stops [at, ...values].
function stops(t, list) {
  let i = 1;
  while (i < list.length - 1 && t > list[i][0]) i++;
  const a = list[i - 1], b = list[i];
  const u = clamp((t - a[0]) / (b[0] - a[0]));
  return a.slice(1).map((v, k) => v + (b[k + 1] - v) * u);
}

// The picture of `shapes`, laid out on a canvas of cw x ch, at w x h texels.
// `edge` is the colour of the texels nothing covers, so that filtering does not
// draw a fringe.
function paint(w, h, cw, ch, shapes, edge) {
  const N = 4;
  return {
    w,
    h,
    fn: (u, v) => {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const x = ((u + 1) / 2 + ((i + 0.5) / N - 0.5) / w) * cw;
          const y = ((v + 1) / 2 + ((j + 0.5) / N - 0.5) / h) * ch;
          let pr = 0, pg = 0, pb = 0, pa = 0; // premultiplied
          for (const s of shapes) {
            if (!s.covers(x, y)) continue;
            const c = s.paint(x, y);
            const k = c.length > 3 ? c[3] * s.alpha : s.alpha;
            pr = c[0] * k + pr * (1 - k);
            pg = c[1] * k + pg * (1 - k);
            pb = c[2] * k + pb * (1 - k);
            pa = k + pa * (1 - k);
          }
          r += pr; g += pg; b += pb; a += pa;
        }
      }
      return a > 0 ? [r / a, g / a, b / a, a / (N * N)] : [...edge, 0];
    },
  };
}

// ---- The prism, on the prototype's 160 x 256 canvas ----

const CX = 80, CY = 128;
const TOP = [CX, 18], BOT = [CX, 238];
const UL = [CX - 38, 86], UR = [CX + 38, 86];
const LL = [CX - 38, 170], LR = [CX + 38, 170];
const IU = [CX, 72], ID = [CX, 184], IL = [CX - 17, CY], IR = [CX + 17, CY];
const HULL = [TOP, UR, LR, BOT, LL, UL];
const HEART = [IU, IR, ID, IL];
// The bevel ridges between the facets.
const RIDGES = [
  [TOP, IU], [IU, IL], [IU, IR], [IL, ID], [IR, ID], [ID, BOT],
  [UL, IL], [UR, IR], [LL, IL], [LR, IR], [IU, [CX, CY]],
];
// The silver crown and tail.
const CROWN = [[CX, 12], [CX - 12, 34], [CX, 28], [CX + 12, 34]];
const TAIL = [[CX, 244], [CX - 12, 222], [CX, 228], [CX + 12, 222]];
const silver = (x) => stops((x - (CX - 24)) / 48, [[0, ...rgb('#5c7291')], [0.5, ...rgb('#eef7ff')], [1, ...rgb('#3b4f6e')]]);

// The facets from their colours: upper left, upper right, left, right, heart,
// lower left, lower right.
const facets = ([a, b, c, d, e, f, g]) => [
  fill([TOP, UL, IU], rgb(a)),
  fill([TOP, IU, UR], rgb(b)),
  fill([UL, LL, IL, IU], rgb(c)),
  fill([UR, IU, IR, LR], rgb(d)),
  fill(HEART, rgb(e)),
  fill([LL, BOT, ID, IL], rgb(f)),
  fill([LR, IR, ID, BOT], rgb(g)),
];
const collars = (line, width) => [
  fill(CROWN, silver), outline(CROWN, width, rgb(line)),
  fill(TAIL, silver), outline(TAIL, width, rgb(line)),
];

// A sheen across the heart, from its upper left.
function sheen(x, y) {
  const dx = 52, dy = 128;
  const t = ((x - (CX - 24)) * dx + (y - 64) * dy) / (dx * dx + dy * dy);
  return stops(t, [[0, 255, 255, 255, 0.68], [0.42, 214, 242, 255, 0.12], [1, 12, 32, 82, 0.42]]);
}

const LIT = [
  ...facets(['#d8f0ff', '#8ac4ff', '#62a8f5', '#235ab8', '#b8e2ff', '#3876d4', '#153a86']),
  fill(HEART, sheen),
  lines(RIDGES, 2, [236, 248, 255], 0.92),
  ...collars('#112038', 1.5),
  outline(HULL, 2.4, [10, 22, 46], 0.88), // reads against bright cloud and dark sky alike
];
// Above the picked level: frosted quartz, pale enough to stand off the sky.
const DORMANT = [
  ...facets(['#a8c2dc', '#7a98b8', '#6482a4', '#3b5372', '#8aa6c4', '#4c6888', '#2b3e58']),
  lines(RIDGES, 1.8, [216, 236, 255], 0.72),
  ...collars('#14243a', 1.4),
  outline(HULL, 2.2, [182, 214, 244], 0.78),
];
// The refraction edges and the heart, tinted by the look.
const GLOW = [
  fill(HEART, WHITE, 0.38),
  outline(HEART, 2.8, WHITE, 0.95),
  outline(HULL, 2.4, WHITE, 0.75),
];

// ---- Wind-rings ----

// An ellipse of half-axes rx, ry and stroke `width` in a picture of half-size
// (rx + pad) x (ry + pad), all in panel units.
function ring(w, h, rx, ry, width, pad) {
  const stroke = {
    covers: (x, y) => {
      const px = x - (rx + pad), py = y - (ry + pad);
      const r = Math.hypot(px / rx, py / ry);
      if (r === 0) return false;
      const slope = Math.hypot(px / (rx * rx), py / (ry * ry)) / r;
      return Math.abs(r - 1) / slope <= width / 2;
    },
    paint: flat(WHITE),
    alpha: 1,
  };
  return paint(w, h, 2 * (rx + pad), 2 * (ry + pad), [stroke], WHITE);
}

// ---- Lines of wind ----

// Six rows of 16 texels in a 1024 x 128 sheet, two texels to a panel unit: the
// calm stream (thin and core), the strained one (thin and core), a ramp from
// clear to solid for the airflow dashes and the beam, and a sharp-edged one from
// solid to clear for the rays of split light.
const ROW = 16, SHEET_W = 1024, SHEET_H = 128;
const calm = (amp) => (x) => Math.sin(x * 0.032) * amp;
const gust = (x) => Math.sin(x * 0.14) * 0.79 + Math.sin(x * 0.28) * 0.34;
const WAVES = [[calm(2.6), 1], [calm(1.4), 1.8], [gust, 1], [gust, 1.8]];

function windAlpha(u, v) {
  const px = (u + 1) / 2 * SHEET_W, py = (v + 1) / 2 * SHEET_H;
  const row = Math.floor(py / ROW);
  const y = py - row * ROW - ROW / 2; // texels from the middle of the row
  const wave = WAVES[row];
  if (wave) {
    const [f, width] = wave;
    // The distance to the line, from the height above it and its slope here.
    const at = (tx) => f(tx / 2) * 2;
    const slope = (at(px + 0.5) - at(px - 0.5));
    const d = Math.abs(y - at(px)) / Math.hypot(1, slope);
    return clamp(width + 0.5 - d); // the line is `width` units, so 2 * width texels
  }
  const along = clamp(px / SHEET_W);
  // The ramp is solid in the middle half of its row and fades out over the rest.
  if (row === WAVES.length) return along * clamp((0.5 - Math.abs(y) / ROW) / 0.25);
  // A ray is solid to a texel from the row's edge.
  return row === WAVES.length + 1 ? (1 - along) * clamp(ROW / 2 - 0.5 - Math.abs(y)) : 0;
}

// The prism pictures and half-size copies of them, for drawing under 64 pixels.
function prism(name, shapes, edge) {
  const id = `skywall_wind_prisms_sky_${name}`;
  return {
    [id]: paint(128, 256, 160, 256, shapes, edge),
    [`${id}_s`]: paint(64, 128, 160, 256, shapes, edge),
  };
}

export const ASSETS = {
  ...prism('prism', LIT, [10, 22, 46]),
  ...prism('prism_dormant', DORMANT, [182, 214, 244]),
  ...prism('prism_glow', GLOW, WHITE),
  skywall_wind_prisms_ring: ring(128, 64, 29.92, 10.8, 1.15, 2),
  skywall_wind_prisms_ring_small: ring(64, 32, 10, 3.7, 1, 1),
  skywall_wind_prisms_wind: { w: SHEET_W, h: SHEET_H, fn: (u, v) => [255, 255, 255, windAlpha(u, v)] },
};
