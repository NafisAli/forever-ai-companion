#!/usr/bin/env node
// PROTOTYPE (#20) — Decode checker for in-game ForeverAICompanionRuneLab TGA/PNG screenshots.
//
// Usage:
//   node companion/prototype/visual-uplink/decode-shot.mjs                # decode newest TGA/PNG in WoW Screenshots
//   node companion/prototype/visual-uplink/decode-shot.mjs <file.tga>     # decode a specific file
//   node companion/prototype/visual-uplink/decode-shot.mjs --watch        # watch WoW Screenshots live
import fs from 'node:fs';
import path from 'node:path';
import { decodeImage } from '../../src/image.js';
import { parseFrame } from '../../src/grid.js';
import { loadConfig, wowPaths } from '../../src/config.js';
import * as P from './uplink-proto.js';

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const fmtRgb = (c) => `[${c[0]},${c[1]},${c[2]}]`;
const hexBytes = (u8, n = 16) => Array.from(u8.subarray(0, n), (b) => b.toString(16).padStart(2, '0')).join(' ');

function defaultScreenshotsDir() {
  const cfg = loadConfig();
  if (!cfg.wowDir) throw new Error('wowDir not configured in companion/config.json; pass a screenshot file path explicitly.');
  return wowPaths(cfg.wowDir).screenshots;
}

function findNewestShot(dir) {
  const entries = fs.readdirSync(dir)
    .filter((f) => /\.(tga|png)$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      return { full, name: f, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  if (!entries.length) {
    const jpgs = fs.readdirSync(dir).filter((f) => /\.jpe?g$/i.test(f));
    const hint = jpgs.length
      ? ` (found ${jpgs.length} .jpg files — click "Capture Lossless TGA Screenshot" in /runelab so WoW writes lossless .tga)`
      : '';
    throw new Error(`No .tga or .png screenshots found in ${dir}${hint}`);
  }
  return entries[0].full;
}

function pixelAt(img, px, py) {
  if (px < 0 || py < 0 || px >= img.width || py >= img.height) return null;
  const i = (py * img.width + px) * img.channels;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}

export function inspectScreenshot(filePath) {
  const name = path.basename(filePath);
  const buf = fs.readFileSync(filePath);
  const img = decodeImage(buf, name);

  const t0 = performance.now();
  let hit = P.locate(img, { stride: 2 });
  let usedStride = 2;
  if (!hit) {
    hit = P.locate(img, { stride: 1 });
    usedStride = 1;
  }
  const locateMs = performance.now() - t0;

  console.log(`\n=== ${name} (${img.width}x${img.height}, locate ${locateMs.toFixed(1)} ms, stride ${usedStride}) ===`);
  if (!hit) {
    console.log('FAIL: locator did not find a keystone ruler anywhere in the frame.');
    console.log('  Check: was the constellation visible in Hold mode? Did any UI panel cover the keystone?');
    return { ok: false, stage: 'locate' };
  }

  console.log(`Locator : origin=(${hit.x}, ${hit.y}) px  cell=${hit.cell} px`);
  const mode = P.detectRuneKeyMode(img, hit.x, hit.y, hit.cell);
  if (!mode) {
    console.log('FAIL: ruler found, but keystone signature did not match capstone (A), band (B), or bar (C).');
    const s = hit.cell;
    const cal = [1, 2, 3, 4].map((c) => pixelAt(img, hit.x + c * s + (s >> 1), hit.y + 1 * s + (s >> 1)));
    console.log('  Cal swatches 0..3:', cal.map(fmtRgb).join('  '));
    const sigCells = [[9, 1], [10, 1], [11, 1], [10, 2]].map(([c, r]) => ({
      c, r, rgb: pixelAt(img, hit.x + c * s + (s >> 1), hit.y + r * s + (s >> 1)),
    }));
    for (const sc of sigCells) console.log(`  cell(${sc.c},${sc.r}) = ${sc.rgb ? fmtRgb(sc.rgb) : 'OOB'}`);
    return { ok: false, stage: 'signature', hit };
  }

  let det;
  try {
    det = P.decodeRunesDetailed(img, hit.x, hit.y, hit.cell);
  } catch (e) {
    console.log(`FAIL: decodeRunesDetailed threw: ${e.message}`);
    return { ok: false, stage: 'header', hit, mode };
  }

  // Calibration pairwise distances
  let minPairD = Infinity;
  for (let a = 0; a < det.cal.length; a++) {
    for (let b = a + 1; b < det.cal.length; b++) {
      minPairD = Math.min(minPairD, dist(det.cal[a], det.cal[b]));
    }
  }
  const h = det.header;
  if (det.mode === 'clasp') {
    console.log(`Keystone: mode=clasp  shape=${h.shape} (#${h.shapeId})  bits=${det.bits} (${det.cal.length} colours)`);
    console.log(`Layout  : paramA=${h.paramA}  paramB=${h.paramB}  phase=${h.phase}  seed=${h.seed}`);
  } else {
    console.log(`Keystone: mode=${det.mode}  glyphSet=${h.glyphSet}  bits=${det.bits} (${det.cal.length} colours)`);
    console.log(`Layout  : N=${h.N}  step=${h.step}  phase=${h.phase}  seed=${h.seed}  R=${h.R}  center=(${h.cx}, ${h.cy})`);
  }
  console.log(`Swatches: ${det.cal.map((c, i) => `${i}:${fmtRgb(c)}`).join(' ')}  (min pair dist ${minPairD.toFixed(1)})`);

  // Sample accuracy & margin diagnostics
  let maxErr = 0, minMargin = Infinity, sumErr = 0;
  for (const sm of det.samples) {
    if (sm.dBest > maxErr) maxErr = sm.dBest;
    if (sm.margin < minMargin) minMargin = sm.margin;
    sumErr += sm.dBest;
  }
  const avgErr = det.samples.length ? sumErr / det.samples.length : 0;
  console.log(`Cells   : ${det.samples.length} stroke cells (${det.bytes.length} B)  avgErr=${avgErr.toFixed(2)}  maxErr=${maxErr.toFixed(2)}  minMargin=${minMargin.toFixed(1)}`);

  // Check if interior of cells looks clean (pixel uniformity inside each cell when s >= 2)
  if (hit.cell >= 2) {
    let nonUniform = 0;
    for (const sm of det.samples) {
      const px0 = hit.x + sm.cx * hit.cell;
      const py0 = hit.y + sm.cy * hit.cell;
      const c0 = pixelAt(img, px0, py0);
      const c1 = pixelAt(img, px0 + hit.cell - 1, py0 + hit.cell - 1);
      if (c0 && c1 && dist(c0, c1) > 4) nonUniform++;
    }
    if (nonUniform > 0) {
      console.log(`WARNING : ${nonUniform}/${det.samples.length} cells had differing corner pixels (>4 RGB) — possible sub-pixel shift or scaling!`);
    } else {
      console.log(`PixelFit: 100% uniform corners across all ${det.samples.length} stroke cells (exact physical pixel snap!).`);
    }
  }

  // Parse FAIN frame with the REAL companion/src/grid.js parseFrame()
  try {
    const payload = parseFrame(Buffer.from(det.bytes));
    if (P.isBeat(payload)) {
      const id = payload[2], idx = payload[3], count = payload[4];
      const chunkLen = payload.length - 5;
      console.log(`RESULT  : PASS (multi-beat frame: beat ${idx + 1}/${count}, id=${id}, chunk=${chunkLen} B, Adler-32 OK)`);
      return { ok: true, beat: { id, idx, count, chunkLen }, det, hit };
    }
    const text = payload.toString('utf8');
    console.log(`RESULT  : PASS (single FAIN frame, ${payload.length} B payload, Adler-32 OK)`);
    console.log(`Payload : ${text.length > 180 ? text.slice(0, 180) + '...' : text}`);
    return { ok: true, payload: text, det, hit };
  } catch (e) {
    console.log(`RESULT  : FAIL (${e.message})`);
    console.log(`Raw hex : ${hexBytes(det.bytes, 20)}  (expected magic "FAIN" = 46 41 49 4e)`);
    // Show the 10 worst-margin cells so sub-pixel drift or colour bleed jumps right out.
    const worst = [...det.samples].sort((a, b) => a.margin - b.margin).slice(0, 10);
    console.log('Worst 10 stroke cells by margin:');
    for (const w of worst) {
      const px = hit.x + w.cx * hit.cell + (hit.cell >> 1);
      const py = hit.y + w.cy * hit.cell + (hit.cell >> 1);
      console.log(`  slot ${w.slot} cell(${w.cx},${w.cy}) px(${px},${py}) rgb=${fmtRgb(w.rgb)} -> sw#${w.sym} dBest=${w.dBest.toFixed(1)} margin=${w.margin.toFixed(1)}`);
    }
    return { ok: false, stage: 'parseFrame', error: e.message, det, hit };
  }
}

// CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const args = process.argv.slice(2);
  if (args[0] === '--watch') {
    const dir = args[1] || defaultScreenshotsDir();
    console.log(`Watching ${dir} for new .tga / .png screenshots... (Ctrl+C to stop)`);
    const seen = new Set(fs.readdirSync(dir));
    setInterval(() => {
      for (const f of fs.readdirSync(dir)) {
        if (seen.has(f) || !/\.(tga|png)$/i.test(f)) continue;
        seen.add(f);
        const full = path.join(dir, f);
        // Wait briefly for WoW to finish flushing the TGA file to disk.
        setTimeout(() => {
          try { inspectScreenshot(full); } catch (e) { console.error(`Error reading ${f}:`, e.message); }
        }, 350);
      }
    }, 400);
  } else {
    const target = args[0] || findNewestShot(defaultScreenshotsDir());
    const res = inspectScreenshot(target);
    if (!res.ok) process.exit(1);
  }
}
