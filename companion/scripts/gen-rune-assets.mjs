// Generates the 256x64 32-bit RGBA TGA glyph atlas for RuneHalo.lua (#136).
// Contains all 12 Titan-forged glyphs from src/uplink/rune-halo.js in 20x20 padded slots
// (2-texel transparent gutter on every side -> zero bilinear bleed between tiles):
//   Row 0 (y =  2..17): 16x16 dilated outline masks (cells -1..14 x -1..14) -> BORDER outlines
//   Row 1 (y = 22..37): 14x14 stroke masks centered in 16x16 (1..14)       -> pre/gap/post ghosts
// Pure white RGB + alpha mask so SetVertexColor tints cleanly to any persona palette or dark ink.
//
//
// Also the strip of the five runes Bram's Uldaman Rune Circle carves into its stones (#118):
// 512x64, one 64x64 slot per rune, each a 14x14 glyph at 4 texels per cell.
//
// Run with: node companion/scripts/gen-rune-assets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TITAN_GLYPHS } from '../src/uplink/rune-halo.js';
import { encodeTga32 } from './gen-effort-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_FILE = path.join(ROOT, 'addon', 'ForeverAICompanion', 'assets', 'glyphs.tga');

const STRIP_FILE = path.join(ROOT, 'addon', 'ForeverAICompanion', 'assets', 'effort', 'uldaman_rune_circle_runes.tga');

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

// Builds the uncompressed 32-bit BGRA TGA buffer (top-left origin: descriptor 0x28).
export function buildGlyphAtlasTga() {
  const header = Buffer.alloc(18);
  header[2] = 2; // uncompressed true-color
  header.writeUInt16LE(ATLAS_W, 12);
  header.writeUInt16LE(ATLAS_H, 14);
  header[16] = 32; // 32-bit BGRA
  header[17] = 0x28; // 8 alpha bits, top-left origin

  // Pure white RGB everywhere with alpha = 0 so bilinear filtering never bleeds black fringes.
  const body = Buffer.alloc(ATLAS_W * ATLAS_H * 4);
  for (let i = 0; i < ATLAS_W * ATLAS_H; i++) {
    body[i * 4 + 0] = 255;
    body[i * 4 + 1] = 255;
    body[i * 4 + 2] = 255;
    body[i * 4 + 3] = 0;
  }

  const setAlpha = (x, y, a) => {
    body[(y * ATLAS_W + x) * 4 + 3] = a;
  };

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

  return Buffer.concat([header, body]);
}

export function buildRuneStripTga() {
  const CELL = 4, SLOT = STRIP_H, MARGIN = (SLOT - 14 * CELL) / 2;
  return encodeTga32(STRIP_W, STRIP_H, (u, v) => {
    const x = Math.floor(((u + 1) / 2) * STRIP_W), y = Math.floor(((v + 1) / 2) * STRIP_H);
    const glyph = TITAN_GLYPHS[EFFORT_GLYPHS[Math.floor(x / SLOT)]];
    const cx = Math.floor(((x % SLOT) - MARGIN) / CELL), cy = Math.floor((y - MARGIN) / CELL);
    return [255, 255, 255, glyph?.rows[cy]?.[cx] === '#' ? 1 : 0];
  });
}

export function generateRuneAssets(outFile = OUT_FILE) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const buf = buildGlyphAtlasTga();
  fs.writeFileSync(outFile, buf);
  return { file: outFile, bytes: buf.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { file, bytes } = generateRuneAssets();
  console.log(`wrote ${path.relative(ROOT, file)} (${bytes} bytes)`);
  fs.mkdirSync(path.dirname(STRIP_FILE), { recursive: true });
  fs.writeFileSync(STRIP_FILE, buildRuneStripTga());
  console.log(`wrote ${path.relative(ROOT, STRIP_FILE)}`);
}
