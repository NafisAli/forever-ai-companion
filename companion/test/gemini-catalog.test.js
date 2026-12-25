// Gemini API Model Catalog (#75): native `/v1beta/models` + OpenAI `{ data }` normalization,
// secure `x-goog-api-key` discovery with pagination capped at 5 pages, API-preset resolve()
// never returning `'default'`, withModelRepair live-proof rules, transient unsaved key refresh,
// and UI auto-discovery gating.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCatalog } from '../src/models/catalog.js';
import gemini, { discover, fallbackLabel, isSecondary, normalize } from '../src/models/sources/gemini.js';
import { withModelRepair, setModelRepairHook, setModelRepairLog } from '../src/models/repair.js';
import { applyPreset, env, loadConfig, PRESETS, saveConfig } from '../src/config.js';
import { openaiCompatible } from '../src/providers/legacy/openai.js';
import { ask } from '../src/providers/index.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { runInLang, t } from '../src/i18n.js';

const NATIVE_FIXTURE = {
  models: [
    {
      name: 'models/gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      description: 'Fast balanced model.',
      supportedGenerationMethods: ['generateContent', 'countTokens'],
    },
    {
      name: 'models/gemini-3.8-flash',
      displayName: 'Gemini 3.8 Flash',
      description: 'Low-latency Flash model.',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-4-hydrogen',
      displayName: 'Duplicate Hydrogen',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-2.5-pro-preview-06-05',
      displayName: 'Gemini 2.5 Pro Preview',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-exp-1206',
      displayName: 'Gemini Experimental',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-flash-latest',
      displayName: 'Gemini Flash Latest',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemma-3-27b-it',
      displayName: 'Gemma 3 27B',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-1.5-flash-002',
      displayName: 'Gemini 1.5 Flash 002',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-pro',
      displayName: 'Gemini Pro',
      supportedGenerationMethods: ['generateContent'],
    },
    // Excluded: lacks generateContent
    {
      name: 'models/gemini-no-gen',
      displayName: 'No Generate',
      supportedGenerationMethods: ['countTokens'],
    },
    // Excluded: non-chat families even if they advertise generateContent
    { name: 'models/text-embedding-004', displayName: 'Text Embedding', supportedGenerationMethods: ['generateContent', 'embedContent'] },
    { name: 'models/gemini-embedding-001', displayName: 'Gemini Embedding', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/imagen-3.0-generate-002', displayName: 'Imagen 3', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/veo-2.0-generate-001', displayName: 'Veo 2', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/aqa', displayName: 'AQA', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', displayName: 'Flash TTS', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-native-audio-dialog', displayName: 'Native Audio', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-robotics-er-1.5-preview', displayName: 'Robotics', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-computer-use-preview', displayName: 'Computer Use', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-image-generation', displayName: 'Image Gen', supportedGenerationMethods: ['generateContent'] },
  ],
};

function makeTempEnv(t, prefix = 'faic-gem-cat-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const prevDir = env.dataDir;
  env.dataDir = dir;
  t.after(() => {
    env.dataDir = prevDir;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

test('gemini normalize(): filters native /v1beta/models, strips prefix, deduplicates, and separates primary vs secondary', () => {
  const entries = normalize(NATIVE_FIXTURE);
  const ids = entries.map((m) => m.id);
  assert.deepEqual(ids, [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-2.5-flash',
    'gemini-2.5-pro-preview-06-05',
    'gemini-exp-1206',
    'gemini-flash-latest',
    'gemma-3-27b-it',
    'gemini-1.5-flash-002',
    'gemini-pro',
  ]);

  const byId = Object.fromEntries(entries.map((m) => [m.id, m]));
  assert.equal(byId['gemini-4-hydrogen'].label, 'Gemini 4 Hydrogen', 'keeps first duplicate entry');
  assert.equal(byId['gemini-4-hydrogen'].description, 'Fast balanced model.');
  assert.equal(byId['gemini-4-hydrogen'].isDefault, true);
  assert.equal(byId['gemini-4-hydrogen'].tier, 'balanced');
  assert.equal(byId['gemini-3.8-flash'].tier, 'fastest');
  assert.equal(byId['gemini-3.8-flash'].isDefault, undefined);

  for (const excluded of [
    'gemini-no-gen', 'text-embedding-004', 'gemini-embedding-001', 'imagen-3.0-generate-002',
    'veo-2.0-generate-001', 'aqa', 'gemini-2.5-flash-preview-tts',
    'gemini-2.5-flash-native-audio-dialog', 'gemini-robotics-er-1.5-preview',
    'gemini-2.5-computer-use-preview', 'gemini-2.5-flash-image-generation',
  ]) {
    assert.equal(ids.includes(excluded), false, `${excluded} should be excluded`);
  }

  // Primary models stay up top; older/dated/preview/exp/gemma are marked secondary.
  assert.equal(isSecondary({ id: 'gemini-4-hydrogen' }, entries), false);
  assert.equal(isSecondary({ id: 'gemini-3.8-flash' }, entries), false);
  for (const sec of [
    'gemini-2.5-flash', 'gemini-2.5-pro-preview-06-05', 'gemini-exp-1206',
    'gemini-flash-latest', 'gemma-3-27b-it', 'gemini-1.5-flash-002', 'gemini-pro',
  ]) {
    assert.equal(isSecondary({ id: sec }, entries), true, `${sec} should be secondary`);
  }
  // Seed pair stays primary with each other.
  assert.equal(isSecondary(gemini.seed[0], gemini.seed), false);
  assert.equal(isSecondary(gemini.seed[1], gemini.seed), false);
});

test('gemini normalize(): supports OpenAI { data } fallback, strips models/, deduplicates, and ignores junk', () => {
  const entries = normalize({
    data: [
      { id: 'models/gemini-4-hydrogen' },
      { id: 'gemini-4-hydrogen', display_name: 'Duplicate' },
      { id: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
      { id: 'models/text-embedding-004' },
      { id: 'models/imagen-3.0-generate-002' },
      { id: '' },
    ],
  });
  assert.deepEqual(entries.map((m) => m.id), ['gemini-4-hydrogen', 'gemini-2.5-flash']);
  assert.equal(entries[0].label, 'Gemini 4 Hydrogen');
  assert.equal(entries[0].isDefault, true);
  assert.equal(entries[1].label, 'Gemini 2.5 Flash');

  assert.deepEqual(normalize(null), []);
  assert.deepEqual(normalize({}), []);
  assert.deepEqual(normalize({ models: [] }), []);
  assert.deepEqual(normalize({ data: [] }), []);
});

test('gemini fallbackLabel() and catalog.label() / hintKey inheritance', () => {
  assert.equal(fallbackLabel('gemini-4-hydrogen'), 'Gemini 4 Hydrogen');
  assert.equal(fallbackLabel('models/gemini-3.8-flash'), 'Gemini 3.8 Flash');
  assert.equal(fallbackLabel('gemini-2.5-flash-lite'), 'Gemini 2.5 Flash Lite');
  assert.equal(fallbackLabel('gemini-experimental-custom'), null);

  const cat = createCatalog();
  const seed = cat.list('gemini');
  assert.equal(seed.source, 'seed');
  assert.equal(seed.models[0].hintKey, 'p.gemini.hydrogen');
  assert.equal(seed.models[1].hintKey, 'p.gemini.flash');

  cat.observe('gemini', {
    models: [
      { name: 'models/gemini-4-hydrogen', displayName: 'Provider Hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-next-alpha', displayName: 'Gemini Next Alpha', supportedGenerationMethods: ['generateContent'] },
    ],
  });
  const live = cat.list('gemini');
  assert.equal(live.source, 'live');
  assert.equal(live.models[0].hintKey, 'p.gemini.hydrogen', 'live entry inherits seed hintKey');
  assert.equal(cat.label('gemini', 'models/gemini-4-hydrogen'), 'Gemini 4 Hydrogen');
  assert.equal(cat.label('gemini', 'gemini-next-alpha'), 'Gemini Next Alpha');
  assert.equal(cat.label('gemini', 'models/gemini-next-alpha'), 'Gemini Next Alpha');
  assert.equal(cat.label('gemini', 'unknown-id'), 'unknown-id');
});

test('gemini discover(): uses x-goog-api-key header (never URL), derives native endpoint, paginates max 5 pages', async () => {
  const secretKey = 'AIza-SUPER-SECRET-KEY-12345';
  const calls = [];
  const makeFetch = (pages) => async (url, init) => {
    calls.push({ url, init });
    const idx = calls.length - 1;
    const body = pages[idx];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  // Derive native endpoint from `/openai` and `/openai/`, paginate across 7 available pages -> stop at 5.
  const pages = Array.from({ length: 7 }, (_, i) => ({
    models: [{ name: `models/gemini-4-page${i}`, displayName: `Gemini 4 Page ${i}`, supportedGenerationMethods: ['generateContent'] }],
    nextPageToken: `tok-${i + 1}`,
  }));
  const models = await discover({
    apiKey: secretKey,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    fetchImpl: makeFetch(pages),
  });

  assert.equal(calls.length, 5, 'must cap pagination at 5 pages');
  assert.equal(models.length, 5);
  assert.deepEqual(models.map((m) => m.id), ['gemini-4-page0', 'gemini-4-page1', 'gemini-4-page2', 'gemini-4-page3', 'gemini-4-page4']);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
  assert.equal(calls[1].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok-1');
  assert.equal(calls[4].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok-4');
  for (const c of calls) {
    assert.equal(c.url.includes(secretKey), false, 'API key must NEVER appear in URL');
    assert.equal(c.url.includes('key='), false, 'query string must never carry key=');
    assert.equal(c.init.headers['x-goog-api-key'], secretKey);
    assert.ok(c.init.signal, 'must pass AbortSignal timeout');
  }

  // Duplicate nextPageToken stops cleanly instead of looping to MAX_PAGES.
  let cycleCalls = 0;
  const cycleModels = await discover({
    apiKey: secretKey,
    baseUrl: PRESETS.gemini.baseUrl,
    fetchImpl: async () => {
      cycleCalls++;
      return new Response(JSON.stringify({
        models: [{ name: `models/gemini-4-cycle${cycleCalls}`, displayName: `Cycle ${cycleCalls}`, supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: 'repeat-tok',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(cycleCalls, 2, 'duplicate nextPageToken must break pagination cycle');
  assert.equal(cycleModels.length, 2);

  // Word-boundary filter keeps valid decoy chat ids and drops embeddings/imagegen.
  const boundaryModels = normalize({
    models: [
      { name: 'models/gemini-4-alive', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-imagery', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embeddings-001', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-imagegen-1', supportedGenerationMethods: ['generateContent'] },
    ],
  });
  assert.deepEqual(boundaryModels.map((m) => m.id), ['gemini-4-alive', 'gemini-4-imagery']);

  // Empty native `models` falls through to OpenAI-compatible `data`.
  const fallbackOpenAi = normalize({ models: [], data: [{ id: 'models/gemini-4-flash' }] });
  assert.deepEqual(fallbackOpenAi.map((m) => m.id), ['gemini-4-flash']);

  // Missing context fails cleanly before fetching.
  let fetchCalled = false;
  await assert.rejects(() => discover({ apiKey: '', baseUrl: PRESETS.gemini.baseUrl, fetchImpl: () => { fetchCalled = true; } }), /missing-context/);
  await assert.rejects(() => discover({ apiKey: secretKey, baseUrl: '', fetchImpl: () => { fetchCalled = true; } }), /missing-context/);
  assert.equal(fetchCalled, false);
});

test('gemini discover(): HTTP errors do not leak the key and refresh() keeps last good live/seed list', async () => {
  const secretKey = 'AIza-LEAK-CHECK-999';
  let mode = 'ok';
  const cat = createCatalog([gemini], {
    context: () => ({
      apiKey: secretKey,
      baseUrl: PRESETS.gemini.baseUrl,
      fetchImpl: async () => {
        if (mode === 'fail') return new Response(`bad key ${secretKey}`, { status: 403 });
        if (mode === 'throw') throw new Error('network down');
        return new Response(JSON.stringify({
          models: [{ name: 'models/gemini-4-nova', displayName: 'Gemini 4 Nova', supportedGenerationMethods: ['generateContent'] }],
        }), { status: 200 });
      },
    }),
  });

  // Failure from seed keeps seed list intact.
  mode = 'fail';
  const rSeedFail = await cat.refresh('gemini');
  assert.equal(rSeedFail.refreshed, false);
  assert.equal(rSeedFail.source, 'seed');
  assert.equal(rSeedFail.error, 'HTTP 403');
  assert.equal(rSeedFail.error.includes(secretKey), false);
  assert.deepEqual(rSeedFail.models.map((m) => m.id), ['gemini-4-hydrogen', 'gemini-3.8-flash']);

  // Live refresh succeeds.
  mode = 'ok';
  const rLive = await cat.refresh('gemini');
  assert.equal(rLive.refreshed, true);
  assert.equal(rLive.source, 'live');
  assert.deepEqual(rLive.models.map((m) => m.id), ['gemini-4-nova']);

  // Subsequent failure preserves live list.
  mode = 'throw';
  const rKeep = await cat.refresh('gemini');
  assert.equal(rKeep.refreshed, false);
  assert.equal(rKeep.source, 'live');
  assert.deepEqual(rKeep.models.map((m) => m.id), ['gemini-4-nova']);
});

test('resolve(gemini): never returns "default" across empty, retired, forced, primary, and all-secondary lists', () => {
  const cat = createCatalog();
  // Seed: empty / 'default' -> defaultChoice
  assert.equal(cat.resolve('gemini', '').id, 'gemini-4-hydrogen');
  assert.equal(cat.resolve('gemini', null).id, 'gemini-4-hydrogen');
  assert.equal(cat.resolve('gemini', 'default').id, 'gemini-4-hydrogen');
  // Seed forced fallback picks the alternate seed model, never 'default'.
  assert.equal(cat.resolve('gemini', 'gemini-4-hydrogen', { force: true }).id, 'gemini-3.8-flash');
  assert.notEqual(cat.resolve('gemini', 'gemini-4-hydrogen', { force: true }).id, 'default');

  // Live without defaultChoice: falls back to first non-secondary entry.
  cat.observe('gemini', {
    models: [
      { name: 'models/gemma-3-27b-it', displayName: 'Gemma 3', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-nova', displayName: 'Gemini 4 Nova', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
    ],
  });
  const retired = cat.resolve('gemini', 'gemini-4-hydrogen');
  assert.equal(retired.id, 'gemini-4-nova');
  assert.equal(retired.substitutedFrom, 'gemini-4-hydrogen');
  assert.equal(retired.reason, 'retired');
  assert.equal(cat.resolve('gemini', 'default').id, 'gemini-4-nova');
  assert.equal(cat.resolve('gemini', '').id, 'gemini-4-nova');

  // Live containing defaultChoice prefers defaultChoice.
  cat.observe('gemini', {
    models: [
      { name: 'models/gemini-4-nova', displayName: 'Gemini 4 Nova', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
    ],
  });
  assert.equal(cat.resolve('gemini', 'gemini-3.8-flash').id, 'gemini-4-hydrogen');
  assert.equal(cat.resolve('gemini', 'gemini-4-hydrogen', { force: true }).id, 'gemini-4-nova');

  // Live containing ONLY secondary entries falls back to the first entry, never 'default'.
  cat.observe('gemini', {
    models: [{ name: 'models/gemma-3-12b-it', displayName: 'Gemma 3 12B', supportedGenerationMethods: ['generateContent'] }],
  });
  const onlySec = cat.resolve('gemini', 'gemini-4-hydrogen');
  assert.equal(onlySec.id, 'gemma-3-12b-it');
  assert.notEqual(onlySec.id, 'default');
});

test('openaiCompatible attaches code=modelGone & status=404 only on model 404s; ask() repairs and labels Gemini turns', async (testCtx) => {
  const realFetch = globalThis.fetch;
  makeTempEnv(testCtx, 'faic-gem-repair-');
  saveConfig({ preset: 'gemini', keys: { gemini: 'AIza-turn-key' }, models: { gemini: 'gemini-3.8-flash' } });
  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  testCtx.after(() => {
    globalThis.fetch = realFetch;
    setModelRepairHook(null);
    setModelRepairLog(null);
    controller.stop();
  });

  const cfg = applyPreset({ ...loadConfig(), preset: 'gemini', timeoutMs: 5000, busyRetryMs: [1] });

  // 1. Verify error metadata on 404 model vs generic 404 / 429 / 401.
  globalThis.fetch = async () => new Response('models/gemini-old is not found', { status: 404 });
  await assert.rejects(
    () => runInLang('en', () => openaiCompatible(cfg, 's', [])),
    (e) => e.code === 'modelGone' && e.status === 404 && e.message === t('modelGone', { model: cfg.openai.model }),
  );
  globalThis.fetch = async () => new Response('endpoint not found', { status: 404 });
  await assert.rejects(
    () => runInLang('en', () => openaiCompatible(cfg, 's', [])),
    (e) => e.code === undefined && /HTTP 404/.test(e.message),
  );
  globalThis.fetch = async () => new Response('rate limit', { status: 429 });
  await assert.rejects(() => runInLang('en', () => openaiCompatible(cfg, 's', [])), (e) => e.code === undefined);

  // 2. Seed-only catalog: 404 retries once for the turn with fallback, labels response, NO rewrite, NO notice.
  const sentModels = [];
  let discoverCalls = 0;
  const seedCat = createCatalog([{
    ...gemini,
    discover: async () => { discoverCalls++; return []; },
  }], { context: () => { discoverCalls++; return { apiKey: 'k', baseUrl: PRESETS.gemini.baseUrl }; } });
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentModels.push(body.model);
    if (body.model === 'gemini-3.8-flash') return new Response('model not found', { status: 404 });
    return new Response(JSON.stringify({
      model: 'models/gemini-4-hydrogen',
      choices: [{ message: { content: 'Go to Westfall.' } }],
    }), { status: 200 });
  };
  const seedRes = await ask(cfg, 'sys', [{ role: 'user', content: 'hi' }], {}, { modelCatalog: seedCat });
  assert.deepEqual(sentModels, ['gemini-3.8-flash', 'gemini-4-hydrogen']);
  assert.equal(seedRes.model, 'Gemini 4 Hydrogen');
  assert.equal(discoverCalls, 0, 'turn path must never discover');
  assert.equal(loadConfig().models.gemini, 'gemini-3.8-flash', 'seed-only must not rewrite stored choice');
  assert.equal((await controller.status()).ai.modelNotice, null);

  // 3. Live catalog where rejected id IS still listed: one-turn fallback only, NO rewrite, NO notice.
  sentModels.length = 0;
  const liveCat = createCatalog([gemini]);
  liveCat.observe('gemini', {
    models: [
      { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
    ],
  });
  const listedRes = await ask(cfg, 'sys', [{ role: 'user', content: 'hi' }], {}, { modelCatalog: liveCat });
  assert.deepEqual(sentModels, ['gemini-3.8-flash', 'gemini-4-hydrogen']);
  assert.equal(listedRes.model, 'Gemini 4 Hydrogen');
  assert.equal(loadConfig().models.gemini, 'gemini-3.8-flash', 'listed model must not rewrite stored choice');
  assert.equal((await controller.status()).ai.modelNotice, null);

  // 4. Live catalog proving unlisted model gone on 404: retries once, rewrites config, emits Model Notice.
  sentModels.length = 0;
  controller.setAI({ preset: 'gemini', model: 'gemini-custom-old' });
  const customCfg = applyPreset({ ...loadConfig(), preset: 'gemini', timeoutMs: 5000, busyRetryMs: [1] });
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentModels.push(body.model);
    if (body.model === 'gemini-custom-old') return new Response('models/gemini-custom-old not found', { status: 404 });
    return new Response(JSON.stringify({
      model: 'gemini-4-hydrogen',
      choices: [{ message: { content: 'Repaired.' } }],
    }), { status: 200 });
  };
  await ask(customCfg, 'sys', [{ role: 'user', content: 'hi' }], {}, { modelCatalog: liveCat });
  assert.deepEqual(sentModels, ['gemini-custom-old', 'gemini-4-hydrogen']);
  assert.equal(loadConfig().models.gemini, 'gemini-4-hydrogen');
  assert.match((await controller.status()).ai.modelNotice.text, /gemini-custom-old isn't available any more, now using Gemini 4 Hydrogen\./);

  // 5. Transient 429 never retries or emits a second notice.
  controller.dismissModelNotice();
  sentModels.length = 0;
  globalThis.fetch = async (_url, init) => {
    sentModels.push(JSON.parse(init.body).model);
    return new Response('rate limit', { status: 429 });
  };
  await assert.rejects(() => runInLang('en', () => ask(applyPreset(loadConfig()), 'sys', [])), { message: t('apiRateLimit') });
  assert.deepEqual(sentModels, ['gemini-4-hydrogen']);
  assert.equal((await controller.status()).ai.modelNotice, null);

  // 6. Direct withModelRepair live proof for a retired seed model rewrites and notifies.
  controller.setAI({ preset: 'gemini', model: 'gemini-3.8-flash' });
  const liveOnlyHydrogen = createCatalog([gemini]);
  liveOnlyHydrogen.observe('gemini', {
    models: [{ name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] }],
  });
  await withModelRepair({
    preset: 'gemini',
    chosen: 'gemini-3.8-flash',
    catalog: liveOnlyHydrogen,
    isRejected: (e) => e?.code === 'modelGone',
    run: async (m) => ({ text: 'ok', model: m }),
  });
  assert.equal(loadConfig().models.gemini, 'gemini-4-hydrogen');
  assert.equal((await controller.status()).ai.modelNotice.text, 'Gemini 3.8 Flash was retired, now using Gemini 4 Hydrogen.');
});

test('controller & server POST /api/models/refresh: missing key, saved key, and transient unsaved key (never persisted or logged)', async (t) => {
  const dir = makeTempEnv(t, 'faic-gem-srv-');
  const realFetch = globalThis.fetch;
  const logs = [];
  const fetchCalls = [];
  const serverCatalog = createCatalog([gemini]);
  const controller = createController({ log: (m) => logs.push(m), findWowDirs: () => [] });
  serverCatalog.configure({ context: (p, o) => controller.modelDiscoveryContext(p, o) });
  const server = createServer(controller, { log: (m) => logs.push(m), catalog: serverCatalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    globalThis.fetch = realFetch;
    controller.stop();
    server.close();
  });

  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(base)) return realFetch(url, init);
    fetchCalls.push({ url: String(url), headers: init?.headers || {} });
    return new Response(JSON.stringify({
      models: [{ name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] }],
    }), { status: 200 });
  };

  const refreshPost = (body) => realFetch(`${base}/api/models/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forever-ai-companion': '1' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

  // 1. Missing key -> null context, unavailable, zero external fetch calls.
  assert.equal(controller.modelDiscoveryContext('gemini'), null);
  const miss = await refreshPost({ preset: 'gemini' });
  assert.equal(miss.refreshed, false);
  assert.equal(miss.source, 'seed');
  assert.equal(miss.error, 'unavailable');
  assert.equal(fetchCalls.length, 0);

  // 2. Transient unsaved key -> discovers live models, NOT persisted, NOT logged, does NOT mutate context.
  const transientKey = 'AIza-TRANSIENT-UNSAVED-777';
  const trans = await refreshPost({ preset: 'gemini', apiKey: transientKey });
  assert.equal(trans.refreshed, true);
  assert.equal(trans.source, 'live');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].headers['x-goog-api-key'], transientKey);
  assert.equal(fetchCalls[0].url.includes(transientKey), false);
  assert.equal(controller.modelDiscoveryContext('gemini'), null, 'transient key must not leak into saved context');
  const cfgPath = path.join(dir, 'config.json');
  assert.equal(fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8').includes(transientKey) : false, false);
  assert.equal(logs.join('\n').includes(transientKey), false, 'transient key must never be logged');

  // 3. Transient apiKey for non-gemini preset is ignored.
  const ignored = await refreshPost({ preset: 'ollama', apiKey: transientKey });
  assert.equal(ignored.error, 'unsupported');
  assert.equal(fetchCalls.length, 1);

  // 4. Saved key -> modelDiscoveryContext returns it and refresh succeeds without body.apiKey.
  const savedKey = 'AIza-SAVED-KEY-888';
  controller.setAI({ preset: 'gemini', apiKey: savedKey });
  assert.deepEqual(controller.modelDiscoveryContext('gemini'), { apiKey: savedKey, baseUrl: PRESETS.gemini.baseUrl });
  const savedRes = await refreshPost({ preset: 'gemini' });
  assert.equal(savedRes.refreshed, true);
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].headers['x-goog-api-key'], savedKey);
  assert.equal(fetchCalls[1].url.includes(savedKey), false);
  assert.equal(logs.join('\n').includes(savedKey), false);
});

test('ui.html discovers gemini via status.ai capabilities and gates gemini auto-discovery on saved key', async () => {
  const html = fs.readFileSync(new URL('../src/app/ui.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    className: '',
    style: {},
    value: '',
    setAttribute() {},
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => makeEl(),
    classList: { toggle() {}, add() {}, remove() {} },
  });
  const byId = new Map();
  const refreshCalls = [];
  let mockStatus = {
    version: '2.1.0',
    platform: 'win32',
    lang: 'en',
    tray: true,
    autostart: false,
    closeAction: 'ask',
    wow: { valid: true, dir: 'C:\\WoW', addonInstalled: true, addonVersion: '2.1.0' },
    ai: {
      preset: 'gemini',
      provider: 'openai',
      keys: {},
      models: {},
      defaults: { gemini: 'gemini-4-hydrogen' },
      modelLists: { gemini: gemini.seed },
      catalogPresets: ['claude-code', 'antigravity', 'gemini'],
      searchPresets: ['claude-code', 'claude', 'codex', 'antigravity'],
      effortLevels: ['low', 'medium', 'high'],
    },
    running: true,
    events: [],
  };
  const navSteps = makeEl();
  const ctx = {
    document: {
      documentElement: { lang: 'en' },
      getElementById: (id) => { if (!byId.has(id)) byId.set(id, makeEl()); return byId.get(id); },
      querySelector: (sel) => (sel === 'nav.steps' ? navSteps : null),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { addEventListener() {}, location: { search: '' } },
    navigator: { language: 'en-US', platform: 'Win32' },
    fetch: async (url, init) => {
      if (String(url).startsWith('/api/models?')) {
        return { ok: true, json: async () => ({ source: 'seed', models: gemini.seed, fetchedAt: null }) };
      }
      if (String(url) === '/api/models/refresh') {
        refreshCalls.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ source: 'live', refreshed: true, models: gemini.seed }) };
      }
      if (String(url).startsWith('/api/status')) {
        return { ok: true, json: async () => mockStatus };
      }
      return { ok: true, json: async () => ({ supported: false, active: false }) };
    },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    console,
  };
  vm.runInNewContext(script, ctx);

  // Before the first /api/status response arrives, capability helpers degrade safely to empty arrays.
  assert.deepEqual([...vm.runInNewContext('catalogPresets()', ctx)], []);
  assert.deepEqual([...vm.runInNewContext('searchPresets()', ctx)], []);
  assert.deepEqual([...vm.runInNewContext('effortLevels()', ctx)], []);

  // With status.ai populated, gemini is discovered from backend status rather than a hardcoded array.
  vm.runInNewContext("status = " + JSON.stringify(mockStatus) + "; aiChoice = 'gemini';", ctx);
  assert.equal(vm.runInNewContext("catalogPresets().includes('gemini')", ctx), true);
  // Partial status payload omitting catalogPresets falls back to Object.keys(status.ai.modelLists).
  const partialStatus = { ...mockStatus, ai: { ...mockStatus.ai } };
  delete partialStatus.ai.catalogPresets;
  vm.runInNewContext("status = " + JSON.stringify(partialStatus) + ";", ctx);
  assert.equal(vm.runInNewContext("catalogPresets().includes('gemini')", ctx), true);
  vm.runInNewContext("status = " + JSON.stringify(mockStatus) + ";", ctx);

  // Missing saved key: must not call /api/models/refresh or burn DISCOVERY_TRIED.gemini.
  await vm.runInNewContext("syncModels('gemini')", ctx);
  assert.equal(refreshCalls.length, 0);
  assert.equal(vm.runInNewContext('Boolean(DISCOVERY_TRIED.gemini)', ctx), false);

  // Saved key present: auto-discovers once and records DISCOVERY_TRIED.gemini.
  mockStatus = { ...mockStatus, ai: { ...mockStatus.ai, keys: { gemini: '••••1234' } } };
  vm.runInNewContext("status = " + JSON.stringify(mockStatus) + ";", ctx);
  await vm.runInNewContext("syncModels('gemini')", ctx);
  assert.deepEqual(refreshCalls, [{ preset: 'gemini' }]);
  assert.equal(vm.runInNewContext('Boolean(DISCOVERY_TRIED.gemini)', ctx), true);

  // modelRowsHtml must escape remote API id, label, and description against HTML injection.
  const escaped = vm.runInNewContext(
    "modelRowsHtml([['bad\"id', '<img src=x onerror=alert(1)>', 'desc <b>x</b>', false, false]], 'other')",
    ctx,
  );
  assert.equal(escaped.includes('<img'), false);
  assert.equal(escaped.includes('<b>'), false);
  assert.equal(escaped.includes('&lt;img'), true);
  assert.equal(escaped.includes('bad&quot;id'), true);
});

test('catalog refresh(): newer contextOverride result is not overwritten by slower stale refresh', async () => {
  let resolveOld;
  const oldStarted = new Promise((r) => { resolveOld = r; });
  let releaseOld;
  const oldGate = new Promise((r) => { releaseOld = r; });
  let n = 0;
  const cat = createCatalog([gemini], {
    context: () => ({
      apiKey: 'old-key',
      baseUrl: PRESETS.gemini.baseUrl,
      fetchImpl: async () => {
        n++;
        resolveOld();
        await oldGate;
        return new Response(JSON.stringify({
          models: [{ name: 'models/gemini-4-stale', displayName: 'Stale', supportedGenerationMethods: ['generateContent'] }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    }),
  });
  const oldRun = cat.refresh('gemini');
  await oldStarted;
  const newRun = await cat.refresh('gemini', {
    contextOverride: {
      apiKey: 'new-key',
      baseUrl: PRESETS.gemini.baseUrl,
      fetchImpl: async () => new Response(JSON.stringify({
        models: [{ name: 'models/gemini-4-fresh', displayName: 'Fresh', supportedGenerationMethods: ['generateContent'] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  });
  assert.equal(newRun.refreshed, true);
  releaseOld();
  const oldRes = await oldRun;
  assert.equal(oldRes.refreshed, false);
  assert.equal(oldRes.error, 'stale');
  assert.deepEqual(cat.list('gemini').models.map((m) => m.id), ['gemini-4-fresh']);
});
