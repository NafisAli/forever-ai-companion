// PROTOTYPE (#20) self-test: every proposed Visual Uplink change round-trips
// through the REAL companion/src/grid.js decoder.
//   node prototype/visual-uplink/selftest.mjs
import { decodeGrid, parseFrame, GridUnreadableError } from '../../src/grid.js';
import * as P from './uplink-proto.js';

const W = 1280, H = 720;
let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

function raster(bg) {
  const data = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    const n = rand() * 40;
    data[i * 3] = bg[0] + n; data[i * 3 + 1] = bg[1] + n; data[i * 3 + 2] = bg[2] + n;
  }
  const img = { width: W, height: H, channels: 3, data };
  img.fill = (x, y, w, h, rgb, a = 1) => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
      const i = (yy * W + xx) * 3;
      for (let k = 0; k < 3; k++) data[i + k] = Math.round(rgb[k] * a + data[i + k] * (1 - a));
    }
  };
  return img;
}

function payloadOf(n) {
  const words = ['quest', 'Hogger', 'Elwynn', 'Linen Cloth', 'Defias', 'level', 'zone', 'bags', 'gold', 'Westfall', 'merchant'];
  let s = '{"q":"where next?","ctx":[';
  while (s.length < n - 2) s += `"${words[Math.floor(rand() * words.length)]} ${Math.floor(rand() * 999)}",`;
  return s.slice(0, n - 2) + ']}';
}

const palettes = [
  P.OBSIDIAN,
  P.harmonic([95, 214, 245], { id: 'fizzi', top: 150 }),
  P.harmonic([255, 90, 50], { id: 'rizzik', top: 150 }),
  P.harmonic([255, 90, 50], { id: 'rizzik-dim', top: 110 }),
];
for (const p of palettes) {
  const c = P.checkPalette(p);
  console.log(`palette ${p.id.padEnd(11)} levels ${JSON.stringify(p.levels)} white ${c.white} margin ±${c.margin} decodes=${c.decodes} captureChange=${c.needsCaptureChange}`);
}

const geoms = {
  rail: (s) => ({ kind: 'rail', cols: Math.floor(400 / s), maxRows: 18, hardMaxRows: 60, minRows: 4 }),
  square: (s) => ({ kind: 'square', minN: 12, maxN: Math.floor(78 / s), hardMaxN: Math.floor(180 / s) }),
};

let pass = 0, fail = 0, locMs = 0, locN = 0;
for (const pal of palettes) for (const s of [2, 3, 4]) for (const size of [120, 350, 3000]) for (const gk of ['rail', 'square']) for (const policy of ['expand', 'shimmer']) {
  const text = payloadOf(size);
  const single = P.frame(text);
  const plan = P.planCore(single.length, geoms[gk](s), policy);
  const beats = plan.beats === 1 ? [single] : P.splitBeats(single, plan.W, plan.H);
  const coll = P.beatCollector();
  let out = null, err = null;
  for (const [bi, b] of beats.entries()) {
    const img = raster([30 + rand() * 120, 60 + rand() * 80, 20 + rand() * 60]);
    const grid = P.buildGrid(b, plan.W, plan.H, { fill: true, seed: bi + 1 });
    const x = 20 + Math.floor(rand() * (W - plan.W * s - 40));
    const y = 20 + Math.floor(rand() * (H - plan.H * s - 40));
    img.fill(x - s, y - s, (plan.W + 2) * s, (plan.H + 2) * s, [8, 8, 10]); // quiet bezel
    P.paintCore(img.fill, x, y, s, grid, pal);
    const t0 = performance.now();
    const hit = P.locate(img, { stride: 2 });
    locMs += performance.now() - t0; locN++;
    if (!hit || hit.x !== x || hit.y !== y) { err = `locator ${JSON.stringify(hit)} != ${x},${y}`; break; }
    try {
      const payload = decodeGrid(P.crop(img, hit.x, hit.y, Math.max(64, plan.W * s + 2 * s), Math.max(16, plan.H * s + 2 * s)));
      if (beats.length === 1) out = payload;
      else { const whole = coll.add(payload); if (whole) out = parseFrame(Buffer.from(whole)); }
    } catch (e) { err = e.message; break; }
  }
  const ok = out && out.toString('utf8') === text;
  if (ok) pass++; else { fail++; console.log('FAIL', pal.id, s, size, gk, policy, plan, err); }
}
console.log(`round-trips: ${pass} pass, ${fail} fail; full-frame locate avg ${(locMs / locN).toFixed(2)} ms (${W}x${H}, stride 2)`);

// Negative controls: what the Opaque Core Gate and pixel snapping protect against.
function probe(label, mutate) {
  const text = payloadOf(350);
  const f = P.frame(text);
  const plan = P.planCore(f.length, geoms.square(3), 'expand');
  const img = raster([110, 130, 60]);
  const grid = P.buildGrid(f, plan.W, plan.H, { fill: true });
  const bw = (plan.W + 2) * 3, bh = (plan.H + 2) * 3; // bezel ring only: the core sits on textured ground
  img.fill(497, 297, bw, 3, [8, 8, 10]); img.fill(497, 297 + bh - 3, bw, 3, [8, 8, 10]);
  img.fill(497, 297, 3, bh, [8, 8, 10]); img.fill(497 + bw - 3, 297, 3, bh, [8, 8, 10]);
  mutate(img, grid, plan);
  const hit = P.locate(img);
  let res;
  try { res = hit ? (decodeGrid(P.crop(img, hit.x, hit.y, 400, 400))?.toString() === text ? 'decoded' : 'wrong') : 'no marker'; }
  catch (e) { res = e instanceof GridUnreadableError ? 'marker found, UNREADABLE (burns a capture attempt)' : e.message; }
  console.log(`${label.padEnd(44)} -> ${res}`);
}
probe('opaque core, integer pixels', (img, g) => P.paintCore(img.fill, 500, 300, 3, g, P.OBSIDIAN));
for (const a of [0.95, 0.85, 0.7, 0.5]) {
  probe(`core fading in at alpha ${a}`, (img, g) => P.paintCore((x, y, w, h, rgb) => img.fill(x, y, w, h, rgb, a), 500, 300, 3, g, P.OBSIDIAN));
}
probe('core at half-pixel offset (bilinear blend)', (img, g) => {
  P.paintCore(img.fill, 500, 300, 3, g, P.OBSIDIAN);
  const d = img.data;
  for (let y = 300; y < 300 + g.H * 3; y++) for (let x = 500 + g.W * 3; x > 500; x--) {
    const i = (y * W + x) * 3, j = (y * W + x - 1) * 3;
    for (let k = 0; k < 3; k++) d[i + k] = (d[i + k] + d[j + k]) >> 1;
  }
});
probe('glow drawn OVER the core (alpha 0.25 cyan)', (img, g) => {
  P.paintCore(img.fill, 500, 300, 3, g, P.OBSIDIAN);
  img.fill(500, 300, g.W * 3, g.H * 3, [60, 220, 255], 0.25);
});

// PROPOSED mono grids: round-trip through the proposed decoder + real parseFrame.
{
  let ok = 0, bad = 0;
  for (const hueRgb of [[255, 96, 52], [95, 214, 245]]) for (const s of [2, 3]) for (const size of [150, 350, 3000]) {
    const pal = P.monoPalette(hueRgb);
    const text = payloadOf(size);
    const single = P.frame(text);
    const plan = P.planCore(single.length, geoms.square(s), 'shimmer', 'mono');
    const beats = plan.beats === 1 ? [single] : P.splitBeats(single, plan.W, plan.H, 3, 'mono');
    const coll = P.beatCollector();
    let out = null;
    try {
      for (const [i, b] of beats.entries()) {
        const img = raster([60 + rand() * 80, 80 + rand() * 60, 40]);
        const x = 100 + Math.floor(rand() * 800), y = 100 + Math.floor(rand() * 400);
        img.fill(x - s, y - s, (plan.W + 2) * s, (plan.H + 2) * s, [8, 8, 10]);
        P.paintCore(img.fill, x, y, s, P.buildMonoGrid(b, plan.W, plan.H, { fill: true, seed: i + 1 }), pal);
        const hit = P.locate(img);
        const c = P.crop(img, hit.x, hit.y, plan.W * s + 2 * s, plan.H * s + 2 * s);
        if (!P.isMonoGrid(c, hit.cell)) throw new Error('mono flag not seen');
        const payload = parseFrame(Buffer.from(P.decodeMonoGrid(c, hit.cell)));
        if (beats.length === 1) out = payload; else { const w = coll.add(payload); if (w) out = parseFrame(Buffer.from(w)); }
      }
    } catch (e) { console.log('mono FAIL', s, size, e.message); }
    if (out && out.toString() === text) ok++; else bad++;
    if (s === 3) console.log(`mono ${hueRgb} ${s}px ${size}B -> ${plan.W}x${plan.H} cells x${beats.length} beats`);
  }
  console.log(`mono round-trips: ${ok} pass, ${bad} fail; palette ${JSON.stringify(P.monoPalette([255, 96, 52]).ramp)} checks:`, P.checkPalette(P.monoPalette([255, 96, 52])).rows.filter((r) => !r.ok).map((r) => r.rule));
}

// PROPOSED floating-rune constellations: keystone + ring of glyphs; data only in strokes.
{
  const pals = [
    P.runePalette('glow', [255, 96, 52]), P.runePalette('glow', [95, 214, 245]),
    P.runePalette('duo', [255, 96, 52], [255, 230, 90]), P.runePalette('duo', [95, 214, 245], [170, 120, 255]),
    P.runePalette('prism'),
  ];
  for (const p of pals) { const c = P.checkRunePalette(p); console.log(`rune palette ${p.id.padEnd(10)} K=${p.swatches.length} closest ${Math.round(c.minD)} decodes=${c.decodes}`, c.rows.filter((r) => !r.ok).map((r) => r.rule)); }
  console.log('glyph stroke cells:', P.RUNE_MASKS.map((m) => m.length).join(' '));
  let ok = 0, bad = 0;
  const layouts = { ring: { N: 8, R: 24, cx: 10, cy: 36, phase: 5 }, arc: { N: 8, step: 3, R: 62, cx: 10, cy: 74, phase: 38 } };
  for (const pal of pals) for (const s of [2, 3]) for (const size of [150, 350, 1200]) for (const noise of [0, 10]) for (const lk of ['ring', 'arc']) {
    if (s === 3 && lk === 'arc') continue; // a 3 px arc of this radius does not fit the 720 px test frame
    const text = payloadOf(size);
    const single = P.frame(text);
    const layout = layouts[lk];
    const beats = P.runeBeats(single, layout, pal.bits);
    const coll = P.beatCollector();
    let out = null;
    try {
      for (const [i, b] of beats.entries()) {
        const img = raster([40 + rand() * 120, 60 + rand() * 80, 30 + rand() * 60]);
        const bb = P.runeBounds(b.h);
        const x = (20 - bb.x0 * s) + Math.floor(rand() * (W - (bb.x1 - bb.x0) * s - 40));
        const y = (20 - bb.y0 * s) + Math.floor(rand() * (H - (bb.y1 - bb.y0) * s - 40));
        img.fill(x - s, y - s, (P.KEY_W + 2) * s, 5 * s, P.RUNE_DARK); // keystone socket only
        const built = P.buildRunes(b.frame, b.h, pal, { seed: i + 3 });
        P.paintRunes((xx, yy, w, h, rgb) => img.fill(xx, yy, w, h, noise ? rgb.map((v) => Math.max(0, Math.min(255, v + Math.round((rand() * 2 - 1) * noise)))) : rgb), x, y, s, built, pal);
        const hit = P.locate(img);
        if (!hit || hit.x !== x || hit.y !== y) throw new Error(`locator ${JSON.stringify(hit)} != ${x},${y}`);
        if (!P.isRuneKey(img, hit.x, hit.y, hit.cell)) throw new Error('rune key not recognised');
        const payload = parseFrame(Buffer.from(P.decodeRunes(img, hit.x, hit.y, hit.cell)));
        if (beats.length === 1) out = payload; else { const w = coll.add(payload); if (w) out = parseFrame(Buffer.from(w)); }
      }
    } catch (e) { console.log('rune FAIL', pal.id, lk, s, size, noise, e.message); }
    if (out && out.toString() === text) ok++; else bad++;
    if (s === 2 && noise === 0 && lk === 'ring') console.log(`rune ${pal.id.padEnd(10)} ${size}B frame ${single.length}B -> ${beats.length} beat(s) of 8 runes, ${Math.floor(P.runeCapacityBits(beats[0].h, pal.bits) / 8)} B/beat`);
  }
  console.log(`rune round-trips: ${ok} pass, ${bad} fail`);
}

// Lore glyphs (titan, tinker) x keystone treatments (capstone, band, bar).
{
  const pals = [
    P.runePalette('glow', [255, 96, 52]),
    P.runePalette('duo', [95, 214, 245], [170, 120, 255]),
    P.runePalette('prism'),
  ];
  let ok = 0, bad = 0;
  for (const glyphSet of ['titan', 'tinker']) {
    for (const keystone of P.KEYSTONE_MODES) {
      const cx0 = keystone === 'bar' ? 10 : 5;
      const layouts = {
        ring: { N: 8, R: 28, cx: cx0, cy: 44, phase: 5, glyphSet, keystone },
        arc: { N: 8, step: 3, R: 62, cx: cx0, cy: 78, phase: 38, glyphSet, keystone },
      };
      for (const pal of pals) for (const lk of ['ring', 'arc']) for (const noise of [0, 10]) {
        const s = 2;
        const text = payloadOf(350);
        const single = P.frame(text);
        const beats = P.runeBeats(single, layouts[lk], pal.bits);
        const coll = P.beatCollector();
        let out = null;
        try {
          for (const [i, b] of beats.entries()) {
            const img = raster([180 + rand() * 50, 190 + rand() * 50, 195 + rand() * 50]); // bright snow stress test!
            const bb = P.runeBounds(b.h);
            const x = (24 - bb.x0 * s) + Math.floor(rand() * (W - (bb.x1 - bb.x0) * s - 48));
            const y = (24 - bb.y0 * s) + Math.floor(rand() * (H - (bb.y1 - bb.y0) * s - 48));
            // Quiet socket around keystone corner (and dark border behind strokes).
            if (keystone === 'bar') {
              img.fill(x - s, y - s, (P.KEY_W + 2) * s, 5 * s, P.RUNE_DARK);
            } else {
              // Only a 1-cell engraved border behind the keystone core — no giant black slab!
              img.fill(x - s, y - s, (P.KEY_CORE_W + 2) * s, 4 * s, P.RUNE_DARK);
            }
            const built = P.buildRunes(b.frame, b.h, pal, { seed: i + 3 });
            P.paintRunes((xx, yy, w, h, rgb) => img.fill(xx, yy, w, h, noise ? rgb.map((v) => Math.max(0, Math.min(255, v + Math.round((rand() * 2 - 1) * noise)))) : rgb), x, y, s, built, pal);
            const hit = P.locate(img);
            if (!hit || hit.x !== x || hit.y !== y) throw new Error(`locator ${JSON.stringify(hit)} != ${x},${y}`);
            const detMode = P.detectRuneKeyMode(img, hit.x, hit.y, hit.cell);
            if (detMode !== keystone) throw new Error(`mode ${detMode} != ${keystone}`);
            const det = P.decodeRunesDetailed(img, hit.x, hit.y, hit.cell);
            if (det.header.glyphSet !== glyphSet) throw new Error(`glyphSet ${det.header.glyphSet} != ${glyphSet}`);
            const payload = parseFrame(Buffer.from(det.bytes));
            if (beats.length === 1) out = payload; else { const w = coll.add(payload); if (w) out = parseFrame(Buffer.from(w)); }
          }
        } catch (e) { console.log('lore rune FAIL', glyphSet, keystone, pal.id, lk, noise, e.message); }
        if (out && out.toString() === text) ok++; else bad++;
      }
    }
  }
  console.log(`lore glyph x keystone round-trips (over bright snow): ${ok} pass, ${bad} fail`);
  if (bad > 0) process.exit(1);
}
