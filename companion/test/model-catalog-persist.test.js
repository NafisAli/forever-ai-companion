// Model Catalog (#71): the live lists survive restarts (`model-catalog.json`, `fetchedAt` = epoch
// ms), a stale cache refreshes once in the background, `refresh()` runs the adapter's
// `discover()`, and the antigravity discovery deletes the session stub agy leaves behind.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCatalog, CATALOG_TTL_MS } from '../src/models/catalog.js';
import claudeCode from '../src/models/sources/claude-code.js';
import antigravity, { removeSessionStub } from '../src/models/sources/antigravity.js';
import { discoverViaSession } from '../src/models/sources/session-discovery.js';
import { claudeDiscoveryContext } from '../src/acp/claude.js';
import { antigravityDiscoveryContext } from '../src/acp/antigravity.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { env } from '../src/config.js';

const claudeFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/claude-session-new.json', import.meta.url), 'utf8'));
const agyFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));

// A real temp data folder per test (the catalog saves through the repo's atomic writer).
const tmpDirs = [];
function dataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-catalog-'));
  tmpDirs.push(dir);
  return path.join(dir, 'model-catalog.json');
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const entry = (id) => ({ id, label: id.toUpperCase() });
// A source with a controllable discover().
function fakeSource(calls, outcome) {
  return {
    preset: 'fake',
    seed: [entry('seed')],
    normalize: (raw) => raw,
    async discover(ctx) { calls.push(ctx); return typeof outcome === 'function' ? outcome() : outcome; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('persistence: observe writes the cache and a fresh catalog reads it', () => {
  const FILE = dataFile();
  const clock = 1000;
  const a = createCatalog([claudeCode], { file: FILE, now: () => clock });
  a.observe('claude-code', claudeFx.configOptions);
  const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.equal(saved.presets['claude-code'].fetchedAt, 1000);
  assert.equal(typeof saved.presets['claude-code'].fetchedAt, 'number');

  const b = createCatalog([claudeCode], { file: FILE, now: () => clock });
  const got = b.list('claude-code');
  assert.equal(got.source, 'live');
  assert.equal(got.fetchedAt, 1000);
  assert.equal(got.models.length, 14);
});

test('persistence: a missing or corrupt cache falls back to the seed without throwing', () => {
  const empty = createCatalog([claudeCode], { file: dataFile() });
  assert.equal(empty.list('claude-code').source, 'seed');

  for (const junk of ['{not json', '[]', '{"presets":{"claude-code":{"models":[{"nope":1}],"fetchedAt":5}}}',
    '{"presets":{"claude-code":{"models":[{"id":"a","label":"A"}],"fetchedAt":"yesterday"}}}']) {
    const FILE = dataFile();
    fs.writeFileSync(FILE, junk);
    const c = createCatalog([claudeCode], { file: FILE });
    assert.equal(c.list('claude-code').source, 'seed', junk);
  }
  const blocker = dataFile();
  fs.writeFileSync(blocker, 'a file where the data folder should be');
  const broken = createCatalog([claudeCode], { file: path.join(blocker, 'model-catalog.json') });
  assert.doesNotThrow(() => broken.observe('claude-code', claudeFx.configOptions));
  assert.equal(broken.list('claude-code').source, 'live');
});

test('a stale cache is served instantly and triggers exactly one background refresh', async () => {
  const FILE = dataFile();
  let clock = 0;
  const calls = [];
  const src = fakeSource(calls, [entry('fresh')]);
  const first = createCatalog([src], { file: FILE, now: () => clock });
  first.observe('fake', [entry('old')]);

  clock = CATALOG_TTL_MS + 1;
  const c = createCatalog([src], { file: FILE, now: () => clock, context: () => ({ any: 'ctx' }) });
  const served = c.list('fake', { background: true });
  assert.deepEqual(served.models.map((m) => m.id), ['old']); // instant, from the cache
  assert.equal(served.source, 'live');
  c.list('fake', { background: true });
  c.list('fake', { background: true });
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(c.list('fake').models.map((m) => m.id), ['fresh']);
  assert.equal(c.list('fake').fetchedAt, clock);
  assert.equal(JSON.parse(fs.readFileSync(FILE, 'utf8')).presets.fake.models[0].id, 'fresh');
  assert.equal(calls.length, 1);
});

test('a fresh cache starts no refresh, and a failed background refresh is not retried at once', async () => {
  let clock = 0;
  const calls = [];
  const c = createCatalog([fakeSource(calls, () => { throw new Error('offline'); })],
    { now: () => clock, context: () => ({}) });
  const bg = { background: true };
  c.observe('fake', [entry('a')]);
  c.list('fake', bg);
  assert.equal(calls.length, 0);
  clock = CATALOG_TTL_MS + 1;
  c.list('fake', bg);
  await tick();
  c.list('fake', bg);
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(c.list('fake').models.map((m) => m.id), ['a']); // last good data kept
  // The retry window is 15 minutes: not before, allowed after.
  clock += 15 * 60 * 1000 - 1;
  c.list('fake', bg);
  await tick();
  assert.equal(calls.length, 1);
  clock += 2;
  c.list('fake', bg);
  await tick();
  assert.equal(calls.length, 2);
});

test('the turn path (plain list) never launches a refresh, even for a stale cache', async () => {
  let clock = 0;
  const calls = [];
  const c = createCatalog([fakeSource(calls, [entry('b')])], { now: () => clock, context: () => ({}) });
  c.observe('fake', [entry('a')]);
  clock = CATALOG_TTL_MS * 3;
  c.list('fake');
  c.list('fake', {});
  await tick();
  assert.equal(calls.length, 0);
});

test('the player\'s own agy profile is never refreshed in the background, only by the button', async () => {
  let clock = 0;
  const calls = [];
  const c = createCatalog([fakeSource(calls, [entry('b')])], { now: () => clock, context: () => ({ manualOnly: true }) });
  c.observe('fake', [entry('a')]);
  clock = CATALOG_TTL_MS + 1;
  c.list('fake', { background: true });
  await tick();
  assert.equal(calls.length, 0);
  assert.equal((await c.refresh('fake')).refreshed, true);
  assert.equal(calls.length, 1);
});

test('presets this build does not know survive a rewrite of the cache file', () => {
  const FILE = dataFile();
  fs.writeFileSync(FILE, JSON.stringify({ version: 1, presets: { codex: { models: [{ id: 'x', label: 'X' }], fetchedAt: 7 } } }));
  const c = createCatalog([claudeCode], { file: FILE });
  c.observe('claude-code', claudeFx.configOptions);
  const saved = JSON.parse(fs.readFileSync(FILE, 'utf8')).presets;
  assert.equal(saved.codex.fetchedAt, 7);
  assert.equal(saved['claude-code'].models.length, 14);
  assert.deepEqual(fs.readdirSync(path.dirname(FILE)), ['model-catalog.json']); // no tmp leftovers
});

test('refresh(): stores the discovered entries, keeps the last good data when discovery fails', async () => {
  const FILE = dataFile();
  let outcome = [entry('one'), entry('two')];
  const calls = [];
  const c = createCatalog([fakeSource(calls, () => { if (outcome instanceof Error) throw outcome; return outcome; })],
    { file: FILE, now: () => 42, context: (p) => ({ preset: p }) });

  let r = await c.refresh('fake');
  assert.equal(r.refreshed, true);
  assert.equal(r.source, 'live');
  assert.equal(r.fetchedAt, 42);
  assert.deepEqual(r.models.map((m) => m.id), ['one', 'two']);
  assert.deepEqual(calls[0], { preset: 'fake' });

  outcome = new Error('agent not signed in');
  r = await c.refresh('fake');
  assert.equal(r.refreshed, false);
  assert.equal(r.error, 'agent not signed in');
  assert.deepEqual(r.models.map((m) => m.id), ['one', 'two']);

  outcome = [];
  r = await c.refresh('fake');
  assert.equal(r.refreshed, false);
  assert.deepEqual(c.list('fake').models.map((m) => m.id), ['one', 'two']);
});

test('refresh(): no cache and discovery failing serves the seed; unknown or non-discovering presets answer safely', async () => {
  const calls = [];
  const c = createCatalog([fakeSource(calls, () => { throw new Error('x'); }), { preset: 'plain', seed: [entry('p')], normalize: (r) => r }],
    { context: () => null });
  const r = await c.refresh('fake');
  assert.equal(r.source, 'seed');
  assert.equal(r.refreshed, false);
  assert.equal(calls.length, 0, 'no context (agent not installed): nothing is launched');
  assert.equal((await c.refresh('plain')).error, 'unsupported');
  assert.deepEqual(await c.refresh('nope'), { models: [], source: 'seed', fetchedAt: null, refreshed: false, error: 'unsupported' });
});

test('refresh(): concurrent calls share one discovery', async () => {
  const calls = [];
  const c = createCatalog([fakeSource(calls, [entry('a')])], { context: () => ({}) });
  await Promise.all([c.refresh('fake'), c.refresh('fake')]);
  assert.equal(calls.length, 1);
});

// --- discover() over a fake ACP client ------------------------------------

function fakeClient(log, { sessionId = 'sess-1', result, failAt } = {}) {
  return ({ bin, args, cwd }) => {
    log.push(['spawn', bin, args, cwd]);
    return {
      async request(method, params) {
        log.push([method, params]);
        if (failAt === method) throw new Error(`${method} failed`);
        if (method === 'session/new') return { sessionId, ...result };
        return {};
      },
      async close() { log.push(['exit']); },
    };
  };
}

test('discoverViaSession(): initialize, session/new, close, exit; returns the normalized catalog', async () => {
  const log = [];
  const models = await discoverViaSession({
    createClient: fakeClient(log, { result: { configOptions: claudeFx.configOptions } }),
    bin: 'node', args: ['acp.js'], cwd: '/sandbox', env: {}, initParams: { p: 1 }, sessionParams: { cwd: '/sandbox' },
  }, { normalize: claudeCode.normalize });
  assert.equal(models.length, 14);
  assert.deepEqual(log.map((l) => l[0]), ['spawn', 'initialize', 'session/new', 'session/close', 'exit']);
  assert.deepEqual(log[3][1], { sessionId: 'sess-1' });
});

test('discoverViaSession(): the agent is stopped even when session/new fails, and the error surfaces', async () => {
  const log = [];
  await assert.rejects(discoverViaSession({
    createClient: fakeClient(log, { failAt: 'session/new' }), bin: 'x', args: [], cwd: '.', env: {}, initParams: {}, sessionParams: {},
  }, { normalize: claudeCode.normalize }), /session\/new failed/);
  assert.equal(log.at(-1)[0], 'exit');
});

test('claude/antigravity discovery contexts: null without an agent, the isolated launch with one', () => {
  assert.equal(claudeDiscoveryContext({}, { findClaudeAcpImpl: () => null }), null);
  const c = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => ({ kind: 'script', nodePath: 'node', scriptPath: 'a.js' }), cwd: '/s' });
  assert.deepEqual([c.bin, c.args, c.cwd], ['node', ['a.js'], '/s']);
  assert.equal(c.initParams.protocolVersion, 2);
  assert.deepEqual(c.sessionParams._meta.claudeCode.options.tools, []);

  assert.equal(antigravityDiscoveryContext({}, { findImpl: () => null }), null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agyctx-'));
  try {
    const a = antigravityDiscoveryContext({}, { findImpl: () => ({ path: 'agy' }), profileDir: tmp, cwd: tmp });
    assert.equal(a.isolated, true);
    assert.ok(a.args.includes('--gemini-dir') && a.args.includes(tmp));
    assert.equal(antigravityDiscoveryContext({ useDefaultProfile: true }, { findImpl: () => ({ path: 'agy' }), profileDir: tmp, cwd: tmp }).isolated, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// --- antigravity stub cleanup ----------------------------------------------

function agyProfile() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-'));
  const root = path.join(profile, 'antigravity-acp');
  const w = (rel, data = 'x') => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  return { profile, root, w };
}

test('removeSessionStub deletes exactly that session\'s files and nothing else', () => {
  const { profile, root, w } = agyProfile();
  try {
    for (const id of ['sess-1', 'sess-2']) {
      w(`brain/${id}/overview.txt`); w(`brain/${id}/sub/deep.txt`);
      for (const ext of ['.db', '.db-shm', '.db-wal']) w(`conversations/${id}${ext}`);
    }
    w('conversation_summaries.db'); w('installation_id'); w('brain/sess-10/keep.txt'); w('conversations/sess-1.db.bak');
    const outside = path.join(profile, 'config-note.txt'); fs.writeFileSync(outside, 'x');

    const removed = removeSessionStub(profile, 'sess-1');
    assert.equal(removed.length, 4);
    for (const gone of ['brain/sess-1', 'conversations/sess-1.db', 'conversations/sess-1.db-shm', 'conversations/sess-1.db-wal']) {
      assert.equal(fs.existsSync(path.join(root, gone)), false, gone);
    }
    for (const kept of ['brain/sess-2/overview.txt', 'conversations/sess-2.db', 'conversations/sess-2.db-wal', 'conversation_summaries.db',
      'installation_id', 'brain/sess-10/keep.txt', 'conversations/sess-1.db.bak']) {
      assert.equal(fs.existsSync(path.join(root, kept)), true, kept);
    }
    assert.equal(fs.existsSync(outside), true);
    assert.deepEqual(removeSessionStub(profile, 'sess-1'), [], 'nothing left: a second call is a no-op');
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('removeSessionStub accepts real UUID ids of either case', () => {
  const { profile, root, w } = agyProfile();
  try {
    for (const id of ['0b3c7a52-9d41-4f8e-a6b1-2c5d8e9f0a1b', '0B3C7A52-9D41-4F8E-A6B1-2C5D8E9F0A1B']) {
      w(`brain/${id}/x.txt`); w(`conversations/${id}.db`);
      assert.equal(removeSessionStub(profile, id).length, 2, id);
      assert.equal(fs.existsSync(path.join(root, 'brain', id)), false);
    }
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('removeSessionStub logs a refused id and never follows a link out of the profile', (t) => {
  const { profile, root, w } = agyProfile();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-outside-'));
  try {
    const logged = [];
    assert.deepEqual(removeSessionStub(profile, '../x', { log: (m) => logged.push(m) }), []);
    assert.equal(logged.length, 1);

    fs.mkdirSync(path.join(outside, 'sess-9'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'sess-9', 'precious.txt'), 'x');
    fs.writeFileSync(path.join(outside, 'sess-9.db'), 'x');
    // `brain` and `conversations` are links to a folder outside the profile.
    fs.mkdirSync(root, { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(root, 'brain'), 'junction');
      fs.symlinkSync(outside, path.join(root, 'conversations'), 'junction');
    } catch { t.skip('cannot create a junction or symlink here'); return; }
    assert.deepEqual(removeSessionStub(profile, 'sess-9', { log: (m) => logged.push(m) }), []);
    assert.equal(fs.existsSync(path.join(outside, 'sess-9', 'precious.txt')), true);
    assert.equal(fs.existsSync(path.join(outside, 'sess-9.db')), true);
    assert.ok(logged.length >= 2);

    // A link as the session folder itself is skipped as well.
    fs.rmSync(path.join(root, 'brain'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'conversations'), { recursive: true, force: true });
    w('brain/keep/a.txt'); w('conversations/keep.db');
    fs.symlinkSync(outside, path.join(root, 'brain', 'sess-9'), 'junction');
    removeSessionStub(profile, 'sess-9');
    assert.equal(fs.existsSync(path.join(outside, 'sess-9', 'precious.txt')), true);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('removeSessionStub refuses ids that are not plain tokens', () => {
  const { profile, root, w } = agyProfile();
  try {
    w('brain/real/keep.txt'); w('conversations/real.db');
    const victim = path.join(profile, 'victim.txt'); fs.writeFileSync(victim, 'x');
    for (const id of ['..', '../..', '../../victim.txt', 'a/b', 'a\\b', '', '.', ' ', null, undefined, 42, '..\\..\\victim.txt']) {
      assert.deepEqual(removeSessionStub(profile, id), [], String(id));
    }
    assert.equal(fs.existsSync(path.join(root, 'brain/real/keep.txt')), true);
    assert.equal(fs.existsSync(victim), true);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('antigravity discover(): cleans the stub after the close and after the process exit, isolated profile only', async () => {
  const { profile, root, w } = agyProfile();
  try {
    const seen = [];
    const mk = (id) => {
      w(`brain/${id}/x.txt`); w(`conversations/${id}.db`); w(`conversations/${id}.db-wal`);
      return () => ({
        async request(method) {
          seen.push(method);
          if (method === 'session/new') return { sessionId: id, ...agyFx };
          return {};
        },
        async close() {
          // The files are still there while the process is shutting down.
          seen.push(`exit:${fs.existsSync(path.join(root, 'brain', id)) ? 'stub-present' : 'stub-gone'}`);
        },
      });
    };
    const ctx = (id, isolated) => ({ createClient: mk(id), bin: 'agy', args: [], cwd: profile, env: {}, initParams: {}, sessionParams: {}, profileDir: profile, isolated });

    const models = await antigravity.discover(ctx('s-iso', true));
    assert.ok(models.some((m) => m.id === 'default') && models.length > 2);
    assert.deepEqual(seen.slice(0, 2), ['initialize', 'session/new']);
    assert.deepEqual(seen.slice(-2), ['session/close', 'exit:stub-present']);
    assert.ok(seen.slice(2, -2).every((m) => m === 'session/set_config_option'));
    assert.equal(fs.existsSync(path.join(root, 'brain', 's-iso')), false);
    assert.equal(fs.existsSync(path.join(root, 'conversations', 's-iso.db')), false);
    assert.equal(fs.existsSync(path.join(root, 'conversations', 's-iso.db-wal')), false);

    await antigravity.discover(ctx('s-own', false)); // the player's own profile: never touched
    assert.equal(fs.existsSync(path.join(root, 'brain', 's-own')), true);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('antigravity discover(): a discovery that fails still cleans the stub it created', async () => {
  const { profile, root, w } = agyProfile();
  try {
    w('brain/s-bad/x.txt');
    await assert.rejects(antigravity.discover({
      createClient: () => ({
        async request(method) {
          if (method === 'session/new') throw new Error('model catalog unavailable');
          return {};
        },
        async close() {},
      }),
      bin: 'agy', args: [], cwd: profile, env: {}, initParams: {}, sessionParams: {}, profileDir: profile, isolated: true,
    }), /unavailable/);
    // session/new failed: no session id was ever reported, so nothing is guessed or deleted.
    assert.equal(fs.existsSync(path.join(root, 'brain', 's-bad')), true);

    let id = null;
    await assert.rejects(antigravity.discover({
      createClient: () => ({
        async request(method) {
          if (method === 'session/new') { id = 's-empty'; w('brain/s-empty/x.txt'); return { sessionId: id, configOptions: [], models: {} }; }
          return {};
        },
        async close() {},
      }),
      bin: 'agy', args: [], cwd: profile, env: {}, initParams: {}, sessionParams: {}, profileDir: profile, isolated: true,
    }).then((m) => { if (!m.length) throw new Error('empty'); }), /empty/);
    assert.equal(fs.existsSync(path.join(root, 'brain', 's-empty')), false);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

// --- POST /api/models/refresh ----------------------------------------------

function withTempDataDir(t, config = {}) {
  const prevDir = env.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-catalog-ctrl-'));
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, ...config }));
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('POST /api/models/refresh needs the app header and runs the discovery', async (t) => {
  withTempDataDir(t);
  const calls = [];
  const catalog = createCatalog([fakeSource(calls, [entry('found')])], { context: () => ({}) });
  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  const server = createServer(controller, { log: () => {}, catalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { controller.stop(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (headers, body) => fetch(`${base}/api/models/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await post({}, { preset: 'fake' })).status, 403);
  assert.equal(calls.length, 0);
  const res = await post({ 'x-forever-ai-companion': '1' }, { preset: 'fake' });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.refreshed, true);
  assert.deepEqual(json.models.map((m) => m.id), ['found']);
  const get = await (await fetch(`${base}/api/models?preset=fake`)).json();
  assert.equal(get.source, 'live');
});

test('the controller offers discovery for all three catalog presets and refuses unsupported ones', (t) => {
  const dir = withTempDataDir(t);
  const fakeClaudeAcp = path.join(dir, 'fake-claude-acp.bin');
  const fakeAgy = path.join(dir, 'fake-agy.bin');
  fs.writeFileSync(fakeClaudeAcp, '');
  fs.writeFileSync(fakeAgy, '');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    guideUrl: null,
    claudeCode: { acpBin: fakeClaudeAcp },
    antigravity: { bin: fakeAgy },
    keys: { gemini: 'test-gemini-key' },
  }));

  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  t.after(() => controller.stop());

  const claudeCtx = controller.modelDiscoveryContext('claude-code');
  assert.ok(claudeCtx, 'claude-code should offer a discovery context');
  assert.equal(claudeCtx.bin, fakeClaudeAcp);

  const agyCtx = controller.modelDiscoveryContext('antigravity');
  assert.ok(agyCtx, 'antigravity should offer a discovery context');
  assert.equal(agyCtx.bin, fakeAgy);

  const gemCtx = controller.modelDiscoveryContext('gemini');
  assert.ok(gemCtx, 'gemini should offer a discovery context');
  assert.equal(gemCtx.apiKey, 'test-gemini-key');

  assert.equal(controller.modelDiscoveryContext('ollama'), null);
});
