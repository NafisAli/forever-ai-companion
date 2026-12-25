// Status Control Frame effort advertising and addon persistence (#113):
//   - Seam 1: buildStatusEffort (models/effort.js)
//   - Seam 2: beacon.js + pool.js single-Slot framing & long-description safety
//   - Seam 3: controller.js + catalog.js triggers (model/provider switch, repair, changed list, no-op save)
//   - Seam 4: addon Live.lua + DownlinkCodec.lua + Json.lua persistence, clearing, /reload & compatibility
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env, saveConfig, wowPaths } from '../src/config.js';
import { createController } from '../src/app/controller.js';
import { startBeacon } from '../src/downlink/beacon.js';
import { buildSentinelFont, validateMetricFont } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { bundledAddonVersion, TOC_NAME } from '../src/install.js';
import { createCatalog } from '../src/models/catalog.js';
import { buildStatusEffort } from '../src/models/effort.js';
import { withModelRepair } from '../src/models/repair.js';
import { runLua } from './helpers.js';

const tmp = (prefix = 'faic-status-effort-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const tick = () => new Promise((r) => setTimeout(r, 25));

function setupFakeWow(root) {
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  fs.mkdirSync(p.addonDir, { recursive: true });
  fs.writeFileSync(path.join(p.addonDir, TOC_NAME), `## Version: ${bundledAddonVersion()}\n`);
  fs.mkdirSync(p.slotBucketDir(0), { recursive: true });
  fs.mkdirSync(p.slotBucketDir(9), { recursive: true });
  fs.writeFileSync(p.sentinelFont, buildSentinelFont());
  for (let i = 1; i <= 30; i++) fs.writeFileSync(p.downlinkSlot(i), Buffer.alloc(0));
  fs.writeFileSync(p.downlinkSlot(10000), Buffer.alloc(0));
  return wowDir;
}

function readWrittenSlots(wowDir, max = 30) {
  const p = wowPaths(wowDir);
  const out = [];
  for (let i = 1; i <= max; i++) {
    const file = p.downlinkSlot(i);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) continue;
    out.push({ slot: i, frame: decodeSlotFont(fs.readFileSync(file)) });
  }
  return out;
}

function makeSource(preset, { seed = [], discovered = [] } = {}) {
  return {
    preset,
    discoverOnStartup: true,
    seed: seed.length ? seed : [{ id: 'default', label: "Your plan's default", alias: true }],
    normalize: (raw) => raw,
    discover: async () => discovered,
  };
}

test('buildStatusEffort returns provider-ordered levels, optional desc and default from live catalog only', async () => {
  const discovered = [
    {
      id: 'sonnet',
      label: 'Sonnet 5.6',
      alias: true,
      effortLevels: [
        { id: 'low', name: 'Low', description: 'Fast replies for simple lookups.' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High', description: '   Deep   reasoning  ' },
      ],
      defaultEffort: 'medium',
    },
    {
      id: 'no-default',
      label: 'No Default',
      effortLevels: [
        { id: 'high', name: 'High' },
        { id: 'low', name: 'Low' },
      ],
    },
    { id: 'haiku', label: 'Haiku', alias: true, effortLevels: [] },
    { id: 'legacy-only', label: 'Legacy', efforts: ['low', 'medium', 'high'] },
    { id: 'unknown-levels', label: 'Unknown' },
  ];
  const src = makeSource('claude-code', {
    seed: [
      { id: 'sonnet', label: 'Sonnet', alias: true, efforts: ['low', 'medium', 'high'] },
    ],
    discovered,
  });
  const cat = createCatalog([src], { context: () => ({ ok: true }) });

  // Seed catalog: never sends guessed levels.
  assert.equal(buildStatusEffort('claude-code', { model: 'sonnet', catalog: cat }), null);

  await cat.refresh('claude-code');

  // Known levels + default + trimmed description mapped to `desc`.
  assert.deepEqual(buildStatusEffort('claude-code', { model: 'sonnet', catalog: cat }), {
    model: 'sonnet',
    levels: [
      { id: 'low', name: 'Low', desc: 'Fast replies for simple lookups.' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High', desc: 'Deep reasoning' },
    ],
    default: 'medium',
  });

  // Unknown default omits `default` and preserves provider order.
  const noDef = buildStatusEffort('claude-code', { model: 'no-default', catalog: cat });
  assert.deepEqual(noDef, {
    model: 'no-default',
    levels: [
      { id: 'high', name: 'High' },
      { id: 'low', name: 'Low' },
    ],
  });
  assert.equal('default' in noDef, false);

  // Model with no effort levels (`[]`), legacy 2.2.1 `efforts` only, unknown levels, or unlisted model -> null.
  assert.equal(buildStatusEffort('claude-code', { model: 'haiku', catalog: cat }), null);
  assert.equal(buildStatusEffort('claude-code', { model: 'legacy-only', catalog: cat }), null);
  assert.equal(buildStatusEffort('claude-code', { model: 'unknown-levels', catalog: cat }), null);
  assert.equal(buildStatusEffort('claude-code', { model: 'unlisted-model', catalog: cat }), null);

  // Codex and API-key providers never advertise effort levels.
  for (const preset of ['codex', 'claude', 'chatgpt', 'gemini', 'grok', 'ollama', 'echo', null]) {
    assert.equal(buildStatusEffort(preset, { model: 'sonnet', catalog: cat }), null);
  }
});

test('buildStatusEffort truncates very long level descriptions without splitting UTF-8 surrogate pairs', async () => {
  const longAscii = 'A'.repeat(20_000);
  const longEmoji = '🔥'.repeat(5_000);
  const src = makeSource('antigravity', {
    discovered: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini Neon',
        effortLevels: [
          { id: 'low', name: 'Low', description: longAscii },
          { id: 'high', name: 'High', description: longEmoji },
        ],
        defaultEffort: 'high',
      },
    ],
  });
  const cat = createCatalog([src], { context: () => ({ ok: true }) });
  await cat.refresh('antigravity');

  const out = buildStatusEffort('antigravity', { model: 'gemini-4-neon', catalog: cat });
  assert.equal(out.model, 'gemini-4-neon');
  assert.equal(out.default, 'high');
  assert.ok(out.levels[0].desc.endsWith('...'));
  assert.ok(Buffer.byteLength(out.levels[0].desc, 'utf8') <= 512);
  assert.ok(out.levels[1].desc.endsWith('...'));
  assert.ok(Buffer.byteLength(out.levels[1].desc, 'utf8') <= 512);
  // No lone UTF-16 surrogates.
  assert.equal(/[\uD800-\uDFFF]/.test(out.levels[1].desc.replace(/\p{Emoji}/gu, '')), false);
});

test('beacon includes effort on status frames, emits 1 Slot on effort/provider change, 0 on unchanged refresh, and omits effort on closed', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  ensurePool(wowDir, { poolSize: 20 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 20 });
  let provider = 'claude-code';
  let effort = {
    model: 'sonnet',
    levels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
    default: 'medium',
  };

  const b = startBeacon({
    downlink: () => dl,
    reason: () => null,
    provider: () => provider,
    effort: () => effort,
    version: '2.3.0',
    isWowRunning: async () => true,
    pollMs: 600_000,
  });
  t.after(() => b.stop());

  await new Promise((r) => setTimeout(r, 20));
  let written = readWrittenSlots(wowDir);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].frame.payload.effort, effort);

  // Refresh with identical values costs 0 Slots.
  b.refresh();
  assert.equal(readWrittenSlots(wowDir).length, 1);

  // Changing model effort costs 1 Slot.
  effort = {
    model: 'opus',
    levels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    default: 'high',
  };
  b.refresh();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 2);
  assert.deepEqual(written[1].frame.payload.effort, effort);

  // Clearing effort (e.g. switching to a model without levels) emits 1 Slot without `effort`.
  effort = null;
  b.refresh();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 3);
  assert.equal('effort' in written[2].frame.payload, false);

  // Switching provider with identical effort=null still emits 1 Slot.
  provider = 'codex';
  b.refresh();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 4);
  assert.equal(written[3].frame.payload.provider, 'codex');
  assert.equal('effort' in written[3].frame.payload, false);

  // Clean shutdown emits `closed` without `effort`, even when effort is present.
  effort = { model: 'sonnet', levels: [{ id: 'low', name: 'Low' }] };
  b.stop();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 5);
  assert.equal(written[4].frame.payload.state, 'closed');
  assert.equal('effort' in written[4].frame.payload, false);
});

test('sendControl keeps a status frame with huge incompressible effort descriptions inside one Slot', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  ensurePool(wowDir, { poolSize: 10 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 10 });
  // Generate incompressible pseudo-random descriptions exceeding SOFT_WIRE_CAP (6000 bytes).
  const hugeDesc = crypto.randomBytes(8000).toString('base64');
  const res = dl.sendControl({
    kind: 'status',
    state: 'ready',
    provider: 'antigravity',
    effort: {
      model: 'gemini-4-neon',
      levels: [
        { id: 'low', name: 'Low', desc: hugeDesc },
        { id: 'high', name: 'High', desc: hugeDesc },
      ],
      default: 'high',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.written, 1);
  assert.deepEqual(res.slots, [1]);

  const written = readWrittenSlots(wowDir);
  assert.equal(written.length, 1);
  assert.equal(written[0].frame.payload.effort.model, 'gemini-4-neon');
  assert.equal(written[0].frame.payload.effort.default, 'high');
  assert.deepEqual(written[0].frame.payload.effort.levels, [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
  ]);
});

test('controller sends effort on model/provider switch, model repair, and changed list; costs 1 Slot per change and 0 on no-op save', async (t) => {
  const root = tmp();
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(root, 'data');
  fs.mkdirSync(env.dataDir, { recursive: true });
  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const wowDir = setupFakeWow(root);
  saveConfig({ wowDir, preset: 'claude-code', models: { 'claude-code': 'sonnet' } });

  let claudeModels = [
    {
      id: 'sonnet',
      label: 'Sonnet 5.6',
      alias: true,
      effortLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    },
    {
      id: 'opus',
      label: 'Opus 5.6',
      alias: true,
      effortLevels: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' },
      ],
      defaultEffort: 'high',
    },
    { id: 'haiku', label: 'Haiku 4.5', alias: true, effortLevels: [] },
  ];
  const agyModels = [
    {
      id: 'default',
      label: "Your plan's default",
      alias: true,
      effortLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra' },
      ],
      defaultEffort: 'high',
    },
  ];

  const claudeSrc = {
    preset: 'claude-code',
    discoverOnStartup: true,
    seed: [
      { id: 'sonnet', label: 'Sonnet', alias: true },
      { id: 'claude-sonnet-4-0', label: 'Claude Sonnet 4.0' },
    ],
    normalize: (raw) => raw,
    discover: async () => claudeModels,
  };
  const agySrc = {
    preset: 'antigravity',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: "Your plan's default", alias: true }],
    normalize: (raw) => raw,
    discover: async () => agyModels,
  };
  let allowDiscover = false;
  const liveCat = createCatalog([claudeSrc, agySrc], { context: () => (allowDiscover ? { ok: true } : null) });

  let agySignedIn = false;
  const controller = createController({
    log: () => {},
    findWowDirs: () => [],
    isWowRunning: async () => true,
    catalog: liveCat,
    cliAdapters: [
      { provider: 'claude-code', checkLogin: async () => true },
      { provider: 'antigravity', checkLogin: async () => agySignedIn },
      { provider: 'codex', checkLogin: async () => true },
    ],
  });
  t.after(() => controller.stop());

  // 1. Seed-only startup (discovery unavailable): initial status has NO effort (never sends guessed levels).
  await tick();
  let written = readWrittenSlots(wowDir);
  assert.equal(written.length, 1);
  assert.equal(written[0].frame.payload.state, 'ready');
  assert.equal('effort' in written[0].frame.payload, false);

  // 2. Startup / manual catalog refresh learns live levels -> emits exactly 1 extra Slot.
  allowDiscover = true;
  await liveCat.refresh('claude-code');
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 2);
  assert.deepEqual(written[1].frame.payload.effort, {
    model: 'sonnet',
    levels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    default: 'medium',
  });

  // 3. Re-refreshing with identical list costs 0 Slots; refreshing inactive antigravity costs 0 Slots.
  await liveCat.refresh('claude-code');
  await liveCat.refresh('antigravity');
  await tick();
  assert.equal(readWrittenSlots(wowDir).length, 2);

  // 4. Saving without a change (same preset + model, or changing ignored effort / webSearch) costs 0 Slots.
  controller.setAI({ preset: 'claude-code', model: 'sonnet' });
  controller.setAI({ preset: 'claude-code', model: 'sonnet', effort: 'high' });
  controller.setWebSearch({ enabled: false });
  await tick();
  assert.equal(readWrittenSlots(wowDir).length, 2);

  // 5. Model switch in app costs exactly 1 Slot.
  controller.setAI({ preset: 'claude-code', model: 'opus' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 3);
  assert.equal(written[2].frame.payload.effort.model, 'opus');
  assert.equal(written[2].frame.payload.effort.default, 'high');

  // 6. Switching to a model with no effort levels costs 1 Slot and omits `effort`.
  controller.setAI({ preset: 'claude-code', model: 'haiku' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 4);
  assert.equal('effort' in written[3].frame.payload, false);

  // 7. Switching to Antigravity (even when signed out -> need-login) costs exactly 1 Slot total.
  agySignedIn = false;
  controller.setAI({ preset: 'antigravity', model: 'default' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 5);
  assert.equal(written[4].frame.payload.provider, 'antigravity');
  assert.equal(written[4].frame.payload.state, 'need-login');
  assert.equal(written[4].frame.payload.effort.model, 'default');
  assert.equal(written[4].frame.payload.effort.default, 'high');

  // 8. Switching to Codex costs 1 Slot and omits `effort`.
  controller.setAI({ preset: 'codex', model: 'default' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 6);
  assert.equal(written[5].frame.payload.provider, 'codex');
  assert.equal('effort' in written[5].frame.payload, false);

  // 9. Switching to API-key provider costs 1 Slot and omits `effort`.
  controller.setAI({ preset: 'claude', apiKey: 'sk-test-1234', model: 'claude-opus-5-5' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 7);
  assert.equal(written[6].frame.payload.provider, 'claude');
  assert.equal('effort' in written[6].frame.payload, false);

  // 10. Changed list updates levels -> 1 Slot.
  controller.setAI({ preset: 'claude-code', model: 'sonnet' });
  await tick();
  assert.equal(readWrittenSlots(wowDir).length, 8);
  claudeModels = claudeModels.map((m) => (m.id === 'sonnet' ? { ...m, defaultEffort: 'high' } : m));
  await liveCat.refresh('claude-code');
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 9);
  assert.equal(written[8].frame.payload.effort.default, 'high');

  // 11. Model repair (retired stored model -> family alias) sends 1 extra Slot with replacement model's effort.
  controller.setAI({ preset: 'claude-code', model: 'claude-sonnet-4-0' });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 10);
  assert.equal('effort' in written[9].frame.payload, false, 'retired unlisted model has unknown levels');

  await withModelRepair({
    preset: 'claude-code',
    chosen: 'claude-sonnet-4-0',
    catalog: liveCat,
    isRejected: () => false,
    run: async (model) => ({ text: 'ok', model }),
  });
  await tick();
  written = readWrittenSlots(wowDir);
  assert.equal(written.length, 11);
  assert.equal(written[10].frame.payload.effort.model, 'sonnet');
  assert.equal(written[10].frame.payload.effort.default, 'high');
});

const LIVE_FILES = [
  'core/Locale.lua', 'core/Json.lua', 'transport/DownlinkCodec.lua', 'transport/Live.lua',
];

const LIVE_PRELUDE = `
  NOW = 1000
  EPOCH = 1700000000
  GetTime = function() return NOW end
  time = function() return math.floor(EPOCH) end
  TIMERS = {}
  C_Timer = {
    After = function(delay, fn)
      TIMERS[#TIMERS + 1] = { at = NOW + delay, delay = delay, fn = fn }
    end,
  }
  function ADVANCE(dt)
    local target = NOW + dt
    while true do
      local bestIdx, bestAt = nil, nil
      for i, t in ipairs(TIMERS) do
        if t.at <= target + 1e-9 and (not bestAt or t.at < bestAt) then
          bestIdx, bestAt = i, t.at
        end
      end
      if not bestIdx then break end
      local job = table.remove(TIMERS, bestIdx)
      local step = math.max(0, job.at - NOW)
      NOW = job.at
      EPOCH = EPOCH + step
      job.fn()
    end
    local rem = math.max(0, target - NOW)
    NOW = target
    EPOCH = EPOCH + rem
  end
`;

const LIVE_HARNESS = `
  ns.db = { nextSlot = 1 }
  ns.UI = { RefreshStatusBar = function() end, IsShown = function() return false end, SetStatus = function() end }
  ns.Uplink = { ActiveBurst = function() return nil end }
  SLOTS = {}
  SENTINEL_OK = true
  ns.Live:SetHooks({
    sentinelProbe = function() return SENTINEL_OK end,
    slotReader = function(fontPath, cb)
      local b, s = fontPath:match("\\\\(%d+)\\\\(%d+)%.ttf$")
      local idx = tonumber(b) * 1000 + tonumber(s)
      cb(SLOTS[idx] or { status = "empty" })
    end,
    clock = {
      getTime = function() return NOW end,
      epoch = function() return math.floor(EPOCH) end,
      after = function(delay, fn) C_Timer.After(delay, fn) end,
    },
  })
`;

test('Live.lua saves effort from status, keeps it across closed /reload / pool reset, and clears it on running status without effort', () => {
  const out = runLua(LIVE_HARNESS + `
    -- 1. Fresh ready status with effort (including desc and default) saves it.
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 1,
      payload = {
        kind = "status", gen = 1, ts = EPOCH, state = "ready", provider = "claude-code", version = "2.3.0",
        effort = {
          model = "sonnet",
          levels = {
            { id = "low", name = "Low", desc = "Quick answers" },
            { id = "medium", name = "Medium" },
            { id = "high", name = "High" },
          },
          default = "medium",
        },
      } } }
    ns.Live:Init()
    ADVANCE(1)
    local e1 = ns.Live:Effort()
    local s1 = ns.Json.Encode(e1)

    -- 2. Closed status keeps saved levels.
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 2,
      payload = { kind = "status", gen = 1, ts = EPOCH, state = "closed", version = "2.3.0" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local sClosed = ns.Live:AppState() .. "|" .. ns.Json.Encode(ns.Live:Effort())

    -- 3. /reload (same poolGen, nextSlot = 3, no new status frame yet) preserves saved levels.
    ns.Live.effort = nil
    ns.Live:Init()
    ADVANCE(1)
    local sReload = ns.Json.Encode(ns.Live:Effort())

    -- 4. WoW restart while app is closed (empty Slot 1 -> pool reset, then 15 s grace -> closed) still keeps saved levels!
    SLOTS = {}
    ns.Live.effort = nil
    ns.Live:Init()
    ADVANCE(16)
    local sClosedAfterReset = ns.Live:AppState() .. "|" .. ns.Json.Encode(ns.Live:Effort())

    -- 5. Unknown default is stored without default field.
    SLOTS[1] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 3,
      payload = {
        kind = "status", gen = 2, ts = EPOCH, state = "ready", provider = "antigravity",
        effort = {
          model = "gemini-4-carbon",
          levels = { { id = "low", name = "Low" }, { id = "high", name = "High" } },
        },
      } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local sNoDef = ns.Json.Encode(ns.Live:Effort())

    -- 6. Stale status (> 11 min old) without effort does NOT clear saved levels.
    SLOTS[2] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 4,
      payload = { kind = "status", gen = 2, ts = EPOCH - 900, state = "ready" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local sAfterStale = ns.Json.Encode(ns.Live:Effort())

    -- 7. Fresh running status WITHOUT effort (e.g. Codex, Haiku, or old app) clears saved levels.
    SLOTS[3] = { status = "ok", frame = { type = 2, seq = 0, fin = true, messageId = 5,
      payload = { kind = "status", gen = 2, ts = EPOCH, state = "ready", provider = "codex", version = "2.2.1" } } }
    ns.Live:PollNow()
    ADVANCE(1)
    local sCleared = tostring(ns.Live:Effort()) .. "|" .. tostring(ns.db.effort)

    RESULT = table.concat({ s1, sClosed, sReload, sClosedAfterReset, sNoDef, sAfterStale, sCleared }, "#")
  `, {}, LIVE_FILES, LIVE_PRELUDE);

  const [s1, sClosed, sReload, sClosedAfterReset, sNoDef, sAfterStale, sCleared] = out.split('#');
  const expectedSonnet = {
    model: 'sonnet',
    levels: [
      { id: 'low', name: 'Low', desc: 'Quick answers' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    default: 'medium',
  };
  assert.deepEqual(JSON.parse(s1), expectedSonnet);
  assert.equal(sClosed.split('|')[0], 'closed');
  assert.deepEqual(JSON.parse(sClosed.split('|')[1]), expectedSonnet);
  assert.deepEqual(JSON.parse(sReload), expectedSonnet);
  assert.equal(sClosedAfterReset.split('|')[0], 'closed');
  assert.deepEqual(JSON.parse(sClosedAfterReset.split('|')[1]), expectedSonnet);

  const expectedNoDef = {
    model: 'gemini-4-carbon',
    levels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  };
  assert.deepEqual(JSON.parse(sNoDef), expectedNoDef);
  assert.deepEqual(JSON.parse(sAfterStale), expectedNoDef);
  assert.equal(sCleared, 'nil|nil');
});

test('real Metric Font TTF status frame with effort round-trips through DownlinkCodec.lua and is safe for old/new version mixes', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const stateFile = path.join(root, 'state.json');
  ensurePool(wowDir, { poolSize: 10 });

  const dl = createDownlink({ wowDir, stateFile, poolSize: 10, now: () => 1700000000 });
  const effortPayload = {
    model: 'gemini-4-neon',
    levels: [
      { id: 'low', name: 'Low', desc: 'Fast thinking' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Extra' },
    ],
    default: 'high',
  };
  const sendRes = dl.sendControl({
    kind: 'status',
    state: 'ready',
    provider: 'antigravity',
    version: '2.3.0',
    effort: effortPayload,
  });
  assert.equal(sendRes.ok, true);

  // Extract raw frame bytes from the real Metric Font .ttf (exact bytes DownlinkCodec.DecodeFrame receives).
  const ttfBuf = fs.readFileSync(wowPaths(wowDir).downlinkSlot(1));
  const validated = validateMetricFont(ttfBuf);
  const frameHex = validated.bytes.toString('hex');

  // Old app status frame (no `effort` field) encoded as real Metric Font .ttf.
  const oldSendRes = dl.sendControl({
    kind: 'status',
    state: 'ready',
    provider: 'claude-code',
    version: '2.2.1',
  });
  assert.equal(oldSendRes.ok, true);
  const oldFrameHex = validateMetricFont(fs.readFileSync(wowPaths(wowDir).downlinkSlot(2))).bytes.toString('hex');

  const out = runLua(LIVE_HARNESS + `
    local function fromHex(hex)
      return (hex:gsub("..", function(cc) return string.char(tonumber(cc, 16)) end))
    end
    local rNew = ns.DownlinkCodec.DecodeFrame(fromHex(NEW_HEX))
    assert(rNew and rNew.status == "ok" and rNew.frame, "new status frame failed to decode: " .. tostring(rNew and rNew.err))
    local rOld = ns.DownlinkCodec.DecodeFrame(fromHex(OLD_HEX))
    assert(rOld and rOld.status == "ok" and rOld.frame, "old status frame failed to decode: " .. tostring(rOld and rOld.err))
    local fNew, fOld = rNew.frame, rOld.frame

    -- New addon + new app: saves effort from real Metric Font frame.
    ns.Live:Init()
    ns.Live:DispatchFrame(fNew)
    local withNew = ns.Json.Encode(ns.Live:Effort())

    -- New addon + old app: clears effort, no error.
    ns.Live:DispatchFrame(fOld)
    local withOld = tostring(ns.Live:Effort()) .. "|" .. ns.Live:AppState()

    -- Old addon compatibility: status payload still carries standard fields even when effort is ignored.
    local oldFields = fNew.payload.kind .. "|" .. fNew.payload.state .. "|" .. tostring(fNew.payload.provider)

    RESULT = withNew .. "#" .. withOld .. "#" .. oldFields
  `, { NEW_HEX: frameHex, OLD_HEX: oldFrameHex }, LIVE_FILES, LIVE_PRELUDE);

  const [withNew, withOld, oldFields] = out.split('#');
  assert.deepEqual(JSON.parse(withNew), effortPayload);
  assert.equal(withOld, 'nil|ready');
  assert.equal(oldFields, 'status|ready|antigravity');
});
