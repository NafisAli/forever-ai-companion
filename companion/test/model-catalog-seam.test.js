// The Model Catalog is the only home of model knowledge (#73): label(), the adapters' defaults,
// a third provider plugging in with one adapter, and no model-id literals outside models/sources/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCatalog } from '../src/models/catalog.js';
import { SOURCES } from '../src/models/sources/index.js';
import claudeCode from '../src/models/sources/claude-code.js';
import antigravity from '../src/models/sources/antigravity.js';
import { PRESETS, DEFAULTS } from '../src/config.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const claudeFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/claude-session-new.json', import.meta.url), 'utf8'));
const agyFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));

// A made-up provider: one adapter object. Registering it is the only wiring.
const fake = {
  preset: 'fake-ai',
  defaultChoice: 'zed-1',
  normalize: (raw) => (Array.isArray(raw?.names) ? raw.names.map((n) => ({ id: n.toLowerCase().replace(/ /g, '-'), label: n })) : []),
  seed: [{ id: 'zed-1', label: 'Zed One', tier: 'fastest' }, { id: 'default', label: "Your plan's default", alias: true }],
  fallbackLabel: (id) => (/^zed-\d+$/.test(id) ? `Zed ${id.slice(4)}` : null),
};

test('a third source plugs in with one adapter and one registry line: list, resolve, label, observe', () => {
  const catalog = createCatalog([...SOURCES, fake]);
  // seed
  assert.equal(catalog.list('fake-ai').source, 'seed');
  assert.deepEqual(catalog.list('fake-ai').models.map((m) => m.id), ['zed-1', 'default']);
  assert.equal(catalog.defaultChoice('fake-ai'), 'zed-1');
  assert.equal(catalog.label('fake-ai', 'zed-1'), 'Zed 1', 'the adapter naming rule comes before the seed label');
  assert.equal(catalog.label('fake-ai', 'zed-9'), 'Zed 9');
  assert.equal(catalog.label('fake-ai', 'other'), 'other');
  assert.equal(catalog.label('fake-ai', 'default'), null);
  assert.equal(catalog.resolve('fake-ai', 'zed-1').id, 'zed-1');
  // live: its own labels win, and a retired choice falls back to the plan default
  catalog.observe('fake-ai', { names: ['Zed Two', 'Zed Three'] });
  assert.equal(catalog.list('fake-ai').source, 'live');
  assert.equal(catalog.label('fake-ai', 'zed-two'), 'Zed Two');
  assert.equal(catalog.resolve('fake-ai', 'zed-two').id, 'zed-two');
  const gone = catalog.resolve('fake-ai', 'zed-1');
  assert.equal(gone.id, 'default');
  assert.equal(gone.substitutedFrom, 'zed-1');
  assert.equal(gone.reason, 'retired');
  assert.equal(catalog.isGone('fake-ai', 'zed-1'), true);
  // the real presets are untouched by the extra source
  assert.equal(catalog.list('claude-code').source, 'seed');
});

test('label(): the adapter naming rule keeps the old names with a live list present; the live label serves ids it cannot name', () => {
  const catalog = createCatalog();
  catalog.observe('antigravity', agyFixture.configOptions, agyFixture.models);
  assert.equal(catalog.label('antigravity', 'gemini-4-neon'), 'Gemini 4 Neon', 'not the provider\'s "Gemini Neon"');
  assert.equal(catalog.label('antigravity', 'gemini-4-neon-high'), 'Gemini 4 Neon');
  assert.equal(catalog.label('antigravity', 'gemini-pro-orchestrator'), 'Orchestrator');
  assert.equal(catalog.label('antigravity', 'gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)');
  assert.equal(catalog.label('antigravity', 'claude-opus-5-5-low'), 'Claude Opus 5.5');
  // The rule has no name for this one: the live entry's own label is used (with or without an effort suffix).
  assert.equal(catalog.label('antigravity', 'gemini-helium'), 'Gemini Helium');
  assert.equal(catalog.label('antigravity', 'gemini-helium-high'), 'Gemini Helium');
  assert.equal(catalog.label('antigravity', 'default'), null);
  assert.equal(catalog.label('antigravity', ''), null);
  catalog.observe('claude-code', claudeFixture.configOptions);
  assert.equal(catalog.label('claude-code', 'claude-opus-4-8'), 'Claude Opus 4.8', 'not the provider\'s "Opus 4.8"');
  assert.equal(catalog.label('claude-code', 'claude-haiku-4-5-20251001'), 'Claude Haiku 4.5');
  assert.equal(catalog.label('claude-code', 'fable'), 'Fable 5.2', 'an alias the rule does not know takes the live label');
});

test('label(): with no entry, the adapter naming rule gives the same names as before', () => {
  const catalog = createCatalog();
  const agy = (id) => catalog.label('antigravity', id);
  assert.equal(agy('gemini-4-hydrogen-low'), 'Gemini 4 Hydrogen');
  assert.equal(agy('gemini-3.8-flash-medium'), 'Gemini 3.8 Flash');
  assert.equal(agy('gemini-pro-orchestrator-g1-pro'), 'Orchestrator (Argon)');
  assert.equal(agy('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(agy('mystery-model'), 'mystery-model');
  const claude = (id) => catalog.label('claude-code', id);
  assert.equal(claude('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(claude('sonnet'), 'Claude Sonnet');
  assert.equal(claude('default'), null);
  assert.equal(claude('mystery'), 'mystery');
  assert.equal(catalog.label('no-such-preset', 'x'), 'x');
});

test('adapters own the fresh-install defaults and the alias-matching capability', () => {
  const catalog = createCatalog();
  assert.equal(catalog.defaultChoice('claude-code'), claudeCode.defaultChoice);
  assert.equal(catalog.defaultChoice('antigravity'), antigravity.defaultChoice);
  assert.equal(catalog.defaultChoice('echo'), null);
  assert.equal(PRESETS['claude-code'].model, claudeCode.defaultChoice);
  assert.equal(PRESETS.antigravity.model, antigravity.defaultChoice);
  assert.equal(DEFAULTS.claudeCode.model, claudeCode.defaultChoice);
  assert.equal(DEFAULTS.antigravity.model, antigravity.defaultChoice);
  assert.equal(catalog.matchesAlias('claude-code'), true);
  assert.equal(catalog.matchesAlias('antigravity'), false);
  assert.equal(catalog.matchesAlias('nope'), false);
});

// Model ids of the two catalog-backed presets (claude-code, antigravity) live in models/sources/ only.
test('no model-id literals of the claude-code or antigravity presets outside models/sources/', () => {
  const ids = new Set([...claudeCode.seed, ...antigravity.seed].map((m) => m.id).filter((id) => id !== 'default'));
  ids.add('gemini-pro-orchestrator');
  // Exempt regions: the Gemini API preset (an OpenAI-compatible preset, not catalog-backed) legitimately
  // uses Gemini ids (#52 out of scope). A region starts at a line matching `start` and runs to its closing
  // brace: the same line when it closes there (config.js PRESETS entry), else the next lone `},`
  // (the ui.html PROVIDERS block).
  // Known limits of this lint: it is line-based, and it only sees quoted ids ('x', "x" or `x`).
  const exempt = [/^\s*gemini: \{/];
  const sources = path.join(SRC, 'models', 'sources');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (full !== sources) walk(full); } else if (/\.(js|html)$/.test(e.name)) files.push(full);
    }
  };
  walk(SRC);
  const hits = [];
  for (const file of files) {
    let inRegion = false;
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (!inRegion && exempt.some((re) => re.test(line))) inRegion = !/\},?\s*$/.test(line);
      else if (inRegion) { inRegion = !/^\s*\},?\s*$/.test(line); return; }
      else { /* checked below */ }
      if (exempt.some((re) => re.test(line))) return;
      for (const id of ids) {
        const quoted = new RegExp(`['"\`]${id.replace(/\./g, '\\.')}(?:-(?:low|medium|high|xhigh|max))?['"\`]`);
        if (quoted.test(line)) hits.push(`${path.relative(SRC, file)}:${i + 1} ${id}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
