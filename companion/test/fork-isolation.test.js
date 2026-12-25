// The installed fork and upstream's own companion may run on one computer:
// neither may mistake the other for itself or overwrite it. See ADR-0006.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';

// This whole file runs as the installed .exe, so the app is only imported after this.
const INSTALLED = 'data:text/javascript,export const isSea = () => true;';
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'node:sea' ? { url: INSTALLED, shortCircuit: true } : next(specifier, context)),
});
const { isPackaged } = await import('../src/app/system.js');
const { BASE_PORT, PORT_RANGE, createServer, pingAppId } = await import('../src/app/server.js');
const { createController } = await import('../src/app/controller.js');
const { env } = await import('../src/config.js');

// What upstream's own companion uses (its src/app/server.js).
const UPSTREAM = { appId: 'ForeverAICompanion', firstPort: 47365, lastPort: 47374 };

test('these tests really run as the installed app', () => {
  assert.equal(isPackaged(), true);
});

test('the installed fork answers the ping as neither upstream nor a dev run', async (t) => {
  const server = createServer({ status: async () => ({}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { app } = await (await fetch(`http://127.0.0.1:${server.address().port}/api/ping`)).json();
  assert.ok(app);
  assert.notEqual(app, UPSTREAM.appId);
  assert.notEqual(app, pingAppId(false));
});

test('the fork never uses a port that upstream searches for its own copy', () => {
  const last = BASE_PORT + PORT_RANGE - 1;
  assert.ok(last < UPSTREAM.firstPort || BASE_PORT > UPSTREAM.lastPort, `${BASE_PORT}-${last} overlaps upstream`);
});

test('the installed fork never asks upstream for updates', async (t) => {
  const prevDir = env.dataDir;
  const prevApi = process.env.FAIC_UPDATE_API;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-no-update-'));
  let controller;
  t.after(() => {
    controller?.stop();
    env.dataDir = prevDir;
    if (prevApi !== undefined) process.env.FAIC_UPDATE_API = prevApi;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  env.dataDir = dir;
  delete process.env.FAIC_UPDATE_API;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null }));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => { requests.push(String(url)); throw new Error('offline'); });

  controller = createController({ findWowDirs: () => [] });
  assert.deepEqual(await controller.checkUpdate(), { status: 'unsupported' });
  assert.deepEqual(requests, []);
});
