// Shared temp-data-dir and lightweight ui.html VM harness for companion app UI tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { uiHtml } from '../src/assets.js';
import { env } from '../src/config.js';

export function withTempDataDir(t, config = {}, prefix = 'faic-ui-test-') {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function bootUi({ statusPayload, onApi = null } = {}) {
  const html = uiHtml();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const byId = new Map();
  const apiCalls = [];
  let currentStatus = statusPayload;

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
    if (u.startsWith('/api/status')) {
      return { ok: true, json: async () => currentStatus };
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
  vm.runInNewContext(`status = ${JSON.stringify(currentStatus)}; buildData();`, ctx);

  return {
    ctx,
    byId,
    apiCalls,
    setStatus(next) { currentStatus = next; },
    eval: (code) => vm.runInNewContext(code, ctx),
    setChecked({ model, effort }) {
      if (model !== undefined) checkedModel = model;
      if (effort !== undefined) checkedEffort = effort;
    },
  };
}
