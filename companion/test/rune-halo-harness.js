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
// fengari is Lua 5.3, so it is NOT a Lua 5.1 check: see lua51.test.js and the static checks in
// runehalo.test.js.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ADDON_NAME, ADDON_SRC } from '../src/config.js';
import { MOCK_GUARDS } from './mock-guards.js';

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

// The addon files in the order the .toc loads them.
export function tocFiles() {
  return fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8')
    .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.replace(/\\/g, '/'));
}

// Every Uplink Style but the Rune Halo (#144), and one that only the tests load.
export const STYLE_FILES = tocFiles().filter((f) => f.startsWith('transport/styles/'));
export const TEST_STYLE_FILE = path.relative(ADDON_SRC, path.join(import.meta.dirname, 'fixtures', 'uplink', 'test_beacon.lua'));

export const RUNE_HALO_FILES = ['core/Locale.lua', 'core/Json.lua', 'ui/Theme.lua', 'transport/RuneHalo.lua', ...STYLE_FILES];

// The WoW mock. `PHYS_W/PHYS_H` = physical screen, `UI_SCALE` = UIParent's effective
// scale (physical pixels per UI unit; 0.7111 = a realistic Classic UI scale).
export function wowMock({ physW = 1920, physH = 1080, uiScale = 0.7111111 } = {}) {
  return `
    ${MOCK_GUARDS}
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

    -- Texture and frame-layout counters for performance regression tests (#136):
    --   CELL_CALLS: texture calls on OVERLAY / BORDER (not BACKGROUND glows/motes)
    --   SET_DRAW_LAYER_CALLS: SetDrawLayer calls on any texture
    --   ROOT_DIRTY_CALLS: ClearAllPoints / SetPoint / SetSize on ns.RuneHalo.root
    --   FRAME_LAYOUT_CALLS: SetPoint / SetSize / ClearAllPoints on child frames of root
    --   DRAW_CALLS: every call that creates a texture or changes a texture or frame
    --   LAYOUT_CALLS: those that move or resize one
    CELL_CALLS = 0
    DRAW_CALLS = 0
    LAYOUT_CALLS = {}
    local LAYOUT = { SetPoint = true, SetAllPoints = true, ClearAllPoints = true, SetSize = true, SetWidth = true, SetHeight = true }
    local DRAWS = { SetTexture = true, SetColorTexture = true, SetVertexColor = true, SetTexCoord = true, SetRotation = true,
      SetAlpha = true, SetBlendMode = true, SetDrawLayer = true, SetShown = true, Show = true, Hide = true, SetFrameLevel = true, SetFrameStrata = true }
    local function countCalls(region)
      for name, fn in pairs(region) do
        if type(fn) == "function" and (LAYOUT[name] or DRAWS[name]) then
          region[name] = function(...)
            DRAW_CALLS = DRAW_CALLS + 1
            if LAYOUT[name] then LAYOUT_CALLS[#LAYOUT_CALLS + 1] = region end
            return fn(...)
          end
        end
      end
    end
    SET_DRAW_LAYER_CALLS = 0
    ROOT_DIRTY_CALLS = 0
    FRAME_LAYOUT_CALLS = 0
    local LAYER_ORDER = { BACKGROUND = 1, BORDER = 2, ARTWORK = 3, OVERLAY = 4, HIGHLIGHT = 5 }
    LAYER_ORDER_MAP = LAYER_ORDER

    local function newTexture(owner, layer, sublevel)
      TEX_SEQ = TEX_SEQ + 1
      DRAW_CALLS = DRAW_CALLS + 1
      local t = { _owner = owner, _layer = layer or "ARTWORK", _sub = sublevel or 0, _seq = TEX_SEQ,
        _shown = true, _blend = "BLEND", _color = nil, _vertex = { 1, 1, 1, 1 },
        _rel = nil, _x = 0, _y = 0, _w = 0, _h = 0, _uv = nil }
      function t:SetTexture(p, _, _, filter) self._path = p; self._filter = filter end
      function t:SetBlendMode(m) self._blend = m end
      local function counted(self) if self._layer ~= "BACKGROUND" then CELL_CALLS = CELL_CALLS + 1 end end
      function t:SetDrawLayer(layer, sub)
        self._layer = layer; self._sub = sub or 0
        SET_DRAW_LAYER_CALLS = SET_DRAW_LAYER_CALLS + 1
        counted(self)
      end
      function t:GetDrawLayer() return self._layer, self._sub end
      function t:SetColorTexture(r, g, b, a) self._color = { r, g, b, a == nil and 1 or a }; counted(self) end
      function t:SetVertexColor(r, g, b, a) MOCK_GUARD.SetVertexColor(r, g, b, a); self._vertex = { r, g, b, a == nil and 1 or a } end
      function t:ClearAllPoints() self._rel = nil; counted(self) end
      function t:SetPoint(pt, ...)
        MOCK_GUARD.SetPoint(pt, ...)
        local rel, _, x, y = ...
        self._rel = rel; self._x = x or 0; self._y = y or 0; counted(self)
      end
      function t:SetAllPoints() end
      function t:SetSize(w, h) MOCK_GUARD.SetSize(w, h); self._w = w; self._h = h; counted(self) end
      function t:SetWidth(w) MOCK_GUARD.SetWidth(w); self._w = w end
      function t:SetHeight(h) MOCK_GUARD.SetHeight(h); self._h = h end
      function t:SetTexCoord(...)
        MOCK_GUARD.SetTexCoord(...)
        self._uv = { ... }
      end
      function t:SetRotation(a) self._rot = a end
      function t:SetAlpha(a) MOCK_GUARD.SetAlpha(a); self._alpha = a end
      function t:SetShown(on) if on then self:Show() else self:Hide() end end
      function t:Show() self._shown = true; counted(self) end
      function t:Hide() self._shown = false; counted(self) end
      function t:IsShown() return self._shown end
      owner._textures[#owner._textures + 1] = t
      countCalls(t)
      return t
    end

    local function centerOf(f)
      if f._cx then return f._cx, f._cy end
      local p = f._points[1]
      if not (p and p[2] == UIParent) then return nil end
      -- How far a point is right of and above the centre of a w x h box.
      local function from(pt, w, h)
        local x = pt:find("LEFT") and -w / 2 or pt:find("RIGHT") and w / 2 or 0
        local y = pt:find("BOTTOM") and -h / 2 or pt:find("TOP") and h / 2 or 0
        return x, y
      end
      local eff = effScale(f)
      local w, h = PHYS_W / eff, PHYS_H / eff
      local px, py = from(p[3], w, h)
      local ox, oy = from(p[1], f._w, f._h)
      return w / 2 + px + p[4] - ox, h / 2 + py + p[5] - oy
    end

    local function isUnderHaloRoot(f)
      local root = ns and ns.RuneHalo and ns.RuneHalo.root
      if not root or f == root then return false end
      local cur = f._parent
      while cur do
        if cur == root then return true end
        cur = cur._parent
      end
      return false
    end

    function CreateFrame(kind, name, parent, tpl)
      local f = {
        _kind = kind, _name = name, _parent = parent, _shown = true, _textures = {}, _children = {}, _scripts = {},
        _points = {}, _rel = nil, _x = 0, _y = 0, _w = 0, _h = 0, _scale = 1, _strata = "MEDIUM",
        _level = (parent and (parent._level or 0) or 0) + 1, _mouse = true, _events = {},
      }
      if parent then parent._children[#parent._children + 1] = f end
      if name then _G[name] = f end
      local function isHaloRoot(self) return ns and ns.RuneHalo and self == ns.RuneHalo.root end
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
      function f:ClearAllPoints()
        self._points = {}; self._rel = nil; self._x = 0; self._y = 0
        if isHaloRoot(self) then ROOT_DIRTY_CALLS = ROOT_DIRTY_CALLS + 1
        elseif isUnderHaloRoot(self) then FRAME_LAYOUT_CALLS = FRAME_LAYOUT_CALLS + 1 end
      end
      function f:SetPoint(pt, ...)
        MOCK_GUARD.SetPoint(pt, ...)
        local rel, relPt, x, y = ...
        local replaced = false
        for i, p in ipairs(self._points) do
          if p[1] == pt then self._points[i] = { pt, rel, relPt or pt, x or 0, y or 0 }; replaced = true; break end
        end
        if not replaced then self._points[#self._points + 1] = { pt, rel, relPt or pt, x or 0, y or 0 } end
        self._rel = rel; self._x = x or 0; self._y = y or 0; self._cx, self._cy = nil, nil
        if isHaloRoot(self) then ROOT_DIRTY_CALLS = ROOT_DIRTY_CALLS + 1
        elseif isUnderHaloRoot(self) then FRAME_LAYOUT_CALLS = FRAME_LAYOUT_CALLS + 1 end
      end
      function f:SetAllPoints(rel)
        local target = rel or self._parent
        self._points = { { "TOPLEFT", target, "TOPLEFT", 0, 0 }, { "BOTTOMRIGHT", target, "BOTTOMRIGHT", 0, 0 } }
        self._rel = target; self._x = 0; self._y = 0; self._cx, self._cy = nil, nil
      end
      function f:GetPoint(i) local p = self._points[i or 1]; if p then return p[1], p[2], p[3], p[4], p[5] end end
      function f:SetSize(w, h)
        MOCK_GUARD.SetSize(w, h)
        self._w = w; self._h = h
        if isHaloRoot(self) then ROOT_DIRTY_CALLS = ROOT_DIRTY_CALLS + 1
        elseif isUnderHaloRoot(self) then FRAME_LAYOUT_CALLS = FRAME_LAYOUT_CALLS + 1 end
      end
      function f:SetWidth(w) MOCK_GUARD.SetWidth(w); self._w = w end
      function f:SetHeight(h) MOCK_GUARD.SetHeight(h); self._h = h end
      function f:GetWidth() return self._w end
      function f:GetHeight() return self._h end
      function f:GetCenter() return centerOf(self) end
      function f:GetScale() return self._scale end
      function f:SetScale(s) self._scale = s end
      function f:GetEffectiveScale() return effScale(self) end
      function f:SetAlpha(a) MOCK_GUARD.SetAlpha(a); self._alpha = a end
      function f:SetShown(on) self._shown = on and true or false end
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
      countCalls(f)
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

    -- Top-left of a frame or texture relative to the halo frame, in UI units.
    function REL_ROOT(region)
      if region == ns.RuneHalo.root then return 0, 0 end
      local anchor = region._rel or region._parent or region._owner
      local x, y = 0, 0
      if anchor then x, y = REL_ROOT(anchor) end
      return x + (region._x or 0), y + (region._y or 0)
    end
    -- Alpha a frame gives its textures.
    local function frameAlpha(f)
      return (f._alpha or 1) * (f._parent and f ~= ns.RuneHalo.root and frameAlpha(f._parent) or 1)
    end
    FRAME_ALPHA = frameAlpha

    -- Visible textures across the halo frame and all child frames as
    -- "layer,sub,seq,blend,x,y,w,h,r,g,b,a;..." in physical pixels (top-left origin).
    function DUMP_HALO()
      local root = ns.RuneHalo.root
      if not root or not IS_VISIBLE(root) then return "" end
      local toPx = effScale(root)
      local out = {}
      local function walk(f)
        if not f._shown then return end
        local fa = frameAlpha(f)
        for _, t in ipairs(f._textures) do
          if t._shown then
            local c = t._color or t._vertex
            local tx, ty = REL_ROOT(t)
            out[#out + 1] = string.format("%d,%d,%d,%s,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f",
              LAYER_ORDER[t._layer] or 3, t._sub, t._seq, t._blend,
              tx * toPx, -ty * toPx, t._w * toPx, t._h * toPx, c[1], c[2], c[3], (c[4] or 1) * (t._alpha or 1) * fa)
          end
        end
        for _, ch in ipairs(f._children) do walk(ch) end
      end
      walk(root)
      return table.concat(out, ";")
    end

    function VISIBLE_COUNT(layer)
      local root = ns.RuneHalo.root
      if not root or not IS_VISIBLE(root) then return 0 end
      local n = 0
      local function walk(f)
        if not f._shown then return end
        for _, t in ipairs(f._textures) do
          if t._shown and t._layer == layer then n = n + 1 end
        end
        for _, ch in ipairs(f._children) do walk(ch) end
      end
      walk(root)
      return n
    end

    function TOTAL_HALO_TEXTURES()
      local root = ns.RuneHalo.root
      if not root then return 0 end
      local n = 0
      local function walk(f)
        n = n + #f._textures
        for _, ch in ipairs(f._children) do walk(ch) end
      end
      walk(root)
      return n
    end

    function WALK_HALO_TEXTURES(fn)
      local root = ns.RuneHalo.root
      if not root then return end
      local function walk(f)
        for _, t in ipairs(f._textures) do fn(t, f) end
        for _, ch in ipairs(f._children) do walk(ch) end
      end
      walk(root)
    end

    -- A deterministic persona for the palette and Uplink Style (optional ids; without them those of
    -- the real Personas.list, if it is loaded).
    local REAL_PERSONAS = nil
    function SET_PERSONA(id, pal, style)
      if not REAL_PERSONAS and ns.Personas and ns.Personas.list then REAL_PERSONAS = ns.Personas end
      local real = REAL_PERSONAS and REAL_PERSONAS.list and REAL_PERSONAS.list[id]
      local resolvedPal = pal or (real and real.palette) or (id == "rizzik" and "crimson" or "cyan")
      local resolvedStyle = style or (real and real.uplinkStyle)
      ns.Personas = { Current = function() return { id = id, palette = resolvedPal, uplinkStyle = resolvedStyle } end }
    end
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
            if DUI.initScale then frame._scale = DUI.initScale end -- a scale DaylightUI saved before /reload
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

// ---------------------------------------------------------------------------------------
// Whole-addon mock (halo-e2e.test.js): everything Core:Ask -> Collect -> Uplink ->
// RuneHalo -> Live needs on top of wowMock(), so the REAL addon files (in toc order) run
// without a fake renderer. Append it right after wowMock().
//
//  - frames/textures keep wowMock's hierarchical model (so the halo composites) and get
//    a permissive fallback for the UI widgets' many cosmetic methods (private `_x`
//    fields excluded, so the model itself is never shadowed);
//  - C_Timer.After is a real timer queue on the fake clock NOW; STEP(dt) is one rendered
//    frame (OnUpdate of every visible frame, then the due timers), RUN_FOR(sec) many;
//  - `time()` follows NOW, so Core/Live timestamps and CONTROL ts agree with the game;
//  - the game APIs Collect reads (30 quests, a hunter...) so a plain question already
//    needs several Beats.
export const CORE_MOCK = `
  local function noop() end
  local FALLBACK = { __index = function(_, k)
    if type(k) == "string" and k:sub(1, 1) ~= "_" then return noop end
  end }
  local rawCreateFrame = CreateFrame
  CreateFrame = function(...)
    local f = rawCreateFrame(...)
    local rawTexture = f.CreateTexture
    function f:CreateTexture(...) return setmetatable(rawTexture(self, ...), FALLBACK) end
    local rawFont = f.CreateFontString
    function f:CreateFontString(...) return setmetatable(rawFont(self, ...), FALLBACK) end
    return setmetatable(f, FALLBACK)
  end
  setmetatable(UIParent, FALLBACK)
  CreateFont = function() return setmetatable({}, FALLBACK) end
  UISpecialFrames = {}
  tinsert = table.insert
  date = os.date
  GetLocale = function() return "enUS" end
  GetAddOnMetadata = function() return "1.13.1" end
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  UnitName = function() return "Sharp" end
  UnitLevel = function() return 33 end
  UnitClass = function() return "Hunter", "HUNTER" end
  UnitRace = function() return "Dwarf" end
  UnitFactionGroup = function() return "Alliance" end
  UnitExists = function(u) return u == "player" end
  GetRealmName = function() return "Forever" end
  GetInventoryItemLink = function() return nil end
  PlaySoundFile = function() return false end
  C_QuestLog = {
    GetNumQuestLogEntries = function() return 30 end,
    GetInfo = function(i) return { title = "Quest " .. i .. " with a fairly long name", level = 30, questID = 1000 + i } end,
    GetQuestObjectives = function() return { { text = "Something: 3/10", finished = false } } end,
  }
  GetQuestLogQuestText = function() return "d", "Kill 10 things and return to the scout at the camp." end
  -- Fake profiler clock: every call costs 0.5 ms, so Core's 4 ms budget is ~8 steps.
  local fakeMs = 0
  debugprofilestop = function() fakeMs = fakeMs + 0.5; return fakeMs end

  -- Timers on the fake clock.
  TIMED = {}
  C_Timer = {
    After = function(d, fn) TIMED[#TIMED + 1] = { at = NOW + d, fn = fn } end,
    NewTicker = function() end,
  }
  function FIRE_DUE()
    while true do
      local bestIdx, bestAt
      for i, t in ipairs(TIMED) do
        if t.at <= NOW + 1e-9 and (not bestAt or t.at < bestAt) then bestIdx, bestAt = i, t.at end
      end
      if not bestIdx then return end
      table.remove(TIMED, bestIdx).fn()
    end
  end
  time = function() return math.floor(1700000000 + (NOW - 1000)) end
  function STEP(dt) TICK(dt or 1 / 60); FIRE_DUE() end
  function RUN_FOR(sec, dt)
    dt = dt or 1 / 60
    for _ = 1, math.ceil(sec / dt - 1e-9) do STEP(dt) end
  end

  function FIRE_EVENT(event, ...)
    for _, f in ipairs(ALL_FRAMES) do
      local fn = f._scripts.OnEvent
      if fn then fn(f, event, ...) end
    end
  end

  -- Starts the addon like the client does; the Downlink reads nothing until DELIVER().
  SLOT_QUEUE = {}
  function BOOT(addonName)
    ns.Live:SetHooks({
      sentinelProbe = function() return true end,
      slotReader = function(_, cb)
        local f = table.remove(SLOT_QUEUE, 1)
        if f then cb({ status = "ok", frame = f }) else cb({ status = "empty" }) end
      end,
    })
    local ck = ns.CharKey and ns.CharKey.Current and ns.CharKey.Current()
    ForeverAICompanionNext_DB = ForeverAICompanionNext_DB or { personas = ck and { [ck] = "fizzi" } or {} }
    FIRE_EVENT("ADDON_LOADED", addonName)
    FIRE_EVENT("PLAYER_LOGIN")
    ns.Live:SetAppState("ready")
    RUN_FOR(5)
  end
  -- A CONTROL frame as the Downlink decoder hands it to Live (no font slots in this test:
  -- the companion's own Downlink encoding is covered by downlink.test.js).
  function DELIVER(payload)
    payload.ts = time()
    ns.Live:DispatchFrame({ type = 2, seq = 0, fin = true, messageId = 1, payload = payload })
  end
`;
