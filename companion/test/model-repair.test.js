// Retired stored model repair (#72): catalog.resolve, one retry on a model rejection, the
// stored choice rewritten only after the turn succeeded, and the notice left exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCatalog } from '../src/models/catalog.js';
import { withModelRepair, setModelRepairHook, modelRepairNotice } from '../src/models/repair.js';
import { askClaudeCode, isClaudeModelError } from '../src/acp/claude.js';
import { isAntigravityModelError, resolveAntigravityModel } from '../src/acp/antigravity.js';
import { env, loadConfig, saveConfig } from '../src/config.js';
import { createController } from '../src/app/controller.js';

const claudeFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/claude-session-new.json', import.meta.url), 'utf8'));
const agyFx = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));

const liveClaude = () => { const c = createCatalog(); c.observe('claude-code', claudeFx.configOptions); return c; };
const liveAgy = () => { const c = createCatalog(); c.observe('antigravity', agyFx.configOptions, agyFx.models); return c; };

test('resolve: a live id is kept, a retired one falls back to its family alias, then the default', () => {
  const c = liveClaude();
  assert.deepEqual(c.resolve('claude-code', 'opus'), { id: 'opus', label: 'Opus 5.5' });
  assert.equal(c.resolve('claude-code', 'claude-opus-4-8').id, 'claude-opus-4-8');
  // No alias in the id's name -> the plan default.
  const none = c.resolve('claude-code', 'claude-mystery-1');
  assert.deepEqual([none.id, none.substitutedFrom, none.reason], ['default', 'claude-mystery-1', 'unknown']);
  // Family alias: a versioned sonnet that is gone.
  const fam = c.resolve('claude-code', 'claude-sonnet-3-7');
  assert.equal(fam.id, 'sonnet');
  assert.equal(fam.substitutedFrom, 'claude-sonnet-3-7');
  assert.equal(fam.reason, 'unknown');
  // The plan default and empty choices are never substituted.
  assert.equal(c.resolve('claude-code', 'default').substitutedFrom, undefined);
  assert.equal(c.resolve('claude-code', '').id, 'default');
  assert.equal(c.resolve('claude-code', null).substitutedFrom, undefined);
});

test('resolve: antigravity retired models fall back to the default with a label and reason', () => {
  const c = liveAgy();
  const ids = c.list('antigravity').models.map((m) => m.id);
  assert.ok(ids.length > 1);
  const live = ids.find((id) => id !== 'default');
  assert.equal(c.resolve('antigravity', live).substitutedFrom, undefined);
  // A suffixed slug of a live base model is live too.
  assert.equal(c.resolve('antigravity', `${live}-high`).substitutedFrom, undefined);
  const gone = c.resolve('antigravity', 'gemini-9-ghost');
  assert.equal(gone.id, 'default');
  assert.equal(gone.reason, 'unknown');
  assert.equal(gone.fromLabel, 'gemini-9-ghost');
  // A model the bundled seed knew but the live list lost is "retired", with its old label.
  const lost = c.resolve('antigravity', 'gemini-3.8-flash', { force: true });
  assert.equal(lost.reason, 'retired');
  assert.equal(lost.fromLabel, 'Gemini 3.8 Flash');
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
    const out = await withModelRepair({ preset: 'claude-code', chosen: 'claude-sonnet-3-7', run: r.run, isRejected, catalog: liveClaude() });
    assert.deepEqual(r.calls, ['sonnet']);
    assert.equal(out.text, 'ok');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].substitutedFrom, 'claude-sonnet-3-7');
    assert.equal(reports[0].id, 'sonnet');
    assert.equal(reports[0].preset, 'claude-code');
    // A live choice is not reported.
    await withModelRepair({ preset: 'claude-code', chosen: 'opus', run: runner().run, isRejected, catalog: liveClaude() });
    assert.equal(reports.length, 1);
  } finally { setModelRepairHook(null); }
});

test('withModelRepair: a model-rejected first turn retries once with the fallback and succeeds', async () => {
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const r = runner({ reject: ['opus'] }); // listed, but the plan does not include it
    const out = await withModelRepair({ preset: 'claude-code', chosen: 'opus', run: r.run, isRejected, catalog: liveClaude() });
    assert.deepEqual(r.calls, ['opus', 'default']);
    assert.equal(out.model, 'default');
    assert.equal(reports.length, 1);
    assert.deepEqual([reports[0].substitutedFrom, reports[0].id, reports[0].fromLabel], ['opus', 'default', 'Opus 5.5']);
  } finally { setModelRepairHook(null); }
});

test('withModelRepair: a seed-only catalog is refreshed after a rejection, then the retry uses the result', async () => {
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const refreshed = [];
    const c = createCatalog([{
      preset: 'x',
      seed: [{ id: 'default', label: 'Default', alias: true }, { id: 'old', label: 'Old' }],
      normalize: () => [],
      discover: async () => { refreshed.push(1); return [{ id: 'default', label: 'Default', alias: true }, { id: 'new', label: 'New' }]; },
    }], { context: () => ({}) });
    const r = runner({ reject: ['old'] });
    await withModelRepair({ preset: 'x', chosen: 'old', run: r.run, isRejected, catalog: c });
    assert.equal(refreshed.length, 1);
    assert.deepEqual(r.calls, ['old', 'default']);
    assert.equal(reports[0].fromLabel, 'Old');
    assert.equal(reports[0].reason, 'retired');
  } finally { setModelRepairHook(null); }
});

test('withModelRepair: a second failure surfaces the original error and reports nothing', async () => {
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const r = runner({ failAlways: true });
    await assert.rejects(
      () => withModelRepair({ preset: 'claude-code', chosen: 'opus', run: r.run, isRejected, catalog: liveClaude() }),
      (e) => e.message === 'model opus rejected',
    );
    assert.deepEqual(r.calls, ['opus', 'default']);
    assert.equal(reports.length, 0);
    // An error that is not a model rejection is never retried.
    const other = runner();
    other.run = async (m) => { other.calls.push(m); throw new Error('boom'); };
    await assert.rejects(() => withModelRepair({ preset: 'claude-code', chosen: 'opus', run: other.run, isRejected, catalog: liveClaude() }), /boom/);
    assert.deepEqual(other.calls, ['opus']);
    // Already on the plan default: nothing to fall back to.
    const def = runner({ failAlways: true });
    await assert.rejects(() => withModelRepair({ preset: 'claude-code', chosen: 'default', run: def.run, isRejected, catalog: liveClaude() }));
    assert.deepEqual(def.calls, ['default']);
  } finally { setModelRepairHook(null); }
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
  const opts = { findClaudeAcp: () => ({ kind: 'bin', binPath: 'x' }), modelCatalog: liveClaude(), cwd: os.tmpdir() };
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  try {
    const out = await askClaudeCode(engine, cfg, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c' } }, opts);
    assert.equal(out.text, 'Hi there.');
    assert.deepEqual(seen, ['sonnet']);
    assert.equal(reports[0].substitutedFrom, 'claude-sonnet-3-7');

    // The agent rejects the model once: the error is flagged and retried with the fallback.
    seen.length = 0;
    const flaky = { prompt: async (o) => { seen.push(o.model); if (o.model === 'opus') throw new Error('Invalid params: unknown model opus'); return { text: 'Back.', model: o.model, stopReason: 'end_turn' }; } };
    const out2 = await askClaudeCode(flaky, { ...cfg, claudeCode: { model: 'opus', effort: 'low' } }, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c2' } }, opts);
    assert.equal(out2.text, 'Back.');
    assert.deepEqual(seen, ['opus', 'default']);
  } finally { setModelRepairHook(null); }
  assert.equal(isClaudeModelError('Invalid params: unknown model x'), true);
  assert.equal(isClaudeModelError('rate limit exceeded'), false);
  assert.equal(isClaudeModelError('Not logged in'), false);
  assert.equal(isAntigravityModelError('model not included in your plan'), true);
  assert.equal(isAntigravityModelError('QUOTA_EXHAUSTED model x'), false);
});

test('resolveAntigravityModel: a stored effort the model does not offer falls back to an offered one', () => {
  const cat = { list: () => ({ models: [{ id: 'm1', label: 'M1', efforts: ['medium', 'high'] }, { id: 'm2', label: 'M2', efforts: ['high'] }] }) };
  assert.deepEqual(resolveAntigravityModel('m1', 'low', cat), { model: 'm1-medium', effort: null });
  assert.deepEqual(resolveAntigravityModel('m1', 'high', cat), { model: 'm1-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('m2', 'low', cat), { model: 'm2-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('m1', '', cat), { model: 'm1', effort: null });
});

test('controller: the stored choice is rewritten after success and the notice shows once until dismissed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-repair-'));
  const prev = env.dataDir;
  env.dataDir = dir;
  t.after(() => { env.dataDir = prev; setModelRepairHook(null); fs.rmSync(dir, { recursive: true, force: true }); });
  saveConfig({ preset: 'antigravity', models: { antigravity: 'gemini-9-ghost' } });
  const controller = createController({ log: () => {} });
  t.after(() => controller.stop());

  const c = liveAgy();
  // Nothing is rewritten while the turn has not succeeded.
  await assert.rejects(() => withModelRepair({ preset: 'antigravity', chosen: 'gemini-9-ghost', run: runner({ failAlways: true }).run, isRejected, catalog: c }));
  assert.equal(loadConfig().models.antigravity, 'gemini-9-ghost');
  assert.equal((await controller.status()).ai.modelNotice, null);

  await withModelRepair({ preset: 'antigravity', chosen: 'gemini-9-ghost', run: runner().run, isRejected, catalog: c });
  assert.equal(loadConfig().models.antigravity, 'default');
  let st = await controller.status();
  assert.equal(st.ai.models.antigravity, 'default');
  assert.equal(st.ai.modelNotice.text, "gemini-9-ghost isn't available any more, now using your plan's default.");

  // The next turn resolves the repaired choice: no second notice, and a late duplicate is ignored.
  await withModelRepair({ preset: 'antigravity', chosen: 'default', run: runner().run, isRejected, catalog: c });
  await withModelRepair({ preset: 'antigravity', chosen: 'gemini-9-ghost', run: runner().run, isRejected, catalog: c });
  assert.equal(loadConfig().models.antigravity, 'default');
  assert.equal(loadConfig().modelNotice.text, st.ai.modelNotice.text);

  controller.dismissModelNotice();
  st = await controller.status();
  assert.equal(st.ai.modelNotice, null);
});
