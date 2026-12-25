// Model Catalog (#69): the claude-code ModelSource normalizes the real
// `session/new` configOptions captured from claude-agent-acp 0.117.1, the
// catalog serves them as live (or the seed when nothing was observed), and the
// app window reads them from GET /api/models.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '../src/config.js';
import { createCatalog } from '../src/models/catalog.js';
import claudeCode from '../src/models/sources/claude-code.js';
import antigravity from '../src/models/sources/antigravity.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/claude-session-new.json', import.meta.url), 'utf8'));

test('claude-code normalize() turns the real model option into ModelEntry[]', () => {
  const models = claudeCode.normalize(fixture.configOptions);
  assert.equal(models.length, 14);
  // Aliases and the plan default come first, concrete versioned ids after.
  assert.deepEqual(models.map((m) => m.id).slice(0, 5), ['default', 'opus', 'fable', 'sonnet', 'haiku']);
  assert.deepEqual(models.filter((m) => m.alias).map((m) => m.id), ['default', 'opus', 'fable', 'sonnet', 'haiku']);
  assert.equal(models.findIndex((m) => !m.alias), 5);
  assert.deepEqual(models.filter((m) => m.isDefault).map((m) => m.id), ['default']);
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId.opus.label, 'Opus 5.5');
  assert.equal(byId.opus.tier, 'smartest');
  assert.equal(byId.haiku.tier, 'fastest');
  assert.equal(byId.sonnet.tier, 'balanced');
  assert.equal(byId.default.tier, undefined);
  assert.equal(byId['claude-haiku-4-5-20251001'].alias, undefined);
  assert.equal(byId['claude-haiku-4-5-20251001'].tier, 'fastest');
  assert.equal(byId['claude-opus-4-8'].label, 'Opus 4.8');
  assert.equal(byId.sonnet.description, 'Most efficient for simpler tasks');
});

test('claude-code normalize() reads the v1 `id` key, grouped options, and ignores junk', () => {
  const v1 = [{ id: 'model', category: 'model', type: 'select', currentValue: 'a',
    options: [{ group: 'g', options: [{ value: 'a', name: 'A' }] }, { value: '', name: 'x' }] }];
  assert.deepEqual(claudeCode.normalize(v1).map((m) => m.id), ['a']);
  assert.deepEqual(claudeCode.normalize(null), []);
  assert.deepEqual(claudeCode.normalize([{ category: 'mode', options: [] }]), []);
});

test('catalog: seed until a live catalog is observed, then live', () => {
  const catalog = createCatalog();
  const seed = catalog.list('claude-code');
  assert.equal(seed.source, 'seed');
  assert.equal(seed.fetchedAt, null);
  assert.deepEqual(seed.models.map((m) => m.id), ['sonnet', 'opus', 'haiku', 'default']);

  catalog.observe('claude-code', fixture.configOptions);
  const live = catalog.list('claude-code');
  assert.equal(live.source, 'live');
  assert.equal(live.models.length, 14);
  assert.equal(typeof live.fetchedAt, 'number');
});

test('catalog: an empty or unparseable observation keeps the previous list', () => {
  const catalog = createCatalog();
  catalog.observe('claude-code', fixture.configOptions);
  catalog.observe('claude-code', null);
  catalog.observe('claude-code', []);
  assert.equal(catalog.list('claude-code').models.length, 14);
});

test('catalog: unknown preset is a seed-safe empty list, observe ignores it', () => {
  const catalog = createCatalog();
  catalog.observe('nope', fixture.configOptions);
  assert.deepEqual(catalog.list('nope'), { models: [], source: 'seed', fetchedAt: null });
});

function withTempDataDir(t) {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-models-ctrl-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('GET /api/models serves the catalog', async (t) => {
  withTempDataDir(t);
  const catalog = createCatalog();
  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  const server = createServer(controller, { log: () => {}, catalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { controller.stop(); server.close(); });
  const get = (q) => fetch(`http://127.0.0.1:${server.address().port}/api/models${q}`);

  let res = await get('?preset=claude-code');
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.source, 'seed');
  assert.equal(body.models.length, 4);

  catalog.observe('claude-code', fixture.configOptions);
  body = await (await get('?preset=claude-code')).json();
  assert.equal(body.source, 'live');
  assert.equal(body.models.length, 14);

  res = await get('?preset=unknown');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { models: [], source: 'seed', fetchedAt: null });
  res = await get('');
  assert.deepEqual(await res.json(), { models: [], source: 'seed', fetchedAt: null });
});

test('claude-code alias contract: no `claude-` prefix is an alias, versioned ids are not (retired-model repair relies on it)', () => {
  const models = claudeCode.normalize(fixture.configOptions);
  assert.deepEqual(models.filter((m) => m.alias).map((m) => m.id), ['default', 'opus', 'fable', 'sonnet', 'haiku']);
  assert.deepEqual(models.filter((m) => !m.alias).map((m) => m.id), [
    'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5',
    'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
  ]);
});

// --- Antigravity (#70): real `session/new` captured from `agy acp` 1.6.1 ---------------------
const agyFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));

test('antigravity normalize() collapses effort-suffixed slugs onto base models', () => {
  const models = antigravity.normalize(agyFixture.configOptions, agyFixture.models);
  assert.deepEqual(models.map((m) => m.id), [
    'default', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5', 'claude-sonnet-5-5',
  ]);
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId['gemini-4-neon'].label, 'Gemini Neon');
  assert.deepEqual(byId['gemini-4-neon'].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(byId['gemini-4-carbon'].efforts, ['low', 'medium', 'high']);
  assert.deepEqual(byId['claude-sonnet-5-5'].efforts, ['low', 'medium', 'high']);
  assert.equal(byId['gemini-pro-orchestrator'].efforts, undefined);
  assert.equal(byId['gemini-pro-orchestrator-neon'].efforts, undefined);
  assert.deepEqual(models.filter((m) => m.isDefault).map((m) => m.id), ['gemini-4-neon']);
  assert.equal(byId.default.alias, true);
  assert.ok(models.every((m) => !/-(low|medium|high|xhigh)$/.test(m.id)));
});

test('antigravity normalize() works from `models.availableModels` alone and ignores junk', () => {
  const models = antigravity.normalize(null, agyFixture.models);
  assert.deepEqual(models.map((m) => m.id).slice(0, 3), ['default', 'gemini-4-neon', 'gemini-4-carbon']);
  const neon = models.find((m) => m.id === 'gemini-4-neon');
  assert.equal(neon.label, 'Gemini Neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.isDefault, true);
  assert.deepEqual(antigravity.normalize(null), []);
  assert.deepEqual(antigravity.normalize([{ category: 'mode', options: [] }], {}), []);
});

test('antigravity tier heuristic lives in the adapter: flash is fastest', () => {
  const opts = [{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-9-flash',
    options: [{ value: 'gemini-9-flash', name: 'Gemini 9 Flash' }, { value: 'gemini-9-pro', name: 'Gemini 9 Pro' }] }];
  const byId = Object.fromEntries(antigravity.normalize(opts).map((m) => [m.id, m]));
  assert.equal(byId['gemini-9-flash'].tier, 'fastest');
  assert.equal(byId['gemini-9-pro'].tier, undefined);
});

test('catalog: antigravity seed until observed, then live (and GET /api/models serves it)', async (t) => {
  const catalog = createCatalog();
  const seed = catalog.list('antigravity');
  assert.equal(seed.source, 'seed');
  assert.deepEqual(seed.models.map((m) => m.id), [
    'default', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.8-flash']);
  assert.deepEqual(seed.models.find((m) => m.id === 'gemini-3.8-flash').efforts, ['low', 'medium', 'high']);

  withTempDataDir(t);
  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  const server = createServer(controller, { log: () => {}, catalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { controller.stop(); server.close(); });
  const get = () => fetch(`http://127.0.0.1:${server.address().port}/api/models?preset=antigravity`).then((r) => r.json());
  assert.equal((await get()).source, 'seed');
  catalog.observe('antigravity', agyFixture.configOptions, agyFixture.models);
  const live = await get();
  assert.equal(live.source, 'live');
  assert.equal(live.models.length, 9);
  const neon = live.models.find((m) => m.id === 'gemini-4-neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.isDefault, true);
  assert.equal(live.models.find((m) => m.id === 'gemini-pro-orchestrator').efforts, undefined);
  assert.equal(typeof live.fetchedAt, 'number');
  catalog.observe('antigravity', null, null);
  assert.equal(catalog.list('antigravity').models.length, 9);
});
