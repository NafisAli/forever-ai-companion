// Tiny software renderer for the sprite bakes: meshes + SDFs into one G-buffer, painterly shading, additive "spirit" sheets.
import zlib from 'node:zlib';
export const TAU = Math.PI * 2, clamp = (x, a = 0, b = 1) => x < a ? a : x > b ? b : x, lerp = (a, b, u) => a + (b - a) * u;
export const sm = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
export const mix = (a, b, u) => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];
export const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], len = (a) => Math.hypot(a[0], a[1], a[2]), nrm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const hash = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
const h2 = (x, y) => { let n = (x * 374761393 + y * 668265263) | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; };
export const vn = (x, y) => { const X = Math.floor(x), Y = Math.floor(y), u = x - X, v = y - Y, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v); return lerp(lerp(h2(X, Y), h2(X + 1, Y), a), lerp(h2(X, Y + 1), h2(X + 1, Y + 1), a), b); };
export const fbm = (x, y) => vn(x, y) * 0.55 + vn(x * 2.1 + 9, y * 2.1 + 4) * 0.29 + vn(x * 4.3 + 3, y * 4.3 + 7) * 0.16;
export const rx = (a) => { const c = Math.cos(a), s = Math.sin(a); return ([x, y, z]) => [x, y * c - z * s, y * s + z * c]; }; // + tips the top towards the viewer
export const ry = (a) => { const c = Math.cos(a), s = Math.sin(a); return ([x, y, z]) => [x * c + z * s, y, z * c - x * s]; };
export const rz = (a) => { const c = Math.cos(a), s = Math.sin(a); return ([x, y, z]) => [x * c - y * s, x * s + y * c, z]; };
export const at = (o, k = 1) => (p) => [p[0] * k + o[0], p[1] * k + o[1], p[2] * k + o[2]];
export const pipe = (...f) => (p) => f.reduce((q, g) => g(q), p);
export const bez = (...P) => (u) => { let Q = P; while (Q.length > 1) Q = Q.slice(1).map((q, i) => mix(Q[i], q, u)); return Q[0]; };

export class R3 {
  constructor(w, h, { ss = 3, scale = 2, ox = w / 2, oy = h - 4, pitch = 0.2, D = 420 } = {}) {
    Object.assign(this, { w, h, ss, S: scale * ss, ox: ox * ss, oy: oy * ss, D, cp: Math.cos(pitch), sp: Math.sin(pitch), W: w * ss, H: h * ss });
    const n = this.W * this.H; this.z = new Float32Array(n).fill(-1e9); this.n = new Float32Array(n * 3); this.c = new Float32Array(n * 3); this.e = new Float32Array(n * 3); this.g = new Float32Array(n); this.tr = new Float32Array(n);
    this.A = new Float32Array(n * 3); this.Aa = new Float32Array(n); // spirit light + spirit coverage
  }
  view([x, y, z]) { return [x, y * this.cp - z * this.sp, z * this.cp + y * this.sp]; }
  scr(q) { const k = this.D / (this.D - q[2]); return [this.ox + q[0] * k * this.S, this.oy - q[1] * k * this.S]; }
  unscr(X, Y, z) { const k = this.D / (this.D - z); return [(X - this.ox) / k / this.S, (this.oy - Y) / k / this.S, z]; }
  put(i, z, nx, ny, nz, m) {
    if (z <= this.z[i]) return; const l = Math.hypot(nx, ny, nz) || 1, j = i * 3;
    this.z[i] = z; this.n[j] = nx / l; this.n[j + 1] = ny / l; this.n[j + 2] = nz / l; this.c.set(m.c, j); if (m.e) this.e.set(m.e, j); else this.e.fill(0, j, j + 3); this.g[i] = m.g || 0; this.tr[i] = m.tr || 0;
  }
  // P(u,v) world point; mat(u,v,back,nz,worldless) -> { c, e, g, tr, bn } or null to cut. add: spirit sheet, mat -> { c, a }
  grid(uN, vN, P, mat, { add = false, behind = 0.22 } = {}) {
    const N = (uN + 1) * (vN + 1), pos = new Array(N), nor = new Array(N), sc = new Array(N), id = (i, j) => i * (vN + 1) + j;
    for (let i = 0; i <= uN; i++) for (let j = 0; j <= vN; j++) { const q = this.view(P(i / uN, j / vN)); pos[id(i, j)] = q; sc[id(i, j)] = this.scr(q); }
    for (let i = 0; i <= uN; i++) for (let j = 0; j <= vN; j++) {
      const a = sub(pos[id(Math.min(uN, i + 1), j)], pos[id(Math.max(0, i - 1), j)]), b = sub(pos[id(i, Math.min(vN, j + 1))], pos[id(i, Math.max(0, j - 1))]); let n = cross(a, b); if (len(n) < 1e-7) n = [0, 0, 1]; nor[id(i, j)] = nrm(n);
    }
    const tri = (a, b, c, ua, va, ub, vb, uc, vc) => {
      const A = sc[a], B = sc[b], C = sc[c], x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], C[0]))), x1 = Math.min(this.W - 1, Math.ceil(Math.max(A[0], B[0], C[0]))), y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], C[1]))), y1 = Math.min(this.H - 1, Math.ceil(Math.max(A[1], B[1], C[1])));
      const d = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]); if (Math.abs(d) < 1e-6) return;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5, w1 = ((px - A[0]) * (C[1] - A[1]) - (py - A[1]) * (C[0] - A[0])) / d, w2 = ((B[0] - A[0]) * (py - A[1]) - (B[1] - A[1]) * (px - A[0])) / d, w0 = 1 - w1 - w2;
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
        const z = w0 * pos[a][2] + w1 * pos[b][2] + w2 * pos[c][2], i = y * this.W + x; if (!add && z <= this.z[i]) continue;
        let nx = w0 * nor[a][0] + w1 * nor[b][0] + w2 * nor[c][0], ny = w0 * nor[a][1] + w1 * nor[b][1] + w2 * nor[c][1], nz = w0 * nor[a][2] + w1 * nor[b][2] + w2 * nor[c][2]; const back = nz < 0; if (back) { nx = -nx; ny = -ny; nz = -nz; }
        const m = mat(w0 * ua + w1 * ub + w2 * uc, w0 * va + w1 * vb + w2 * vc, back, nz / (Math.hypot(nx, ny, nz) || 1)); if (!m) continue;
        if (add) { const k = (z > this.z[i] ? 1 : behind) * m.a; if (w0 < 0 || w1 < 0 || w2 < 0) continue; const j = i * 3; this.A[j] += m.c[0] * k; this.A[j + 1] += m.c[1] * k; this.A[j + 2] += m.c[2] * k; this.Aa[i] = 1 - (1 - this.Aa[i]) * (1 - clamp(k * (m.o ?? 0.8))); continue; }
        if (m.bn) { nx += m.bn[0]; ny += m.bn[1]; } this.put(i, z, nx, ny, nz, m);
      }
    };
    for (let i = 0; i < uN; i++) for (let j = 0; j < vN; j++) { const a = id(i, j), b = id(i + 1, j), c = id(i + 1, j + 1), d = id(i, j + 1), u0 = i / uN, u1 = (i + 1) / uN, v0 = j / vN, v1 = (j + 1) / vN; tri(a, b, c, u0, v0, u1, v0, u1, v1); tri(a, c, d, u0, v0, u1, v1, u0, v1); }
  }
  tube(path, rad, mat, o = {}) { // path(u), rad(u) or rad(u,angle)
    const uN = o.n || 26, fr = Array.from({ length: uN + 1 }, (_, i) => { const u = i / uN, p = path(u), t = nrm(sub(path(Math.min(1, u + 0.01)), path(Math.max(0, u - 0.01)))), s = nrm(cross(t, Math.abs(t[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1])); return [p, s, cross(s, t)]; });
    this.grid(uN, o.m || 10, (u, v) => { const [p, s, b] = fr[Math.round(u * uN)], a = v * TAU, r = rad(u, a); return add(p, add(mul(s, Math.cos(a) * r), mul(b, Math.sin(a) * r))); }, mat, o);
  }
  ball(c, r, mat, T = (p) => p, o = {}) { const R = Array.isArray(r) ? r : [r, r, r]; this.grid(o.n || 16, o.m || 22, (u, v) => { const a = u * Math.PI, b = v * TAU; return T([c[0] + Math.sin(a) * Math.cos(b) * R[0], c[1] + Math.cos(a) * R[1], c[2] + Math.sin(a) * Math.sin(b) * R[2]]); }, mat, o); }
  lathe(prof, mat, T = (p) => p, o = {}) { this.grid(o.n || 24, o.m || 40, (u, v) => { const [r, y] = prof(u, v), a = v * TAU; return T([Math.cos(a) * r, y, Math.sin(a) * r]); }, mat, o); }
  // f(p) signed distance in world space, inside box [x0,x1,y0,y1] world; m(p,n) material
  sdf(f, m, { zMax = 60, zMin = -60, steps = 90, eps = 0.02, box = null, relax = 0.8 } = {}) {
    const inv = ([x, y, z]) => [x, y * this.cp + z * this.sp, z * this.cp - y * this.sp];
    for (let Y = 0; Y < this.H; Y++) for (let X = 0; X < this.W; X++) {
      let z = zMax, hit = false; const i = Y * this.W + X; if (box) { const p = this.unscr(X + 0.5, Y + 0.5, 0); if (p[0] < box[0] || p[0] > box[1] || p[1] < box[2] || p[1] > box[3]) continue; }
      for (let s = 0; s < steps && z > zMin; s++) { const d = f(inv(this.unscr(X + 0.5, Y + 0.5, z))); if (d < eps) { hit = true; break; } z -= d * relax; }
      if (!hit || z <= this.z[i]) continue;
      const p = inv(this.unscr(X + 0.5, Y + 0.5, z)), h = 0.06, n = this.view(nrm([f([p[0] + h, p[1], p[2]]) - f([p[0] - h, p[1], p[2]]), f([p[0], p[1] + h, p[2]]) - f([p[0], p[1] - h, p[2]]), f([p[0], p[1], p[2] + h]) - f([p[0], p[1], p[2] - h])]));
      const q = m(p, n); if (q) this.put(i, z, n[0], n[1], n[2], q);
    }
  }
  shade({ key = [-0.5, 0.75, 0.55], keyC = [1, 0.95, 1.05], keyK = 0.85, amb = [0.30, 0.24, 0.46], under = [0.2, 0.1, 0.4], rimC = [0.7, 0.4, 1], rimK = 0.7, rimD = [0.7, 0.5, -0.4], pts = [], ao = 1, shadow = 0.75, spec = [1, 0.95, 1], outline = [0.035, 0.02, 0.055], outK = 0.85, fade = null } = {}) {
    const { W, H, ss } = this, L = nrm(key), hv = nrm([L[0], L[1], L[2] + 1]), rd = nrm(rimD), out = new Float32Array(W * H * 4), R = [2.2 * this.S / 2, 5 * this.S / 2], AO = Array.from({ length: 14 }, (_, k) => { const a = k * 2.39996, r = Math.sqrt((k + 0.5) / 14); return [Math.cos(a) * r, Math.sin(a) * r]; });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, j = i * 3, z = this.z[i]; let r = 0, g = 0, b = 0, a = 0;
      if (z > -1e8) {
        const nx = this.n[j], ny = this.n[j + 1], nz = this.n[j + 2]; let occ = 0, sh = 1;
        for (const rad of R) for (const [ax, ay] of AO) { const X = Math.round(x + ax * rad), Y = Math.round(y + ay * rad); if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const dz = this.z[Y * W + X] - z - (-(ax * nx - ay * ny) * rad / this.S / Math.max(0.35, nz)), lim = rad / this.S * 1.6; if (dz > 0.12) occ += clamp(dz / (rad / this.S)) * (dz < lim * 2 ? 1 : 0.35); }
        const O = 1 - ao * clamp(occ / 18) * 0.85;
        if (shadow > 0) for (let k = 1; k <= 16; k++) { const s = k * 0.55, X = Math.round(x + L[0] * s * this.S), Y = Math.round(y - L[1] * s * this.S); if (X < 0 || Y < 0 || X >= W || Y >= H) break; const dz = this.z[Y * W + X] - (z + L[2] * s); if (dz > 0.25 && dz < 7) { sh = 1 - shadow * (1 - k / 22); break; } }
        const nl = nx * L[0] + ny * L[1] + nz * L[2], df = clamp(nl * 0.8 + 0.2) * sh * keyK, tr = this.tr[i], bl = tr * clamp(0.35 - nl * 0.5) * 0.8, up = ny * 0.5 + 0.5, gl = this.g[i];
        let lr = (lerp(under[0], amb[0], up)) * O + keyC[0] * (df + bl), lg = (lerp(under[1], amb[1], up)) * O + keyC[1] * (df + bl), lb = (lerp(under[2], amb[2], up)) * O + keyC[2] * (df + bl); const p = pts.length ? this.unscr(x, y, z) : null;
        for (const q of pts) { const d = [q.p[0] - p[0], q.p[1] - p[1], q.p[2] - p[2]], l = len(d) || 1, nd = (d[0] * nx + d[1] * ny + d[2] * nz) / l, k = q.k * (clamp(nd * 0.7 + 0.3) + tr * clamp(-nd) * 0.9) / (1 + (l / q.r) ** 2) * lerp(1, O, 0.6); lr += q.c[0] * k; lg += q.c[1] * k; lb += q.c[2] * k; }
        const s1 = Math.pow(clamp(nx * hv[0] + ny * hv[1] + nz * hv[2]), 8 + 46 * gl) * gl * sh * 1.1, rm = Math.pow(1 - clamp(nz), 2.4) * clamp((nx * rd[0] + ny * rd[1]) * 0.8 + 0.35) * rimK * lerp(0.4, 1, O);
        r = this.c[j] * lr + s1 * spec[0] + rm * rimC[0] + this.e[j]; g = this.c[j + 1] * lg + s1 * spec[1] + rm * rimC[1] + this.e[j + 1]; b = this.c[j + 2] * lb + s1 * spec[2] + rm * rimC[2] + this.e[j + 2]; a = 1;
      }
      if (this.Aa[i] > 0 || this.A[j] || this.A[j + 1]) { const q = this.Aa[i]; r = r * (1 - q * 0.35) + this.A[j]; g = g * (1 - q * 0.35) + this.A[j + 1]; b = b * (1 - q * 0.35) + this.A[j + 2]; a = 1 - (1 - a) * (1 - q); }
      const f = fade ? fade(x / ss, y / ss) : 1, o = i * 4; const t = (v) => v < 0.7 ? v : 0.7 + 0.3 * (1 - Math.exp(-(v - 0.7) / 0.42)); // soft shoulder
      const cap = (v) => Math.min(t(v), 1) * f; out[o] = a >= 1 ? cap(r) : Math.min(cap(r), 1); out[o + 1] = cap(g); out[o + 2] = cap(b); out[o + 3] = a * f;
    }
    // downsample to premultiplied, then a soft ink contour
    const { w, h } = this, P = new Float32Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) { let s = 0; for (let yy = 0; yy < ss; yy++) for (let xx = 0; xx < ss; xx++) { const o = ((y * ss + yy) * W + x * ss + xx) * 4; s += c < 3 ? out[o + c] : out[o + 3]; } P[(y * w + x) * 4 + c] = s / ss / ss; }
    if (outK > 0) { const Q = P.slice(); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let m = 0; for (const [dx, dy, k] of [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 0.7], [-1, 1, 0.7], [1, -1, 0.7], [-1, -1, 0.7]]) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < w && Y < h) m = Math.max(m, Q[(Y * w + X) * 4 + 3] * k); } const o = (y * w + x) * 4, a = Q[o + 3], ad = Math.max(0, m - a) * outK * (1 - a); P[o + 3] = a + ad; for (let c = 0; c < 3; c++) P[o + c] = Q[o + c] + outline[c] * ad; } }
    return { w, h, d: P };
  }
}
// ---- images
export const toRGBA = (im) => { const o = Buffer.alloc(im.w * im.h * 4); for (let i = 0; i < im.w * im.h; i++) { const a = clamp(im.d[i * 4 + 3], 0, 1), mx = Math.max(im.d[i * 4], im.d[i * 4 + 1], im.d[i * 4 + 2]), A = Math.max(a, Math.min(1, mx)); for (let c = 0; c < 3; c++) o[i * 4 + c] = A > 0 ? Math.round(255 * clamp(im.d[i * 4 + c] / A)) : 0; o[i * 4 + 3] = Math.round(255 * A); } return { w: im.w, h: im.h, px: o }; };
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export const png = ({ w, h, px }) => {
  const raw = Buffer.alloc((w * 4 + 1) * h); for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ch = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(d.length); c.writeUInt32BE(crc(b)); return Buffer.concat([l, b, c]); }, H = Buffer.alloc(13); H.writeUInt32BE(w, 0); H.writeUInt32BE(h, 4); H[8] = 8; H[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', H), ch('IDAT', zlib.deflateSync(raw, { level: 9 })), ch('IEND', Buffer.alloc(0))]);
};
export const blit = (dst, src, X, Y, over = false) => { for (let y = 0; y < src.h; y++) for (let x = 0; x < src.w; x++) { const s = (y * src.w + x) * 4, d = ((Y + y) * dst.w + X + x) * 4; if (X + x < 0 || Y + y < 0 || X + x >= dst.w || Y + y >= dst.h) continue; if (!over) src.px.copy(dst.px, d, s, s + 4); else { const a = src.px[s + 3] / 255; for (let c = 0; c < 3; c++) dst.px[d + c] = src.px[s + c] * a + dst.px[d + c] * (1 - a); dst.px[d + 3] = 255; } } };
