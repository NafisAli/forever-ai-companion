// Builds gen.mjs: the prototype (1ba22bb) selftest-lua.mjs harness, patched to the
// production ADR-0017 6-byte BEAT_HEADER (uint16 BE burstId), emitting golden vectors.
import fs from 'node:fs';
import path from 'node:path';

// Run from the repo root after: git worktree add .scratch/wt-visual-uplink origin/prototype/visual-uplink
const REPO = process.cwd().replace(/\\/g, '/');
const PROTO = `${REPO}/.scratch/wt-visual-uplink/companion/prototype/visual-uplink`;
const src = fs.readFileSync(path.join(PROTO, 'selftest-lua.mjs'), 'utf8').replace(/\r\n/g, '\n');
const lines = src.split('\n');
// 1-based line numbers from the prototype file.
const harness = lines.slice(34, 294).join('\n') // runLuaRender .. compositeToImage
  .replace('    assert(TestDaylightMover() == true)\n', '')
  .replace(
    '      fn("ForeverAICompanionRuneLab", ns)\n    end',
    `      fn("ForeverAICompanionRuneLab", ns)
    end
    -- ADR-0017: widen BEAT_HEADER to 6 bytes (uint16 BE burstId).
    ns.Codec.BEAT_HEADER = 6
    ns.Codec.BeatFrame = function(id, index, count, chunk)
      local body = string.char(0x1E, 0x42, math.floor(id / 256) % 256, id % 256, index % 256, count % 256) .. chunk
      return ns.Codec.Frame(body, true)
    end
    local origRuneBeats = ns.Glyphs.RuneBeats
    ns.Glyphs.RuneBeats = function(single, layout, bits, _id)
      return origRuneBeats(single, layout, bits, GOLDEN_BURST_ID)
    end
    -- Expose built beats for the cell-level goldens.
    function DumpBeat(i)
      local st = ns.Lab.state
      local b = st.builtBeats[i]
      local out = {}
      for _, k in ipairs(b.key) do out[#out + 1] = string.format("%d,%d,%s", k[1], k[2], tostring(k[3])) end
      for _, sl in ipairs(b.slots) do
        for _, c in ipairs(sl.cells) do out[#out + 1] = string.format("%d,%d,%d", sl.x + c[1], sl.y + c[2], c[3]) end
      end
      local h = b.h
      local frame = st.beats[i].frame
      local hex = {}
      for j = 1, #frame do hex[j] = string.format("%02x", frame:byte(j)) end
      local single = {}
      for j = 1, #st.single do single[j] = string.format("%02x", st.single:byte(j)) end
      return table.concat(out, ";"), h.phase, h.seed, table.concat(hex), table.concat(single)
    end`,
  )
  .replace('  return function render(c) {', '  globalThis.__L = L;\n  return function render(c) {')
  .replace('lua.lua_setglobal(L, to_luastring(\'CASES_JSON\'));', 'lua.lua_setglobal(L, to_luastring(\'CASES_JSON\'));\n  lua.lua_pushinteger(L, GOLDEN_BURST_ID);\n  lua.lua_setglobal(L, to_luastring(\'GOLDEN_BURST_ID\'));');

const header = `import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { encodeTGA } from 'file:///${REPO}/companion/test/helpers.js';
import { decodeTGA } from 'file:///${REPO}/companion/src/uplink/image.js';
import { parseFrame } from 'file:///${REPO}/companion/src/uplink/grid.js';
import * as P from 'file:///${PROTO}/uplink-proto.js';
const require = createRequire('${REPO}/companion/package.json');
const { lua, lauxlib, lualib, to_luastring } = require('fengari');
const addonDir = '${PROTO}/ForeverAICompanionRuneLab';
const luaFiles = ['Codec.lua', 'Glyphs.lua', 'Renderer.lua', 'Lab.lua'];
const PHYS_W = 1920, PHYS_H = 1080;
const UI_SCALE = 0.7111111;
const UI_H = PHYS_H / UI_SCALE;
const GOLDEN_BURST_ID = 0xA5C3; // 42435: exercises both bytes of the uint16 BE burstId
`;

const main = fs.readFileSync(new URL('./gen-main.mjs', import.meta.url), 'utf8');
fs.writeFileSync(new URL('./gen.mjs', import.meta.url), `${header}\n${harness}\n\n${main}`);
console.log('wrote gen.mjs');
