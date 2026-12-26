// The Uplink Styles as a registry (#144, ADR-0023): which Persona has which one, the same on
// both sides, and every file of a style where it belongs and up to date with its shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PERSONAS } from '../src/context/personas.js';
import { PALETTES, UPLINK_STYLES, beatCells, registerUplinkStyle, uplinkStyle } from '../src/uplink/rune-halo.js';
import { STYLE_DIRS, bakeStyle, styleFiles, styleIds, writeStyles } from '../scripts/style-assets.mjs';
import TEST_BEACON from './fixtures/uplink/test_beacon.js';
import { LuaSession, RUNE_HALO_FILES, STYLE_FILES, TEST_STYLE_FILE, wowMock } from './rune-halo-harness.js';

registerUplinkStyle(TEST_BEACON);

// Personas whose Uplink Style is still to be built. A style ticket deletes its name.
const NOT_BUILT_YET = [
  // #146
  'torga',
  // #147
  'fizzi',
  // #148
  'rizzik',
  // #149
  'sylvara',
  // #150
  'veyra',
  // #151
  'korgath',
  // #152
  'vespera',
];

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'uplink');
const TEST_DIRS = { shapes: FIXTURES, js: FIXTURES, lua: FIXTURES };

const session = () => new LuaSession([...RUNE_HALO_FILES, TEST_STYLE_FILE, 'core/CharKey.lua', 'core/Personas.lua'], wowMock());

test('every Persona has the same Uplink Style on both sides, one that exists there, and no two share one', () => {
  const lua = JSON.parse(session().run(`
    local out = {}
    for _, id in ipairs(ns.Personas.ORDER) do
      local style = ns.Personas.list[id].uplinkStyle
      out[#out + 1] = string.format('"%s":["%s",%s]', id, style, tostring(ns.RuneHalo:Style(style).id == style))
    end
    RESULT = "{" .. table.concat(out, ",") .. "}"`));
  assert.deepEqual(Object.keys(lua).sort(), Object.keys(PERSONAS).sort());
  const taken = new Map();
  for (const [id, persona] of Object.entries(PERSONAS)) {
    if (NOT_BUILT_YET.includes(id)) {
      assert.equal(persona.uplinkStyle, undefined, `${id} has a style now: take it off NOT_BUILT_YET`);
      assert.deepEqual(lua[id], ['titan_halo', true], id);
      continue;
    }
    assert.ok(uplinkStyle(persona.uplinkStyle), `${id}: the companion does not know ${persona.uplinkStyle}`);
    assert.deepEqual(lua[id], [persona.uplinkStyle, true], id);
    assert.equal(taken.get(persona.uplinkStyle), undefined, `${id} and ${taken.get(persona.uplinkStyle)} share a style`);
    taken.set(persona.uplinkStyle, id);
  }
});

test('a missing or unknown uplinkStyle is the Rune Halo', () => {
  assert.equal(session().run(`
    local P, out = ns.Personas, {}
    for i, style in ipairs({ "", 7, "no_such_style", false }) do
      P:Register({ id = "custom", name = "Custom", uplinkStyle = style or nil })
      P.Current = function() return P.list.custom end
      out[i] = ns.RuneHalo:Style().id
    end
    P.Current = function() return { id = "bare" } end
    out[#out + 1] = ns.RuneHalo:Style().id
    ns.Personas = nil
    out[#out + 1] = ns.RuneHalo:Style().id
    RESULT = table.concat(out, ",")`), Array(6).fill('titan_halo').join());
});

test('both sides register the same styles: wireId, revision, bounds, Capstone and every data cell in the same order', () => {
  const s = session();
  const list = s.run(`
    local out = {}
    for _, e in ipairs(ns.RuneHalo:RegisteredStyles()) do out[#out + 1] = e.id .. ":" .. e.wireId end
    RESULT = table.concat(out, ",")`);
  assert.equal(list, [...UPLINK_STYLES].sort((a, b) => a.wireId - b.wireId).map((x) => `${x.id}:${x.wireId}`).join());
  for (const style of UPLINK_STYLES) {
    const [rev, bounds, above, below, ...phases] = s.run(`
      local def = ns.RuneHalo:Style("${style.id}")
      local out = { def.rev, table.concat(def.bounds, ","), table.concat(def.capstone.above, "/"), table.concat(def.capstone.below, "/") }
      for phase = 0, 63 do
        local cells = {}
        for _, sl in ipairs(def.slots(phase, (11 + 7 * phase) % 64)) do
          for _, m in ipairs(sl.mask) do cells[#cells + 1] = (sl.x + m[1]) .. "," .. (sl.y + m[2]) end
        end
        out[#out + 1] = table.concat(cells, " ")
      end
      RESULT = table.concat(out, "\\n")`).split('\n');
    const { x0, y0, x1, y1 } = style.bounds;
    assert.deepEqual([rev, bounds, above, below], [String(style.rev), [x0, y0, x1, y1].join(), style.capstone.above.join('/'), style.capstone.below.join('/')], style.id);
    phases.forEach((cells, phase) => {
      const ours = beatCells({ style: style.id, phase, seed: (11 + 7 * phase) % 64 }).flatMap((sl) => sl.mask.map(([mx, my]) => `${sl.x + mx},${sl.y + my}`)).join(' ');
      assert.ok(cells === ours, `${style.id}: other cells in phase ${phase}`);
    });
  }
});

test('RegisteredStyles and RegisteredPalettes list what there is, and changing a list changes nothing', () => {
  const s = session();
  const read = () => s.run(`
    local out = {}
    for _, e in ipairs(ns.RuneHalo:RegisteredStyles()) do out[#out + 1] = e.id .. "=" .. e.name end
    for _, e in ipairs(ns.RuneHalo:RegisteredPalettes()) do out[#out + 1] = e.id end
    RESULT = table.concat(out, ",")`).split(',');
  const before = read();
  assert.deepEqual([before[0], before.includes('test_beacon=Test Beacon')], ['titan_halo=Rune Halo', true]);
  assert.deepEqual(before.filter((x) => !x.includes('=')), Object.keys(PALETTES).sort());
  s.run(`
    for _, list in ipairs({ ns.RuneHalo:RegisteredStyles(), ns.RuneHalo:RegisteredPalettes() }) do
      list[1].id, list[1].name = "gone", "gone"
      table.remove(list)
    end`);
  assert.deepEqual(read(), before);
});

test('every style has all its files, and its cells, bounds and pictures are what its shape gives', async () => {
  const ids = UPLINK_STYLES.map((x) => x.id).filter((id) => id !== 'titan_halo' && id !== 'test_beacon').sort();
  assert.deepEqual(styleIds(), ids, 'companion/scripts/uplink/<id>.mjs for every style in styles/index.js');
  assert.deepEqual(STYLE_FILES.map((f) => path.basename(f, '.lua')).sort(), ids, 'every style is in the .toc');
  for (const [id, dirs] of [...ids.map((x) => [x, STYLE_DIRS]), ['test_beacon', { ...TEST_DIRS, assets: null }]]) {
    for (const [file, content] of await styleFiles(id, { ...dirs, assets: dirs.assets ?? os.tmpdir() })) {
      if (file.endsWith('.tga') && !dirs.assets) continue; // the test style's pictures aren't checked in
      const same = Buffer.isBuffer(content) ? fs.existsSync(file) && fs.readFileSync(file).equals(content) : fs.readFileSync(file, 'utf8') === content;
      assert.ok(same, `${path.basename(file)} is out of date: run node companion/scripts/gen-rune-assets.mjs ${id}`);
    }
  }
});

test('the generator fills both source files of a new style and draws its outline sheet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uplink-style-'));
  try {
    const dirs = { shapes: dir, js: dir, lua: dir, assets: path.join(dir, 'assets') };
    fs.copyFileSync(path.join(FIXTURES, 'test_beacon.mjs'), path.join(dir, 'test_beacon.mjs'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const ext of ['js', 'lua']) {
      const full = fs.readFileSync(path.join(FIXTURES, `test_beacon.${ext}`), 'utf8');
      const empty = full.replace(/(<generated>[^\n]*\n)[\s\S]*?([^\n]*<\/generated>)/, '$1$2');
      assert.ok(empty.length < full.length / 2);
      fs.writeFileSync(path.join(dir, `test_beacon.${ext}`), empty);
    }
    const written = await writeStyles(['test_beacon'], dirs);
    assert.deepEqual(written.map((f) => path.relative(dir, f).replaceAll('\\', '/')), ['test_beacon.js', 'test_beacon.lua', 'assets/test_beacon.tga', 'assets/test_beacon_ring.tga']);
    for (const ext of ['js', 'lua']) {
      assert.equal(fs.readFileSync(path.join(dir, `test_beacon.${ext}`), 'utf8'), fs.readFileSync(path.join(FIXTURES, `test_beacon.${ext}`), 'utf8'));
    }
    const tga = fs.readFileSync(path.join(dir, 'assets', 'test_beacon.tga'));
    const [w, h] = [tga.readUInt16LE(12), tga.readUInt16LE(14)];
    assert.equal(tga.length, 18 + w * h * 4);
    for (const n of [w, h]) assert.ok(n <= 1024 && Number.isInteger(Math.log2(n)), `${w} x ${h}`);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('on the outline sheet each pose has its cells white, one black cell around them and nothing else', async () => {
  for (const [id, shapes] of [...styleIds().map((x) => [x, STYLE_DIRS.shapes]), ['test_beacon', FIXTURES]]) {
    const shape = await import(new URL(`file:///${path.join(shapes, `${id}.mjs`).replaceAll('\\', '/')}`));
    const { sheet, texels, bounds } = bakeStyle(shape, uplinkStyle(id));
    const all = [...sheet.poses.map(([x, y], pose) => {
      const cells = new Set(shape.cells(pose).map((c) => c.join()));
      return { name: `pose ${pose}`, x, y, w: bounds.x1 - bounds.x0 + 2, h: bounds.y1 - bounds.y0 + 2, left: bounds.x0 - 1, top: bounds.y0 - 1, is: (c, r) => cells.has(`${c},${r}`), drawn: () => true };
    }), (() => {
      const { above, below } = uplinkStyle(id).capstone;
      const row = (r) => (r < 0 ? above[above.length + r] : r > 2 ? below[r - 3] : null);
      return { name: 'Capstone', x: sheet.capstone[0], y: sheet.capstone[1], w: 13, h: above.length + below.length + 5, left: -1, top: -above.length - 1, is: (c, r) => /[#0-3]/.test(row(r)?.[c] ?? '.'), drawn: (r) => r < -1 || r > 3 };
    })()];
    const owner = new Uint8Array(sheet.w * sheet.h);
    all.forEach(({ name, x, y, w, h, left, top, is, drawn }, n) => {
      assert.ok(x + w <= sheet.w && y + h <= sheet.h, `${id} ${name} is on the sheet`);
      for (let ty = 0; ty < h; ty++) {
        for (let tx = 0; tx < w; tx++) {
          const at = (y + ty) * sheet.w + x + tx;
          assert.equal(owner[at], 0, `${id}: ${name} overlaps another tile`);
          owner[at] = n + 1;
          const c = left + tx, r = top + ty;
          const near = [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => is(c + dx, r + dy)));
          const want = !drawn(r) ? 0 : is(c, r) ? 2 : near ? 1 : 0;
          if (texels[at] !== want) assert.fail(`${id} ${name}: texel for cell ${c},${r} is ${texels[at]}, not ${want}`);
        }
      }
    });
  }
});
