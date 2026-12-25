// Tests for issue #121 companion app UI & controller seam (specs #105, #106):
// closed Field Notes tips line under the effort note, Model/Effort dropdowns,
// default/(default)/Automatic handling, hiding Effort on no-level models,
// provider level description display, per-provider memory without overwriting
// `efforts`, and Codex / API-key exclusion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { uiHtml } from '../src/assets.js';
import { env, readUserConfig } from '../src/config.js';
import { createController } from '../src/app/controller.js';

function withTempDataDir(t, config = {}) {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-fn-tips-ui-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function bootUi({ statusPayload } = {}) {
  const html = uiHtml();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const byId = new Map();
  const apiCalls = [];

  const makeEl = (id = '') => ({
    id,
    _html: '',
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    open: false,
    disabled: false,
    className: '',
    style: {},
    dataset: {},
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener() {},
    scrollTo() {},
    scrollIntoView() {},
    focus() {},
    closest() { return makeEl(); },
    querySelectorAll: () => [],
    querySelector: () => null,
    classList: { toggle() {}, add() {}, remove() {} },
  });
  const getEl = (id) => {
    if (!byId.has(id)) byId.set(id, makeEl(id));
    return byId.get(id);
  };

  let checkedModel = null;
  let checkedEffort = null;
  const navSteps = makeEl('nav.steps');

  const document = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: getEl,
    querySelector(sel) {
      if (sel === 'nav.steps') return navSteps;
      if (sel === 'input[name=model]:checked') return checkedModel ? { value: checkedModel } : null;
      if (sel === 'input[name=effort]:checked') return checkedEffort ? { value: checkedEffort } : null;
      if (sel === '.models') return getEl('__models');
      if (sel === '.models.efforts') return getEl('__efforts');
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement: () => makeEl(),
  };

  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('/api/status')) return { ok: true, json: async () => statusPayload };
    if (u.startsWith('/api/')) {
      const route = u.slice('/api/'.length).split('?')[0];
      const body = init.body ? JSON.parse(init.body) : undefined;
      apiCalls.push({ route, body });
      if (route === 'voice-status') return { ok: true, json: async () => ({ supported: false, active: false }) };
      if (route === 'test-ai') return { ok: true, json: async () => ({ text: 'ok', model: 'Test', seconds: '0.5' }) };
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({}) };
  };

  const ctx = {
    document,
    window: { addEventListener() {}, location: { search: '' } },
    navigator: { language: 'en-US', platform: 'Win32' },
    fetch,
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    console,
  };
  vm.runInNewContext(script, ctx);
  vm.runInNewContext(`status = ${JSON.stringify(statusPayload)}; buildData();`, ctx);

  return {
    ctx,
    byId,
    apiCalls,
    eval: (code) => vm.runInNewContext(code, ctx),
    setChecked({ model, effort }) {
      if (model !== undefined) checkedModel = model;
      if (effort !== undefined) checkedEffort = effort;
    },
  };
}

function makeStatus(overrides = {}) {
  const base = {
    version: '2.3.0',
    platform: 'win32',
    lang: 'en',
    tray: true,
    autostart: false,
    closeAction: 'ask',
    running: true,
    events: [],
    wow: { valid: true, dir: 'C:\\WoW', addonInstalled: true, addonVersion: '2.3.0' },
    ai: {
      preset: 'claude-code',
      provider: 'claude-code',
      keys: { claude: '••••1234' },
      models: { 'claude-code': 'sonnet', antigravity: 'gemini-4-neon', codex: 'default' },
      defaults: { 'claude-code': 'sonnet', antigravity: 'default', codex: 'default', claude: 'claude-opus-5-5' },
      fieldNotesTips: {
        'claude-code': { model: null, effort: null },
        antigravity: { model: null, effort: null },
      },
      modelLists: {
        'claude-code': [
          {
            id: 'sonnet',
            label: 'Sonnet 4.6',
            alias: true,
            effortLevels: [
              { id: 'low', name: 'Low', description: 'Fastest responses with light reasoning.' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High', description: 'Deeper analysis for harder questions.' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'opus',
            label: 'Opus 4.7',
            alias: true,
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Xhigh' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'xhigh',
          },
          {
            id: 'claude-haiku-4-5',
            label: 'Haiku 4.5',
            effortLevels: [],
          },
          {
            id: 'claude-auto-def',
            label: 'Mystery Claude',
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
        ],
        antigravity: [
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
          {
            id: 'gemini-4-neon',
            label: 'Gemini Neon',
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Extra' },
            ],
            defaultEffort: 'high',
          },
          {
            id: 'gemini-4-helium',
            label: 'Gemini Helium',
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'gemini-pro-orchestrator',
            label: 'Orchestrator (Neon)',
            effortLevels: [],
          },
        ],
      },
      catalogPresets: ['claude-code', 'antigravity', 'gemini'],
      searchPresets: ['claude-code', 'antigravity', 'codex', 'claude'],
      inGameEffortPresets: ['claude-code', 'antigravity'],
      effortLevels: ['low', 'medium', 'high'],
      efforts: { 'claude-code': 'low', antigravity: 'low', codex: 'low', claude: 'low' },
      effortDefaults: { 'claude-code': 'low', antigravity: 'low', codex: 'low', claude: 'low', gemini: 'low', chatgpt: 'low', grok: 'low' },
      webSearch: true,
      issue: null,
    },
  };
  return { ...base, ...overrides, ai: { ...base.ai, ...(overrides.ai || {}) } };
}

test('controller exposes fieldNotesTips in status and saves per provider without overwriting efforts', async (t) => {
  withTempDataDir(t, {
    preset: 'claude-code',
    efforts: { 'claude-code': 'medium', antigravity: 'high', codex: 'low' },
  });
  const controller = createController({ findWowDirs: () => [] });
  t.after(() => controller.stop());

  const initial = await controller.status();
  assert.deepEqual(initial.ai.fieldNotesTips, {
    'claude-code': { model: null, effort: null },
    antigravity: { model: null, effort: null },
  });

  // Save Claude tips setting separately from Antigravity.
  controller.setAI({
    preset: 'claude-code',
    model: 'opus',
    fieldNotesTips: { model: 'sonnet', effort: 'low' },
  });
  controller.setAI({
    preset: 'antigravity',
    model: 'gemini-4-neon',
    fieldNotesTips: { model: 'gemini-4-helium', effort: 'medium' },
  });

  const saved = readUserConfig();
  assert.deepEqual(saved.fieldNotesTips, {
    'claude-code': { model: 'sonnet', effort: 'low' },
    antigravity: { model: 'gemini-4-helium', effort: 'medium' },
  });
  assert.deepEqual(saved.efforts, { 'claude-code': 'medium', antigravity: 'high', codex: 'low' }, 'efforts untouched');

  // Returning to Same as chat + default saves nulls cleanly.
  controller.setAI({
    preset: 'claude-code',
    model: 'opus',
    fieldNotesTips: { model: '', effort: '' },
  });
  assert.deepEqual((await controller.status()).ai.fieldNotesTips['claude-code'], { model: null, effort: null });
  assert.deepEqual((await controller.status()).ai.fieldNotesTips.antigravity, { model: 'gemini-4-helium', effort: 'medium' });

  // Codex ignores fieldNotesTips.
  controller.setAI({
    preset: 'codex',
    model: 'default',
    effort: 'high',
    fieldNotesTips: { model: 'gpt-6-luna', effort: 'low' },
  });
  assert.equal(readUserConfig().fieldNotesTips.codex, undefined);
});

test('ui.html renders closed Field Notes tips line under the note with exact copy, only for Claude subscription and Antigravity', () => {
  const ui = bootUi({ statusPayload: makeStatus() });

  // Closed by default on Claude subscription: "Field Notes tips · Same as chat · Medium".
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'sonnet';`);
  const clHtml = ui.eval(`VIEWS.ai().html`);
  assert.match(clHtml, /<details[^>]*id="field-notes-tips"[^>]*>/);
  assert.doesNotMatch(clHtml, /<details[^>]*id="field-notes-tips"[^>]*\bopen\b/, 'starts closed');
  assert.match(clHtml, /Field Notes tips\s*<i>· Same as chat · Medium<\/i>/);
  assert.match(clHtml, /Picks the AI for automatic tips, if you turned them on in the game\./);
  assert.match(clHtml, /Higher levels take longer and use more of your AI subscription\./);
  assert.match(clHtml, /<option value="" selected>Same as chat<\/option>/);
  assert.match(clHtml, /<option value="medium" selected>Medium \(default\)<\/option>/);

  // Never shown for Codex or API-key providers.
  for (const preset of ['codex', 'claude']) {
    ui.eval(`aiChoice = ${JSON.stringify(preset)}; aiModel = null;`);
    const html = ui.eval(`VIEWS.ai().html`);
    assert.doesNotMatch(html, /Field Notes tips/, `${preset} must not show Field Notes tips setting`);
  }
});

test('ui.html tips setting follows model default when untouched, shows Automatic when unknown, hides Effort on no-level models, and shows provider descriptions', () => {
  const ui = bootUi({ statusPayload: makeStatus() });
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'sonnet';`);

  // 1. Untouched effort follows chat model default when chat model changes (Sonnet Medium -> Opus Xhigh).
  ui.eval(`selectProviderModel('opus');`);
  let tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.match(tipHtml, /Field Notes tips\s*<i>· Same as chat · Xhigh<\/i>/);
  assert.match(tipHtml, /<option value="xhigh" selected>Xhigh \(default\)<\/option>/);

  // 2. Picking a model with unknown default shows Automatic in summary and dropdown.
  ui.eval(`selectTipModel('claude-auto-def');`);
  tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.match(tipHtml, /Field Notes tips\s*<i>· Mystery Claude · Automatic<\/i>/);
  assert.match(tipHtml, /<option value="" selected>Automatic<\/option>/);

  // 3. Picking a model with no effort levels hides Effort dropdown and shows exact text.
  ui.eval(`selectTipModel('claude-haiku-4-5');`);
  tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.match(tipHtml, /Field Notes tips\s*<i>· Haiku 4\.5<\/i>/);
  assert.doesNotMatch(tipHtml, /id="tip-effort"/);
  assert.match(tipHtml, /This model has no effort levels\./);

  // 4. Picking a level that the provider gave a description for shows it; level without description shows none.
  ui.eval(`selectTipModel('sonnet'); selectTipEffort('low');`);
  tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.match(tipHtml, /Field Notes tips\s*<i>· Sonnet 4\.6 · Low<\/i>/);
  assert.match(tipHtml, /Fastest responses with light reasoning\./);

  ui.eval(`selectTipEffort('max');`);
  tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.doesNotMatch(tipHtml, /class="tip-level-desc"/, 'no description when provider sent none');

  // 5. Switching to a model that lacks the picked level resets effort to the new model's default.
  ui.eval(`selectTipModel('opus'); selectTipEffort('xhigh');`);
  // Switch to Sonnet (lacks xhigh) -> resets to Sonnet's default (Medium).
  ui.eval(`selectTipModel('sonnet');`);
  tipHtml = ui.byId.get('field-notes-tips-slot').innerHTML;
  assert.match(tipHtml, /Field Notes tips\s*<i>· Sonnet 4\.6 · Medium<\/i>/);
  assert.match(tipHtml, /<option value="medium" selected>Medium \(default\)<\/option>/);
});

test('ui.html saveAndTest sends fieldNotesTips for subscription providers without overwriting efforts, remembered separately per provider', async () => {
  const ui = bootUi({ statusPayload: makeStatus() });

  ui.eval(`
    aiChoice = 'claude-code';
    selectProviderModel('opus');
    selectTipModel('sonnet');
    selectTipEffort('low');
    switchAiProvider('antigravity');
    selectTipModel('gemini-4-helium');
    selectTipEffort('high');
    switchAiProvider('claude-code');
  `);

  // Claude draft remembered separately from Antigravity.
  assert.match(ui.eval(`VIEWS.ai().html`), /Field Notes tips\s*<i>· Sonnet 4\.6 · Low<\/i>/);

  ui.setChecked({ model: 'opus' });
  await ui.eval(`saveAndTest()`);
  const claudeSave = ui.apiCalls.find((c) => c.route === 'set-ai');
  assert.equal(claudeSave.body.preset, 'claude-code');
  assert.equal('effort' in claudeSave.body, false);
  assert.deepEqual(claudeSave.body.fieldNotesTips, { model: 'sonnet', effort: 'low' });

  // Switch back to Antigravity and save its separate tip choice.
  ui.apiCalls.length = 0;
  ui.eval(`switchAiProvider('antigravity');`);
  assert.match(ui.eval(`VIEWS.ai().html`), /Field Notes tips\s*<i>· Gemini Helium · High<\/i>/);
  ui.setChecked({ model: 'gemini-4-neon' });
  await ui.eval(`saveAndTest()`);
  const agySave = ui.apiCalls.find((c) => c.route === 'set-ai');
  assert.equal(agySave.body.preset, 'antigravity');
  assert.equal('effort' in agySave.body, false);
  assert.deepEqual(agySave.body.fieldNotesTips, { model: 'gemini-4-helium', effort: 'high' });
});
