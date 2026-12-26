// Test helper: paints frames with the new Uplink Style header (wire contract #126, belt #143):
// a Capstone belt in rows 0..2, plus whatever other cells a test wants. It knows no style and
// no palette id, so it works before (and next to) the real renderers.
const SNOW = [212, 220, 228];
const DARK = [8, 9, 11];
export const SWATCHES = [[20, 191, 204], [64, 215, 255], [128, 207, 255], [217, 234, 255]];

const digits4 = (n, k) => Array.from({ length: k }, (_, i) => Math.floor(n / 4 ** (k - 1 - i)) % 4);

// The 26 header digits d0..d25; d1 = 3 marks the new header.
export const styleDigits = ({ bitsCode = 1, wireId = 0, rev = 0, phase = 0, seed = 0, paramA = 0, paramB = 0 } = {}) => [
  bitsCode, 3, ...digits4(wireId, 3), rev, ...digits4(phase, 3), ...digits4(seed, 3), ...digits4(paramA, 4), ...digits4(paramB, 4), 0, 0, 0, 0, 0, 0,
];

// Rows 0..2 as [col, row, v] (v = 'W' | 'D' | swatch index). `signed: false` leaves out the
// Capstone signature, like a Move Mode preview.
export function beltCells(d, { swatchCount = 4, signed = true } = {}) {
  const sig = (v) => (signed ? v : 'D');
  return [
    ...Array.from({ length: 11 }, (_, c) => [c, 0, c % 2 === 0 ? 'W' : 'D']),
    [0, 1, 'D'],
    ...Array.from({ length: 8 }, (_, i) => [i + 1, 1, i % swatchCount]),
    [9, 1, sig(2)], [10, 1, sig(3)],
    [0, 2, 'W'],
    ...[0, 2, 3, 4, 6, 7, 8, 9, 1].map((k, i) => [i + 1, 2, d[k]]),
    [10, 2, sig(1)],
  ];
}

// Cells over bright snow, each with a dark 1-cell outline. `origin` is cell (0, 0) in pixels.
export function paintCells(cells, { cell = 2, margin = 20, swatches = SWATCHES } = {}) {
  const xs = cells.map(([c]) => c), ys = cells.map(([, r]) => r);
  const min = (a) => a.reduce((m, v) => Math.min(m, v)), max = (a) => a.reduce((m, v) => Math.max(m, v));
  const origin = { x: margin - min(xs) * cell, y: margin - min(ys) * cell };
  const width = (max(xs) + 1) * cell + origin.x + margin;
  const height = (max(ys) + 1) * cell + origin.y + margin;
  const data = Buffer.alloc(width * height * 3, Buffer.from(SNOW));
  const fill = (c, r, n, rgb) => {
    const x = origin.x + c * cell, row = Buffer.alloc(n * cell * 3, Buffer.from(rgb));
    for (let y = origin.y + r * cell; y < origin.y + (r + n) * cell; y++) row.copy(data, (y * width + x) * 3);
  };
  const rgbOf = (v) => (v === 'W' ? swatches[3] : v === 'D' ? DARK : swatches[v]);
  for (const [c, r] of cells) fill(c - 1, r - 1, 3, DARK);
  for (const [c, r, v] of cells) fill(c, r, 1, rgbOf(v));
  return { width, height, channels: 3, data, origin };
}
