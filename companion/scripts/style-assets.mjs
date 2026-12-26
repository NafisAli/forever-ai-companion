// Bakes the Uplink Styles that hold a few fixed poses (#144): every style except the Rune Halo.
//
// A style's shape is drawn by one module, scripts/uplink/<style id>.mjs:
//   POSES            how many poses it has
//   cells(pose)      the data cells of pose 0..POSES-1 as [x, y], in any order, repeats allowed
//   ASSETS           optional: its ornament pictures, { '<style id>_<name>': { w, h, fn } } as in
//                    gen-effort-assets.mjs
// This file finds those modules by itself. From each it writes:
//   - the lines between `<generated>` and `</generated>` in transport/styles/<id>.lua and
//     src/uplink/styles/<id>.js: the cells as text, the same in both. Neither side works out a
//     cell with sines and roundings of its own, so the addon and the companion can't disagree;
//   - assets/uplink/<id>.tga, the outline sheet, and the ornament pictures.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeTga32 } from './gen-effort-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STYLE_DIRS = {
  shapes: path.join(ROOT, 'companion', 'scripts', 'uplink'),
  js: path.join(ROOT, 'companion', 'src', 'uplink', 'styles'),
  lua: path.join(ROOT, 'addon', 'ForeverAICompanion', 'transport', 'styles'),
  assets: path.join(ROOT, 'addon', 'ForeverAICompanion', 'assets', 'uplink'),
};

const BELT_W = 11, BELT_H = 3;

// Unique cells in reading order: top to bottom, left to right.
const readingOrder = (cells) => [...new Map(cells.map((c) => [c.join(), c])).values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);

// Cells in reading order as words, one per row: `y:x+n,x+n` = n cells from x on, and so on.
export function cellWords(cells) {
  const rows = [];
  for (const [x, y] of cells) {
    if (rows.at(-1)?.y !== y) rows.push({ y, runs: [] });
    const { runs } = rows.at(-1);
    const last = runs.at(-1);
    if (last && last[0] + last[1] === x) last[1]++;
    else runs.push([x, 1]);
  }
  return rows.map(({ y, runs }) => `${y}:${runs.map((r) => r.join('+')).join(',')}`);
}

// The smallest sheet (powers of two, as square as possible) with a w x h tile per pose and the
// Capstone's tile right of them, in the gap of their last row or below them.
function layOut(poses, w, h, capW, capH) {
  let best = null;
  for (let sheetW = 64; sheetW <= 1024; sheetW *= 2) {
    const across = Math.min(poses, Math.floor(sheetW / w));
    if (!across) continue;
    const rows = Math.ceil(poses / across);
    const gap = (poses - (rows - 1) * across) * w;
    for (const capstone of [[across * w, 0], [gap, (rows - 1) * h], [0, rows * h]]) {
      if (capstone[0] + capW > sheetW) continue;
      let sheetH = 64;
      while (sheetH < Math.max(rows * h, capstone[1] + capH)) sheetH *= 2;
      const score = [sheetW * sheetH, Math.max(sheetW, sheetH)];
      if (best && (best.score[0] - score[0] || best.score[1] - score[1]) <= 0) continue;
      best = { score, w: sheetW, h: sheetH, capstone, poses: Array.from({ length: poses }, (_, i) => [(i % across) * w, Math.floor(i / across) * h]) };
    }
  }
  if (!best || best.h > 1024) throw new Error(`${poses} poses of ${w} x ${h} cells do not fit a 1024 x 1024 sheet`);
  return best;
}

// Everything that follows from a shape: its poses, the box around all of them and the outline
// sheet, one texel per cell. A pose's tile is the box plus one cell all round, with the cells
// white and the outline around them black. The addon draws a tile twice: tinted dark it is the
// outline, and added in the glow colour it is the ghost of pre, gap and post. The Capstone's tile
// is its outline without the rectangle behind the belt, which the addon draws itself.
export function bakeStyle({ POSES, cells }, { capstone: { above, below } }) {
  const poses = Array.from({ length: POSES }, (_, p) => readingOrder(cells(p)));
  const flat = poses.flat();
  const edge = (i, pick, from) => flat.reduce((m, c) => pick(m, c[i]), from);
  const bounds = { x0: edge(0, Math.min, Infinity), y0: edge(1, Math.min, Infinity), x1: edge(0, Math.max, -Infinity) + 1, y1: edge(1, Math.max, -Infinity) + 1 };

  const uses = new Map();
  for (const c of flat) uses.set(c.join(), (uses.get(c.join()) || 0) + 1);
  const still = (c) => uses.get(c.join()) === POSES;

  const sheet = layOut(POSES, bounds.x1 - bounds.x0 + 2, bounds.y1 - bounds.y0 + 2, BELT_W + 2, above.length + BELT_H + below.length + 2);
  const texels = Buffer.alloc(sheet.w * sheet.h); // 0 empty, 1 outline, 2 cell
  const paint = (list, [left, top], x0, y0, drawn = () => true) => {
    const set = (x, y, v) => { if (drawn(y)) texels[(top + y - y0 + 1) * sheet.w + left + x - x0 + 1] = v; };
    for (const [x, y] of list) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) set(x + dx, y + dy, 1);
    for (const [x, y] of list) set(x, y, 2);
  };
  poses.forEach((list, p) => paint(list, sheet.poses[p], bounds.x0, bounds.y0));
  const silhouette = [[above, -above.length], [below, BELT_H]].flatMap(([rows, top]) => rows.flatMap((row, i) => (
    [...row].flatMap((v, c) => (v === '.' ? [] : [[c, top + i]]))
  )));
  paint(silhouette, sheet.capstone, 0, -above.length, (y) => y < -1 || y > BELT_H);

  return { poses, bounds, sheet, texels, all: poses[0].filter(still), own: poses.map((list) => list.filter((c) => !still(c))) };
}

const sheetTga = ({ sheet, texels }) => encodeTga32(sheet.w, sheet.h, (u, v) => {
  const texel = texels[Math.floor(((v + 1) / 2) * sheet.h) * sheet.w + Math.floor(((u + 1) / 2) * sheet.w)];
  return texel === 1 ? [0, 0, 0, 1] : [255, 255, 255, texel ? 1 : 0];
});

function wrap(words, indent) {
  const lines = [];
  for (const word of words) {
    if (lines.length && lines.at(-1).length + word.length < 110) lines.push(`${lines.pop()} ${word}`);
    else lines.push(indent + word);
  }
  return lines.join('\n');
}

function luaBlock({ bounds: b, sheet, all, own }) {
  const pair = ([x, y]) => `{ ${x}, ${y} }`;
  const cells = (list) => `[[\n${wrap(cellWords(list), '      ')}\n    ]],`;
  return [
    `  bounds = { ${b.x0}, ${b.y0}, ${b.x1}, ${b.y1} },`,
    `  sheet = { w = ${sheet.w}, h = ${sheet.h}, capstone = ${pair(sheet.capstone)}, poses = { ${sheet.poses.map(pair).join(', ')} } },`,
    '  cells = {',
    `    all = ${cells(all)}`,
    ...own.map((list) => `    ${cells(list)}`),
    '  },',
  ].join('\n');
}

function jsBlock({ bounds: b, all, own }) {
  const cells = (list, indent) => `\`\n${wrap(cellWords(list), `${indent}  `)}\n${indent}\`,`;
  return [
    `  bounds: { x0: ${b.x0}, y0: ${b.y0}, x1: ${b.x1}, y1: ${b.y1} },`,
    '  cells: {',
    `    all: ${cells(all, '    ')}`,
    '    poses: [',
    ...own.map((list) => `      ${cells(list, '      ')}`),
    '    ],',
    '  },',
  ].join('\n');
}

// Puts `block` between the two marker lines of a source file, in the file's own line endings.
function fill(file, block) {
  const source = fs.readFileSync(file, 'utf8');
  const marked = /^([^\n]*<generated>[^\n]*\n)[\s\S]*?(^[^\n]*<\/generated>)/m;
  if (!marked.test(source)) throw new Error(`${file} has no <generated> ... </generated> lines`);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  return source.replace(marked, (_, open, close) => `${open}${block.replaceAll('\n', eol)}${eol}${close}`);
}

// What a style's files should hold: [[file, string or Buffer], ...].
export async function styleFiles(id, dirs = STYLE_DIRS) {
  const shape = await import(pathToFileURL(path.join(dirs.shapes, `${id}.mjs`)));
  const js = path.join(dirs.js, `${id}.js`), lua = path.join(dirs.lua, `${id}.lua`);
  const { default: def } = await import(pathToFileURL(js));
  const baked = bakeStyle(shape, def);
  return [
    [js, fill(js, jsBlock(baked))],
    [lua, fill(lua, luaBlock(baked))],
    [path.join(dirs.assets, `${id}.tga`), sheetTga(baked)],
    ...Object.entries(shape.ASSETS || {}).map(([name, { w, h, fn }]) => {
      if (!name.startsWith(`${id}_`)) throw new Error(`${id}.mjs: ${name} does not start with "${id}_"`);
      return [path.join(dirs.assets, `${name}.tga`), encodeTga32(w, h, fn)];
    }),
  ];
}

export const styleIds = (dir = STYLE_DIRS.shapes) => (
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => path.basename(f, '.mjs')).sort() : []
);

export async function writeStyles(ids = styleIds(), dirs = STYLE_DIRS) {
  const written = [];
  for (const id of ids) {
    for (const [file, content] of await styleFiles(id, dirs)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      written.push(file);
    }
  }
  return written;
}
