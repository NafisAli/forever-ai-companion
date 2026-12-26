// What a cast does on screen besides being readable (#143): where it stands, what it costs per
// frame, what happens while its pictures are missing, and which colour depth it keeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADDON_NAME } from '../src/config.js';
import { parseFrame } from '../src/uplink/grid.js';
import { decodeRuneHalo, locate, parseBeat } from '../src/uplink/rune-halo.js';
import { addon } from './halo-addon.js';
import { LuaSession, RUNE_HALO_FILES, compositeRects, parseRects, wowMock } from './rune-halo-harness.js';

const session = (extra = '') => new LuaSession(RUNE_HALO_FILES, `${wowMock()}
  ${extra}
  -- Plays n Beats; calls each(p) after every rendered frame.
  function CAST(n, dt, each)
    local list, done = {}, nil
    for j = 0, n - 1 do list[j + 1] = ns.RuneHalo:BuildBeat(string.rep("A", 300), j) end
    assert(ns.RuneHalo:Play(list, { onDone = function(ok) done = ok end }))
    while done == nil do
      TICK(dt)
      each(ns.RuneHalo.playing)
    end
    assert(done == true)
  end`);

test('near a screen edge the Capstone stays on the same pixel for the whole cast, and nothing is cut off', () => {
  const s = session();
  s.run('ns.db = {}; SET_PERSONA("fizzi")');
  for (const [mx, my] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.24]]) {
    const holds = s.run(`
      ns.db.moverX, ns.db.moverY = ${mx}, ${my}
      local out = {}
      CAST(9, 0.09, function(p) if p and p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = DUMP_HALO() end end)
      RESULT = table.concat(out, "\\n")`).split('\n');
    assert.equal(holds.length, 9);
    const spots = holds.map((dump) => {
      const rects = parseRects(dump);
      for (const r of rects.filter((x) => x.layer === 4)) assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1920 && r.y + r.h <= 1080, `a read cell is off screen at ${mx},${my}`);
      return locate(compositeRects(rects, 1920, 1080, 4000)); // the whole screen
    });
    assert.ok(spots[0], 'Capstone found');
    for (const spot of spots) assert.deepEqual(spot, spots[0], `mover at ${mx},${my}`);
  }
});

// The ways a client may tell that it doesn't know a picture: each answers for glow.tga only.
const knowsOnlyGlow = (body) => `
  local function known(p) return p ~= nil and p:match("assets\\\\glow$") ~= nil end
  local make = CreateFrame
  function CreateFrame(...)
    local f = make(...)
    local tex = f.CreateTexture
    function f:CreateTexture(...)
      local t = tex(self, ...)
      local set = t.SetTexture
      ${body}
      return t
    end
    return f
  end`;
for (const [what, mock] of [
  ['SetTexture returns false', knowsOnlyGlow('function t:SetTexture(p, ...) set(self, p, ...); return known(p) end')],
  ['GetTextureFileID returns nil', knowsOnlyGlow('function t:GetTextureFileID() return known(self._path) and 1234 or nil end')],
  ['GetFileIDFromPath returns 0', 'function GetFileIDFromPath(p) return p:match("assets\\\\glow$") and 1234 or 0 end'],
]) {
  test(`after a /reload that brought new pictures, none of them is shown and the cast still decodes (${what})`, () => {
    const holds = session(mock).run(`
      ns.db = {}; SET_PERSONA("fizzi")
      local out, shown = {}, {}
      CAST(2, 0.04, function(p)
        if not p then return end
        WALK_HALO_TEXTURES(function(t, f) if t._path and t._shown and IS_VISIBLE(f) then shown[t._path] = true end end)
        if p.phase == "hold" and p.holdFrames == 2 then out[#out + 1] = DUMP_HALO() end
      end)
      local paths = {}
      for path in pairs(shown) do paths[#paths + 1] = path end
      RESULT = table.concat(paths, ",") .. "\\n" .. table.concat(out, "\\n")`).split('\n');
    assert.equal(holds.shift(), `Interface\\AddOns\\${ADDON_NAME}\\assets\\glow`);
    assert.equal(holds.length, 2);
    holds.forEach((dump, j) => {
      const dec = decodeRuneHalo(compositeRects(parseRects(dump), 1920, 1080));
      assert.equal(dec.header.phase, j);
      assert.equal(dec.bytes.subarray(0, 300).toString(), 'A'.repeat(300));
    });
  });
}

test('with its pictures present the cast shows all of them', () => {
  const paths = session().run(`
    ns.db = {}; SET_PERSONA("fizzi")
    local shown = {}
    CAST(1, 0.04, function(p)
      if p then WALK_HALO_TEXTURES(function(t, f) if t._path and t._shown and IS_VISIBLE(f) then shown[t._path:match("assets\\\\(.+)$")] = true end end) end
    end)
    local out = {}
    for k in pairs(shown) do out[#out + 1] = k end
    table.sort(out)
    RESULT = table.concat(out, ",")`);
  assert.equal(paths, 'effort\\glow,glyphs,motes-inner,motes-outer,rings');
});

test('while casting: 16 containers move per Beat change and nothing else, the gate opens once per Beat, and no frame makes over 600 drawing calls', () => {
  const s = session();
  const frames = s.run(`
    ns.db = {}; SET_PERSONA("fizzi")
    ns.RuneHalo:Warmup()
    for _ = 1, 60 do TICK(1 / 60) end
    local rig = ns.RuneHalo.rig
    local gate = 0
    for _, name in ipairs({ "Show", "Hide", "SetShown" }) do
      local fn = rig.hold[name]
      rig.hold[name] = function(...) gate = gate + 1; return fn(...) end
    end
    local kind = { [rig.cap] = "cap" }
    for g = 0, 11 do for copy = 1, 2 do kind[rig.glyphs[g][copy].frame] = "glyph" end end
    local out = {}
    DRAW_CALLS, LAYOUT_CALLS, gate = 0, {}, 0
    CAST(6, 1 / 60, function(p)
      local n = { cap = 0, glyph = 0, other = 0 }
      for _, region in ipairs(LAYOUT_CALLS) do local k = kind[region] or "other"; n[k] = n[k] + 1 end
      out[#out + 1] = table.concat({ p and p.phase or "done", DRAW_CALLS, n.cap, n.glyph, n.other, gate }, ",")
      DRAW_CALLS, LAYOUT_CALLS, gate = 0, {}, 0
    end)
    RESULT = table.concat(out, "\\n")`).split('\n').map((l) => {
    const [phase, draws, cap, glyph, other, gate] = l.split(',');
    return { phase, draws: +draws, cap: +cap, glyph: +glyph, other: +other, gate: +gate };
  });
  // Attach() sizes the full-screen frame once; Warmup already did that here.
  const [first, ...rest] = frames;
  assert.deepEqual([first.phase, first.cap, first.glyph, first.other], ['pre', 1, 16, 0], 'the cast is put in place once');
  const moved = rest.filter((f) => f.cap + f.glyph + f.other > 0);
  assert.equal(moved.length, 5, 'one move per Beat change');
  for (const f of moved) assert.deepEqual([f.phase, f.cap, f.glyph, f.other], ['gap', 0, 16, 0]);
  // One Show() and one Hide() per Beat; finishing the cast hides everything once more.
  const cast = frames.filter((f) => f.phase !== 'done');
  assert.equal(cast.reduce((n, f) => n + f.gate, 0), 12);
  assert.ok(cast.every((f) => f.gate <= 1));
  const peak = Math.max(...frames.map((f) => f.draws));
  assert.ok(peak <= 600, `${peak} drawing calls in one frame`);
});

const depthOf = (hold) => decodeRuneHalo(hold.img).header.depth;
const slash = (a, text) => a.run(`SlashCmdList.FOREVERAICOMPANION(${JSON.stringify(text)}); RESULT = "ok"`);
const QUESTION = `Where is ${Array.from({ length: 170 }, (_, i) => ((i * 7919) % 99991).toString(36)).join(' ')}?`;

test('a depth change in the middle of a cast reaches only the next one: the rest of the cast and a resend keep the old depth', () => {
  const a = addon();
  const id = a.ask(QUESTION);
  const { burstId, beats } = a.last();
  assert.ok(Number(beats) >= 3, `needs >= 3 Beats, got ${beats}`);
  const start = a.capture(0);
  slash(a, 'uplink depth 4');
  const holds = [...start, ...a.capture().filter((h) => h.j > 0)];
  assert.deepEqual(holds.map((h) => [h.j, depthOf(h)]), Array.from({ length: Number(beats) }, (_, j) => [j, 8]));

  a.deliver({ kind: 'retransmit', burstId: Number(burstId), round: 1, missing: [1] }, 0.5);
  assert.equal(a.waitPlay(2), true);
  assert.deepEqual(a.capture().map((h) => [h.j, depthOf(h)]), [[1, 8]]);

  a.run(`ns.Core:CancelPending(${JSON.stringify(id)}); RESULT = "ok"`);
  assert.equal(a.waitPlay(1), true, 'the cancel is the next cast');
  assert.deepEqual(a.capture().map(depthOf), [4]);
});

test('a depth change while the Beats are still being built does not split the cast between two depths', () => {
  const a = addon();
  a.run(`
    local steps = 0
    local ok = ns.Uplink:Prepare(ns.Uplink.Frame(ns.Json.Encode({ id = "1", question = ${JSON.stringify(QUESTION)} })), function()
      steps = steps + 1
      if steps == 3 then ns.RuneHalo:SetDepth(4) end
    end, { id = "1", onFail = function() end })
    assert(ok and ns.RuneHalo.depth == 4)
    ns.Uplink:Reveal()
    RESULT = "ok"`);
  const holds = a.capture();
  assert.ok(holds.length >= 2, `${holds.length} Beats`);
  assert.deepEqual(holds.map(depthOf), holds.map(() => 8));
  const chunks = holds.map((h) => parseBeat(parseFrame(decodeRuneHalo(h.img).bytes)).chunk);
  assert.equal(JSON.parse(parseFrame(Buffer.concat(chunks)).toString('utf8')).question, QUESTION);
});

test('/ai uplink depth 4|8 sets the depth, says so, and stays out of /ai help; other words are a question', () => {
  const a = addon();
  const say = (text) => { a.run('PRINTED = {}; RESULT = "ok"'); slash(a, text); return a.run('RESULT = table.concat(PRINTED, "\\n") .. "|" .. ns.RuneHalo.depth'); };
  assert.match(say('uplink depth 4'), /4 colors from the next cast on\.\|4$/);
  assert.match(say('uplink depth 8'), /8 colors from the next cast on\.\|8$/);
  assert.match(say('uplink depth 6'), /8 colors\. Change it with .*depth 4.*\|8$/);
  assert.match(say('uplink depth'), /8 colors\. Change it with/);
  const help = say('help');
  assert.match(help, /\/ai move-uplink/);
  assert.doesNotMatch(help, /uplink depth/);
  slash(a, 'uplink depth of the ocean?');
  assert.equal(a.waitPlay(3), true, 'asked the AI');
});
