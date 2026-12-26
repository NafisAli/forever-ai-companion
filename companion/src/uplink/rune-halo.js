// Visual Uplink: the companion's single source of Uplink Style geometry and decoding
// (Track 8, #43, #143; wire contract in test/fixtures/rune-halo/README.md, ADR-0015,
// ADR-0017 and ADR-0023).
//
// A Beat is a set of data cells around a Capstone. The Capstone's belt (rows 0..2) is the
// same in every Uplink Style: the locator ruler, the colour swatches and the nine digits
// that identify the Beat. Around the belt each style draws its own silhouette, which
// carries the other 17 header digits. The frame bytes live ONLY in the style's data cells,
// at 2 (4c) or 3 (8c) bits per cell. Everything else (glow, world pixels) is never read.
//
// `titan_halo`, the Rune Halo, is a Twin Halo of 16 Titan glyphs. Frames cast before the
// style header existed still decode (the "old header" below).
//
// Ported 1:1 from the live-verified prototype (origin/prototype/visual-uplink,
// uplink-proto.js), keeping only the production layout. The integer maths
// (COS64/SIN64 tables, Math.round, slot order, glyph (seed + 5i) % 12,
// locate/refine/markerAt thresholds) is intentionally unchanged: the
// addon's Lua renderer and the C++ capture helper must land on the same cells.
//
// Pure: no I/O. Image arguments are { width, height, channels, data } with
// 8-bit, top-down rows (see decodeTGA/decodePNG in ./image.js).
import { adler32 } from '../downlink/codec.js';
import { FRAME_MAGIC } from '../identity.js';
import * as styles from './styles/index.js';

// ------------------------------------------------------------------ constants

export const RUNE_G = 14; // glyph box, in cells
export const KEY_CORE_W = 11; // Capstone width, in cells
export const RUNE_DARK = Object.freeze([8, 9, 11]); // `D` cells
export const BEAT_HEADER = 6; // 0x1E tag idHi idLo index count
const BEAT_TAG = 0x42; // 'B'
const BEAT_TAG_BACKGROUND = 0x62; // 'b': cast in the background (a tip, Ambient Sync), which the addon may cut short on purpose
export const V1_OVERHEAD = 12; // FAIN v1: magic(4) ver(1) len(3) adler32(4)

// The Twin Halo. Per Beat only `phase` and `seed` change.
export const HALO_LAYOUT = Object.freeze({ N: 16, step: 10, R: 44, cx: 5, cy: 4 });

// Playback envelope (contract section 3).
export const TIMINGS = Object.freeze({ preMs: 220, holdMs: 260, holdMinFrames: 4, gapMs: 100, postMs: 280 });

// One Visual Uplink palette per Persona (ADR-0023). Slots 0..3 are the 4c symbols
// and the Capstone swatches, 4..7 complete 8c, and slot 3 is the ruler `W`.
// `glow` tints the ornament layer (not read by the decoder). Kept in lockstep
// with transport/RuneHalo.lua.
export const PALETTES = Object.freeze({
  cyan: Object.freeze({ id: 'cyan', glow: [72, 224, 248], swatches: [
    [0, 118, 148], [0, 206, 224], [96, 238, 255], [224, 250, 255],
    [0, 192, 148], [0, 128, 224], [80, 184, 160], [68, 164, 236],
  ] }),
  crimson: Object.freeze({ id: 'crimson', glow: [248, 76, 62], swatches: [
    [216, 14, 24], [255, 108, 104], [255, 178, 174], [255, 238, 236],
    [184, 10, 84], [252, 66, 12], [242, 48, 130], [172, 74, 52],
  ] }),
  gold: Object.freeze({ id: 'gold', glow: [248, 188, 58], swatches: [
    [172, 108, 14], [248, 176, 18], [255, 220, 118], [255, 248, 214],
    [134, 118, 66], [234, 114, 38], [248, 242, 34], [206, 174, 118],
  ] }),
  emerald: Object.freeze({ id: 'emerald', glow: [72, 224, 144], swatches: [
    [16, 150, 84], [36, 224, 148], [144, 248, 200], [226, 255, 242],
    [76, 128, 102], [20, 222, 74], [26, 248, 212], [142, 186, 162],
  ] }),
  sapphire: Object.freeze({ id: 'sapphire', glow: [82, 168, 255], swatches: [
    [14, 58, 178], [24, 162, 255], [138, 204, 255], [234, 244, 255],
    [66, 84, 112], [80, 82, 255], [84, 144, 198], [162, 178, 204],
  ] }),
  forge: Object.freeze({ id: 'forge', glow: [255, 112, 28], swatches: [
    [181, 58, 4], [255, 120, 4], [255, 178, 112], [255, 239, 222],
    [122, 72, 49], [233, 71, 46], [215, 136, 70], [175, 147, 124],
  ] }),
  amethyst: Object.freeze({ id: 'amethyst', glow: [168, 72, 255], swatches: [
    [112, 32, 196], [211, 67, 255], [213, 159, 255], [248, 244, 255],
    [93, 55, 134], [187, 22, 210], [137, 91, 244], [164, 134, 197],
  ] }),
  beadwork: Object.freeze({ id: 'beadwork', glow: [240, 214, 172], swatches: [
    [21, 154, 163], [220, 91, 83], [225, 204, 90], [248, 246, 236],
    [111, 54, 88], [89, 215, 200], [208, 156, 31], [186, 170, 160],
  ] }),
});

// The old header: its 26 base-4 digit cells, in header order. Still read, never drawn.
export const CAPSTONE_HDR = Object.freeze([
  [1, 2], [9, 2],
  [0, 3], [1, 3], [5, 3], [9, 3], [10, 3],
  [0, 4], [1, 4], [4, 4], [5, 4], [6, 4], [9, 4], [10, 4],
  [0, 5], [1, 5], [5, 5], [9, 5], [10, 5],
  [1, 6], [2, 6], [8, 6], [9, 6],
  [2, 7], [5, 7], [8, 7],
]);

// Integer trig so every implementation (JS, Lua, C++) lands on the same cells.
export const COS64 = Object.freeze(Array.from({ length: 64 }, (_, a) => Math.round(1024 * Math.cos((2 * Math.PI * a) / 64))));
export const SIN64 = Object.freeze(Array.from({ length: 64 }, (_, a) => Math.round(1024 * Math.sin((2 * Math.PI * a) / 64))));

// ----------------------------------------------------------------- glyph set

const bitmapMask = (rows) => {
  const cells = [];
  for (let cy = 0; cy < RUNE_G; cy++) for (let cx = 0; cx < RUNE_G; cx++) {
    if (rows[cy][cx] === '#') cells.push([cx, cy]);
  }
  return cells;
};

// Lore-native Titan-forged 14x14 glyphs (Uldaman discs / Ironforge vault feel).
export const TITAN_GLYPHS = [
  { name: 'Vault Arch', rows: [
    '...########...',
    '..##########..',
    '.####....####.',
    '###........###',
    '##....##....##',
    '##...####...##',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '##..........##',
    '##..........##',
    '####......####',
    '####......####',
    '..............',
  ] },
  { name: 'Norgannon Disc', rows: [
    '....######....',
    '..##########..',
    '.###..##..###.',
    '###...##...###',
    '##....##....##',
    '##....##....##',
    '##..######..##',
    '##..######..##',
    '##....##....##',
    '##....##....##',
    '###...##...###',
    '.###..##..###.',
    '..##########..',
    '....######....',
  ] },
  { name: 'Vault Anvil', rows: [
    '##############',
    '##############',
    '..###....###..',
    '...###..###...',
    '....######....',
    '....##..##....',
    '....##..##....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###......###.',
    '##############',
    '##############',
    '..............',
  ] },
  { name: 'Waygate Pillars', rows: [
    '.###......###.',
    '.###......###.',
    '.############.',
    '.############.',
    '.###......###.',
    '.###..##..###.',
    '.###..##..###.',
    '.###..##..###.',
    '.###......###.',
    '.############.',
    '.############.',
    '.###......###.',
    '.###......###.',
    '..............',
  ] },
  { name: 'Astral Diamond', rows: [
    '......##......',
    '.....####.....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###..##..###.',
    '###..####..###',
    '###..####..###',
    '.###..##..###.',
    '..###....###..',
    '...###..###...',
    '....######....',
    '.....####.....',
    '......##......',
  ] },
  { name: 'Console Meander', rows: [
    '############..',
    '############..',
    '..........##..',
    '..........##..',
    '..######..##..',
    '..######..##..',
    '..##..##..##..',
    '..##..##..##..',
    '..##......##..',
    '..##......##..',
    '..##########..',
    '..##########..',
    '..............',
    '..............',
  ] },
  { name: 'Keeper Lens', rows: [
    '..............',
    '....######....',
    '..##########..',
    '.###......###.',
    '###...##...###',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '##....##....##',
    '###...##...###',
    '.###......###.',
    '..##########..',
    '....######....',
    '..............',
  ] },
  { name: 'Keeper Trident', rows: [
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.###..##..###.',
    '..###.##.###..',
    '...########...',
    '....######....',
    '......##......',
    '......##......',
    '......##......',
    '..##########..',
    '..##########..',
    '..............',
  ] },
  { name: 'Earthen Crest', rows: [
    '.....####.....',
    '....######....',
    '...###..###...',
    '..###....###..',
    '.###......###.',
    '###...##...###',
    '##...####...##',
    '....######....',
    '......##......',
    '......##......',
    '.############.',
    '.############.',
    '..............',
    '..............',
  ] },
  { name: 'Bastion Shield', rows: [
    '.############.',
    '.############.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '.##...##...##.',
    '..##..##..##..',
    '..###.##.###..',
    '...########...',
    '....######....',
    '.....####.....',
    '......##......',
    '..............',
  ] },
  { name: 'Titan Sigil', rows: [
    '####......####',
    '####......####',
    '..###....###..',
    '..###.##.###..',
    '..###.##.###..',
    '....######....',
    '....##..##....',
    '....######....',
    '..###.##.###..',
    '..###.##.###..',
    '..###....###..',
    '.####....####.',
    '.####....####.',
    '..............',
  ] },
  { name: 'Obelisk Cross', rows: [
    '####......####',
    '####......####',
    '##.##....##.##',
    '...###..###...',
    '....######....',
    '.....####.....',
    '.....####.....',
    '....######....',
    '...###..###...',
    '##.##....##.##',
    '####......####',
    '####......####',
    '..............',
    '..............',
  ] },
];

// Stroke cells of each glyph in raster order: [[cx, cy], ...].
export const TITAN_MASKS = TITAN_GLYPHS.map((g) => bitmapMask(g.rows));

// ------------------------------------------------------------------ geometry

export const runeGlyph = (seed, i) => (seed + i * 5) % 12;

// The 16 glyph slots of a Twin Halo (step 10): inner ring first (counter-
// rotating), then the outer ring. x/y are the glyph's top-left cell relative to
// the Capstone origin; `angle` is the 0..63 ring position; ring 0 = inner; `mask`
// = the stroke cells that carry data, in read order.
export function runeCells(h) {
  if (h.step !== 10) throw new RangeError(`Rune Halo supports only step 10 (Twin Halo), got ${h.step}`);
  const halfG = RUNE_G / 2;
  const N = h.N;
  const out = [];
  const slot = (i, r, a, ring) => {
    const glyph = runeGlyph(h.seed, i);
    out.push({ x: h.cx + Math.round((r * COS64[a]) / 1024) - halfG, y: h.cy + Math.round((r * SIN64[a]) / 1024) - halfG, glyph, angle: a, ring, mask: TITAN_MASKS[glyph] });
  };
  const nIn = Math.max(4, Math.floor((N * 2) / 5));
  const nOut = N - nIn;
  const rIn = Math.max(16, Math.floor((h.R * 53) / 100));
  const phIn = (64 - (h.phase % 64)) % 64;
  for (let i = 0; i < nIn; i++) slot(i, rIn, (phIn + Math.floor((i * 64 + Math.floor(nIn / 2)) / nIn)) % 64, 0);
  for (let j = 0; j < nOut; j++) slot(nIn + j, h.R, (h.phase + Math.floor((j * 64 + Math.floor(nOut / 2)) / nOut)) % 64, 1);
  return out;
}

// ------------------------------------------------------------- Uplink Styles

// Each Uplink Style has a permanent `wireId` (0..63, never reused) and a revision (0..3):
// change what a Beat's cells mean and the revision must change too.
//   bounds    the box that holds every Beat's data cells, in cells from the Capstone origin
//             (x1/y1 exclusive); one box for all Beats, so the Capstone stays put in a cast
//   capstone  the silhouette above (last row = row -1) and below (first row = row 3) the
//             belt, 11 columns wide: `#` carries a header digit (exactly 17 of them, read top
//             to bottom, left to right), 0..3 is a fixed swatch, `.` is empty
// The data cells, in read order, come in one of two forms:
//   slots     (phase, seed) -> [{ x, y, mask }]: groups of data cells (x + mx, y + my)
//   cells     for a style of a few fixed poses (#144): { all, poses: [text, ...] }, generated by
//             scripts/style-assets.mjs together with `bounds`. A pose is the cells of `all`,
//             which every pose has, then its own. `pose`, optional, turns the phase into the
//             pose 0..n-1; without it each Beat is the next pose.
// Kept in lockstep with RuneHalo:RegisterStyle in transport/RuneHalo.lua. The Rune Halo is
// here; the others are one file each in styles/.
export const UPLINK_STYLES = [];

// Cells as text: `y:x+n,x+n` = in row y, n cells from x on, and so on.
const readCells = (text) => (text.match(/\S+/g) ?? []).flatMap((word) => {
  const [y, runs] = word.split(':');
  return runs.split(',').flatMap((run) => {
    const [x, n] = run.split('+').map(Number);
    return Array.from({ length: n }, (_, i) => [x + i, Number(y)]);
  });
});

// A fixed pose is one slot. Each is read once, the first time it is needed.
function poseSlots(def) {
  const read = [];
  return (phase) => {
    const { all, poses } = def.cells;
    const p = def.pose ? def.pose(phase) : phase % poses.length;
    return read[p] ??= [{ x: 0, y: 0, mask: [...readCells(all), ...readCells(poses[p])] }];
  };
}

const smallInt = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;

// Adds a style; the tests add theirs with it too.
export function registerUplinkStyle(def) {
  const { id, wireId, rev, capstone } = def;
  if (!smallInt(wireId, 63) || !smallInt(rev, 3)) throw new RangeError(`${id}: wireId is 0..63 and rev 0..3`);
  if (UPLINK_STYLES.some((s) => s.id === id || s.wireId === wireId)) throw new RangeError(`${id}: id or wireId ${wireId} is taken`);
  const digits = [...capstone.above, ...capstone.below].join('').split('#').length - 1;
  if (digits !== 17) throw new RangeError(`${id}: the silhouette carries ${digits} header digits, not 17`);
  UPLINK_STYLES.push(Object.freeze({ ...def, slots: def.slots ?? poseSlots(def) }));
}

registerUplinkStyle({
  id: 'titan_halo',
  wireId: 0,
  rev: 0,
  bounds: { x0: -46, y0: -47, x1: 56, y1: 55 },
  // Compass Rose
  capstone: {
    above: [
      '.....#.....',
      '.....#.....',
      '....###....',
      '...##.##...',
      '..##.#.##..',
    ],
    below: [
      '..##.#.11..',
      '...22.22...',
      '....222....',
      '.....2.....',
      '.....2.....',
    ],
  },
  // The ring turns three steps per Beat.
  slots: (phase, seed) => runeCells({ ...HALO_LAYOUT, phase: (2 + 3 * phase) % 64, seed }),
});
for (const def of Object.values(styles)) registerUplinkStyle(def);

// The style with that text id or wireId, or null.
export const uplinkStyle = (key) => UPLINK_STYLES.find((s) => s.id === key || s.wireId === key) ?? null;

const bitsOf = (depth) => (depth === 8 ? 3 : 2);

// Beat j of a cast in `style` (text id) at `depth` colours (4 or 8). `phase` counts Beats:
// a style that wants bigger steps derives them itself.
export const beatLayout = (j, { style = 'titan_halo', depth = 8 } = {}) => ({ style, depth, phase: j % 64, seed: (11 + 7 * j) % 64 });

// The data cells of a Beat, grouped in slots (see UPLINK_STYLES).
export const beatCells = (h) => uplinkStyle(h.style).slots(h.phase, h.seed);

// Whole frame bytes Beat j carries.
export const capacityBytes = (j, format) => {
  const h = beatLayout(j, format);
  return Math.floor((beatCells(h).reduce((n, sl) => n + sl.mask.length, 0) * bitsOf(h.depth)) / 8);
};

// ------------------------------------------------------------------- drawing

const digits4 = (n, k) => Array.from({ length: k }, (_, i) => Math.floor(n / 4 ** (k - 1 - i)) % 4);
const lumOf = (c) => (c[0] + c[1] + c[2]) / 3;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const nearest = (cal, rgb) => { let b = 0; for (let l = 1; l < cal.length; l++) if (dist(rgb, cal[l]) < dist(rgb, cal[b])) b = l; return b; };

// The ruler's `W`: the palette's brightest swatch.
export const runeWhite = (pal) => pal.swatches.reduce((a, c) => (lumOf(c) > lumOf(a) ? c : a));
// RGB of a key-cell value ('W' | 'D' | swatch index).
export const runeKeyRgb = (pal, v) => (v === 'W' ? runeWhite(pal) : v === 'D' ? RUNE_DARK : pal.swatches[v]);

// The 26 header digits, all MSB-first base 4: depth code (1 = 4c, 2 = 8c), 3 = this header,
// wireId(3), revision(1), phase(3), seed(3), paramA(4), paramB(4), six reserved zeroes.
// No style uses paramA or paramB yet.
const STYLE_HEADER = 3;
const packHeader = (h) => {
  const { wireId, rev } = uplinkStyle(h.style);
  return [h.depth === 8 ? 2 : 1, STYLE_HEADER, ...digits4(wireId, 3), rev, ...digits4(h.phase, 3), ...digits4(h.seed, 3), ...Array(14).fill(0)];
};
// Which header digit sits in each belt cell (1..9, 2), and in each `#` of the silhouette.
const BELT_ORDER = [0, 2, 3, 4, 6, 7, 8, 9, 1];
const SILHOUETTE_ORDER = [5, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25];

// A silhouette's cells in reading order: [col, row, '#' | '0'..'3'].
const silhouetteCells = ({ above, below }) => [[above, -above.length], [below, 3]].flatMap(([rows, top]) => (
  rows.flatMap((row, i) => [...row].flatMap((v, c) => (v === '.' ? [] : [[c, top + i, v]])))
));

// Capstone cells as [col, row, v] (v = 'W' | 'D' | swatch index), origin = the belt's top-left.
export function buildCapstoneCells(h) {
  const key = [];
  for (let c = 0; c < KEY_CORE_W; c++) key.push([c, 0, c % 2 === 0 ? 'W' : 'D']);
  key.push([0, 1, 'D'], [0, 2, 'W']);
  for (let c = 1; c <= 8; c++) key.push([c, 1, (c - 1) % h.depth]);
  key.push([9, 1, 2], [10, 1, 3], [10, 2, 1]); // Capstone signature
  const d = packHeader(h);
  BELT_ORDER.forEach((k, i) => key.push([i + 1, 2, d[k]]));
  let n = 0;
  for (const [c, r, v] of silhouetteCells(uplinkStyle(h.style).capstone)) key.push([c, r, v === '#' ? d[SILHOUETTE_ORDER[n++]] : Number(v)]);
  return key;
}

// One Beat: Capstone cells + per-slot data symbols (indexes into pal.swatches).
// Frame bits go MSB-first, 2 or 3 per data cell, slot by slot, in mask order; a symbol cut
// short by the end of the frame is padded with zero bits. Cells past the frame get
// deterministic xorshift filler (not part of the contract: decoders ignore it). Returns
// { key, slots: [{ ...slot, cells: [[mx, my, sym]] }], bitsUsed }.
export function buildBeatCells(frameBytes, h, { fillSeed = 1 } = {}) {
  const bits = bitsOf(h.depth);
  let rnd = fillSeed >>> 0 || 1;
  const filler = () => { rnd ^= rnd << 13; rnd ^= rnd >>> 17; rnd ^= rnd << 5; return (rnd >>> 0) % (1 << bits); };
  const totalBits = frameBytes.length * 8;
  let k = 0;
  const nextSym = () => {
    if (k >= totalBits) { k += bits; return filler(); }
    let v = 0;
    for (let i = 0; i < bits; i++, k++) v = (v << 1) | (k < totalBits ? (frameBytes[k >> 3] >> (7 - (k & 7))) & 1 : 0);
    return v;
  };
  const slots = beatCells(h).map(({ mask, ...sl }) => ({ ...sl, cells: mask.map(([mx, my]) => [mx, my, nextSym()]) }));
  return { key: buildCapstoneCells(h), slots, bitsUsed: totalBits };
}

// -------------------------------------------------------------------- framing

const be = (n, k) => { const out = Buffer.alloc(k); for (let i = k - 1; i >= 0; i--) { out[i] = n % 256; n = Math.floor(n / 256); } return out; };

// Forced-v1 FAIN frame: FAIN | 1 | len(3) | payload | adler32(4).
export function frameV1(payload) {
  const p = Buffer.from(payload);
  return Buffer.concat([Buffer.from(FRAME_MAGIC, 'latin1'), Buffer.from([1]), be(p.length, 3), p, be(adler32(p), 4)]);
}

// Splits one single frame into Beats (contract section 1). One Beat when it fits
// in capacityBytes(0): the frame itself, no header. Otherwise forced-v1 FAIN
// frames of `0x1E tag idHi idLo j count chunk`, chunk = the capacity of Beat j - 12 - 6.
// Returns [{ index, h, frame }]. burstId is a u16 in 1..65535 and `background` picks
// the tag (both multi-Beat only). `style` and `depth` as in beatLayout.
export function splitBeats(singleFrame, burstId, { background = false, ...format } = {}) {
  if (capacityBytes(0, format) >= singleFrame.length) return [{ index: 0, h: beatLayout(0, format), frame: singleFrame }];
  if (!Number.isInteger(burstId) || burstId < 1 || burstId > 65535) throw new RangeError('burstId must be 1..65535');
  const chunks = [];
  for (let off = 0, j = 0; off < singleFrame.length; j++) {
    const per = capacityBytes(j, format) - V1_OVERHEAD - BEAT_HEADER;
    if (per < 8) throw new Error('halo too small for a Beat');
    chunks.push(singleFrame.subarray(off, off + per)); off += per;
    if (j > 254) throw new Error('too many Beats');
  }
  const count = chunks.length;
  const tag = background ? BEAT_TAG_BACKGROUND : BEAT_TAG;
  return chunks.map((chunk, j) => ({
    index: j,
    h: beatLayout(j, format),
    frame: frameV1(Buffer.concat([Buffer.from([0x1e, tag, burstId >> 8, burstId & 255, j, count]), chunk])),
  }));
}

// Parses a Beat payload (what parseFrame returns): { burstId, index, count, background, chunk },
// or null when it is not a well-formed Beat header.
export function parseBeat(payload) {
  if (payload.length < BEAT_HEADER || payload[0] !== 0x1e) return null;
  const background = payload[1] === BEAT_TAG_BACKGROUND;
  if (!background && payload[1] !== BEAT_TAG) return null;
  const burstId = (payload[2] << 8) | payload[3];
  const index = payload[4];
  const count = payload[5];
  if (burstId < 1 || count < 1 || index >= count) return null;
  return { burstId, index, count, background, chunk: Buffer.from(payload.subarray(BEAT_HEADER)) };
}

// -------------------------------------------------------------------- locator
// Coarse pass: every `stride`-th row, look for >= 8 evenly spaced luminance
// flips (only ruler row 0 has them). Fine pass: snap to the exact corner and
// verify the marker (tinted rulers OK) and the Capstone signature, so a legacy strip or
// another ruler-like pattern is skipped and the scan goes on. Returns { x, y, cell } (the
// Capstone's top-left pixel and cell size in pixels) or null. `roi` = { x, y, w, h }.

export function locate(img, { stride = 2, roi = null } = {}) {
  const { width: w, height: h, channels: ch, data } = img;
  const x0r = roi ? roi.x : 0;
  const y0r = roi ? roi.y : 0;
  const x1r = roi ? Math.min(w, roi.x + roi.w) : w;
  const y1r = roi ? Math.min(h, roi.y + roi.h) : h;
  const lum = (x, y) => { const i = (y * w + x) * ch; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
  for (let y = y0r; y < y1r; y += stride) {
    let runStart = -1, last = -1, spacing = 0, flips = 0;
    let prev = lum(x0r, y);
    for (let x = x0r + 1; x < x1r; x++) {
      const v = lum(x, y);
      const jump = Math.abs(v - prev) >= 24;
      prev = v;
      if (!jump) continue;
      if (last >= 0) {
        const gap = x - last;
        if (gap >= 2 && gap <= 8 && (flips === 0 || Math.abs(gap - spacing) <= 1)) {
          if (flips === 0) { spacing = gap; runStart = last; }
          flips++;
          if (flips >= 8) {
            let hit = null;
            for (const cs of [spacing, spacing - 1, spacing + 1]) {
              if (cs >= 2 && !hit) hit = refine(img, lum, runStart, x, y, cs);
            }
            if (hit) return hit;
            flips = 0;
          }
        } else {
          flips = 0;
        }
      }
      last = x;
    }
  }
  return null;
}

function refine(img, lum, runStart, runEnd, y, s) {
  const { width: w } = img;
  // The run's boundaries are s apart; white cell 0 starts at one of them
  // (the first may be the housing edge just left of the grid).
  for (let x0 = Math.max(0, runStart - 2 * s); x0 <= runEnd; x0 += s) {
    let x = Math.min(w - 1, x0 + 1);
    const ref = lum(x, y);
    if (ref < 50) continue;
    while (x > 0 && Math.abs(lum(x - 1, y) - ref) < 10) x--;
    let yy = y;
    while (yy > 0 && Math.abs(lum(x + 1, yy - 1) - ref) < 10) yy--;
    if (markerAt(img, lum, x, yy, s) && isCapstone(img, x, yy, s)) return { x, y: yy, cell: s };
  }
  return null;
}

function markerAt(img, lum, x0, y0, s) {
  const { width: w, height: h } = img;
  if (x0 + 9 * s >= w || y0 + 3 * s > h) return false;
  const c = (cx, cy) => lum(x0 + cx * s + (s >> 1), y0 + cy * s + (s >> 1));
  const white = c(0, 0);
  if (white < 50) return false;
  for (let i = 0; i < 8; i++) {
    const v = c(i, 0);
    if (i % 2 === 0 ? Math.abs(v - white) > white / 4 : v > white / 4) return false;
  }
  for (let r = 1; r < 3; r++) {
    const v = c(0, r);
    if (r % 2 === 0 ? Math.abs(v - white) > white / 4 : v > white / 4) return false;
  }
  // Calibration c1..c4 must be four clearly distinct colours.
  const rgbAt = (cx, cy) => {
    const i = ((y0 + cy * s + (s >> 1)) * w + x0 + cx * s + (s >> 1)) * img.channels;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };
  const cal = [1, 2, 3, 4].map((k) => rgbAt(k, 1));
  for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) if (dist(cal[a], cal[b]) < white / 6) return false;
  // The pixel left of / above the corner must not continue the white cell.
  if (x0 > 0 && Math.abs(lum(x0 - 1, y0 + 1) - white) < 10) return false;
  if (y0 > 0 && Math.abs(lum(x0 + 1, y0 - 1) - white) < 10) return false;
  return true;
}

// -------------------------------------------------------------------- decoder

// A Capstone was found but the halo could not be read (off-image, bad header).
export class RuneHaloReadError extends Error {
  constructor(message) { super(message); this.name = 'RuneHaloReadError'; }
}

// Samples the centre pixel of cell (cx, cy); throws RuneHaloReadError off-image.
function cellReader(img, x0, y0, s) {
  const { width: w, height: h, channels: ch, data } = img;
  return (cx, cy) => {
    const px = x0 + cx * s + (s >> 1), py = y0 + cy * s + (s >> 1);
    if (px < 0 || py < 0 || px >= w || py >= h) throw new RuneHaloReadError('rune off-image');
    const i = (py * w + px) * ch;
    return [data[i], data[i + 1], data[i + 2]];
  };
}

// True when the marker at (x0, y0) is a Capstone: signature cells (9,1) = 2,
// (10,1) = 3, (10,2) = 1, each quantized to the nearest calibration swatch (1..4, 1).
export function isCapstone(img, x0, y0, s) {
  try {
    const at = cellReader(img, x0, y0, s);
    const cal = [1, 2, 3, 4].map((c) => at(c, 1));
    return nearest(cal, at(9, 1)) === 2 && nearest(cal, at(10, 1)) === 3 && nearest(cal, at(10, 2)) === 1;
  } catch { return false; }
}

// The nine header digits of the Capstone belt: all the signature needs once (9, 2) is 3.
const BELT_DIGITS = Array.from({ length: 9 }, (_, i) => [i + 1, 2]);

// FNV-1a 32-bit over the header digits that identify a Beat: the nine belt cells
// (1..9, 2) when (9, 2) is 3 (the Uplink Style header, whatever the style draws around
// the belt), else the 26 CAPSTONE_HDR cells, in CAPSTONE_HDR order. Each cell
// is quantized to 0..3 against the calibration swatches (1..4, 1) and hashed as
// ONE byte (the digit): h = 2166136261; per digit: h ^= digit; h = (h * 16777619) >>> 0.
// The capture helper's StripTracker computes the same value (contract section 4);
// it changes every Beat because the header carries phase and seed. Throws
// RuneHaloReadError when the header lies off-image.
export function capstoneSignature(img, x0, y0, s) {
  const at = cellReader(img, x0, y0, s);
  const cal = [1, 2, 3, 4].map((c) => at(c, 1));
  let hash = 2166136261;
  for (const [c, r] of nearest(cal, at(9, 2)) === STYLE_HEADER ? BELT_DIGITS : CAPSTONE_HDR) {
    hash ^= nearest(cal, at(c, r));
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

const number4 = (digits) => digits.reduce((n, d) => n * 4 + d, 0);

// The style header: { header, slots, bits }. An unknown style, revision or depth is an
// error, never a guess.
function readStyleHeader(digitAt) {
  const d = [];
  BELT_ORDER.forEach((k, i) => { d[k] = digitAt(i + 1, 2); });
  if (d[0] !== 1 && d[0] !== 2) throw new RuneHaloReadError(`unsupported colour depth code ${d[0]}`);
  const wireId = number4(d.slice(2, 5));
  const style = uplinkStyle(wireId);
  if (!style) throw new RuneHaloReadError(`unknown Uplink Style ${wireId}`);
  silhouetteCells(style.capstone).filter(([, , v]) => v === '#').forEach(([c, r], i) => { d[SILHOUETTE_ORDER[i]] = digitAt(c, r); });
  if (d[5] !== style.rev) throw new RuneHaloReadError(`unknown ${style.id} revision ${d[5]}`);
  const header = {
    style: style.id, rev: d[5], depth: d[0] === 2 ? 8 : 4, phase: number4(d.slice(6, 9)), seed: number4(d.slice(9, 12)),
    paramA: number4(d.slice(12, 16)), paramB: number4(d.slice(16, 20)),
  };
  return { header, slots: beatCells(header), bits: bitsOf(header.depth) };
}

// The old header: always the Rune Halo at 4c.
function readOldHeader(digitAt) {
  const d = CAPSTONE_HDR.map(([c, r]) => digitAt(c, r));
  const num = (off, k) => number4(d.slice(off, off + k));
  const rawN = num(2, 2);
  const header = {
    keystone: 'capstone',
    glyphSet: 'titan',
    N: rawN === 0 ? 16 : rawN, step: num(4, 2), phase: num(6, 3),
    seed: num(9, 3), R: num(12, 4), cx: num(16, 5) - 512, cy: num(21, 5) - 512,
  };
  if (d[0] !== 1) throw new RuneHaloReadError(`unsupported bits code ${d[0]}`);
  if (d[1] !== 1) throw new RuneHaloReadError(`unsupported glyph set ${d[1]}`);
  if (header.step !== 10) throw new RuneHaloReadError(`unsupported layout step ${header.step}`);
  return { header, slots: runeCells(header), bits: 2 };
}

// Reads the Beat in `img`. Returns null when there is no Capstone
// (a legacy strip is not one). Otherwise
// { bytes, origin: {x, y}, cell, header } where `bytes` are the raw frame bytes
// from every data cell (frame first, then filler; run parseFrame on it) and
// `header` what the Capstone says about the Beat. Throws RuneHaloReadError when a
// Capstone is present but unreadable.
export function decodeRuneHalo(img, { stride = 2, roi = null } = {}) {
  const hit = locate(img, { stride, roi });
  if (!hit) return null;
  const { x, y, cell } = hit;
  const at = cellReader(img, x, y, cell);
  const swatches = (n) => Array.from({ length: n }, (_, i) => at(i + 1, 1));
  const cal = swatches(4);
  const digitAt = (c, r) => nearest(cal, at(c, r));
  const { header, slots, bits } = (digitAt(9, 2) === STYLE_HEADER ? readStyleHeader : readOldHeader)(digitAt);
  const colours = swatches(1 << bits);
  const out = [];
  let acc = 0, n = 0;
  for (const sl of slots) {
    for (const [mx, my] of sl.mask) {
      acc = (acc << bits) | nearest(colours, at(sl.x + mx, sl.y + my));
      n += bits;
      if (n >= 8) { out.push((acc >> (n - 8)) & 255); n -= 8; acc &= (1 << n) - 1; }
    }
  }
  return { bytes: Buffer.from(out), origin: { x, y }, cell, header };
}
