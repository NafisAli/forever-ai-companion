// Pictures of Sylvara's Effort Look, Sentinel Moonglaive and Lunar Phases (#154,
// design in #131 section 1): the three-bladed Huntress moonglaive and its glow,
// the shadows that give the moon its phases and eclipses, and the rings and soft
// lines. Everything is computed here from plain shapes — zero Blizzard art.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, u) => a + (b - a) * u;
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// Colour and alpha between gradient stops [at, [r, g, b], alpha].
function stops(t, list) {
  let i = 1;
  while (i < list.length - 1 && t > list[i][0]) i++;
  const [a, ca, aa] = list[i - 1], [b, cb, ab] = list[i];
  const u = clamp((t - a) / (b - a));
  return [lerp(ca[0], cb[0], u), lerp(ca[1], cb[1], u), lerp(ca[2], cb[2], u), lerp(aa, ab, u)];
}

// A canvas linear gradient from (x0, y0) to (x1, y1).
const linear = (x0, y0, x1, y1, list) => {
  const dx = x1 - x0, dy = y1 - y0, len = dx * dx + dy * dy;
  return (x, y) => stops(((x - x0) * dx + (y - y0) * dy) / len, list);
};
const solid = (hex, a) => { const c = [...rgb(hex), a]; return () => c; };

// ---- Shapes ----------------------------------------------------------------

// Points along a path of [x, y] starts and cubic [c1x, c1y, c2x, c2y, x, y] or straight [x, y] pieces.
function path(start, ...pieces) {
  const out = [start];
  for (const piece of pieces) {
    const [x0, y0] = out[out.length - 1];
    if (piece.length === 2) { out.push(piece); continue; }
    const [ax, ay, bx, by, x, y] = piece;
    for (let i = 1; i <= 20; i++) {
      const t = i / 20, u = 1 - t;
      out.push([u * u * u * x0 + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * x,
        u * u * u * y0 + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * y]);
    }
  }
  return out;
}

function box(points, margin) {
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  return [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin];
}
const within = (b, x, y) => x >= b[0] && y >= b[1] && x <= b[2] && y <= b[3];

// Inside the closed polygon.
function filled(points) {
  const b = box(points, 0);
  return (x, y) => {
    if (!within(b, x, y)) return false;
    let hit = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[i], [bx, by] = points[j];
      if ((ay > y) !== (by > y) && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) hit = !hit;
    }
    return hit;
  };
}

// Within width / 2 of the line through the points (round ends).
function stroked(points, width) {
  const h = width / 2, b = box(points, h), h2 = h * h;
  return (x, y) => {
    if (!within(b, x, y)) return false;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1], [bx, by] = points[i];
      const dx = bx - ax, dy = by - ay;
      const u = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1));
      const ex = x - ax - dx * u, ey = y - ay - dy * u;
      if (ex * ex + ey * ey <= h2) return true;
    }
    return false;
  };
}

const ellipse = (cx, cy, rx, ry, rot) => path([cx + Math.cos(rot) * rx, cy + Math.sin(rot) * rx],
  ...Array.from({ length: 48 }, (_, i) => {
    const a = ((i + 1) / 48) * Math.PI * 2, u = Math.cos(a) * rx, v = Math.sin(a) * ry;
    return [cx + u * Math.cos(rot) - v * Math.sin(rot), cy + u * Math.sin(rot) + v * Math.cos(rot)];
  }));

// ---- The Huntress moonglaive, 256 x 256 around (0, 0) ------------------------

// One scythe blade, drawn three times round the hub.
const BLADE = path([22, -16], [54, -68, 108, -54, 114, 18], [92, -10, 62, -6, 28, 14], [22, -16]);
const HOLLOW = path([22, -2], [58, -32, 92, -22, 114, 18], [108, 36], [18, 28], [22, -2]);
const CREST = path([24, -4], [58, -34, 93, -24, 112, 14]);
const FULLER = path([36, -12], [58, -36, 84, -30, 96, -6]);
const EDGE = path([22, -16], [54, -68, 108, -54, 114, 18]);
const COLLAR = ellipse(30, -1, 8, 13, 0.15);

// Painted in this order: [covers(x, y), colour(x, y) -> [r, g, b, a]].
const inBlade = filled(BLADE);
const clipped = (fn) => (x, y) => inBlade(x, y) && fn(x, y);
const METAL = [
  [inBlade, linear(20, -64, 112, 20, [[0, rgb('#3e544e'), 1], [0.28, rgb('#88aba0'), 1], [0.62, rgb('#d8f0e6'), 1],
    [0.88, rgb('#f6fffb'), 1], [1, rgb('#c4dcd2'), 1]])],
  [clipped(filled(HOLLOW)), linear(26, 24, 96, -24, [[0, [10, 20, 17], 0.78], [0.55, [20, 38, 33], 0.45], [1, [12, 24, 20], 0.08]])],
  [clipped(stroked(CREST, 2.6)), solid('#ffffff', 0.85)],
  [clipped(stroked(FULLER, 4.2)), solid('#08120f', 0.72)],
  [clipped(stroked(EDGE, 3.2)), solid('#ffffff', 0.96)],
  [stroked(BLADE, 2), solid('#0e1a16', 0.85)],
  [filled(COLLAR), linear(20, -14, 42, 14, [[0, rgb('#c8e4da'), 1], [0.5, rgb('#68867c'), 1], [1, rgb('#263832'), 1]])],
  [stroked(COLLAR, 1.6), solid('#12201b', 1)],
];
// The tintable light: the fuller and the razor edge.
const LIGHT = [
  [stroked(FULLER, 3.2), solid('#ffffff', 0.95)],
  [stroked(path([24, -16], [55, -67, 107, -53, 113, 17]), 2.4), solid('#ffffff', 0.65)],
];

const TURNS = [0, 1, 2].map((k) => {
  const a = (k * Math.PI * 2) / 3 - 0.32;
  return [Math.cos(a), Math.sin(a)];
});

const SAMPLES = 3;
// The three blades with the given layers, sixteen times smoothed by 3 x 3 samples a pixel.
function glaive(layers) {
  return (u, v) => {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < SAMPLES; j++) {
      for (let i = 0; i < SAMPLES; i++) {
        const px = u * 128 + (i + 0.5) / SAMPLES - 0.5, py = v * 128 + (j + 0.5) / SAMPLES - 0.5;
        let sr = 0, sg = 0, sb = 0, sa = 0; // premultiplied
        for (const [cs, sn] of TURNS) {
          const x = px * cs + py * sn, y = -px * sn + py * cs;
          if (x < 12 || x > 120 || y < -72 || y > 40) continue;
          for (const [covers, paint] of layers) {
            if (!covers(x, y)) continue;
            const c = paint(x, y), k = 1 - c[3];
            sr = c[0] * c[3] + sr * k; sg = c[1] * c[3] + sg * k; sb = c[2] * c[3] + sb * k; sa = c[3] + sa * k;
          }
        }
        r += sr; g += sg; b += sb; a += sa;
      }
    }
    return a > 0 ? [r / a, g / a, b / a, a / (SAMPLES * SAMPLES)] : [255, 255, 255, 0];
  };
}

// ---- The shadows on the moon ------------------------------------------------

// A 256 x 256 sheet of 4 x 4 cells of 64. In each the moon's disc (a little over
// its radius, to take in the soft rim of the moon picture) is 30 px in radius.
export const DISC_PX = 30, DISC = 1.03;
// The lit part of each waxing moon, 0..1, in the order of the first cells.
export const PHASES = [0.14, 0.16, 0.18, 0.36, 0.44, 0.54, 0.56, 0.74, 0.78];
// Then the eclipse: how far the umbra still is from the middle of the moon, 0..1.
export const SLIDES = [0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6, 1];

const UMBRA = [[0, [6, 3, 14], 0.97], [0.84, [14, 6, 30], 0.93], [0.96, [176, 114, 255], 0.58], [1, [176, 114, 255], 0]];

// The night side of a waxing moon: left of the terminator, a half ellipse. White,
// so that the look picks its colour.
function phaseShadow(p, x, y) {
  const disc = clamp(DISC_PX - Math.hypot(x, y) + 0.5);
  if (disc <= 0) return [255, 255, 255, 0];
  const edge = (1 - 2 * p) * Math.sqrt(Math.max(0, DISC_PX * DISC_PX - y * y));
  return [255, 255, 255, disc * clamp(edge - x + 0.5)];
}

// The violet-rimmed umbra sliding over the moon from the upper left.
function umbraShadow(slide, x, y) {
  const disc = clamp(DISC_PX - Math.hypot(x, y) + 0.5);
  if (disc <= 0) return [6, 3, 14, 0];
  const r = DISC_PX / DISC, ur = r * lerp(1.04, 0.94, slide);
  const d = Math.hypot(x + r * 1.08 * slide, y + r * 0.52 * slide);
  if (d > ur * 1.06) return [6, 3, 14, 0];
  const c = stops((d - ur * 0.62) / (ur * (1.06 - 0.62)), UMBRA);
  return [c[0], c[1], c[2], c[3] * disc];
}

function shadows(u, v) {
  const px = (u + 1) * 128, py = (v + 1) * 128;
  const k = Math.floor(py / 64) * 4 + Math.floor(px / 64);
  const x = (px % 64) - 32, y = (py % 64) - 32;
  return k < PHASES.length ? phaseShadow(PHASES[k], x, y) : umbraShadow(SLIDES[k - PHASES.length], x, y);
}

// ---- Rings, the comet's tail, a soft line -----------------------------------

// A 512 x 256 sheet of cells of 128. Rings have their middle line 56 px out; their
// width is this share of it.
export const RING_PX = 56;
export const RINGS = [0.07, 0.14, 0.28];

const TAIL = [[0, [186, 128, 255], 0], [0.7, [216, 174, 255], 0.72], [1, [255, 246, 255], 1]];
// Across a line: full in the middle half, gone at the sides.
const soft = (v) => clamp((1 - Math.abs(v)) * 2);

function strokes(u, v) {
  const px = (u + 1) * 256, py = (v + 1) * 128;
  const k = Math.floor(py / 128) * 4 + Math.floor(px / 128);
  const x = (px % 128) - 64, y = (py % 128) - 64;
  if (k < RINGS.length) {
    const half = (RINGS[k] * RING_PX) / 2;
    return [255, 255, 255, clamp(half - Math.abs(Math.hypot(x, y) - RING_PX) + 0.5)];
  }
  // The tail and the line run along their cell, clear of its ends.
  const along = (x + 62) / 124, across = y / 60;
  if (k === RINGS.length) {
    const c = stops(along, TAIL);
    return [c[0], c[1], c[2], c[3] * soft(across)];
  }
  if (k === 4) return [255, 255, 255, soft(across)];
  return [255, 255, 255, 0];
}

export const ASSETS = {
  sentinel_moonglaive_huntress_glaive: { w: 256, h: 256, fn: glaive(METAL) },
  sentinel_moonglaive_huntress_glaive_glow: { w: 256, h: 256, fn: glaive(LIGHT) },
  sentinel_moonglaive_moon_shadows: { w: 256, h: 256, fn: shadows },
  sentinel_moonglaive_strokes: { w: 512, h: 256, fn: strokes },
};
