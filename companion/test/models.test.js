// Model Catalog (#69): the claude-code ModelSource normalizes the real
// `session/new` configOptions captured from claude-agent-acp 0.117.1, the
// catalog serves them as live (or the seed when nothing was observed), and the
// app window reads them from GET /api/models.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCatalog } from '../src/models/catalog.js';
import claudeCode from '../src/models/sources/claude-code.js';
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

test('GET /api/models serves the catalog', async (t) => {
  const catalog = createCatalog();
  const controller = createController({ log: () => {} });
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
