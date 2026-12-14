// PROTOTYPE (#20) — throwaway, lives only on branch `prototype/visual-uplink`.
//
// Pure logic for the Visual Uplink workbench, shared by the browser
// workbench (bundled by build.mjs) and the Node self-test:
//   - framing + grid layout mirrored 1:1 from addon/ForeverAICompanion/Uplink.lua
//   - PROPOSED additions under test: tinted palettes, fixed-size cores with
//     filler texture, multi-beat "shimmer bursts", a viewport-wide marker
//     locator, and a port of the capture helper's emit/retry tracker.
// Decoding is never re-implemented here: callers pass the real decodeGrid /
// parseFrame from companion/src/grid.js.
import { adler32, lzwCompress } from '../../src/codec.js';
import { FRAME_MAGIC } from '../../src/identity.js';

// ---------------------------------------------------------------- framing ---

const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const bigEndian = (n, k) => {
  const out = new Uint8Array(k);
  for (let i = k - 1; i >= 0; i--) { out[i] = n % 256; n = Math.floor(n / 256); }
  return out;
};
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const nearest = (cal, rgb) => { let b = 0; for (let l = 1; l < cal.length; l++) if (dist(rgb, cal[l]) < dist(rgb, cal[b])) b = l; return b; };

export const toBytes = (s) => (typeof s === 'string' ? new TextEncoder().encode(s) : s);

// Uplink.Frame: v2 (LZW) when that is smaller, else v1.
export function frame(payload, { forceV1 = false } = {}) {
  const p = toBytes(payload);
  const checksum = bigEndian(adler32(p), 4);
  const compressed = forceV1 ? null : lzwCompress(p);
  if (compressed && compressed.length + 3 < p.length) {
    return cat(latin1(FRAME_MAGIC), [2], bigEndian(compressed.length, 3), bigEndian(p.length, 3), compressed, checksum);
  }
  return cat(latin1(FRAME_MAGIC), [1], bigEndian(p.length, 3), p, checksum);
}

// Uplink.ToSymbols: 3 bytes -> 4 six-bit symbols.
export function toSymbols(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] * 65536 + (bytes[i + 1] ?? 0) * 256 + (bytes[i + 2] ?? 0);
    out.push((n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63);
  }
  return out;
}

// mode '6bit' = today's grid (one 6-bit symbol per cell);
// mode 'mono' = PROPOSED single-hue grid (2 bits per cell, 4 cells per byte).
export const symbolCount = (frameLen, mode = '6bit') => (mode === 'mono' ? frameLen * 4 : Math.ceil(frameLen / 3) * 4);
export const capacitySymbols = (W, H) => (W - 1) * (H - 2);
// Whole bytes a W x H grid carries (frame overhead included).
export const capacityBytes = (W, H, mode = '6bit') => (mode === 'mono' ? Math.floor(capacitySymbols(W, H) / 4) : Math.floor(capacitySymbols(W, H) / 4) * 3);
export const MONO_MIN_COLS = 22;

// Uplink.BuildGrid, with one PROPOSED change: `fill` paints the unused tail
// with pseudo-random symbols (bytes after the checksum are ignored by
// parseFrame) so fixed-size cores read as an even texture, not a black block.
export function buildGrid(frameBytes, W, H, { fill = false, seed = 1 } = {}) {
  const symbols = toSymbols(frameBytes);
  const dataCols = W - 1;
  const cells = new Uint8Array(W * H);
  let rnd = seed >>> 0 || 1;
  const next = () => { rnd ^= rnd << 13; rnd ^= rnd >>> 17; rnd ^= rnd << 5; return (rnd >>> 0) % 64; };
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      let v;
      if (r === 0) v = c % 2 === 0 ? 63 : 0;
      else if (c === 0) v = r % 2 === 0 ? 63 : 0;
      else if (r === 1) {
        if (c === 5) v = Math.floor(W / 64) % 64;
        else if (c === 6) v = W % 64;
        else if (c === 7) v = Math.floor(H / 64) % 64;
        else if (c === 8) v = H % 64;
        else v = ((c - 1) % 4) * 21;
      } else {
        const k = (r - 2) * dataCols + (c - 1);
        v = k < symbols.length ? symbols[k] : (fill ? next() : 0);
      }
      cells[r * W + c] = v;
    }
  }
  return { W, H, cells };
}

// ------------------------------------------------------------ core sizing ---

// geom.kind:
//   'rail'   : fixed width `cols`, height grows up to `maxRows`
//   'square' : fixed square, smallest n in [minN, maxN] that fits
// policy: 'expand' lets the core outgrow its housing limit (up to hardMax)
//         'shimmer' keeps the housing size and splits into beats.
export function planCore(frameLen, geom, policy, mode = '6bit') {
  const need = symbolCount(frameLen, mode);
  if (mode === 'mono') geom = { ...geom, minN: Math.max(geom.minN ?? 0, MONO_MIN_COLS) };
  if (geom.kind === 'rail') {
    const W = geom.cols;
    const H = 2 + Math.ceil(need / (W - 1));
    const limit = policy === 'expand' ? geom.hardMaxRows : geom.maxRows;
    if (H <= limit) return { W, H: Math.max(H, geom.minRows ?? 3), beats: 1 };
    return { W, H: limit, beats: null };
  }
  const limit = policy === 'expand' ? geom.hardMaxN : geom.maxN;
  for (let n = geom.minN; n <= limit; n++) {
    if (capacitySymbols(n, n) >= need) return { W: n, H: n, beats: 1 };
  }
  return { W: limit, H: limit, beats: null };
}

// PROPOSED mono grid. Same rulers and calibration cells (levels 0..3), so
// the capture's marker check is unchanged apart from GrayRgb. Row 1: c9 is a
// bright mode flag (today's grids always draw level 0 there), W in c10..15
// and H in c16..21 as base-4 digits, high first. Data: 4 cells per byte.
export function buildMonoGrid(frameBytes, W, H, { fill = false, seed = 1 } = {}) {
  const cells = new Uint8Array(W * H);
  let rnd = seed >>> 0 || 1;
  const next = () => { rnd ^= rnd << 13; rnd ^= rnd >>> 17; rnd ^= rnd << 5; return (rnd >>> 0) % 4; };
  const digits = (n) => Array.from({ length: 6 }, (_, i) => Math.floor(n / 4 ** (5 - i)) % 4);
  const header = [0, 0, 1, 2, 3, 0, 0, 0, 0, 3, ...digits(W), ...digits(H)];
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    let v;
    if (r === 0) v = c % 2 === 0 ? 3 : 0;
    else if (c === 0) v = r % 2 === 0 ? 3 : 0;
    else if (r === 1) v = c < header.length ? header[c] : (c - 1) % 4;
    else {
      const k = (r - 2) * (W - 1) + (c - 1);
      const byte = k >> 2;
      v = byte < frameBytes.length ? (frameBytes[byte] >> (6 - 2 * (k & 3))) & 3 : (fill ? next() : 0);
    }
    cells[r * W + c] = v;
  }
  return { W, H, cells };
}

const imgLum = (img) => (x, y) => {
  const i = (Math.min(img.height - 1, y) * img.width + Math.min(img.width - 1, x)) * img.channels;
  return (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3;
};
// True when a located grid carries the mono flag (cell c9 of row 1 is bright).
export function isMonoGrid(img, s) {
  const lum = imgLum(img);
  const at = (c, r) => lum(c * s + (s >> 1), r * s + (s >> 1));
  return at(9, 1) > (at(3, 1) + at(4, 1)) / 2;
}
// PROPOSED decoder for mono grids (cell pitch from the locator). Returns the
// raw frame bytes; the caller validates them with the real parseFrame.
export function decodeMonoGrid(img, s) {
  const lum = imgLum(img);
  const at = (c, r) => lum(c * s + (s >> 1), r * s + (s >> 1));
  const cal = [1, 2, 3, 4].map((c) => at(c, 1));
  if (!(cal[0] < cal[1] && cal[1] < cal[2] && cal[2] < cal[3])) throw new Error('mono calibration');
  const q = (v) => { let b = 0; for (let l = 1; l < 4; l++) if (Math.abs(v - cal[l]) < Math.abs(v - cal[b])) b = l; return b; };
  const num = (c0) => { let n = 0; for (let i = 0; i < 6; i++) n = n * 4 + q(at(c0 + i, 1)); return n; };
  const W = num(10), H = num(16);
  if (W < MONO_MIN_COLS || H < 3 || W * s > img.width || H * s > img.height) throw new Error('mono size');
  const out = new Uint8Array(Math.floor(((W - 1) * (H - 2)) / 4));
  let k = 0;
  for (let r = 2; r < H; r++) for (let c = 1; c < W; c++, k++) {
    if ((k >> 2) < out.length) out[k >> 2] |= q(at(c, r)) << (6 - 2 * (k & 3));
  }
  return out;
}

// A single-hue 4-step ramp (dark -> hue) for mono grids.
export function monoPalette(hue, { top = 120, id = 'mono', name = 'Mono rune' } = {}) {
  const mean = (hue[0] + hue[1] + hue[2]) / 3 || 1;
  const ramp = [0.07, 0.38, 0.69, 1].map((f) => hue.map((v) => Math.min(255, Math.round((v / mean) * top * f))));
  return { id, name, mono: true, ramp, levels: [0, 1, 2].map((ch) => ramp.map((rgb) => rgb[ch])) };
}

// ------------------------------------------------------------------ beats ---
// PROPOSED multi-beat envelope. Each beat is an ordinary v1 FAIN frame (so
// today's grid.js decodes every beat unchanged); its payload starts with
// 0x1E 'B' id index count, which no JSON request can start with. The chunks
// concatenate back into the original single frame, whose own adler32 then
// guards the whole message.
const BEAT_HEADER = 5;
const V1_OVERHEAD = 12;

export function splitBeats(singleFrame, W, H, id = 1, mode = '6bit') {
  const per = capacityBytes(W, H, mode) - V1_OVERHEAD - BEAT_HEADER;
  if (per < 8) throw new Error('core too small for a beat');
  const count = Math.ceil(singleFrame.length / per);
  if (count > 255) throw new Error('too many beats');
  const beats = [];
  for (let i = 0; i < count; i++) {
    const chunk = singleFrame.subarray(i * per, (i + 1) * per);
    beats.push(frame(cat([0x1e, 0x42, id & 255, i, count], chunk), { forceV1: true }));
  }
  return beats;
}

export function isBeat(payload) {
  return payload.length >= BEAT_HEADER && payload[0] === 0x1e && payload[1] === 0x42;
}

// Collects beat payloads; returns the reassembled single frame when complete.
export function beatCollector() {
  const parts = new Map();
  let count = 0;
  return {
    add(payload) {
      count = payload[4];
      parts.set(payload[3], payload.subarray(BEAT_HEADER));
      if (parts.size < count) return null;
      return cat(...Array.from({ length: count }, (_, i) => parts.get(i)));
    },
    get received() { return parts.size; },
    get count() { return count; },
  };
}

// --------------------------------------------------------------- palettes ---
// levels[ch][0..3] in 0..255. Obsidian is today's LEVELS (0/40/80/120 gray).

export const OBSIDIAN = { id: 'obsidian', name: 'Obsidian (today)', levels: [[0, 40, 80, 120], [0, 40, 80, 120], [0, 40, 80, 120]] };

// A per-channel ramp tinted toward `hue`, desaturated only as far as grid.js
// calibration demands (every channel must span >= half the ruler white).
export function harmonic(hue, { top = 150, floorTint = 0.10, id = 'harmonic', name = 'Harmonic' } = {}) {
  const mean = (hue[0] + hue[1] + hue[2]) / 3 || 1;
  const h = hue.map((v) => (v / mean) * top);
  let best = null;
  for (let s = 1; s >= 0; s -= 0.02) {
    const hi = h.map((v) => Math.min(255, Math.round(top * (1 - s) + v * s)));
    const lo = hi.map((v) => Math.round(v * floorTint * s));
    const levels = [0, 1, 2].map((ch) => [0, 1, 2, 3].map((l) => Math.round(lo[ch] + ((hi[ch] - lo[ch]) * l) / 3)));
    const pal = { id, name, levels, chroma: s };
    if (checkPalette(pal).decodes) { best = pal; break; }
  }
  return best ?? OBSIDIAN;
}

export const symbolRgb = (pal, v) => pal.mono ? pal.ramp[v] : [pal.levels[0][(v >> 4) & 3], pal.levels[1][(v >> 2) & 3], pal.levels[2][v & 3]];

// Paints a grid as opaque integer-pixel cells through fillRect(x, y, w, h, rgb).
export function paintCore(fillRect, x, y, s, grid, pal) {
  const { W, H, cells } = grid;
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) fillRect(x + c * s, y + r * s, s, s, symbolRgb(pal, cells[r * W + c]));
  }
}

// Mirrors the acceptance rules in grid.js (decodeGrid/calibrate) and in the
// capture helper's DetectMarkerRgb, so a palette is judged by real code paths.
export function checkPalette(pal) {
  const L = pal.levels;
  const white = Math.floor((L[0][3] + L[1][3] + L[2][3]) / 3);
  const black = Math.floor((L[0][0] + L[1][0] + L[2][0]) / 3);
  const rows = [];
  const add = (ok, rule, where) => rows.push({ ok, rule, where });
  add(white >= 50, `ruler white ${white} >= 50`, 'grid.js');
  add(white >= 60, `ruler white ${white} >= 60`, 'capture');
  add(black < white / 2, `ruler black ${black} < white/2`, 'grid.js');
  add(black <= white / 4, `ruler black ${black} <= white/4`, 'capture');
  let spanOk = true;
  for (let ch = 0; ch < 3; ch++) {
    const c = L[ch];
    if (!(c[0] < c[1] && c[1] < c[2] && c[2] < c[3]) || c[3] - c[0] < white * 0.5) spanOk = false;
  }
  if (pal.mono) add(true, 'mono: quantized by luminance (proposed decoder)', 'mono decoder');
  else add(spanOk, 'every channel rises and spans >= white/2', 'grid.js');
  let stepOk = true;
  let prev = -1;
  for (let k = 0; k < 4; k++) {
    const lum = Math.floor((L[0][k] + L[1][k] + L[2][k]) / 3);
    if (k > 0 && lum < prev + white / 6) stepOk = false;
    prev = lum;
  }
  add(stepOk, 'calibration lum steps >= white/6', 'capture');
  const gray = [0, 1, 2, 3].every((k) => Math.abs(L[0][k] - L[1][k]) < 12 && Math.abs(L[1][k] - L[2][k]) < 12);
  add(gray, 'ruler + calibration are gray', 'capture (GrayRgb)');
  let margin = 255;
  if (pal.mono) { const lum = [0, 1, 2, 3].map((k) => (L[0][k] + L[1][k] + L[2][k]) / 3); for (let k = 1; k < 4; k++) margin = Math.min(margin, Math.round((lum[k] - lum[k - 1]) / 2)); }
  else for (let ch = 0; ch < 3; ch++) for (let k = 1; k < 4; k++) margin = Math.min(margin, (L[ch][k] - L[ch][k - 1]) / 2);
  const decodes = rows.filter((r) => r.where === 'grid.js').every((r) => r.ok);
  const needsCaptureChange = rows.some((r) => !r.ok && r.where.startsWith('capture'));
  return { rows, white, margin, decodes, needsCaptureChange };
}

// ---------------------------------------------------------------- locator ---
// PROPOSED: find the grid's top-left corner anywhere in an RGBA/RGB frame.
// Coarse pass: every `stride`-th row, look for >= 8 evenly spaced luminance
// flips (only ruler row 0 has them). Fine pass: snap to the exact corner and
// verify a generalized DetectMarkerRgb (any cell size, tinted rulers OK).

export function locate(img, { stride = 2, roi = null } = {}) {
  const { width: w, height: h, channels: ch, data } = img;
  const x0r = roi ? roi.x : 0;
  const y0r = roi ? roi.y : 0;
  const x1r = roi ? Math.min(w, roi.x + roi.w) : w;
  const y1r = roi ? Math.min(h, roi.y + roi.h) : h;
  const lum = (x, y) => { const i = (y * w + x) * ch; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
  for (let y = y0r; y < y1r; y += stride) {
    let runStart = -1, last = -1, spacing = 0, flips = 0;
    let prev = lum(x0r, y);
    for (let x = x0r + 1; x < x1r; x++) {
      const v = lum(x, y);
      const jump = Math.abs(v - prev) >= 24;
      prev = v;
      if (!jump) continue;
      if (last >= 0) {
        const gap = x - last;
        if (gap >= 2 && gap <= 8 && (flips === 0 || Math.abs(gap - spacing) <= 1)) {
          if (flips === 0) { spacing = gap; runStart = last; }
          flips++;
          if (flips >= 8) {
            let hit = null;
            for (const cs of [spacing, spacing - 1, spacing + 1]) {
              if (cs >= 2 && !hit) hit = refine(img, lum, runStart, x, y, cs);
            }
            if (hit) return hit;
            flips = 0;
          }
        } else {
          flips = 0;
        }
      }
      last = x;
    }
  }
  return null;
}

function refine(img, lum, runStart, runEnd, y, s) {
  const { width: w } = img;
  // The run's boundaries are s apart; white cell 0 starts at one of them
  // (the first may be the housing edge just left of the grid).
  for (let x0 = Math.max(0, runStart - 2 * s); x0 <= runEnd; x0 += s) {
    let x = Math.min(w - 1, x0 + 1);
    const ref = lum(x, y);
    if (ref < 50) continue;
    while (x > 0 && Math.abs(lum(x - 1, y) - ref) < 10) x--;
    let yy = y;
    while (yy > 0 && Math.abs(lum(x + 1, yy - 1) - ref) < 10) yy--;
    if (markerAt(img, lum, x, yy, s)) return { x, y: yy, cell: s };
  }
  return null;
}

function markerAt(img, lum, x0, y0, s) {
  const { width: w, height: h } = img;
  if (x0 + 9 * s >= w || y0 + 3 * s > h) return false;
  const c = (cx, cy) => lum(x0 + cx * s + (s >> 1), y0 + cy * s + (s >> 1));
  const white = c(0, 0);
  if (white < 50) return false;
  for (let i = 0; i < 8; i++) {
    const v = c(i, 0);
    if (i % 2 === 0 ? Math.abs(v - white) > white / 4 : v > white / 4) return false;
  }
  for (let r = 1; r < 3; r++) { // H can be 3 (one data row)
    const v = c(0, r);
    if (r % 2 === 0 ? Math.abs(v - white) > white / 4 : v > white / 4) return false;
  }
  // Calibration c1..c4 must be four clearly distinct colours (rising gray for
  // today's grids; any four colours for rune palettes).
  const rgbAt = (cx, cy) => {
    const i = ((y0 + cy * s + (s >> 1)) * w + x0 + cx * s + (s >> 1)) * img.channels;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };
  const cal = [1, 2, 3, 4].map((k) => rgbAt(k, 1));
  for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) if (dist(cal[a], cal[b]) < white / 6) return false;
  // The pixel left of / above the corner must not continue the white cell.
  if (x0 > 0 && Math.abs(lum(x0 - 1, y0 + 1) - white) < 10) return false;
  if (y0 > 0 && Math.abs(lum(x0 + 1, y0 - 1) - white) < 10) return false;
  return true;
}

// ----------------------------------------------------- rune constellation ---
// PROPOSED "floating runes" format. A small keystone carries the marker,
// calibration swatches and a layout header; the data lives ONLY in the stroke
// cells of N rune glyphs placed on a ring around a centre point. Everything
// that is not a stroke cell (between runes, inside their bounding boxes) is
// never sampled, so glow, world pixels and animation may show through.
//
// Three keystone treatments share the same 11x3 locator core (c0..c10 ruler,
// col 0 rows 1..2 ruler, r1 c1..c8 swatches 0..7) and self-identify via 3
// signature digits quantized against swatches 0..3:
//   - 'bar'      (C, baseline 21x3): sig (9,1)=3, (10,1)=1, (11,1)=2
//   - 'capstone' (A, 11x8 arch glyph): sig (9,1)=2, (10,1)=3, (10,2)=1
//   - 'band'     (B, 11x3 core + curved wings): sig (9,1)=1, (10,1)=3, (10,2)=2
//
// Header fields (26 base-4 digits in A/B; same fields in C):
//   bits (1), glyphSet (1: 0=elder, 1=titan, 2=tinker), N (2), step (2),
//   phase (3), seed (3), R (4), cx+512 (5), cy+512 (5).
// Slot i: angle index (phase + i * step) mod 64 on an integer cos/sin table,
// glyph (seed + 5*i) mod 12; stroke cells in raster order;
// each cell = nearest of K calibration swatches -> 2 or 3 bits, MSB first.

export const RUNE_G = 14;
export const KEY_W = 21;
export const KEY_CORE_W = 11;
export const RUNE_DARK = [8, 9, 11];
export const GLYPH_SET_IDS = ['elder', 'titan', 'tinker'];
export const KEYSTONE_MODES = ['capstone', 'band', 'bar'];

// Invented Elder-Futhark-like glyphs as polylines on a 0..12 grid (baseline).
const RUNE_DEFS = [
  [[[3, 0], [3, 12]], [[3, 1], [10, 4]], [[3, 5], [10, 8]]],
  [[[2, 12], [2, 0], [10, 4], [10, 12]]],
  [[[3, 0], [3, 12]], [[3, 3], [9, 6], [3, 9]]],
  [[[6, 0], [6, 12]], [[1, 5], [6, 0], [11, 5]]],
  [[[6, 0], [6, 12]], [[1, 1], [6, 6], [11, 1]]],
  [[[6, 0], [10, 4], [6, 8], [2, 4], [6, 0]], [[4, 6], [1, 12]], [[8, 6], [11, 12]]],
  [[[1, 0], [1, 12]], [[11, 0], [11, 12]], [[1, 0], [11, 12]], [[11, 0], [1, 12]]],
  [[[2, 0], [2, 12]], [[10, 0], [10, 12]], [[2, 4], [10, 8]]],
  [[[9, 0], [3, 4], [9, 8], [3, 12]]],
  [Array.from({ length: 13 }, (_, k) => [6 + 4.6 * Math.sin((k * Math.PI) / 6), 6 - 4.6 * Math.cos((k * Math.PI) / 6)]), [[6, 0], [6, 12]]],
  [[[3, 0], [3, 12]], [[3, 0], [9, 3], [3, 6], [10, 12]]],
  [[[6, 0], [6, 12]], [[1, 3], [11, 9]], [[11, 3], [1, 9]]],
];
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
const bitmapMask = (rows) => {
  const cells = [];
  for (let cy = 0; cy < RUNE_G; cy++) for (let cx = 0; cx < RUNE_G; cx++) {
    if (rows[cy][cx] === '#') cells.push([cx, cy]);
  }
  return cells;
};

// Lore-native Titan-forged 14x14 glyphs (Uldaman discs / Ironforge vault feel).
export const TITAN_GLYPHS = [
  { name: 'Vault Arch', rows: [
    '...########...',
    '..##########..',
    '.####....####.',
    '###........###',
    '##....##....##',
    '##...####...##',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '##..........##',
    '##..........##',
    '####......####',
    '####......####',
    '..............',
  ] },
  { name: 'Norgannon Disc', rows: [
    '....######....',
    '..##########..',
    '.###..##..###.',
    '###...##...###',
    '##....##....##',
    '##....##....##',
    '##..######..##',
    '##..######..##',
    '##....##....##',
    '##....##....##',
    '###...##...###',
    '.###..##..###.',
    '..##########..',
    '....######....',
  ] },
  { name: 'Vault Anvil', rows: [
    '##############',
    '##############',
    '..###....###..',
    '...###..###...',
    '....######....',
    '....##..##....',
    '....##..##....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###......###.',
    '##############',
    '##############',
    '..............',
  ] },
  { name: 'Waygate Pillars', rows: [
    '.###......###.',
    '.###......###.',
    '.############.',
    '.############.',
    '.###......###.',
    '.###..##..###.',
    '.###..##..###.',
    '.###..##..###.',
    '.###......###.',
    '.############.',
    '.############.',
    '.###......###.',
    '.###......###.',
    '..............',
  ] },
  { name: 'Astral Diamond', rows: [
    '......##......',
    '.....####.....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###..##..###.',
    '###..####..###',
    '###..####..###',
    '.###..##..###.',
    '..###....###..',
    '...###..###...',
    '....######....',
    '.....####.....',
    '......##......',
  ] },
  { name: 'Console Meander', rows: [
    '############..',
    '############..',
    '..........##..',
    '..........##..',
    '..######..##..',
    '..######..##..',
    '..##..##..##..',
    '..##..##..##..',
    '..##......##..',
    '..##......##..',
    '..##########..',
    '..##########..',
    '..............',
    '..............',
  ] },
  { name: 'Keeper Lens', rows: [
    '..............',
    '....######....',
    '..##########..',
    '.###......###.',
    '###...##...###',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '###...##...###',
    '.###......###.',
    '..##########..',
    '....######....',
    '..............',
  ] },
  { name: 'Keeper Trident', rows: [
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.###..##..###.',
    '..###.##.###..',
    '...########...',
    '....######....',
    '......##......',
    '......##......',
    '......##......',
    '..##########..',
    '..##########..',
    '..............',
  ] },
  { name: 'Earthen Crest', rows: [
    '.....####.....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###......###.',
    '###...##...###',
    '##...####...##',
    '....######....',
    '......##......',
    '......##......',
    '.############.',
    '.############.',
    '..............',
    '..............',
  ] },
  { name: 'Bastion Shield', rows: [
    '.############.',
    '.############.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '..##..##..##..',
    '..###.##.###..',
    '...########...',
    '....######....',
    '.....####.....',
    '......##......',
    '..............',
  ] },
  { name: 'Titan Sigil', rows: [
    '####......####',
    '####......####',
    '..###....###..',
    '..###.##.###..',
    '..###.##.###..',
    '....######....',
    '....##..##....',
    '....######....',
    '..###.##.###..',
    '..###.##.###..',
    '..###....###..',
    '.####....####.',
    '.####....####.',
    '..............',
  ] },
  { name: 'Obelisk Cross', rows: [
    '####......####',
    '####......####',
    '##.##....##.##',
    '...###..###...',
    '....######....',
    '.....####.....',
    '.....####.....',
    '....######....',
    '...###..###...',
    '##.##....##.##',
    '####......####',
    '####......####',
    '..............',
    '..............',
  ] },
];

// Lore-native Tinker schematic 14x14 glyphs (Gnomeregan & Goblin engineering).
export const TINKER_GLYPHS = [
  { name: 'Cogwheel', rows: [
    '.....####.....',
    '.....####.....',
    '..##########..',
    '..###....###..',
    '..##......##..',
    '####......####',
    '####......####',
    '####......####',
    '####......####',
    '..##......##..',
    '..###....###..',
    '..##########..',
    '.....####.....',
    '.....####.....',
  ] },
  { name: 'Spark Bolt', rows: [
    '.......#####..',
    '......#####...',
    '.....#####....',
    '....#####.....',
    '...#####......',
    '..###########.',
    '..###########.',
    '.......#####..',
    '......#####...',
    '.....#####....',
    '....#####.....',
    '...#####......',
    '..#####.......',
    '..............',
  ] },
  { name: 'Spanner', rows: [
    '........###...',
    '.......###..##',
    '......###..###',
    '......###.###.',
    '......######..',
    '.....######...',
    '....####......',
    '...####.......',
    '..####........',
    '.####.........',
    '####..........',
    '##.##.........',
    '####..........',
    '..............',
  ] },
  { name: 'Tesla Coil', rows: [
    '.##........##.',
    '..##......##..',
    '...###..###...',
    '.....####.....',
    '..##########..',
    '......##......',
    '.############.',
    '......##......',
    '...########...',
    '......##......',
    '....######....',
    '......##......',
    '..##########..',
    '..##########..',
  ] },
  { name: 'Pressure Gauge', rows: [
    '....######....',
    '..##########..',
    '.###......###.',
    '###........###',
    '##.......##.##',
    '##......##..##',
    '##.....##...##',
    '##....###...##',
    '##....##....##',
    '##..........##',
    '##############',
    '##############',
    '..............',
    '..............',
  ] },
  { name: 'Goggles', rows: [
    '..............',
    '..............',
    '..............',
    '.####....####.',
    '######..######',
    '##..##..##..##',
    '##..######..##',
    '##..######..##',
    '##..##..##..##',
    '######..######',
    '.####....####.',
    '..............',
    '..............',
    '..............',
  ] },
  { name: 'Piston', rows: [
    '..##########..',
    '..##########..',
    '......##......',
    '......##......',
    '.##...##...##.',
    '.##.######.##.',
    '.##.######.##.',
    '.##........##.',
    '.##........##.',
    '.##........##.',
    '.############.',
    '.############.',
    '..............',
    '..............',
  ] },
  { name: 'Transceiver', rows: [
    '......##......',
    '..##..##..##..',
    '.##...##...##.',
    '##....##....##',
    '##....##....##',
    '.##...##...##.',
    '..##..##..##..',
    '......##......',
    '.....####.....',
    '....##..##....',
    '...##....##...',
    '..##########..',
    '..##########..',
    '..............',
  ] },
  { name: 'Circuit Chip', rows: [
    '....##..##....',
    '....##..##....',
    '..##########..',
    '..##########..',
    '####......####',
    '####..##..####',
    '..##..##..##..',
    '..##..##..##..',
    '####..##..####',
    '####......####',
    '..##########..',
    '..##########..',
    '....##..##....',
    '....##..##....',
  ] },
  { name: 'Coil Spring', rows: [
    '.############.',
    '.############.',
    '.........###..',
    '....######....',
    '..###.........',
    '....######....',
    '.........###..',
    '....######....',
    '..###.........',
    '....######....',
    '.........###..',
    '.############.',
    '.############.',
    '..............',
  ] },
  { name: 'Turbine', rows: [
    '.....#####....',
    '.....#####....',
    '.....##.......',
    '.....##....##.',
    '##...##...###.',
    '###.#####.###.',
    '#############.',
    '.#############',
    '.###.#####.###',
    '.###...##...##',
    '.##....##.....',
    '.......##.....',
    '....#####.....',
    '....#####.....',
  ] },
  { name: 'Capacitor', rows: [
    '..............',
    '..............',
    '...##....##...',
    '...##....##...',
    '...##....##...',
    '...##.##.##...',
    '#####.##.#####',
    '#####.##.#####',
    '...##.##.##...',
    '...##....##...',
    '...##....##...',
    '...##....##...',
    '..............',
    '..............',
  ] },
];

// Stroke cells of each glyph in raster order (a 14 x 14 cell box, ~2-cell strokes).
export const RUNE_MASKS = RUNE_DEFS.map((def) => {
  const cells = [];
  for (let cy = 0; cy < RUNE_G; cy++) for (let cx = 0; cx < RUNE_G; cx++) {
    const p = [cx - 0.5, cy - 0.5];
    if (def.some((line) => line.some((pt, k) => k > 0 && segDist(p, line[k - 1], pt) <= 1.0))) cells.push([cx, cy]);
  }
  return cells;
});

export const GLYPH_SETS = {
  elder: { id: 'elder', idx: 0, name: 'Elder (baseline)', masks: RUNE_MASKS },
  titan: { id: 'titan', idx: 1, name: 'Titan-forged', masks: TITAN_GLYPHS.map((g) => bitmapMask(g.rows)) },
  tinker: { id: 'tinker', idx: 2, name: 'Tinker schematics', masks: TINKER_GLYPHS.map((g) => bitmapMask(g.rows)) },
};
export const glyphMasksFor = (set) => (GLYPH_SETS[typeof set === 'number' ? GLYPH_SET_IDS[set] : set] ?? GLYPH_SETS.elder).masks;
export const glyphSetIdx = (set) => (typeof set === 'number' ? set : (GLYPH_SETS[set]?.idx ?? 0));

// Keystone treatment A ('capstone'): 26 header digits arranged as a symmetrical
// 11x8 crown arch glyph below the 11x2 lintel.
export const CAPSTONE_HDR = [
  [1, 2], [9, 2],
  [0, 3], [1, 3], [5, 3], [9, 3], [10, 3],
  [0, 4], [1, 4], [4, 4], [5, 4], [6, 4], [9, 4], [10, 4],
  [0, 5], [1, 5], [5, 5], [9, 5], [10, 5],
  [1, 6], [2, 6], [8, 6], [9, 6],
  [2, 7], [5, 7], [8, 7],
];

// Additional 8 calibration swatches (indices 8..15) tucked symmetrically inside
// the Capstone inner arch when bits == 4 (16-colour Twin Flame).
export const CAPSTONE_SWATCHES_HI = [
  [2, 2], [3, 2], [4, 2], [6, 2], [7, 2], [8, 2],
  [4, 3], [6, 3],
];

// Keystone treatment B ('band'): 11x3 studded core + symmetrical integer-stepped
// curved wings stepping downward from c=-2..-10 (left) and c=12..20 (right).
export function bandWingCell(side, k) {
  const dx = 6 + k; // k = 1..9 -> dx = 7..15
  const r = 1 + Math.floor((dx * dx - 36) / 36);
  const c = side < 0 ? -1 - k : 11 + k;
  return [c, r];
}
export const BAND_HDR = [
  ...Array.from({ length: 9 }, (_, i) => [1 + i, 2]),
  ...Array.from({ length: 9 }, (_, i) => bandWingCell(-1, i + 1)),
  ...Array.from({ length: 8 }, (_, i) => bandWingCell(1, i + 1)),
];
export const BAND_ALL_WINGS = [
  ...Array.from({ length: 9 }, (_, i) => bandWingCell(-1, i + 1)),
  ...Array.from({ length: 9 }, (_, i) => bandWingCell(1, i + 1)),
];

// Integer trig so every implementation (JS, Lua, C++) lands on the same cells.
export const COS64 = Array.from({ length: 64 }, (_, a) => Math.round(1024 * Math.cos((2 * Math.PI * a) / 64)));
export const SIN64 = Array.from({ length: 64 }, (_, a) => Math.round(1024 * Math.sin((2 * Math.PI * a) / 64)));
export const runeGlyph = (seed, i) => (seed + i * 5) % 12;
// h = { N, step, R, phase, seed, cx, cy, glyphSet?, keystone? } in cells, relative to the keystone origin.
// step === 0 distributes N runes evenly around all 64 angles (fixes Ring 12's 3-o'clock gap).
export function runeSlots(h) {
  const step = h.step ?? Math.floor(64 / h.N);
  return Array.from({ length: h.N }, (_, i) => {
    const a = step === 0
      ? (h.phase + Math.floor((i * 64 + Math.floor(h.N / 2)) / h.N)) % 64
      : (h.phase + i * step) % 64;
    return { x: h.cx + Math.round((h.R * COS64[a]) / 1024) - RUNE_G / 2, y: h.cy + Math.round((h.R * SIN64[a]) / 1024) - RUNE_G / 2, glyph: runeGlyph(h.seed, i), angle: a };
  });
}

export function keystoneClaimedSet(mode = 'bar') {
  const claimed = new Set();
  const mark = (c, r) => claimed.add(`${c},${r}`);
  if (mode === 'capstone') {
    for (let r = -1; r <= 8; r++) for (let c = -1; c <= KEY_CORE_W; c++) mark(c, r);
  } else if (mode === 'band') {
    for (let r = -1; r <= 3; r++) for (let c = -1; c <= KEY_CORE_W; c++) mark(c, r);
    for (const [wc, wr] of BAND_ALL_WINGS) {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) mark(wc + dx, wr + dy);
    }
  } else {
    for (let r = -1; r <= 3; r++) for (let c = -1; c <= KEY_W; c++) mark(c, r);
  }
  return claimed;
}

// Data cells per slot. A cell already claimed by the keystone (+ socket) or an
// earlier rune is skipped, so tight rings and big glyphs never collide.
export function runeCells(h) {
  const mode = h.keystone ?? 'bar';
  const masks = glyphMasksFor(h.glyphSet);
  const claimed = keystoneClaimedSet(mode);
  return runeSlots(h).map((sl) => ({ ...sl, mask: masks[sl.glyph].filter(([mx, my]) => {
    const k = `${sl.x + mx},${sl.y + my}`;
    if (claimed.has(k)) return false;
    claimed.add(k); return true;
  }) }));
}
export const runeCapacityBits = (h, bits) => runeCells(h).reduce((n, sl) => n + sl.mask.length * bits, 0);

const digits4 = (n, k) => Array.from({ length: k }, (_, i) => Math.floor(n / 4 ** (k - 1 - i)) % 4);
const lumOf = (c) => (c[0] + c[1] + c[2]) / 3;
export const runeWhite = (pal) => pal.swatches.reduce((a, c) => (lumOf(c) > lumOf(a) ? c : a));

function packHeader26(h, bits) {
  const step = h.step ?? Math.floor(64 / h.N);
  const bitsCode = bits === 4 ? 3 : bits === 3 ? 2 : 1;
  const nCode = h.N === 16 ? 0 : h.N;
  return [
    bitsCode,
    glyphSetIdx(h.glyphSet),
    ...digits4(nCode, 2),
    ...digits4(step, 2),
    ...digits4(h.phase, 3),
    ...digits4(h.seed, 3),
    ...digits4(h.R, 4),
    ...digits4(h.cx + 512, 5),
    ...digits4(h.cy + 512, 5),
  ];
}

function buildKeystoneCells(h, pal) {
  const mode = h.keystone ?? 'bar';
  const bits = pal.bits;
  const W = 'W', D = 'D';
  const key = [];
  if (mode === 'capstone' || mode === 'band') {
    for (let c = 0; c < KEY_CORE_W; c++) key.push([c, 0, c % 2 === 0 ? W : D]);
    key.push([0, 1, D], [0, 2, W]);
    for (let c = 1; c <= 8; c++) key.push([c, 1, (c - 1) % pal.swatches.length]);
    if (mode === 'capstone' && bits === 4) {
      for (let i = 0; i < CAPSTONE_SWATCHES_HI.length; i++) {
        key.push([CAPSTONE_SWATCHES_HI[i][0], CAPSTONE_SWATCHES_HI[i][1], 8 + i]);
      }
    }
    const sig = mode === 'capstone' ? [2, 3, 1] : [1, 3, 2];
    key.push([9, 1, sig[0]], [10, 1, sig[1]], [10, 2, sig[2]]);
    const hdr = packHeader26(h, bits);
    const coords = mode === 'capstone' ? CAPSTONE_HDR : BAND_HDR;
    for (let i = 0; i < coords.length; i++) key.push([coords[i][0], coords[i][1], hdr[i]]);
    if (mode === 'band') {
      const [sc, sr] = bandWingCell(1, 9);
      key.push([sc, sr, h.seed % 4]); // decorative symmetry tip (not read)
    }
    return key;
  }
  const nCode = h.N === 16 ? 0 : h.N;
  const row1 = [3, 1, 2, bits === 3 ? 2 : 1, ...digits4(nCode, 2), ...digits4(h.step ?? Math.floor(64 / h.N), 2), ...digits4(h.phase, 3)];
  const gIdx = glyphSetIdx(h.glyphSet);
  const row2 = [...digits4(h.seed, 3), ...digits4(h.R, 4), ...digits4(h.cx + 512, 5), ...digits4(h.cy + 512, 5), gIdx, 3];
  for (let r = 0; r < 3; r++) for (let c = 0; c < KEY_W; c++) {
    let v;
    if (r === 0) v = c % 2 === 0 ? W : D;
    else if (c === 0) v = r % 2 === 0 ? W : D;
    else if (r === 1) v = c <= 8 ? (c - 1) % pal.swatches.length : row1[c - 9] ?? (c * 7) % 4;
    else v = c <= row2.length ? row2[c - 1] : (c * 7) % 4;
    key.push([c, r, v]);
  }
  return key;
}

// Builds one beat: keystone cells + per-slot stroke symbols (indexes into pal.swatches).
export function buildRunes(frameBytes, h, pal, { seed = 1 } = {}) {
  const bits = pal.bits;
  let rnd = seed >>> 0 || 1;
  const filler = () => { rnd ^= rnd << 13; rnd ^= rnd >>> 17; rnd ^= rnd << 5; return (rnd >>> 0) % (1 << bits); };
  const totalBits = frameBytes.length * 8;
  let k = 0;
  const nextSym = () => {
    if (k >= totalBits) { k += bits; return filler(); }
    let v = 0;
    for (let i = 0; i < bits; i++, k++) v = (v << 1) | (k < totalBits ? (frameBytes[k >> 3] >> (7 - (k & 7))) & 1 : 0);
    return v;
  };
  const slots = runeCells(h).map((sl) => ({ ...sl, cells: sl.mask.map(([mx, my]) => [mx, my, nextSym()]) }));
  const key = buildKeystoneCells(h, pal);
  return { h, key, slots, bitsUsed: totalBits, bitsCap: k };
}
export const runeKeyRgb = (pal, v) => (v === 'W' ? runeWhite(pal) : v === 'D' ? RUNE_DARK : pal.swatches[v]);

// Paints a built beat at keystone origin (x, y) through fillRect(x, y, w, h, rgb).
export function paintRunes(fillRect, x, y, s, built, pal, { key = true, slots = true } = {}) {
  if (slots) for (const sl of built.slots) for (const [mx, my, v] of sl.cells) fillRect(x + (sl.x + mx) * s, y + (sl.y + my) * s, s, s, pal.swatches[v]);
  if (key) for (const [c, r, v] of built.key) fillRect(x + c * s, y + r * s, s, s, runeKeyRgb(pal, v));
}

// Bounding box of a constellation in cells (keystone included), relative to its origin.
export function runeBounds(h) {
  const mode = h.keystone ?? 'bar';
  let x0 = mode === 'band' ? -10 : 0;
  let y0 = 0;
  let x1 = mode === 'capstone' ? KEY_CORE_W : KEY_W;
  let y1 = mode === 'capstone' ? 8 : mode === 'band' ? 7 : 3;
  for (const sl of runeSlots(h)) { x0 = Math.min(x0, sl.x); y0 = Math.min(y0, sl.y); x1 = Math.max(x1, sl.x + RUNE_G); y1 = Math.max(y1, sl.y + RUNE_G); }
  return { x0, y0, x1, y1 };
}

function runeReader(img, x0, y0, s) {
  const { width: w, height: h, channels: ch, data } = img;
  return (cx, cy) => {
    const px = x0 + cx * s + (s >> 1), py = y0 + cy * s + (s >> 1);
    if (px < 0 || py < 0 || px >= w || py >= h) throw new Error('rune off-image');
    const i = (py * w + px) * ch;
    return [data[i], data[i + 1], data[i + 2]];
  };
}

// Identifies the keystone treatment at (x0, y0): 'bar' | 'capstone' | 'band' | null.
export function detectRuneKeyMode(img, x0, y0, s) {
  try {
    const at = runeReader(img, x0, y0, s);
    const cal = [1, 2, 3, 4].map((c) => at(c, 1));
    const s0 = nearest(cal, at(9, 1));
    const s1 = nearest(cal, at(10, 1));
    if (s0 === 3 && s1 === 1 && nearest(cal, at(11, 1)) === 2) return 'bar';
    if (s0 === 2 && s1 === 3 && nearest(cal, at(10, 2)) === 1) return 'capstone';
    if (s0 === 1 && s1 === 3 && nearest(cal, at(10, 2)) === 2) return 'band';
    return null;
  } catch { return null; }
}

// True when the marker at (x0, y0) is any rune keystone.
export function isRuneKey(img, x0, y0, s) {
  return detectRuneKeyMode(img, x0, y0, s) !== null;
}

// Detailed rune decoder: returns frame bytes plus header, palette, and cell samples for diagnostics.
export function decodeRunesDetailed(img, x0, y0, s) {
  const mode = detectRuneKeyMode(img, x0, y0, s);
  if (!mode) throw new Error('not a rune keystone');
  const at = runeReader(img, x0, y0, s);
  const cal4 = [1, 2, 3, 4].map((c) => at(c, 1));
  const q = (c, r) => nearest(cal4, at(c, r));
  let bits, h;
  if (mode === 'bar') {
    const num = (c0, r, k) => { let n = 0; for (let i = 0; i < k; i++) n = n * 4 + q(c0 + i, r); return n; };
    bits = q(12, 1) === 2 ? 3 : 2;
    const gIdx = q(19, 2) === 3 ? q(18, 2) : 0;
    const rawN = num(13, 1, 2);
    h = {
      keystone: 'bar',
      glyphSet: GLYPH_SET_IDS[gIdx] ?? 'elder',
      N: rawN === 0 ? 16 : rawN, step: num(15, 1, 2), phase: num(17, 1, 3),
      seed: num(1, 2, 3), R: num(4, 2, 4), cx: num(8, 2, 5) - 512, cy: num(13, 2, 5) - 512,
    };
  } else {
    const coords = mode === 'capstone' ? CAPSTONE_HDR : BAND_HDR;
    const d = coords.map(([c, r]) => q(c, r));
    const num = (off, k) => { let n = 0; for (let i = 0; i < k; i++) n = n * 4 + d[off + i]; return n; };
    bits = d[0] === 3 ? 4 : d[0] === 2 ? 3 : 2;
    const rawN = num(2, 2);
    h = {
      keystone: mode,
      glyphSet: GLYPH_SET_IDS[d[1]] ?? 'elder',
      N: rawN === 0 ? 16 : rawN, step: num(4, 2), phase: num(6, 3),
      seed: num(9, 3), R: num(12, 4), cx: num(16, 5) - 512, cy: num(21, 5) - 512,
    };
  }
  if (h.N < 1) throw new Error('rune header');
  const cal = bits === 4 && mode === 'capstone'
    ? [...Array.from({ length: 8 }, (_, i) => at(1 + i, 1)), ...CAPSTONE_SWATCHES_HI.map(([c, r]) => at(c, r))]
    : Array.from({ length: 1 << bits }, (_, i) => at(1 + i, 1));
  const out = [];
  const samples = [];
  let acc = 0, n = 0;
  const slots = runeCells(h);
  for (const [si, sl] of slots.entries()) {
    for (const [mx, my] of sl.mask) {
      const rgb = at(sl.x + mx, sl.y + my);
      const sym = nearest(cal, rgb);
      const dBest = dist(rgb, cal[sym]);
      let dSecond = Infinity;
      for (let l = 0; l < cal.length; l++) if (l !== sym) dSecond = Math.min(dSecond, dist(rgb, cal[l]));
      samples.push({ slot: si, cx: sl.x + mx, cy: sl.y + my, rgb, sym, dBest, margin: dSecond - dBest });
      acc = (acc << bits) | sym;
      n += bits;
      if (n >= 8) { out.push((acc >> (n - 8)) & 255); n -= 8; acc &= (1 << n) - 1; }
    }
  }
  return { bytes: Uint8Array.from(out), mode, bits, header: h, cal4, cal, slots, samples };
}

// PROPOSED rune decoder: returns the raw frame bytes for the real parseFrame.
export function decodeRunes(img, x0, y0, s) {
  return decodeRunesDetailed(img, x0, y0, s).bytes;
}

// Splits a frame across beats; each beat re-inscribes new glyphs and moves
// the ring (a full ring rotates, an arc sways back and forth).
export function runeBeats(single, layout, bits, id = 7) {
  const step = layout.step ?? Math.floor(64 / layout.N);
  const full = step === 0 || step * layout.N >= 60;
  const move = (j) => (full ? j * 3 : [0, 1, 0, -1][j % 4]);
  const hdrFor = (j) => ({ ...layout, step, phase: ((layout.phase ?? 0) + move(j) + 64) % 64, seed: (11 + j * 7) % 64 });
  const cap = (j) => Math.floor(runeCapacityBits(hdrFor(j), bits) / 8);
  if (cap(0) >= single.length) return [{ h: hdrFor(0), frame: single }];
  const chunks = [];
  for (let off = 0, j = 0; off < single.length; j++) {
    const per = cap(j) - V1_OVERHEAD - BEAT_HEADER;
    if (per < 8) throw new Error('ring too small for a beat');
    chunks.push(single.subarray(off, off + per)); off += per;
    if (j > 254) throw new Error('too many beats');
  }
  return chunks.map((c, j) => ({ h: hdrFor(j), frame: frame(cat([0x1e, 0x42, id & 255, j, chunks.length], c), { forceV1: true }) }));
}

// Rune palettes: any K = 4 (2 bits) or 8 (3 bits) colours that stay far apart.
const hsvToRgb = (h, sat, v) => {
  h = ((h % 360) + 360) % 360;
  const c = v * sat, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r, g, b].map((u) => Math.round((u + m) * 255));
};
const hueOf = ([r, g, b]) => {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn || 1;
  return mx === r ? 60 * (((g - b) / d) % 6) : mx === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
};
// Four bright neighbouring tints of one hue: deep -> hue -> warm/cool shift -> pale.
function glowRamp(hue, { sats = [0.9, 0.75, 0.5, 0.15], vals = [0.8, 1, 1, 1], dh = [-8, 0, 10, 20] } = {}) {
  const h0 = hueOf(hue);
  return sats.map((sat, i) => hsvToRgb(h0 + dh[i], sat, vals[i]));
}
export const GEMS = [[225, 45, 80], [245, 150, 40], [250, 225, 100], [50, 200, 110], [60, 215, 230], [70, 110, 245], [175, 85, 235], [240, 236, 250]];
export function runePalette(kind, hue, hue2) {
  if (kind === 'duo') return { id: 'rune-duo', name: 'Twin flame (8 colours)', bits: 3, swatches: [...glowRamp(hue, { sats: [0.95, 0.75, 0.5, 0.12], vals: [0.72, 1, 1, 1] }), ...glowRamp(hue2, { sats: [1, 0.85, 0.62, 0.4], vals: [0.75, 0.9, 1, 1], dh: [-6, 0, 6, 12] })] };
  if (kind === 'prism') return { id: 'rune-prism', name: 'Gemstones (8 colours)', bits: 3, swatches: GEMS };
  return { id: 'rune-glow', name: 'Single glow (4 colours)', bits: 2, swatches: glowRamp(hue) };
}
export function checkRunePalette(pal) {
  const sw = pal.swatches;
  let minD = Infinity, pair = null;
  for (let a = 0; a < sw.length; a++) for (let b = a + 1; b < sw.length; b++) { const d = dist(sw[a], sw[b]); if (d < minD) { minD = d; pair = [a, b]; } }
  const white = runeWhite(pal), wl = lumOf(white);
  const cal = sw.slice(0, 4);
  let calD = Infinity;
  for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) calD = Math.min(calD, dist(cal[a], cal[b]));
  const rows = [
    { ok: minD >= 48, rule: `every pair of colours >= 48 apart (closest ${Math.round(minD)}, swatches ${pair})`, where: 'rune decoder' },
    { ok: wl >= 60, rule: `ruler bright ${Math.round(wl)} >= 60`, where: 'locator' },
    { ok: calD >= wl / 6, rule: `swatches 0..3 distinct (${Math.round(calD)} >= ${Math.round(wl / 6)})`, where: 'locator' },
    { ok: Math.min(...sw.map(lumOf)) >= 70, rule: `dimmest stroke lum ${Math.round(Math.min(...sw.map(lumOf)))} >= 70 (no dark specks in the strokes)`, where: 'look' },
  ];
  return { rows, minD, margin: Math.floor(minD / 2), decodes: rows.every((r) => r.ok || r.where === 'look') };
}

export function crop(img, x, y, cw, chh) {
  const { width: w, height: h, channels: ch, data } = img;
  cw = Math.min(cw, w - x);
  chh = Math.min(chh, h - y);
  const out = new Uint8Array(cw * chh * ch);
  for (let r = 0; r < chh; r++) {
    const src = ((y + r) * w + x) * ch;
    out.set(data.subarray(src, src + cw * ch), r * cw * ch);
  }
  return { width: cw, height: chh, channels: ch, data: out };
}

// ---------------------------------------------------------- capture model ---
// Port of ShouldEmitStrip (ForeverAICompanionCapture.cpp) + the watcher's
// per-seq handling (companion/src/watcher.js), driven by a frame source.

export function captureTracker() {
  return { seq: 0, tries: 0, visible: false, lastEmitAt: -Infinity };
}

export function shouldEmit(tr, hasMarker, now) {
  if (!hasMarker) { tr.visible = false; return false; }
  if (!tr.visible) { tr.visible = true; tr.seq++; tr.tries = 0; tr.lastEmitAt = -Infinity; }
  if (tr.tries >= 3) return false;
  if (tr.tries > 0 && now - tr.lastEmitAt < 40) return false;
  return true;
}

// ------------------------------------------------------- gate / timeline ---
// Opaque Core Gate: ornaments may animate freely; the sampled core is either
// fully absent or fully opaque. env = { preMs, holdMs, gapMs, postMs }.

export function timeline(beats, env, frameMs) {
  const hold = Math.max(env.holdMs, 6 * frameMs); // Uplink.SHOW_SECONDS + SHOW_FRAMES
  const spans = [];
  let t = 0;
  spans.push({ phase: 'pre', start: t, end: (t += env.preMs) });
  for (let b = 0; b < beats; b++) {
    if (b > 0) spans.push({ phase: 'gap', beat: b, start: t, end: (t += env.gapMs) });
    spans.push({ phase: 'hold', beat: b, start: t, end: (t += hold) });
  }
  spans.push({ phase: 'post', start: t, end: (t += env.postMs) });
  return { spans, total: t };
}

export function phaseAt(tl, t) {
  if (t < 0 || t >= tl.total) return { phase: 'idle', k: 0, beat: -1 };
  for (const s of tl.spans) {
    if (t < s.end) return { phase: s.phase, beat: s.beat ?? -1, k: (t - s.start) / (s.end - s.start), local: t - s.start, dur: s.end - s.start };
  }
  return { phase: 'idle', k: 0, beat: -1 };
}
