// Shared harness for the Rune Halo renderer tests (Track 8, #43).
//
// A persistent fengari (Lua 5.3) state with a WoW mock realistic enough for
// transport/RuneHalo.lua: a hierarchical frame/texture mock (strata, levels,
// draw layers, effective scales, parent visibility so a frame under a hidden
// UIParent gets no OnUpdate), a fake GetTime clock, and a compositor that turns
// the visible textures into pixels the same way the game draws them
// (BACKGROUND -> BORDER -> ARTWORK -> OVERLAY, sublevel, creation order; ADD blend
// for glow). Ported from the prototype's selftest-lua.mjs mock.
//
// fengari is Lua 5.3, so it is NOT a Lua 5.1 check: see the static checks in
// runehalo.test.js for the 5.1-only rules.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ADDON_NAME, ADDON_SRC } from '../src/config.js';

const require = createRequire(import.meta.url);

// One persistent Lua state: load addon files, run scripts, read back RESULT.
export class LuaSession {
  constructor(files, prelude = '') {
    const { lua, lauxlib, lualib, to_luastring } = require('fengari');
    this.lua = lua;
    this.lauxlib = lauxlib;
    this.to_luastring = to_luastring;
    this.L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(this.L);
    files.forEach((f, i) => this.setString(`SRC_${i}`, fs.readFileSync(path.join(ADDON_SRC, f), 'utf8')));
    this.exec(`
      ${prelude}
      ns = ns or {}
      for i = 0, ${files.length - 1} do
        local f = assert(load(_G["SRC_" .. i], "addon" .. i))
        f("${ADDON_NAME}", ns)
      end`);
  }

  setString(name, value) {
    this.lua.lua_pushstring(this.L, this.to_luastring(value));
    this.lua.lua_setglobal(this.L, this.to_luastring(name));
  }

  exec(code) {
    if (this.lauxlib.luaL_dostring(this.L, this.to_luastring(code)) !== 0) {
      throw new Error(this.lua.lua_tojsstring(this.L, -1));
    }
  }

  // Runs `code` and returns the global RESULT it sets.
  run(code) {
    this.exec(`RESULT = nil\n${code}`);
    this.lua.lua_getglobal(this.L, this.to_luastring('RESULT'));
    const out = this.lua.lua_tojsstring(this.L, -1);
    this.lua.lua_pop(this.L, 1);
    return out;
  }
}

export const RUNE_HALO_FILES = ['core/Locale.lua', 'core/Json.lua', 'ui/Theme.lua', 'transport/RuneHalo.lua'];

// The WoW mock. `PHYS_W/PHYS_H` = physical screen, `UI_SCALE` = UIParent's effective
// scale (physical pixels per UI unit; 0.7111 = a realistic Classic UI scale).
export function wowMock({ physW = 1920, physH = 1080, uiScale = 0.7111111 } = {}) {
  return `
    PHYS_W, PHYS_H, UI_SCALE = ${physW}, ${physH}, ${uiScale}
    UI_H = PHYS_H / UI_SCALE
    NOW = 1000
    function GetTime() return NOW end
    function GetPhysicalScreenSize() return PHYS_W, PHYS_H end
    function GetCVar() return nil end
    SlashCmdList = {}
    PRINTED = {}
    function print(...)
      local parts = {}
      for i = 1, select("#", ...) do parts[#parts + 1] = tostring((select(i, ...))) end
      PRINTED[#PRINTED + 1] = table.concat(parts, " ")
    end
    function strtrim(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
    TIMERS = {}
    C_Timer = { After = function(d, fn) TIMERS[#TIMERS + 1] = fn end }
    function FLUSH_TIMERS() local t = TIMERS; TIMERS = {}; for _, fn in ipairs(t) do fn() end end

    ALL_FRAMES = {}
    local TEX_SEQ = 0
    local function effScale(f)
      local s = f._scale or 1
      if f._parent then return s * effScale(f._parent) end
      return s
    end
    function IS_VISIBLE(f)
      return f._shown and (not f._parent or IS_VISIBLE(f._parent)) or false
    end
    EFF_SCALE = effScale

    local LAYER_ORDER = { BACKGROUND = 1, BORDER = 2, ARTWORK = 3, OVERLAY = 4, HIGHLIGHT = 5 }
    LAYER_ORDER_MAP = LAYER_ORDER

    local function newTexture(owner, layer, sublevel)
      TEX_SEQ = TEX_SEQ + 1
      local t = { _owner = owner, _layer = layer or "ARTWORK", _sub = sublevel or 0, _seq = TEX_SEQ,
        _shown = true, _blend = "BLEND", _color = nil, _vertex = { 1, 1, 1, 1 }, _x = 0, _y = 0, _w = 0, _h = 0 }
      function t:SetTexture(p) self._path = p end
      function t:SetBlendMode(m) self._blend = m end
      function t:SetDrawLayer(layer, sub) self._layer = layer; self._sub = sub or 0 end
      function t:GetDrawLayer() return self._layer, self._sub end
      function t:SetColorTexture(r, g, b, a) self._color = { r, g, b, a == nil and 1 or a } end
      function t:SetVertexColor(r, g, b, a) self._vertex = { r, g, b, a == nil and 1 or a } end
      function t:ClearAllPoints() end
      function t:SetPoint(pt, rel, relPt, x, y) self._x = x or 0; self._y = y or 0 end
      function t:SetAllPoints() end
      function t:SetSize(w, h) self._w = w; self._h = h end
      function t:SetWidth(w) self._w = w end
      function t:SetHeight(h) self._h = h end
      function t:SetTexCoord() end
      function t:SetAlpha(a) self._alpha = a end
      function t:Show() self._shown = true end
      function t:Hide() self._shown = false end
      function t:IsShown() return self._shown end
      owner._textures[#owner._textures + 1] = t
      return t
    end

    local function centerOf(f)
      if f._cx then return f._cx, f._cy end
      local p = f._points[1]
      if p and p[1] == "CENTER" and p[2] == UIParent then
        local eff = effScale(f)
        if p[3] == "TOPLEFT" then return p[4], PHYS_H / eff + p[5] end
        if p[3] == "TOP" then return PHYS_W / (2 * eff) + p[4], PHYS_H / eff + p[5] end
      end
      return nil
    end

    function CreateFrame(kind, name, parent, tpl)
      local f = {
        _kind = kind, _name = name, _parent = parent, _shown = true, _textures = {}, _scripts = {},
        _points = {}, _w = 0, _h = 0, _scale = 1, _strata = "MEDIUM", _level = (parent and (parent._level or 0) or 0) + 1,
        _mouse = true, _events = {},
      }
      if name then _G[name] = f end
      function f:SetParent(p) self._parent = p end
      function f:GetParent() return self._parent end
      function f:GetName() return self._name end
      function f:SetFrameStrata(s) self._strata = s end
      function f:GetFrameStrata() return self._strata end
      function f:SetFrameLevel(l) self._level = l end
      function f:GetFrameLevel() return self._level end
      function f:SetToplevel(v) self._toplevel = v end
      function f:SetMovable(v) self._movable = v end
      function f:EnableMouse(v) self._mouse = v ~= false end
      function f:IsMouseEnabled() return self._mouse end
      function f:SetClampedToScreen(v) self._clamped = v end
      function f:RegisterForDrag(...) self._drag = { ... } end
      function f:RegisterEvent(e) self._events[e] = true end
      function f:StartMoving() self._moving = true end
      function f:StopMovingOrSizing() self._moving = false end
      function f:ClearAllPoints() self._points = {} end
      function f:SetPoint(pt, rel, relPt, x, y) self._points[#self._points + 1] = { pt, rel, relPt or pt, x or 0, y or 0 }; self._cx, self._cy = nil, nil end
      function f:GetPoint(i) local p = self._points[i or 1]; if p then return p[1], p[2], p[3], p[4], p[5] end end
      function f:SetSize(w, h) self._w = w; self._h = h end
      function f:SetWidth(w) self._w = w end
      function f:SetHeight(h) self._h = h end
      function f:GetWidth() return self._w end
      function f:GetHeight() return self._h end
      function f:GetCenter() return centerOf(self) end
      function f:GetScale() return self._scale end
      function f:SetScale(s) self._scale = s end
      function f:GetEffectiveScale() return effScale(self) end
      function f:Show() self._shown = true end
      function f:Hide() self._shown = false end
      function f:IsShown() return self._shown end
      function f:IsVisible() return IS_VISIBLE(self) end
      function f:SetScript(ev, fn) self._scripts[ev] = fn end
      function f:GetScript(ev) return self._scripts[ev] end
      function f:HookScript(ev, fn) self._scripts[ev] = fn end
      function f:CreateTexture(_, layer, _, sub) return newTexture(self, layer, sub) end
      function f:CreateFontString()
        return setmetatable({}, { __index = function(t, k) return function() end end })
      end
      ALL_FRAMES[#ALL_FRAMES + 1] = f
      return f
    end

    UIParent = CreateFrame("Frame", "UIParent", nil)
    UIParent._scale = UI_SCALE
    UIParent:SetSize(PHYS_W / UI_SCALE, UI_H)
    WorldFrame = CreateFrame("Frame", "WorldFrame", nil)

    -- One rendered frame: advances the fake clock and runs every visible OnUpdate
    -- (a frame under a hidden UIParent gets none, exactly like the client).
    function TICK(dt)
      NOW = NOW + dt
      local snapshot = {}
      for i, f in ipairs(ALL_FRAMES) do snapshot[i] = f end
      for _, f in ipairs(snapshot) do
        local fn = f._scripts.OnUpdate
        if fn and IS_VISIBLE(f) then fn(f, dt) end
      end
    end

    -- Visible textures of the halo frame as "layer,sub,seq,blend,x,y,w,h,r,g,b,a;..." in
    -- physical pixels (top-left origin), in game draw order is left to the caller.
    function DUMP_HALO()
      local root = ns.RuneHalo.root
      if not root or not IS_VISIBLE(root) then return "" end
      local toPx = effScale(root)
      local out = {}
      for _, t in ipairs(root._textures) do
        if t._shown then
          local c = t._color or t._vertex
          out[#out + 1] = string.format("%d,%d,%d,%s,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f",
            LAYER_ORDER[t._layer] or 3, t._sub, t._seq, t._blend,
            t._x * toPx, -t._y * toPx, t._w * toPx, t._h * toPx, c[1], c[2], c[3], c[4] or 1)
        end
      end
      return table.concat(out, ";")
    end

    function VISIBLE_COUNT(layer)
      local root = ns.RuneHalo.root
      if not root or not IS_VISIBLE(root) then return 0 end
      local n = 0
      for _, t in ipairs(root._textures) do
        if t._shown and t._layer == layer then n = n + 1 end
      end
      return n
    end

    -- A deterministic persona for the palette.
    function SET_PERSONA(id) ns.Personas = { Current = function() return { id = id } end } end
  `;
}

export const hexToLua = (buf) => buf.toString('hex');

// Lua helper turning a hex string into the raw byte string BuildBeat takes.
export const HEX_LUA = `
  function FROM_HEX(h) return (h:gsub("%x%x", function(x) return string.char(tonumber(x, 16)) end)) end
`;

export const LAYER_NAMES = ['', 'BACKGROUND', 'BORDER', 'ARTWORK', 'OVERLAY', 'HIGHLIGHT'];

// Parses DUMP_HALO() output.
export function parseRects(dump) {
  return dump.split(';').filter(Boolean).map((line) => {
    const f = line.split(',');
    return {
      layer: Number(f[0]), sub: Number(f[1]), seq: Number(f[2]), blend: f[3],
      x: Number(f[4]), y: Number(f[5]), w: Number(f[6]), h: Number(f[7]),
      r: Number(f[8]), g: Number(f[9]), b: Number(f[10]), a: Number(f[11]),
    };
  });
}

// Composites rects over bright snow (212,220,228) like the game would, cropped to
// the halo plus `margin` px (the capture helper emits a crop too). Returns an
// { width, height, channels: 3, data } image.
export function compositeRects(rects, physW, physH, margin = 40) {
  let x0 = physW, y0 = physH, x1 = 0, y1 = 0;
  for (const r of rects) {
    x0 = Math.min(x0, Math.round(r.x)); y0 = Math.min(y0, Math.round(r.y));
    x1 = Math.max(x1, Math.round(r.x + r.w)); y1 = Math.max(y1, Math.round(r.y + r.h));
  }
  x0 = Math.max(0, x0 - margin); y0 = Math.max(0, y0 - margin);
  x1 = Math.min(physW, x1 + margin); y1 = Math.min(physH, y1 + margin);
  const width = x1 - x0, height = y1 - y0;
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) { data[i * 3] = 212; data[i * 3 + 1] = 220; data[i * 3 + 2] = 228; }
  const sorted = [...rects].sort((a, b) => a.layer - b.layer || a.sub - b.sub || a.seq - b.seq);
  for (const rc of sorted) {
    const rx0 = Math.max(x0, Math.round(rc.x)), ry0 = Math.max(y0, Math.round(rc.y));
    const rx1 = Math.min(x1, Math.round(rc.x + rc.w)), ry1 = Math.min(y1, Math.round(rc.y + rc.h));
    const r = rc.r * 255, g = rc.g * 255, b = rc.b * 255;
    for (let y = ry0; y < ry1; y++) {
      for (let x = rx0; x < rx1; x++) {
        const i = ((y - y0) * width + (x - x0)) * 3;
        if (rc.blend === 'ADD') {
          data[i] = Math.min(255, Math.round(data[i] + r * rc.a));
          data[i + 1] = Math.min(255, Math.round(data[i + 1] + g * rc.a));
          data[i + 2] = Math.min(255, Math.round(data[i + 2] + b * rc.a));
        } else if (rc.a >= 0.999) {
          data[i] = Math.round(r); data[i + 1] = Math.round(g); data[i + 2] = Math.round(b);
        } else {
          data[i] = Math.round(r * rc.a + data[i] * (1 - rc.a));
          data[i + 1] = Math.round(g * rc.a + data[i + 1] * (1 - rc.a));
          data[i + 2] = Math.round(b * rc.a + data[i + 2] * (1 - rc.a));
        }
      }
    }
  }
  return { width, height, channels: 3, data };
}

// A DaylightUI.API v1 mock that records what the addon does with it.
export const DAYLIGHT_MOCK = `
  DUI = { reg = nil, onCalls = {}, scaleCalls = {}, resetCalls = {}, saveCalls = {}, pluginCalls = 0, unlockCb = nil, unlocked = false }
  DaylightUI = {
    RegisterPlugin = function() DUI.pluginCalls = DUI.pluginCalls + 1 end,
    API = {
      major = 1, minor = 28,
      IsUnlocked = function() return DUI.unlocked end,
      On = function(ev, fn, owner)
        DUI.onCalls[#DUI.onCalls + 1] = { ev = ev, owner = owner }
        if ev == "UnlockChanged" then DUI.unlockCb = fn end
        return { dead = false }
      end,
      For = function(name)
        DUI.forName = name
        return {
          RegisterPlugin = function() DUI.pluginCalls = DUI.pluginCalls + 1 end,
          RegisterMover = function(frame, key, label, def)
            DUI.reg = { frame = frame, key = key, label = label, def = def }
            return true
          end,
          SetMoverScale = function(key, s) DUI.scaleCalls[#DUI.scaleCalls + 1] = { key = key, s = s }; if DUI.reg then DUI.reg.frame._scale = s end end,
          ResetMover = function(key) DUI.resetCalls[#DUI.resetCalls + 1] = key end,
          SaveMover = function(key) DUI.saveCalls[#DUI.saveCalls + 1] = key end,
        }
      end,
    },
  }
`;
