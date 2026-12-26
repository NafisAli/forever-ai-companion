// Pictures of War-Forge Braziers, Korgath's Effort Look (#156, design in #133
// section 1): five ranks of brazier and the war-chain in four light layers, a
// looping fire in two colour ramps, a spark and the marker. A port of the forge
// in the prototype (tag archive/prototype/korgath-ironbrow): everything is
// computed here from noise and plain shapes — zero Blizzard art.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const lerp = (a, b, u) => a + (b - a) * u;
const smooth = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const TAU = Math.PI * 2;

// Value noise; py > 0 makes it tile vertically (for seamless flipbooks).
const lat = (x, y) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
const vnoise = (x, y, py = 0) => {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, w = (k) => (py ? ((k % py) + py) % py : k);
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  return lerp(lerp(lat(xi, w(yi)), lat(xi + 1, w(yi)), u), lerp(lat(xi, w(yi + 1)), lat(xi + 1, w(yi + 1)), u), v);
};
const fbm = (x, y) => vnoise(x, y) * 0.55 + vnoise(x * 2.1 + 7, y * 2.1 + 3) * 0.3 + vnoise(x * 4.3 + 1, y * 4.3 + 9) * 0.15;

// ---- A surface to model iron on ---------------------------------------------
// Parts write normals and albedo; one pass then bakes the layers: cold (key
// light), Fire (light from the flames), Hot (red-hot metal) and Emit (vents, eyes).

const surf = (W, H) => ({
  W, H,
  n: new Float32Array(W * H * 3), c: new Float32Array(W * H * 3), a: new Uint8Array(W * H),
  g: new Float32Array(W * H), e: new Float32Array(W * H), h: new Float32Array(W * H),
});

const put = (S, x, y, nx, ny, nz, m) => {
  if (x < 0 || y < 0 || x >= S.W || y >= S.H || !m) return;
  const i = y * S.W + x, b = m.bump || 0;
  if (b) {
    const k = 0.32;
    nx += (fbm((x + 1) * k, y * k) - fbm((x - 1) * k, y * k)) * b;
    ny += (fbm(x * k, (y + 1) * k) - fbm(x * k, (y - 1) * k)) * b;
  }
  const l = Math.hypot(nx, ny, nz) || 1;
  S.n.set([nx / l, ny / l, nz / l], i * 3);
  S.c.set(m.c, i * 3);
  S.a[i] = 1;
  S.g[i] = m.g || 0;
  S.e[i] = m.e || 0;
  S.h[i] = m.h || 0;
};

const ellipsoid = (S, cx, cy, rx, ry, mat) => {
  for (let y = Math.floor(cy - ry); y <= cy + ry; y++) {
    for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
      const u = (x - cx) / rx, v = (y - cy) / ry, q = u * u + v * v;
      if (q < 1) put(S, x, y, u, v, Math.sqrt(1 - q), mat(u, v, x, y));
    }
  }
};

// A turned shape: radius r(y) about the column cx.
const lathe = (S, cx, y0, y1, r, mat) => {
  for (let y = y0; y <= y1; y++) {
    const R = r(y), dr = (r(y + 1) - r(y - 1)) / 2;
    for (let x = Math.ceil(cx - R); x <= cx + R; x++) {
      const u = (x - cx) / R;
      put(S, x, y, u, -dr * 0.9, Math.sqrt(Math.max(0, 1 - u * u)), mat(u, (y - y0) / (y1 - y0), x, y));
    }
  }
};

const bez = (B) => (u) => {
  const v = 1 - u;
  return [0, 1].map((k) => v * v * v * B[0][k] + 3 * v * v * u * B[1][k] + 3 * v * u * u * B[2][k] + u * u * u * B[3][k]);
};

// A round bar along the curve P with radius R(u).
const tube = (S, P, R, mat, N = 90) => {
  const pts = [];
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (let i = 0; i <= N; i++) {
    const u = i / N, [x, y] = P(u), [a, b] = P(Math.min(1, u + 0.01)), [c, d] = P(Math.max(0, u - 0.01));
    const l = Math.hypot(a - c, b - d) || 1, r = R(u);
    pts.push([x, y, r, (a - c) / l, (b - d) / l, u]);
    x0 = Math.min(x0, x - r); x1 = Math.max(x1, x + r); y0 = Math.min(y0, y - r); y1 = Math.max(y1, y + r);
  }
  for (let y = Math.floor(y0); y <= y1; y++) {
    for (let x = Math.floor(x0); x <= x1; x++) {
      let best = 1, bp = null;
      for (const p of pts) {
        const dx = x - p[0], dy = y - p[1], q = (dx * dx + dy * dy) / (p[2] * p[2]);
        if (q < best) { best = q; bp = p; }
      }
      if (!bp) continue;
      const v = ((x - bp[0]) * -bp[4] + (y - bp[1]) * bp[3]) / bp[2];
      put(S, x, y, -bp[4] * v, bp[3] * v, Math.sqrt(Math.max(0.02, 1 - v * v)), mat(bp[5], v, x, y));
    }
  }
};

// The four layers of a surface as RGBA, lit from the flames at (fx, fy, fz).
function light(S, fx, fy, fz, reach) {
  const { W, H } = S;
  const out = [0, 1, 2, 3].map(() => new Uint8ClampedArray(W * H * 4));
  const nrm = (v) => { const l = Math.hypot(...v); return v.map((q) => q / l); };
  const K = nrm([-0.5, -0.72, 0.6]), Hk = nrm([K[0], K[1], K[2] + 1]);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, o = i * 4;
      if (!S.a[i]) { // a soft contact outline
        let near = 9;
        for (let b = -3; b <= 3; b++) {
          for (let a = -3; a <= 3; a++) {
            const X = x + a, Y = y + b;
            if (X >= 0 && Y >= 0 && X < W && Y < H && S.a[Y * W + X]) near = Math.min(near, Math.hypot(a, b));
          }
        }
        if (near < 3.4) out[0].set([10, 6, 5, 255 * clamp(3.6 - near) * 0.95], o);
        continue;
      }
      const n = [S.n[i * 3], S.n[i * 3 + 1], S.n[i * 3 + 2]], c = [S.c[i * 3], S.c[i * 3 + 1], S.c[i * 3 + 2]], gl = S.g[i];
      const dot = (v) => Math.max(0, n[0] * v[0] + n[1] * v[1] + n[2] * v[2]);
      const df = dot(K), sp = Math.pow(dot(Hk), 26) * gl, rim = Math.pow(1 - n[2], 2.4) * 0.5 * clamp(0.5 + n[0]);
      out[0].set([...[0, 1, 2].map((k) => c[k] * (0.26 + 0.98 * df) + sp * [255, 236, 214][k] + rim * [88, 70, 98][k]), 255], o);
      const lv = [fx - x, fy - y, fz], ld = Math.hypot(...lv), Lf = lv.map((q) => q / ld), at = 1 / (1 + Math.pow(ld / reach, 2.2));
      const fl = dot(Lf) * at * 1.5, fs = Math.pow(dot(nrm([Lf[0], Lf[1], Lf[2] + 1])), 14) * gl * at * 1.6;
      out[1].set([...[0, 1, 2].map((k) => Math.min(255, (26 + c[k] * 1.35) * fl + fs * 210)), 255], o);
      const sh = Math.min(255, 120 + 150 * df + 70 * n[2]);
      out[2].set([sh, sh, sh, 255 * S.h[i]], o);
      out[3].set([255, 255, 255, 255 * S.e[i]], o);
    }
  }
  return out;
}

// Shrinks RGBA by area, weighting colour by alpha so transparent pixels don't
// darken the edges.
function shrink(src, sw, sh, dw, dh) {
  const out = new Uint8ClampedArray(dw * dh * 4), kx = sw / dw, ky = sh / dh;
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0, area = 0;
      for (let v = Math.floor(y * ky); v < Math.min(sh, (y + 1) * ky); v++) {
        const wy = Math.min(v + 1, (y + 1) * ky) - Math.max(v, y * ky);
        for (let u = Math.floor(x * kx); u < Math.min(sw, (x + 1) * kx); u++) {
          const w = wy * (Math.min(u + 1, (x + 1) * kx) - Math.max(u, x * kx)), o = (v * sw + u) * 4, p = w * src[o + 3];
          r += src[o] * p; g += src[o + 1] * p; b += src[o + 2] * p; a += p; area += w;
        }
      }
      if (a > 0) out.set([r / a, g / a, b / a, a / area], (y * dw + x) * 4);
    }
  }
  return out;
}

// ---- Materials --------------------------------------------------------------

const mixc = (a, b, u) => a.map((v, k) => lerp(v, b[k], clamp(u)));
const iron = (x, y, o = {}) => {
  const f = 0.62 + 0.8 * fbm(x * 0.11 + 5, y * 0.11), r = smooth(0.56, 0.74, fbm(x * 0.05 + 40, y * 0.06 + 9));
  return { c: mixc([84 * f, 74 * f, 70 * f], [104, 52, 30], r * 0.6), g: 0.75 - r * 0.4, bump: 1.05, h: 0.75, ...o };
};
const bone = (x, y, d = 0, o = {}) => ({ c: mixc([226, 204, 164], [104, 66, 38], d + 0.35 * fbm(x * 0.16, y * 0.16)), g: 0.35, bump: 0.7, h: 0, ...o });
const gold = (o = {}) => ({ c: [172, 106, 50], g: 0.95, h: 0.5, ...o });

// ---- The five braziers ------------------------------------------------------

const BRAZIER_W = 260, BRAZIER_H = 220;

// From a plain watch-fire up to the Warchief's horned pyre.
function brazier(tier) {
  const S = surf(BRAZIER_W, BRAZIER_H), cx = 130, k = (tier - 1) / 4, Rb = lerp(54, 76, k), ry = 114;
  for (const s of [-1, 1]) { // legs
    tube(S, bez([[cx + s * Rb * 0.55, 158], [cx + s * Rb * 0.95, 166], [cx + s * Rb * 0.62, 190], [cx + s * Rb * 0.92, 206]]),
      (u) => lerp(7, 4.5, u), (u, v, x, y) => iron(x, y));
  }
  lathe(S, cx, 162, 208, (y) => (y > 200 ? 30 : 11 + 13 * Math.pow((y - 162) / 40, 2) + (y > 178 && y < 185 ? 5 : 0)), (u, v, x, y) => iron(x, y));
  lathe(S, cx, ry, 168, (y) => Rb * Math.pow(Math.max(0.02, 1 - Math.pow(Math.max(0, y - ry) / 58, 2.3)), 0.62), (u, v, x, y) => {
    const th = Math.asin(clamp(u, -1, 1)) / Math.PI * 7 + 0.5, f = Math.abs(th - Math.floor(th) - 0.5), w = lerp(0.3, 0.16, smooth(132, 158, y));
    if (y > 131 && y < 158 && f < w && Math.abs(u) < 0.93) {
      const e = smooth(w, w - 0.13, f) * smooth(131, 137, y) * smooth(158, 150, y);
      return { c: [16, 9, 7], e: Math.max(0.25, e), h: 0 };
    }
    return iron(x, y, f < w + 0.07 && y > 128 && y < 161 ? { c: [44, 37, 33] } : {});
  });
  for (const s of [-1, 1]) { // side horns
    const top = lerp(70, 12, k), W = Rb + lerp(14, 28, k);
    tube(S, bez([[cx + s * (Rb - 4), ry + 3], [cx + s * (W + 18), ry + 6], [cx + s * (W + 14), lerp(90, 58, k)], [cx + s * (Rb + lerp(6, 12, k)), top]]),
      (u) => lerp(lerp(9, 13, k), 1.2, Math.pow(u, 0.85)), (u, v, x, y) => {
        const ring = (u > 0.16 && u < 0.22) || (tier > 3 && u > 0.42 && u < 0.47);
        return ring ? gold() : iron(x, y, { h: 0.35 + 0.65 * u, g: 0.9 });
      });
  }
  const spikes = [[], [-0.5, 0.5], [-0.72, -0.4, 0.4, 0.72], [-0.74, -0.44, 0.44, 0.74], [-0.78, -0.5, 0.5, 0.78]][tier - 1];
  for (const q of spikes) {
    tube(S, bez([[cx + q * Rb, ry - 2], [cx + q * Rb * 1.03, ry - 12], [cx + q * Rb * 1.05, ry - 18], [cx + q * Rb * 1.02, ry - lerp(24, 36, k)]]),
      (u) => lerp(7, 1, u), (u, v, x, y) => iron(x, y, { h: 0.5 + 0.5 * u }));
  }
  lathe(S, cx, ry - 9, ry + 9, (y) => Rb + 3 + 6 * Math.sqrt(Math.max(0, 1 - Math.pow((y - ry) / 10, 2))), (u, v, x, y) => iron(x, y, { g: 0.95, h: 0.85 }));
  lathe(S, cx, ry - 2, ry + 1, () => Rb + 9, () => gold({ h: 0.7 }));
  for (let r = -4; r <= 4; r++) { // rivets
    const a = r * 0.33;
    if (tier >= 3 && r === 0) continue;
    ellipsoid(S, cx + Math.sin(a) * (Rb + 5), ry + 1, 5 * Math.cos(a) + 1, 5, () => ({ c: [150, 132, 116], g: 1, h: 0.6 }));
  }
  if (tier >= 3) { // the tusked skull of office
    const q = lerp(0.84, 1.16, (tier - 3) / 2), sy = 126;
    ellipsoid(S, cx, sy - 5 * q, 21 * q, 19 * q, (u, v, x, y) => bone(x, y, 0.1 + 0.45 * smooth(0.5, 1, Math.hypot(u, v))));
    ellipsoid(S, cx, sy + 10 * q, 14 * q, 12 * q, (u, v, x, y) => (
      Math.abs(u) < 0.62 && v > 0.1 && v < 0.6 && Math.abs((u * 4) % 1) < 0.2 ? { c: [40, 22, 14] } : bone(x, y, 0.22)));
    for (const s of [-1, 1]) {
      ellipsoid(S, cx + s * 9 * q, sy - 2 * q, 6.4 * q, 5.4 * q, (u, v) => ({ c: [18, 9, 6], e: smooth(1, 0.1, Math.hypot(u, v)) }));
      tube(S, bez([[cx + s * 8 * q, sy + 16 * q], [cx + s * 18 * q, sy + 18 * q], [cx + s * 21 * q, sy + 7 * q], [cx + s * 19 * q, sy - 3 * q]]),
        (u) => lerp(4.6, 1, u) * q, (u, v, x, y) => bone(x, y, 0.12 - 0.1 * u, { g: 0.6 }), 40);
    }
    tube(S, (u) => [cx + (u - 0.5) * 30 * q, sy - (9 + 3 * Math.sin(u * Math.PI)) * q], () => 2.6 * q, (u, v, x, y) => bone(x, y, 0.3), 30);
    ellipsoid(S, cx, sy + 4 * q, 2.6 * q, 3.6 * q, () => ({ c: [26, 14, 9] }));
  } else { // a plain iron boss
    ellipsoid(S, cx, ry + 1, 12, 14, (u, v) => ({ c: Math.hypot(u, v) > 0.7 ? [176, 122, 60] : [110, 96, 88], g: 1, h: 0.6 }));
  }
  return light(S, cx, 88, 46, 72);
}

// ---- The war-chain: one brazier-to-brazier span ----------------------------

const CHAIN_W = 240, CHAIN_H = 64;

function chain() {
  const S = surf(CHAIN_W, CHAIN_H), y = (x) => 10 + 38 * (1 - Math.pow((x - 120) / 120, 2)), N = 11;
  for (const pass of [0, 1]) {
    for (let i = 0; i < N; i++) {
      if (i % 2 !== pass) continue;
      const x = 14 + i * (212 / (N - 1)), a = Math.atan2(y(x + 2) - y(x - 2), 4), L = 13, W = pass ? 2.4 : 7.4;
      tube(S, (u) => {
        const p = u * TAU, X = Math.cos(p) * L, Y = Math.sin(p) * W;
        return [x + X * Math.cos(a) - Y * Math.sin(a), y(x) + X * Math.sin(a) + Y * Math.cos(a)];
      }, () => 3.2, (u, v, X, Y) => iron(X, Y, { h: 0.95, g: 0.95 }), 44);
    }
  }
  return light(S, 120, -30, 40, 80);
}

// ---- The fire: 16 frames that loop, noise carried up through a flame --------

const FRAME_W = 96, FRAME_H = 160, FRAMES = 16;
const RAMPS = [
  ['#4a0c04', '#b8280a', '#f4560c', '#ff9428', '#ffcf7c'], // the hearth
  ['#7a1606', '#f04a0e', '#ff8e2c', '#ffd890', '#fffaf0'], // white-hot
].map((ramp) => ramp.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))));

function frame(f) {
  const T = f / FRAMES;
  const out = RAMPS.map((ramp) => {
    const px = new Uint8ClampedArray(FRAME_W * FRAME_H * 4);
    // Clear pixels keep the darkest colour, so the edge of a flame never turns black.
    for (let o = 0; o < px.length; o += 4) px.set([...ramp[0], 0], o);
    return px;
  });
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      const v = 1 - (y + 0.5) / FRAME_H, u = (x + 0.5) / FRAME_W * 2 - 1;
      const U = u + (vnoise(u * 1.6 + 3, v * 2 - T * 2, 2) - 0.5) * 0.7 * v + (vnoise(u * 4 + 8, v * 4 - T * 8, 4) - 0.5) * 0.3 * v;
      const n = vnoise(U * 4.6 + 11, v * 2 - T * 4, 2) * 0.46 + vnoise(U * 9.5 + 5, v * 5 - T * 15, 5) * 0.32
        + vnoise(U * 19 + 2, v * 11 - T * 22, 11) * 0.22;
      const w = 0.80 * Math.pow(1 - v, 0.75) * (0.30 + 0.70 * Math.sqrt(smooth(0, 0.22, v))) + 0.05, core = 1 - Math.pow(Math.abs(U) / w, 1.9);
      const I = (Math.max(-1, core) * 0.62 + 0.40 - v * 0.92 + (n - 0.46) * (0.7 + 2.3 * v)) * smooth(1, 0.84, v) * smooth(1, 0.82, Math.abs(u));
      if (I <= 0.02) continue;
      const o = (y * FRAME_W + x) * 4, A = 255 * smooth(0.02, 0.17, I) * smooth(0, 0.07, v), k = clamp(I * 1.05) * 4, i = Math.min(3, Math.floor(k));
      RAMPS.forEach((r, q) => out[q].set([...[0, 1, 2].map((c) => Math.round(lerp(r[i][c], r[i + 1][c], k - i))), A], o));
    }
  }
  return out;
}

// ---- The sheets -------------------------------------------------------------

const memo = (fn) => {
  const made = new Map();
  return (key) => {
    if (!made.has(key)) made.set(key, fn(key));
    return made.get(key);
  };
};

// A sheet of cells { x, y, w, h, bake }. A cell is drawn when a pixel of it is
// first asked for, so a test can read a few pixels without drawing the rest.
function sheet(w, h, cells) {
  const pixels = memo((cell) => cell.bake());
  return {
    w,
    h,
    fn: (u, v) => {
      const x = Math.round(((u + 1) / 2) * w - 0.5), y = Math.round(((v + 1) / 2) * h - 0.5);
      const cell = cells.find((c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h);
      if (!cell) return [0, 0, 0, 0];
      const px = pixels(cell), o = ((y - cell.y) * cell.w + x - cell.x) * 4;
      return [px[o], px[o + 1], px[o + 2], px[o + 3] / 255];
    },
  };
}

// The iron sheet: a row per rank with its four layers side by side (0.8 x the
// prototype's 260 x 220), and under them the chain's three layers (0.75 x).
const CELL = { w: 208, h: 176 }, LINK = { w: 180, h: 48, y: 5 * 178 };
const rank = memo(brazier);
const span = memo(chain);
const ironCells = [];
for (let tier = 1; tier <= 5; tier++) {
  for (let layer = 0; layer < 4; layer++) {
    ironCells.push({
      x: layer * (CELL.w + 2), y: (tier - 1) * (CELL.h + 2), ...CELL,
      bake: () => {
        const px = shrink(rank(tier)[layer], BRAZIER_W, BRAZIER_H, CELL.w, CELL.h);
        // The vents' glow is white all over, so only its alpha has a shape.
        if (layer === 3) for (let o = 0; o < px.length; o += 4) px[o] = px[o + 1] = px[o + 2] = 255;
        return px;
      },
    });
  }
}
for (let layer = 0; layer < 3; layer++) {
  ironCells.push({
    x: layer * (LINK.w + 2), y: LINK.y, w: LINK.w, h: LINK.h,
    bake: () => shrink(span('chain')[layer], CHAIN_W, CHAIN_H, LINK.w, LINK.h),
  });
}

// The fire sheet: the hearth ramp's 4 x 4 frames on the left, the white-hot ones
// beside them.
const flame = memo(frame);
const fireCells = [];
for (let ramp = 0; ramp < 2; ramp++) {
  for (let f = 0; f < FRAMES; f++) {
    fireCells.push({
      x: ramp * 4 * FRAME_W + (f % 4) * FRAME_W, y: Math.floor(f / 4) * FRAME_H, w: FRAME_W, h: FRAME_H,
      bake: () => flame(f)[ramp],
    });
  }
}

// ---- The small pictures ------------------------------------------------------

// The marker of the picked level: a white triangle with a dark outline, on
// 12 x 6 units whose middle is 1.4 under the ground line.
const POINTS = [[-4.5, 2.2], [0, -2.2], [4.5, 2.2]];
const INK = [11, 8, 7];
// Distance to the edge of the triangle, positive inside it.
function inside(x, y) {
  let best = Infinity, within = false;
  for (let i = 0, j = POINTS.length - 1; i < POINTS.length; j = i++) {
    const [ax, ay] = POINTS[j], [bx, by] = POINTS[i];
    if ((by > y) !== (ay > y) && x < ((ax - bx) * (y - by)) / (ay - by) + bx) within = !within;
    const t = clamp(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2));
    best = Math.min(best, Math.hypot(x - ax - (bx - ax) * t, y - ay - (by - ay) * t));
  }
  return within ? best : -best;
}
function marker(u, v) {
  let white = 0, ink = 0;
  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 4; i++) {
      const d = inside(u * 6 + (i - 1.5) * 0.047, v * 3 + (j - 1.5) * 0.047);
      if (d > 0.4) white++;
      else if (d >= -0.4) ink++;
    }
  }
  const n = white + ink;
  return n ? [...INK.map((c) => (255 * white + c * ink) / n), n / 16] : [...INK, 0];
}

export const ASSETS = {
  war_forge_braziers_iron: sheet(1024, 1024, ironCells),
  war_forge_braziers_fire: sheet(1024, 1024, fireCells),
  // A cinder or spark in flight: soft at the sides and at both ends.
  war_forge_braziers_spark: { w: 8, h: 32, fn: (x, y) => [255, 255, 255, (1 - smooth(0.3, 1, Math.abs(x))) * (1 - smooth(0.6, 1, Math.abs(y)))] },
  war_forge_braziers_marker: { w: 64, h: 32, fn: marker },
};
