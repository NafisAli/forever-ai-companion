// Generates procedural 32-bit RGBA TGA textures for the in-game effort picker.
// Pure mathematical shapes — zero Blizzard art.
// Run with: node companion/scripts/gen-effort-assets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'addon', 'ForeverAICompanion', 'assets', 'effort');

const sm = (a, b, v) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const mix = (a, b, t) => a + (b - a) * t;
const white = (a) => [255, 255, 255, a];

// Uncompressed 32-bit BGRA TGA (top-left origin: descriptor 0x28 = 8-bit alpha + top-down).
export function encodeTga32(w, h, fn) {
  const header = Buffer.alloc(18);
  header[2] = 2; // uncompressed true-color
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header[16] = 32; // 32 bits per pixel (BGRA)
  header[17] = 0x28; // 8 alpha bits, top-left origin
  const body = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(((x + 0.5) / w) * 2 - 1, ((y + 0.5) / h) * 2 - 1);
      const o = (y * w + x) * 4;
      body[o] = Math.max(0, Math.min(255, Math.round(b)));
      body[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      body[o + 2] = Math.max(0, Math.min(255, Math.round(r)));
      body[o + 3] = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, a)) * 255)));
    }
  }
  return Buffer.concat([header, body]);
}

export const SHARED_ASSETS = {
  glow: {
    w: 128,
    h: 128,
    fn: (x, y) => {
      const r = Math.hypot(x, y);
      return white(r > 1 ? 0 : r < 0.42 ? mix(1, 0.46, r / 0.42) : mix(0.46, 0, (r - 0.42) / 0.58));
    },
  },
  dot: {
    w: 64,
    h: 64,
    fn: (x, y) => white(1 - sm(0.9, 0.99, Math.hypot(x, y))),
  },
};

export function generateSharedEffortAssets(outDir = OUT_DIR) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [name, spec] of Object.entries(SHARED_ASSETS)) {
    const file = path.join(outDir, `${name}.tga`);
    fs.writeFileSync(file, encodeTga32(spec.w, spec.h, spec.fn));
    written.push(file);
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = generateSharedEffortAssets();
  for (const f of files) {
    console.log(`wrote ${path.relative(ROOT, f)} (${fs.statSync(f).size} bytes)`);
  }
}
