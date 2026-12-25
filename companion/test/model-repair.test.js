// Retired stored model repair (#72): catalog.resolve, one retry on a model rejection, the
// stored choice rewritten only after the turn succeeded, and the notice left exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCatalog } from '../src/models/catalog.js';
import { withModelRepair, setModelRepairHook, setModelRepairLog, modelRepairNotice } from '../src/models/repair.js';
import { askClaudeCode, isClaudeModelError } from '../src/acp/claude.js';
import { isAntigravityModelError, resolveAntigravityModel } from '../src/acp/antigravity.js';
import { env, loadConfig, saveConfig } from '../src/config.js';
import { createController } from '../src/app/controller.js';

const claudeFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/claude-session-new.json', import.meta.url), 'utf8'));
const agyFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));

const liveClaude = () => { const c = createCatalog(); c.observe('claude-code', claudeFx.configOptions); return c; };
const liveAgy = () => { const c = createCatalog(); c.observe('antigravity', agyFx.configOptions, agyFx.models); return c; };

// A claude-code catalog from a list of ids (what session/new reports).
const claudeOptions = (ids) => [{ id: 'model', category: 'model', type: 'select', currentValue: ids[0], options: ids.map((v) => ({ value: v, name: v })) }];

test('resolve: a live id is kept, a retired one falls back to its family alias, then the default', () => {
  const c = liveClaude();
  assert.deepEqual(c.resolve('claude-code', 'opus'), { id: 'opus', label: 'Opus 5.5' });
  assert.equal(c.resolve('claude-code', 'claude-opus-4-8').id, 'claude-opus-4-8');
  // An id that was known before (seen in an earlier live list) and is now gone is replaced.
  const k = createCatalog();
  k.observe('claude-code', claudeOptions(['default', 'sonnet', 'claude-sonnet-3-7']));
  k.observe('claude-code', claudeOptions(['default', 'sonnet', 'claude-sonnet-5']));
  const fam = k.resolve('claude-code', 'claude-sonnet-3-7');
  assert.deepEqual([fam.id, fam.substitutedFrom, fam.reason], ['sonnet', 'claude-sonnet-3-7', 'retired']);
  assert.equal(k.isGone('claude-code', 'claude-sonnet-3-7'), true);
  k.observe('claude-code', claudeOptions(['default', 'claude-sonnet-5']));
  const none = k.resolve('claude-code', 'claude-sonnet-3-7');
  assert.deepEqual([none.id, none.reason], ['default', 'retired']);
  // The plan default and empty choices are never substituted.
  assert.equal(c.resolve('claude-code', 'default').substitutedFrom, undefined);
  assert.equal(c.resolve('claude-code', '').id, 'default');
  assert.equal(c.resolve('claude-code', null).substitutedFrom, undefined);
  assert.equal(c.isGone('claude-code', 'default'), false);
});

test('resolve: a full or hand-typed id that was never known is sent as is, not substituted before the turn', () => {
  const c = liveClaude();
  assert.deepEqual(c.resolve('claude-code', 'claude-sonnet-4-5-20250929'), { id: 'claude-sonnet-4-5-20250929', label: 'claude-sonnet-4-5-20250929' });
  assert.equal(c.resolve('claude-code', 'claude-mystery-1').substitutedFrom, undefined);
  const a = liveAgy();
  assert.equal(a.resolve('antigravity', 'gemini-9-ghost').substitutedFrom, undefined);
  // After the agent rejected it, it can still be replaced for that turn (force).
  const forced = c.resolve('claude-code', 'claude-sonnet-4-5-20250929', { force: true });
  assert.deepEqual([forced.id, forced.reason], ['sonnet', 'unknown']);
});

test('resolve: antigravity models the seed knew but the live list lost are replaced before the turn', () => {
  const c = liveAgy();
  const ids = c.list('antigravity').models.map((m) => m.id);
  const live = ids.find((id) => id !== 'default');
  assert.equal(c.resolve('antigravity', live).substitutedFrom, undefined);
  // A suffixed slug of a live base model is live too.
  assert.equal(c.resolve('antigravity', `${live}-high`).substitutedFrom, undefined);
  const lost = c.resolve('antigravity', 'gemini-3.8-flash');
  assert.deepEqual([lost.id, lost.reason, lost.fromLabel], ['default', 'retired', 'Gemini 3.8 Flash']);
});

test('resolve: a seed-only catalog never calls a choice retired (it only knows the last known list)', () => {
  const c = createCatalog();
  assert.deepEqual(c.resolve('antigravity', 'gemini-9-new'), { id: 'gemini-9-new', label: 'gemini-9-new' });
  assert.equal(c.resolve('claude-code', 'claude-future-9').substitutedFrom, undefined);
});

test('resolve never launches a discovery', () => {
  let discovered = 0;
  const c = createCatalog([{ preset: 'x', normalize: () => [], discover: async () => { discovered++; return []; }, seed: [{ id: 'a', label: 'A' }] }], { context: () => ({}) });
  c.resolve('x', 'b');
  c.list('x');
  assert.equal(discovered, 0);
});

test('notice text names the retired model and the replacement', () => {
  assert.equal(modelRepairNotice({ label: "your plan's default", fromLabel: 'Gemini 4 Neon', substitutedFrom: 'gemini-4-neon', reason: 'retired' }),
    "Gemini 4 Neon was retired, now using your plan's default.");
  assert.equal(modelRepairNotice({ label: 'Sonnet', substitutedFrom: 'x', reason: 'unknown' }), "x isn't available any more, now using Sonnet.");
});

// A fake runner: turns naming a model in `reject` fail with a model rejection.
function runner({ reject = [], failAlways = false } = {}) {
  const calls = [];
  return {
    calls,
    run: async (model) => {
      calls.push(model);
      if (failAlways || reject.includes(model)) throw Object.assign(new Error(`model ${model} rejected`), { isModelRejected: true });
      return { text: 'ok', model };
    },
  };
}
const isRejected = (e) => e?.isModelRejected === true;

test('withModelRepair: a retired stored model is answered with the fallback and reported once', async () => {
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const r = runner();
    const out = await withModelRepair({ preset: 'antigravity', chosen: 'gemini-3.8-flash', run: r.run, isRejected, catalog: liveAgy() });
    assert.deepEqual(r.calls, ['default']);
    assert.equal(out.text, 'ok');
    assert.equal(reports.length, 1);
    assert.deepEqual([reports[0].substitutedFrom, reports[0].id, reports[0].preset], ['gemini-3.8-flash', 'default', 'antigravity']);
    // A live choice is not reported.
    await withModelRepair({ preset: 'claude-code', chosen: 'opus', run: runner().run, isRejected, catalog: liveClaude() });
    assert.equal(reports.length, 1);
  } finally { setModelRepairHook(null); }
});

test('withModelRepair: a rejected model that is still listed gets a one-turn fallback only: no rewrite, no notice, one log line', async () => {
  const reports = [];
  const logs = [];
  setModelRepairHook((r) => reports.push(r));
  setModelRepairLog((l) => logs.push(l));
  try {
    const r = runner({ reject: ['opus'] }); // listed, but the plan does not include it
    const out = await withModelRepair({ preset: 'claude-code', chosen: 'opus', run: r.run, isRejected, catalog: liveClaude() });
    assert.deepEqual(r.calls, ['opus', 'default']);
    assert.equal(out.model, 'default');
    assert.equal(reports.length, 0);
    assert.equal(logs.length, 1);
    // A seed-only catalog cannot prove anything either, even for an id it does not list.
    const r2 = runner({ reject: ['claude-sonnet-4-5-20250929'] });
    await withModelRepair({ preset: 'claude-code', chosen: 'claude-sonnet-4-5-20250929', run: r2.run, isRejected, catalog: createCatalog() });
    assert.deepEqual(r2.calls, ['claude-sonnet-4-5-20250929', 'sonnet']);
    assert.equal(reports.length, 0);
  } finally { setModelRepairHook(null); setModelRepairLog(null); }
});

test('withModelRepair: a rejected turn never launches a discovery', async () => {
  const touched = [];
  const c = createCatalog([{
    preset: 'x',
    seed: [{ id: 'default', label: 'Default', alias: true }, { id: 'old', label: 'Old' }],
    normalize: () => [],
    discover: async () => { touched.push('discover'); return []; },
  }], { context: () => { touched.push('context'); return {}; } });
  const refresh = c.refresh;
  c.refresh = (...a) => { touched.push('refresh'); return refresh(...a); };
  const r = runner({ reject: ['old'] });
  await withModelRepair({ preset: 'x', chosen: 'old', run: r.run, isRejected, catalog: c });
  assert.deepEqual(r.calls, ['old', 'default']);
  assert.deepEqual(touched, []);
});

test('withModelRepair: a second failure logs it, surfaces the original error and reports nothing', async () => {
  const reports = [];
  const logs = [];
  setModelRepairHook((r) => reports.push(r));
  setModelRepairLog((l) => logs.push(l));
  try {
    const calls = [];
    const run = async (m) => { calls.push(m); throw Object.assign(new Error(m === 'opus' ? 'first: unknown model' : 'second: still broken'), { isModelRejected: true }); };
    await assert.rejects(
      () => withModelRepair({ preset: 'claude-code', chosen: 'opus', run, isRejected, catalog: liveClaude() }),
      (e) => e.message === 'first: unknown model',
    );
    assert.deepEqual(calls, ['opus', 'default']);
    assert.equal(reports.length, 0);
    assert.match(logs.join('\n'), /second: still broken/);
    // An error that is not a model rejection is never retried.
    const other = runner();
    other.run = async (m) => { other.calls.push(m); throw new Error('boom'); };
    await assert.rejects(() => withModelRepair({ preset: 'claude-code', chosen: 'opus', run: other.run, isRejected, catalog: liveClaude() }), /boom/);
    assert.deepEqual(other.calls, ['opus']);
    // Already on the plan default: nothing to fall back to.
    const def = runner({ failAlways: true });
    await assert.rejects(() => withModelRepair({ preset: 'claude-code', chosen: 'default', run: def.run, isRejected, catalog: liveClaude() }));
    assert.deepEqual(def.calls, ['default']);
  } finally { setModelRepairHook(null); setModelRepairLog(null); }
});

test('transient and unrelated errors never count as a model rejection', () => {
  const transient = [
    '503 Service Unavailable', 'API Error: 529 overloaded_error', 'Overloaded, try again', '404 not_found_error: resource missing',
    '404 Not Found', 'Not logged in. Please run /login', 'authentication required', '401 Unauthorized', 'QUOTA_EXHAUSTED',
    'rate limit exceeded (429)', 'weekly usage limit reached', 'ECONNRESET', 'fetch failed: network error', 'getaddrinfo ENOTFOUND api.anthropic.com',
    'The model is unavailable right now', 'model is overloaded', '"gemini-4-neon" is unavailable', 'Request timed out',
  ];
  for (const m of transient) {
    assert.equal(isClaudeModelError(m), false, `claude: ${m}`);
    assert.equal(isAntigravityModelError(m), false, `agy: ${m}`);
  }
  assert.equal(isClaudeModelError("There's an issue with the selected model (x). It may not exist or you may not have access to it."), true);
  assert.equal(isClaudeModelError('Invalid params: unknown model x'), true);
  assert.equal(isAntigravityModelError('Unknown model ID: x'), true);
  assert.equal(isAntigravityModelError('Your plan: model not included in your plan'), true);
});

test('askClaudeCode runs the resolved model and flags a model rejection', async () => {
  const seen = [];
  const engine = {
    prompt: async (o) => {
      seen.push(o.model);
      return { text: 'Hi there.', model: o.model, usage: null, stopReason: 'end_turn' };
    },
  };
  const cfg = { webSearch: false, timeoutMs: 1000, claudeCode: { model: 'claude-sonnet-3-7', effort: 'low' } };
  const known = liveClaude();
  known.observe('claude-code', claudeOptions(['default', 'sonnet', 'claude-sonnet-3-7']));
  known.observe('claude-code', claudeOptions(['default', 'sonnet', 'claude-sonnet-5']));
  const opts = { findClaudeAcp: () => ({ kind: 'bin', binPath: 'x' }), modelCatalog: known, cwd: os.tmpdir() };
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const out = await askClaudeCode(engine, cfg, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c' }, context: {} }, opts);
    assert.equal(out.text, 'Hi there.');
    assert.deepEqual(seen, ['sonnet']);
    assert.equal(reports[0].substitutedFrom, 'claude-sonnet-3-7');

    // The agent rejects the model once: the error is flagged and retried with the fallback.
    seen.length = 0;
    const flaky = { prompt: async (o) => { seen.push(o.model); if (o.model === 'opus') throw new Error('Invalid params: unknown model opus'); return { text: 'Back.', model: o.model, stopReason: 'end_turn' }; } };
    const out2 = await askClaudeCode(flaky, { ...cfg, claudeCode: { model: 'opus', effort: 'low' } }, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c2' }, context: {} }, { ...opts, modelCatalog: liveClaude() });
    assert.equal(out2.text, 'Back.');
    assert.deepEqual(seen, ['opus', 'default']);
  } finally { setModelRepairHook(null); }
});

test('resolveAntigravityModel: a stored effort the model does not offer falls back to an offered one', () => {
  const cat = { list: () => ({ models: [{ id: 'm1', label: 'M1', efforts: ['medium', 'high'] }, { id: 'm2', label: 'M2', efforts: ['high'] }] }) };
  assert.deepEqual(resolveAntigravityModel('m1', 'low', cat), { model: 'm1-medium', effort: null });
  assert.deepEqual(resolveAntigravityModel('m1', 'high', cat), { model: 'm1-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('m2', 'low', cat), { model: 'm2-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('m1', '', cat), { model: 'm1', effort: null });
});

test('controller: the stored choice is rewritten after success, the notice shows once, survives a restart and stays dismissed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-repair-'));
  const prev = env.dataDir;
  env.dataDir = dir;
  let controller = null;
  t.after(() => { controller?.stop(); env.dataDir = prev; setModelRepairHook(null); setModelRepairLog(null); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a handle still closing */ } });
  saveConfig({ preset: 'antigravity', models: { antigravity: 'gemini-3.8-flash' } });
  controller = createController({ log: () => {}, findWowDirs: () => [] });

  const c = liveAgy();
  // Nothing is rewritten while the turn has not succeeded.
  await assert.rejects(() => withModelRepair({ preset: 'antigravity', chosen: 'gemini-3.8-flash', run: runner({ failAlways: true }).run, isRejected, catalog: c }));
  assert.equal(loadConfig().models.antigravity, 'gemini-3.8-flash');
  assert.equal((await controller.status()).ai.modelNotice, null);

  await withModelRepair({ preset: 'antigravity', chosen: 'gemini-3.8-flash', run: runner().run, isRejected, catalog: c });
  assert.equal(loadConfig().models.antigravity, 'default');
  const st = await controller.status();
  assert.equal(st.ai.models.antigravity, 'default');
  assert.equal(st.ai.modelNotice.text, "Gemini 3.8 Flash was retired, now using your plan's default.");
  const at = loadConfig().modelNotice.at;

  // A restart keeps the notice until it is dismissed.
  controller.stop();
  controller = createController({ log: () => {}, findWowDirs: () => [] });
  assert.equal((await controller.status()).ai.modelNotice.text, st.ai.modelNotice.text);

  // The repaired choice resolves cleanly, and a late duplicate report is ignored: no second notice.
  await withModelRepair({ preset: 'antigravity', chosen: 'default', run: runner().run, isRejected, catalog: c });
  await withModelRepair({ preset: 'antigravity', chosen: 'gemini-3.8-flash', run: runner().run, isRejected, catalog: c });
  assert.equal(loadConfig().models.antigravity, 'default');
  assert.equal(loadConfig().modelNotice.at, at);

  controller.dismissModelNotice();
  assert.equal((await controller.status()).ai.modelNotice, null);
  // After a dismissal a repeat turn does not bring it back, not even after a restart.
  await withModelRepair({ preset: 'antigravity', chosen: 'gemini-3.8-flash', run: runner().run, isRejected, catalog: c });
  await withModelRepair({ preset: 'antigravity', chosen: 'default', run: runner().run, isRejected, catalog: c });
  assert.equal((await controller.status()).ai.modelNotice, null);
  controller.stop();
  controller = createController({ log: () => {}, findWowDirs: () => [] });
  assert.equal((await controller.status()).ai.modelNotice, null);

  // An unset choice (the built-in default) that is proven gone is persisted too.
  const k = createCatalog();
  k.observe('claude-code', claudeOptions(['default', 'opus']));
  saveConfig({ preset: 'claude-code' });
  await withModelRepair({ preset: 'claude-code', chosen: 'sonnet', run: runner().run, isRejected, catalog: k });
  assert.equal(loadConfig().models['claude-code'], 'default');
  assert.equal((await controller.status()).ai.modelNotice.text, "Sonnet was retired, now using your plan's default.");
});
