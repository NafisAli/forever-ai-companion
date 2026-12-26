// Test helper: the Rune Halo as it was drawn before the Uplink Style header (#143). The
// companion still reads it but nothing draws it, so the writing half lives here: tests use
// it to check the old golden vectors and to paint old frames.
import { CAPSTONE_HDR, HALO_LAYOUT } from '../src/uplink/rune-halo.js';

// Beat j: the ring turned 3 steps and the glyph run shifted 7 per Beat.
export const oldLayout = (j) => ({ ...HALO_LAYOUT, phase: (2 + 3 * j) % 64, seed: (11 + 7 * j) % 64 });

const digits4 = (n, k) => Array.from({ length: k }, (_, i) => Math.floor(n / 4 ** (k - 1 - i)) % 4);

// The 50 cells of the 11x8 Capstone, as [col, row, 'W' | 'D' | swatch index].
export function oldCapstoneCells(h) {
  const digits = [1, 1, 0, 0, ...digits4(h.step, 2), ...digits4(h.phase, 3), ...digits4(h.seed, 3), ...digits4(h.R, 4), ...digits4(h.cx + 512, 5), ...digits4(h.cy + 512, 5)];
  return [
    ...Array.from({ length: 11 }, (_, c) => [c, 0, c % 2 === 0 ? 'W' : 'D']),
    [0, 1, 'D'], [0, 2, 'W'],
    ...Array.from({ length: 8 }, (_, i) => [i + 1, 1, i % 4]),
    [9, 1, 2], [10, 1, 3], [10, 2, 1],
    ...CAPSTONE_HDR.map(([c, r], i) => [c, r, digits[i]]),
  ];
}
