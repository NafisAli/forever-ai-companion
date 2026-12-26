// "She Sleeps Beneath": one woman lying in her grave, sculpted twice in the same pose (flesh, bone), plus the bone turned awake and a hand that breaks the soil.
// Units = art points. x along the body (crown at +x), y up from her back, z to the viewer. Camera tilted down a little.
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import fs from 'node:fs'; import { png, fbm } from './r3d.mjs'; import { face, hand, cap, ell, sph, smin, smax, clamp, lerp, sm } from './face.mjs';
const K = 6, OUT = 3; // supersampled 2x down to 3 px per unit
const bone = (x, y, z, a, b, r, e = 1.45) => { let d = cap(x, y, z, a, b, r); d = smin(d, sph(x, y, z, ...a, r * e), r * 0.9); return smin(d, sph(x, y, z, ...b, r * e), r * 0.9); };
const HEAD = [262, 14.5];
// ---- skull in its own frame: x right, y up (crown), z out of the face ; ~ 32 tall
function skull(x0, y, z, open) {
  const x = Math.abs(x0); let d = ell(x, y, z, 0, 6.5, -3.2, 10.8, 11.5, 13.2); d = smin(d, ell(x, y, z, 0, 3, 5, 8.4, 8, 6), 4);
  d = smin(d, cap(x, y, z, [9.6, -1.8, 1], [6.2, -3.4, 8.2], 1.25), 1.6); // cheek arch
  d = smin(d, ell(x, y, z, 0, -6, 6.2, 5.0, 5.2, 4.4), 3);
  d = smax(d, -ell(x, y, z, 4.3, -0.4, 11.4, 3.3, 3.0, 5.2), 1); d = smax(d, -ell(x, y, z, 0.9, -4.6, 11.4, 1.3, 2.2, 3), 0.6);
  d = smax(d, -ell(x, y, z, 9.4, -7, 3, 3.6, 4, 6), 2);
  const a = open * 0.42, ca = Math.cos(a), sa = Math.sin(a), Y = y + 3, Z = z + 4, yj = Y * ca + Z * sa - 3, zj = Z * ca - Y * sa - 4; // jaw swings on its hinge
  let j = cap(x, yj, zj, [8, -3, -3.6], [7.4, -11, -1.4], 1.4); j = smin(j, cap(x, yj, zj, [7.4, -11, -1.4], [2.2, -14.4, 8.6], 1.7), 1.4); j = smin(j, ell(x, yj, zj, 0, -14, 8.8, 3.2, 2.2, 2), 1.6);
  let teeth = 9; if (Math.abs(x) < 4.6) { const k = Math.round(x / 1.25) * 1.25, zz = 10.1 - k * k * 0.10; teeth = Math.min(ell(x, y, z, k, -9.6, zz, 0.56, 1.35, 0.7), ell(x, yj, zj, k, -12.0, zz - 0.5, 0.52, 1.2, 0.6)); }
  return Math.min(smin(d, j, 0.5), teeth);
}
const toHead = (x, y, z, turn) => { // lying down: crown toward +x, face up; turn rolls the face to the viewer
  const X = x - HEAD[0], Y = y - HEAD[1], c = Math.cos(turn), s = Math.sin(turn); return [-(z * c - Y * s), X, Y * c + z * s]; };
function skeleton(x, y, z, awake) {
  const Z = Math.abs(z), h = toHead(x, y, z, awake ? 1.0 : 0.16); let d = 99;
  if (x > 236) d = skull(h[0] * 0.98, h[1], h[2], awake ? 1 : 0.06);
  const up = awake ? 3.5 : 0, lift = (X) => up * Math.exp(-(((X - 206) / 34) ** 2)), Y = y - lift(x); // spine arches when she wakes
  if (x > 138 && x < 252) { const k = Math.round(x / 5) * 5; d = Math.min(d, smin(ell(x, Y, z, k, 6.6, 0, 2.1, 2.7, 2.8), cap(x, Y, z, [142, 6.4, 0], [248, 7.4, 0], 1.3), 1)); }
  if (x > 180 && x < 236) for (let i = 0; i < 9; i++) { const X = 228 - i * 5.0, s = Math.sin((i + 2.2) / 12 * Math.PI), ry = 9.2 * (0.62 + 0.42 * s), rz = 11.6 * (0.52 + 0.52 * s), cy = 7 + ry, slant = -0.30, r = Math.hypot((Y - cy) / ry, z / rz), e = (r - 1) * Math.min(ry, rz) * 0.96; if (i > 6 && Y > cy + ry * 0.4) continue; d = Math.min(d, Math.hypot(e, (x - X - slant * (Y - cy)) * 0.95) - 0.95); }
  d = Math.min(d, ell(x, Y, z, 211, 25.0, 0, 13, 1.1, 2.1)); // sternum
  d = Math.min(d, bone(x, Y, Z, [229, 22.5, 2], [231, 17, 14.5], 1.05)); d = Math.min(d, ell(x, Y, Z, 224, 6, 11, 9, 1.2, 5.5));
  // arms folded over the heart
  d = Math.min(d, bone(x, Y, Z, [229, 14, 16], [195, 9, 19.5], 1.6)); d = Math.min(d, bone(x, Y, Z, [194, 10, 19.5], [206, 25, 7.5], 1.05)); d = Math.min(d, bone(x, Y, Z, [192.5, 10.5, 18.4], [203, 26.5, 7], 0.85));
  for (let f = 0; f < 4; f++) d = Math.min(d, bone(x, Y, Z, [206 - f * 1.9, 27, 6], [209.5 - f * 2.2, 28.8, -1.5], 0.72, 1.3));
  // pelvis
  let p = smax(ell(x, y, Z, 150, 11.5, 9, 9.5, 8.5, 5), -ell(x, y, Z, 154, 17, 6.5, 7.5, 7, 4.6), 1.5); p = Math.min(p, ell(x, y, z, 148, 6.4, 0, 7, 3, 5)); p = smin(p, bone(x, y, Z, [141, 14, 1], [143, 9, 8], 1.5), 2); d = Math.min(d, p);
  // legs
  d = Math.min(d, bone(x, y, Z, [146, 10, 11.5], [98, 11, 7.5], 1.9, 1.75)); d = Math.min(d, sph(x, y, Z, 96.5, 14, 7.4, 2.4)); d = Math.min(d, bone(x, y, Z, [94, 10, 7], [55, 6.4, 6], 1.55, 1.6)); d = Math.min(d, bone(x, y, Z, [93, 8, 9.4], [56, 5, 8], 0.8));
  d = Math.min(d, bone(x, y, Z, [53, 5, 6], [50, 10, 6], 2)); for (let f = 0; f < 4; f++) d = Math.min(d, bone(x, y, Z, [51, 9, 4.4 + f * 1.2], [47.5 + f * 0.5, 19.5 - f, 3.8 + f * 1.7], 0.75));
  return d;
}
function flesh(x, y, z) {
  const Z = Math.abs(z), S = 0.305, h = toHead(x, y, z, 0.16); let d = 99;
  if (x > 226) d = face(h[0] / S, (h[1] + 0.6) / S, h[2] / S) * S * 0.9;
  d = smin(d, cap(x, y, z, [250, 9, 0], [232, 9.5, 0], 5, 5.8), 4);
  let t = ell(x, y, z, 215, 11.5, 0, 24, 12.2, 15.5); t = smin(t, ell(x, y, Z, 211, 19.5, 6.2, 8, 5.4, 6), 6); t = smin(t, ell(x, y, z, 184, 10, 0, 22, 8.8, 11.5), 10); t = smin(t, ell(x, y, z, 150, 10.5, 0, 26, 10, 13.5), 12); // torso, waist, hips
  t = smin(t, cap(x, y, Z, [146, 10.5, 7], [98, 11, 6], 9.2, 6.6), 8); t = smin(t, cap(x, y, Z, [98, 11, 6], [56, 7, 5], 6.6, 4.8), 6); t = smin(t, cap(x, y, Z, [54, 6, 5.5], [48.5, 19, 5], 3.8, 2.6), 5);
  if (x < 226) { const w = sm(226, 180, x), fo = Math.sin(z * 0.95 + Math.sin(x * 0.06) * 2.6 + fbm(x * 0.05, z * 0.2 + 4) * 3) * 0.55 + Math.sin(z * 0.5 - x * 0.10 + 1) * 0.5; t -= w * (0.9 + fo) * sm(-2, 6, y); } // gown folds
  d = smin(d, t, 5);
  d = smin(d, cap(x, y, Z, [228, 13.5, 14.5], [196, 9.5, 18], 4.4, 3.8), 3); d = smin(d, cap(x, y, Z, [196, 9.5, 18], [206, 24, 7], 3.7, 2.4), 2);
  d = smin(d, ell(x, y, Z, 205, 26.6, 4.2, 4, 2.1, 4.2), 1.6); for (let f = 0; f < 4; f++) d = smin(d, cap(x, y, Z, [206.8 - f * 2, 27.6, 3], [210 - f * 2.2, 28.6, -2.6], 0.95, 0.7), 0.6);
  return d;
}
const JOBS = { flesh: { f: flesh, box: [40, 292, -8, 36], tilt: 0.42 }, bone: { f: (x, y, z) => skeleton(x, y, z, 0), box: [40, 292, -8, 36], tilt: 0.42 }, wake: { f: (x, y, z) => skeleton(x, y, z, 1), box: [40, 292, -8, 36], tilt: 0.42 },
  reach: { f: (x, y, z) => hand(x, y - 46, z + 6, 0.55) * 0.94, box: [-26, 26, 0, 88], tilt: 0.1 }, reach2: { f: (x, y, z) => hand(-x, y - 46, z + 6, 0.95) * 0.94, box: [-26, 26, 0, 88], tilt: 0.1 } };
function bakeRow(J, key, j0, j1) {
  const [x0, x1, y0, y1] = J.box, W = (x1 - x0) * K, H = (y1 - y0) * K, out = new Float32Array(W * (j1 - j0) * 4), c = Math.cos(J.tilt), s = Math.sin(J.tilt), f = (X, Y, Z) => J.f(X, Y * c - Z * -s, Z * c - Y * s); // view -> model
  for (let j = j0; j < j1; j++) for (let i = 0; i < W; i++) { const X = x0 + (i + 0.5) / K, Y = y1 - (j + 0.5) / K; let z = 34, d = 0, hit = false; for (let n = 0; n < 120; n++) { d = f(X, Y, z); if (d < 0.02) { hit = true; break; } z -= Math.max(0.02, d * 0.8); if (z < -34) break; } if (!hit) continue;
    const e = 0.10, g = [f(X + e, Y, z) - f(X - e, Y, z), f(X, Y + e, z) - f(X, Y - e, z), f(X, Y, z + e) - f(X, Y, z - e)], l = Math.hypot(...g) || 1, n = g.map((v) => v / l);
    let ao = 1; for (const q of [1, 2.5, 5]) ao -= Math.max(0, q - f(X + n[0] * q, Y + n[1] * q, z + n[2] * q)) / q * 0.27; ao = clamp(ao, 0.08, 1);
    let sh = 1; for (let q = 1.2; q < 20; q *= 1.5) { const v = f(X + 0.25 * q, Y + 0.85 * q, z + 0.45 * q); sh = Math.min(sh, clamp(0.5 + v / q * 3)); }
    const top = Math.max(0, n[0] * 0.25 + n[1] * 0.85 + n[2] * 0.45), under = Math.max(0, -n[1] * 0.8 + n[2] * 0.2 - n[0] * 0.3), rim = Math.pow(1 - clamp(n[2]), 2.6), sp = Math.pow(Math.max(0, n[1] * 0.62 + n[2] * 0.76 + n[0] * 0.14), key === 'flesh' ? 26 : 18), k = ((j - j0) * W + i) * 4;
    const sk = key === 'flesh' ? Math.max(sm(229, 233, X + 4 * Math.abs(z) / 14), sm(23.5, 25.5, Y + 0.42 * 0 ) * sm(192, 197, X) * sm(216, 211, X)) : 0, alb = key === 'flesh' ? [0, 1, 2].map((q) => lerp([0.62, 0.47, 0.86][q], [0.96, 0.86, 0.98][q], sk)) : [0.94, 0.86, 0.92], gr = key === 'flesh' ? 1 : 0.86 + 0.28 * fbm(X * 0.9, Y * 0.9);
    const L = top * sh * 1.02, col = [0, 1, 2].map((q) => alb[q] * gr * (ao * ([0.10, 0.06, 0.20][q] + L * [1.0, 0.92, 1.08][q]) + under * ao * [0.30, 0.08, 0.46][q]) + sp * sh * 0.32 * ao + rim * ao * [0.36, 0.20, 0.62][q] * (0.35 + 0.65 * Math.max(0, n[1]))); out.set([...col, 1], k); }
  return out;
}
if (!isMainThread) { parentPort.on('message', (j) => { if (!j) process.exit(0); parentPort.postMessage({ j, a: bakeRow(JOBS[j.k], j.k, j.a, j.b) }); }); parentPort.postMessage(null); }
else {
  const t0 = Date.now(), only = process.argv.slice(2), keys = Object.keys(JOBS).filter((k) => !only.length || only.includes(k)), im = {}, jobs = [], here = import.meta.dirname + '/';
  for (const k of keys) { const [x0, x1, y0, y1] = JOBS[k].box, w = (x1 - x0) * K, h = (y1 - y0) * K; im[k] = { w, h, d: new Float32Array(w * h * 4) }; for (let a = 0; a < h; a += 8) jobs.push({ k, a, b: Math.min(h, a + 8) }); }
  await Promise.all(Array.from({ length: 14 }, () => new Promise((ok, no) => { const w = new Worker(new URL(import.meta.url), { argv: [] }); w.on('error', no); w.on('exit', ok); w.on('message', (r) => { if (r) im[r.j.k].d.set(r.a, r.j.a * im[r.j.k].w * 4); w.postMessage(jobs.shift() || null); }); })));
  const F = K / OUT, meta = {}, cells = keys.map((k) => { const { w, h, d } = im[k], W = w / F, H = h / F, px = Buffer.alloc(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const s = [0, 0, 0, 0]; for (let a = 0; a < F; a++) for (let b = 0; b < F; b++) for (let q = 0; q < 4; q++) s[q] += d[((y * F + a) * w + x * F + b) * 4 + q]; const A = s[3] || 1; px.set([...[0, 1, 2].map((q) => 255 * Math.pow(clamp(s[q] / A), 0.88)), 255 * s[3] / (F * F)], (y * W + x) * 4); } return { k, w: W, h: H, px }; });
  // bodies stack; the two hands sit side by side
  const AW = 1024, at = Buffer.alloc(AW * 1024 * 4); let y = 0, hx = 0; for (const c of cells) { const X = c.k.startsWith('reach') ? hx : 0; meta[c.k] = [X, y, c.w, c.h]; for (let r = 0; r < c.h; r++) c.px.copy(at, ((y + r) * AW + X) * 4, r * c.w * 4, (r + 1) * c.w * 4); if (c.k === 'reach') hx = c.w + 2; else y += c.h + 2; }
  const AH = y <= 512 ? 512 : 1024; fs.writeFileSync(here + 'sleeper.png', png({ w: AW, h: AH, px: at.subarray(0, AW * AH * 4) })); fs.writeFileSync(here + 'sleeper.json', JSON.stringify(meta));
  const sh = Buffer.from(at.subarray(0, AW * AH * 4)); for (let i = 0; i < sh.length; i += 4) { const a = sh[i + 3] / 255; for (let q = 0; q < 3; q++) sh[i + q] = sh[i + q] * a + [20, 12, 30][q] * (1 - a); sh[i + 3] = 255; } fs.writeFileSync(here + 'sleeper-sheet.png', png({ w: AW, h: AH, px: sh })); console.log('h', y, Date.now() - t0, 'ms');
}
