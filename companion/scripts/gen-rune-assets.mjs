// Generates the pictures of the Rune Halo (`titan_halo`) for RuneHalo.lua (#136, #143), as
// uncompressed 32-bit TGA files in addon/ForeverAICompanion/assets/.
//
// glyphs.tga, 256x64, one texel per cell:
// all 12 Titan-forged glyphs from src/uplink/rune-halo.js in 20x20 padded slots
// (2-texel transparent gutter on every side -> zero bilinear bleed between tiles):
//   Row 0 (y =  2..17): 16x16 dilated outline masks (cells -1..14 x -1..14) -> BORDER outlines
//   Row 1 (y = 22..37): 14x14 stroke masks centered in 16x16 (1..14)       -> pre/gap/post ghosts
// and below them, at (2, 42), the 1-cell outline of the Compass Rose Capstone (columns -1..11),
// without the rectangle behind the belt: the addon draws that one itself, so a Beat stays
// readable without the picture.
//
// motes-inner.tga (128x128, 80 cells) and motes-outer.tga (256x256, 128 cells): the two wheels
// of motes around the Capstone. The addon turns them.
// rings.tga (256x256, 96 cells): the ring under each row of glyphs.
//
// Pure white RGB + alpha mask so SetVertexColor tints cleanly to any persona palette or dark ink.
//
// Also the strip of the five runes Bram's Uldaman Rune Circle carves into its stones (#118):
// 512x64, one 64x64 slot per rune, each a 14x14 glyph at 4 texels per cell.
//
// And everything baked from the shapes of the other Uplink Styles, scripts/uplink/<style id>.mjs:
// see style-assets.mjs (#144).
//
// Run with: node companion/scripts/gen-rune-assets.mjs            everything
//           node companion/scripts/gen-rune-assets.mjs azeroth    only that style
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TITAN_GLYPHS, buildCapstoneCells } from '../src/uplink/rune-halo.js';
import { encodeTga32 } from './gen-effort-assets.mjs';
import { styleIds, writeStyles } from './style-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'addon', 'ForeverAICompanion', 'assets');

// TITAN_GLYPHS behind the stones of levels 1-5: Earthen Crest, Vault Arch,
// Astral Diamond, Vault Anvil, Titan Sigil.
export const EFFORT_GLYPHS = [8, 0, 4, 2, 10];
export const STRIP_W = 512;
export const STRIP_H = 64;

export const ATLAS_W = 256;
export const ATLAS_H = 64;
export const SLOT_SIZE = 20;
export const PAD = 2;
export const TILE_SIZE = 16;
export const CONTOUR = { x: 2, y: 42 };

// An uncompressed 32-bit BGRA TGA (top-left origin: descriptor 0x28), white everywhere so
// bilinear filtering never bleeds dark fringes. `paint(setAlpha)` draws the alpha mask.
function whiteTga(w, h, paint) {
  const header = Buffer.alloc(18);
  header[2] = 2; // uncompressed true-color
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header[16] = 32; // 32-bit BGRA
  header[17] = 0x28; // 8 alpha bits, top-left origin
  const body = Buffer.alloc(w * h * 4, 255);
  for (let i = 3; i < body.length; i += 4) body[i] = 0;
  paint((x, y, a) => { body[(y * w + x) * 4 + 3] = a; });
  return Buffer.concat([header, body]);
}

export const buildGlyphAtlasTga = () => whiteTga(ATLAS_W, ATLAS_H, (setAlpha) => {
  for (let g = 0; g < TITAN_GLYPHS.length; g++) {
    const rows = TITAN_GLYPHS[g].rows;
    const ox = g * SLOT_SIZE + PAD;
    const outlineY = PAD;
    const ghostY = SLOT_SIZE + PAD;

    for (let cy = 0; cy < 14; cy++) {
      for (let cx = 0; cx < 14; cx++) {
        if (rows[cy][cx] !== '#') continue;
        // Row 1: crisp 14x14 stroke cell at (cx + 1, cy + 1) inside the 16x16 box.
        setAlpha(ox + cx + 1, ghostY + cy + 1, 255);
        // Row 0: 3x3 dilated outline around (cx + 1, cy + 1) covering [0..15]x[0..15].
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            setAlpha(ox + cx + 1 + dx, outlineY + cy + 1 + dy, 255);
          }
        }
      }
    }
  }

  const rose = buildCapstoneCells({ style: 'titan_halo', depth: 8, phase: 0, seed: 0 });
  const top = Math.min(...rose.map(([, r]) => r));
  for (const [c, r] of rose) {
    for (let y = r - 1; y <= r + 1; y++) {
      if (y >= -1 && y <= 3) continue; // behind the belt
      for (let x = c - 1; x <= c + 1; x++) setAlpha(CONTOUR.x + x + 1, CONTOUR.y + y - top + 1, 255);
    }
  }
});

const SAMPLES = 4; // per texel and axis

// A square picture of `size` texels showing `cells` cells, smoothed. `alphaAt(x, y)` is seen
// from its centre, in cells.
const smoothTga = (size, cells, alphaAt) => whiteTga(size, size, (setAlpha) => {
  for (let ty = 0; ty < size; ty++) {
    for (let tx = 0; tx < size; tx++) {
      let sum = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          sum += alphaAt(((tx + (sx + 0.5) / SAMPLES) / size - 0.5) * cells, ((ty + (sy + 0.5) / SAMPLES) / size - 0.5) * cells);
        }
      }
      setAlpha(tx, ty, Math.round((sum / SAMPLES ** 2) * 255));
    }
  }
});

// A wheel of `count` motes at radius `orbit` with strength `weight`: a soft glow with a small
// brighter heart each.
const WHEELS = {
  'motes-inner': { size: 128, cells: 80, count: 6, orbit: 33.5, weight: 0.72 },
  'motes-outer': { size: 256, cells: 128, count: 8, orbit: 53, weight: 0.58 },
};

export function buildWheelTga(name) {
  const { size, cells, count, orbit, weight } = WHEELS[name];
  const motes = Array.from({ length: count }, (_, i) => [Math.cos((i / count) * 2 * Math.PI) * orbit, Math.sin((i / count) * 2 * Math.PI) * orbit]);
  const strength = weight * 0.85;
  return smoothTga(size, cells, (x, y) => {
    let a = 0;
    for (const [mx, my] of motes) {
      const d = Math.hypot(x - mx, y - my);
      if (d >= 5) continue;
      const u = d / 5;
      a += strength * (d < 0.56 ? 1.25 : 0.72 * (u < 0.42 ? 1 - (0.54 * u) / 0.42 : (0.46 * (1 - u)) / 0.58));
    }
    return Math.min(1, a);
  });
}

// 0.55 cells wide, on the radii the two rows of glyphs stand on.
export const buildRingsTga = () => smoothTga(256, 96, (x, y) => ([23, 44].some((r) => Math.abs(Math.hypot(x, y) - r) <= 0.275) ? 1 : 0));

export function buildRuneStripTga() {
  const CELL = 4, SLOT = STRIP_H, MARGIN = (SLOT - 14 * CELL) / 2;
  return encodeTga32(STRIP_W, STRIP_H, (u, v) => {
    const x = Math.floor(((u + 1) / 2) * STRIP_W), y = Math.floor(((v + 1) / 2) * STRIP_H);
    const glyph = TITAN_GLYPHS[EFFORT_GLYPHS[Math.floor(x / SLOT)]];
    const cx = Math.floor(((x % SLOT) - MARGIN) / CELL), cy = Math.floor((y - MARGIN) / CELL);
    return [255, 255, 255, glyph?.rows[cy]?.[cx] === '#' ? 1 : 0];
  });
}

export const RUNE_ASSETS = {
  'glyphs.tga': buildGlyphAtlasTga,
  'motes-inner.tga': () => buildWheelTga('motes-inner'),
  'motes-outer.tga': () => buildWheelTga('motes-outer'),
  'rings.tga': buildRingsTga,
  'effort/uldaman_rune_circle_runes.tga': buildRuneStripTga,
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const only = process.argv.slice(2);
  const files = only.length ? [] : Object.entries(RUNE_ASSETS).map(([name, build]) => {
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, build());
    return file;
  });
  files.push(...await writeStyles(only.length ? only : styleIds()));
  for (const f of files) console.log(`wrote ${path.relative(ROOT, f)} (${fs.statSync(f).size} bytes)`);
}
