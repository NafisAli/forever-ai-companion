// Generates procedural 32-bit RGBA TGA textures for the in-game effort picker.
// Pure mathematical shapes — zero Blizzard art.
// The shared pictures are here. A look's own pictures are one module per look,
// scripts/effort/<look id>.mjs, exporting `ASSETS`; this script finds them by itself.
// Run with: node companion/scripts/gen-effort-assets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOOK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'effort');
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

// Uncompressed 24-bit BGR TGA, stored bottom-up (descriptor 0), as tested in #142:
// for a large sheet that needs no transparency. `fn` as above; its alpha is left out.
export function encodeTga24(w, h, fn) {
  const header = Buffer.alloc(18);
  header[2] = 2;
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header[16] = 24;
  const body = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fn(((x + 0.5) / w) * 2 - 1, ((y + 0.5) / h) * 2 - 1);
      const o = ((h - 1 - y) * w + x) * 3;
      body[o] = Math.max(0, Math.min(255, Math.round(b)));
      body[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      body[o + 2] = Math.max(0, Math.min(255, Math.round(r)));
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

function writeAssets(assets, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  return Object.entries(assets).map(([name, spec]) => {
    const file = path.join(outDir, `${name}.tga`);
    fs.writeFileSync(file, (spec.bits === 24 ? encodeTga24 : encodeTga32)(spec.w, spec.h, spec.fn));
    return file;
  });
}

export function generateSharedEffortAssets(outDir = OUT_DIR) {
  return writeAssets(SHARED_ASSETS, outDir);
}

// Every look module's pictures, as { '<name>': { w, h, fn } }. Names start with the look id.
export async function lookAssets(dir = LOOK_DIR) {
  const all = {};
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    const look = path.basename(file, '.mjs');
    const { ASSETS } = await import(pathToFileURL(path.join(dir, file)));
    for (const [name, spec] of Object.entries(ASSETS)) {
      if (!name.startsWith(`${look}_`)) throw new Error(`${file}: ${name} does not start with "${look}_"`);
      all[name] = spec;
    }
  }
  return all;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const looks = await lookAssets();
  // A picture that takes long to make may bake ahead, on threads of its own.
  for (const spec of Object.values(looks)) await spec.prepare?.();
  const files = [...generateSharedEffortAssets(), ...writeAssets(looks, OUT_DIR)];
  for (const f of files) {
    console.log(`wrote ${path.relative(ROOT, f)} (${fs.statSync(f).size} bytes)`);
  }
}
