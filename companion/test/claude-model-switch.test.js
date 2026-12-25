// Tests for issue #112: change the Claude model without an extra one-token request.
// Covers:
// 1. Naming the model in both _meta.claudeCode.options.model and settings.model on new/resume.
// 2. Skipping session/set_config_option(model) when the model already matches.
// 3. Changing model in a running process via session/close + session/resume.
// 4. Continuing the conversation with the right model and effort, retired-model repair,
//    and fresh-session recovery when resume fails.
// 5. Real claude-agent-acp + Claude Code against a local dummy HTTP server (zero network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CLAUDE_ACP_VERSION, askClaudeCode, claudeAcpEntrypoint, claudeAcpSessionParams,
  findClaudeAcp, findNode, isClaudeModelError,
} from '../src/acp/claude.js';
import { createAcpEngine, loadAcpSessions } from '../src/acp/engine.js';
import { createCatalog } from '../src/models/catalog.js';
import { normalize as normalizeClaudeModels } from '../src/models/sources/claude-code.js';
import { setModelRepairHook } from '../src/models/repair.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import { APP_ID, applyPreset, env, loadConfig, roamingDir } from '../src/config.js';
import { runInLang } from '../src/i18n.js';

const readJsonl = (file) => (
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : []
);

// Fake Claude ACP v2 server modeling real claude-agent-acp 0.117.1:
// - Honors _meta.claudeCode.options.model + settings.model on session/new and session/resume
//   (both must be set for the reported currentValue to match without setModel, as in real adapter)
// - Supports session/close + session/resume preserving per-session conversation history
// - Emits async v2 turn completion via state_update idle (including error with errorKind: model_not_found)
const FAKE_CLAUDE_V2_SWITCH = `
import fs from 'node:fs';
const logFile = process.env.FAKE_CLAUDE_SWITCH_LOG;
const stateFile = process.env.FAKE_CLAUDE_SWITCH_STATE;
const ctrlFile = process.env.FAKE_CLAUDE_SWITCH_CTRL;
const record = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n'); };
const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { nextSid: 0, sessions: {} });
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const readCtrl = () => (ctrlFile && fs.existsSync(ctrlFile) ? JSON.parse(fs.readFileSync(ctrlFile, 'utf8')) : {});

const MODEL_LEVELS = {
  'default': ['default', 'low', 'medium', 'high', 'max'],
  'sonnet': ['default', 'low', 'medium', 'high', 'max'],
  'claude-sonnet-4-6': ['default', 'low', 'medium', 'high', 'max'],
  'claude-opus-4-7': ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-4-5-20251001': [],
};

const openSessions = new Map(); // sid -> { model, effort }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

function configOptionsFor(model, effort) {
  const opts = [{
    configId: 'model',
    category: 'model',
    name: 'Model',
    type: 'select',
    currentValue: model,
    options: Object.keys(MODEL_LEVELS).map((id) => ({ value: id, name: id })),
  }];
  if (!Object.hasOwn(MODEL_LEVELS, model)) {
    opts[0].options.push({ value: model, name: model });
  }
  const levels = Object.hasOwn(MODEL_LEVELS, model) ? MODEL_LEVELS[model] : ['default', 'low', 'medium', 'high', 'max'];
  if (levels.length) {
    opts.push({
      configId: 'effort',
      category: 'thought_level',
      name: 'Effort',
      type: 'select',
      currentValue: effort,
      options: levels.map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1) })),
    });
  }
  return opts;
}

function modelFromMeta(params, fallbackModel) {
  const opts = params?._meta?.claudeCode?.options || {};
  const optModel = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : null;
  const setModel = typeof opts.settings?.model === 'string' && opts.settings.model.trim() ? opts.settings.model.trim() : null;
  // Require both options.model and options.settings.model (matching real claude-agent-acp behavior).
  if (optModel && setModel && optModel === setModel) return optModel;
  return fallbackModel;
}

let buf = '';
process.stdin.on('data', (chunk) => {
  buf += String(chunk);
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const ctrl = readCtrl();
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1' },
          capabilities: {
            session: {
              mcp: { acp: {} },
              systemPrompt: { mode: { override: {} } },
              compaction: {},
            },
          },
        },
      });
    } else if (msg.method === 'session/new') {
      const st = readState();
      const sid = 'cl-sw-' + (++st.nextSid);
      const model = modelFromMeta(msg.params, 'default');
      st.sessions[sid] = { model, history: [] };
      writeState(st);
      openSessions.set(sid, { model, effort: 'default' });
      record({ cmd: 'new', sid, options: msg.params?._meta?.claudeCode?.options, model });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: configOptionsFor(model, 'default') } });
    } else if (msg.method === 'session/close') {
      record({ cmd: 'close', sid: msg.params?.sessionId });
      if (ctrl.unsupportedClose) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
        continue;
      }
      openSessions.delete(msg.params?.sessionId);
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/resume') {
      const sid = msg.params?.sessionId;
      const st = readState();
      record({ cmd: 'resume', sid, options: msg.params?._meta?.claudeCode?.options, wasOpen: openSessions.has(sid) });
      if (ctrl.failResume || !st.sessions[sid]) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'No conversation found with session ID: ' + sid } });
        continue;
      }
      if (ctrl.rejectModelOnResume && msg.params?._meta?.claudeCode?.options?.model === ctrl.rejectModelOnResume) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: unknown model ' + ctrl.rejectModelOnResume } });
        continue;
      }
      const prevModel = st.sessions[sid].model || 'default';
      const model = modelFromMeta(msg.params, prevModel);
      st.sessions[sid].model = model;
      writeState(st);
      openSessions.set(sid, { model, effort: 'default' });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: configOptionsFor(model, 'default') } });
    } else if (msg.method === 'session/set_config_option') {
      const sid = msg.params?.sessionId;
      const sess = openSessions.get(sid) || { model: 'default', effort: 'default' };
      record({ cmd: 'set_config_option', sid, configId: msg.params?.configId, type: msg.params?.type, value: msg.params?.value });
      if (msg.params?.configId === 'model') {
        sess.model = msg.params.value;
        const st = readState();
        if (st.sessions[sid]) { st.sessions[sid].model = sess.model; writeState(st); }
      } else if (msg.params?.configId === 'effort') {
        sess.effort = msg.params.value;
      }
      openSessions.set(sid, sess);
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptionsFor(sess.model, sess.effort) } });
    } else if (msg.method === 'session/prompt') {
      const sid = msg.params?.sessionId;
      const sess = openSessions.get(sid) || { model: 'default', effort: 'default' };
      const st = readState();
      const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
      const turnsBefore = st.sessions[sid]?.history?.length || 0;
      record({ cmd: 'prompt', sid, model: sess.model, effort: sess.effort, turnsBefore });
      const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } });
      send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'm-' + (turnsBefore + 1) } });
      update({ sessionUpdate: 'state_update', state: 'running', background: [] });
      if (String(sess.model).includes('retired')) {
        update({
          sessionUpdate: 'state_update',
          state: 'idle',
          stopReason: 'error',
          error: {
            code: -32603,
            message: "Internal error: There's an issue with the selected model (" + sess.model + "). It may not exist or you may not have access to it.",
            data: { errorKind: 'model_not_found' },
          },
          background: [],
        });
        continue;
      }
      if (st.sessions[sid]) {
        st.sessions[sid].history.push({ q: text, model: sess.model, effort: sess.effort });
        writeState(st);
      }
      const effectiveEffort = (MODEL_LEVELS[sess.model] || []).length ? sess.effort : 'none';
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'model=' + sess.model + ' effort=' + effectiveEffort + ' history=' + turnsBefore },
      });
      update({
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 50, outputTokens: 8 },
      });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function makeClaudeCatalog() {
  const models = [
    {
      id: 'default',
      label: "Your plan's default",
      alias: true,
      effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'medium',
    },
    {
      id: 'sonnet',
      label: 'Sonnet 4.6',
      alias: true,
      effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'medium',
    },
    {
      id: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'medium',
    },
    {
      id: 'claude-opus-4-7',
      label: 'Claude Opus 4.7',
      effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'Xhigh' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'xhigh',
    },
    {
      id: 'claude-haiku-4-5-20251001',
      label: 'Claude Haiku 4.5',
      effortLevels: [],
    },
  ];
  return createCatalog([{
    preset: 'claude-code',
    discoverOnStartup: true,
    defaultChoice: 'sonnet',
    matchAlias: true,
    normalize: (opts) => {
      const mOpt = Array.isArray(opts) ? opts.find((o) => o.category === 'model') : null;
      return (mOpt?.options || []).map((o) => ({ id: o.value, label: o.name, ...(o.value === 'default' || o.value === 'sonnet' ? { alias: true } : {}) }));
    },
    discover: async () => models,
    seed: models,
  }]);
}

function makeClaudeConfig(dir, model, extra = {}) {
  const cfg = applyPreset({
    ...loadConfig(path.join(dir, 'none.json')),
    preset: 'claude-code',
    models: { 'claude-code': model },
    timeoutMs: 20000,
    ...extra,
  });
  cfg.claudeCode = { ...cfg.claudeCode, bin: path.join(dir, 'no-cli.exe'), model };
  return cfg;
}

async function setupSwitchHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-cl-sw-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');

  const script = path.join(dir, 'fake-claude-v2.mjs');
  fs.writeFileSync(script, FAKE_CLAUDE_V2_SWITCH);
  const logFile = path.join(dir, 'calls.jsonl');
  const stateFile = path.join(dir, 'state.json');
  const ctrlFile = path.join(dir, 'ctrl.json');
  process.env.FAKE_CLAUDE_SWITCH_LOG = logFile;
  process.env.FAKE_CLAUDE_SWITCH_STATE = stateFile;
  process.env.FAKE_CLAUDE_SWITCH_CTRL = ctrlFile;

  const cat = makeClaudeCatalog();
  await cat.refresh('claude-code', { contextOverride: {} });
  const almanac = createForeverAlmanac({ autoStart: false });
  const engine = createAcpEngine({
    storeFile: path.join(dir, 'acp-sessions.json'),
    idleTimeoutMs: 60000,
    catalog: cat,
  });

  t.after(async () => {
    await engine.close();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_CLAUDE_SWITCH_LOG;
    delete process.env.FAKE_CLAUDE_SWITCH_STATE;
    delete process.env.FAKE_CLAUDE_SWITCH_CTRL;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* a handle still closing */ }
  });

  const makeCfg = (model) => makeClaudeConfig(dir, model);
  const acpOpts = {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    almanac,
    modelCatalog: cat,
    cwd: dir,
  };
  const setCtrl = (obj) => fs.writeFileSync(ctrlFile, JSON.stringify(obj));

  return { dir, engine, cat, logFile, makeCfg, acpOpts, setCtrl };
}

test('claudeAcpSessionParams names the model in both options.model and options.settings.model', () => {
  const withFull = claudeAcpSessionParams({
    anchoredPrefix: 'You are Fizzi.',
    webSearch: true,
    cwd: 'C:\\sandbox',
    mcpServers: [],
    model: 'claude-opus-4-7',
  });
  assert.deepEqual(withFull._meta.claudeCode.options, {
    strictMcpConfig: true,
    settingSources: [],
    tools: ['WebSearch', 'WebFetch'],
    model: 'claude-opus-4-7',
    settings: { model: 'claude-opus-4-7' },
  });

  const withDefault = claudeAcpSessionParams({
    anchoredPrefix: 'You are Fizzi.',
    webSearch: false,
    cwd: 'C:\\sandbox',
    model: 'default',
  });
  assert.equal(withDefault._meta.claudeCode.options.model, 'default');
  assert.deepEqual(withDefault._meta.claudeCode.options.settings, { model: 'default' });

  const omitted = claudeAcpSessionParams({
    anchoredPrefix: 'You are Fizzi.',
    webSearch: false,
    cwd: 'C:\\sandbox',
  });
  assert.equal('model' in omitted._meta.claudeCode.options, false);
  assert.equal('settings' in omitted._meta.claudeCode.options, false);
});

test('claude-code normalize() drops ephemeral currentValue-only rows injected for unlisted or pinned models', () => {
  const baseRows = [
    { value: 'default', name: 'Default (recommended)', description: 'Opus' },
    { value: 'opus', name: 'Opus 5.6', description: 'For complex work' },
    { value: 'sonnet', name: 'Sonnet 5.6', description: 'Most efficient' },
  ];
  const withSynthetic = normalizeClaudeModels([{
    configId: 'model',
    category: 'model',
    currentValue: 'claude-retired-4-1',
    options: [...baseRows, { value: 'claude-retired-4-1', name: 'claude-retired-4-1' }],
  }]);
  assert.deepEqual(withSynthetic.map((m) => m.id), ['default', 'opus', 'sonnet']);

  const withPinnedOlder = normalizeClaudeModels([{
    configId: 'model',
    category: 'model',
    currentValue: 'claude-opus-4-6',
    options: [...baseRows, { value: 'claude-opus-4-6', name: 'Opus 4.6', description: 'Newer version available · select Opus for Opus 5.6' }],
  }]);
  assert.deepEqual(withPinnedOlder.map((m) => m.id), ['default', 'opus', 'sonnet']);

  // A genuinely listed full model with its normal description is preserved.
  const withListedFull = normalizeClaudeModels([{
    configId: 'model',
    category: 'model',
    currentValue: 'claude-opus-4-6',
    options: [...baseRows, { value: 'claude-opus-4-6', name: 'Opus 4.6', description: 'Best for everyday, complex tasks' }],
  }]);
  assert.deepEqual(withListedFull.map((m) => m.id), ['default', 'opus', 'sonnet', 'claude-opus-4-6']);
});

test('Claude ACP skips set_config_option(model) on new session and cross-process resume (same or other model) when model already matches', async (t) => {
  const { engine, logFile, makeCfg, acpOpts } = await setupSwitchHarness(t);
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };

  // 1. New session with full model name: model named in session/new, zero set_config_option(model).
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 1' }],
    { id: 't1', chat: { id: 'c1', effort: 'high' }, question: 'Turn 1', context: ctx },
    acpOpts,
  ));
  assert.equal(r1.text, 'model=claude-opus-4-7 effort=high history=0');
  assert.equal(r1.telemetry.effort, 'high');

  // 2. Cross-process resume with the SAME full model name: zero set_config_option(model).
  await engine.close();
  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 2' }],
    { id: 't2', lastTurnId: 't1', chat: { id: 'c1', effort: 'low' }, question: 'Turn 2', context: ctx },
    acpOpts,
  ));
  assert.equal(r2.text, 'model=claude-opus-4-7 effort=low history=1');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);

  // 3. Cross-process resume with ANOTHER full model name: zero set_config_option(model), effort re-checked.
  await engine.close();
  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-sonnet-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 3' }],
    { id: 't3', lastTurnId: 't2', chat: { id: 'c1', effort: 'xhigh' }, question: 'Turn 3', context: ctx },
    acpOpts,
  ));
  assert.equal(r3.text, 'model=claude-sonnet-4-6 effort=default history=2');
  assert.equal(r3.telemetry.effort, 'medium');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);

  const calls = readJsonl(logFile);
  const modelSwitches = calls.filter((c) => c.cmd === 'set_config_option' && c.configId === 'model');
  assert.equal(modelSwitches.length, 0, 'model was already matched via session/new and session/resume options');
  const effortSets = calls.filter((c) => c.cmd === 'set_config_option' && c.configId === 'effort');
  assert.deepEqual(effortSets.map((c) => c.value), ['high', 'low', 'default']);
});

test('Claude ACP changes model in a running process via session/close + session/resume without set_config_option(model)', async (t) => {
  const { engine, logFile, makeCfg, acpOpts } = await setupSwitchHarness(t);
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };

  // Turn 1: start on claude-opus-4-7 at xhigh.
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 1' }],
    { id: 't1', chat: { id: 'c1', effort: 'xhigh' }, question: 'Turn 1', context: ctx },
    acpOpts,
  ));
  assert.equal(r1.text, 'model=claude-opus-4-7 effort=xhigh history=0');
  assert.equal(r1.telemetry.effort, 'xhigh');

  // Turn 2: same model, different effort -> reuses warm session directly (no close/resume).
  const beforeT2 = readJsonl(logFile).length;
  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 2' }],
    { id: 't2', lastTurnId: 't1', chat: { id: 'c1', effort: 'low' }, question: 'Turn 2', context: ctx },
    acpOpts,
  ));
  assert.equal(r2.text, 'model=claude-opus-4-7 effort=low history=1');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);
  const t2Calls = readJsonl(logFile).slice(beforeT2);
  assert.equal(t2Calls.some((c) => c.cmd === 'close' || c.cmd === 'resume'), false);

  // Turn 3: change model to claude-sonnet-4-6 (same running process) -> session/close then session/resume!
  const beforeT3 = readJsonl(logFile).length;
  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-sonnet-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 3' }],
    { id: 't3', lastTurnId: 't2', chat: { id: 'c1', effort: 'xhigh' }, question: 'Turn 3', context: ctx },
    acpOpts,
  ));
  assert.equal(r3.text, 'model=claude-sonnet-4-6 effort=default history=2');
  assert.equal(r3.telemetry.effort, 'medium');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);
  const t3Calls = readJsonl(logFile).slice(beforeT3);
  assert.deepEqual(
    t3Calls.map((c) => c.cmd),
    ['close', 'resume', 'set_config_option', 'prompt'],
    'close -> resume(new model) -> set effort -> prompt',
  );
  assert.equal(t3Calls[0].sid, r1.telemetry.sessionId);
  assert.equal(t3Calls[1].wasOpen, false, 'session was closed before session/resume');
  assert.equal(t3Calls[1].options.model, 'claude-sonnet-4-6');
  assert.deepEqual(t3Calls[1].options.settings, { model: 'claude-sonnet-4-6' });
  assert.equal(t3Calls[2].configId, 'effort');
  assert.equal(t3Calls[2].value, 'default');

  // Turn 4: change model to 'default' (explicit selectable option on Claude) -> close + resume with 'default'.
  const beforeT4 = readJsonl(logFile).length;
  const r4 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('default'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 4' }],
    { id: 't4', lastTurnId: 't3', chat: { id: 'c1', effort: 'high' }, question: 'Turn 4', context: ctx },
    acpOpts,
  ));
  assert.equal(r4.text, 'model=default effort=high history=3');
  assert.equal(r4.telemetry.effort, 'high');
  assert.equal(r4.telemetry.sessionId, r1.telemetry.sessionId);
  const t4Calls = readJsonl(logFile).slice(beforeT4);
  assert.deepEqual(t4Calls.map((c) => c.cmd), ['close', 'resume', 'set_config_option', 'prompt']);
  assert.equal(t4Calls[1].options.model, 'default');
  assert.deepEqual(t4Calls[1].options.settings, { model: 'default' });

  // Turn 5: change model to Haiku 4.5 (no effort levels) -> close + resume, no effort option sent.
  const beforeT5 = readJsonl(logFile).length;
  const r5 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-haiku-4-5-20251001'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 5' }],
    { id: 't5', lastTurnId: 't4', chat: { id: 'c1', effort: 'high' }, question: 'Turn 5', context: ctx },
    acpOpts,
  ));
  assert.equal(r5.text, 'model=claude-haiku-4-5-20251001 effort=none history=4');
  assert.equal(r5.telemetry.effort, null);
  assert.equal(r5.telemetry.sessionId, r1.telemetry.sessionId);
  const t5Calls = readJsonl(logFile).slice(beforeT5);
  assert.deepEqual(t5Calls.map((c) => c.cmd), ['close', 'resume', 'prompt']);

  // Across all 5 turns, ZERO set_config_option(model) calls were ever made!
  const allCalls = readJsonl(logFile);
  assert.equal(allCalls.filter((c) => c.cmd === 'set_config_option' && c.configId === 'model').length, 0);
});

test('Claude ACP repairs rejected/retired models on both fresh and warm model changes without polluting the live catalog', async (t) => {
  const { engine, cat, logFile, makeCfg, acpOpts, setCtrl } = await setupSwitchHarness(t);
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };
  const reports = [];
  setModelRepairHook((r) => reports.push(r));
  t.after(() => setModelRepairHook(null));

  // 1. Fresh session with retired/unlisted model: v2 state_update error triggers withModelRepair.
  const rFresh = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-retired-4-1'), 'You are Fizzi.', [{ role: 'user', content: 'Hi' }],
    { id: 'rf1', chat: { id: 'c-fresh', effort: 'xhigh' }, question: 'Hi', context: ctx },
    acpOpts,
  ));
  assert.equal(rFresh.text, 'model=default effort=default history=0');
  assert.equal(rFresh.telemetry.effort, 'medium');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].substitutedFrom, 'claude-retired-4-1');
  assert.equal(reports[0].id, 'default');
  assert.equal(
    cat.list('claude-code').models.some((m) => m.id === 'claude-retired-4-1'),
    false,
    'rejected synthetic model must not remain in the live catalog',
  );

  // 2. Warm session model change to retired model (rejected at prompt via state_update error):
  // repairs to default while keeping the same conversation (history=1, same sessionId)!
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 1' }],
    { id: 'rw1', chat: { id: 'c-warm', effort: 'high' }, question: 'Turn 1', context: ctx },
    acpOpts,
  ));
  assert.equal(r1.text, 'model=claude-opus-4-7 effort=high history=0');

  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-retired-4-1'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 2' }],
    { id: 'rw2', lastTurnId: 'rw1', chat: { id: 'c-warm', effort: 'high' }, question: 'Turn 2', context: ctx },
    acpOpts,
  ));
  assert.equal(r2.text, 'model=default effort=high history=1');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(cat.list('claude-code').models.some((m) => m.id === 'claude-retired-4-1'), false);

  // 3. Warm session model change where session/resume itself throws a model rejection error:
  // must NOT quarantine the healthy session; retry resumes the same sessionId on fallback!
  setCtrl({ rejectModelOnResume: 'claude-retired-5-0' });
  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-retired-5-0'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 3' }],
    { id: 'rw3', lastTurnId: 'rw2', chat: { id: 'c-warm', effort: 'low' }, question: 'Turn 3', context: ctx },
    acpOpts,
  ));
  setCtrl({});
  assert.equal(r3.text, 'model=default effort=low history=2');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);

  // Also verify errorKind: 'model_not_found' is recognized directly by isClaudeModelError.
  assert.equal(isClaudeModelError({ message: 'Internal error', data: { errorKind: 'model_not_found' } }), true);
  assert.equal(readJsonl(logFile).filter((c) => c.cmd === 'set_config_option' && c.configId === 'model').length, 0);
});

test('Claude ACP recovers cleanly when session/resume fails on a warm model change, and falls back when session/close is unsupported', async (t) => {
  const { dir, engine, logFile, makeCfg, acpOpts, setCtrl } = await setupSwitchHarness(t);
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };
  const storeFile = path.join(dir, 'acp-sessions.json');

  // 1. Turn 1 on claude-opus-4-7.
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 1' }],
    { id: 'rf-1', chat: { id: 'c-rec', effort: 'high' }, question: 'Turn 1', context: ctx },
    acpOpts,
  ));

  // 2. Model change when session/resume fails -> quarantines old session and recovers with fresh session/new on new model!
  setCtrl({ failResume: true });
  const beforeRec = readJsonl(logFile).length;
  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-sonnet-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 2' }],
    {
      id: 'rf-2',
      lastTurnId: 'rf-1',
      chat: { id: 'c-rec', effort: 'low' },
      history: [{ q: 'Turn 1', a: r1.text }],
      question: 'Turn 2',
      context: ctx,
    },
    acpOpts,
  ));
  setCtrl({});
  assert.notEqual(r2.telemetry.sessionId, r1.telemetry.sessionId, 'recovered with a fresh session');
  assert.equal(r2.text, 'model=claude-sonnet-4-6 effort=low history=0');
  assert.equal(r2.telemetry.effort, 'low');
  assert.equal(r2.telemetry.session.isNew, true);
  assert.equal(r2.telemetry.context.historyTurns, 1, 'fresh recovery re-seeded conversation history');
  const persisted = loadAcpSessions(storeFile);
  assert.ok(persisted.quarantined.some((q) => q.sessionId === r1.telemetry.sessionId));
  const recCalls = readJsonl(logFile).slice(beforeRec);
  assert.deepEqual(recCalls.map((c) => c.cmd), ['close', 'resume', 'new', 'set_config_option', 'prompt']);
  assert.equal(recCalls[2].options.model, 'claude-sonnet-4-6');
  assert.deepEqual(recCalls[2].options.settings, { model: 'claude-sonnet-4-6' });

  // 3. Server without session/close (-32601) falls back cleanly to in-place set_config_option(model).
  setCtrl({ unsupportedClose: true });
  const beforeFallback = readJsonl(logFile).length;
  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Turn 3' }],
    { id: 'rf-3', lastTurnId: 'rf-2', chat: { id: 'c-rec', effort: 'xhigh' }, question: 'Turn 3', context: ctx },
    acpOpts,
  ));
  setCtrl({});
  assert.equal(r3.telemetry.sessionId, r2.telemetry.sessionId);
  assert.equal(r3.text, 'model=claude-opus-4-7 effort=xhigh history=1');
  const fbCalls = readJsonl(logFile).slice(beforeFallback);
  assert.ok(fbCalls.some((c) => c.cmd === 'close'));
  assert.ok(fbCalls.some((c) => c.cmd === 'set_config_option' && c.configId === 'model' && c.value === 'claude-opus-4-7'));
});

function findInstalledClaudeAdapterForLocalServerTest() {
  const direct = findClaudeAcp();
  if (direct?.kind === 'script') return direct;
  const nodePath = findNode();
  if (!nodePath) return null;
  const packagedEntry = claudeAcpEntrypoint(
    path.join(roamingDir(), APP_ID, 'tools', 'claude-acp', DEFAULT_CLAUDE_ACP_VERSION),
  );
  if (fs.existsSync(packagedEntry)) {
    return { kind: 'script', nodePath, scriptPath: packagedEntry, version: DEFAULT_CLAUDE_ACP_VERSION, source: 'managed' };
  }
  return null;
}

test('local server: real claude-agent-acp has zero extra one-token requests across new, resume (same/other), warm model change, repair, and resume failure', async (t) => {
  const installed = findInstalledClaudeAdapterForLocalServerTest();
  if (!installed) {
    t.skip('claude-agent-acp is not installed on this machine');
    return;
  }

  const requests = [];
  let msgSeq = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* non-json */ }
      const model = body?.model || 'claude-sonnet-4-6';
      requests.push({
        url: req.url,
        model,
        max_tokens: body?.max_tokens ?? null,
        msgCount: Array.isArray(body?.messages) ? body.messages.length : 0,
        effort: body?.output_config?.effort ?? null,
        systemText: Array.isArray(body?.system)
          ? body.system.map((b) => b?.text || '').join('\n')
          : String(body?.system || ''),
      });

      if (String(req.url || '').includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      if (String(model).includes('retired')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'not_found_error', message: `model: ${model}` },
        }));
        return;
      }

      const id = `msg_local_${++msgSeq}`;
      const reply = `Local reply (${model}, msgs=${Array.isArray(body?.messages) ? body.messages.length : 0})`;
      if (body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        res.write(ev('message_start', {
          type: 'message_start',
          message: {
            id, type: 'message', role: 'assistant', content: [], model,
            stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
          },
        }));
        res.write(ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
        res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } }));
        res.write(ev('content_block_stop', { type: 'content_block_stop', index: 0 }));
        res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }));
        res.write(ev('message_stop', { type: 'message_stop' }));
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id, type: 'message', role: 'assistant', model,
          content: [{ type: 'text', text: reply }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-cl-real-'));
  const claudeConfigDir = path.join(dir, 'claude-config');
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');

  const envKeys = [
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
  ];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-dummy-local-test-key';
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';

  const cat = createCatalog();
  const almanac = createForeverAlmanac({ autoStart: false });
  const engine = createAcpEngine({
    storeFile: path.join(dir, 'acp-sessions.json'),
    idleTimeoutMs: 60000,
    catalog: cat,
  });

  t.after(async () => {
    await engine.close();
    srv.close();
    env.dataDir = prevDataDir;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* a handle still closing */ }
  });

  const makeCfg = (model) => makeClaudeConfig(dir, model, { webSearch: false, timeoutMs: 30000 });
  const acpOpts = {
    findClaudeAcp: () => installed,
    almanac,
    modelCatalog: cat,
    cwd: dir,
  };
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };

  const takeRequests = () => requests.splice(0, requests.length);
  const oneTokenRequests = (list) => list.filter((r) => r.max_tokens === 1);
  const mainTurnRequests = (list) => list.filter((r) => !/naming a coding session/i.test(r.systemText) && r.max_tokens !== 1);

  // 1. New session with a full model name (claude-opus-4-6, effort high).
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Remember AZEROTH' }],
    { id: 'lt1', chat: { id: 'lc1', effort: 'high' }, question: 'Remember AZEROTH', context: ctx },
    acpOpts,
  ));
  const reqs1 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs1), [], 'no extra one-token request on new session');
  assert.equal(mainTurnRequests(reqs1).at(-1)?.model, 'claude-opus-4-6');
  assert.equal(mainTurnRequests(reqs1).at(-1)?.effort, 'high');

  // 2. Cross-process resume with the SAME full model name (claude-opus-4-6, effort low).
  await engine.close();
  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Same model follow-up' }],
    { id: 'lt2', lastTurnId: 'lt1', chat: { id: 'lc1', effort: 'low' }, question: 'Same model follow-up', context: ctx },
    acpOpts,
  ));
  const reqs2 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs2), [], 'no extra one-token request on resume with same model');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(mainTurnRequests(reqs2).at(-1)?.model, 'claude-opus-4-6');
  assert.equal(mainTurnRequests(reqs2).at(-1)?.effort, 'low');
  assert.ok(mainTurnRequests(reqs2).at(-1)?.msgCount >= 3, 'conversation continued after same-model resume');

  // 3. Cross-process resume with ANOTHER full model name (claude-sonnet-4-6, effort medium).
  await engine.close();
  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-sonnet-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Other model resume' }],
    { id: 'lt3', lastTurnId: 'lt2', chat: { id: 'lc1', effort: 'medium' }, question: 'Other model resume', context: ctx },
    acpOpts,
  ));
  const reqs3 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs3), [], 'no extra one-token request on resume with another model');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(mainTurnRequests(reqs3).at(-1)?.model, 'claude-sonnet-4-6');
  assert.equal(mainTurnRequests(reqs3).at(-1)?.effort, 'medium');
  assert.ok(mainTurnRequests(reqs3).at(-1)?.msgCount >= 5, 'conversation continued after other-model resume');

  // 4. Model change in a RUNNING process (claude-sonnet-4-6 -> claude-opus-4-6, effort high).
  const r4 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Warm model switch' }],
    { id: 'lt4', lastTurnId: 'lt3', chat: { id: 'lc1', effort: 'high' }, question: 'Warm model switch', context: ctx },
    acpOpts,
  ));
  const reqs4 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs4), [], 'no extra one-token request on warm model change');
  assert.equal(r4.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(mainTurnRequests(reqs4).at(-1)?.model, 'claude-opus-4-6');
  assert.equal(mainTurnRequests(reqs4).at(-1)?.effort, 'high');
  assert.ok(mainTurnRequests(reqs4).at(-1)?.msgCount >= 7, 'conversation continued after warm model change');

  // 4b. Model change in a RUNNING process back to 'default' -> zero extra one-token requests, conversation continues!
  const r4b = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('default'), 'You are Fizzi.', [{ role: 'user', content: 'Switch back to default' }],
    { id: 'lt4b', lastTurnId: 'lt4', chat: { id: 'lc1', effort: 'low' }, question: 'Switch back to default', context: ctx },
    acpOpts,
  ));
  const reqs4b = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs4b), [], 'no extra one-token request when switching back to default');
  assert.equal(r4b.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(mainTurnRequests(reqs4b).at(-1)?.effort, 'low');
  assert.ok(mainTurnRequests(reqs4b).at(-1)?.msgCount >= 9, 'conversation continued after switch back to default');

  // 5. Rejected/retired model is still repaired cleanly against the real adapter.
  const rRep = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-retired-4-1'), 'You are Fizzi.', [{ role: 'user', content: 'Retired model' }],
    { id: 'lt5', chat: { id: 'lc-retired' }, question: 'Retired model', context: ctx },
    acpOpts,
  ));
  const reqs5 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs5), [], 'no extra one-token request during retired model repair');
  assert.match(rRep.text, /Local reply/);
  assert.equal(cat.list('claude-code').models.some((m) => m.id === 'claude-retired-4-1'), false);

  // 6. Resume failure on a warm model change (deleted transcript) recovers cleanly with a fresh session.
  fs.rmSync(path.join(claudeConfigDir, 'projects'), { recursive: true, force: true });
  const rRec = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-sonnet-4-6'), 'You are Fizzi.', [{ role: 'user', content: 'Recover after lost transcript' }],
    {
      id: 'lt6',
      lastTurnId: 'lt4b',
      chat: { id: 'lc1', effort: 'low' },
      history: [{ q: 'Remember AZEROTH', a: r1.text }],
      question: 'Recover after lost transcript',
      context: ctx,
    },
    acpOpts,
  ));
  const reqs6 = takeRequests();
  assert.deepEqual(oneTokenRequests(reqs6), [], 'no extra one-token request during resume-failure recovery');
  assert.notEqual(rRec.telemetry.sessionId, r1.telemetry.sessionId);
  assert.equal(rRec.telemetry.session.isNew, true);
  assert.equal(mainTurnRequests(reqs6).at(-1)?.model, 'claude-sonnet-4-6');
  assert.equal(mainTurnRequests(reqs6).at(-1)?.effort, 'low');
});
