// Seam tests for backend capability truth, catalog discovery-context resolution,
// and the subscription-CLI adapter registry (#92).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { canSearch, env, loadConfig } from '../src/config.js';
import { install } from '../src/install.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';

function withTempDataDir(t, config = {}) {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-cli-seam-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('controller.status().ai exposes catalogPresets, searchPresets, and effortLevels; canSearch works without preset', async (t) => {
  withTempDataDir(t);
  const controller = createController({ findWowDirs: () => [] });
  t.after(() => controller.stop());

  const st = await controller.status();
  assert.deepEqual(st.ai.catalogPresets, ['claude-code', 'antigravity', 'gemini']);
  assert.deepEqual([...st.ai.searchPresets].sort(), ['antigravity', 'claude', 'claude-code', 'codex']);
  assert.deepEqual(st.ai.effortLevels, ['low', 'medium', 'high']);

  // Hand-edited config.json specifying provider without preset still works.
  assert.equal(canSearch({ provider: 'anthropic' }), true);
  assert.equal(canSearch({ provider: 'claude-code', webSearch: true }), true);
  assert.equal(canSearch({ provider: 'codex', webSearch: true }), true);
  assert.equal(canSearch({ provider: 'antigravity', webSearch: true }), true);
  assert.equal(canSearch({ provider: 'anthropic', webSearch: false }), false);
  assert.equal(canSearch({ provider: 'openai', webSearch: true }), false);
});

test('ui.html contains no hardcoded capability arrays and reads catalogPresets, searchPresets, effortLevels from status.ai', () => {
  const html = fs.readFileSync(new URL('../src/app/ui.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  assert.doesNotMatch(script, /\bconst\s+CATALOG_PRESETS\b/);
  assert.doesNotMatch(script, /\bconst\s+SEARCHES\b/);
  assert.doesNotMatch(script, /\bconst\s+EFFORT_LEVELS\b/);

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
    fetch: () => new Promise(() => {}),
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    console,
  };
  vm.runInNewContext(script, ctx);

  // Before first status arrives: safe empty defaults.
  assert.deepEqual([...vm.runInNewContext('catalogPresets()', ctx)], []);
  assert.deepEqual([...vm.runInNewContext('searchPresets()', ctx)], []);
  assert.deepEqual([...vm.runInNewContext('effortLevels()', ctx)], []);
  assert.deepEqual([...vm.runInNewContext("effortChoices('claude-code', 'sonnet')", ctx)], []);

  // Backend status drives all three capability lists dynamically.
  const customStatus = {
    ai: {
      catalogPresets: ['custom-cat'],
      searchPresets: ['custom-search'],
      effortLevels: ['low', 'high'],
      modelLists: { 'custom-cat': [{ id: 'm1', label: 'M1', efforts: ['low', 'medium', 'high'] }] },
    },
  };
  vm.runInNewContext(`status = ${JSON.stringify(customStatus)};`, ctx);
  assert.deepEqual([...vm.runInNewContext('catalogPresets()', ctx)], ['custom-cat']);
  assert.deepEqual([...vm.runInNewContext('searchPresets()', ctx)], ['custom-search']);
  assert.deepEqual([...vm.runInNewContext('effortLevels()', ctx)], ['low', 'high']);
  assert.deepEqual([...vm.runInNewContext("effortChoices('custom-cat', 'm1')", ctx)], ['low', 'high']);

  // Partial status without catalogPresets falls back to Object.keys(status.ai.modelLists).
  vm.runInNewContext('status = { ai: { modelLists: { fallbackA: [], fallbackB: [] } } };', ctx);
  assert.deepEqual([...vm.runInNewContext('catalogPresets()', ctx)], ['fallbackA', 'fallbackB']);
});

test('catalog-side discovery-context registry resolves gemini/custom presets and keeps models/sources circular-free', async (t) => {
  const { DISCOVERY_PROVIDERS, resolveDiscoveryContext } = await import('../src/models/discovery.js');
  assert.deepEqual(Object.keys(DISCOVERY_PROVIDERS).sort(), ['antigravity', 'claude-code', 'gemini']);

  // Gemini: missing key -> null; saved key -> saved; transient opts.apiKey overrides without mutating cfg.
  const cfg = { keys: { gemini: 'saved-key' }, claudeCode: {}, antigravity: {} };
  assert.equal(resolveDiscoveryContext('gemini', { keys: {} }), null);
  assert.equal(resolveDiscoveryContext('gemini', cfg).apiKey, 'saved-key');
  assert.equal(resolveDiscoveryContext('gemini', cfg, { apiKey: '  transient-key  ' }).apiKey, 'transient-key');
  assert.equal(cfg.keys.gemini, 'saved-key');
  assert.equal(resolveDiscoveryContext('unknown-preset', cfg), null);
  assert.equal(resolveDiscoveryContext('toString', cfg), null);

  // Extensible registry: a 4th preset resolves through the registry table.
  const custom = resolveDiscoveryContext(
    'fake-ai',
    cfg,
    { token: 'abc' },
    { ...DISCOVERY_PROVIDERS, 'fake-ai': (_c, o) => ({ token: o.token }) },
  );
  assert.deepEqual(custom, { token: 'abc' });

  // Model Source modules must remain circular-import-free (no imports of discovery.js, acp/claude.js, acp/antigravity.js, or config.js).
  const sourcesDir = new URL('../src/models/sources/', import.meta.url);
  for (const name of fs.readdirSync(sourcesDir).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(new URL(name, sourcesDir), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*(?:models\/discovery|acp\/(?:claude|antigravity)|config)\.js['"]/, `${name} must not introduce circular imports`);
  }

  // Controller delegates modelDiscoveryContext(preset, opts) cleanly.
  withTempDataDir(t);
  const controller = createController({ findWowDirs: () => [] });
  t.after(() => controller.stop());
  assert.equal(controller.modelDiscoveryContext('gemini'), null);
  assert.equal(controller.modelDiscoveryContext('gemini', { apiKey: 'temp-123' }).apiKey, 'temp-123');
  assert.equal(controller.modelDiscoveryContext('gemini'), null);
});

test('default controller exposes all 15 built-in subscription-CLI routes via cliActions', (t) => {
  withTempDataDir(t);
  const controller = createController({ findWowDirs: () => [] });
  t.after(() => controller.stop());

  assert.equal(typeof controller.cliActions, 'object');
  const expectedRoutes = [
    'claude-status', 'claude-acp-install', 'claude-install', 'claude-login',
    'codex-status', 'codex-install', 'codex-login', 'codex-pick', 'codex-search',
    'antigravity-status', 'antigravity-profile', 'antigravity-install',
    'antigravity-login', 'antigravity-login-code', 'antigravity-login-cancel',
  ].sort();
  assert.deepEqual(Object.keys(controller.cliActions).sort(), expectedRoutes);
  for (const route of expectedRoutes) {
    assert.equal(typeof controller.cliActions[route], 'function', `${route} must be a function`);
  }
});

test('a fake 4th CLI adapter plugs into createController + createServer for checkLogin(), stop(), noteSignIn, and HTTP dispatch', async (t) => {
  const { DEFAULT_CLI_ADAPTERS } = await import('../src/app/cli-adapters.js');
  const dataDir = withTempDataDir(t, { provider: 'fake-cli' });
  const wowDir = path.join(dataDir, 'World of Warcraft', '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
  install(loadConfig(), { wowDir, wowRunning: false, log: () => {} });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ guideUrl: null, provider: 'fake-cli', wowDir }));

  let loggedIn = false;
  let checkCount = 0;
  let stopCount = 0;
  let resolveFirstCheck;
  const firstCheckDone = new Promise((r) => { resolveFirstCheck = r; });

  const fakeAdapter = {
    provider: 'fake-cli',
    async checkLogin(cfg) {
      checkCount++;
      assert.equal(cfg.provider, 'fake-cli');
      const result = loggedIn;
      resolveFirstCheck?.();
      return result;
    },
    actions(ctx) {
      assert.equal(typeof ctx.getConfig, 'function');
      assert.equal(typeof ctx.save, 'function');
      assert.equal(typeof ctx.noteSignIn, 'function');
      assert.equal(typeof ctx.checkLogin, 'function');
      assert.equal(typeof ctx.log, 'function');
      assert.equal(typeof ctx.openUrl, 'function');
      assert.equal(typeof ctx.sys, 'object');
      assert.equal(typeof ctx.closeProviderSessions, 'function');
      assert.equal(typeof ctx.sandboxDir, 'function');
      assert.equal(typeof ctx.version, 'string');
      return {
        'fake-cli-status': (body) => {
          const out = { installed: true, loggedIn, echo: body?.ping ?? null };
          ctx.noteSignIn('fake-cli', out);
          return out;
        },
        'fake-cli-login': () => {
          loggedIn = true;
          ctx.noteSignIn('fake-cli', { installed: true, loggedIn: true });
          return { ok: true };
        },
        // Attempt to shadow a core server route: core route must still win.
        'show-window': () => ({ hijacked: true }),
      };
    },
    stop() {
      stopCount++;
    },
  };

  let showWindowCalls = 0;
  const controller = createController({ cliAdapters: [...DEFAULT_CLI_ADAPTERS, fakeAdapter], findWowDirs: () => [] });
  const server = createServer(controller, { onShowWindow: () => { showWindowCalls++; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let stopped = false;
  t.after(() => {
    if (!stopped) controller.stop();
    server.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body = {}) => fetch(`${base}/api/${route}`, {
    method: 'POST',
    headers: { 'x-forever-ai-companion': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // 1. Startup checkLogin() runs against the fake adapter and surfaces need-login.
  await firstCheckDone;
  await new Promise((r) => setImmediate(r));
  assert.ok(checkCount >= 1);
  assert.equal((await controller.status()).ai.issue, 'need-login');

  // 2. HTTP POST /api/fake-cli-status dispatches through server -> controller.cliActions.
  const stRes = await post('fake-cli-status', { ping: 'hello' });
  assert.equal(stRes.status, 200);
  assert.deepEqual(await stRes.json(), { installed: true, loggedIn: false, echo: 'hello' });

  // 3. Missing app header is still rejected with 403 on CLI routes.
  const noHeader = await fetch(`${base}/api/fake-cli-status`, { method: 'POST', body: '{}' });
  assert.equal(noHeader.status, 403);

  // 4. Sign-in via fake CLI route updates noteSignIn and clears ai.issue.
  const loginRes = await post('fake-cli-login');
  assert.equal(loginRes.status, 200);
  assert.deepEqual(await loginRes.json(), { ok: true });
  assert.equal((await controller.status()).ai.issue, null);

  // 5. Core server route precedence: adapter cannot override core routes like show-window.
  const coreRes = await post('show-window');
  assert.equal(coreRes.status, 200);
  assert.deepEqual(await coreRes.json(), {});
  assert.equal(showWindowCalls, 1);

  // 6. controller.stop() invokes the adapter's stop() hook.
  controller.stop();
  stopped = true;
  assert.equal(stopCount, 1);
});

test('createServer tolerates minimal mock controllers without cliActions', async (t) => {
  const server = createServer({ status: async () => ({ ok: true }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/status`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const missing = await fetch(`${base}/api/claude-status`, {
    method: 'POST',
    headers: { 'x-forever-ai-companion': '1' },
  });
  assert.equal(missing.status, 404);
});

test('built-in CLI routes dispatch end-to-end through createServer and reject duplicate adapter routes', async (t) => {
  const { DEFAULT_CLI_ADAPTERS } = await import('../src/app/cli-adapters.js');
  const missingBin = path.join(os.tmpdir(), 'faic-definitely-missing-bin-999999');
  withTempDataDir(t, {
    claudeCode: { bin: missingBin },
    codex: { bin: missingBin },
    antigravity: { bin: missingBin, useDefaultProfile: false },
  });
  const controller = createController({ findWowDirs: () => [] });
  const server = createServer(controller);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    controller.stop();
    server.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body = {}) => fetch(`${base}/api/${route}`, {
    method: 'POST',
    headers: { 'x-forever-ai-companion': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Profile toggle persists through save() and reflects in status.
  const profRes = await post('antigravity-profile', { useDefaultProfile: true });
  assert.equal(profRes.status, 200);
  assert.deepEqual(await profRes.json(), { useDefaultProfile: true });
  assert.equal((await controller.status()).ai.antigravityUseDefaultProfile, true);

  // Cancel route returns clean login state over HTTP.
  const cancelRes = await post('antigravity-login-cancel');
  assert.equal(cancelRes.status, 200);
  assert.equal((await cancelRes.json()).login.phase, 'idle');

  // Duplicate CLI routes across adapters fail fast instead of silently overwriting.
  assert.throws(
    () => createController({
      findWowDirs: () => [],
      cliAdapters: [
        ...DEFAULT_CLI_ADAPTERS,
        { provider: 'dup', checkLogin: async () => null, actions: () => ({ 'claude-status': () => ({}) }) },
      ],
    }),
    /Duplicate CLI action route: claude-status/,
  );
});
