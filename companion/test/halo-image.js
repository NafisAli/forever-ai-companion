// Test helper: paints a Beat of any Uplink Style the way the addon's renderer would (dark
// 3x3 outlines under every read cell, then the cells), over bright snow, so tests
// can build REAL images of arbitrary requests (the golden vectors carry fixed
// texts). Geometry comes from the shared module; grid-halo.test.js proves these
// images decode through decodeGrid.
import { frameV1, splitBeats, beatLayout, buildBeatCells, runeKeyRgb, uplinkStyle, PALETTES, RUNE_DARK } from '../src/uplink/rune-halo.js';

const SNOW = [212, 220, 228];

export function paintBeat(frameBytes, h, { palette = 'cyan', cell = 2, margin = 20, fillSeed = 1 } = {}) {
  const pal = PALETTES[palette];
  const b = buildBeatCells(frameBytes, h, { fillSeed });
  const bb = uplinkStyle(h.style).bounds;
  const ox = (-bb.x0) * cell + margin;
  const oy = (-bb.y0) * cell + margin;
  const width = (bb.x1 - bb.x0) * cell + margin * 2;
  const height = (bb.y1 - bb.y0) * cell + margin * 2;
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) { data[i * 3] = SNOW[0]; data[i * 3 + 1] = SNOW[1]; data[i * 3 + 2] = SNOW[2]; }
  const fill = (cx, cy, rgb) => {
    for (let y = 0; y < cell; y++) {
      for (let x = 0; x < cell; x++) {
        const px = ox + cx * cell + x, py = oy + cy * cell + y;
        const i = (py * width + px) * 3;
        data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2];
      }
    }
  };
  const cells = [];
  for (const [c, r, v] of b.key) cells.push([c, r, runeKeyRgb(pal, v)]);
  for (const sl of b.slots) for (const [mx, my, sym] of sl.cells) cells.push([sl.x + mx, sl.y + my, pal.swatches[sym]]);
  for (const [c, r] of cells) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) fill(c + dx, r + dy, RUNE_DARK);
  for (const [c, r, rgb] of cells) fill(c, r, rgb);
  return { width, height, channels: 3, data };
}

// A request as one burst of painted Beats: [{ index, img }]. Uses forced-v1 frames,
// so a long question reliably needs several Beats. `burstId` is only on the wire
// for multi-Beat bursts. `background`: tagged as a tip or Ambient Sync. `corrupt`: every
// Beat reads fine, but the request they add up to fails its checksum.
export function paintRequest(req, { burstId = 0xa5c3, background = false, corrupt = false, depth, ...opts } = {}) {
  const single = frameV1(Buffer.from(JSON.stringify(req), 'utf8'));
  if (corrupt) single[single.length - 1] ^= 0xff;
  return splitBeats(single, burstId, { background, depth }).map((beat) => ({ index: beat.index, img: paintBeat(beat.frame, beat.h, opts) }));
}

export { beatLayout };
