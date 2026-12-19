// ---- golden generation main (appended after the patched prototype harness) ----
const OUT = process.argv[2];
if (!OUT) throw new Error('usage: node gen.mjs <outDir>');
fs.mkdirSync(OUT, { recursive: true });

const render = runLuaRender([]);
const L = globalThis.__L;
const dump = (i) => {
  if (lauxlib.luaL_dostring(L, to_luastring(`D_CELLS, D_PHASE, D_SEED, D_HEX, D_SINGLE = DumpBeat(${i})`)) !== 0) {
    throw new Error(lua.lua_tojsstring(L, -1));
  }
  const g = (k) => { lua.lua_getglobal(L, to_luastring(k)); const v = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); return v; };
  return { cells: g('D_CELLS'), phase: Number(g('D_PHASE')), seed: Number(g('D_SEED')), hex: g('D_HEX'), single: g('D_SINGLE') };
};

const CASES = [
  { name: 'cancel-fizzi4-c2', payload: 'cancel', palette: 'fizzi4', cellPx: 2, cells: true },
  { name: 'tip-fizzi4-c2', payload: 'tip', palette: 'fizzi4', cellPx: 2, cells: true },
  { name: 'ask-fizzi4-c2', payload: 'ask', palette: 'fizzi4', cellPx: 2, cells: true },
  { name: 'ask-rizzik4-c2', payload: 'ask', palette: 'rizzik4', cellPx: 2, cells: true },
  { name: 'ask-fizzi4-c3', payload: 'ask', palette: 'fizzi4', cellPx: 3, cells: true },
  { name: 'context-rizzik4-c2', payload: 'context', palette: 'rizzik4', cellPx: 2, cells: true },
  { name: 'turn1-fizzi4-c2', payload: 'turn1', palette: 'fizzi4', cellPx: 2, cells: false },
];

const vectors = {
  generatedFrom: 'origin/prototype/visual-uplink@1ba22bb (RuneLab Lua renderer under fengari, selftest-lua.mjs harness) with BEAT_HEADER widened to 6 bytes per ADR-0017',
  burstId: GOLDEN_BURST_ID,
  layout: { N: 16, step: 10, R: 44, cx: 5, cy: 4, phase: 2, keystone: 'capstone', glyphSet: 'titan' },
  cases: [],
};

let fail = 0;
for (const c of CASES) {
  const cfg = { paradigm: 'runes', keystone: 'capstone', glyphSet: 'titan', palette: c.palette, layout: 'halo16', cellPx: c.cellPx, payload: c.payload, showOutline: true, showGlow: true, anchor: 'halo' };
  const first = render({ ...cfg, beatIdx: 1 });
  const caseOut = { name: c.name, payload: c.payload, palette: c.palette, cellPx: c.cellPx, text: first.text, singleFrameHex: null, beats: [] };
  const parts = new Map();
  let count = null;
  let decoded = null;
  for (let b = 1; b <= first.nBeats; b++) {
    const r = b === 1 ? first : render({ ...cfg, beatIdx: b });
    const d = dump(b);
    caseOut.singleFrameHex ??= d.single;
    const full = compositeToImage(r.rects);
    // Crop a box around the halo (bounds from the painted cells + 40 px margin).
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const cell of d.cells.split(';')) {
      const [cx, cy] = cell.split(',').map(Number);
      x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx + 1); y1 = Math.max(y1, cy + 1);
    }
    const s = c.cellPx;
    const m = 40;
    const bx = r.kx + x0 * s - m, by = r.ky + y0 * s - m;
    const bw = (x1 - x0) * s + 2 * m, bh = (y1 - y0) * s + 2 * m;
    const cropped = P.crop(full, bx, by, bw, bh);
    const tga = encodeTGA(cropped);
    const file = `${c.name}.b${b - 1}.tga.gz`;
    fs.writeFileSync(path.join(OUT, file), zlib.gzipSync(tga, { level: 9 }));

    // Verify with the prototype JS decoder + production parseFrame.
    const img = decodeTGA(tga);
    const hit = P.locate(img, { stride: 2 });
    if (!hit || hit.x !== r.kx - bx || hit.y !== r.ky - by || hit.cell !== s) {
      console.error('locate mismatch', c.name, b, hit, r.kx - bx, r.ky - by); fail++; break;
    }
    const det = P.decodeRunesDetailed(img, hit.x, hit.y, hit.cell);
    const payload = parseFrame(Buffer.from(det.bytes));
    const beat = { index: b - 1, phase: d.phase, seed: d.seed, frameHex: d.hex, tga: file, origin: { x: hit.x, y: hit.y }, size: { w: cropped.width, h: cropped.height } };
    if (c.cells) beat.cells = d.cells;
    if (first.nBeats === 1) {
      decoded = payload.toString('utf8');
    } else {
      if (payload[0] !== 0x1e || payload[1] !== 0x42) { console.error('no beat header', c.name, b); fail++; break; }
      const burstId = (payload[2] << 8) | payload[3];
      if (burstId !== GOLDEN_BURST_ID || payload[4] !== b - 1) { console.error('bad beat header', c.name, b, burstId, payload[4]); fail++; break; }
      count = payload[5];
      parts.set(payload[4], payload.subarray(6));
      beat.header = { burstId, index: payload[4], count };
      if (parts.size === count) {
        const whole = Buffer.concat(Array.from({ length: count }, (_, i) => parts.get(i)));
        if (whole.toString('hex') !== d.single) { console.error('reassembly != single frame', c.name); fail++; }
        decoded = parseFrame(whole).toString('utf8');
      }
    }
    caseOut.beats.push(beat);
  }
  if (decoded !== first.text) { console.error('text mismatch', c.name); fail++; }
  console.log(`${c.name}: ${first.nBeats} beat(s), wire ${first.text.length} B, single frame ${caseOut.singleFrameHex.length / 2} B${decoded === first.text ? ' OK' : ' FAIL'}`);
  vectors.cases.push(caseOut);
}
fs.writeFileSync(path.join(OUT, 'vectors.json'), JSON.stringify(vectors, null, 1));
if (fail) { console.error(`${fail} failure(s)`); process.exit(1); }
console.log('all goldens verified');
