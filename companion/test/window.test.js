// The app window tells the server when it closes; a reload or another open
// window is not a close. Also verifies fork edition ping identity & port isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_PORT, createServer, findRunning, pingAppId } from '../src/app/server.js';
import { APP_ID, LEGACY_NAME } from '../src/config.js';
import { DEV_APP_ID, EDITION, UPSTREAM_UPDATER_ENABLED } from '../src/identity.js';

test('closing the window is detected quickly; a reload or another window is not', async (t) => {
  let closed = 0;
  const server = createServer({ status: async () => ({}) }, { onWindowClosed: () => { closed++; }, closeDelayMs: 150 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const closeWin = (page) => fetch(base + '/api/window-closed', {
    method: 'POST', headers: { 'x-forever-ai-companion': '1', 'content-type': 'application/json' }, body: JSON.stringify({ page }),
  });
  const status = (page) => fetch(`${base}/api/status?page=${page}`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Reload: the page closes and the new page (new id) asks right away.
  await status('a');
  await closeWin('a');
  await wait(30);
  await status('b');
  await wait(250);
  assert.equal(closed, 0, 'a reload must not count as closing');

  // Two windows open, one closes: the other keeps the app open.
  await status('c');
  await closeWin('c');
  await wait(250);
  assert.equal(closed, 0, 'another window is still open');

  // The last window closes: detected in about closeDelayMs.
  await closeWin('b');
  await wait(250);
  assert.equal(closed, 1);

  // Without the app's header, other websites cannot trigger it.
  const r = await fetch(base + '/api/window-closed', { method: 'POST' });
  assert.equal(r.status, 403);
  // Legacy header still accepted on POST.
  const old = await fetch(base + '/api/window-closed', {
    method: 'POST', headers: { [`x-${LEGACY_NAME.toLowerCase()}`]: '1', 'content-type': 'application/json' }, body: JSON.stringify({ page: 'old' }),
  });
  assert.equal(old.status, 200);
  // Fork edition ping carries distinct dev/packaged appId and edition tag.
  assert.deepEqual(await (await fetch(base + '/api/ping')).json(), {
    app: DEV_APP_ID,
    edition: EDITION,
    packaged: false,
  });
});

test('fork edition isolates port range, dev vs packaged ping IDs, and disables upstream updater', async (t) => {
  assert.equal(BASE_PORT, 47465, 'isolated from upstream 47365');
  assert.equal(pingAppId(true), APP_ID);
  assert.equal(pingAppId(false), DEV_APP_ID);
  assert.notEqual(pingAppId(true), pingAppId(false), 'dev mode runs alongside packaged fork');
  assert.equal(UPSTREAM_UPDATER_ENABLED, false, 'packaged fork never auto-updates from upstream');

  const pkgServer = createServer({ status: async () => ({}) }, { appId: APP_ID });
  await new Promise((r) => pkgServer.listen(BASE_PORT, '127.0.0.1', r));
  t.after(() => pkgServer.close());

  const foundPkg = await findRunning({ appId: APP_ID });
  assert.equal(foundPkg?.url, `http://127.0.0.1:${BASE_PORT}/`);
  assert.equal(await findRunning({ appId: DEV_APP_ID }), null, 'dev lookup ignores packaged instance');
  assert.equal(await findRunning({ appId: 'ForeverAICompanion' }), null, 'upstream lookup ignores fork');
});

test('the window icon is served', async (t) => {
  const server = createServer({ status: async () => ({}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const r = await fetch(`http://127.0.0.1:${server.address().port}/icon.png`);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
});
