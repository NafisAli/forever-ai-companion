// Rune Halo addon renderer (Track 8, #43): transport/RuneHalo.lua under fengari.
//
// Everything here runs the REAL addon Lua. fengari is Lua 5.3, so "green here" is
// not "green in WoW 1.60.1" (ADR-0014 live amendment): the Lua 5.1 sandbox rules
// are enforced statically below, and the WoW behaviours no mock can prove are
// listed in the hand-off notes (live scenarios), not asserted.
//
// Covered: cell goldens vs the prototype-rendered vectors, geometry parity with
// the companion's JS twin, a Lua -> composited pixels -> TGA -> decodeRuneHalo
// round-trip over every golden Beat (both palettes, cellPx 2 and 3), the Opaque
// Core Gate layering/pixel invariants, the pre/hold/gap/post envelope on a fake
// clock, Alt+Z / Move Mode aborts, the DaylightUI and Blizzard movers, slash
// commands, SavedVariables migration and the bundled glow.tga.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { ADDON_NAME, ADDON_SRC } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { writeAddonFiles } from '../src/install.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';
import { RUNE_ASSETS } from '../scripts/gen-rune-assets.mjs';
import { decodeTGA } from '../src/uplink/image.js';
import { decodeGrid, parseFrame } from '../src/uplink/grid.js';
import { PALETTES, TIMINGS, beatCells, capacityBytes, decodeRuneHalo, uplinkStyle } from '../src/uplink/rune-halo.js';
import { encodeTGA, luaSyntaxError } from './helpers.js';
import { DAYLIGHT_MOCK, HEX_LUA, LuaSession, RUNE_HALO_FILES, STYLE_FILES, TEST_STYLE_FILE, compositeRects, parseRects, wowMock } from './rune-halo-harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rune-halo');
const VECTORS = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'vectors.json'), 'utf8'));
const RUNE_HALO_LUA = path.join(ADDON_SRC, 'transport', 'RuneHalo.lua');
const GLOW_PATH = `Interface\\AddOns\\${ADDON_NAME}\\assets\\glow`;
const KEY_CELLS = 61; // 11 ruler + 2 + 8 swatches + 3 signature + 9 belt digits + 28 Compass Rose
const OLD_KEY_CELLS = 50; // what the old goldens list first: the 11x8 Capstone nothing draws any more
const BOUNDS = uplinkStyle('titan_halo').bounds;
const FORMAT_4C = '{ style = ns.RuneHalo:Style("titan_halo"), depth = 4 }';

const session = ({ files = RUNE_HALO_FILES, mock = {}, extra = '', dui = false } = {}) =>
  new LuaSession(files, `${wowMock(mock)}\n${HEX_LUA}\n${dui ? DAYLIGHT_MOCK : ''}\n${extra}`);

const luaStr = (s) => JSON.stringify(s);
// A Move Mode preview whose style isn't ready is built over the next frames.
const PREVIEW_UP = 'for _ = 1, 30 do TICK(1 / 60) end';

// ---------------------------------------------------------------- 1. goldens

test('at 4c the Lua data cells match the old golden vectors: every glyph where it was, every data symbol the same', () => {
  const beats = [];
  for (const c of VECTORS.cases) {
    for (const b of c.beats) if (b.cells) beats.push({ name: `${c.name}.b${b.index}`, hex: b.frameHex, j: b.index, golden: b.cells.split(';') });
  }
  assert.ok(beats.length >= 10, 'goldens with cells');
  const s = session();
  const list = beats.map((b) => `{ hex = ${luaStr(b.hex)}, j = ${b.j} }`).join(',');
  const out = s.run(`
    local lines = {}
    for _, b in ipairs({ ${list} }) do
      local built = ns.RuneHalo:BuildBeat(FROM_HEX(b.hex), b.j, nil, ${FORMAT_4C})
      local cells = {}
      for _, sl in ipairs(built.slots) do
        local mask = ns.RuneHalo.GlyphMask(sl.glyph)
        for idx, sym in ipairs(sl.syms) do
          local m = mask[idx]
          cells[#cells + 1] = string.format("%d,%d,%d", sl.x + m[1], sl.y + m[2], sym)
        end
      end
      lines[#lines + 1] = table.concat(cells, ";")
    end
    RESULT = table.concat(lines, "\\n")
  `).split('\n');
  assert.equal(out.length, beats.length);
  beats.forEach((b, i) => {
    const ours = out[i].split(';');
    const golden = b.golden.slice(OLD_KEY_CELLS);
    assert.equal(ours.length, golden.length, `${b.name}: painted cell count`);
    // Strokes: positions always; symbols for the cells that carry frame bits.
    const dataCells = Math.ceil((8 * (b.hex.length / 2)) / 2);
    for (let n = 0; n < ours.length; n++) {
      const [ox, oy, ov] = ours[n].split(',');
      const [gx, gy, gv] = golden[n].split(',');
      assert.equal(`${ox},${oy}`, `${gx},${gy}`, `${b.name}: stroke cell ${n} position`);
      if (n < dataCells) assert.equal(ov, gv, `${b.name}: data cell ${n} symbol`);
    }
  });
});

test('CapacityBytes(j) equals the JS twin for Beats 0..40', () => {
  const s = session();
  for (const [depth, first] of [[4, 359], [8, 539]]) {
    const caps = s.run(`ns.RuneHalo:SetDepth(${depth}); local o = {}; for j = 0, 40 do o[#o + 1] = ns.RuneHalo:CapacityBytes(j) end; RESULT = table.concat(o, ",")`).split(',').map(Number);
    assert.deepEqual(caps, Array.from({ length: 41 }, (_, j) => capacityBytes(j, { depth })));
    assert.equal(caps[0], first, `${depth}c`);
  }
});

test('Lua geometry equals beatCells() cell for cell across 64 phases x 8 seeds, and the bounds', () => {
  const seeds = [0, 11, 18, 25, 37, 44, 51, 63];
  const s = session();
  const out = s.run(`
    local seeds = { ${seeds.join(',')} }
    local out = {}
    for phase = 0, 63 do
      for _, seed in ipairs(seeds) do
        local hash = 0
        for _, sl in ipairs(ns.RuneHalo:Style("titan_halo").slots(phase, seed)) do
          hash = (hash * 31 + sl.x * 131 + sl.y * 7 + sl.glyph + #sl.mask) % 1000003
          for _, m in ipairs(sl.mask) do hash = (hash * 31 + m[1] * 17 + m[2]) % 1000003 end
        end
        out[#out + 1] = hash
      end
    end
    RESULT = table.concat(out, ",")
  `).split(',').map(Number);
  const mod = (n) => ((n % 1000003) + 1000003) % 1000003; // Lua's % is never negative
  const expected = [];
  for (let phase = 0; phase < 64; phase++) {
    for (const seed of seeds) {
      let hash = 0;
      for (const sl of beatCells({ style: 'titan_halo', phase, seed })) {
        hash = mod(hash * 31 + sl.x * 131 + sl.y * 7 + sl.glyph + sl.mask.length);
        for (const [mx, my] of sl.mask) hash = mod(hash * 31 + mx * 17 + my);
      }
      expected.push(hash);
    }
  }
  assert.deepEqual(out, expected);

  const bounds = s.run('RESULT = table.concat(ns.RuneHalo:Style("titan_halo").bounds, ",")').split(',').map(Number);
  assert.deepEqual(bounds, [BOUNDS.x0, BOUNDS.y0, BOUNDS.x1, BOUNDS.y1]);
  assert.deepEqual(bounds, [-46, -47, 56, 55], 'one box for every Beat');
});

test('BuildBeat calls step() as it works (once per glyph slot) and builds nothing palette-dependent', () => {
  const s = session();
  const out = s.run(`
    local n = 0
    local built = ns.RuneHalo:BuildBeat("hello", 3, function() n = n + 1 end)
    RESULT = n .. "|" .. built.j .. "|" .. built.h.phase .. "|" .. built.h.seed .. "|" .. #built.slots .. "|" .. #built.key
  `);
  assert.equal(out, `16|3|3|${(11 + 21) % 64}|16|${KEY_CELLS}`);
});

// ------------------------------------------------------ 2. pixel round-trip

// Plays `list` of built Beats on a fake clock and returns, per hold, the composited
// halo dump taken on the third rendered hold frame, plus per-tick phase/overlay data.
function playAndCapture(s, { dt = 0.04, maxTicks = 2000 } = {}) {
  const dumps = [];
  const ticks = [];
  let prevOverlay = 0;
  let holdFrame = 0;
  for (let i = 0; i < maxTicks; i++) {
    const [overlay, phase, done] = s.run(`
      TICK(${dt})
      local p = ns.RuneHalo.playing
      RESULT = VISIBLE_COUNT("OVERLAY") .. "," .. (p and p.phase or "done") .. "," .. #DONE
    `).split(',');
    const ov = Number(overlay);
    ticks.push({ overlay: ov, phase });
    if (ov > 0) {
      holdFrame = prevOverlay > 0 ? holdFrame + 1 : 1;
      if (holdFrame === 3) dumps.push(s.run('RESULT = DUMP_HALO()'));
    } else holdFrame = 0;
    prevOverlay = ov;
    if (Number(done) > 0) break;
  }
  return { dumps, ticks };
}

const ROUND_TRIP_ENVS = [
  { cellPx: 2, mock: { physW: 1920, physH: 1080 } },
  { cellPx: 2, depth: 4, mock: { physW: 1920, physH: 1080 } },
  { cellPx: 3, mock: { physW: 3840, physH: 2160 } },
  // Cell 4 has no golden render of its own: the cell-3 Beats are drawn at runeCellPx = 4
  // (the goldens are synthetic fengari renders too), at 1080p and at 4K.
  // The C++ capture crop scaling (kCrop * cell) is NOT exercised here; only the live check proves it.
  { cellPx: 4, goldenCell: 3, db: '{ runeCellPx = 4 }', mock: { physW: 1920, physH: 1080 } },
  // All cell-2 goldens (incl. the 8-Beat turn1 and rizzik4) re-rendered at cell 4: more phases and seeds for the ruler flip gaps.
  { cellPx: 4, goldenCell: 2, db: '{ runeCellPx = 4 }', mock: { physW: 1920, physH: 1080 } },
  { cellPx: 4, goldenCell: 3, db: '{ runeCellPx = 4 }', mock: { physW: 3840, physH: 2160 } },
  { cellPx: 2, goldenCell: 3, db: '{ runeCellPx = 2 }', mock: { physW: 3840, physH: 2160 } },
  { cellPx: 3, goldenCell: 2, db: '{ runeCellPx = 3 }', mock: { physW: 1920, physH: 1080 } },
];

for (const env of ROUND_TRIP_ENVS) {
  test(`every golden Beat rendered by Play() decodes byte-for-byte (${env.depth || 8}c, cellPx ${env.cellPx}${env.db ? ' via runeCellPx' : ''}, ${env.mock.physH}p)`, () => {
    const cases = VECTORS.cases.filter((c) => c.cellPx === (env.goldenCell || env.cellPx));
    assert.ok(cases.length > 0);
    const s = session({ mock: env.mock });
    if (env.db) s.run(`ns.db = ${env.db}`);
    if (env.depth) s.run(`ns.RuneHalo:SetDepth(${env.depth})`);
    for (const c of cases) {
      const persona = c.palette === 'rizzik4' ? 'rizzik' : 'fizzi';
      const beats = c.beats.map((b) => `{ hex = ${luaStr(b.frameHex)}, j = ${b.index} }`).join(',');
      const started = s.run(`
        SET_PERSONA(${luaStr(persona)})
        DONE = {}
        local list = {}
        for i, b in ipairs({ ${beats} }) do list[i] = ns.RuneHalo:BuildBeat(FROM_HEX(b.hex), b.j) end
        local ok, why = ns.RuneHalo:Play(list, { onDone = function(ok2, reason) DONE[#DONE + 1] = tostring(ok2) end })
        RESULT = tostring(ok) .. "," .. tostring(why)
      `);
      assert.equal(started, 'true,nil', c.name);
      const { dumps, ticks } = playAndCapture(s);
      assert.equal(dumps.length, c.beats.length, `${c.name}: one hold per Beat`);
      // The Opaque Core Gate: a read cell (OVERLAY) is visible exactly during hold.
      for (const t of ticks) assert.equal(t.overlay > 0, t.phase === 'hold', `${c.name}: read cells only in hold (phase ${t.phase})`);

      c.beats.forEach((b, i) => {
        const rects = parseRects(dumps[i]);
        const img = decodeTGA(encodeTGA(compositeRects(rects, env.mock.physW, env.mock.physH)));
        const res = decodeRuneHalo(img);
        assert.ok(res, `${c.name}.b${b.index}: Capstone found`);
        const frame = Buffer.from(b.frameHex, 'hex');
        assert.equal(res.cell, env.cellPx, `${c.name}.b${b.index}: cell size`);
        assert.deepEqual([res.header.depth, res.header.phase, res.header.seed], [env.depth || 8, b.index, b.seed]);
        assert.deepEqual(Buffer.from(res.bytes.subarray(0, frame.length)), frame, `${c.name}.b${b.index}: frame bytes`);
        assert.deepEqual(parseFrame(res.bytes), parseFrame(frame), `${c.name}.b${b.index}: parseFrame payload`);
      });
      const done = s.run('RESULT = table.concat(DONE, ",")');
      assert.equal(done, 'true', `${c.name}: onDone(true) exactly once`);
      assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsPlaying())'), 'false');
    }
  });
}

test('runeCellPx 2/3/4 overrides CellPx(); anything else (or nil) is Auto', () => {
  const at = (physH, db) => session({ mock: { physW: Math.round((physH * 16) / 9), physH } }).run(`ns.db = ${db}; RESULT = ns.RuneHalo:CellPx() .. "," .. tostring(ns.RuneHalo:GetSize())`);
  assert.equal(at(1080, '{}'), '2,nil');
  assert.equal(at(2160, '{}'), '3,nil');
  assert.equal(at(1080, '{ runeCellPx = 4 }'), '4,4');
  assert.equal(at(2160, '{ runeCellPx = 2 }'), '2,2');
  assert.equal(at(1080, '{ runeCellPx = 3 }'), '3,3');
  for (const bad of ['1', '5', '2.5', '"3"', '{}', 'true', '0/0']) assert.equal(at(1080, `{ runeCellPx = ${bad} }`), '2,nil', bad);
  assert.equal(session().run('ns.db = nil; RESULT = ns.RuneHalo:CellPx()'), '2', 'no db is Auto');
});

test('CycleSize goes Auto -> Small -> Normal -> Large -> Auto and resizes the anchor', () => {
  const s = session({ dui: true });
  s.run('ns.db = {}; ns.RuneHalo:InitDaylightMover()');
  const seq = [];
  for (let i = 0; i < 5; i++) seq.push(s.run('ns.RuneHalo:CycleSize(); RESULT = tostring(ns.db.runeCellPx) .. "," .. ns.RuneHalo.duiAnchor:GetWidth()'));
  assert.deepEqual(seq.map((x) => x.split(',')[0]), ['2', '3', '4', 'nil', '2']);
  const widths = seq.map((x) => Number(x.split(',')[1]));
  assert.ok(widths[0] < widths[1] && widths[1] < widths[2], 'anchor grows with the size');
  assert.equal(widths[3], widths[0], 'Auto at 1080p is cell 2 again');
});

test('MigrateSettings drops an invalid runeCellPx and keeps 2, 3 and 4', () => {
  const s = session();
  const run = (v) => s.run(`ns.db = { runeCellPx = ${v} }; ns.RuneHalo:MigrateSettings(); RESULT = tostring(ns.db.runeCellPx)`);
  for (const ok of ['2', '3', '4']) assert.equal(run(ok), ok);
  for (const bad of ['1', '5', '0', '-3', '3.5', '"4"', '{}', 'false', '1/0']) assert.equal(run(bad), 'nil', bad);
});

test('the halo origin stays inside the viewport, padPx clear, at cell 4 near every edge (1080p and 4K)', () => {
  const pad = 3 * 4 + 12;
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]];
  for (const [W, H] of [[1920, 1080], [3840, 2160]]) {
    const s = session({ mock: { physW: W, physH: H } });
    const b = BOUNDS;
    for (const [nx, ny] of corners) {
      s.run(`ns.db = { moverX = ${nx}, moverY = ${ny}, runeCellPx = 4 }`);
      const [kx, ky] = s.run(`local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), ns.RuneHalo:CellPx()); RESULT = kx .. "," .. ky`).split(',').map(Number);
      assert.ok(kx + b.x0 * 4 >= pad && kx + b.x1 * 4 <= W - pad, `${W}p x at (${nx},${ny}): ${kx}`);
      assert.ok(ky + b.y0 * 4 >= pad && ky + b.y1 * 4 <= H - pad, `${W}p y at (${nx},${ny}): ${ky}`);
    }
    s.run('ns.db = { moverX = 0.0, moverY = 1.0, runeCellPx = 4 }');
    const [kx, ky] = s.run(`local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 4); RESULT = kx .. "," .. ky`).split(',').map(Number);
    assert.equal(kx, pad - b.x0 * 4, `${W}p clamps to the left pad`);
    assert.equal(ky, H - pad - b.y1 * 4, `${W}p clamps to the bottom pad`);
  }
});

test('a burst in flight keeps its own cell size when the size changes mid-play', () => {
  const s = session();
  s.run('ns.db = { runeCellPx = 3 }');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {}))'), 'true');
  s.run('ns.RuneHalo:SetSize(4)');
  assert.equal(s.run('RESULT = ns.RuneHalo.playing.cellPx .. "," .. ns.RuneHalo:CellPx()'), '3,4');
});

// ------------------------------------- 3. layering, pixels and frame invariants

test('Opaque Core Gate: strata, level, click-through, layers, alpha 1.0 and integer physical pixels', () => {
  for (const [persona, pal] of [['fizzi', PALETTES.cyan], ['rizzik', PALETTES.crimson]]) {
    const s = session();
    s.run(`SET_PERSONA(${luaStr(persona)})`);
    s.run('ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat(FROM_HEX("46414e01"), 0) }, {})');
    // pre: no read cell; then into the third hold frame.
    let dump = '';
    let sawPre = false;
    for (let i = 0; i < 200 && !dump; i++) {
      const [ov, phase] = s.run('TICK(0.04); local p = ns.RuneHalo.playing; RESULT = VISIBLE_COUNT("OVERLAY") .. "," .. (p and p.phase or "done")').split(',');
      if (phase === 'pre') { sawPre = true; assert.equal(ov, '0'); }
      if (phase === 'hold' && Number(ov) > 0 && s.run('RESULT = ns.RuneHalo.playing.holdFrames') === '3') dump = s.run('RESULT = DUMP_HALO()');
    }
    assert.ok(sawPre && dump, 'reached the third hold frame');

    const frame = s.run(`
      local r = ns.RuneHalo.root
      RESULT = table.concat({ tostring(r:GetParent() == UIParent), r:GetFrameStrata(), r:GetFrameLevel(), tostring(r:IsMouseEnabled()), r:GetName() }, "|")`);
    assert.equal(frame, `true|TOOLTIP|9000|false|${ADDON_NAME}RuneHalo`);

    const rects = parseRects(dump);
    const overlay = rects.filter((r) => r.layer === 4);
    const border = rects.filter((r) => r.layer === 2);
    const back = rects.filter((r) => r.layer === 1);
    assert.equal(rects.length, overlay.length + border.length + back.length, 'only BACKGROUND, BORDER and OVERLAY are used');
    // 16 glyph outlines + the Capstone's backing and contour; two glows, the rings and two mote wheels.
    assert.ok(overlay.length >= KEY_CELLS + 4 && border.length === 16 + 2 && back.length === 5);

    const swatches = new Set(pal.swatches.map((c) => c.join(',')));
    const white = pal.swatches[3].join(',');
    for (const r of overlay) {
      assert.equal(r.a, 1, 'read cells at alpha exactly 1.0');
      for (const v of [r.x, r.y, r.w, r.h]) assert.ok(Math.abs(v - Math.round(v)) < 1e-6, `integer physical pixel (${v})`);
      assert.equal(r.w, 2); assert.equal(r.h, 2);
      const rgb = [r.r, r.g, r.b].map((v) => Math.round(v * 255)).join(',');
      assert.ok(swatches.has(rgb) || rgb === '8,9,11', `palette colour ${rgb} (${persona})`);
    }
    assert.ok(overlay.some((r) => [r.r, r.g, r.b].map((v) => Math.round(v * 255)).join(',') === white), 'ruler W is the palette white');
    for (const r of border) {
      for (const v of [r.x, r.y, r.w, r.h]) assert.ok(Math.abs(v - Math.round(v)) < 1e-6, 'outlines sit on integer pixels too');
      assert.deepEqual([r.r, r.g, r.b].map((v) => Math.round(v * 255)), [8, 9, 11], 'engraved dark outline');
      assert.ok(r.a < 1);
    }
    for (const r of back) assert.equal(r.blend, 'ADD', 'glow/motes are additive');

    const glowOk = s.run(`
      local bad = 0
      WALK_HALO_TEXTURES(function(t, f)
        if t._shown and IS_VISIBLE(f) and (t._blend == "ADD") ~= (t._layer == "BACKGROUND") then bad = bad + 1 end
      end)
      RESULT = bad`);
    assert.equal(glowOk, '0', 'the additive ornaments, and nothing else, are on BACKGROUND');

    // Origin: halo centre at (0.50, 0.24) of 1920x1080 -> the ruler starts with a white cell at
    // (950, 251), then a dark one.
    const rgbAt = (x, y) => { const c = overlay.find((r) => r.x === x && r.y === y); return c && [c.r, c.g, c.b].map((v) => Math.round(v * 255)).join(','); };
    assert.equal(rgbAt(960 - 5 * 2, Math.round(1080 * 0.24) - 4 * 2), white, 'ruler starts with W at the Capstone origin');
    assert.equal(rgbAt(960 - 5 * 2 + 2, Math.round(1080 * 0.24) - 4 * 2), '8,9,11', '...then D');
    // Outlines are strictly below read cells: no OVERLAY cell shares a layer with them.
    assert.ok(Math.max(...border.map((r) => r.layer)) < Math.min(...overlay.map((r) => r.layer)));
  }
});

test('cellPx is 2, or 3 once the physical screen height reaches 2160', () => {
  const sizes = (physH) => session({ mock: { physW: Math.round((physH * 16) / 9), physH } }).run('RESULT = ns.RuneHalo:CellPx()');
  assert.equal(sizes(1080), '2');
  assert.equal(sizes(1440), '2');
  assert.equal(sizes(2159), '2');
  assert.equal(sizes(2160), '3');
  assert.equal(sizes(2880), '3');
});

test('each of the eight Personas casts in its own colours', () => {
  const s = session({ files: ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Personas.lua', 'ui/Theme.lua', 'transport/RuneHalo.lua'] });
  s.run('UnitName = function() return "Sharp" end; GetRealmName = function() return "Forever" end; UnitFactionGroup = function() return "Alliance" end; ns.db = {}');

  const sampleBeat = VECTORS.cases.find((c) => c.cellPx === 2).beats[0];
  const sampleFrame = Buffer.from(sampleBeat.frameHex, 'hex');
  const expectedByPersona = {
    fizzi: 'cyan', rizzik: 'crimson', bram: 'gold', sylvara: 'emerald',
    veyra: 'sapphire', korgath: 'forge', vespera: 'amethyst', torga: 'beadwork',
  };
  for (const [pid, palId] of Object.entries(expectedByPersona)) {
    assert.equal(s.run(`ns.Personas:Set(${luaStr(pid)}); RESULT = ns.RuneHalo:Palette().id`), palId, `${pid} -> ${palId}`);
    s.run(`
      DONE = {}
      ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat(FROM_HEX(${luaStr(sampleBeat.frameHex)}), ${sampleBeat.index}) }, {
        onDone = function(ok) DONE[#DONE + 1] = tostring(ok) end,
      })
    `);
    const { dumps } = playAndCapture(s);
    assert.equal(dumps.length, 1, `${pid}: 1 hold captured`);
    const rects = parseRects(dumps[0]);
    const painted = new Set(rects.filter((r) => r.layer === 4).map((r) => [r.r, r.g, r.b].map((v) => Math.round(v * 255)).join(',')));
    const own = [...PALETTES[palId].swatches.map((c) => c.join(',')), '8,9,11'];
    assert.deepEqual([...painted].sort(), own.sort(), `${pid}: read cells use the eight colours of ${palId}`);
    const dec = decodeRuneHalo(decodeTGA(encodeTGA(compositeRects(rects, 1920, 1080))));
    assert.ok(dec, `${pid}: Capstone located & decoded`);
    assert.equal(dec.cell, 2, `${pid}: cellPx`);
    assert.deepEqual(Buffer.from(dec.bytes.subarray(0, sampleFrame.length)), sampleFrame, `${pid}: frame bytes`);
    assert.deepEqual(parseFrame(dec.bytes), parseFrame(sampleFrame), `${pid}: payload`);
  }

  // A missing or unknown palette falls back to cyan.
  assert.equal(s.run('RESULT = ns.Personas:Register({ id = "custom", name = "Custom" }).palette'), 'cyan');
  assert.equal(s.run('SET_PERSONA("custom", "nonexistent"); RESULT = ns.RuneHalo:Palette().id'), 'cyan');
  assert.equal(s.run('ns.Personas = { Current = function() return { id = "custom" } end }; RESULT = ns.RuneHalo:Palette().id'), 'cyan');
});

// ------------------------------------------------------------- 4. envelope

function envelope(dt, nBeats) {
  const s = session();
  // Warmed up, as in the game: a cast whose style isn't ready waits for it before `pre`.
  s.run(`
    ns.RuneHalo:Warmup()
    while not ns.RuneHalo.warmed do TICK(1 / 60) end
    DONE = {}
    local list = {}
    for j = 0, ${nBeats - 1} do list[#list + 1] = ns.RuneHalo:BuildBeat("x", j) end
    ns.RuneHalo:Play(list, { onDone = function(ok, why) DONE[#DONE + 1] = tostring(ok) .. ":" .. tostring(why) end })`);
  const trace = [];
  let t = 0;
  for (let i = 0; i < 4000; i++) {
    t += dt;
    const [phase, beat, holdFrames, done] = s.run(`
      TICK(${dt})
      local p = ns.RuneHalo.playing
      RESULT = (p and p.phase or "done") .. "," .. (p and p.beat or 0) .. "," .. (p and p.holdFrames or 0) .. "," .. #DONE`).split(',');
    trace.push({ t, phase, beat: Number(beat), holdFrames: Number(holdFrames) });
    if (Number(done) > 0) break;
  }
  return { trace, done: s.run('RESULT = table.concat(DONE, ",")') };
}

// Runs of (phase, beat) in `trace` with their real duration: from the first tick of the
// run (Play() itself for `pre`) to the first tick of the next run.
function runs(trace) {
  const out = [];
  for (const tk of trace) {
    const last = out[out.length - 1];
    if (last && last.phase === tk.phase && last.beat === tk.beat) last.frames++;
    else out.push({ phase: tk.phase, beat: tk.beat, frames: 1, start: tk.t });
  }
  out[0].start = 0;
  for (let i = 0; i < out.length - 1; i++) out[i].dur = out[i + 1].start - out[i].start;
  return out;
}

test('envelope on a fake 60 fps clock: pre 0.22, hold 0.26 (>= 4 frames), gap 0.10, post 0.28', () => {
  const dt = 1 / 60;
  for (const n of [1, 2, 3]) {
    const { trace, done } = envelope(dt, n);
    assert.equal(done, 'true:nil', `${n} Beat(s): onDone(true) once`);
    const r = runs(trace).filter((x) => x.phase !== 'done');
    const names = r.map((x) => x.phase);
    const expected = ['pre'];
    for (let b = 1; b <= n; b++) { if (b > 1) expected.push('gap'); expected.push('hold'); }
    expected.push('post');
    assert.deepEqual(names, expected);
    const slack = 2 * dt;
    for (const x of r) {
      const want = { pre: TIMINGS.preMs, hold: TIMINGS.holdMs, gap: TIMINGS.gapMs, post: TIMINGS.postMs }[x.phase] / 1000;
      assert.ok(x.dur >= want - 1e-9 && x.dur <= want + slack, `${x.phase} ${x.dur.toFixed(3)} s vs ${want} s`);
      if (x.phase === 'hold') assert.ok(x.frames >= TIMINGS.holdMinFrames);
    }
    const total = trace[trace.length - 1].t;
    const nominal = 0.22 + 0.26 * n + 0.1 * (n - 1) + 0.28; // 0.76, 1.12, 1.48
    assert.ok(total >= nominal - 1e-9 && total <= nominal + (2 * n + 2) * dt, `${n} Beat(s): ${total.toFixed(3)} s vs ~${nominal.toFixed(2)} s`);
  }
});

test('a slow frame rate stretches the hold to at least 4 rendered frames', () => {
  for (const dt of [0.1, 0.07, 0.25]) {
    const { trace, done } = envelope(dt, 2);
    assert.equal(done, 'true:nil');
    const holds = runs(trace).filter((x) => x.phase === 'hold');
    assert.equal(holds.length, 2);
    for (const h of holds) assert.ok(h.frames >= 4, `dt ${dt}: hold drew ${h.frames} frames`);
  }
});

// ---------------------------------------------- 5. aborts and onDone semantics

const PLAY_TWO = `
  DONE = {}
  local list = { ns.RuneHalo:BuildBeat("a", 0), ns.RuneHalo:BuildBeat("b", 1) }
  PLAY_OK, PLAY_WHY = ns.RuneHalo:Play(list, { onDone = function(ok, why) DONE[#DONE + 1] = tostring(ok) .. ":" .. tostring(why) end })
`;
const toHold = (s) => { for (let i = 0; i < 100 && s.run('RESULT = VISIBLE_COUNT("OVERLAY")') === '0'; i++) s.run('TICK(0.04)'); };

test('Alt+Z (UIParent hidden) aborts with "hidden" while the playback driver keeps running', () => {
  const s = session();
  s.run(PLAY_TWO);
  toHold(s);
  assert.ok(Number(s.run('RESULT = VISIBLE_COUNT("OVERLAY")')) > 0);
  // The driver must not hang off UIParent, or it would stop ticking with it.
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.driver:GetParent())'), 'nil');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.root:GetParent() == UIParent)'), 'true');
  // Sanity of the mock: a frame under UIParent really goes silent when it is hidden.
  const out = s.run(`
    local probe = CreateFrame("Frame", nil, UIParent)
    PROBE_TICKS = 0
    probe:SetScript("OnUpdate", function() PROBE_TICKS = PROBE_TICKS + 1 end)
    UIParent:Hide()
    TICK(0.016)
    RESULT = PROBE_TICKS .. "|" .. table.concat(DONE, ",") .. "|" .. tostring(ns.RuneHalo:IsPlaying()) .. "|" .. VISIBLE_COUNT("OVERLAY")`);
  assert.equal(out, '0|false:hidden|false|0');
  assert.equal(s.run('TICK(0.5); TICK(0.5); RESULT = #DONE'), '1', 'onDone fired exactly once');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.driver._scripts.OnUpdate)'), 'nil', 'driver stopped');
  // And it refuses to start while hidden.
  assert.equal(s.run('RESULT = tostring(select(2, ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {})))'), 'hidden');
  s.run('UIParent:Show()');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {}))'), 'true');
});

test('Move Mode aborts playback with "movemode", refuses new plays and tells the listeners', () => {
  const s = session();
  s.run(`
    ns.db = {}
    EVENTS = {}
    ns.RuneHalo:OnMoveModeChanged(function(on) EVENTS[#EVENTS + 1] = "a" .. tostring(on) end)
    ns.RuneHalo:OnMoveModeChanged(function(on) EVENTS[#EVENTS + 1] = "b" .. tostring(on) end)`);
  s.run(PLAY_TWO);
  toHold(s);
  s.run('ns.RuneHalo:SetMoveMode(true)');
  assert.equal(s.run('RESULT = table.concat(DONE, ",") .. "|" .. table.concat(EVENTS, ",") .. "|" .. tostring(ns.RuneHalo:IsMoveMode()) .. "|" .. tostring(ns.RuneHalo:IsPlaying())'),
    'false:movemode|atrue,btrue|true|false');
  // Playback is refused while moving...
  assert.equal(s.run('RESULT = tostring(select(2, ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {})))'), 'movemode');
  // ...and a repeated toggle doesn't re-notify.
  s.run('ns.RuneHalo:SetMoveMode(true)');
  assert.equal(s.run('RESULT = #EVENTS'), '2');
  s.run('ns.RuneHalo:SetMoveMode(false)');
  assert.equal(s.run('RESULT = table.concat(EVENTS, ",") .. "|" .. tostring(ns.RuneHalo:IsMoveMode())'), 'atrue,btrue,afalse,bfalse|false');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {}))'), 'true');
});

test('onDone fires exactly once on every path (finish, Stop, double Stop, late Stop, re-entrant Play)', () => {
  const s = session();
  // finish
  s.run(PLAY_TWO);
  s.run('for i = 1, 200 do TICK(0.05) end');
  assert.equal(s.run('RESULT = table.concat(DONE, ",")'), 'true:nil');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Stop("late"))'), 'false');
  assert.equal(s.run('RESULT = #DONE'), '1', 'a Stop after the end does not call onDone again');
  // Stop mid-play, twice
  s.run(PLAY_TWO);
  toHold(s);
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Stop("user"))'), 'true');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Stop("user again"))'), 'false');
  assert.equal(s.run('RESULT = table.concat(DONE, ",") .. "|" .. VISIBLE_COUNT("OVERLAY")'), 'false:user|0', 'read cells vanish');
  s.run('for i = 1, 20 do TICK(0.05) end');
  assert.equal(s.run('RESULT = #DONE'), '1');
  // A second Play while one runs is refused and never touches the first callback.
  s.run(PLAY_TWO);
  assert.equal(s.run('RESULT = tostring(select(2, ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("c", 0) }, { onDone = function() DONE[#DONE + 1] = "second" end })))'), 'playing');
  s.run('ns.RuneHalo:Stop("x")');
  assert.equal(s.run('RESULT = table.concat(DONE, ",")'), 'false:x');
  // onDone may start the next Play (retransmit rounds do this).
  s.run(`
    DONE = {}
    local second = { ns.RuneHalo:BuildBeat("z", 0) }
    ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, { onDone = function(ok)
      DONE[#DONE + 1] = "first:" .. tostring(ok)
      ns.RuneHalo:Play(second, { onDone = function(ok2) DONE[#DONE + 1] = "second:" .. tostring(ok2) end })
    end })
    for i = 1, 300 do TICK(0.05) end`);
  assert.equal(s.run('RESULT = table.concat(DONE, ",")'), 'first:true,second:true');
  // empty lists are refused
  assert.equal(s.run('RESULT = tostring(select(2, ns.RuneHalo:Play({}, {})))'), 'empty');
});

test('Warmup builds the pre-laid-out rig over several frames and Play then creates no new textures', () => {
  const s = session();
  s.run('ns.RuneHalo:Warmup()');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.warmed)'), 'nil');
  for (let i = 0; i < 60 && s.run('RESULT = tostring(ns.RuneHalo.warmed)') !== 'true'; i++) s.run('TICK(0.016)');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.warmed)'), 'true');
  const before = s.run('RESULT = TOTAL_HALO_TEXTURES()');
  assert.ok(Number(before) >= 2200);
  s.run('ns.RuneHalo:Warmup()'); // idempotent
  s.run(PLAY_TWO);
  s.run('for i = 1, 100 do TICK(0.05) end');
  assert.equal(s.run('RESULT = TOTAL_HALO_TEXTURES()'), before);
  assert.equal(s.run('RESULT = table.concat(DONE, ",")'), 'true:nil');
});

// -------------------------------------------------------------- 6. movers

test('DaylightUI: RegisterMover("uplink", "Companion Visual Uplink"), UnlockChanged preview, scale reset on lock', () => {
  const s = session({ dui: true });
  s.run(`
    ns.db = {}
    EVENTS = {}
    ns.RuneHalo:OnMoveModeChanged(function(on) EVENTS[#EVENTS + 1] = tostring(on) end)`);
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:InitDaylightMover())'), 'true');
  const pxToUi = 1 / 0.7111111;
  const defaultY = -Math.floor(1080 * 0.24 * pxToUi + 0.5);
  const reg = JSON.parse(s.run(`
    local r = DUI.reg
    RESULT = '{"name":"' .. DUI.forName .. '","key":"' .. r.key .. '","label":"' .. r.label .. '","isAnchor":' .. tostring(r.frame == ns.RuneHalo.duiAnchor) ..
      ',"def":["' .. r.def[1] .. '",' .. tostring(r.def[2] == UIParent) .. ',"' .. r.def[3] .. '",' .. r.def[4] .. ',' .. r.def[5] .. ']' ..
      ',"plugin":' .. DUI.pluginCalls .. ',"on":"' .. DUI.onCalls[1].ev .. '","owner":"' .. tostring(DUI.onCalls[1].owner) .. '"' ..
      ',"strata":"' .. r.frame:GetFrameStrata() .. '","mouse":' .. tostring(r.frame:IsMouseEnabled()) .. ',"level":' .. r.frame:GetFrameLevel() .. '}'`));
  assert.deepEqual(reg, {
    name: ADDON_NAME, key: 'uplink', label: 'Companion Visual Uplink', isAnchor: true,
    def: ['CENTER', true, 'TOP', 0, defaultY], plugin: 0, on: 'UnlockChanged', owner: ADDON_NAME,
    strata: 'TOOLTIP', mouse: false, level: 8999,
  });
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:InitDaylightMover())'), 'true', 'idempotent');
  assert.equal(s.run('RESULT = #DUI.onCalls'), '1');

  // Unlock: a hold preview shows, playback is refused, listeners hear it.
  s.run('DUI.unlockCb(true)');
  s.run(PREVIEW_UP);
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsMoveMode()) .. "|" .. table.concat(EVENTS, ",") .. "|" .. tostring(ns.RuneHalo.root:IsShown())'), 'true|true|true');
  assert.ok(Number(s.run('RESULT = VISIBLE_COUNT("OVERLAY")')) >= KEY_CELLS, 'hold preview with opaque read cells');
  assert.equal(s.run('RESULT = tostring(select(2, ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {})))'), 'movemode');
  // The preview follows the mover: move the anchor to (0.30, 0.60).
  s.run(`
    local a = ns.RuneHalo.duiAnchor
    local eff = a:GetEffectiveScale()
    a._cx, a._cy = (0.30 * PHYS_W) / eff, (PHYS_H - 0.60 * PHYS_H) / eff
    TICK(0.05)`);
  const prev = parseRects(s.run('RESULT = DUMP_HALO()')).filter((r) => r.layer === 4);
  assert.ok(prev.some((r) => r.x === Math.round(1920 * 0.3) - 5 * 2 && r.y === Math.round(1080 * 0.6) - 4 * 2), 'Capstone origin follows the mover');

  // Lock after a wheel scale: reset to exactly 1.0 and hide the preview.
  s.run('ns.RuneHalo.duiAnchor._scale = 1.4; DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = #DUI.scaleCalls .. "|" .. DUI.scaleCalls[1].key .. "|" .. DUI.scaleCalls[1].s'), '1|uplink|1');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsMoveMode()) .. "|" .. table.concat(EVENTS, ",") .. "|" .. tostring(ns.RuneHalo.root:IsShown()) .. "|" .. VISIBLE_COUNT("OVERLAY")'), 'false|true,false|false|0');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.previewDriver._scripts.OnUpdate)'), 'nil');
  const stored = s.run('RESULT = ns.db.moverX .. "," .. ns.db.moverY').split(',').map(Number);
  assert.ok(Math.abs(stored[0] - 0.3) < 0.002 && Math.abs(stored[1] - 0.6) < 0.002, `position mirrored into SavedVariables (${stored})`);
  // An unmoved lock does not touch the scale.
  s.run('DUI.unlockCb(true); DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = #DUI.scaleCalls'), '1');
  // Playback works again, from the DaylightUI mover position.
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:Play({ ns.RuneHalo:BuildBeat("a", 0) }, {}))'), 'true');
});

test('DaylightUI Reset puts the anchor back at the default and asks DaylightUI to reset its saved mover', () => {
  const s = session({ dui: true });
  s.run(`
    ns.db = { moverX = 0.2, moverY = 0.8 }
    ns.RuneHalo:InitDaylightMover()
    local a = ns.RuneHalo.duiAnchor
    a:ClearAllPoints()
    a:SetPoint("CENTER", UIParent, "TOPLEFT", 100, -100)
    ns.RuneHalo:Reset()`);
  assert.equal(s.run('RESULT = #DUI.resetCalls .. "|" .. DUI.resetCalls[1] .. "|" .. tostring(ns.db.moverX)'), '1|uplink|nil');
  const [nx, ny] = s.run('local nx, ny = ns.RuneHalo:ReadNorm(ns.RuneHalo.duiAnchor); RESULT = nx .. "," .. ny').split(',').map(Number);
  assert.ok(Math.abs(nx - 0.5) < 1e-6 && Math.abs(ny - 0.24) < 1e-6, `anchor back at (0.50, 0.24): ${nx},${ny}`);
});

test('DaylightUI Reset without ResetMover saves the default position instead, so /reload does not bring the old one back', () => {
  const s = session({ dui: true });
  s.run(`
    ns.db = { moverX = 0.2, moverY = 0.8 }
    ns.RuneHalo:InitDaylightMover()
    ns.Theme.me.ResetMover = nil -- an older DaylightUI without it
    local a = ns.RuneHalo.duiAnchor
    a:ClearAllPoints()
    a:SetPoint("CENTER", UIParent, "TOPLEFT", 100, -100)
    ns.RuneHalo:Reset()`);
  assert.equal(s.run('RESULT = #DUI.resetCalls .. "|" .. #DUI.saveCalls .. "|" .. tostring(DUI.saveCalls[1])'), '0|1|uplink');
  const [nx, ny] = s.run('local nx, ny = ns.RuneHalo:ReadNorm(ns.RuneHalo.duiAnchor); RESULT = nx .. "," .. ny').split(',').map(Number);
  assert.ok(Math.abs(nx - 0.5) < 1e-6 && Math.abs(ny - 0.24) < 1e-6, 'the anchor was at the default when it was saved');
});

test('Theme seams: OnUnlockChanged / IsUnlocked / SetMoverScale / ResetMover, and RegisterMover accepts a void return', () => {
  // No DaylightUI: every seam says no and does nothing.
  const none = session();
  assert.equal(none.run(`
    local T = ns.Theme
    RESULT = table.concat({ tostring(T:OnUnlockChanged(function() end)), tostring(T:IsUnlocked()), tostring(T:SetMoverScale("uplink", 1)),
      tostring(T:ResetMover("uplink")), tostring(T:RegisterMover({}, "uplink", "x", {})) }, "|")`), 'false|false|false|false|false');

  const s = session({ dui: true });
  assert.equal(s.run(`
    local T = ns.Theme
    local seen = {}
    local subscribed = T:OnUnlockChanged(function(u) seen[#seen + 1] = tostring(u) end, "owner-x")
    DUI.unlocked = true
    local unlocked = T:IsUnlocked()
    DUI.unlockCb(true); DUI.unlockCb(false)
    T:SetMoverScale("uplink", 1)
    T:ResetMover("uplink")
    RESULT = table.concat({ tostring(subscribed), DUI.onCalls[1].ev, DUI.onCalls[1].owner, tostring(unlocked), table.concat(seen, "+"),
      DUI.scaleCalls[1].key .. "=" .. DUI.scaleCalls[1].s, DUI.resetCalls[1], DUI.pluginCalls }, "|")`),
  'true|UnlockChanged|owner-x|true|true+false|uplink=1|uplink|0');

  // RegisterMover: a void return counts as registered (live-verified prototype behaviour);
  // only an error or an explicit false fails.
  const reg = (body) => session({ dui: true }).run(`
    local api = DaylightUI.API
    local realFor = api.For
    api.For = function(name) local me = realFor(name); me.RegisterMover = ${body}; return me end
    ns.Theme:Init(true)
    RESULT = tostring(ns.Theme:RegisterMover({}, "uplink", "Companion Visual Uplink", {}))`);
  assert.equal(reg('function() end'), 'true');
  assert.equal(reg('function() return true end'), 'true');
  assert.equal(reg('function() return false end'), 'false');
  assert.equal(reg('function() error("boom") end'), 'false');
});

test('DaylightUI already in unlock mode at login shows the preview without another unlock; unlocking mid-play aborts with "movemode"', () => {
  const s = session({ dui: true });
  s.run('ns.db = {}; DUI.unlocked = true; ns.RuneHalo:InitDaylightMover()');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsMoveMode())'), 'true');
  s.run(PREVIEW_UP);
  assert.ok(Number(s.run('RESULT = VISIBLE_COUNT("OVERLAY")')) >= KEY_CELLS);

  const t = session({ dui: true });
  t.run('ns.db = {}; ns.RuneHalo:InitDaylightMover()');
  t.run(PLAY_TWO);
  toHold(t);
  t.run('DUI.unlockCb(true)');
  assert.equal(t.run('RESULT = table.concat(DONE, ",") .. "|" .. tostring(ns.RuneHalo:IsPlaying())'), 'false:movemode|false');
});

test('without DaylightUI there is no anchor and no registration; Reset forgets the saved position', () => {
  const s = session();
  s.run('ns.db = { moverX = 0.3, moverY = 0.6 }');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:InitDaylightMover())'), 'false');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo.duiAnchor)'), 'nil');
  assert.equal(s.run('local x, y = ns.RuneHalo:GetMoverPos(); RESULT = x .. "," .. y'), '0.3,0.6');
  s.run('ns.RuneHalo:Reset()');
  assert.equal(s.run('local x, y = ns.RuneHalo:GetMoverPos(); RESULT = x .. "," .. y .. "|" .. tostring(ns.db.moverX)'), '0.5,0.24|nil');
});

test('Blizzard fallback: drag handle stores the normalized centre, right-click locks, default is (0.50, 0.24)', () => {
  const s = session();
  s.run(`
    ns.db = {}
    EVENTS = {}
    ns.RuneHalo:OnMoveModeChanged(function(on) EVENTS[#EVENTS + 1] = tostring(on) end)`);
  // Default origin: centre (0.50, 0.24) -> Capstone at (960 - 10, 259 - 8).
  assert.equal(s.run('local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 2); RESULT = kx .. "," .. ky'), `${960 - 10},${Math.floor(1080 * 0.24 + 0.5) - 8}`);

  assert.equal(s.run('ns.RuneHalo:SetMoveMode(true); RESULT = tostring(ns.RuneHalo:IsStandaloneMoving())'), 'true');
  const info = s.run(`
    local m = ns.RuneHalo.handle
    RESULT = table.concat({ m:GetFrameStrata(), m:GetFrameLevel(), tostring(m:IsMouseEnabled()), tostring(m:IsShown()),
      tostring(m._movable), tostring(m._clamped), tostring(m:GetParent() == UIParent), table.concat(m._drag, "+") }, "|")`);
  assert.equal(info, 'TOOLTIP|9002|true|true|true|true|true|LeftButton');
  assert.equal(s.run('RESULT = table.concat(EVENTS, ",")'), 'true');
  s.run(PREVIEW_UP);
  assert.ok(Number(s.run('RESULT = VISIBLE_COUNT("OVERLAY")')) >= KEY_CELLS, 'preview while moving');

  // Drag it to (0.30, 0.60).
  s.run(`
    local m = ns.RuneHalo.handle
    m._scripts.OnDragStart(m)
    DRAGGING = tostring(m._moving)
    local eff = m:GetEffectiveScale()
    m._cx, m._cy = (0.30 * PHYS_W) / eff, (PHYS_H - 0.60 * PHYS_H) / eff
    m._scripts.OnDragStop(m)`);
  assert.equal(s.run('RESULT = DRAGGING .. "|" .. tostring(ns.RuneHalo.handle._moving)'), 'true|false');
  const pos = s.run('RESULT = ns.db.moverX .. "," .. ns.db.moverY').split(',').map(Number);
  assert.ok(Math.abs(pos[0] - 0.3) < 1e-6 && Math.abs(pos[1] - 0.6) < 1e-6, `normalized centre stored (${pos})`);
  assert.equal(s.run('local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 2); RESULT = kx .. "," .. ky'), `${576 - 10},${648 - 8}`);

  // Right-click locks; the position stays; Play uses it.
  s.run('local m = ns.RuneHalo.handle; m._scripts.OnMouseUp(m, "LeftButton")');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsMoveMode())'), 'true', 'left click does nothing');
  s.run('local m = ns.RuneHalo.handle; m._scripts.OnMouseUp(m, "RightButton")');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsMoveMode()) .. "|" .. tostring(ns.RuneHalo.handle:IsShown()) .. "|" .. table.concat(EVENTS, ",") .. "|" .. tostring(ns.RuneHalo.root:IsShown())'), 'false|false|true,false|false');
  assert.equal(s.run('local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 2); RESULT = kx .. "," .. ky'), `${576 - 10},${648 - 8}`);

  // Reset puts it back.
  s.run('ns.RuneHalo:Reset()');
  assert.equal(s.run('RESULT = tostring(ns.db.moverX) .. "," .. tostring(ns.db.moverY)'), 'nil,nil');
  assert.equal(s.run('local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 2); RESULT = kx .. "," .. ky'), `${960 - 10},${Math.floor(1080 * 0.24 + 0.5) - 8}`);
});

test('the halo origin is clamped on screen even for a mover dragged to a corner', () => {
  const s = session();
  s.run('ns.db = { moverX = 0.0, moverY = 1.0 }');
  const [kx, ky] = s.run('local kx, ky = ns.RuneHalo:ResolveOrigin(ns.RuneHalo:Style("titan_halo"), 2); RESULT = kx .. "," .. ky').split(',').map(Number);
  const b = BOUNDS;
  assert.equal(kx, 3 * 2 + 12 - b.x0 * 2);
  assert.equal(ky, 1080 - (3 * 2 + 12) - b.y1 * 2);
});

test('SavedVariables migration drops non-numeric and out-of-range positions and keeps good ones', () => {
  const s = session();
  const run = (db) => s.run(`
    ns.db = ${db}
    ns.RuneHalo:MigrateSettings()
    RESULT = tostring(ns.db.moverX) .. "," .. tostring(ns.db.moverY) .. "|" .. (function() local x, y = ns.RuneHalo:GetMoverPos(); return x .. "," .. y end)()`);
  assert.equal(run('{ moverX = 0.25, moverY = 0.75 }'), '0.25,0.75|0.25,0.75');
  assert.equal(run('{ moverX = "left", moverY = {} }'), 'nil,nil|0.5,0.24');
  assert.equal(run('{ moverX = -0.1, moverY = 1.5 }'), 'nil,nil|0.5,0.24');
  assert.equal(run('{ moverX = 0/0, moverY = 1/0 }'), 'nil,nil|0.5,0.24');
  assert.equal(run('{ moverX = 0, moverY = 1 }'), '0,1|0,1', 'the 0..1 bounds are valid');
  assert.equal(run('{ moverX = 0.4 }'), '0.4,nil|0.4,0.24', 'a missing half falls back to its default');
  assert.equal(run('{}'), 'nil,nil|0.5,0.24');
  s.run('ns.RuneHalo:MigrateSettings(nil); ns.db = nil; ns.RuneHalo:MigrateSettings()');
});

test('DaylightUI lock maps the wheel scale to the nearest whole-pixel size, then the scale is 1 again', () => {
  const cases = [
    // [physH, stored size, wheel scale, expected runeCellPx or keep]
    [1080, 'nil', 1.4, '3'], // auto 2 * 1.4 = 2.8 -> 3
    [1080, 'nil', 2.0, '4'],
    [1080, 'nil', 3.0, '4'], // 6 clamps to 4
    [1080, 'nil', 0.5, 'auto'], // 1 clamps to 2 = Auto's own 2: Auto stays Auto
    [1080, 'nil', 0.1, 'auto'],
    [1080, 'nil', 1.2, 'auto'], // 2.4 -> 2
    [1080, '4', 0.75, '3'],
    [1080, '4', 0.6, '2'], // 2.4 -> 2
    [2160, 'nil', 1.5, '4'], // 4.5 -> 5 clamps to 4
    [2160, 'nil', 0.7, '2'], // 2.1 -> 2, differs from Auto's 3
    [1080, '3', 1.009, 'keep'],
    [1080, 'nil', 1, 'keep'],
  ];
  for (const [physH, stored, scale, want] of cases) {
    const s = session({ dui: true, mock: { physW: Math.round((physH * 16) / 9), physH } });
    s.run(`ns.db = { runeCellPx = ${stored} }; ns.RuneHalo:InitDaylightMover(); DUI.unlockCb(true)`);
    s.run(`ns.RuneHalo.duiAnchor._scale = ${scale}; DUI.unlockCb(false)`);
    const got = s.run('RESULT = tostring(ns.db.runeCellPx) .. "|" .. #DUI.scaleCalls');
    const expect = want === 'keep' || want === 'auto' ? stored : want;
    assert.equal(got.split('|')[0], expect, `${physH}p size ${stored} scale ${scale}`);
    assert.equal(got.split('|')[1], want === 'keep' ? '0' : '1', `${physH}p scale ${scale}: SetMoverScale calls`);
    if (want !== 'keep') assert.equal(s.run('RESULT = DUI.scaleCalls[1].s'), '1');
    if (want !== 'keep') assert.equal(s.run('RESULT = ns.RuneHalo.duiAnchor:GetScale()'), '1');
  }
  // The new size is what Play() uses next.
  const s = session({ dui: true });
  s.run('ns.db = {}; ns.RuneHalo:InitDaylightMover(); DUI.unlockCb(true); ns.RuneHalo.duiAnchor._scale = 2; DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = ns.RuneHalo:CellPx()'), '4');
});

test('DaylightUI lock: the anchor is sized for the new cell at scale 1 and the halo stays put', () => {
  const s = session({ dui: true });
  s.run('ns.db = {}; ns.RuneHalo:InitDaylightMover()');
  const wAt = (n) => Number(s.run(`RESULT = ns.RuneHalo:FootprintSize(ns.RuneHalo.duiAnchor, ${n}, true)`));
  s.run('DUI.unlockCb(true)');
  s.run(`
    local a = ns.RuneHalo.duiAnchor
    local eff = a:GetEffectiveScale()
    a._cx, a._cy = (0.30 * PHYS_W) / eff, (PHYS_H - 0.60 * PHYS_H) / eff
    a._scale = 2 -- wheel scale of 2 on Auto (cell 2) -> Large`);
  s.run('DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = ns.RuneHalo.duiAnchor:GetScale() .. "," .. ns.db.runeCellPx'), '1,4');
  assert.ok(Math.abs(Number(s.run('RESULT = ns.RuneHalo.duiAnchor:GetWidth()')) - wAt(4)) < 1e-6, 'anchor width is the cell-4 footprint at scale 1');
  const stored = s.run('RESULT = ns.db.moverX .. "," .. ns.db.moverY').split(',').map(Number);
  assert.ok(Math.abs(stored[0] - 0.3) < 0.002 && Math.abs(stored[1] - 0.6) < 0.002, `halo centre unchanged (${stored})`);
});

test('DaylightUI lock: a wheel scale that maps to the Auto size leaves Auto unpinned', () => {
  const s = session({ dui: true });
  s.run('ns.db = {}; ns.RuneHalo:InitDaylightMover(); DUI.unlockCb(true); ns.RuneHalo.duiAnchor._scale = 1.2; DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = tostring(ns.db.runeCellPx) .. "|" .. #DUI.scaleCalls'), 'nil|1', 'scale reset, Auto not pinned');
  // An explicit size is kept (and re-stored) even when the wheel maps to the same step.
  s.run('ns.db.runeCellPx = 3; DUI.unlockCb(true); ns.RuneHalo.duiAnchor._scale = 1.1; DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = tostring(ns.db.runeCellPx)'), '3');
});

test('DaylightUI: a wheel scale that persisted across /reload is mapped once, at the first lock', () => {
  const s = session({ dui: true });
  s.run('DUI.initScale = 1.5; ns.db = {}; ns.RuneHalo:InitDaylightMover()');
  assert.equal(s.run('RESULT = ns.RuneHalo.duiAnchor:GetScale()'), '1.5');
  s.run('DUI.unlockCb(true)');
  assert.equal(s.run('RESULT = tostring(ns.db.runeCellPx) .. "|" .. #DUI.scaleCalls'), 'nil|0', 'nothing changes while unlocked');
  s.run('DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = tostring(ns.db.runeCellPx) .. "|" .. #DUI.scaleCalls .. "|" .. ns.RuneHalo.duiAnchor:GetScale()'), '3|1|1');
  s.run('DUI.unlockCb(true); DUI.unlockCb(false)');
  assert.equal(s.run('RESULT = tostring(ns.db.runeCellPx) .. "|" .. #DUI.scaleCalls'), '3|1', 'the second lock changes nothing');
});

// ---------------------------------------- 7. Core wiring (slash, init, login)

const CORE_FILES = ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua', 'ui/Theme.lua', 'transport/RuneHalo.lua', 'core/Core.lua'];
const CORE_EXTRA = `
  GetRealmName = function() return "" end
  GetNormalizedRealmName = function() return "" end
  UnitName = function(u) if u == "player" then return "Packetloss" end end
  UnitFullName = function(u) if u == "player" then return "Packetloss", "Protocol" end end
  GetLocale = function() return "enUS" end
  time = os.time
  date = os.date
  UnitFactionGroup = function() return "Horde" end
  function FIRE(event, arg1)
    local snapshot = {}
    for i, f in ipairs(ALL_FRAMES) do snapshot[i] = f end
    for _, f in ipairs(snapshot) do
      if f._scripts.OnEvent and f._events[event] then f._scripts.OnEvent(f, event, arg1) end
    end
  end
  function STUB_GAME()
    local function noop() end
    ns.Uplink = { CanSend = function() return true end, Init = noop, Warmup = noop }
    ns.Live = { Init = noop, RequestFields = function() return {} end }
    ns.Voice = { Available = function() return false end }
    ns.UI = setmetatable({}, { __index = function() return noop end })
    ns.Collect = { Links = function() return nil end, Clean = function(s) return s end }
  end
  function SLASH(msg) SlashCmdList.FOREVERAICOMPANION(msg) end
`;

test('Core: ADDON_LOADED heals saved positions; /ai move-uplink toggles, /ai reset-uplink restores, /ai help lists both', () => {
  const s = session({ files: CORE_FILES, extra: CORE_EXTRA });
  s.run(`
    STUB_GAME()
    ForeverAICompanionNext_DB = { moverX = "left", moverY = 1.5 }
    FIRE("ADDON_LOADED", "${ADDON_NAME}")
    FIRE("PLAYER_LOGIN")
    FLUSH_TIMERS()`);
  assert.equal(s.run('RESULT = tostring(ns.db.moverX) .. "," .. tostring(ns.db.moverY)'), 'nil,nil', 'migration ran on ADDON_LOADED');

  s.run('SLASH("move-uplink")');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsStandaloneMoving()) .. "|" .. tostring(ns.RuneHalo.handle:IsShown())'), 'true|true');
  s.run('SLASH("MOVE-UPLINK")');
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsStandaloneMoving())'), 'false', 'toggle');
  assert.match(s.run('RESULT = table.concat(PRINTED, "\\n")'), /unlocked.*\n.*locked\./i);

  s.run('ns.db.moverX, ns.db.moverY = 0.2, 0.8; PRINTED = {}; SLASH("reset-uplink")');
  assert.equal(s.run('RESULT = tostring(ns.db.moverX) .. "|" .. PRINTED[1]'), 'nil||cff2ee59dForever AI Next:|r The Visual Uplink is back at its default spot.');
  // Not eaten by the "ask the AI" fallback: no chat was started for either command.
  s.run('PRINTED = {}; SLASH("help")');
  const help = s.run('RESULT = PRINTED[1]');
  assert.match(help, /\/ai move-uplink/);
  assert.match(help, /\/ai reset-uplink/);
  // Extra words are a question for the AI, not a command (same rule as /ai hud).
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsStandaloneMoving())'), 'false');
});

test('Core: /ai move-uplink points at DaylightUI while its unlock mode is active', () => {
  const s = session({ files: CORE_FILES, extra: CORE_EXTRA, dui: true });
  s.run(`
    STUB_GAME()
    ForeverAICompanionNext_DB = {}
    FIRE("ADDON_LOADED", "${ADDON_NAME}")
    FIRE("PLAYER_LOGIN")
    DUI.unlockCb(true)
    PRINTED = {}
    SLASH("move-uplink")`);
  assert.equal(s.run('RESULT = tostring(ns.RuneHalo:IsStandaloneMoving()) .. "|" .. tostring(ns.RuneHalo.handle)'), 'false|nil');
  assert.match(s.run('RESULT = PRINTED[1]'), /DaylightUI is in unlock mode/);
});

test('Core: the DaylightUI mover is registered at PLAYER_LOGIN, not before', () => {
  const s = session({ files: CORE_FILES, extra: CORE_EXTRA, dui: true });
  s.run(`
    STUB_GAME()
    ForeverAICompanionNext_DB = {}
    FIRE("ADDON_LOADED", "${ADDON_NAME}")`);
  assert.equal(s.run('RESULT = tostring(DUI.reg)'), 'nil');
  s.run('FIRE("PLAYER_LOGIN")');
  assert.equal(s.run('RESULT = DUI.reg.key'), 'uplink');
});

// ------------------------------------------------- 8. assets, toc, Lua 5.1

const GLOW_SHA256 = 'b4f754cab00c823929aa6d42d11589049eb9ec9f7153bb65b31d59b837cf3996'; // prototype blob 76b04f5

test('glow.tga is bundled as a Buffer (addonFiles, install, embedded bundle) and is the prototype texture', () => {
  const files = addonFiles();
  const glow = files['assets/glow.tga'];
  assert.ok(Buffer.isBuffer(glow), 'binary asset stays a Buffer');
  assert.equal(glow.length, 16402);
  assert.equal(crypto.createHash('sha256').update(glow).digest('hex'), GLOW_SHA256);
  // 64x64, 32-bit, uncompressed TGA (the feathered Gaussian).
  assert.equal(glow[2], 2);
  assert.equal(glow.readUInt16LE(12), 64);
  assert.equal(glow.readUInt16LE(14), 64);
  assert.equal(glow[16], 32);
  assert.equal(typeof files['transport/RuneHalo.lua'], 'string', 'Lua stays text');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-glow-'));
  try {
    writeAddonFiles(dir, files);
    const installed = path.join(dir, 'Interface', 'AddOns', ADDON_NAME, 'assets', 'glow.tga');
    assert.ok(fs.existsSync(installed), `installed at AddOns/${ADDON_NAME}/assets/glow.tga`);
    assert.ok(fs.readFileSync(installed).equals(glow), 'byte-identical after install');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const code = serializeEmbeddedAddonFiles(files);
  const bin = JSON.parse(code.match(/const ADDON_BIN = (.*);/)[1]);
  assert.ok(inflateSync(Buffer.from(bin['assets/glow.tga'], 'base64')).equals(glow), 'embedded copy is byte-identical');
});

test('toc loads RuneHalo.lua right before Uplink.lua and the texture path uses the installed folder name', () => {
  const toc = fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8').split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/'));
  const i = toc.indexOf('transport/RuneHalo.lua');
  assert.ok(i > 0);
  assert.equal(toc[i + 1], 'transport/Uplink.lua');
  assert.ok(toc.indexOf('core/Locale.lua') < i);
  const src = fs.readFileSync(RUNE_HALO_LUA, 'utf8');
  assert.doesNotMatch(src, /Interface\\\\AddOns\\\\ForeverAICompanion(Next)?\\\\/, 'folder name is never hard-coded in a path');
  const s = session();
  assert.equal(s.run('RESULT = ns.RuneHalo.GLOW_TEX'), GLOW_PATH);
});

// A held Beat does not move: its ~1.4k read cells and outlines are placed on the first hold
// frame and left alone on the next ones; only the glows and motes breathe.
test('a second hold frame makes no read-cell or outline texture calls, and the pixels stay identical', () => {
  const s = session();
  s.run(`
    ns.db = {}
    SET_PERSONA("fizzi")
    local list = { ns.RuneHalo:BuildBeat("hello", 0), ns.RuneHalo:BuildBeat("world", 1) }
    ns.RuneHalo:Play(list, {})
    function UNTIL_HOLD(minFrames, beat)
      for _ = 1, 2000 do
        TICK(1 / 60)
        local p = ns.RuneHalo.playing
        if p and p.phase == "hold" and p.holdFrames >= minFrames and (not beat or p.beat == beat) then return end
      end
      error("no hold")
    end`);
  const cellRects = () => parseRects(s.run('RESULT = DUMP_HALO()')).filter((r) => r.layer === 2 || r.layer === 4).map((r) => `${r.layer},${r.x},${r.y},${r.w},${r.h},${r.r},${r.g},${r.b},${r.a}`).sort();
  s.run('UNTIL_HOLD(1, 1)');
  const first = cellRects();
  assert.ok(first.length > 1500, 'the hold paints Capstone + stroke cells + atlas outlines');
  const bgBefore = s.run('RESULT = DUMP_HALO()');
  const calls = Number(s.run('RESULT = CELL_CALLS'));
  s.run('TICK(1 / 60); TICK(1 / 60); TICK(1 / 60)');
  assert.equal(s.run('RESULT = ns.RuneHalo.playing.phase'), 'hold');
  assert.equal(Number(s.run('RESULT = CELL_CALLS')) - calls, 0, 'three more hold frames: no read-cell or outline texture call');
  assert.deepEqual(cellRects(), first, 'and the cells are exactly where they were');
  assert.notEqual(s.run('RESULT = DUMP_HALO()'), bgBefore, 'the glows and motes still breathe');
  // The next Beat's hold repaints its stroke colors + Capstone (via staggered pre/gap painting), and they are different.
  s.run('UNTIL_HOLD(1, 2)');
  assert.ok(Number(s.run('RESULT = CELL_CALLS')) - calls > 1000, 'a new Beat paints its cells');
  assert.notDeepEqual(cellRects(), first);
});

test('the Move Mode preview places its cells once, and repositions only container frames when dragged (#136)', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("fizzi"); ns.RuneHalo:SetMoveMode(true)');
  s.run(PREVIEW_UP);
  const cellCalls = () => Number(s.run('RESULT = CELL_CALLS'));
  const frameCalls = () => Number(s.run('RESULT = FRAME_LAYOUT_CALLS'));
  const baseCells = cellCalls();
  const baseFrames = frameCalls();
  const beforeDump = s.run('RESULT = DUMP_HALO()');
  s.run('TICK(0.04); TICK(0.04)'); // two preview refreshes (30 Hz)
  assert.equal(cellCalls() - baseCells, 0, 'a still preview makes zero cell calls');
  assert.equal(frameCalls() - baseFrames, 0, 'a still preview makes zero frame layout calls');
  s.run('ns.db.moverX, ns.db.moverY = 0.30, 0.60; ns.RuneHalo:PlaceCenter(ns.RuneHalo.handle, 0.30, 0.60); TICK(0.04)');
  assert.equal(cellCalls() - baseCells, 0, 'dragging moves container frames without repainting cell colors');
  assert.equal(frameCalls() - baseFrames, 17, '1 capFrame + 16 glyphFrames repositioned');
  assert.notEqual(s.run('RESULT = DUMP_HALO()'), beforeDump, 'rendered pixels moved to the new origin');
});

test('Phase 1 perf invariants (#136): zero SetDrawLayer flips, zero mid-cast root dirtying, bounded per-frame calls, and /ai perf', () => {
  const s = session({ mock: { physW: 3440, physH: 1440 } });
  const perfOut = s.run(`
    ns.db = {}
    SET_PERSONA("fizzi")
    ns.RuneHalo:Warmup()
    for _ = 1, 60 do TICK(1 / 143) end
    local list = {}
    for j = 0, 4 do list[#list + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 320), j) end
    -- Trigger initial one-time Attach + EnsureRigSized before measuring playback
    ns.RuneHalo:EnsureRigSized(ns.RuneHalo:CellPx(), select(3, ns.RuneHalo:Attach()))
    SET_DRAW_LAYER_CALLS = 0
    ROOT_DIRTY_CALLS = 0
    local maxCells = 0
    local done = false
    ns.RuneHalo:Play(list, { onDone = function() done = true end })
    for _ = 1, 1000 do
      if done then break end
      local c0 = CELL_CALLS
      TICK(1 / 143)
      local dc = CELL_CALLS - c0
      if dc > maxCells then maxCells = dc end
    end
    RESULT = table.concat({ tostring(done), SET_DRAW_LAYER_CALLS, ROOT_DIRTY_CALLS, maxCells, ns.RuneHalo:PerfSummary() }, "|")
  `);
  const [done, layerCalls, rootDirty, maxCells, summary] = perfOut.split('|');
  assert.equal(done, 'true');
  assert.equal(Number(layerCalls), 0, 'zero SetDrawLayer calls across entire multi-Beat burst');
  assert.equal(Number(rootDirty), 0, 'Attach() never dirties root during playback');
  assert.ok(Number(maxCells) <= 550, `peak single-frame CELL_CALLS bounded by staggered painting (got ${maxCells})`);
  assert.match(summary, /Last cast: 5 Beat\(s\)/);
});

test('the Rune Halo pictures are bundled as 32-bit TGA files matching gen-rune-assets.mjs', () => {
  const files = addonFiles();
  const sizes = { 'glyphs.tga': [256, 64], 'motes-inner.tga': [128, 128], 'motes-outer.tga': [256, 256], 'rings.tga': [256, 256], 'effort/uldaman_rune_circle_runes.tga': [512, 64] };
  assert.deepEqual(Object.keys(RUNE_ASSETS), Object.keys(sizes));
  for (const [name, [w, h]] of Object.entries(sizes)) {
    const tga = files[`assets/${name}`];
    assert.ok(Buffer.isBuffer(tga), `${name} stays a Buffer`);
    assert.deepEqual([tga[2], tga.readUInt16LE(12), tga.readUInt16LE(14), tga[16]], [2, w, h, 32], name);
    assert.ok(tga.equals(RUNE_ASSETS[name]()), `checked-in ${name} matches the deterministic generator`);
  }
});

// The Move Mode preview is a frozen hold with an empty Beat. It must look like a halo to the
// player but never to the reader: a Capstone-shaped preview would be read, fail parseFrame and
// make the companion report an "unreadable" failure that could fail a real pending ask.
for (const persona of ['fizzi', 'rizzik']) {
  test(`the Move Mode preview is not readable as a Rune Halo (${persona}): no decode, no throw`, () => {
    const s = session();
    s.run(`SET_PERSONA(${luaStr(persona)}); ns.db = {}; ns.RuneHalo:SetMoveMode(true)`);
    s.run(PREVIEW_UP);
    const rects = parseRects(s.run('RESULT = DUMP_HALO()'));
    assert.ok(rects.length > 0, 'the preview is on screen');
    assert.ok(Number(s.run('RESULT = VISIBLE_COUNT("OVERLAY")')) >= KEY_CELLS, 'with its opaque read cells');
    const img = decodeTGA(encodeTGA(compositeRects(rects, 1920, 1080)));
    assert.equal(decodeRuneHalo(img), null, 'no Capstone signature');
    assert.equal(decodeGrid(img), null, 'decodeGrid neither throws nor reads it as a legacy strip');
  });
}

test('the Capstone signature the preview must break is the one every reader checks: (9,1)=2, (10,1)=3, (10,2)=1', () => {
  // The JS reader (isCapstone) is behavioural, covered above. The C++ locator is not built here:
  // pin the cells and values it compares so a change to either side shows up in this suite.
  const locator = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'capture', 'rune_locator.h'), 'utf8');
  assert.match(locator, /CellDigit\(v, x0, y0, s, cal, 9, 1\) == 2\s*&&\s*CellDigit\(v, x0, y0, s, cal, 10, 1\) == 3\s*&&\s*CellDigit\(v, x0, y0, s, cal, 10, 2\) == 1/);
  assert.match(fs.readFileSync(path.join(FIXTURES, 'README.md'), 'utf8'), /`\(9,1\) = 2`, `\(10,1\) = 3`, `\(10,2\) = 1`/);
  const lua = fs.readFileSync(RUNE_HALO_LUA, 'utf8');
  assert.match(lua, /\{ 9, 1, 2 \}[^\n]*\n\s*key\[#key \+ 1\] = \{ 10, 1, 3 \}[^\n]*\n\s*key\[#key \+ 1\] = \{ 10, 2, 1 \}/);
});

test('RuneHalo.lua and every addon file touched here compile, and stay inside the Lua 5.1 sandbox', () => {
  for (const f of ['transport/RuneHalo.lua', 'ui/Theme.lua', 'ui/Window.lua', 'core/Core.lua', 'core/Locale.lua', ...STYLE_FILES, TEST_STYLE_FILE]) {
    const code = fs.readFileSync(path.join(ADDON_SRC, f), 'utf8');
    assert.equal(luaSyntaxError(code, f), null, `${f} compiles`);
  }
  // fengari is Lua 5.3: forbid what only 5.3 accepts. Strip comments and strings first.
  for (const f of ['transport/RuneHalo.lua', ...STYLE_FILES, TEST_STYLE_FILE]) {
    const code = fs.readFileSync(path.join(ADDON_SRC, f), 'utf8')
      .replace(/--[^\n]*/g, '')
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
    for (const [re, why] of [
      [/\bgoto\b|::\w+::/, 'goto'],
      [/table\.unpack/, 'table.unpack (use unpack)'],
      [/(^|[^.\w])utf8\./, 'utf8 library'],
      [/string\.(pack|unpack|packsize)\b/, 'string.pack'],
      [/math\.(tointeger|ult)\b/, 'math.tointeger'],
      [/\bbit32\b/, 'bit32'],
      [/[^\w)\]]\s*~\s*[\w(]/, 'unary ~'],
      [/[\w)\]]\s*(?:<<|>>|&|\|)\s*[\w(]/, 'bitwise operator'],
      [/[\w)\]]\s*\/\/\s*[\w(]/, 'integer division'],
      [/<(?:const|close)>/, 'attribs'],
      [/\bunpack\b/, 'unpack of multi-return (Bounds is read as four values)'],
    ]) assert.doesNotMatch(code, re, `${f} uses ${why}`);
  }
});
