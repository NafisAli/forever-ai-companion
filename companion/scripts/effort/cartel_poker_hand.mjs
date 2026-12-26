// Pictures of Rizzik's Cartel Poker Hand (#153): the card back, a sheet of card
// faces and the dealer's puck. Pure mathematical shapes — zero Blizzard art, and
// no font: the letters are drawn here, so they stay the same in every language.
// Written by: node companion/scripts/gen-effort-assets.mjs

const clamp = (v) => Math.max(0, Math.min(1, v));
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// Colour stops [at, '#rrggbb'], linear in between.
function ramp(list) {
  const at = list.map(([t, c]) => [t, rgb(c)]);
  return (t) => {
    let i = 1;
    while (i < at.length - 1 && t > at[i][0]) i++;
    const [a, ca] = at[i - 1], [b, cb] = at[i];
    const u = clamp((t - a) / (b - a));
    return ca.map((v, k) => v + (cb[k] - v) * u);
  };
}

// ---- Shapes: each is a test (x, y) -> inside ----

const segment = (x, y, [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const u = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1));
  return Math.hypot(x - ax - dx * u, y - ay - dy * u);
};
const near = (x, y, points, closed, width) => points.some((p, i) => {
  const q = points[i + 1] || (closed ? points[0] : null);
  return q !== null && segment(x, y, p, q) <= width / 2;
});
// Even-odd over all contours, so that an inner contour is a hole.
function within(x, y, contours) {
  let hit = false;
  for (const points of contours) {
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[i], [bx, by] = points[j];
      if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit;
    }
  }
  return hit;
}
// Distance to the edge of a rounded rectangle centred on (0, 0): below 0 inside.
function rounded(x, y, w, h, r) {
  const dx = Math.abs(x) - w / 2 + r, dy = Math.abs(y) - h / 2 + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}
const ellipse = (cx, cy, rx, ry) => Array.from({ length: 48 }, (_, i) => {
  const v = (i / 48) * Math.PI * 2;
  return [cx + rx * Math.cos(v), cy + ry * Math.sin(v)];
});
const box = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const diamond = (top, side, bottom, mid) => [[0, top], [side, mid], [0, bottom], [-side, mid]];

// ---- Letters, drawn on a cap height of 100 with y down ----

const fill = (...contours) => (x, y) => within(x, y, contours);
const stroke = (width, points) => (x, y) => near(x, y, points, false, width);
const disc = (cx, cy, r) => (x, y) => Math.hypot(x - cx, y - cy) <= r;

// The serif of the card ranks: { w: advance, parts }.
const SERIF = {
  1: { w: 56, parts: [fill(box(18, 30, 23, 66)), fill(box(3, 87, 52, 13)), fill([[3, 39], [24, 30], [41, 30], [22, 46], [3, 53]])] },
  0: { w: 68, parts: [fill(ellipse(34, 65, 34, 36), ellipse(34, 65, 13, 27))] },
  j: {
    w: 70,
    parts: [fill(box(14, 0, 57, 12)), fill(box(28, 0, 30, 78)),
      stroke(23, [[43, 74], [41, 90], [32, 100], [20, 104], [10, 99]]), disc(12, 96, 13)],
  },
  q: {
    w: 106,
    parts: [fill(ellipse(52, 50, 52, 51), ellipse(52, 50, 26, 39)), stroke(17, [[50, 93], [68, 112], [86, 122], [104, 121]])],
  },
  k: {
    w: 110,
    parts: [fill(box(11, 0, 27, 100)), fill(box(0, 0, 50, 11)), fill(box(0, 89, 50, 11)),
      fill([[34, 47], [77, 4], [98, 4], [38, 66]]), fill(box(68, 0, 40, 10)),
      fill([[40, 47], [62, 35], [104, 96], [72, 96]]), fill(box(60, 90, 50, 10))],
  },
  a: {
    w: 110,
    parts: [fill([[9, 96], [46, 2], [60, 2], [25, 96]]), fill([[41, 7], [65, 0], [103, 96], [71, 96]]),
      fill(box(27, 60, 54, 11)), fill(box(0, 90, 36, 10)), fill(box(60, 90, 50, 10))],
  },
};

// The heavy letters of the puck.
const SANS = {
  D: { w: 78, parts: [fill([[0, 0], [40, 0], [63, 8], [75, 27], [78, 50], [75, 73], [63, 92], [40, 100], [0, 100]],
    [[25, 21], [38, 21], [48, 29], [52, 50], [48, 71], [38, 79], [25, 79]])] },
  E: { w: 62, parts: [fill([[0, 0], [62, 0], [62, 21], [25, 21], [25, 39], [56, 39], [56, 60], [25, 60], [25, 79], [62, 79], [62, 100], [0, 100]])] },
  A: { w: 86, parts: [fill([[0, 100], [29, 0], [57, 0], [86, 100], [60, 100], [55, 83], [31, 83], [26, 100]],
    [[36, 63], [43, 29], [50, 63]])] },
  L: { w: 60, parts: [fill([[0, 0], [25, 0], [25, 79], [60, 79], [60, 100], [0, 100]])] },
  R: { w: 78, parts: [fill([[0, 0], [45, 0], [64, 6], [73, 18], [74, 32], [70, 46], [59, 55], [78, 100], [50, 100], [36, 63], [25, 63], [25, 100], [0, 100]],
    [[25, 20], [41, 20], [47, 24], [49, 31], [47, 39], [41, 43], [25, 43]])] },
  I: { w: 25, parts: [fill(box(0, 0, 25, 100))] },
  N: { w: 82, parts: [fill([[0, 0], [27, 0], [57, 57], [57, 0], [82, 0], [82, 100], [55, 100], [25, 43], [25, 100], [0, 100]])] },
  '-': { w: 40, parts: [fill(box(2, 50, 36, 20))] },
};

// A word as a shape, its cap top-left corner at (x, y) and `cap` units high.
function word(font, text, x, y, cap, gap, wide = 1) {
  const sy = cap / 100, sx = sy * wide;
  let at = 0;
  const letters = [...text].map((ch) => {
    const g = font[ch], from = at;
    at += g.w + gap;
    return { g, from };
  });
  const test = (px, py) => {
    const u = (px - x) / sx, v = (py - y) / sy;
    return v >= -10 && v <= 135 && letters.some(({ g, from }) => u >= from - 6 && u <= from + g.w + 6 && g.parts.some((p) => p(u - from, v)));
  };
  test.width = (at - gap) * sx;
  return test;
}

// ---- Painting: layers of [inside(x, y), colour or colour(x, y), alpha] ----

// Sixteen samples a texel. `cellAt(x, y)` names the cell a texel is in and where
// the cell's centre is; the picture covers `uw` x `uh` units of each cell.
function sheet(cols, rows, cw, ch, cellAt) {
  return (u, v) => {
    const X = Math.floor(((u + 1) / 2) * cols * cw), Y = Math.floor(((v + 1) / 2) * rows * ch);
    const cell = cellAt(Math.floor(X / cw), Math.floor(Y / ch));
    if (!cell) return [0, 0, 0, 0];
    const { layers, uw, uh } = cell;
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        const x = (((X % cw) + (i + 0.5) / 4) / cw - 0.5) * uw;
        const y = (((Y % ch) + (j + 0.5) / 4) / ch - 0.5) * uh;
        let pr = 0, pg = 0, pb = 0, pa = 0;
        for (const [inside, colour, alpha = 1] of layers) {
          if (!inside(x, y)) continue;
          const c = typeof colour === 'function' ? colour(x, y) : colour;
          pr = c[0] * alpha + pr * (1 - alpha);
          pg = c[1] * alpha + pg * (1 - alpha);
          pb = c[2] * alpha + pb * (1 - alpha);
          pa = alpha + pa * (1 - alpha);
        }
        r += pr; g += pg; b += pb; a += pa;
      }
    }
    return a > 0 ? [r / a, g / a, b / a, a / 16] : [0, 0, 0, 0];
  };
}

// ---- The cards ----

// A card is 38 x 54 units; its picture has a margin of 2. A button card is
// 13 x 18, with the middle diamond spilling over it, on a picture of 22 x 36.
const CARD = { w: 38, h: 54, uw: 42, uh: 58 };
const MINI = { w: 13, h: 18, uw: 22, uh: 36 };

// A diagonal shade from the top left corner to the bottom right one.
function diagonal(w, h, stops) {
  const at = ramp(stops);
  return (x, y) => at(clamp(((x + w / 2) * w + (y + h / 2) * h) / (w * w + h * h)));
}

const body = (w, h) => (x, y) => rounded(x, y, w, h, 4) <= 0;
const edge = (w, h, width) => (x, y) => Math.abs(rounded(x, y, w, h, 4)) <= width / 2;

function back() {
  const { w, h, uw, uh } = CARD;
  const gold = rgb('#d2a64c');
  return {
    uw,
    uh,
    layers: [
      [body(w, h), diagonal(w, h, [[0, '#5a1014'], [0.5, '#34080b'], [1, '#4c0e12']])],
      [edge(w, h, 1.2), rgb('#8a6830')],
      [(x, y) => near(x, y, box(-w / 2 + 4, -h / 2 + 4, w - 8, h - 8), true, 0.9), gold, 0.45],
      [(x, y) => near(x, y, diamond(-10, 8, 10, 0), true, 0.9), gold, 0.45],
    ],
  };
}

// Face, gold trim and the middle diamond; `hot` is past the default.
function face(size, hot, gem) {
  const { w, h, uw, uh } = size;
  const middle = diamond(-11, 9, 15, 2);
  return {
    uw,
    uh,
    layers: [
      [body(w, h), diagonal(w, h, hot ? [[0, '#fff2dc'], [0.7, '#ffd6b4'], [1, '#ff9868']] : [[0, '#fffaf0'], [1, '#ebd9b4']])],
      [edge(w, h, hot ? 1.8 : 1.3), rgb(hot ? '#ff3a18' : '#d8a43e')],
      [fill(middle), rgb(gem)],
      [(x, y) => near(x, y, middle, true, 1), rgb('#ffd868')],
      [fill(diamond(-4, 3, 8, 2)), rgb('#fff4c8')],
    ],
  };
}

export const RANKS = ['10', 'j', 'q', 'k', 'a'];

function ranked(rank, hot) {
  const red = hot || rank === 'a' || rank === 'k' || rank === 'q';
  const card = face(CARD, hot, hot ? '#ff2414' : rank === 'a' ? '#d41c1a' : '#c8881e');
  const text = word(SERIF, rank === '10' ? ['1', '0'] : [rank], -15.5, -23, 7.4, 8, rank === '10' ? 1.15 : 1);
  card.layers.splice(2, 0, [text, rgb(red ? '#c81c18' : '#1e1616')]);
  return card;
}

// The sheet: 8 x 2 cells. Calm ranks then hot ranks start each row; the three
// button cards (gold, red, hot) end the first one.
const FACES = [
  [...RANKS.map((r) => ranked(r, false)), face(MINI, false, '#c8881e'), face(MINI, false, '#d41c1a'), face(MINI, true, '#ff2414')],
  RANKS.map((r) => ranked(r, true)),
];

// ---- The dealer's puck: 46 units across, on a picture of 50 ----

// Like a canvas radial gradient from a circle of 2 at (-6, -6) to one of 24 at (0, 0).
function dome(stops) {
  const at = ramp(stops);
  return (x, y) => {
    const dx = x + 6, dy = y + 6;
    const a = 72 - 22 * 22, b = -2 * (dx * 6 + dy * 6 + 2 * 22), c = dx * dx + dy * dy - 4;
    return at(clamp((-b - Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a)));
  };
}

// Dashes of 4 units and gaps of 4 round the circle of radius 18.5, from 3 o'clock.
const dashes = (x, y) => {
  const r = Math.hypot(x, y);
  if (Math.abs(r - 18.5) > 1.1) return false;
  const along = ((Math.atan2(y, x) + 2 * Math.PI) % (2 * Math.PI)) * 18.5;
  return along % 8 < 4;
};

function puck(allin) {
  const WIDE = 1.18, CAP = 6.2;
  const letters = allin ? ['A', 'L', 'L', '-', 'I', 'N'] : ['D', 'E', 'A', 'L', 'E', 'R'];
  const measure = word(SANS, letters, 0, 0, CAP, 8, WIDE);
  const text = word(SANS, letters, -measure.width / 2, 0.5 - CAP / 2, CAP, 8, WIDE);
  return {
    uw: 50,
    uh: 50,
    layers: [
      [(x, y) => Math.hypot(x, y) <= 23, dome(allin ? [[0, '#ff7448'], [0.65, '#c41812'], [1, '#540606']]
        : [[0, '#fff2b0'], [0.55, '#dfa434'], [1, '#68420c']])],
      [(x, y) => Math.abs(Math.hypot(x, y) - 23) <= 1, rgb(allin ? '#ffd258' : '#3a2206')],
      [dashes, rgb(allin ? '#fff0c0' : '#4a2a08')],
      [text, rgb(allin ? '#fff6e0' : '#2c1606')],
    ],
  };
}

const BACK = back();
const PUCKS = [puck(false), puck(true)];

export const ASSETS = {
  cartel_poker_hand_card_back: { w: 64, h: 128, fn: sheet(1, 1, 64, 128, () => BACK) },
  cartel_poker_hand_card_face: { w: 512, h: 256, fn: sheet(8, 2, 64, 128, (col, row) => FACES[row][col]) },
  cartel_poker_hand_dealer_puck: { w: 256, h: 128, fn: sheet(2, 1, 128, 128, (col) => PUCKS[col]) },
};
