// Test safeguards (#99): `node --test` must never discover or write to a real
// WoW folder or read/write the default data folder, and any test that reaches
// real game detection or uses the default data folder must fail loudly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, env, loadConfig, resolveWowDir } from '../src/config.js';
import { findWowDirs } from '../src/detect.js';
import { createController } from '../src/app/controller.js';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeWowDir(root, name = '_forever_') {
  const wowDir = path.join(root, 'World of Warcraft', name);
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
  return wowDir;
}

function withSavedEnv(t, keys) {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function snapshotTree(dir, { skip = new Set() } = {}) {
  const out = [];
  const walk = (cur, relPrefix) => {
    for (const name of fs.readdirSync(cur).sort()) {
      if (!relPrefix && skip.has(name)) continue;
      const full = path.join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(full);
      out.push([rel, st.isDirectory() ? 'dir' : 'file', st.size, st.mtimeMs]);
      if (st.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, '');
  return out;
}

test('findWowDirs() throws loudly under node --test', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'expected to run under node --test');
  assert.throws(
    () => findWowDirs(),
    /findWowDirs\(\) is blocked under `node --test`.*findWowDirs/i,
  );
});

test('resolveWowDir() blocks scanning under node --test while allowing an explicit valid wowDir', (t) => {
  assert.throws(
    () => resolveWowDir({}),
    /resolveWowDir\(\) is blocked.*node --test.*wowDir/i,
  );

  const root = makeTempDir(t, 'faic-resolve-wow-');
  const wowDir = makeFakeWowDir(root);
  assert.equal(resolveWowDir({ wowDir }), wowDir);

  const missing = path.join(root, 'does-not-exist');
  assert.throws(() => resolveWowDir({ wowDir: missing }), /does not exist/);
});

test('inherited FAIC_WOW_DIR and AZIA_WOW_DIR are ignored under node --test and honored outside it', (t) => {
  withSavedEnv(t, ['FAIC_WOW_DIR', 'AZIA_WOW_DIR', 'NODE_TEST_CONTEXT']);
  const root = makeTempDir(t, 'faic-env-wow-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const envWow = makeFakeWowDir(path.join(root, 'from-env'));
  const cfgWow = makeFakeWowDir(path.join(root, 'from-cfg'));

  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => { env.dataDir = prevDataDir; });

  // Under node --test: neither FAIC_WOW_DIR nor AZIA_WOW_DIR populates or overrides cfg.wowDir.
  process.env.FAIC_WOW_DIR = envWow;
  delete process.env.AZIA_WOW_DIR;
  assert.equal(loadConfig().wowDir, null);

  delete process.env.FAIC_WOW_DIR;
  process.env.AZIA_WOW_DIR = envWow;
  assert.equal(loadConfig().wowDir, null);

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ wowDir: cfgWow }));
  process.env.FAIC_WOW_DIR = envWow;
  assert.equal(loadConfig().wowDir, cfgWow);

  // Outside node --test: both variables work as before.
  delete process.env.NODE_TEST_CONTEXT;
  assert.equal(loadConfig().wowDir, envWow);

  delete process.env.FAIC_WOW_DIR;
  process.env.AZIA_WOW_DIR = envWow;
  assert.equal(loadConfig().wowDir, envWow);
});

test('createController() refuses the default env.dataDir under node --test before touching any file', (t) => {
  const prevDataDir = env.dataDir;
  env.dataDir = ROOT;
  t.after(() => { env.dataDir = prevDataDir; });

  const skip = new Set(['node_modules', '.git']);
  const before = snapshotTree(ROOT, { skip });
  let detectCalls = 0;
  assert.throws(
    () => createController({
      log: () => {},
      findWowDirs: () => { detectCalls++; return []; },
    }),
    /default env\.dataDir under `node --test`/i,
  );
  assert.equal(detectCalls, 0, 'must fail before running game detection');
  assert.deepEqual(snapshotTree(ROOT, { skip }), before, 'must not create or modify any file in the default data folder');
});

test('createController() throws without replacement detection before touching any file, even with FAIC_WOW_DIR set', (t) => {
  withSavedEnv(t, ['FAIC_WOW_DIR', 'AZIA_WOW_DIR']);
  const root = makeTempDir(t, 'faic-no-detect-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const envWow = makeFakeWowDir(path.join(root, 'env-wow'));
  const beforeWow = snapshotTree(envWow);

  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => { env.dataDir = prevDataDir; });

  process.env.FAIC_WOW_DIR = envWow;
  process.env.AZIA_WOW_DIR = envWow;

  assert.throws(
    () => createController({ log: () => {} }),
    /findWowDirs\(\) is blocked under `node --test`/i,
  );
  assert.deepEqual(fs.readdirSync(dataDir), [], 'must not create knowledge/ or config.json when detection fails');
  assert.deepEqual(snapshotTree(envWow), beforeWow, 'must not touch the env WoW folder');

  // Even a pre-existing config.json with a plaintext key must not be rewritten before detection fails.
  const cfgPath = path.join(dataDir, 'config.json');
  const rawCfg = JSON.stringify({ keys: { chatgpt: 'sk-plain-untouched' } });
  fs.writeFileSync(cfgPath, rawCfg);
  const beforeData = snapshotTree(dataDir);
  assert.throws(
    () => createController({ log: () => {} }),
    /findWowDirs\(\) is blocked under `node --test`/i,
  );
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), rawCfg, 'must not rewrite config.json before detection fails');
  assert.deepEqual(snapshotTree(dataDir), beforeData, 'must not touch any file in dataDir when detection fails');
});

test('createController() uses replacement findWowDirs on first run and in detectWow()', async (t) => {
  const root = makeTempDir(t, 'faic-replace-detect-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ guideUrl: null }));

  const firstWow = makeFakeWowDir(path.join(root, 'first'));
  const secondWow = makeFakeWowDir(path.join(root, 'second'));

  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => { env.dataDir = prevDataDir; });

  let detected = [firstWow];
  let calls = 0;
  const controller = createController({
    log: () => {},
    findWowDirs: () => { calls++; return detected; },
  });
  t.after(() => controller.stop());

  assert.equal(calls, 1, 'first-run detection should invoke the replacement findWowDirs');
  let st = await controller.status();
  assert.equal(st.wow.dir, firstWow);
  assert.equal(st.wow.valid, true);
  assert.equal(loadConfig().wowDir, firstWow);

  detected = [secondWow];
  const res = controller.detectWow();
  assert.equal(calls, 2, 'detectWow() should invoke the same replacement findWowDirs');
  assert.deepEqual(res, { found: [secondWow] });
  st = await controller.status();
  assert.equal(st.wow.dir, secondWow);
  assert.equal(loadConfig().wowDir, secondWow);
});

test('controller.detectWow() still throws under node --test when findWowDirs was not replaced', (t) => {
  const root = makeTempDir(t, 'faic-detect-action-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const wowDir = makeFakeWowDir(path.join(root, 'wow'));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ guideUrl: null, wowDir }));

  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => { env.dataDir = prevDataDir; });

  // Startup succeeds because config.json already has a valid temporary wowDir.
  const controller = createController({ log: () => {} });
  t.after(() => controller.stop());

  // Explicitly triggering detectWow() must still fail loudly instead of scanning the PC.
  assert.throws(
    () => controller.detectWow(),
    /findWowDirs\(\) is blocked under `node --test`/i,
  );
});
