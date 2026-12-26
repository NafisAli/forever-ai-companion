// The shape of Rizzik's Uplink Style, High-Roller Royal Hand (#148, design: #129 section 2): five
// fanned playing cards over a curved betting rail with five casino chips. Ported from the
// prototype (archive/prototype/rizzik-fastfuse, variant C). A pose is the card that is lifted;
// the rail and the chips never move. Nothing comes near the Capstone, so nothing is clipped.
import { SHARED_ASSETS } from '../gen-effort-assets.mjs';

export const POSES = 5;

// The fan is centred on (5, 4), the middle of the Capstone.
const AXIS_X = 5, AXIS_Y = 4;

// Left to right: angle from upright (radians, clockwise) and suit.
const HAND = [[-0.96, 'diamond'], [-0.48, 'spade'], [0, 'coin'], [0.48, 'spade'], [0.96, 'diamond']];
const FAN = { radius: 45, lift: 4, scaleX: 1.18, scaleY: 0.96 };
const CARD = { w: 20, h: 28, border: 2, step: 0.65 }; // step samples a tilted card without gaps

const RAIL = { y: -4, chipOrbit: { rx: 51, ry: 34 }, chipRadius: 4.5, chipStep: 0.27 };
const RAIL_ARCS = [{ rx: 56, ry: 38, from: 0.14, to: 0.86 }, { rx: 46, ry: 30, from: 0.18, to: 0.82 }]; // in half turns

// The motif in the middle of a card. x and y are measured from the card's middle.
const SUITS = {
  diamond(x, y) {
    const d = Math.abs(x) / 5.2 + Math.abs(y) / 7.2;
    return (d <= 1 && d >= 0.45) || (Math.abs(x) <= 1.2 && Math.abs(y) <= 1.2);
  },
  spade(x, y) {
    const ax = Math.abs(x);
    const head = ax <= 4.8 && y >= -5 && y <= 3.5 && (y >= 0.5 || ax + (y + 5) * 0.72 <= 5.2);
    const stem = ax <= 1.4 && y >= 3.5 && y <= 7.2;
    return head || stem;
  },
  coin(x, y) {
    const r = Math.hypot(x, y);
    return (r >= 4 && r <= 6) || (Math.abs(x) <= 1.2 && Math.abs(y) <= 4.2);
  },
};

// Is (x, y), measured from the middle of an upright card, part of it: its border, its suit or
// one of the two corner pips (top left and bottom right)?
function onCard(x, y, suit) {
  const hw = CARD.w / 2, hh = CARD.h / 2;
  if (Math.abs(x) >= hw - CARD.border || Math.abs(y) >= hh - CARD.border) return true;
  if (SUITS[suit](x, y)) return true;
  const pip = (cx, cy) => cx >= 3.2 && cx <= 6 && cy >= 3.2 && cy <= 6; // from a corner
  return pip(x + hw, y + hh) || pip(hw - x, hh - y);
}

// A card `radius` out from the axis, tilted by `angle`.
function card(angle, suit, radius) {
  const midX = AXIS_X + Math.sin(angle) * radius * FAN.scaleX;
  const midY = AXIS_Y - Math.cos(angle) * radius * FAN.scaleY;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const out = [];
  for (let y = -CARD.h / 2; y <= CARD.h / 2; y += CARD.step) {
    for (let x = -CARD.w / 2; x <= CARD.w / 2; x += CARD.step) {
      if (onCard(x, y, suit)) out.push([Math.round(midX + x * cos - y * sin), Math.round(midY + x * sin + y * cos)]);
    }
  }
  return out;
}

// Part of an ellipse, two cells thick. Angles in radians, clockwise from 3 o'clock.
function arc(cx, cy, rx, ry, from, to) {
  const steps = Math.max(16, Math.ceil(Math.max(rx, ry) * Math.abs(to - from) * 2.2));
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const a = from + (to - from) * (i / steps);
    const x = Math.round(cx + Math.cos(a) * rx), y = Math.round(cy + Math.sin(a) * ry);
    out.push([x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]);
  }
  return out;
}

// The two curves of the betting rail and the five chip rings that sit between them.
function rail() {
  const curves = RAIL_ARCS.flatMap(({ rx, ry, from, to }) => arc(AXIS_X, RAIL.y, rx, ry, Math.PI * from, Math.PI * to));
  const chips = [-2, -1, 0, 1, 2].flatMap((k) => {
    const a = Math.PI * 0.5 + k * RAIL.chipStep;
    const x = AXIS_X + Math.cos(a) * RAIL.chipOrbit.rx, y = RAIL.y + Math.sin(a) * RAIL.chipOrbit.ry;
    return arc(x, y, RAIL.chipRadius, RAIL.chipRadius, 0, Math.PI * 2);
  });
  return [...curves, ...chips];
}

export function cells(pose) {
  const hand = HAND.flatMap(([angle, suit], i) => card(angle, suit, FAN.radius + (i === pose ? FAN.lift : 0)));
  return [...hand, ...rail()];
}

// The mote that glides over the hand. Its size in cells is repeated in royal_hand.lua.
const MOTE_CELLS = 12; // a glow 10 cells wide, with an empty edge
const MOTE_GLOW = 5;
const MOTE_ALPHA = { haze: 0.61, heart: 0.85 };
// The mote's colours, divided by the pearl swatch (255, 238, 236) that tints it.
const MOTE_HAZE = [255, 107, 89], MOTE_HEART = [255, 255, 242];

// How much of a texel lies within `inside` cells of an edge.
const coverage = (inside, texel) => Math.max(0, Math.min(1, inside / texel + 0.5));

export const ASSETS = {
  // A soft haze with a bright heart one cell wide. 64 texels keep the heart sharp at 4 px a cell.
  royal_hand_mote: {
    w: 64, h: 64,
    fn: (u, v) => {
      const texel = MOTE_CELLS / 64;
      const x = (u * MOTE_CELLS) / 2, y = (v * MOTE_CELLS) / 2;
      const heart = coverage(0.5 - Math.abs(x), texel) * coverage(0.5 - Math.abs(y), texel);
      const haze = SHARED_ASSETS.glow.fn(x / MOTE_GLOW, y / MOTE_GLOW)[3] * MOTE_ALPHA.haze;
      const colour = MOTE_HAZE.map((c, i) => c + (MOTE_HEART[i] - c) * heart);
      return [...colour, haze + (MOTE_ALPHA.heart - haze) * heart];
    },
  },
};
