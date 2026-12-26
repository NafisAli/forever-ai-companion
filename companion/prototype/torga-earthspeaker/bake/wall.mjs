// A sheltered sandstone wall, lit from the left and from the right, plus the cracks that open past the default.
// One panel cell is 648 x 232 px = 324 x 116 art units.
import fs from 'node:fs';
import { png, clamp, lerp, sm } from './png.mjs';
const W = 648, H = 232, n = W * H;
const h2 = (x, y) => { let q = Math.imul(x, 374761393) + Math.imul(y, 668265263) | 0; q = Math.imul(q ^ (q >>> 13), 1274126177); return ((q ^ (q >>> 16)) >>> 0) / 4294967296; };
const vn = (x, y) => { const X = Math.floor(x), Y = Math.floor(y), u = x - X, v = y - Y, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v); return lerp(lerp(h2(X, Y), h2(X + 1, Y), a), lerp(h2(X, Y + 1), h2(X + 1, Y + 1), a), b); };
const fbm = (x, y, o = 5) => { let s = 0, a = 0.5, t = 0; for (let i = 0; i < o; i++) { s += a * vn(x, y); t += a; a *= 0.5; const q = x * 1.6 - y * 1.2 + 5.3; y = x * 1.2 + y * 1.6 + 1.7; x = q; } return s / t; };
const vor = (x, y) => {
  const X = Math.floor(x), Y = Math.floor(y); let a = 9, b = 9;
  for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) { const d = Math.hypot(X + i + h2(X + i, Y + j) - x, Y + j + h2(X + i + 57, Y + j + 13) - y); if (d < a) { b = a; a = d; } else if (d < b) b = d; }
  return b - a;
};
const h = new Float32Array(n), ck = new Float32Array(n);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const u = x / 2, v = y / 2, wx = fbm(u / 40, v / 40, 3) - 0.5, wy = fbm(u / 40 + 9, v / 40 + 4, 3) - 0.5;
  const bul = fbm(u / 90 + 2, v / 60 + wx, 3), bed = fbm(u / 120 + wx, v / 9 + wy * 5 + u / 70, 4), fine = fbm(u / 7, v / 7, 4), pit = Math.pow(1 - fbm(u / 5 + 30, v / 5, 2), 5), sp = vor(u / 62 + wx * 1.6, v / 50 + wy * 1.6);
  const open = sm(0.50, 0.66, fbm(u / 44 + 20, v / 44 + 7, 3)), led = fbm(u / 150 + wx * 0.8, v / 17 + wy * 2.4, 2);
  h[y * W + x] = bul * 44 + bed * 5 + 13 * sm(0.42, 0.58, led) + fine * 3.4 - pit * 2.4 - 5 * open * Math.exp(-sp / 0.016); ck[y * W + x] = sp;
}
const blurH = new Float32Array(n);
{ // wide average of the relief, for soft occlusion
  const r = 9, t = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0; for (let k = -r; k <= r; k++) s += h[y * W + clamp(x + k, 0, W - 1)]; t[y * W + x] = s / (2 * r + 1); }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0; for (let k = -r; k <= r; k++) s += t[clamp(y + k, 0, H - 1) * W + x]; blurH[y * W + x] = s / (2 * r + 1); }
}
const G = (x, y) => { const a = h[y * W + Math.min(W - 1, x + 1)] - h[y * W + Math.max(0, x - 1)], b = h[Math.min(H - 1, y + 1) * W + x] - h[Math.max(0, y - 1) * W + x], l = Math.hypot(a, b, 1.7); return [-a / l, -b / l, 1.7 / l]; };
const mk = (f) => { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) { const c = f(i, i % W, (i / W) | 0); for (let k = 0; k < 3; k++) b[i * 4 + k] = 255 * clamp(c[k]); b[i * 4 + 3] = 255 * clamp(c[3] ?? 1); } return b; };
const lit = (lx, ly, lz) => (i, x, y) => {
  const [a, b, c] = G(x, y), d = clamp(a * lx + b * ly + c * lz), ao = clamp(0.92 + (h[i] - blurH[i]) * 0.075, 0.25, 1.2), al = fbm(x / 60 + 8, y / 26, 4), t = fbm(x / 9, y / 9 + 50, 3), k = (0.14 + 1.05 * d) * ao * (0.80 + 0.40 * t);
  return [lerp(0.50, 0.80, al) * k, lerp(0.335, 0.56, al) * k * 0.98, lerp(0.225, 0.37, al) * k * 0.95];
};
const crack = (s) => (i, x, y) => {
  const g = sm([0.62, 0.45, 0.2][s], [0.72, 0.58, 0.36][s], fbm(x / 130 + 3, y / 90 + 1, 3)), v = ck[i], v2 = vor(x / 46 + 3 + 0.8 * fbm(x / 30, y / 30, 2), y / 40);
  const c = Math.exp(-((v / 0.012) ** 1.3)), fi = Math.exp(-((v2 / 0.014) ** 1.3)) * Math.exp(-v / 0.12) * [0.2, 0.5, 1][s], gl = Math.exp(-v / 0.07), k = g * [0.8, 1, 1.15][s], T = k * (c * 1.2 + fi * 0.8), Q = k * gl * [0.3, 0.42, 0.55][s];
  return [T * 1.3 + Q, T * 0.86 + Q * 0.26, T * 0.38 + Q * 0.03];
};
const grain = (i, x, y) => { const a = clamp(0.80 + (h[i] - blurH[i]) * 0.10 + (fbm(x / 3.2, y / 3.2, 2) - 0.5) * 1.1); return [1, 1, 1, a * a * (3 - 2 * a)]; };
const C = { L: lit(-0.80, 0.18, 0.57), R: lit(0.80, 0.18, 0.57), k1: crack(0), k2: crack(1), k3: crack(2), grain }, AW = 2048, AH = 2 * (H + 2), A = Buffer.alloc(AW * AH * 4), meta = {};
Object.entries(C).forEach(([k, f], q) => { const b = mk(f), ox = (q % 3) * (W + 2), oy = ((q / 3) | 0) * (H + 2); meta[k] = [ox, oy, W, H]; for (let y = 0; y < H; y++) b.copy(A, ((oy + y) * AW + ox) * 4, y * W * 4, (y + 1) * W * 4); });
fs.writeFileSync('wall.json', JSON.stringify(meta)); fs.writeFileSync('wall.png', png(AW, AH, A)); console.log('wall', AW, AH);
