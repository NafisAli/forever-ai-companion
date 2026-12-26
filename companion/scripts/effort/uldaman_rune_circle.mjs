// Pictures of the Uldaman Rune Circle (#118), besides the rune strip that
// gen-rune-assets.mjs makes. Pure mathematical shapes — zero Blizzard art.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v) => Math.max(0, Math.min(1, v));
const white = (a) => [255, 255, 255, clamp(a)];

// Colour stops [at, r, g, b, a], linear in between.
function stops(t, list) {
  let i = 1;
  while (i < list.length - 1 && t > list[i][0]) i++;
  const a = list[i - 1], b = list[i];
  const u = clamp((t - a[0]) / (b[0] - a[0]));
  return [1, 2, 3, 4].map((k) => a[k] + (b[k] - a[k]) * u);
}

// The closed light ring, a stroke of even width along the floor ellipse. The
// picture covers the panel rectangle x 6..318, y 2..80; the ellipse has its
// centre at (162, 41) and half-axes 148 x 31, as in the look.
const KX = 162, KY = 41, KA = 148, KB = 31, PAD = 8;
const BOX = { x: KX - KA - PAD, y: KY - KB - PAD, w: 2 * (KA + PAD), h: 2 * (KB + PAD) };
const ELLIPSE = Array.from({ length: 1440 }, (_, i) => {
  const v = (i / 1440) * Math.PI * 2;
  return [KX + KA * Math.cos(v), KY + KB * Math.sin(v)];
});
function ring(width) {
  const soft = 0.7; // units: about one texel
  return (u, v) => {
    const x = BOX.x + ((u + 1) / 2) * BOX.w, y = BOX.y + ((v + 1) / 2) * BOX.h;
    // Cheap way out: no point is nearer the ellipse than this.
    if (Math.abs(Math.hypot((x - KX) / KA, (y - KY) / KB) - 1) * KB > width / 2 + soft) return white(0);
    let best = Infinity;
    for (const [ex, ey] of ELLIPSE) best = Math.min(best, (ex - x) ** 2 + (ey - y) ** 2);
    return white((width / 2 - Math.sqrt(best)) / soft + 0.5);
  };
}

// The second copy of the torn ring has a glow and a bright core of its own. Both are added
// together here, so that drawing it costs what drawing one of them would. The sum is
// darkened by 1.44 to fit a byte; the look's alpha makes up for it.
const GHOST_GLOW = [60, 240, 82], GHOST_CORE = [168, 255, 158];
const ghostGlow = ring(9.5), ghostCore = ring(3.2);
function ghost(u, v) {
  const g = ghostGlow(u, v)[3] * 0.55, c = ghostCore(u, v)[3] * 0.92;
  return [...GHOST_GLOW.map((v2, i) => (v2 * g + GHOST_CORE[i] * c) / 1.44), g + c > 0 ? 1 : 0];
}

export const ASSETS = {
  uldaman_rune_circle_ring_glow: { w: 512, h: 128, fn: ring(9.5) },
  uldaman_rune_circle_ring_core: { w: 512, h: 128, fn: ring(3.2) },
  uldaman_rune_circle_ring_ghost: { w: 512, h: 128, fn: ghost },
  // Thin outline of the picked and the hovered stone; its radius is 60/64 of the half picture.
  uldaman_rune_circle_circle: { w: 128, h: 128, fn: (x, y) => white(2.5 - Math.abs(Math.hypot(x, y) * 64 - 60)) },
  // The hollow of a stone: dark towards the top left, a faint warm lip at the edge.
  uldaman_rune_circle_recess: {
    w: 64,
    h: 64,
    fn: (x, y) => {
      // Like a canvas radial gradient from a point at (-0.3, -0.35) to the unit circle.
      const fx = -0.3, fy = -0.35;
      const dx = x - fx, dy = y - fy;
      const a = dx * dx + dy * dy, b = 2 * (dx * fx + dy * fy), c = fx * fx + fy * fy - 1;
      const reach = a > 0 ? (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a) : Infinity;
      const [r, g, bl, al] = stops(1 / reach, [[0, 0, 0, 0, 0.68], [0.7, 0, 0, 0, 0.22], [1, 255, 235, 190, 0.14]]);
      return [r, g, bl, al * clamp((1 - Math.hypot(x, y)) * 32 + 0.5)];
    },
  },
  // The void that opens in the middle above strain 0.4.
  uldaman_rune_circle_vortex: {
    w: 128,
    h: 128,
    fn: (x, y) => stops(Math.hypot(x, y), [[0, 1, 3, 2, 0.98], [0.62, 3, 14, 4, 0.92], [0.84, 54, 240, 74, 0.55], [1, 0, 0, 0, 0]]),
  },
  // A standing shaft of light: gone at the top, full at the foot.
  uldaman_rune_circle_shaft: { w: 16, h: 64, fn: (x, y) => white(((y + 1) / 2) * clamp((1 - Math.abs(x)) * 4)) },
  // Round end of a broken stroke: the half disc pointing right.
  uldaman_rune_circle_cap: {
    w: 32,
    h: 32,
    fn: (x, y) => white(Math.min(1, x * 16 + 0.5) * clamp((1 - Math.hypot(x, y)) * 12)),
  },
  // Cross-section of a fel bolt, colours baked in so that one stroke is enough:
  // a pale core inside a green edge.
  uldaman_rune_circle_bolt: {
    w: 8,
    h: 32,
    fn: (x, y) => (Math.abs(y) < 0.37 ? [246, 255, 236, 1] : [56, 240, 82, 0.62 * clamp((1 - Math.abs(y)) * 6)]),
  },
};
