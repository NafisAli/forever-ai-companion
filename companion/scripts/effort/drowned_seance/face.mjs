// Sculpts of The Drowned Séance, a port of bake/face.mjs from the prototype
// (tag archive/prototype/vespera-ashveil): a woman's death mask and a long, bony
// hand, as signed distance fields. Computed from plain shapes — zero Blizzard art.
// Units: 1 = 1 art unit of the 324 x 116 panel. x right, y UP, z toward the viewer.
export const clamp = (x, a = 0, b = 1) => x < a ? a : x > b ? b : x, lerp = (a, b, u) => a + (b - a) * u;
export const sm = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
export const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };
export const smax = (a, b, k) => -smin(-a, -b, k);
export const ell = (x, y, z, cx, cy, cz, a, b, c) => { x -= cx; y -= cy; z -= cz; const k0 = Math.hypot(x / a, y / b, z / c), k1 = Math.hypot(x / (a * a), y / (b * b), z / (c * c)); return k1 < 1e-6 ? -Math.min(a, b, c) : k0 * (k0 - 1) / k1; };
export const sph = (x, y, z, cx, cy, cz, r) => Math.hypot(x - cx, y - cy, z - cz) - r;
export const cap = (x, y, z, a, b, ra, rb = ra) => { const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], u = clamp(((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / (dx * dx + dy * dy + dz * dz)); return Math.hypot(x - a[0] - dx * u, y - a[1] - dy * u, z - a[2] - dz * u) - lerp(ra, rb, u); };

// open 0..1 = jaw, hollow 0..1 = eyes empty out and cheeks sink
export function face(px, y, z, open = 0, hollow = 0) {
  const x = Math.abs(px), J = open * 15;
  // skull and forehead
  let d = ell(x, y, z, 0, 22, -10, 33, 38, 35.5);
  d = smin(d, ell(x, y, z, 0, -6, -6, 26.5, 34, 31), 16);
  // jaw drops as a unit
  const yj = y + J * sm(-6, -30, y);
  d = smin(d, ell(x, yj, z, 0, -25, 2, 20.5, 21, 21), 11);
  d = smin(d, cap(x, yj, z, [25, -12, -8], [5.5, -40, 13], 4.6, 5), 11);
  d = smin(d, ell(x, yj, z, 0, -40.5, 16, 6.6, 6, 7), 10);
  // cheekbones, sharp and high
  d = smin(d, cap(x, y, z, [26, 0.5, 5], [16.5, -5.5, 19], 5, 5), 12);
  // hollow under them
  d = smax(d, -ell(x, yj, z, 26, -21, 24, 9 + 2 * hollow, 14, 9 + 4 * hollow), 14);
  // brow
  d = smin(d, cap(x, y, z, [6, 13.2, 22.6], [23, 16.5, 13.5], 3.0, 2.0), 12);
  // sockets
  d = smax(d, -ell(x, y, z, 14.6, 5.5, 33 - hollow, 10.4, 7.6 + 1.4 * hollow, 10.2 + 6.8 * hollow), 8);
  if (hollow < 0.99) { // sleeping eye: ball, then the seam of the lids drawn as a soft downward crescent
    const by = 5.0, r = lerp(9.8, 4, hollow); let e = sph(x, y, z, 14.4, by, 16.4 - 5 * hollow, r);
    const sx = (x - 14.4) / 8, seam = by - 3.4 + 1.9 * sx * sx, q = Math.abs(y - seam); e += 0.75 * Math.exp(-q * q * 2.6) * sm(1.15, 0.8, Math.abs(sx)); e -= 0.55 * Math.exp(-((y - seam + 1.1) ** 2) * 2.2) * sm(1.2, 0.7, Math.abs(sx));
    d = smin(d, e, 2.2);
  }
  // nose
  d = smin(d, cap(x, y, z, [0, 14, 22.5], [0, -7.5, 33.2], 2.0, 2.3), 7);
  d = smin(d, sph(x, y, z, 0, -9, 33.4, 2.9), 4);
  d = smin(d, ell(x, y, z, 3.9, -10.4, 28.8, 2.2, 2.0, 3.6), 3.6);
  d = smax(d, -ell(x, y, z, 2.3, -12.9, 31.2, 1.2, 1.2, 2.4), 1.4);
  // lips
  const up = -20.6, lo = up - 4.3 - J * 0.92;
  d = smin(d, ell(x, y, z, 0, up - 1, 21, 13, 9, 7), 12); // muzzle
  const bow = 0.9 * Math.exp(-x * x * 0.5), arch = 0.7 * Math.exp(-((x - 3.2) ** 2) * 0.35);
  d = smin(d, ell(x, y - arch + bow + 0.028 * x * x, z, 0, up, 27.2 - 0.05 * x * x, 9.6, 2.3, 3.1), 2);
  d = smin(d, ell(x, y - 0.03 * x * x * (1 - 0.6 * open), z, 0, lo, 27.2 - 0.055 * x * x - 1 * open, 8.0 - 0.6 * open, 2.9, 3.5), 2.2);
  if (open < 0.05) { const ln = up - 2.1 + 0.02 * x * x, q = y - ln; d += 0.9 * Math.exp(-q * q * 1.7) * sm(10.5, 7, x); }
  else { const c = (up - 1.8 + lo + 2) / 2, h = Math.max(0.6, (up - 1.8 - lo - 2) / 2 + 0.6); d = smax(d, -ell(x, y, z, 0, c, 27, 8.4 - 0.4 * open, h, 17), 1.4); }
  // throat
  d = smin(d, cap(x, y, z, [0, -36, -12], [0, -80, -14], 15, 16), 9);
  return d;
}

// right hand, palm to the viewer, reaching out of the page. spread & claw 0..1. Thumb on +x side.
export function hand(x, y, z, claw = 0, spread = 1) {
  let d = ell(x, y, z, 0, -1, -4, 11, 14, 5.5);
  d = smin(d, ell(x, y, z, 6.5, -7, 1.5, 5.6, 8.5, 4.6), 5); // thumb mount
  d = smin(d, ell(x, y, z, -7, -7, 0.8, 4.4, 8, 4), 5);
  d = smin(d, cap(x, y, z, [0, -12, -4], [0, -46, -14], 6.6, 7.2), 8);
  for (const [bx, by, a, L] of [[-9, 8.5, -0.36, 20], [-3.4, 11.6, -0.11, 25.5], [3.2, 11.8, 0.10, 27], [9.4, 9.6, 0.34, 23.5]]) {
    const an = a * (0.55 + 0.75 * spread), sx = Math.sin(an), cy = Math.cos(an); let p = [bx, by, -1], pr = 2.9, bend = [0.04 + 0.16 * claw, 0.10 + 0.50 * claw, 0.16 + 0.9 * claw], tot = 0;
    [0.44, 0.31, 0.25].forEach((f, i) => { const l = L * f * (1 + 0.06 * claw), b = bend[i], q = [p[0] + sx * Math.cos(b) * l, p[1] + cy * Math.cos(b) * l, p[2] + Math.sin(b) * l], r = [2.55, 2.2, 1.55][i]; d = smin(d, cap(x, y, z, p, q, pr, r), i ? 0.9 : 3); d = smin(d, sph(x, y, z, q[0], q[1], q[2], r + (i < 2 ? 0.35 : 0.15)), 0.9); p = q; pr = r; tot += l; });
  }
  let t1 = [15.5, -1, 4.5], t2 = [20.5, 6.5, 8 + 2 * claw], t3 = [21.5 - 3 * claw, 13, 13 + 3 * claw];
  d = smin(d, cap(x, y, z, [7.5, -8, 0.5], t1, 4, 3), 3.5); d = smin(d, cap(x, y, z, t1, t2, 3, 2.5), 1); d = smin(d, cap(x, y, z, t2, t3, 2.5, 1.7), 1);
  return d;
}
// orthographic front depth of an sdf at x,y ; returns z or -1e3
export function depth(f, x, y, z0 = 60, z1 = -30) { let z = z0; for (let i = 0; i < 110; i++) { const d = f(x, y, z); if (d < 0.008) return z; z -= Math.max(0.006, d * 0.8); if (z < z1) return -1e3; } return z; }
