// Pictures of Azeroth at Dawn, Torga's Effort Look (#119, design in #135 section 1).
// Everything is computed here from noise and plain shapes — zero Blizzard art.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, u) => a + (b - a) * u;
const sm = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const mix = (a, b, u) => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];

// ---- The planet sheet --------------------------------------------------------
// A port of bake/planet.mjs from the prototype (tag archive/prototype/torga-earthspeaker).
// Its result equals the prototype's planet.png, pixel for pixel, on a picture padded to
// 2048 x 2048. The order of the sums is kept, and so is the rounding to 32-bit floats.

const h3 = (x, y, z) => {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
};
const n3 = (x, y, z) => {
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), u = x - X, v = y - Y, w = z - Z;
  const a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v), c = w * w * (3 - 2 * w);
  const q = (k) => lerp(lerp(h3(X, Y, Z + k), h3(X + 1, Y, Z + k), a), lerp(h3(X, Y + 1, Z + k), h3(X + 1, Y + 1, Z + k), a), b);
  return lerp(q(0), q(1), c);
};
const fbm3 = (x, y, z, o = 5) => {
  let s = 0, a = 0.5, t = 0;
  for (let i = 0; i < o; i++) {
    s += a * n3(x, y, z); t += a; a *= 0.52;
    x = x * 2.03 + 11.3; y = y * 2.03 + 4.7; z = z * 2.03 + 7.9;
  }
  return s / t;
};
// Distance between the two nearest cell points: 0 on a border between plates.
const vor = (x, y, z) => {
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z);
  let a = 9, b = 9;
  for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (let k = -1; k < 2; k++) {
    const d = Math.hypot(X + i + h3(X + i, Y + j, Z + k) - x, Y + j + h3(X + i + 57, Y + j, Z + k) - y,
      Z + k + h3(X + i, Y + j + 91, Z + k) - z);
    if (d < a) { b = a; a = d; } else if (d < b) b = d;
  }
  return b - a;
};

// One panel cell is 648 x 232 px = 324 x 116 art units. The world is a circle of radius
// 520 whose top is at (162, 49). Every "d" and "k" cell is additive on black.
const W = 648, H = 232, SS = 2, R = 520, CX = 162, LY = 49;
const SHEET = 2048, COLS = 3, GLOBE = 96;
const GAP = { 5: 60, 4: 74, 3: 96 };
const tier = (i, n) => Math.round(lerp(1, 5, (i - 1) / (n - 1)));

// What every cell is painted from: the surface under each panel pixel.
function surface() {
  const n = W * H, F = () => new Float32Array(n);
  const sur = { d: F(), al: new Float32Array(n * 3), cl: F(), land: F(), sp: F(), bx: F(), by: F(), phi: F(), city: F(), ck: F(), ch: F(), gt: F() };
  const MV = [212, 74], S = 1 / 92; // the Maelstrom, right of centre, partway down the face
  const P = (x, y) => { const X = x - CX, Y = y - (LY + R), z2 = R * R - X * X - Y * Y; return z2 < 0 ? null : [X, Y, Math.sqrt(z2)]; };
  const mp = P(...MV);
  const land = (p) => {
    const d = Math.hypot(p[0] - mp[0], p[1] - mp[1], p[2] - mp[2]);
    return fbm3(p[0] * S + 3.1, p[1] * S * 1.1 + 8.2, p[2] * S + 1.4, 6) + 0.035 - 0.42 * Math.exp(-((d / 62) ** 2)) + 0.05 * Math.sin(p[0] / 38 + 0.7);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, ax = (x + 0.5) / SS, ay = (y + 0.5) / SS, X = ax - CX, Y = ay - (LY + R), r = Math.hypot(X, Y);
    sur.d[i] = r - R;
    const p = P(ax, ay);
    if (!p) continue;
    sur.phi[i] = Math.asin(p[2] / R);
    const L = land(p), sea = 0.535, e = 1.1, isL = sm(sea - 0.004, sea + 0.006, L);
    sur.land[i] = isL;
    const hgt = (q) => land(q) + 0.10 * fbm3(q[0] * S * 5, q[1] * S * 5, q[2] * S * 5, 3), h0 = hgt(p);
    sur.bx[i] = (hgt([p[0] + e, p[1], p[2]]) - h0) / e;
    sur.by[i] = (hgt([p[0], p[1], p[2] + e]) - h0) / e;
    const m = fbm3(p[0] * S * 2.3 + 40, p[1] * S * 2.3, p[2] * S * 2.3, 4), hi = sm(sea + 0.06, sea + 0.15, L), dry = sm(0.44, 0.58, m);
    let c = mix(mix([0.16, 0.30, 0.09], [0.55, 0.38, 0.17], dry), [0.42, 0.36, 0.30], hi * 0.7);
    c = mix(c, [0.93, 0.95, 1], sm(0.72, 0.8, hi * 0.6 + m * 0.5));
    c = mix(c, [0.66, 0.60, 0.36], (1 - sm(sea, sea + 0.014, L)) * 0.7);
    const sh = sm(sea - 0.07, sea, L), o = mix([0.012, 0.055, 0.16], [0.03, 0.30, 0.38], sh * sh), al = mix(o, c, isL);
    // clouds: warped streets, wound into a spiral round the Maelstrom
    const D = [p[0] - mp[0], p[1] - mp[1], p[2] - mp[2]], dl = Math.hypot(...D), sw = 3.6 * Math.exp(-dl / 26);
    const th = Math.atan2(D[2], D[0]) + sw, rr = Math.hypot(D[0], D[2]);
    const q = [mp[0] + Math.cos(th) * rr, p[1], mp[2] + Math.sin(th) * rr], w = fbm3(q[0] / 60 + 9, q[1] / 60, q[2] / 34, 3);
    let cl = sm(0.50, 0.72, fbm3(q[0] / 42 + w * 2.4, q[1] / 42 + 5, q[2] / 24 + w * 1.6, 6));
    const arm = 0.5 + 0.5 * Math.cos(2 * Math.atan2(D[2], D[0]) + 9.5 * Math.log(1 + dl / 7));
    cl = clamp(Math.max(cl * sm(6, 40, dl), arm * sm(4, 11, dl) * (1 - sm(24, 44, dl)) * (0.55 + 0.6 * w)));
    sur.cl[i] = cl;
    const eye = 1 - sm(1.5, 7, dl);
    al[0] = lerp(al[0], 0.02, eye); al[1] = lerp(al[1], 0.20, eye); al[2] = lerp(al[2], 0.32, eye);
    sur.al.set(al, i * 3);
    sur.sp[i] = (1 - isL) * (1 - cl);
    // hearths: clustered on land, never at sea
    const g = fbm3(p[0] / 26 + 70, p[1] / 26, p[2] / 26, 3), dots = Math.pow(n3(p[0] * 1.25, p[1] * 1.25, p[2] * 0.8), 9);
    sur.city[i] = isL * sm(0.54, 0.70, g) * dots * 7 * (1 - cl * 0.8);
    // crust plates
    sur.gt[i] = fbm3(p[0] / 46 + 3, p[1] / 46, p[2] / 60 + 4, 4);
    const jx = fbm3(p[0] / 14 + 5, p[1] / 14, p[2] / 14, 3) - 0.5, jz = fbm3(p[0] / 14 + 25, p[1] / 14, p[2] / 14, 3) - 0.5;
    sur.ck[i] = vor(p[0] / 40 + jx * 0.75 + 0.2, p[1] / 40 + 0.4, p[2] / 40 + jz * 0.75);
    sur.ch[i] = Math.min(vor(p[0] / 15 + jx + 3, p[1] / 15, p[2] / 15 + jz), 1);
  }
  return sur;
}

// The panel cells in sheet order, as [name, pixel -> [r, g, b, a?] in 0..1].
function panelCells(sur) {
  const edge = (i) => clamp(0.5 - sur.d[i] * SS);
  const cells = [];
  // moonlit night side: alpha is the silhouette of the world
  cells.push(['night', (i) => {
    const a = edge(i);
    if (!a) return [0, 0, 0, 0];
    const j = i * 3, f = sur.phi[i], fr = Math.exp(-f / 0.05), cl = sur.cl[i];
    const sh = clamp(0.62 - sur.bx[i] * 20 * sur.land[i] + sur.by[i] * 12 * sur.land[i], 0.2, 1.3), dp = lerp(1, 0.45, sm(0.05, 0.42, f));
    let c = [0, 1, 2].map((k) => (sur.al[j + k] * [0.20, 0.30, 0.56][k] * 1.15 + [0.010, 0.020, 0.052][k]) * sh * dp);
    c = mix(c, [0.10 * dp, 0.15 * dp, 0.27 * dp], cl * 0.85);
    const t = sur.city[i];
    return [c[0] + fr * 0.05 + t, c[1] + fr * 0.14 + t * 0.62, c[2] + fr * 0.30 + t * 0.22, a];
  }]);
  // blue air on the horizon
  cells.push(['halo', (i) => {
    const d = sur.d[i], a = d > 0 ? Math.exp(-d / 2.6) : Math.exp(d / 1.6) * 0.8;
    return [0.20 * a, 0.46 * a, 0.95 * a];
  }]);
  // one sunrise plate per level of a 5-, 4- and 3-level model
  for (const n of [5, 4, 3]) for (let q = 1; q <= n; q++) {
    const sx = CX + (q - (n + 1) / 2) * GAP[n], t = tier(q, n), E = [0, 0.10, 0.24, 0.40, 0.62, 0.95][t], SG = [0, 84, 130, 180, 250, 420][t];
    cells.push([`d${n}${q}`, (i, x) => {
      const dx = (x + 0.5) / SS - sx, d = sur.d[i], az = Math.exp(-((dx / SG) ** 2)), near = Math.exp(-((dx / (SG * 0.42)) ** 2));
      const air = [lerp(0.25, 1.0, near), lerp(0.52, 0.80, near), lerp(1.0, 0.52, near)];
      const ha = d > 0 ? (Math.exp(-d / (3.4 + 1.2 * t)) * 0.85 + Math.exp(-d / 13) * 0.22 * near) * az : 0;
      const c = air.map((v) => v * ha);
      if (d >= 0.5) return c;
      const a = edge(i), j = i * 3, f = sur.phi[i], lim = E * (0.25 + 0.75 * az), li = 1 - sm(lim * 0.35, lim * 1.15 + 0.012, f);
      const warm = sm(lim * 0.15, lim * 0.95, f), sun = mix([1.18, 1.10, 0.98], [1.35, 0.52, 0.17], warm);
      const rel = clamp(0.80 - sur.by[i] * 34 * sur.land[i] - sur.bx[i] * 26 * Math.sign(dx || 1) * sur.land[i], 0.12, 1.7);
      const cl = sur.cl[i], fog = Math.exp(-f / (0.018 + 0.006 * t));
      const gl = sur.sp[i] * Math.exp(-((dx / (14 + 60 * E)) ** 2)) * Math.exp(-f / (0.05 + E * 0.33)) * 0.85;
      return c.map((v, z) => v * (1 - a) + (lerp(sur.al[j + z] * 1.55 * rel, 1.02, cl * 0.9) * sun[z] * li * lerp(0.35, 1, az) + gl * [1.0, 0.72, 0.36][z] + fog * air[z] * az * 0.85) * a);
    }]);
  }
  // three stages of the breaking crust
  for (const s of [1, 2, 3]) cells.push([`k${s}`, (i) => {
    const a = edge(i);
    if (!a) return [0, 0, 0];
    const f = sur.phi[i], px = lerp(3.0, 1, sm(0, 0.2, f)), gate = sm([0, 0.46, 0.36, 0.10][s], [0, 0.62, 0.54, 0.30][s], sur.gt[i]);
    const v = sur.ck[i] / px, v2 = sur.ch[i] / px, core = Math.exp(-((v / 0.016) ** 1.2)), glow = Math.exp(-v / 0.075);
    const fine = Math.exp(-((v2 / 0.022) ** 1.2)) * Math.exp(-v / 0.20) * [0, 0.25, 0.6, 1][s], k = gate * [0, 0.75, 0.95, 1.1][s];
    const air = Math.exp(-f / 0.03) * 0.35 * [0, 0.3, 0.7, 1][s];
    const T = k * (core * 1.1 + fine * 0.75), G = k * glow * (0.34 + 0.12 * s);
    return [a * (T * 1.3 + G + air), a * (T * 0.92 + G * 0.24 + air * 0.22), a * (T * 0.46 + G * 0.03)];
  }]);
  return cells;
}

// The whole globe for the button: `E` moves the sun round, `hot` breaks the crust.
function globe(E, hot) {
  const b = Buffer.alloc(GLOBE * GLOBE * 4);
  for (let y = 0; y < GLOBE; y++) for (let x = 0; x < GLOBE; x++) {
    const X = (x + 0.5 - 48) / 41, Y = (y + 0.5 - 48) / 41, r = Math.hypot(X, Y), o = (y * GLOBE + x) * 4;
    let c = [0, 0, 0], a = 0;
    if (r < 1.02) {
      const Z = Math.sqrt(Math.max(0, 1 - r * r)), p = [X * 1.5 + 4.1, Y * 1.5 + 2.2, Z * 1.5 + 0.7];
      const L = sm(0.505, 0.525, fbm3(...p, 5)), dr = sm(0.42, 0.6, fbm3(p[0] * 2 + 9, p[1] * 2, p[2] * 2, 3));
      const cl = sm(0.54, 0.74, fbm3(p[0] * 2.2 + 3, p[1] * 3.6, p[2] * 2.2 + 8, 5));
      let al = mix([0.02, 0.17, 0.36], mix([0.22, 0.42, 0.12], [0.66, 0.46, 0.20], dr), L);
      al = mix(al, [1, 1, 1], cl * 0.85);
      const nl = X * -0.62 + Y * -0.62 + Z * E, li = sm(-0.05, 0.62, nl), wm = 1 - sm(0.05, 0.5, nl), rim = Math.pow(1 - Z, 3) * (0.25 + li);
      c = [0, 1, 2].map((k) => al[k] * (0.10 * [0.5, 0.8, 1.6][k] + li * lerp([1.5, 1.42, 1.3][k], [1.6, 0.7, 0.25][k], wm)) + rim * [0.3, 0.62, 1][k] * 0.9);
      if (hot) {
        const v = vor(p[0] * 1.35 + 0.7 * fbm3(p[0] * 4, p[1] * 4, p[2] * 4, 3), p[1] * 1.35, p[2] * 1.35);
        const q = Math.exp(-v / 0.035), g = Math.exp(-v / 0.16);
        c = [c[0] * 0.55 + q * 1.3 + g * 0.8, c[1] * 0.42 + q * 0.8 + g * 0.18, c[2] * 0.36 + q * 0.32];
      }
      a = clamp((1.0 - r) * 41 + 0.5);
    }
    for (let q = 0; q < 3; q++) b[o + q] = 255 * clamp(c[q]);
    b[o + 3] = 255 * a;
  }
  return b;
}

// The whole sheet as RGBA. Rows below the globes stay empty.
function bakeSheet() {
  const sheet = Buffer.alloc(SHEET * SHEET * 4), n = W * H;
  const blit = (src, ox, oy, w, h) => {
    for (let y = 0; y < h; y++) src.copy(sheet, ((oy + y) * SHEET + ox) * 4, y * w * 4, (y + 1) * w * 4);
  };
  const cells = panelCells(surface());
  cells.forEach(([, paint], q) => {
    const b = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) {
      const c = paint(i, i % W, (i / W) | 0);
      for (let k = 0; k < 3; k++) b[i * 4 + k] = 255 * clamp(c[k]);
      b[i * 4 + 3] = 255 * clamp(c[3] ?? 1);
    }
    blit(b, (q % COLS) * (W + 2), ((q / COLS) | 0) * (H + 2), W, H);
  });
  const globesAt = Math.ceil(cells.length / COLS) * (H + 2);
  [[0.10, false], [0.9, false], [0.5, true]].forEach(([E, hot], q) => blit(globe(E, hot), q * 100, globesAt, GLOBE, GLOBE));
  return sheet;
}

// A picture function for the generator from RGBA bytes, which are baked on first use.
function fromBytes(w, h, bake) {
  let px = null;
  return {
    w,
    h,
    fn: (u, v) => {
      px ??= bake();
      const o = (Math.round(((v + 1) / 2) * h - 0.5) * w + Math.round(((u + 1) / 2) * w - 0.5)) * 4;
      return [px[o], px[o + 1], px[o + 2], px[o + 3] / 255];
    },
  };
}

// ---- The smaller pictures ----------------------------------------------------

const TAU = Math.PI * 2;
const hash = (n) => { const v = Math.sin(n * 127.1 + 3.7) * 43758.5453; return v - Math.floor(v); };
const lat = (x, y) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
const vnoise = (x, y) => {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  return lerp(lerp(lat(xi, yi), lat(xi + 1, yi), u), lerp(lat(xi, yi + 1), lat(xi + 1, yi + 1), u), v);
};
const fbm2 = (x, y) => vnoise(x, y) * 0.55 + vnoise(x * 2.1 + 7, y * 2.1 + 3) * 0.3 + vnoise(x * 4.3 + 1, y * 4.3 + 9) * 0.15;

// How much of the pixel at (x, y) a shape covers: `test` is asked at n x n points in it.
function cover(x, y, n, test) {
  let hit = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) hit += test(x + (i + 0.5) / n, y + (j + 0.5) / n);
  return hit / (n * n);
}

// The night sky: a band of star dust and 340 stars on 700 x 240, the rest of the picture
// repeats its edge. The look crops it to 700 x 240 (two pixels per art unit).
const SKY_W = 700, SKY_H = 240;
function bakeSky() {
  const W2 = 1024, H2 = 256, px = Buffer.alloc(W2 * H2 * 4);
  const sky = new Float64Array(SKY_W * SKY_H * 3);
  for (let y = 0; y < SKY_H; y++) for (let x = 0; x < SKY_W; x++) {
    const v = y + (x - 350) * 0.22, band = Math.exp(-(((v - 62) / 46) ** 2));
    const q = fbm2(x * 0.013 + 4, y * 0.02 + 2), r = fbm2(x * 0.045 + 14, y * 0.055 + 8), m = band * sm(0.32, 0.78, q) * (0.55 + 0.75 * r);
    sky.set([5 + 58 * m, 9 + 56 * m + 5 * q, 25 + 84 * m + 18 * q], (y * SKY_W + x) * 3);
  }
  for (let k = 0; k < 340; k++) {
    const cx = SKY_W * hash(k * 1.7), cy = 210 * hash(k * 3.1), r = 0.4 + 1.0 * Math.pow(hash(k * 5.3), 5);
    const rgb = [220 + 35 * hash(k), 225 + 20 * hash(k + 4), 255], alpha = 0.25 + 0.7 * hash(k * 2.9);
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(SKY_H - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(SKY_W - 1, Math.ceil(cx + r)); x++) {
        const a = alpha * cover(x, y, 4, (u, v) => (Math.hypot(u - cx, v - cy) <= r ? 1 : 0)), o = (y * SKY_W + x) * 3;
        for (let c = 0; c < 3; c++) sky[o + c] += (rgb[c] - sky[o + c]) * a;
      }
    }
  }
  for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
    const from = (Math.min(y, SKY_H - 1) * SKY_W + Math.min(x, SKY_W - 1)) * 3, o = (y * W2 + x) * 4;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(sky[from + c]);
    px[o + 3] = 255;
  }
  return px;
}

// The sun's 24 spikes, long and short in turn, fading outwards.
const SPIKES = Array.from({ length: 24 }, (_, k) => {
  const angle = ((k + 1) / 24) * TAU;
  return { cs: Math.cos(angle), sn: Math.sin(angle), len: 126 * (k % 2 ? 0.62 : 1) * (0.86 + 0.14 * hash(k)) };
});
function bakeRays() {
  const N = 256, px = Buffer.alloc(N * N * 4, 255);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let a = 0;
    for (const { cs, sn, len } of SPIKES) {
      const shade = cover(x, y, 3, (u, v) => {
        const along = (u - 128) * cs + (v - 128) * sn, across = -(u - 128) * sn + (v - 128) * cs;
        if (along < 0 || along > len || Math.abs(across) > 4.5 * (1 - along / len)) return 0;
        const f = along / len;
        return f < 0.35 ? lerp(0.75, 0.28, f / 0.35) : lerp(0.28, 0, (f - 0.35) / 0.65);
      });
      a += shade * (1 - a);
    }
    px[(y * N + x) * 4 + 3] = Math.round(255 * a);
  }
  return px;
}

// A lump of the world leaving orbit: five corners of uneven reach, 1.2 at most.
const ROCK = [0, 1, 2, 3, 4].map((q) => {
  const angle = (q * TAU) / 5, r = (0.7 + 0.5 * hash(q + 3)) / 1.2 * 0.94;
  return [r * Math.cos(angle), r * Math.sin(angle)];
});
// Distance to the edge of a polygon, positive inside it.
function inside(pts, x, y) {
  let best = Infinity, within = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[j], [bx, by] = pts[i];
    if ((by > y) !== (ay > y) && x < ((ax - bx) * (y - by)) / (ay - by) + bx) within = !within;
    const t = clamp(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2));
    best = Math.min(best, Math.hypot(x - ax - (bx - ax) * t, y - ay - (by - ay) * t));
  }
  return within ? best : -best;
}

// The marker of the picked level: a white triangle with its dark outline, on 12 x 12 art
// units whose middle is 0.4 below the marker's own point.
const MARKER = [[-4.6, 2.4], [0, -2.4], [4.6, 2.4]];
const INK = [11, 8, 5];
function marker(u, v) {
  const at = (du, dv) => inside(MARKER, (u + du) * 6, (v + dv) * 6);
  let white = 0, ink = 0;
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const d = at((i - 1.5) / 128, (j - 1.5) / 128);
    if (d > 0.4) white++;
    else if (d >= -0.4) ink++;
  }
  const n = white + ink;
  return n ? [...INK.map((c) => (255 * white + c * ink) / n), n / 16] : [...INK, 0];
}

const white = (a) => [255, 255, 255, clamp(a)];

export const ASSETS = {
  azeroth_dawn_planet: fromBytes(SHEET, SHEET, bakeSheet),
  azeroth_dawn_sky: fromBytes(1024, 256, bakeSky),
  azeroth_dawn_rays: fromBytes(256, 256, bakeRays),
  // A shaft of light: thin at the sides and the top, full at the foot.
  azeroth_dawn_beam: { w: 32, h: 128, fn: (x, y) => white(Math.pow(1 - Math.abs(x), 2.2) * Math.pow((y + 1) / 2, 1.5)) },
  azeroth_dawn_rock: { w: 32, h: 32, fn: (x, y) => white(inside(ROCK, x, y) * 16 + 0.5) },
  azeroth_dawn_marker: { w: 64, h: 64, fn: marker },
  // A line of the Great Bull, seen across: stretched over 1.6 art units it reads as 0.8.
  azeroth_dawn_line: { w: 8, h: 16, fn: (_, y) => white((0.75 - Math.abs(y)) / 0.5) },
  // Mask that keeps the button's picture inside its square: two empty texels all round.
  azeroth_dawn_square: { w: 64, h: 64, fn: (x, y) => white(Math.max(Math.abs(x), Math.abs(y)) < 30 / 32 ? 1 : 0) },
};
