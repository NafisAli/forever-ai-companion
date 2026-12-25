// Tests for issue #120 (spec #105 / #106): replacing the companion app's
// effort chooser with a model-following note for Claude subscription and
// Antigravity, hiding effort on the dashboard summary line, preserving saved
// `efforts` in config.json, and keeping Codex + API-key providers unchanged.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-effort-note-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Lightweight DOM + fetch harness for running ui.html's inline script at the
// controller/UI seam without a real browser.
function bootUi({ statusPayload, onApi = null } = {}) {
  const html = uiHtml();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const byId = new Map();
  const apiCalls = [];

  const makeEl = (id = '') => {
    const el = {
      id,
      _html: '',
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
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
    };
    return el;
  };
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
    if (u.startsWith('/api/status')) {
      return { ok: true, json: async () => statusPayload };
    }
    if (u.startsWith('/api/')) {
      const route = u.slice('/api/'.length).split('?')[0];
      const body = init.body ? JSON.parse(init.body) : undefined;
      apiCalls.push({ route, body });
      if (onApi) {
        const res = await onApi(route, body);
        if (res !== undefined) return { ok: true, json: async () => res };
      }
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
      keys: { claude: '••••1234', gemini: '••••5678' },
      models: { 'claude-code': 'sonnet', antigravity: 'gemini-4-neon', codex: 'gpt-6-astra', claude: 'claude-sonnet-5-5' },
      defaults: { 'claude-code': 'sonnet', antigravity: 'default', codex: 'default', claude: 'claude-opus-5-5', gemini: 'gemini-4-hydrogen' },
      modelLists: {
        'claude-code': [
          {
            id: 'sonnet',
            label: 'Sonnet 4.6',
            alias: true,
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'claude-unknown-def',
            label: 'Mystery Claude',
            effortLevels: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
          {
            id: 'claude-haiku-4-5',
            label: 'Haiku 4.5',
            effortLevels: [],
          },
          {
            id: 'claude-unloaded',
            label: 'Unloaded Claude',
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
            id: 'gemini-pro-orchestrator',
            label: 'Orchestrator (Neon)',
            effortLevels: [],
          },
        ],
        gemini: [
          { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
        ],
      },
      catalogPresets: ['claude-code', 'antigravity', 'gemini'],
      searchPresets: ['claude-code', 'antigravity', 'codex', 'claude'],
      inGameEffortPresets: ['claude-code', 'antigravity'],
      effortLevels: ['low', 'medium', 'high'],
      efforts: { 'claude-code': 'high', antigravity: 'high', codex: 'high', claude: 'high', gemini: 'medium' },
      effortDefaults: { 'claude-code': 'low', antigravity: 'low', codex: 'low', claude: 'low', gemini: 'low', chatgpt: 'low', grok: 'low' },
      webSearch: true,
      issue: null,
    },
  };
  return { ...base, ...overrides, ai: { ...base.ai, ...(overrides.ai || {}) } };
}

test('controller.status() exposes inGameEffortPresets and setAI preserves saved efforts for Claude subscription and Antigravity', async (t) => {
  withTempDataDir(t, {
    preset: 'claude-code',
    efforts: { 'claude-code': 'medium', antigravity: 'high', codex: 'low', claude: 'low' },
  });
  const controller = createController({ findWowDirs: () => [] });
  t.after(() => controller.stop());

  const st = await controller.status();
  assert.deepEqual(st.ai.inGameEffortPresets, ['claude-code', 'antigravity']);

  // Saving Claude subscription or Antigravity never overwrites or deletes their saved efforts.
  controller.setAI({ preset: 'claude-code', model: 'opus', effort: 'high' });
  controller.setAI({ preset: 'antigravity', model: 'gemini-4-neon', effort: 'low' });
  assert.deepEqual(readUserConfig().efforts, {
    'claude-code': 'medium',
    antigravity: 'high',
    codex: 'low',
    claude: 'low',
  });

  // Codex and API-key providers keep saving effort as before.
  controller.setAI({ preset: 'codex', model: 'gpt-6-astra', effort: 'high' });
  controller.setAI({ preset: 'claude', apiKey: 'sk-ant-test', model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.deepEqual(readUserConfig().efforts, {
    'claude-code': 'medium',
    antigravity: 'high',
    codex: 'high',
    claude: 'medium',
  });
});

test('ui.html renders all four note states for Claude subscription and Antigravity, with no old effort chooser', () => {
  const ui = bootUi({ statusPayload: makeStatus() });

  // 1. Default known -> names the model's default level.
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'sonnet';`);
  const known = ui.eval(`VIEWS.ai().html`);
  assert.doesNotMatch(known, /name="effort"/, 'no old effort radio chooser for Claude subscription');
  assert.match(known, /Effort is set in the game/);
  assert.match(known, /New chats start at Medium, the default for this model\. Change it for any chat with the button next to Send\./);

  // 2. Default unknown -> says Automatic.
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'claude-unknown-def';`);
  const unknown = ui.eval(`VIEWS.ai().html`);
  assert.doesNotMatch(unknown, /name="effort"/);
  assert.match(unknown, /Effort is set in the game/);
  assert.match(unknown, /New chats start on Automatic\. Change it for any chat with the button next to Send\./);

  // 3. No effort levels -> explains there is no button in the game.
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'claude-haiku-4-5';`);
  const none = ui.eval(`VIEWS.ai().html`);
  assert.doesNotMatch(none, /name="effort"/);
  assert.match(none, /This model has no effort levels/);
  assert.match(none, /So there is no effort button in the game\./);

  // 4. Levels not loaded yet -> no note at all.
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'claude-unloaded';`);
  const unloaded = ui.eval(`VIEWS.ai().html`);
  assert.doesNotMatch(unloaded, /name="effort"/);
  assert.doesNotMatch(unloaded, /Effort is set in the game/);
  assert.doesNotMatch(unloaded, /This model has no effort levels/);

  // Antigravity behaves the same way (default known and no effort levels).
  ui.eval(`aiChoice = 'antigravity'; aiModel = 'gemini-4-neon';`);
  const agyKnown = ui.eval(`VIEWS.ai().html`);
  assert.doesNotMatch(agyKnown, /name="effort"/);
  assert.match(agyKnown, /New chats start at High, the default for this model\. Change it for any chat with the button next to Send\./);

  ui.eval(`aiChoice = 'antigravity'; aiModel = 'gemini-pro-orchestrator';`);
  const agyNone = ui.eval(`VIEWS.ai().html`);
  assert.match(agyNone, /This model has no effort levels/);
  assert.match(agyNone, /So there is no effort button in the game\./);
});

test('ui.html updates the note immediately on model selection and preserves Codex / API-key effort chooser', () => {
  const ui = bootUi({ statusPayload: makeStatus() });
  ui.eval(`aiChoice = 'claude-code'; aiModel = 'sonnet';`);

  // Simulated model switch helper updates the note slot immediately without re-rendering the whole page.
  ui.eval(`aiModel = 'claude-haiku-4-5'; updateEffortNoteSlot();`);
  assert.match(ui.byId.get('effort-note-slot').innerHTML, /This model has no effort levels/);

  ui.eval(`aiModel = 'sonnet'; updateEffortNoteSlot();`);
  assert.match(ui.byId.get('effort-note-slot').innerHTML, /New chats start at Medium/);

  // Codex and API-key providers keep today's effort chooser and show no in-game note.
  for (const preset of ['codex', 'claude', 'gemini']) {
    ui.eval(`aiChoice = ${JSON.stringify(preset)}; aiModel = null;`);
    const html = ui.eval(`VIEWS.ai().html`);
    assert.match(html, /name="effort"/, `${preset} keeps the effort radio chooser`);
    assert.doesNotMatch(html, /Effort is set in the game/, `${preset} shows no in-game effort note`);
  }
});

test('ui.html dashboard modelLabel omits effort for Claude subscription and Antigravity, keeps it for others', () => {
  const ui = bootUi({ statusPayload: makeStatus() });

  // Old saved efforts ('high') exist in status.ai.efforts, but must never appear for claude-code / antigravity.
  assert.equal(ui.eval(`modelLabel('claude-code')`), 'Sonnet 4.6');
  assert.equal(ui.eval(`modelLabel('antigravity')`), 'Gemini Neon');

  // Codex and API-key providers keep showing non-default effort on the dashboard.
  assert.equal(ui.eval(`modelLabel('codex')`), 'GPT-6 Astra · Deep');
  assert.equal(ui.eval(`modelLabel('claude')`), 'Claude Sonnet 5.5 · Deep');
  assert.equal(ui.eval(`modelLabel('gemini')`), 'Gemini 4 Hydrogen · Balanced');
});

test('ui.html saveAndTest omits effort for Claude subscription and Antigravity, sends it for Codex/API providers', async () => {
  const ui = bootUi({ statusPayload: makeStatus() });

  // Claude subscription: no effort field sent.
  ui.eval(`aiChoice = 'claude-code';`);
  ui.setChecked({ model: 'sonnet', effort: 'high' });
  await ui.eval(`saveAndTest()`);
  const claudeSave = ui.apiCalls.find((c) => c.route === 'set-ai');
  assert.equal(claudeSave.body.preset, 'claude-code');
  assert.equal(claudeSave.body.model, 'sonnet');
  assert.equal('effort' in claudeSave.body, false, 'claude-code must not send effort');

  // Antigravity: no effort field sent.
  ui.apiCalls.length = 0;
  ui.eval(`aiChoice = 'antigravity';`);
  ui.setChecked({ model: 'gemini-4-neon', effort: 'high' });
  await ui.eval(`saveAndTest()`);
  const agySave = ui.apiCalls.find((c) => c.route === 'set-ai');
  assert.equal(agySave.body.preset, 'antigravity');
  assert.equal(agySave.body.model, 'gemini-4-neon');
  assert.equal('effort' in agySave.body, false, 'antigravity must not send effort');

  // Codex: still sends effort.
  ui.apiCalls.length = 0;
  ui.eval(`aiChoice = 'codex';`);
  ui.setChecked({ model: 'gpt-6-astra', effort: 'high' });
  await ui.eval(`saveAndTest()`);
  const codexSave = ui.apiCalls.find((c) => c.route === 'set-ai');
  assert.equal(codexSave.body.preset, 'codex');
  assert.equal(codexSave.body.effort, 'high');
});

test('ui.html switching between providers remembers each provider draft choice and saves nothing until Save and test', () => {
  const ui = bootUi({ statusPayload: makeStatus() });
  ui.eval(`
    aiChoice = 'claude-code';
    selectProviderModel('claude-haiku-4-5');
    switchAiProvider('codex');
    selectProviderModel('gpt-6-luna');
    selectProviderEffort('medium');
    switchAiProvider('claude-code');
  `);
  assert.equal(ui.eval(`aiModel`), 'claude-haiku-4-5');
  assert.equal(ui.apiCalls.filter((c) => c.route === 'set-ai').length, 0);

  ui.eval(`switchAiProvider('codex');`);
  assert.equal(ui.eval(`aiModel`), 'gpt-6-luna');
  assert.equal(ui.eval(`aiEffort`), 'medium');
  assert.equal(ui.apiCalls.filter((c) => c.route === 'set-ai').length, 0);
});
