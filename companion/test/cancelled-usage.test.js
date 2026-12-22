// Issue #95 / ADR-0019: a cancelled turn's Token Usage Ledger record keeps the
// usage its provider reports after the cancel, and nothing else waits for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { createUsageLedger } from '../src/usage/index.js';

// Lets every promise callback that is already due run (setImmediate is never mocked here).
const settled = () => new Promise((resolve) => setImmediate(resolve));

// A dispatcher whose provider calls stay pending until the test settles them.
function harness(t, { cfg = {}, ...overrides } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-usage-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const processed = new Set();
  const controls = [];
  const replies = [];
  const transcripts = [];
  const calls = new Map();
  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'claude-code', preset: 'claude-code', claudeCode: { model: 'sonnet' }, timeoutMs: 180000, ...cfg },
    downlink: {
      isProcessed: (id) => processed.has(id),
      markProcessed: (id) => processed.add(id),
      syncCursor: () => {},
      sendControl: (c) => controls.push(c),
      sendReply: (r) => replies.push(r),
      getBudgetTier: () => 'full',
    },
    system: 's',
    contextCache: {},
    memory: null,
    transcripts: { recordTurn: (turn) => transcripts.push(turn), processForget: () => [] },
    usageLedger: createUsageLedger({ dir }),
    askFn: (cfg_, system, messages, req) => new Promise((resolve, reject) => {
      calls.set(req.id, { resolve, reject });
    }),
    cancelTurnFn: async () => ({ cancelled: true }),
    closeSessionsFn: async () => {},
    ...overrides,
  });
  const records = () => fs.readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  const ask = (id, extra = {}) => dispatcher.submit({
    id, chat: { id: `chat-${id}` }, question: 'Where to?', context: { character: { name: 'Thrall', realm: 'Forever' } }, ...extra,
  });
  return { dispatcher, ask, calls, controls, replies, transcripts, records };
}

// What the ACP engine throws once the agent confirms a cancel.
const engineCancel = () => Object.assign(new Error('cancelled'), {
  code: 'ACP_CANCELLED',
  usageTelemetry: {
    usage: { input: 1000, cached: 200, output: 12 },
    contextUsage: { used: 5000, size: 100000 },
    sessionId: 's1',
    tools: { totalCalls: 1, byName: { get_storage: 1 }, webSearchCalls: 0, denialCount: 0 },
  },
});

test('a cancelled turn records the usage its provider reports after the cancel', async (t) => {
  const h = harness(t);
  h.ask('q1');
  await settled();
  await h.dispatcher.cancel('q1');
  h.calls.get('q1').reject(engineCancel());
  await settled();

  const [rec, ...rest] = h.records();
  assert.equal(rest.length, 0, 'exactly one record');
  assert.equal(rec.turnId, 'q1');
  assert.equal(rec.outcome, 'cancelled');
  assert.deepEqual([rec.usage?.input, rec.usage?.cached, rec.usage?.output], [1000, 200, 12]);
  assert.equal(rec.contextUsage?.used, 5000);
  assert.equal(rec.sessionId, 's1');
  assert.equal(rec.tools?.byName.get_storage, 1);
});

test('a cancelled turn whose provider never settles is recorded once the turn timeout has passed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-22T10:00:00.000Z') });
  const h = harness(t, { cfg: { timeoutMs: 60000 } });
  h.ask('q1');
  await settled();
  t.mock.timers.tick(5000);
  await h.dispatcher.cancel('q1');
  t.mock.timers.tick(59999);
  await settled();
  assert.deepEqual(h.records(), [], 'still waiting for the provider');

  t.mock.timers.tick(1);
  assert.equal(h.records().length, 1);
  const [rec] = h.records();
  assert.equal(rec.outcome, 'cancelled');
  assert.equal(rec.usage, null);
  assert.equal(rec.timing.durationMs, 5000, 'the wait after the cancel is not part of the turn');

  h.calls.get('q1').reject(engineCancel());
  await settled();
  assert.equal(h.records().length, 1, 'a settlement after the deadline adds nothing');
});

test('stopping the dispatcher writes a waiting record before it returns', async (t) => {
  const h = harness(t);
  h.ask('q1');
  await settled();
  // The app may quit in the same tick as the cancel.
  h.dispatcher.cancel('q1');
  h.dispatcher.stop();
  assert.deepEqual(h.records().map((r) => [r.turnId, r.outcome, r.usage]), [['q1', 'cancelled', null]]);

  h.calls.get('q1').reject(engineCancel());
  await settled();
  assert.equal(h.records().length, 1, 'a settlement after the stop adds nothing');
});

test('a waiting record does not keep the process alive', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-usage-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = (file) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const script = `
    import { createTurnDispatcher } from ${src('turns/dispatcher.js')};
    import { createUsageLedger } from ${src('usage/index.js')};
    const none = () => {};
    const dispatcher = createTurnDispatcher({
      cfg: { provider: 'claude-code', timeoutMs: 600000 },
      downlink: { isProcessed: none, markProcessed: none, syncCursor: none, sendControl: none, sendReply: none, getBudgetTier: () => 'full' },
      system: 's', contextCache: {}, memory: null, transcripts: null,
      usageLedger: createUsageLedger({ dir: process.argv[1] }),
      askFn: () => new Promise(none),
      cancelTurnFn: async () => ({ cancelled: true }),
    });
    dispatcher.submit({ id: 'q1', question: 'x', context: {} });
    await new Promise((resolve) => setImmediate(resolve));
    await dispatcher.cancel('q1');
    console.log('cancelled');
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(run.stdout.trim(), 'cancelled', run.stderr);
  assert.equal(run.status, 0, `the process should exit by itself (signal: ${run.signal})`);
});

test('a tip preempted by a manual question records its late usage and is still answered as skipped', async (t) => {
  const h = harness(t);
  h.ask('tip', { proactive: { kind: 'level', level: 20 } });
  await settled();
  h.ask('manual');
  await settled();
  h.calls.get('tip').reject(engineCancel());
  await settled();

  const recs = h.records();
  assert.deepEqual(recs.map((r) => [r.turnId, r.kind, r.outcome, r.usage?.output, r.sessionId]), [['tip', 'proactive', 'cancelled', 12, 's1']]);
  assert.deepEqual(h.replies.map((r) => [r.id, r.skipped]), [['tip', true]]);
  assert.equal(h.controls.some((c) => c.kind === 'cancelled'), false);
});

test('an answer that arrives after the cancel only contributes its usage', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-22T10:00:00.000Z') });
  const h = harness(t, { cfg: { provider: 'openai', preset: 'chatgpt' } });
  h.ask('q1');
  await settled();
  t.mock.timers.tick(2000);
  await h.dispatcher.cancel('q1');
  t.mock.timers.tick(30000);
  let followedUp = false;
  h.calls.get('q1').resolve({
    text: 'Late answer.', model: 'gpt-5-mini', usage: { input: 900, cached: 0, output: 90 }, afterDelivery: () => { followedUp = true; },
  });
  await settled();

  assert.deepEqual(h.records().map((r) => [r.outcome, r.usage?.input, r.usage?.output, r.timing.durationMs]), [['cancelled', 900, 90, 2000]]);
  assert.deepEqual(h.replies, []);
  assert.deepEqual(h.transcripts, []);
  assert.equal(followedUp, false);
});

test('a cancelled turn stays cancelled when its provider then fails for another reason', async (t) => {
  const h = harness(t);
  h.ask('q1');
  await settled();
  await h.dispatcher.cancel('q1');
  h.calls.get('q1').reject(Object.assign(new Error('agent process was recycled'), {
    code: 'ACP_CLOSED', usageTelemetry: { usage: { input: 700, cached: 300, output: 8 } },
  }));
  await settled();
  assert.deepEqual(h.records().map((r) => [r.outcome, r.errCode, r.usage?.input]), [['cancelled', 'cancelled', 700]]);
});

test('the cancel notice and the next turn do not wait for the cancelled provider call', async (t) => {
  const h = harness(t);
  h.ask('q1');
  const next = h.ask('q2');
  await settled();
  await h.dispatcher.cancel('q1');
  await settled();
  assert.deepEqual(h.controls.filter((c) => c.kind === 'cancelled').map((c) => c.id), ['q1']);

  h.calls.get('q2').resolve({ text: 'Go north.', model: 'sonnet', usage: { input: 5, cached: 0, output: 1 } });
  await next;
  assert.deepEqual(h.replies.map((r) => [r.id, r.ok]), [['q2', true]]);
  assert.deepEqual(h.records().map((r) => [r.turnId, r.outcome]), [['q2', 'ok']], 'q1 is still waiting');
});

test('cancelled echo turns, channel probes and queued turns are never recorded', async (t) => {
  const echo = harness(t, { cfg: { provider: 'echo', preset: 'echo' } });
  echo.ask('e1');
  await settled();
  await echo.dispatcher.cancel('e1');
  echo.dispatcher.stop();
  assert.deepEqual(echo.records(), []);

  // A probe is answered at once, so only a cancel from inside it finds it running.
  const probe = harness(t, { probeMonitor: { activate: () => { probe.dispatcher.cancel('p1'); } } });
  probe.ask('p1', { probeStart: true });
  await settled();
  assert.deepEqual(probe.controls.map((c) => c.kind), ['ack', 'cancelled']);
  probe.dispatcher.stop();
  assert.deepEqual(probe.records(), []);

  const queued = harness(t);
  queued.ask('q1');
  queued.ask('q2');
  await settled();
  await queued.dispatcher.cancel('q2');
  queued.calls.get('q1').resolve({ text: 'ok', model: 'sonnet' });
  await settled();
  queued.dispatcher.stop();
  assert.deepEqual(queued.records().map((r) => r.turnId), ['q1']);
});
