// PROTOTYPE (#20) — End-to-end Lua 5.1 -> TGA -> Node decode-shot parity test
// for ForeverAICompanionRuneLab.
//   node companion/prototype/visual-uplink/selftest-lua.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { encodeTGA, luaSyntaxError } from '../../test/helpers.js';
import { decodeTGA } from '../../src/image.js';
import { parseFrame } from '../../src/grid.js';
import * as P from './uplink-proto.js';
import { inspectScreenshot } from './decode-shot.mjs';

const require = createRequire(import.meta.url);
const { lua, lauxlib, lualib, to_luastring } = require('fengari');
const here = path.dirname(fileURLToPath(import.meta.url));
const addonDir = path.join(here, 'ForeverAICompanionRuneLab');
const luaFiles = ['Codec.lua', 'Glyphs.lua', 'Renderer.lua', 'Lab.lua'];

// 1. Syntax check every Lua file
for (const f of luaFiles) {
  const err = luaSyntaxError(fs.readFileSync(path.join(addonDir, f), 'utf8'), f);
  if (err) throw new Error(`Lua syntax error in ${f}: ${err}`);
}
console.log(`Lua syntax check: ${luaFiles.length}/${luaFiles.length} OK`);

// 2. Run actual addon Lua under a realistic 1920x1080 @ 0.71 UI scale WoW mock,
//    composite BACKGROUND -> BORDER -> OVERLAY textures onto bright snow, encode
//    as a real 24-bit TGA, and decode through decode-shot / uplink-proto / grid.js.
const PHYS_W = 1920, PHYS_H = 1080;
const UI_SCALE = 0.7111111; // realistic WoW Classic UI scale (not 1.0!)
const UI_H = PHYS_H / UI_SCALE;

function runLuaRender(cases) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  luaFiles.forEach((f, i) => {
    lua.lua_pushstring(L, to_luastring(fs.readFileSync(path.join(addonDir, f), 'utf8')));
    lua.lua_setglobal(L, to_luastring(`SRC_${i}`));
  });
  lua.lua_pushstring(L, to_luastring(JSON.stringify(cases)));
  lua.lua_setglobal(L, to_luastring('CASES_JSON'));

  const harness = `
    local PHYS_W, PHYS_H, UI_H = ${PHYS_W}, ${PHYS_H}, ${UI_H}
    local now = 123.45
    function GetPhysicalScreenSize() return PHYS_W, PHYS_H end
    function GetTime() return now end
    function GetCVar(k) if k == "screenshotFormat" then return "jpeg" end return nil end
    function SetCVar() end
    SlashCmdList = {}

    local allFrames = {}
    local function makeTex(parent, layer, sublevel)
      local t = {
        layer = layer or "ARTWORK",
        sublevel = sublevel or 0,
        shown = true,
        blend = "BLEND",
        color = nil,
        vertex = { 1, 1, 1, 1 },
        x = 0, y = 0, w = 0, h = 0,
      }
      function t:SetTexture(p) self.texPath = p end
      function t:SetBlendMode(m) self.blend = m end
      function t:AddMaskTexture() end
      function t:SetAllPoints() end
      function t:SetColorTexture(r, g, b, a) self.color = { r, g, b, a == nil and 1 or a } end
      function t:SetVertexColor(r, g, b, a) self.vertex = { r, g, b, a == nil and 1 or a } end
      function t:ClearAllPoints() end
      function t:SetPoint(pt, rel, relPt, x, y) self.x = x or 0; self.y = y or 0 end
      function t:SetSize(w, h) self.w = w; self.h = h end
      function t:SetWidth(w) self.w = w end
      function t:SetHeight(h) self.h = h end
      function t:Show() self.shown = true end
      function t:Hide() self.shown = false end
      parent._textures[#parent._textures + 1] = t
      return t
    end

    function CreateFrame(kind, name, parent, tpl)
      local f = {
        _kind = kind, _name = name, _parent = parent, _shown = true,
        _textures = {}, _scripts = {}, _w = 0, _h = 0,
      }
      if name then _G[name] = f end
      function f:SetParent(p) self._parent = p end
      function f:GetParent() return self._parent end
      function f:SetFrameStrata() end
      function f:SetFrameLevel() end
      function f:SetToplevel() end
      function f:SetMovable() end
      function f:EnableMouse() end
      function f:SetClampedToScreen() end
      function f:RegisterForDrag() end
      function f:RegisterEvent() end
      function f:SetBackdrop() end
      function f:SetBackdropColor() end
      function f:SetBackdropBorderColor() end
      function f:ClearAllPoints() end
      function f:SetPoint() end
      function f:SetSize(w, h) self._w = w; self._h = h end
      function f:GetHeight() return self._h end
      function f:GetWidth() return self._w end
      function f:GetCenter() return self._cx, self._cy end
      function f:GetTop() return self._top end
      function f:GetLeft() return self._left end
      function f:GetScale() return self._scale or 1 end
      function f:SetScale(s) self._scale = s end
      function f:GetEffectiveScale() return (PHYS_H / UI_H) * (self._scale or 1) end
      function f:Show() self._shown = true end
      function f:Hide() self._shown = false end
      function f:IsShown() return self._shown end
      function f:SetScript(ev, fn) self._scripts[ev] = fn end
      function f:CreateTexture(_, layer, _, sub) return makeTex(self, layer, sub) end
      function f:CreateMaskTexture()
        return { SetTexture = function() end, SetAllPoints = function() end }
      end
      function f:CreateFontString()
        return { SetPoint = function() end, SetText = function() end, SetTextColor = function() end, SetWidth = function() end, SetJustifyH = function() end }
      end
      allFrames[#allFrames + 1] = f
      return f
    end

    UIParent = CreateFrame("Frame", "UIParent", nil)
    UIParent:SetSize(PHYS_W * (UI_H / PHYS_H), UI_H)
    WorldFrame = UIParent

    ns = {}
    for i = 0, ${luaFiles.length - 1} do
      local fn = assert(load(_G["SRC_" .. i], "addon" .. i))
      fn("ForeverAICompanionRuneLab", ns)
    end

    -- Minimal render helper called per test case from JS
    function RenderCase(paradigm, keystone, glyphSet, palette, layout, cellPx, payload, beatIdx, showOutline, showGlow, anchor)
      ForeverAICompanionRuneLab_DB = {
        paradigm = paradigm or "runes",
        keystone = keystone,
        glyphSet = glyphSet,
        palette = palette,
        layout = layout,
        cellPx = cellPx,
        anchor = anchor or "center",
        moverX = 0.72,
        moverY = 0.26,
        payload = payload,
        showOutline = showOutline,
        showGlow = showGlow,
        beatIdx = beatIdx,
      }
      ns.Lab:ShowHold()
      local st = ns.Lab.state
      local root = ns.Renderer.root
      local uiToPx = PHYS_H / UI_H
      local recs = {}
      local order = { BACKGROUND = 1, BORDER = 2, ARTWORK = 3, OVERLAY = 4 }
      local list = {}
      for _, t in ipairs(root._textures) do
        if t.shown then list[#list + 1] = t end
      end
      table.sort(list, function(a, b)
        local la, lb = order[a.layer] or 3, order[b.layer] or 3
        if la ~= lb then return la < lb end
        return (a.sublevel or 0) < (b.sublevel or 0)
      end)
      for _, t in ipairs(list) do
        local c = t.color or t.vertex
        local px = math.floor(t.x * uiToPx + 0.5)
        local py = math.floor((-t.y) * uiToPx + 0.5)
        local pw = math.floor(t.w * uiToPx + 0.5)
        local ph = math.floor(t.h * uiToPx + 0.5)
        recs[#recs + 1] = string.format("%s,%d,%d,%d,%d,%.4f,%.4f,%.4f,%.4f",
          t.blend, px, py, pw, ph, c[1], c[2], c[3], c[4] or 1)
      end
      return table.concat(recs, ";"), st.text, #st.builtBeats, st.opts.kx, st.opts.ky, st.capBytes
    end
    -- Exercise DaylightUI.API v1 native mover registration & UnlockChanged lifecycle
    function TestDaylightMover()
      local regArgs = nil
      local unlockCb = nil
      local scaleReset = nil
      DaylightUI = {
        API = {
          major = 1,
          minor = 28,
          IsUnlocked = function() return false end,
          On = function(ev, fn, owner)
            if ev == "UnlockChanged" then unlockCb = fn end
            return { dead = false }
          end,
          For = function(name)
            return {
              RegisterMover = function(frame, key, label, def)
                regArgs = { name = name, frame = frame, key = key, label = label, def = def }
                frame._cx = (PHYS_W * (UI_H / PHYS_H)) * 0.65
                frame._cy = UI_H * 0.72
                return true
              end,
              SetMoverScale = function(key, s) scaleReset = s; if regArgs then regArgs.frame._scale = s end end,
              ResetMover = function() end,
              SaveMover = function() end,
            }
          end,
        },
      }
      local hooked = ns.Renderer:InitDaylightMover(
        function(unlocked)
          if unlocked then ns.Lab:ShowHold() else ns.Renderer:Stop() end
        end,
        function() end
      )
      assert(hooked == true, "InitDaylightMover failed")
      assert(regArgs and regArgs.key == "uplink" and regArgs.label == "Companion Uplink Runes", "RegisterMover bad args")
      assert(type(unlockCb) == "function", "UnlockChanged not subscribed")
      -- Simulate entering /dui unlock, dragging + accidental wheel scale, then /dui lock
      unlockCb(true)
      assert(ns.Renderer.duiUnlocked == true, "duiUnlocked should be true")
      assert(ns.Renderer.mode == "hold", "should preview Twin Halo on unlock")
      regArgs.frame._scale = 1.4
      unlockCb(false)
      assert(ns.Renderer.duiUnlocked == false, "duiUnlocked should be false")
      assert(scaleReset == 1, "wheel scale should reset to 1 on lock")
      DaylightUI = nil
      ns.Renderer.duiAnchor = nil
      ns.Renderer.duiApi = nil
      ns.Renderer.duiMe = nil
      -- Also exercise standalone Move Halo mode (Blizzard mode / without DaylightUI)
      ns.Lab:ToggleMoveMode(true)
      assert(ns.Renderer.moveMode == true and ns.Renderer.mover and ns.Renderer.mover:IsShown(), "standalone mover should show")
      ns.Lab:ToggleMoveMode(false)
      assert(ns.Renderer.moveMode == false and not ns.Renderer.mover:IsShown(), "standalone mover should hide")
      ns.Renderer:Stop()
      return true
    end
    assert(TestDaylightMover() == true)
  `;

  if (lauxlib.luaL_dostring(L, to_luastring(harness)) !== 0) {
    throw new Error(lua.lua_tojsstring(L, -1));
  }

  return function render(c) {
    const call = `R_RECTS, R_TEXT, R_NBEATS, R_KX, R_KY, R_CAP = RenderCase(${JSON.stringify(c.paradigm || 'runes')}, ${JSON.stringify(c.keystone)}, ${JSON.stringify(c.glyphSet)}, ${JSON.stringify(c.palette)}, ${JSON.stringify(c.layout)}, ${c.cellPx}, ${JSON.stringify(c.payload)}, ${c.beatIdx}, ${c.showOutline}, ${c.showGlow}, ${JSON.stringify(c.anchor || 'center')})`;
    if (lauxlib.luaL_dostring(L, to_luastring(call)) !== 0) {
      throw new Error(lua.lua_tojsstring(L, -1));
    }
    const getStr = (k) => { lua.lua_getglobal(L, to_luastring(k)); const s = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); return s; };
    const getNum = (k) => { lua.lua_getglobal(L, to_luastring(k)); const n = lua.lua_tonumber(L, -1); lua.lua_pop(L, 1); return n; };
    return {
      rects: getStr('R_RECTS').split(';').filter(Boolean),
      text: getStr('R_TEXT'),
      nBeats: getNum('R_NBEATS'),
      kx: getNum('R_KX'),
      ky: getNum('R_KY'),
      capBytes: getNum('R_CAP'),
    };
  };
}

function compositeToImage(rects) {
  // Bright Dun Morogh snow background so quiet-socket & contrast bugs cannot hide.
  const data = Buffer.alloc(PHYS_W * PHYS_H * 3);
  for (let i = 0; i < PHYS_W * PHYS_H; i++) {
    data[i * 3] = 212; data[i * 3 + 1] = 220; data[i * 3 + 2] = 228;
  }
  for (const line of rects) {
    const [blend, xs, ys, ws, hs, rs, gs, bs, as] = line.split(',');
    const x0 = Math.max(0, Number(xs)), y0 = Math.max(0, Number(ys));
    const x1 = Math.min(PHYS_W, Number(xs) + Number(ws));
    const y1 = Math.min(PHYS_H, Number(ys) + Number(hs));
    const r = Number(rs) * 255, g = Number(gs) * 255, b = Number(bs) * 255, a = Number(as);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * PHYS_W + x) * 3;
        if (blend === 'ADD') {
          data[i] = Math.min(255, Math.round(data[i] + r * a));
          data[i + 1] = Math.min(255, Math.round(data[i + 1] + g * a));
          data[i + 2] = Math.min(255, Math.round(data[i + 2] + b * a));
        } else if (a >= 0.999) {
          data[i] = Math.round(r); data[i + 1] = Math.round(g); data[i + 2] = Math.round(b);
        } else {
          data[i] = Math.round(r * a + data[i] * (1 - a));
          data[i + 1] = Math.round(g * a + data[i + 1] * (1 - a));
          data[i + 2] = Math.round(b * a + data[i + 2] * (1 - a));
        }
      }
    }
  }
  return { width: PHYS_W, height: PHYS_H, channels: 3, data };
}

const render = runLuaRender([]);
let pass = 0, fail = 0;

// Test matrix: all 3 keystone modes x both lore glyph sets x palettes x layouts x cell sizes + multi-beat context reassembly!
const matrix = [];
for (const keystone of ['capstone', 'band', 'bar']) {
  for (const glyphSet of ['titan', 'tinker']) {
    matrix.push({ keystone, glyphSet, palette: 'rizzik8', layout: 'arc8', cellPx: 2, payload: 'ask', showOutline: true, showGlow: true });
    matrix.push({ keystone, glyphSet, palette: 'fizzi4', layout: 'ring8', cellPx: 2, payload: 'ask', showOutline: true, showGlow: true });
    matrix.push({ keystone, glyphSet, palette: 'prism', layout: 'arc12', cellPx: 3, payload: 'context', showOutline: false, showGlow: true });
  }
}
matrix.push({ keystone: 'capstone', glyphSet: 'titan', palette: 'rizzik4', layout: 'ring12', cellPx: 2, payload: 'context', showOutline: true, showGlow: true });
matrix.push({ keystone: 'capstone', glyphSet: 'titan', palette: 'rizzik16', layout: 'ring12', cellPx: 2, payload: 'ask', showOutline: false, showGlow: true });
matrix.push({ keystone: 'capstone', glyphSet: 'titan', palette: 'fizzi16', layout: 'ring16', cellPx: 2, payload: 'context', showOutline: false, showGlow: true });
matrix.push({ keystone: 'capstone', glyphSet: 'titan', palette: 'rizzik16', layout: 'arc16', cellPx: 2, payload: 'turn1', showOutline: false, showGlow: true });
matrix.push({ keystone: 'capstone', glyphSet: 'titan', palette: 'fizzi8', layout: 'ring12', cellPx: 2, payload: 'tip', showOutline: false, showGlow: true });
matrix.push({ keystone: 'band', glyphSet: 'tinker', palette: 'fizzi8', layout: 'arc8', cellPx: 3, payload: 'tip', showOutline: true, showGlow: true });
// 4 new Rune constellation shapes (Twin Halo centered-Capstone, Winged Crest, Diamond Ward, Twin Pillars) with 4c + outline + glow
for (const layout of ['halo16', 'wings12', 'diamond12', 'pillars12']) {
  matrix.push({ paradigm: 'runes', keystone: 'capstone', glyphSet: 'titan', palette: 'fizzi4', layout, cellPx: 2, payload: 'ask', showOutline: true, showGlow: true });
}
// Winner regression: Centered-Capstone Titan Twin Halo (halo16, 4c, outline+glow, movable 'halo' anchor, Fizzi + Rizzik, tip/ask/context/turn1)
for (const [palette, payload, cellPx] of [
  ['fizzi4', 'tip', 2],
  ['fizzi4', 'ask', 2],
  ['rizzik4', 'ask', 2],
  ['fizzi4', 'context', 2],
  ['rizzik4', 'turn1', 2],
  ['fizzi4', 'ask', 3],
]) {
  matrix.push({ paradigm: 'runes', keystone: 'capstone', glyphSet: 'titan', palette, layout: 'halo16', cellPx, payload, showOutline: true, showGlow: true, anchor: 'halo' });
}
// All 10 new non-QR Visual Uplink paradigms (4c + outline + glow, full multi-beat round-trip!)
for (const paradigm of ['bezel', 'starlight', 'leylines', 'mandala', 'heptapod', 'aurora', 'naaru', 'helix', 'orbs', 'sunwell']) {
  matrix.push({ paradigm, keystone: 'clasp', glyphSet: 'titan', palette: 'fizzi4', layout: 'ring12', cellPx: 2, payload: 'ask', showOutline: true, showGlow: true });
  matrix.push({ paradigm, keystone: 'clasp', glyphSet: 'titan', palette: 'rizzik8', layout: 'ring12', cellPx: 2, payload: 'tip', showOutline: true, showGlow: true });
}

let sampleTgaPath = null;
for (const cfg of matrix) {
  const first = render({ ...cfg, beatIdx: 1 });
  const coll = P.beatCollector();
  let decodedText = null;
  try {
    for (let b = 1; b <= first.nBeats; b++) {
      const r = b === 1 ? first : render({ ...cfg, beatIdx: b });
      const rawImg = compositeToImage(r.rects);
      const tgaBuf = encodeTGA(rawImg);
      const img = decodeTGA(tgaBuf);
      // Save one real TGA to test inspectScreenshot() CLI path end-to-end.
      if (!sampleTgaPath && cfg.keystone === 'capstone' && cfg.glyphSet === 'titan' && b === 1) {
        sampleTgaPath = path.join(os.tmpdir(), 'runelab-selftest-sample.tga');
        fs.writeFileSync(sampleTgaPath, tgaBuf);
      }
      const hit = P.locate(img, { stride: 2 });
      if (!hit) throw new Error(`locate failed at beat ${b}`);
      if (hit.x !== r.kx || hit.y !== r.ky || hit.cell !== cfg.cellPx) {
        throw new Error(`origin/cell mismatch: got (${hit.x},${hit.y}) s=${hit.cell}, expected (${r.kx},${r.ky}) s=${cfg.cellPx}`);
      }
      const det = P.decodeRunesDetailed(img, hit.x, hit.y, hit.cell);
      const expectedMode = (cfg.paradigm && cfg.paradigm !== 'runes') ? 'clasp' : cfg.keystone;
      if (det.mode !== expectedMode) throw new Error(`mode ${det.mode} != ${expectedMode}`);
      if (expectedMode === 'clasp') {
        if (det.header.shape !== cfg.paradigm) throw new Error(`shape ${det.header.shape} != ${cfg.paradigm}`);
      } else {
        if (det.header.glyphSet !== cfg.glyphSet) throw new Error(`glyphSet ${det.header.glyphSet} != ${cfg.glyphSet}`);
      }
      const payload = parseFrame(Buffer.from(det.bytes));
      if (first.nBeats === 1) {
        decodedText = payload.toString('utf8');
      } else {
        const whole = coll.add(payload);
        if (whole) decodedText = parseFrame(Buffer.from(whole)).toString('utf8');
      }
    }
    if (decodedText !== first.text) throw new Error('reassembled text mismatch');
    pass++;
  } catch (e) {
    fail++;
    console.error('LUA->TGA FAIL:', cfg, e.message);
  }
}

console.log(`Lua -> TGA -> Node round-trips (over bright snow, 0.71 UI scale): ${pass} pass, ${fail} fail`);
if (sampleTgaPath) {
  const res = inspectScreenshot(sampleTgaPath);
  fs.unlinkSync(sampleTgaPath);
  if (!res.ok) fail++;
}
if (fail > 0) process.exit(1);
