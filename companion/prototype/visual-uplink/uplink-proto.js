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
  let prev = -1;
  for (let k = 1; k <= 4; k++) {
    const v = c(k, 1);
    if (k > 1 && v < prev + white / 6) return false;
    prev = v;
  }
  // The pixel left of / above the corner must not continue the white cell.
  if (x0 > 0 && Math.abs(lum(x0 - 1, y0 + 1) - white) < 10) return false;
  if (y0 > 0 && Math.abs(lum(x0 + 1, y0 - 1) - white) < 10) return false;
  return true;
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
