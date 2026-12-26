// The Effort Look belongs to the Persona (#141, ADR-0023): live switching, the
// plain fallback, the ignored legacy setting and the one-file-per-look path,
// proven with a tiny look that exists only in the tests (fixtures/effort/).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { inflateSync } from 'node:zlib';
import { ADDON_SRC, wowPaths } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { writeAddonFiles } from '../src/install.js';
import { PERSONAS, PERSONA_IDS } from '../src/context/personas.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';
import { DEFAULT_UI_FILES, runUiLua } from './wow-ui-harness.js';

// Loaded right after ui/Effort.lua, where the .toc loads a real look.
const TEST_LOOK_FILE = path.relative(ADDON_SRC, path.join(import.meta.dirname, 'fixtures', 'effort', 'test_look.lua'));
const SHELL_FILES = DEFAULT_UI_FILES.filter((f) => !f.startsWith('ui/effort/'));
const WITH_TEST_LOOK = SHELL_FILES.flatMap((f) => (f === 'ui/Effort.lua' ? [f, TEST_LOOK_FILE] : [f]));

// Personas whose Effort Look is still to be built. A look ticket deletes its name.
const NOT_BUILT_YET = [
  // #116
  'fizzi',
  // #153
  'rizzik',
  // #118
  // #154
  'sylvara',
  // #155
  'veyra',
  // #156
  'korgath',
  // #157
  'vespera',
  // #119
  'torga',
];

// The real look files, as the .toc lists them.
const LOOK_FILES = DEFAULT_UI_FILES.filter((f) => f.startsWith('ui/effort/'));

const levels = (...names) => `{ model = "m", default = "l2", levels = {
  ${names.map((n, i) => `{ id = "l${i + 1}", name = "${n}" }`).join(', ')} } }`;
const SPEC = {
  2: levels('Low', 'High'),
  3: levels('Low', 'Medium', 'High'),
  4: levels('Low', 'Medium', 'High', 'Xhigh'),
  5: levels('Low', 'Medium', 'High', 'Xhigh', 'Max'),
  6: levels('Minimal', 'Low', 'Medium', 'High', 'Xhigh', 'Max'),
};

// A second look for switching to. It leaves strain and tilt set, as a careless
// look would, so the tests can see that neither leaks into the next one.
const OTHER_LOOK = `
  OTHER_FILE = "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\assets\\\\effort\\\\test_other.tga"
  ns.Effort:RegisterLook("test_other", {
    name = "Other",
    textures = { test_other = OTHER_FILE },
    art = function(c, o)
      c:put(20, "test_other", 162, 40, 48, 48, 1)
      ns.EffortDraw.fx.strain(1, "r")
      c:tilt(1, 2, 0, 0)
    end,
    btn = function(c) c:put(5, "test_other", 12, 12, 20, 20, 1) end,
  })
`;

const OPEN_PANEL = (spec = SPEC[5], theme = 'blizzard') => `
  ns.db = { ui = { theme = "${theme}" }, prefs = {} }
  ns.Personas:Set("fizzi")
  ns.Chats:Init()
  ns.Live:SetEffort(${spec})
  ns.Window:Show()
  local E = ns.Effort
  local OWN = "Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\assets\\\\effort\\\\test_look.tga"
  -- Textures a canvas currently has switched on, by picture file.
  local function drawn(canvas, file)
    local n = 0
    for _, t in ipairs(TEXTURES) do
      if t.shown and (file == nil or t.texture == file) and t.parent and t.parent.parent == canvas.root then n = n + 1 end
    end
    return n
  end
  local function plain()
    return E.panel.listBox:IsShown() and not E.panel.artBox:IsShown()
  end
  local function art()
    return E.panel.artBox:IsShown() and not E.panel.listBox:IsShown()
  end
`;

const THEMES = ['blizzard', 'daylight']; // the Theme Modes; daylight needs the DaylightUI mock

// Runs named checks in one Lua state and reports the ones that are not true.
function check(body, opts = {}) {
  const out = runUiLua(`
    local bad = {}
    local function ok(name, v) if not v then bad[#bad + 1] = name end end
    ${body}
    RESULT = table.concat(bad, "; ")
  `, { files: WITH_TEST_LOOK, ...opts });
  assert.equal(out, '', `failed checks: ${out}`);
}

test('switching Persona changes the button and the open panel at once, and leaves nothing of the old look', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ns.Personas.list.rizzik.effortLook = "test_other"
    ${OPEN_PANEL()}
    ${OTHER_LOOK}
    E:Open()
    ok("starts on the Persona's look", art() and drawn(E.artCanvas, OWN) > 0 and drawn(E.btnCanvas, OWN) > 0)

    ns.Personas:Set("rizzik")
    ok("art to art", E:IsOpen() and art() and drawn(E.artCanvas, OTHER_FILE) > 0 and drawn(E.artCanvas, OWN) == 0)
    ok("button follows", drawn(E.btnCanvas, OTHER_FILE) > 0 and drawn(E.btnCanvas, OWN) == 0)

    ns.Personas:Set("bram") -- no look of their own
    ok("art to plain", E:IsOpen() and plain())
    ok("old art gone", drawn(E.artCanvas) == 0)
    ok("plain button", drawn(E.btnCanvas) > 0 and drawn(E.btnCanvas, OTHER_FILE) == 0)
    ok("plain panel stops ticking", E.panel:GetScript("OnUpdate") == nil)

    ns.Personas:Set("fizzi")
    ok("plain to art", E:IsOpen() and art() and drawn(E.artCanvas, OWN) > 0 and drawn(E.artCanvas, OTHER_FILE) == 0)
    ok("art panel ticks again", E.panel:GetScript("OnUpdate") ~= nil)
  `);
});

test('switching Persona with the panel closed redraws the button at once and drops the old art', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ns.Personas.list.rizzik.effortLook = "test_other"
    ${OPEN_PANEL()}
    ${OTHER_LOOK}
    E:Open()
    E:Close()
    ok("old art still pooled", drawn(E.artCanvas, OWN) > 0)

    ns.Personas:Set("rizzik")
    ok("button redrawn without a tick", drawn(E.btnCanvas, OTHER_FILE) > 0 and drawn(E.btnCanvas, OWN) == 0)
    ok("old art switched off", drawn(E.artCanvas) == 0)
    ok("panel stays closed", not E:IsOpen())

    E:Open()
    ok("new art on reopen", art() and drawn(E.artCanvas, OTHER_FILE) > 0 and drawn(E.artCanvas, OWN) == 0)
  `);
});

test('switching Persona drops the hover, the answer burst, the level transition, the strain tint and the tilt', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ns.Personas.list.rizzik.effortLook = "test_other"
    ${OPEN_PANEL()}
    ${OTHER_LOOK}
    E:Open()
    E:PickLevel(5)
    E.hovered = 3
    E:TriggerBurst()
    local btn = ns.Window.frame.effortBtn
    ok("burst is running", E:IsBurstActive(NOW) and btn:GetScript("OnUpdate") ~= nil)

    ns.Personas:Set("rizzik") -- same level, different look
    ok("burst cleared", not E:IsBurstActive(NOW) and btn:GetScript("OnUpdate") == nil)
    ok("hover cleared", E.hovered == nil)

    -- The other look leaves strain and tilt behind; the next one must start clean.
    ns.Personas:Set("fizzi")
    local o = TEST_LOOK_SEEN.o
    ok("no pick transition", o.F == o.L and o.L == 5 and o.dt >= 100)
    local blue = ns.EffortDraw.fx.hex("#ffd75e")
    ok("no strain tint", ns.EffortDraw.fx.vx(blue) == blue)
    local upright
    for _, t in ipairs(TEXTURES) do
      if t.shown and t.texture == OWN and t.parent.parent == E.artCanvas.root then upright = t end
    end
    ok("no tilt", upright.points[1].x == 162 and upright.points[1].y == -40 and upright.w == 48)
  `);
});

test('the look draws the fixed 324x116 picture for 3 to 5 levels; other counts use the plain bar and list', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ${OPEN_PANEL(SPEC[3])}
    E:Open()
    local function picture()
      local box = E.panel.artBox
      return art() and box:GetWidth() == 324 and box:GetHeight() == 116 and E.panel:GetWidth() == 350
    end
    ok("3 levels", picture() and E.artCanvas.w == 324 and E.artCanvas.h == 116)
    ns.Live:SetEffort(${SPEC[4]}); ok("4 levels", picture())
    ns.Live:SetEffort(${SPEC[5]}); ok("5 levels", picture())
    ok("button 24x24", E.btn:GetWidth() == 24 and E.btnCanvas.w == 24 and E.btnCanvas.h == 24)

    for _, spec in ipairs({ ${SPEC[2]}, ${SPEC[6]} }) do
      local before = TEST_LOOK_SEEN.btn
      ns.Live:SetEffort(spec)
      ok("plain list", plain() and E.panel:GetWidth() == 350)
      ok("plain button", TEST_LOOK_SEEN.btn == before and drawn(E.btnCanvas, OWN) == 0 and drawn(E.btnCanvas) > 0)
    end
  `);
});

test('a missing, unregistered or unusable look falls back to the plain bar and list, never to another Persona\'s', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ns.Personas.list.rizzik.effortLook = "not_registered"
    ${OPEN_PANEL()}
    E:Open()
    ok("own look", art())

    ns.Personas:Set("bram")
    ok("no look set", plain() and E:CurrentLook() == nil and drawn(E.btnCanvas, OWN) == 0)
    ns.Personas:Set("rizzik")
    ok("unregistered id", plain() and E:CurrentLook() == nil and drawn(E.btnCanvas, OWN) == 0)

    MISSING_ICONS["Interface\\\\Icons\\\\INV_Misc_Gear_01"] = true
    ns.EffortDraw.Tex.ClearProbeCache()
    local before = TEST_LOOK_SEEN.btn
    ns.Personas:Set("fizzi")
    ok("game picture missing", plain() and E:CurrentLook() == nil and TEST_LOOK_SEEN.btn == before)
    ok("still a bar", drawn(E.btnCanvas) > 0 and drawn(E.btnCanvas, OWN) == 0)
  `);
});

test('removing a look breaks nothing: unregistered while open, or its file left out', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ${OPEN_PANEL()}
    E:Open()
    ok("registered", E:UnregisterLook("test_look") == true)
    ok("falls back at once", E:IsOpen() and plain() and drawn(E.artCanvas) == 0 and drawn(E.btnCanvas, OWN) == 0)
    ok("gone", E:UnregisterLook("test_look") == false and #E:RegisteredLooks() == 0)
  `);

  // The state after a /reload without a WoW restart: the .toc is not re-read, so
  // a newly shipped look file never loads while the Persona already names it.
  for (const theme of THEMES) {
    check(`
      ns.Personas.list.fizzi.effortLook = "test_look"
      ${OPEN_PANEL(SPEC[5], theme)}
      E:Open()
      ok("${theme} mode", ns.Theme.mode == "${theme}")
      ok("plain picker", plain() and drawn(E.btnCanvas) > 0 and #E:RegisteredLooks() == 0)
      E:PickLevel(5)
      E:ToggleHelp()
      ns.Personas:Set("rizzik")
      ns.Personas:Set("fizzi")
      ok("still plain", E:IsOpen() and plain())
      E:Close()
      E:Open()
      ok("reopens", plain())
    `, { files: SHELL_FILES, daylight: theme === 'daylight' });
  }
});

test('a saved db.ui.effortLook changes nothing and is still there after a relog', () => {
  check(`
    ns.Personas.list.fizzi.effortLook = "test_look"
    ${OTHER_LOOK}
    ForeverAICompanionNext_DB = { ui = { theme = "blizzard", effortLook = "test_other" }, prefs = {} }
    FIRE("ADDON_LOADED", "ForeverAICompanionNext")
    FIRE("PLAYER_LOGIN")
    ns.Personas:Set("fizzi")
    ns.Live:SetEffort(${SPEC[5]})
    ns.Window:Show()
    local E = ns.Effort
    E:Open()
    E:PickLevel(4)
    ok("the Persona's look", E:CurrentLookId() == "test_look" and E.panel.artBox:IsShown())
    ns.Personas:Set("bram")
    ok("and no look for a Persona without one", E:CurrentLookId() == nil and E.panel.listBox:IsShown())
    FIRE("PLAYER_LOGOUT")
    ok("kept", ForeverAICompanionNext_DB.ui.effortLook == "test_other")
  `);
});

test('the player can no longer choose a look: no Tinker row, no Options row, no strings, no setters', () => {
  check(`
    ${OPEN_PANEL()}
    ${OTHER_LOOK}
    local opt = ns.Options:BuildPanel()
    opt:Show()
    opt:Refresh()
    for _, row in ipairs(opt.rows) do
      ok("options row", not (row.text and row.text:GetText() == "Effort look"))
    end
    for _, it in ipairs(ns.Window:TinkerItems()) do
      ok("tinker row", it.key ~= "effortLook" and not it.label:find("Effort look", 1, true))
    end
    for _, key in ipairs({ "TINKER_EFFORT_LOOK", "OPT_EFFORT_LOOK", "OPT_EFFORT_LOOK_TIP" }) do
      ok(key, rawget(ns.L, key) == nil)
    end
    for _, fn in ipairs({ "CanChooseLook", "SetLook", "CycleLook", "StartingLookId" }) do
      ok(fn, E[fn] == nil)
    end
  `);
});

test('RegisteredLooks() lists ids and names in registration order, and editing the list changes nothing', () => {
  check(`
    local E = ns.Effort
    ${OTHER_LOOK}
    E:RegisterLook("unnamed", { art = function() end, btn = function() end })
    local function listed()
      local out = {}
      for _, item in ipairs(E:RegisteredLooks()) do out[#out + 1] = item.id .. "=" .. item.name end
      return table.concat(out, ",")
    end
    local want = "test_look=Test Look,test_other=Other,unnamed=unnamed"
    ok("ordered", listed() == want)
    local list = E:RegisteredLooks()
    list[1].id, list[1].name = "hacked", "Hacked"
    list[2] = nil
    ok("read-only", listed() == want)
  `);
});

test('Personas:Register keeps effortLook as given and reads an omitted or empty one as none', () => {
  check(`
    local P = ns.Personas
    ok("kept", P:Register({ id = "custom_a", name = "A", effortLook = "test_look" }).effortLook == "test_look")
    ok("omitted", P:Register({ id = "custom_b", name = "B" }).effortLook == nil)
    ok("empty", P:Register({ id = "custom_c", name = "C", effortLook = "" }).effortLook == nil)
  `);
});

test('effortLook is the same in both registries, unique, registered, and missing only for Personas not built yet', () => {
  const lua = JSON.parse(runUiLua(`
    local out = { looks = {}, personas = {} }
    for i, item in ipairs(ns.Effort:RegisteredLooks()) do out.looks[i] = item.id end
    for _, id in ipairs(ns.Personas.ORDER) do out.personas[id] = ns.Personas.list[id].effortLook or false end
    RESULT = ns.Json.Encode(out)
  `));
  const registered = Object.values(lua.looks);
  const named = [];
  for (const id of PERSONA_IDS) {
    const look = PERSONAS[id].effortLook ?? null;
    assert.equal(lua.personas[id] || null, look, `${id}: Personas.lua and personas.js agree`);
    if (NOT_BUILT_YET.includes(id)) {
      assert.equal(look, null, `${id} has a look now: delete it from NOT_BUILT_YET`);
    } else {
      assert.ok(look, `${id} needs an effortLook, or a NOT_BUILT_YET entry`);
      assert.ok(registered.includes(look), `${id}: ${look} is registered (is its file in the .toc?)`);
      named.push(look);
    }
  }
  assert.equal(new Set(named).size, named.length, `no two Personas share a look: ${named}`);
  for (const id of NOT_BUILT_YET) assert.ok(PERSONA_IDS.includes(id), `${id} is a Persona`);
});

test('every ui/effort/ file is listed in the .toc after Effort.lua and registers the look it is named after', () => {
  const dir = path.join(ADDON_SRC, 'ui', 'effort');
  const onDisk = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.lua')).map((f) => `ui/effort/${f}`)
    : [];
  assert.deepEqual([...LOOK_FILES].sort(), onDisk.sort(), 'the .toc and ui/effort/ match');
  const toc = fs.readFileSync(path.join(ADDON_SRC, 'ForeverAICompanion.toc'), 'utf8').split(/\r?\n/);
  for (const f of LOOK_FILES) {
    assert.ok(toc.indexOf(f.replaceAll('/', '\\')) > toc.indexOf('ui\\Effort.lua'), `${f} loads after Effort.lua`);
  }

  for (const file of [...LOOK_FILES, TEST_LOOK_FILE]) {
    const slug = path.basename(file, '.lua');
    check(`
      local list = ns.Effort:RegisteredLooks()
      ok("${slug} registers only itself", #list == 1 and list[1].id == "${slug}")
    `, { files: SHELL_FILES.flatMap((f) => (f === 'ui/Effort.lua' ? [f, file] : [f])) });
  }
});

test('every look draws at 3, 4 and 5 levels in both Theme Modes, and leaving its file out keeps the picker working', () => {
  // { level count, default }: the default first, in the middle and near the top.
  const shapes = '{ 3, 1 }, { 3, 2 }, { 4, 2 }, { 4, 3 }, { 5, 1 }, { 5, 3 }, { 5, 4 }';
  for (const theme of THEMES) {
    check(`
      ${OPEN_PANEL(SPEC[5], theme)}
      E:Open()
      ok("${theme} mode", ns.Theme.mode == "${theme}")
      for _, item in ipairs(E:RegisteredLooks()) do
        ns.Personas.list.fizzi.effortLook = item.id
        ns.Personas:Set("fizzi")
        for _, shape in ipairs({ ${shapes} }) do
          local lv = {}
          for i = 1, shape[1] do lv[i] = { id = "l" .. i, name = "Level " .. i } end
          ns.Live:SetEffort({ model = "m", levels = lv, default = "l" .. shape[2] })
          for i = 1, shape[1] do
            E:PickLevel(i)
            E.hovered = i
            NOW = NOW + 0.1
            local tick = E.panel:GetScript("OnUpdate")
            if tick then tick(E.panel, 0.1) end
            ok(item.id .. " " .. shape[1] .. "/" .. shape[2], art() and drawn(E.artCanvas) > 0 and drawn(E.btnCanvas) > 0)
          end
        end
      end
    `, { daylight: theme === 'daylight' });
  }

  for (const file of LOOK_FILES) {
    check(`
      ${OPEN_PANEL()}
      E:Open()
      for _, id in ipairs(ns.Personas.ORDER) do
        ns.Personas:Set(id)
        E:PickLevel(5)
        ok(id, E:IsOpen() and (plain() or art()))
      end
    `, { files: DEFAULT_UI_FILES.filter((f) => f !== file) });
  }
});

test('drawing a strained frame and asking again about a game picture allocate nothing', () => {
  const out = runUiLua(`
    local ED = ns.EffortDraw
    local c = ED.NewCanvas(UIParent, 324, 116)
    c:tilt(0.1, 1, 0, 0)
    local tilt = c.tf
    c:tilt()
    c:tilt(0.2, 2, 3, 4)
    local path = "Interface\\\\Icons\\\\Temp"
    ED.Tex.GamePathExists(path)
    local lower, lowered = string.lower, 0
    string.lower = function(s) lowered = lowered + 1 return lower(s) end
    local found = ED.Tex.GamePathExists(path)
    string.lower = lower
    RESULT = table.concat({ tostring(c.tf == tilt), c.tf.x, c.tf.y, lowered, tostring(found) }, ",")
  `);
  assert.equal(out, 'true,3,4,0,true');
});

test('one texture name means one picture across all looks, and no look replaces a shared one', () => {
  check(`
    local seen = {}
    for _, item in ipairs(ns.Effort:RegisteredLooks()) do
      for key, val in pairs(ns.Effort.looks[item.id].textures or {}) do
        local picture = type(val) == "table" and table.concat(val, " ") or val
        ok(item.id .. " replaces " .. key, key ~= "white" and key ~= "grad" and key ~= "glow" and key ~= "dot")
        ok(item.id .. " reuses " .. key, seen[key] == nil or seen[key] == picture)
        seen[key] = picture
      end
    end
  `, { files: DEFAULT_UI_FILES });
});

test('new files under ui/effort/ and assets/effort/ reach the packaged app and the WoW folder by themselves', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-look-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  const picture = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
  const lua = 'local _, ns = ...\n';
  for (const [rel, content] of [
    ['ForeverAICompanion.toc', '## Version: 9.9.9\nui\\effort\\new_look.lua\n'],
    ['ui/effort/new_look.lua', lua],
    ['assets/effort/new_look.tga', picture],
    ['assets/effort/new_sheet.blp', picture],
  ]) {
    const dest = path.join(src, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }

  // The same round trip the packaged .exe does: embed, then unpack and install.
  const code = serializeEmbeddedAddonFiles(addonFiles(src)).replace('export const addonFiles =', 'const addonFiles =');
  const files = vm.runInNewContext(`${code}\naddonFiles();`, { Buffer, inflateSync });
  const wowDir = path.join(root, '_forever_');
  writeAddonFiles(wowDir, files);

  const installed = (rel) => fs.readFileSync(path.join(wowPaths(wowDir).addonDir, ...rel.split('/')));
  assert.equal(installed('ui/effort/new_look.lua').toString(), lua);
  assert.ok(installed('assets/effort/new_look.tga').equals(picture), 'TGA bytes intact');
  assert.ok(installed('assets/effort/new_sheet.blp').equals(picture), 'BLP bytes intact');
});
