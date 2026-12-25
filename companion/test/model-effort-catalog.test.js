// Effort levels & defaults in the Model Catalog (#109):
//  - shared catalog schema (unknown vs none, optional description, optional default)
//  - persistence and backward compatibility with 2.2.1 model-catalog.json
//  - observe() preserves stored effort levels/defaults while still proving retirements
//  - startup-discovered sources skip 24h TTL background refresh; Gemini keeps it
//  - refreshStartup() and discoverIfMissing() honor manualOnly and skip unavailable providers quietly
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCatalog, CATALOG_TTL_MS } from '../src/models/catalog.js';
import antigravity from '../src/models/sources/antigravity.js';
import claudeCode from '../src/models/sources/claude-code.js';
import gemini from '../src/models/sources/gemini.js';
import { resolveAntigravityModel } from '../src/acp/antigravity.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { env } from '../src/config.js';
import { uiHtml } from '../src/assets.js';

const tmpDirs = [];
function dataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-effort-cat-'));
  tmpDirs.push(dir);
  return path.join(dir, 'model-catalog.json');
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const tick = () => new Promise((r) => setImmediate(r));

test('catalog stores effortLevels (id, name, optional description) and optional defaultEffort, distinguishing unknown vs none, and loads 2.2.1 caches', async () => {
  const FILE = dataFile();
  const discovered = [
    {
      id: 'default',
      label: "Your plan's default",
      alias: true,
      effortLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium', description: 'Balanced' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    },
    {
      id: 'model-a',
      label: 'Model A',
      effortLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium', description: 'Balanced' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    },
    { id: 'model-none', label: 'No Effort Model', effortLevels: [] },
    { id: 'model-unknown-default', label: 'Unknown Default', effortLevels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    { id: 'model-unknown-levels', label: 'Unknown Levels' },
  ];
  const src = {
    preset: 'sub-a',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: "Your plan's default", alias: true }],
    normalize: (raw) => raw,
    discover: async () => discovered,
  };

  const cat = createCatalog([src], { file: FILE, now: () => 5000, context: () => ({ ok: true }) });
  const res = await cat.refresh('sub-a');
  assert.equal(res.refreshed, true);

  // Reload from disk into a fresh catalog instance.
  const reloaded = createCatalog([src], { file: FILE, now: () => 5001 });
  const list = reloaded.list('sub-a');
  assert.equal(list.source, 'live');
  const byId = Object.fromEntries(list.models.map((m) => [m.id, m]));
  assert.deepEqual(byId['model-a'].effortLevels, [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium', description: 'Balanced' },
    { id: 'high', name: 'High' },
  ]);
  assert.equal(byId['model-a'].defaultEffort, 'medium');
  // "this model has none" is an empty array; "not known" is undefined.
  assert.deepEqual(byId['model-none'].effortLevels, []);
  assert.equal(byId['model-none'].defaultEffort, undefined);
  assert.deepEqual(byId['model-unknown-default'].effortLevels, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]);
  assert.equal(byId['model-unknown-default'].defaultEffort, undefined);
  assert.equal(byId['model-unknown-levels'].effortLevels, undefined);
  assert.equal(byId['model-unknown-levels'].defaultEffort, undefined);

  // Mutating the returned snapshot does not corrupt the catalog's internal cache.
  byId['model-a'].effortLevels[0].name = 'Mutated';
  assert.equal(reloaded.list('sub-a').models.find((m) => m.id === 'model-a').effortLevels[0].name, 'Low');

  // A model-catalog.json saved by 2.2.1 (only `efforts` string array, no `effortLevels` / `defaultEffort`) still loads.
  const legacyFile = dataFile();
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    presets: {
      antigravity: {
        models: [
          { id: 'default', label: "Your plan's default", alias: true },
          { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
          { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
        ],
        fetchedAt: 1700000000000,
      },
    },
  }));
  const legacyCat = createCatalog([antigravity], { file: legacyFile });
  const legacyList = legacyCat.list('antigravity');
  assert.equal(legacyList.source, 'live');
  assert.equal(legacyList.fetchedAt, 1700000000000);
  const neon = legacyList.models.find((m) => m.id === 'gemini-4-neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.effortLevels, undefined);
  assert.equal(neon.defaultEffort, undefined);
});

test('catalog rejects invalid effortLevels or defaultEffort not in effortLevels', async () => {
  const FILE = dataFile();
  let nextResult = [
    { id: 'm1', label: 'M1', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
  ];
  const src = {
    preset: 'sub-v',
    discoverOnStartup: true,
    seed: [{ id: 'm1', label: 'M1' }],
    normalize: (r) => r,
    discover: async () => nextResult,
  };
  const cat = createCatalog([src], { file: FILE, context: () => ({}) });
  assert.equal((await cat.refresh('sub-v')).refreshed, true);

  // Invalid defaultEffort (not in effortLevels) fails refresh and keeps saved list.
  nextResult = [
    { id: 'm1', label: 'M1', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'high' },
  ];
  const bad1 = await cat.refresh('sub-v');
  assert.equal(bad1.refreshed, false);
  assert.equal(cat.list('sub-v').models[0].defaultEffort, 'low');

  // Invalid effortLevels shape fails refresh and keeps saved list.
  nextResult = [
    { id: 'm1', label: 'M1', effortLevels: ['low'] },
  ];
  const bad2 = await cat.refresh('sub-v');
  assert.equal(bad2.refreshed, false);
  assert.equal(cat.list('sub-v').models[0].defaultEffort, 'low');
});

test('observe() never changes stored effortLevels or defaultEffort, yet still proves a model was retired', async () => {
  const FILE = dataFile();
  const discovered = [
    { id: 'default', label: "Your plan's default", alias: true, effortLevels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    { id: 'm-keep', label: 'Keep', effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }], defaultEffort: 'medium' },
    { id: 'm-none', label: 'None', effortLevels: [] },
    { id: 'm-retire', label: 'Retire', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
  ];
  const src = {
    preset: 'sub-o',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: "Your plan's default", alias: true }],
    normalize: (raw) => raw,
    discover: async () => discovered,
  };
  const cat = createCatalog([src], { file: FILE, context: () => ({}) });
  await cat.refresh('sub-o');

  // A question or resumed session reports a changed model list (m-retire is gone, m-new appeared)
  // and even attempts to report different effortLevels/defaultEffort (or none at all).
  cat.observe('sub-o', [
    { id: 'default', label: "Your plan's default", alias: true },
    { id: 'm-keep', label: 'Keep', effortLevels: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
    { id: 'm-none', label: 'None', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
    { id: 'm-new', label: 'Brand New', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
  ]);

  const byId = Object.fromEntries(cat.list('sub-o').models.map((m) => [m.id, m]));
  // Stored levels and defaults from discovery are preserved verbatim.
  assert.deepEqual(byId['m-keep'].effortLevels, [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }]);
  assert.equal(byId['m-keep'].defaultEffort, 'medium');
  assert.deepEqual(byId['m-none'].effortLevels, []);
  assert.equal(byId['m-none'].defaultEffort, undefined);
  assert.deepEqual(byId.default.effortLevels, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]);
  assert.equal(byId.default.defaultEffort, 'high');
  // A brand-new model observed during a question does not get guessed levels/defaults.
  assert.equal(byId['m-new'].effortLevels, undefined);
  assert.equal(byId['m-new'].defaultEffort, undefined);
  // Retired-model proof still works!
  assert.equal(cat.isGone('sub-o', 'm-retire'), true);
  const resolved = cat.resolve('sub-o', 'm-retire');
  assert.equal(resolved.id, 'default');
  assert.equal(resolved.substitutedFrom, 'm-retire');
  assert.equal(resolved.reason, 'retired');

  // Persisted cache also keeps the preserved levels/defaults.
  const reloaded = createCatalog([src], { file: FILE });
  assert.equal(reloaded.list('sub-o').models.find((m) => m.id === 'm-keep').defaultEffort, 'medium');
  assert.deepEqual(reloaded.list('sub-o').models.find((m) => m.id === 'm-none').effortLevels, []);
});

test('startup-discovered sources never refresh on a 24h timer; Gemini still does', async () => {
  let clock = 0;
  const subCalls = [];
  const gemCalls = [];
  const subSrc = {
    ...antigravity,
    discover: async (ctx) => {
      subCalls.push(ctx);
      return [
        { id: 'default', label: "Your plan's default", alias: true, effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
        { id: 'gemini-4-neon', label: 'Gemini Neon', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
      ];
    },
  };
  const gemSrc = {
    ...gemini,
    discover: async (ctx) => {
      gemCalls.push(ctx);
      return [{ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', isDefault: true }];
    },
  };
  assert.equal(antigravity.discoverOnStartup, true);
  assert.equal(claudeCode.discoverOnStartup, true);
  assert.equal(Boolean(gemini.discoverOnStartup), false);

  const cat = createCatalog([subSrc, gemSrc], { now: () => clock, context: (p) => ({ preset: p }) });
  await cat.refresh('antigravity');
  await cat.refresh('gemini');
  assert.equal(subCalls.length, 1);
  assert.equal(gemCalls.length, 1);

  clock = CATALOG_TTL_MS * 2;
  cat.list('antigravity', { background: true });
  cat.list('gemini', { background: true });
  await tick();

  assert.equal(subCalls.length, 1, '24h timer must never refresh startup-discovered subscription sources');
  assert.equal(gemCalls.length, 2, 'Gemini API preset still refreshes after 24h TTL');
});

test('refreshStartup() runs all startup-discovered sources regardless of selected preset, skips unavailable/manualOnly/failed quietly', async () => {
  const calls = [];
  const s1 = {
    preset: 'antigravity',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: 'Default', alias: true }],
    normalize: (r) => r,
    discover: async (ctx) => {
      calls.push(['antigravity', ctx]);
      return [{ id: 'default', label: 'Default', alias: true, effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }];
    },
  };
  const s2 = {
    preset: 'claude-code',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: 'Default', alias: true }],
    normalize: (r) => r,
    discover: async (ctx) => {
      calls.push(['claude-code', ctx]);
      throw new Error('not signed in');
    },
  };
  const s3 = {
    preset: 'gemini',
    seed: [{ id: 'g', label: 'G' }],
    normalize: (r) => r,
    discover: async (ctx) => {
      calls.push(['gemini', ctx]);
      return [{ id: 'g', label: 'G' }];
    },
  };

  const cat = createCatalog([s1, s2, s3], {
    context: (p) => (p === 'antigravity' ? { ok: true } : p === 'claude-code' ? { ok: true } : { apiKey: 'k' }),
  });
  const results = await cat.refreshStartup();
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['antigravity', 'claude-code']);
  assert.equal(results.antigravity.refreshed, true);
  assert.equal(results['claude-code'].refreshed, false);
  assert.equal(cat.list('antigravity').source, 'live');
  assert.equal(cat.list('claude-code').source, 'seed');
  assert.equal(cat.list('gemini').source, 'seed');

  // With manualOnly (player's own Antigravity profile), startup skips without launching discover().
  const ownCalls = [];
  const ownCat = createCatalog([{ ...s1, discover: async () => { ownCalls.push(1); return []; } }], {
    context: () => ({ manualOnly: true }),
  });
  const ownRes = await ownCat.refreshStartup();
  assert.equal(ownCalls.length, 0);
  assert.equal(ownRes.antigravity.refreshed, false);
  assert.equal(ownRes.antigravity.error, 'manual-only');
});

test('discoverIfMissing() runs only when a provider has never had a list, and respects manualOnly', async () => {
  const calls = [];
  const src = {
    preset: 'antigravity',
    discoverOnStartup: true,
    seed: [{ id: 'default', label: 'Default', alias: true }],
    normalize: (r) => r,
    discover: async () => {
      calls.push(1);
      return [{ id: 'default', label: 'Default', alias: true, effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }];
    },
  };

  // Never had a list -> runs lookup.
  const cat = createCatalog([src], { context: () => ({ ok: true }) });
  const r1 = await cat.discoverIfMissing('antigravity');
  assert.equal(r1.refreshed, true);
  assert.equal(calls.length, 1);

  // Already has a live list -> does NOT run again.
  const r2 = await cat.discoverIfMissing('antigravity');
  assert.equal(r2.refreshed, false);
  assert.equal(calls.length, 1);

  // With manualOnly -> never runs, even when it has never had a list.
  const manualCalls = [];
  const manualCat = createCatalog([{ ...src, discover: async () => { manualCalls.push(1); return []; } }], {
    context: () => ({ manualOnly: true }),
  });
  const r3 = await manualCat.discoverIfMissing('antigravity');
  assert.equal(r3.refreshed, false);
  assert.equal(r3.error, 'manual-only');
  assert.equal(manualCalls.length, 0);
});

// --- Slice 2: Antigravity effort discovery walk -----------------------------

const AGY_LEVEL_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' };

// Recorded Antigravity research table (docs/research/effort-levels.md).
const RESEARCH_AGY_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini Neon', levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-carbon', name: 'Gemini Carbon', levels: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gemini-helium', name: 'Gemini Helium', levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', levels: null, defaultEffort: null },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', levels: null, defaultEffort: null },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', levels: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', levels: ['low', 'medium', 'high'], defaultEffort: 'medium' },
];

// Simulates real `agy acp` carry-over: switching from a model with thought_level to another model
// with thought_level carries the previous level over (clamping xhigh -> high when xhigh is absent).
// Switching to a model with no thought_level (Orchestrator) clears carry-over so the next model
// reports its true server default.
function createCarryOverAgyClient(specs, {
  startId = specs[0].id,
  sessionId = 'agy-sess-1',
  failModelIds = [],
  descriptions = {},
  onStubCreate = null,
} = {}) {
  const byId = new Map(specs.map((s) => [s.id, s]));
  const calls = [];
  let currentModel = startId;
  let carriedLevel = null;

  const buildConfigOptions = () => {
    const spec = byId.get(currentModel);
    const opts = [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: specs.map((s) => ({ value: s.id, name: s.name })),
    }];
    if (spec?.levels?.length) {
      let cur = spec.defaultEffort;
      if (carriedLevel) {
        if (spec.levels.includes(carriedLevel)) cur = carriedLevel;
        else if (carriedLevel === 'xhigh' && spec.levels.includes('high')) cur = 'high';
      }
      carriedLevel = cur;
      opts.push({
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: cur,
        options: spec.levels.map((id) => ({
          value: id,
          name: AGY_LEVEL_NAMES[id] || id,
          ...(descriptions[id] ? { description: descriptions[id] } : {}),
        })),
      });
    } else {
      carriedLevel = null;
    }
    return opts;
  };

  const availableModels = specs.flatMap((s) => (
    s.levels?.length
      ? s.levels.map((l) => ({ modelId: `${s.id}-${l}`, name: `${s.name} (${AGY_LEVEL_NAMES[l] || l})` }))
      : [{ modelId: s.id, name: s.name }]
  ));

  const createClient = () => ({
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        currentModel = startId;
        carriedLevel = null;
        onStubCreate?.(sessionId);
        const configOptions = buildConfigOptions();
        return {
          sessionId,
          configOptions,
          models: { availableModels, currentModelId: byId.get(startId)?.defaultEffort ? `${startId}-${byId.get(startId).defaultEffort}` : startId },
        };
      }
      if (method === 'session/set_config_option') {
        assert.equal(params.sessionId, sessionId);
        assert.equal(params.configId, 'model');
        if (failModelIds.includes(params.value)) throw new Error(`cannot select ${params.value}`);
        if (!byId.has(params.value)) throw new Error(`unknown model ${params.value}`);
        currentModel = params.value;
        return { configOptions: buildConfigOptions() };
      }
      if (method === 'session/close') return {};
      throw new Error(`unexpected method ${method}`);
    },
    async close() { calls.push(['close']); },
  });

  return { createClient, calls };
}

test('antigravity discover() reproduces all recorded research results, sends no prompt, and cleans its stub', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-walk-'));
  tmpDirs.push(profile);
  const stubFile = path.join(profile, 'antigravity-acp', 'brain', 'agy-sess-1', 'stub.txt');
  const dbFile = path.join(profile, 'antigravity-acp', 'conversations', 'agy-sess-1.db');
  const { createClient, calls } = createCarryOverAgyClient(RESEARCH_AGY_MODELS, {
    onStubCreate: () => {
      fs.mkdirSync(path.dirname(stubFile), { recursive: true });
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      fs.writeFileSync(stubFile, 'x');
      fs.writeFileSync(dbFile, 'x');
    },
  });

  const models = await antigravity.discover({
    createClient,
    bin: 'agy',
    args: [],
    cwd: profile,
    env: {},
    initParams: { protocolVersion: 1 },
    sessionParams: { cwd: profile, mcpServers: [] },
    profileDir: profile,
    isolated: true,
  });

  assert.equal(calls.some(([m]) => m === 'session/prompt'), false, 'lookup must send no prompt');
  assert.equal(calls.some(([m]) => m === 'session/close'), true);
  assert.equal(fs.existsSync(path.dirname(stubFile)), false, 'isolated brain stub must be removed');
  assert.equal(fs.existsSync(dbFile), false, 'isolated conversation db stub must be removed');

  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  const LMHX = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Extra' },
  ];
  const LMH = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ];

  // Plan default mirrors the starting model (gemini-4-neon).
  assert.deepEqual(byId.default.effortLevels, LMHX);
  assert.equal(byId.default.defaultEffort, 'high');

  assert.deepEqual(byId['gemini-4-neon'].effortLevels, LMHX);
  assert.equal(byId['gemini-4-neon'].defaultEffort, 'high');

  // Carbon MUST be medium, not Neon's carried-over high.
  assert.deepEqual(byId['gemini-4-carbon'].effortLevels, LMH);
  assert.equal(byId['gemini-4-carbon'].defaultEffort, 'medium');

  assert.deepEqual(byId['gemini-helium'].effortLevels, LMHX);
  assert.equal(byId['gemini-helium'].defaultEffort, 'medium');

  assert.deepEqual(byId['gemini-4-hydrogen'].effortLevels, LMHX);
  assert.equal(byId['gemini-4-hydrogen'].defaultEffort, 'medium');

  // Both Orchestrators have no effort levels (empty array, not undefined).
  assert.deepEqual(byId['gemini-pro-orchestrator-neon'].effortLevels, []);
  assert.equal(byId['gemini-pro-orchestrator-neon'].defaultEffort, undefined);
  assert.deepEqual(byId['gemini-pro-orchestrator'].effortLevels, []);
  assert.equal(byId['gemini-pro-orchestrator'].defaultEffort, undefined);

  assert.deepEqual(byId['claude-opus-5-5'].effortLevels, LMH);
  assert.equal(byId['claude-opus-5-5'].defaultEffort, 'medium');

  assert.deepEqual(byId['claude-sonnet-5-5'].effortLevels, LMH);
  assert.equal(byId['claude-sonnet-5-5'].defaultEffort, 'medium');
});

test('antigravity discover() without an Orchestrator records every model\'s levels but marks non-starting defaults unknown', async () => {
  const noOrch = RESEARCH_AGY_MODELS.filter((m) => !m.id.includes('orchestrator'));
  const { createClient } = createCarryOverAgyClient(noOrch, {
    descriptions: { high: 'Thinks longer' },
  });
  const models = await antigravity.discover({
    createClient,
    bin: 'agy',
    args: [],
    cwd: os.tmpdir(),
    env: {},
    initParams: { protocolVersion: 1 },
    sessionParams: { cwd: os.tmpdir(), mcpServers: [] },
    isolated: false,
  });

  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  // Starting model & plan default keep their default AND preserve optional descriptions.
  assert.equal(byId['gemini-4-neon'].defaultEffort, 'high');
  assert.equal(byId['gemini-4-neon'].effortLevels.find((l) => l.id === 'high').description, 'Thinks longer');
  assert.equal(byId['gemini-4-neon'].effortLevels.find((l) => l.id === 'low').description, undefined);
  assert.equal(byId.default.defaultEffort, 'high');
  assert.deepEqual(byId.default.effortLevels, byId['gemini-4-neon'].effortLevels);

  // Every other model gets its levels, with defaultEffort left unknown (never the carried-over 'high').
  assert.deepEqual(byId['gemini-4-carbon'].effortLevels.map((l) => l.id), ['low', 'medium', 'high']);
  assert.equal(byId['gemini-4-carbon'].defaultEffort, undefined);
  assert.deepEqual(byId['gemini-helium'].effortLevels.map((l) => l.id), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(byId['gemini-helium'].defaultEffort, undefined);
  assert.equal(byId['claude-opus-5-5'].defaultEffort, undefined);
});

test('antigravity discover() handles a plan whose starting model has no effort levels and partial switch failures', async () => {
  const { createClient } = createCarryOverAgyClient(RESEARCH_AGY_MODELS, {
    startId: 'gemini-pro-orchestrator-neon',
    failModelIds: ['claude-sonnet-5-5'],
  });
  const models = await antigravity.discover({
    createClient,
    bin: 'agy',
    args: [],
    cwd: os.tmpdir(),
    env: {},
    initParams: { protocolVersion: 1 },
    sessionParams: { cwd: os.tmpdir(), mcpServers: [] },
    isolated: false,
  });
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  // Plan default mirrors the Orchestrator starting model (none, not unknown).
  assert.deepEqual(byId.default.effortLevels, []);
  assert.equal(byId.default.defaultEffort, undefined);
  // Carbon still gets its true default because the starting Orchestrator cleared carry-over.
  assert.equal(byId['gemini-4-carbon'].defaultEffort, 'medium');
  // The model that threw on switch stays unknown (effortLevels undefined).
  assert.equal(byId['claude-sonnet-5-5'].effortLevels, undefined);
  assert.equal(byId['claude-sonnet-5-5'].defaultEffort, undefined);
});

// --- Slice 3: Controller post-sign-in, server background flag, UI & resolveAntigravityModel ---

function withTempDataDir(t, config = {}) {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-effort-ctrl-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('controller triggers discoverIfMissing right after sign-in (even when another preset is selected), skips when a list exists or manualOnly', async (t) => {
  withTempDataDir(t, { preset: 'claude-code' });
  const discoverCalls = [];
  const subSrc = {
    ...antigravity,
    discover: async (ctx) => {
      discoverCalls.push(ctx);
      return [
        { id: 'default', label: "Your plan's default", alias: true, effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
        { id: 'gemini-4-neon', label: 'Gemini Neon', effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low', isDefault: true },
      ];
    },
  };

  let signedIn = false;
  let manualOnly = false;
  const cat = createCatalog([subSrc], {
    context: (p) => (p === 'antigravity' ? { manualOnly } : null),
  });
  const fakeAgyAdapter = {
    provider: 'antigravity',
    checkLogin: async () => signedIn,
    actions: ({ noteSignIn }) => ({
      'antigravity-status': async () => {
        const out = { installed: true, loggedIn: signedIn };
        noteSignIn('antigravity', out);
        return out;
      },
    }),
  };
  const controller = createController({
    log: () => {},
    findWowDirs: () => [],
    cliAdapters: [fakeAgyAdapter],
    catalog: cat,
  });
  t.after(() => controller.stop());

  // Signed out: no lookup.
  await controller.cliActions['antigravity-status']();
  await tick();
  assert.equal(discoverCalls.length, 0);

  // Player signs in (even though claude-code is the currently selected preset!): lookup runs immediately.
  signedIn = true;
  await controller.cliActions['antigravity-status']();
  await tick();
  assert.equal(discoverCalls.length, 1);
  assert.equal(cat.list('antigravity').source, 'live');

  // Subsequent status polls (or re-sign-in once a list already exists) do NOT trigger another lookup.
  signedIn = false;
  await controller.cliActions['antigravity-status']();
  signedIn = true;
  await controller.cliActions['antigravity-status']();
  await tick();
  assert.equal(discoverCalls.length, 1);

  // With the player's own Antigravity profile (manualOnly: true), sign-in never starts a lookup.
  const ownCalls = [];
  const ownCat = createCatalog([{ ...subSrc, discover: async () => { ownCalls.push(1); return []; } }], {
    context: () => ({ manualOnly: true }),
  });
  const ownController = createController({
    log: () => {},
    findWowDirs: () => [],
    cliAdapters: [fakeAgyAdapter],
    catalog: ownCat,
  });
  t.after(() => ownController.stop());
  await ownController.cliActions['antigravity-status']();
  await tick();
  assert.equal(ownCalls.length, 0);
});

test('POST /api/models/refresh respects background:true for manualOnly while allowing the manual button', async (t) => {
  withTempDataDir(t);
  const calls = [];
  const src = {
    ...antigravity,
    discover: async () => {
      calls.push(1);
      return [{ id: 'default', label: "Your plan's default", alias: true, effortLevels: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }];
    },
  };
  const cat = createCatalog([src], { context: () => ({ manualOnly: true }) });
  const controller = createController({ log: () => {}, findWowDirs: () => [], catalog: cat });
  const server = createServer(controller, { log: () => {}, catalog: cat });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { controller.stop(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/api/models/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forever-ai-companion': '1' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

  const bg = await post({ preset: 'antigravity', background: true });
  assert.equal(bg.refreshed, false);
  assert.equal(bg.error, 'manual-only');
  assert.equal(calls.length, 0);

  const manual = await post({ preset: 'antigravity' });
  assert.equal(manual.refreshed, true);
  assert.equal(calls.length, 1);
});

test('ui.html current effort screen works with effortLevels (and 2.2.1 efforts) and never auto-refreshes own Antigravity profile', async () => {
  const html = uiHtml();
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match);
  const makeEl = () => ({
    innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
    setAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    classList: { toggle() {}, add() {}, remove() {} },
  });
  const refreshCalls = [];
  const mockStatus = {
    version: '2.3.0',
    platform: 'win32',
    lang: 'en',
    tray: true,
    autostart: false,
    closeAction: 'ask',
    wow: { valid: true, dir: 'C:\\WoW', addonInstalled: true, addonVersion: '2.3.0' },
    running: true,
    events: [],
    ai: {
      preset: 'antigravity',
      provider: 'antigravity',
      keys: {},
      models: {},
      defaults: { antigravity: 'default' },
      modelLists: {
        antigravity: [
          { id: 'default', label: "Your plan's default", alias: true, effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra' }], defaultEffort: 'high' },
          { id: 'gemini-4-neon', label: 'Gemini Neon', effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra' }], defaultEffort: 'high' },
          { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', effortLevels: [] },
          { id: 'legacy-221', label: 'Legacy', efforts: ['low', 'medium'] },
        ],
      },
      catalogPresets: ['claude-code', 'antigravity', 'gemini'],
      searchPresets: ['antigravity'],
      effortLevels: ['low', 'medium', 'high'],
      efforts: { antigravity: 'low' },
      effortDefaults: { antigravity: 'low' },
      antigravityUseDefaultProfile: true,
    },
  };
  const ctx = {
    document: {
      documentElement: { lang: 'en' },
      getElementById: () => makeEl(),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { addEventListener() {}, location: { search: '' } },
    navigator: { language: 'en-US', platform: 'Win32' },
    fetch: async (url, init) => {
      if (String(url).startsWith('/api/models?')) {
        return { ok: true, json: async () => ({ source: 'seed', models: antigravity.seed, fetchedAt: null }) };
      }
      if (String(url) === '/api/models/refresh') {
        refreshCalls.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ source: 'live', refreshed: true, models: antigravity.seed }) };
      }
      return { ok: true, json: async () => mockStatus };
    },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    console,
  };
  vm.runInNewContext(match[1], ctx);
  vm.runInNewContext(`status = ${JSON.stringify(mockStatus)}; aiChoice = 'antigravity';`, ctx);

  // Effort screen choices work for effortLevels, empty effortLevels (Orchestrator), and 2.2.1 efforts.
  assert.deepEqual([...vm.runInNewContext("effortChoices('antigravity', 'gemini-4-neon')", ctx)], ['low', 'medium', 'high']);
  assert.deepEqual([...vm.runInNewContext("effortChoices('antigravity', 'default')", ctx)], ['low', 'medium', 'high']);
  assert.deepEqual([...vm.runInNewContext("effortChoices('antigravity', 'gemini-pro-orchestrator')", ctx)], []);
  assert.deepEqual([...vm.runInNewContext("effortChoices('antigravity', 'legacy-221')", ctx)], ['low', 'medium']);

  // With the player's own Antigravity profile, syncModels never auto-calls /api/models/refresh.
  await vm.runInNewContext("syncModels('antigravity')", ctx);
  assert.equal(refreshCalls.length, 0);
});

test('resolveAntigravityModel honors effortLevels (including empty array for no-effort models) without falling back to seed', () => {
  const cat = {
    list: () => ({
      models: [
        { id: 'gemini-4-neon', label: 'Gemini Neon', effortLevels: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra' }] },
        { id: 'gemini-4-carbon', label: 'Gemini Carbon', effortLevels: [] },
      ],
    }),
  };
  assert.deepEqual(resolveAntigravityModel('gemini-4-neon', 'xhigh', cat), { model: 'gemini-4-neon-xhigh', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-neon', 'high', cat), { model: 'gemini-4-neon-low', effort: null });
  // Even though seed lists efforts for gemini-4-carbon, effortLevels: [] means "this model has none".
  assert.deepEqual(resolveAntigravityModel('gemini-4-carbon', 'medium', cat), { model: 'gemini-4-carbon', effort: null });
});

test('review regressions: observe preserves 2.2.1 legacy efforts, and controller retries discoverIfMissing once context becomes available', async (t) => {
  // 1. Loaded 2.2.1 cache (only `efforts`, no `effortLevels`) keeps its efforts across observe().
  const legacyFile = dataFile();
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    presets: {
      'sub-legacy': {
        models: [{ id: 'm1', label: 'M1', efforts: ['low', 'medium'] }],
        fetchedAt: 1000,
      },
    },
  }));
  const legacySrc = { preset: 'sub-legacy', discoverOnStartup: true, seed: [{ id: 'm1', label: 'M1' }], normalize: (r) => r };
  const legacyCat = createCatalog([legacySrc], { file: legacyFile });
  legacyCat.observe('sub-legacy', [{ id: 'm1', label: 'M1', efforts: ['high'] }]);
  assert.deepEqual(legacyCat.list('sub-legacy').models[0].efforts, ['low', 'medium']);

  // 2. If checkLogin() ran while discovery context was unavailable (e.g. Claude ACP not installed yet),
  //    a later status check once the context becomes available still triggers discoverIfMissing().
  withTempDataDir(t, { preset: 'claude-code' });
  let acpAvailable = false;
  const calls = [];
  const claudeSrc = {
    ...claudeCode,
    discover: async () => {
      calls.push(1);
      return [{ id: 'default', label: 'Default', alias: true, isDefault: true, effortLevels: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' }];
    },
  };
  const cat = createCatalog([claudeSrc], {
    context: (p) => (p === 'claude-code' && acpAvailable ? { ok: true } : null),
  });
  const fakeClaudeAdapter = {
    provider: 'claude-code',
    checkLogin: async () => true,
    actions: ({ noteSignIn }) => ({
      'claude-status': async () => {
        const out = { installed: true, loggedIn: true, acp: { installed: acpAvailable } };
        noteSignIn('claude-code', out);
        return out;
      },
    }),
  };
  const controller = createController({
    log: () => {},
    findWowDirs: () => [],
    cliAdapters: [fakeClaudeAdapter],
    catalog: cat,
  });
  t.after(() => controller.stop());
  await tick();
  await tick();
  assert.equal(calls.length, 0);

  acpAvailable = true;
  await controller.cliActions['claude-status']();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(cat.list('claude-code').source, 'live');
});



