// Azeroth from orbit: one limb, twelve sunrises, three stages of a breaking crust. All procedural, no Blizzard art.
// One panel cell is 648 x 232 px = 324 x 116 art units. Every "d" and "k" plate is additive on black.
import fs from 'node:fs';
import { png, clamp, lerp, sm, mix } from './png.mjs';
const W = 648, H = 232, SS = 2, R = 520, CX = 162, LY = 49;
const h3 = (x, y, z) => { let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683) | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; };
const n3 = (x, y, z) => {
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), u = x - X, v = y - Y, w = z - Z, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v), c = w * w * (3 - 2 * w);
  const q = (k) => lerp(lerp(h3(X, Y, Z + k), h3(X + 1, Y, Z + k), a), lerp(h3(X, Y + 1, Z + k), h3(X + 1, Y + 1, Z + k), a), b);
  return lerp(q(0), q(1), c);
};
const fbm = (x, y, z, o = 5) => { let s = 0, a = 0.5, t = 0; for (let i = 0; i < o; i++) { s += a * n3(x, y, z); t += a; a *= 0.52; x = x * 2.03 + 11.3; y = y * 2.03 + 4.7; z = z * 2.03 + 7.9; } return s / t; };
const vor = (x, y, z) => {
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z); let a = 9, b = 9;
  for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (let k = -1; k < 2; k++) {
    const d = Math.hypot(X + i + h3(X + i, Y + j, Z + k) - x, Y + j + h3(X + i + 57, Y + j, Z + k) - y, Z + k + h3(X + i, Y + j + 91, Z + k) - z);
    if (d < a) { b = a; a = d; } else if (d < b) b = d;
  }
  return b - a;
};
const n = W * H, F = () => new Float32Array(n);
const sur = { d: F(), al: new Float32Array(n * 3), cl: F(), land: F(), sp: F(), bx: F(), by: F(), phi: F(), city: F(), ck: F(), ch: F(), gt: F() };
// the Maelstrom sits right of centre, partway down the visible face
const MV = [212, 74], S = 1 / 92;
const P = (x, y) => { const X = x - CX, Y = y - (LY + R), z2 = R * R - X * X - Y * Y; return z2 < 0 ? null : [X, Y, Math.sqrt(z2)]; };
const mp = P(...MV);
const land = (p) => { const d = Math.hypot(p[0] - mp[0], p[1] - mp[1], p[2] - mp[2]); return fbm(p[0] * S + 3.1, p[1] * S * 1.1 + 8.2, p[2] * S + 1.4, 6) + 0.035 - 0.42 * Math.exp(-((d / 62) ** 2)) + 0.05 * Math.sin(p[0] / 38 + 0.7); };
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = y * W + x, ax = (x + 0.5) / SS, ay = (y + 0.5) / SS, X = ax - CX, Y = ay - (LY + R), r = Math.hypot(X, Y);
  sur.d[i] = r - R; const p = P(ax, ay); if (!p) continue;
  sur.phi[i] = Math.asin(p[2] / R);
  const L = land(p), sea = 0.535, e = 1.1, isL = sm(sea - 0.004, sea + 0.006, L); sur.land[i] = isL;
  const hgt = (q) => land(q) + 0.10 * fbm(q[0] * S * 5, q[1] * S * 5, q[2] * S * 5, 3), h0 = hgt(p);
  sur.bx[i] = (hgt([p[0] + e, p[1], p[2]]) - h0) / e; sur.by[i] = (hgt([p[0], p[1], p[2] + e]) - h0) / e;
  const m = fbm(p[0] * S * 2.3 + 40, p[1] * S * 2.3, p[2] * S * 2.3, 4), hi = sm(sea + 0.06, sea + 0.15, L), dry = sm(0.44, 0.58, m);
  let c = mix(mix([0.16, 0.30, 0.09], [0.55, 0.38, 0.17], dry), [0.42, 0.36, 0.30], hi * 0.7);
  c = mix(c, [0.93, 0.95, 1], sm(0.72, 0.8, hi * 0.6 + m * 0.5)); c = mix(c, [0.66, 0.60, 0.36], (1 - sm(sea, sea + 0.014, L)) * 0.7);
  const sh = sm(sea - 0.07, sea, L), o = mix([0.012, 0.055, 0.16], [0.03, 0.30, 0.38], sh * sh), al = mix(o, c, isL);
  // clouds: warped streets, wound into a spiral round the Maelstrom
  const D = [p[0] - mp[0], p[1] - mp[1], p[2] - mp[2]], dl = Math.hypot(...D), sw = 3.6 * Math.exp(-dl / 26), th = Math.atan2(D[2], D[0]) + sw, rr = Math.hypot(D[0], D[2]);
  const q = [mp[0] + Math.cos(th) * rr, p[1], mp[2] + Math.sin(th) * rr], w = fbm(q[0] / 60 + 9, q[1] / 60, q[2] / 34, 3);
  let cl = sm(0.50, 0.72, fbm(q[0] / 42 + w * 2.4, q[1] / 42 + 5, q[2] / 24 + w * 1.6, 6));
  const arm = 0.5 + 0.5 * Math.cos(2 * Math.atan2(D[2], D[0]) + 9.5 * Math.log(1 + dl / 7));
  cl = clamp(Math.max(cl * sm(6, 40, dl), arm * sm(4, 11, dl) * (1 - sm(24, 44, dl)) * (0.55 + 0.6 * w))); sur.cl[i] = cl;
  const eye = 1 - sm(1.5, 7, dl); al[0] = lerp(al[0], 0.02, eye); al[1] = lerp(al[1], 0.20, eye); al[2] = lerp(al[2], 0.32, eye);
  sur.al.set(al, i * 3); sur.sp[i] = (1 - isL) * (1 - cl);
  // hearths: clustered on land, never at sea
  const g = fbm(p[0] / 26 + 70, p[1] / 26, p[2] / 26, 3), dots = Math.pow(n3(p[0] * 1.25, p[1] * 1.25, p[2] * 0.8), 9);
  sur.city[i] = isL * sm(0.54, 0.70, g) * dots * 7 * (1 - cl * 0.8);
  // crust plates
  sur.gt[i] = fbm(p[0] / 46 + 3, p[1] / 46, p[2] / 60 + 4, 4);
  const jx = fbm(p[0] / 14 + 5, p[1] / 14, p[2] / 14, 3) - 0.5, jz = fbm(p[0] / 14 + 25, p[1] / 14, p[2] / 14, 3) - 0.5;
  sur.ck[i] = vor(p[0] / 40 + jx * 0.75 + 0.2, p[1] / 40 + 0.4, p[2] / 40 + jz * 0.75); sur.ch[i] = Math.min(vor(p[0] / 15 + jx + 3, p[1] / 15, p[2] / 15 + jz), 1);
}
const cells = {}, out = [];
const put = (k, f) => { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) { const c = f(i, i % W, (i / W) | 0); for (let q = 0; q < 3; q++) b[i * 4 + q] = 255 * clamp(c[q]); b[i * 4 + 3] = 255 * clamp(c[3] ?? 1); } cells[k] = out.length; out.push(b); };
const edge = (i) => clamp(0.5 - sur.d[i] * SS);
// moonlit night side: alpha is the silhouette of the world
put('night', (i) => {
  const a = edge(i); if (!a) return [0, 0, 0, 0];
  const j = i * 3, f = sur.phi[i], fr = Math.exp(-f / 0.05), cl = sur.cl[i], sh = clamp(0.62 - sur.bx[i] * 20 * sur.land[i] + sur.by[i] * 12 * sur.land[i], 0.2, 1.3), dp = lerp(1, 0.45, sm(0.05, 0.42, f));
  let c = [0, 1, 2].map((k) => (sur.al[j + k] * [0.20, 0.30, 0.56][k] * 1.15 + [0.010, 0.020, 0.052][k]) * sh * dp); c = mix(c, [0.10 * dp, 0.15 * dp, 0.27 * dp], cl * 0.85);
  const t = sur.city[i]; return [c[0] + fr * 0.05 + t, c[1] + fr * 0.14 + t * 0.62, c[2] + fr * 0.30 + t * 0.22, a];
});
put('halo', (i) => { const d = sur.d[i], a = d > 0 ? Math.exp(-d / 2.6) : Math.exp(d / 1.6) * 0.8; return [0.20 * a, 0.46 * a, 0.95 * a]; });
const GAP = { 5: 60, 4: 74, 3: 96 }, tier = (i, k) => Math.round(lerp(1, 5, (i - 1) / (k - 1)));
for (const k of [5, 4, 3]) for (let q = 1; q <= k; q++) {
  const sx = CX + (q - (k + 1) / 2) * GAP[k], t = tier(q, k), E = [0, 0.10, 0.24, 0.40, 0.62, 0.95][t], SG = [0, 84, 130, 180, 250, 420][t];
  put(`d${k}${q}`, (i, x) => {
    const dx = (x + 0.5) / SS - sx, d = sur.d[i], az = Math.exp(-((dx / SG) ** 2)), near = Math.exp(-((dx / (SG * 0.42)) ** 2)), air = [lerp(0.25, 1.0, near), lerp(0.52, 0.80, near), lerp(1.0, 0.52, near)];
    const ha = d > 0 ? (Math.exp(-d / (3.4 + 1.2 * t)) * 0.85 + Math.exp(-d / 13) * 0.22 * near) * az : 0; const c = air.map((v) => v * ha); if (d >= 0.5) return c;
    const a = edge(i), j = i * 3, f = sur.phi[i], lim = E * (0.25 + 0.75 * az), li = 1 - sm(lim * 0.35, lim * 1.15 + 0.012, f), warm = sm(lim * 0.15, lim * 0.95, f), sun = mix([1.18, 1.10, 0.98], [1.35, 0.52, 0.17], warm);
    const rel = clamp(0.80 - sur.by[i] * 34 * sur.land[i] - sur.bx[i] * 26 * Math.sign(dx || 1) * sur.land[i], 0.12, 1.7), cl = sur.cl[i], fog = Math.exp(-f / (0.018 + 0.006 * t));
    const gl = sur.sp[i] * Math.exp(-((dx / (14 + 60 * E)) ** 2)) * Math.exp(-f / (0.05 + E * 0.33)) * 0.85;
    return c.map((v, z) => v * (1 - a) + (lerp(sur.al[j + z] * 1.55 * rel, 1.02, cl * 0.9) * sun[z] * li * lerp(0.35, 1, az) + gl * [1.0, 0.72, 0.36][z] + fog * air[z] * az * 0.85) * a);
  });
}
for (const s of [1, 2, 3]) put(`k${s}`, (i) => {
  const a = edge(i); if (!a) return [0, 0, 0];
  const f = sur.phi[i], px = lerp(3.0, 1, sm(0, 0.2, f)), gate = sm([0, 0.46, 0.36, 0.10][s], [0, 0.62, 0.54, 0.30][s], sur.gt[i]);
  const v = sur.ck[i] / px, v2 = sur.ch[i] / px, core = Math.exp(-((v / 0.016) ** 1.2)), glow = Math.exp(-v / 0.075), fine = Math.exp(-((v2 / 0.022) ** 1.2)) * Math.exp(-v / 0.20) * [0, 0.25, 0.6, 1][s], k = gate * [0, 0.75, 0.95, 1.1][s], air = Math.exp(-f / 0.03) * 0.35 * [0, 0.3, 0.7, 1][s];
  const T = k * (core * 1.1 + fine * 0.75), G = k * glow * (0.34 + 0.12 * s); return [a * (T * 1.3 + G + air), a * (T * 0.92 + G * 0.24 + air * 0.22), a * (T * 0.46 + G * 0.03)];
});
// button worlds, 96 x 96: the whole globe in three moods
const B = 96;
const globe = (E, hot) => {
  const b = Buffer.alloc(B * B * 4);
  for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
    const X = (x + 0.5 - 48) / 41, Y = (y + 0.5 - 48) / 41, r = Math.hypot(X, Y), o = (y * B + x) * 4; let c = [0, 0, 0], a = 0;
    if (r < 1.02) {
      const Z = Math.sqrt(Math.max(0, 1 - r * r)), p = [X * 1.5 + 4.1, Y * 1.5 + 2.2, Z * 1.5 + 0.7], L = sm(0.505, 0.525, fbm(...p, 5)), dr = sm(0.42, 0.6, fbm(p[0] * 2 + 9, p[1] * 2, p[2] * 2, 3)), cl = sm(0.54, 0.74, fbm(p[0] * 2.2 + 3, p[1] * 3.6, p[2] * 2.2 + 8, 5));
      let al = mix([0.02, 0.17, 0.36], mix([0.22, 0.42, 0.12], [0.66, 0.46, 0.20], dr), L); al = mix(al, [1, 1, 1], cl * 0.85);
      const nl = X * -0.62 + Y * -0.62 + Z * E, li = sm(-0.05, 0.62, nl), wm = 1 - sm(0.05, 0.5, nl), rim = Math.pow(1 - Z, 3) * (0.25 + li);
      c = [0, 1, 2].map((k) => al[k] * (0.10 * [0.5, 0.8, 1.6][k] + li * lerp([1.5, 1.42, 1.3][k], [1.6, 0.7, 0.25][k], wm)) + rim * [0.3, 0.62, 1][k] * 0.9);
      if (hot) { const v = vor(p[0] * 1.35 + 0.7 * fbm(p[0] * 4, p[1] * 4, p[2] * 4, 3), p[1] * 1.35, p[2] * 1.35), q = Math.exp(-v / 0.035), g = Math.exp(-v / 0.16); c = [c[0] * 0.55 + q * 1.3 + g * 0.8, c[1] * 0.42 + q * 0.8 + g * 0.18, c[2] * 0.36 + q * 0.32]; }
      a = clamp((1.0 - r) * 41 + 0.5);
    }
    for (let q = 0; q < 3; q++) b[o + q] = 255 * clamp(c[q]); b[o + 3] = 255 * a;
  }
  return b;
};
const cols = 3, rows = Math.ceil(out.length / cols), AW = 2048, AH = rows * (H + 2) + 100, A = Buffer.alloc(AW * AH * 4), meta = {};
const blit = (src, k, ox, oy, w, h) => { meta[k] = [ox, oy, w, h]; for (let y = 0; y < h; y++) src.copy(A, ((oy + y) * AW + ox) * 4, y * w * 4, (y + 1) * w * 4); };
for (const [k, q] of Object.entries(cells)) blit(out[q], k, (q % cols) * (W + 2), ((q / cols) | 0) * (H + 2), W, H);
[['g0', 0.10, 0], ['g1', 0.9, 0], ['g2', 0.5, 1]].forEach(([k, e, h], q) => blit(globe(e, h), k, q * 100, rows * (H + 2), B, B));
fs.writeFileSync('planet.json', JSON.stringify(meta)); fs.writeFileSync('planet.png', png(AW, AH, A)); console.log('planet', AW, AH, Object.keys(meta).length);
