// The "veil" sheet of The Drowned Séance, Vespera's Effort Look (#157, design in
// #134 section 1.2): a port of bake/veil.mjs from the prototype (tag
// archive/prototype/vespera-ashveil). Per frame: sculpt -> depth map -> an elastic
// membrane draped over it -> two rim-lit passes and the inner light. Everything is
// computed here — zero Blizzard art. The order of the sums and the 32-bit floats are
// kept, so the sheet equals the prototype's veil.png pixel for pixel.
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { face, hand, depth, clamp, lerp, sm } from './face.mjs';

// Value noise (the only part of the prototype's r3d.mjs the bake uses).
const h2 = (x, y) => { let n = (x * 374761393 + y * 668265263) | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; };
const vn = (x, y) => { const X = Math.floor(x), Y = Math.floor(y), u = x - X, v = y - Y, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v); return lerp(lerp(h2(X, Y), h2(X + 1, Y), a), lerp(h2(X, Y + 1), h2(X + 1, Y + 1), a), b); };
const fbm = (x, y) => vn(x, y) * 0.55 + vn(x * 2.1 + 9, y * 2.1 + 4) * 0.29 + vn(x * 4.3 + 3, y * 4.3 + 7) * 0.16;

const AW = 324, AH = 100;
const K = 2, W = AW * K, H = AH * K; // solve at 2x, store at 512x158
// rise: face height above the brew's rest level. cling: how hard the skin is sucked onto the forms.
// guests: [x, y, scale, roll, rise]
const G = [[113, 76, 0.42, 0.34, -2], [214, 79, 0.40, -0.42, -2], [19, 40, 0.50, 0.24, -1], [306, 43, 0.50, -0.28, -1], [44, 86, 0.36, -0.5, -1], [282, 88, 0.36, 0.5, -1]];
const FRAMES = [
  { key: 'c1', rise: -21, cling: 0.12, hands: null, hair: 0.25 },
  { key: 'c2', rise: -11, cling: 0.26, hands: null, hair: 0.55 },
  { key: 'c3', rise: -5, cling: 0.45, hands: { z: -9, claw: 0.7 }, hair: 0.8 },
  { key: 'c4', rise: 3, cling: 0.7, open: 0.16, hands: { z: 4, claw: 0.35 }, hair: 1 },
  { key: 'c5', rise: 9, cling: 0.95, open: 0.34, hands: { z: 11, claw: 0.15 }, hair: 1.1 },
  { key: 's2', rise: -10, cling: 0.5, open: 0.55, hollow: 0.8, hands: { z: -10, claw: 1 }, hair: 0.7, guests: 0 },
  { key: 's3', rise: -1, cling: 0.7, open: 0.75, hollow: 0.9, hands: { z: 0, claw: 0.9 }, hair: 0.9, guests: 2 },
  { key: 's4', rise: 6, cling: 0.9, open: 0.9, hollow: 1, hands: { z: 8, claw: 0.7 }, hair: 1.1, guests: 4 },
  { key: 's5', rise: 13, cling: 1.1, open: 1, hollow: 1, hands: { z: 16, claw: 0.55 }, hair: 1.2, guests: 6 },
];
const FX = 162, FY = 52, HX = 78, HY = 38; // panel y up
// one mirrored half-turn apart, so breathing never reads as a loop of a still
function heights(F, ph = 0) {
  const Z = new Float32Array(W * H).fill(-60), lift = ph * 1.6, op = clamp((F.open || 0) + ph * (F.hollow ? 0.13 : 0.03)), ho = F.hollow || 0;
  const stamp = (f, cx, cy, sc, roll, dz, R) => { const c = Math.cos(roll), s = Math.sin(roll); for (let j = Math.max(0, Math.floor((AH - cy - R) * K)); j < Math.min(H, (AH - cy + R) * K); j++) for (let i = Math.max(0, Math.floor((cx - R) * K)); i < Math.min(W, (cx + R) * K); i++) { const X = ((i + 0.5) / K - cx) / sc, Y = (AH - (j + 0.5) / K - cy) / sc, z = depth(f, X * c + Y * s, Y * c - X * s) * sc + dz; if (z > Z[j * W + i]) Z[j * W + i] = z; } };
  stamp((x, y, z) => face(x, y, z, op, ho), FX, FY, 1, 0.05, F.rise - 22 + lift, 64);
  if (F.hands) { const h = F.hands, cl = clamp(h.claw - ph * 0.12); stamp((x, y, z) => hand(x, y, z, cl), HX, HY, 1.3, 0.24, h.z + lift, 78); stamp((x, y, z) => hand(-x, y, z, cl), 324 - HX, HY + 1, 1.3, -0.24, h.z + lift, 78); }
  for (const [x, y, sc, roll, r] of G.slice(0, F.guests || 0)) stamp((a, b, c) => face(a, b, c, clamp(0.7 + 0.3 * Math.sin(x) + ph * 0.2), 1) + Math.max(0, -34 - b) * 0.9, x, y, sc, roll, r - 16 * sc + F.rise * 0.12 + lift * 0.6, 92 * sc);
  return Z;
}
// projected SOR, coarse to fine: laplace(u) = -suck, u >= obstacle
function membrane(Z, suck, hs) {
  const lv = []; let z = Z, w = W, h = H; lv.push({ z, w, h }); for (let l = 0; l < 4; l++) { const W2 = w >> 1, H2 = h >> 1, q = new Float32Array(W2 * H2); for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) q[j * W2 + i] = Math.max(z[2 * j * w + 2 * i], z[2 * j * w + 2 * i + 1], z[(2 * j + 1) * w + 2 * i], z[(2 * j + 1) * w + 2 * i + 1]); z = q; w = W2; h = H2; lv.push({ z, w, h }); }
  let u = null, pw = 0, ph = 0; for (let l = 4; l >= 0; l--) { const { z, w, h } = lv[l], v = new Float32Array(w * h), s = suck * 4 ** l / (K * K), O = 1.86;
    if (u) for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) v[j * w + i] = u[Math.min(ph - 1, j >> 1) * pw + Math.min(pw - 1, i >> 1)];
    for (let it = 0; it < 420; it++) for (let c = 0; c < 2; c++) for (let j = 0; j < h; j++) for (let i = (j + c) & 1; i < w; i += 2) { const k = j * w + i, a = v[i ? k - 1 : k + 1], b = v[i < w - 1 ? k + 1 : k - 1], e = v[j ? k - w : k + w], f = v[j < h - 1 ? k + w : k - w]; let n = v[k] + O * ((a + b + e + f - s * (1 + hs * HM(i / w * AW))) * 0.25 - v[k]); const lo = Math.max(z[k], -7); v[k] = n < lo ? lo : n; }
    u = v; pw = w; ph = h; }
  return u;
}
const HM = (x) => Math.exp(-(((x - HX) / 34) ** 4)) + Math.exp(-(((x - 324 + HX) / 34) ** 4));
const blur = (a, r) => { const t = new Float32Array(W * H), o = new Float32Array(W * H), n = 2 * r + 1; for (let j = 0; j < H; j++) { let s = 0; for (let i = -r; i <= r; i++) s += a[j * W + clamp(i, 0, W - 1)]; for (let i = 0; i < W; i++) { t[j * W + i] = s / n; s += a[j * W + Math.min(W - 1, i + r + 1)] - a[j * W + Math.max(0, i - r)]; } } for (let i = 0; i < W; i++) { let s = 0; for (let j = -r; j <= r; j++) s += t[clamp(j, 0, H - 1) * W + i]; for (let j = 0; j < H; j++) { o[j * W + i] = s / n; s += t[Math.min(H - 1, j + r + 1) * W + i] - t[Math.max(0, j - r) * W + i]; } } return o; };
// hair: long drifting ribbons that leave the scalp and fill the whole pool
const STR = (() => { const o = []; for (let k = 0; k < 90; k++) { const sd = (n) => { const s = Math.sin(k * 91.7 + n * 47.3) * 43758.5453; return s - Math.floor(s); }, side = k % 2 ? 1 : -1, a = lerp(0.10, 2.3, ((k >> 1) + 0.6 * sd(1)) / 45), P = []; let x = FX + side * Math.sin(a) * 31, y = FY + 18 + Math.cos(a) * 34, dir = side > 0 ? Math.PI / 2 - a : Math.PI / 2 + a; const wv = 1 + 0.12 * sd(2), pz = a * 2.6 + side, len = 100 + 80 * sd(4); for (let q = 0; q < len; q++) { P.push([x, y, q / len]); dir += side * (-0.004) + 0.040 * Math.sin(q * 0.052 * wv + pz) + (y > 92 ? -side * 0.05 : y < 10 ? side * 0.05 : 0); x += Math.cos(dir) * 1.15; y += Math.sin(dir) * 1.15; } o.push({ P, r: 0.9 + 1.5 * sd(5) ** 2, h: 1.3 + 1.6 * sd(6) }); } return o; })();
let HAIR = null; const hair = () => { if (HAIR) return HAIR; const a = new Float32Array(W * H); for (const s of STR) for (const [x, y, u] of s.P) { const r = s.r * (1 - u * 0.6) * K, X = x * K, Y = (AH - y) * K, R = Math.ceil(r + 1); for (let j = Math.floor(Y - R); j <= Y + R; j++) for (let i = Math.floor(X - R); i <= X + R; i++) if (i >= 0 && j >= 0 && i < W && j < H) { const q = ((i - X) ** 2 + (j - Y) ** 2) / (r * r); if (q < 1) { const v = s.h * Math.sqrt(1 - q) * sm(0, 0.08, u) * (1 - u * u); if (v > a[j * W + i]) a[j * W + i] = v; } } } return (HAIR = blur(a, 1)); };
function render(F, ph) {
  const Z = heights(F, ph), u0 = membrane(Z, 0.022 + 0.040 * F.cling, 1.7), S = blur(blur(u0, 1), 1), hr = hair(), Bm = blur(blur(Z.map((z, k) => sm(13, 5, S[k] - z)), 3), 2), u = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const k = j * W + i, x = i / K, y = j / K, flat = 1 - sm(2, 12, S[k]), wx = fbm(x * 0.03 + 5, y * 0.045 + 2) * 6, rp = Math.sin((Math.hypot((x - FX) * 0.8, (y - 52) * 1.5) * 0.30) - ph * 3.1 + wx) * 0.34; const body = Bm[k]; u[k] = S[k] + hr[k] * (1 - body) * F.hair * (0.30 + 0.70 * flat) + flat * (rp + (fbm(x * 0.035 + ph * 0.35, y * 0.06) - 0.5) * 2.6); }
  const lo = blur(blur(u, 13), 13), mid = blur(u, 4), out = { L: new Float32Array(W * H * 3), R: new Float32Array(W * H * 3), E: new Float32Array(W * H) };
  const gap = new Float32Array(W * H); for (let k = 0; k < W * H; k++) gap[k] = 0;
  if (F.hollow) { // light trapped behind the skin: strongest over empty eyes and the open mouth
    const eye = (cx, cy, sc, roll, op, w) => { const c = Math.cos(roll), s = Math.sin(roll), J = op * 15; for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const X = ((i + 0.5) / K - cx) / sc, Y = (AH - (j + 0.5) / K - cy) / sc; if (Math.abs(X) > 50 || Math.abs(Y) > 60) continue; const x = Math.abs(X * c + Y * s), y = Y * c - X * s, e = Math.hypot((x - 14.6) / 9.4, (y - 4.4 + 0.10 * (x - 14.6)) / (5.2 + 1.8 * w)), up = -22.4, lw = -24.9 - J * 0.92 + 2, m = Math.hypot(x / 8.4, (y - (up + lw) / 2) / Math.max(0.8, (up - lw) / 2 + 0.6)), fib = 0.42 + 0.95 * sm(0.30, 0.66, fbm(X * 0.95 + cx, Y * 0.13 + 3)), g = Math.max(sm(1.05, 0.2, e), sm(1.05, 0.30, m) * Math.min(1, fib)) * w; if (g > gap[j * W + i]) gap[j * W + i] = g; } };
    eye(FX, FY, 1, 0.05, clamp(F.open + ph * 0.13), F.hollow); for (const [x, y, sc, roll] of G.slice(0, F.guests || 0)) eye(x, y, sc, roll, clamp(0.7 + 0.3 * Math.sin(x) + ph * 0.2), 0.85); }
  const Zs = Z.map((z) => Math.max(z, -40)), Zb = blur(Zs, 1), Zc = blur(Zs, 7);
  const halo = blur(blur(gap, 9), 9), LQ = [[-0.80, -0.34, 0.50], [0.80, -0.30, 0.52]];
  const ramp = [[[0, 0, 0], [58, 8, 104], [196, 44, 226], [255, 170, 250], [255, 246, 255]], [[0, 0, 0], [30, 14, 106], [112, 64, 240], [186, 166, 255], [246, 246, 255]]];
  const col = (r, v) => { const q = clamp(v, 0, 0.9999) * 4, i = q | 0, f = q - i; return [0, 1, 2].map((k) => lerp(r[i][k], r[i + 1][k], f)); };
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const k = j * W + i, a = u[j * W + Math.max(0, i - 1)], b = u[j * W + Math.min(W - 1, i + 1)], c = u[Math.max(0, j - 1) * W + i], d = u[Math.min(H - 1, j + 1) * W + i];
    let nx = (a - b) * K / 2, ny = (c - d) * K / 2; const l = Math.hypot(nx, ny, 1); nx /= l; ny /= l; const nz = 1 / l, rx = 2 * nz * nx, ry = 2 * nz * ny, rz = 2 * nz * nz - 1;
    const zz = Zb[k], dep = Math.max(0, u[k] - zz), vis = zz > -39 ? Math.exp(-dep / 7.5) * sm(0, 1.4, dep + 0.5) : 0, ox = (Zb[j * W + Math.max(0, i - 1)] - Zb[j * W + Math.min(W - 1, i + 1)]) * K / 2, oy = (Zb[Math.max(0, j - 1) * W + i] - Zb[Math.min(H - 1, j + 1) * W + i]) * K / 2, ol = Math.hypot(ox, oy, 1), oa = clamp(0.75 + (zz - Zc[k]) * 0.05, 0.25, 1.1);
    const ao = clamp(0.55 + (u[k] - lo[k]) * 0.055 + (u[k] - mid[k]) * 0.20, 0.10, 1.25), fr = Math.pow(1 - nz, 2.2), up = sm(-2, 22, u[k]);
    const px = i / K, py = AH - j / K, vg = 0.42 + 0.58 * Math.exp(-(((px - FX) / 92) ** 2) - (((py - 52) / 70) ** 4)) * (1 - 0.88 * sm(82, 99, py)) * sm(-1, 24, py); let lash = 1, lid = 1; if (!F.hollow) { const c = Math.cos(0.05), s = Math.sin(0.05), X = Math.abs((px - FX) * c + (py - FY) * s), Y = (py - FY) * c - (px - FX) * s, sx = (X - 14.4) / 8.6, sm2 = 1.7 + 1.9 * sx * sx - 0.5 * Math.max(0, sx) ** 3, q = Y - sm2; lid = 1 - 0.80 * sm(1.25, 0.75, Math.hypot(sx, (Y - 5.2) / 6.4)); if (Math.abs(sx) < 1.35) { const wd = sm(1.32, 0.95, Math.abs(sx)); lash = 1 - 0.95 * wd * Math.exp(-(q > 0 ? q * q * 1.0 : q * q * (0.55 + 0.5 * Math.sin(X * 4.2) ** 2))); } }
    LQ.forEach((q, n) => { const m = Math.hypot(...q), dl = Math.max(0, (nx * q[0] + ny * q[1] + nz * q[2]) / m), dr = Math.max(0, (rx * q[0] + ry * q[1] + rz * q[2]) / m);
      const soft = Math.pow(dr, 5) * 0.36, box = sm(0.90, 0.985, dr) * 0.62, dif = dl * dl * (0.15 + 0.20 * up), rim = fr * 0.35 * Math.max(0, n ? rx : -rx);
      const p = col(ramp[n], vg * lash * ((soft + box) * lid + dif * (1.6 - 0.6 * lid) + rim) * ao + vis * oa * 0.50 * (0.10 + Math.pow(Math.max(0, (ox * q[0] + oy * q[1] + 0.45 * q[2]) / ol / m), 0.9))); out[n ? 'R' : 'L'].set(p, k * 3); });
    out.E[k] = clamp(gap[k] * (0.75 + 0.25 * nz) + halo[k] * 0.55 * (0.4 + 0.9 * (1 - nz)));
  }
  return out;
}
// box resample to the stored size
const CW = 512, CH = 158;
const down = (a, n) => { const o = new Float32Array(CW * CH * n), sx = W / CW, sy = H / CH; for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) for (let c = 0; c < n; c++) { let s = 0, t = 0; const x0 = x * sx, x1 = x0 + sx, y0 = y * sy, y1 = y0 + sy; for (let j = y0 | 0; j < y1; j++) for (let i = x0 | 0; i < x1; i++) { const w = (Math.min(i + 1, x1) - Math.max(i, x0)) * (Math.min(j + 1, y1) - Math.max(j, y0)); if (i < W && j < H) { s += a[(j * W + i) * n + c] * w; t += w; } } o[(y * CW + x) * n + c] = s / t; } return o; };

// ---- The sheet ----------------------------------------------------------------

// 2048 x 2048, four cells of 512 x 158 in a row, twelve rows 160 apart, from y 1.
// A cell is <mood><tier><plate><breath>: "c3L0". Calm depths c1..c5 have the plates
// L (light from the left) and R; strained ones s2..s5 also E, the light in the eyes.
// Every plate is opaque on black.
export const SHEET = 2048;
export const CELL_W = CW, CELL_H = CH;
const platesOf = (f) => (FRAMES[f].hollow ? ['L', 'R', 'E'] : ['L', 'R']);
const JOBS = FRAMES.flatMap((_, f) => [0, 1].map((ph) => ({ f, ph })));
export const CELLS = JOBS.flatMap(({ f, ph }) => platesOf(f).map((plate) => `${FRAMES[f].key}${plate}${ph}`))
  .map((key, q) => ({ key, x: (q % 4) * CW, y: Math.floor(q / 4) * (CH + 2) + 1 }));

// One depth at one breath, as RGB bytes per plate: { c3L0: Buffer, c3R0: Buffer }.
export function bakeFrame(f, ph) {
  const o = render(FRAMES[f], ph), L = down(o.L, 3), R = down(o.R, 3), E = down(o.E, 1), out = {};
  for (const plate of platesOf(f)) {
    const b = Buffer.alloc(CW * CH * 3);
    for (let s = 0; s < CW * CH; s++) for (let c = 0; c < 3; c++) {
      b[s * 3 + c] = plate === 'E' ? Math.min(255, Math.round(E[s] * 255)) : Math.min(255, Math.round((plate === 'L' ? L : R)[s * 3 + c]));
    }
    out[`${FRAMES[f].key}${plate}${ph}`] = b;
  }
  return out;
}

// The whole sheet as RGBA bytes from the baked cells.
function assemble(baked) {
  const px = Buffer.alloc(SHEET * SHEET * 4);
  for (const { key, x, y } of CELLS) {
    const rgb = baked[key];
    for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) {
      const s = (j * CW + i) * 3, o = ((y + j) * SHEET + x + i) * 4;
      px[o] = rgb[s]; px[o + 1] = rgb[s + 1]; px[o + 2] = rgb[s + 2]; px[o + 3] = 255;
    }
  }
  return px;
}

// All 18 frames, one after another: about two and a half minutes.
export function bakeSheetSync() {
  return assemble(Object.assign({}, ...JOBS.map(({ f, ph }) => bakeFrame(f, ph))));
}

// The same on worker threads: under half a minute on eight of them.
export async function bakeSheet(threads = Math.min(8, os.availableParallelism())) {
  const jobs = JOBS.slice(), baked = {};
  await Promise.all(Array.from({ length: Math.min(threads, jobs.length) }, () => new Promise((ok, no) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { veilBake: true } });
    w.on('error', no);
    w.on('exit', ok);
    w.on('message', (done) => {
      Object.assign(baked, done);
      w.postMessage(jobs.shift() || null);
    });
  })));
  return assemble(baked);
}

if (!isMainThread && workerData?.veilBake) {
  parentPort.on('message', (job) => (job ? parentPort.postMessage(bakeFrame(job.f, job.ph)) : process.exit(0)));
  parentPort.postMessage({});
}
