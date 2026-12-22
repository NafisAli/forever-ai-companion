// Antigravity CLI (Google account / Google AI plan) as the AI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_CODE_REDIRECT_URI, ANTIGRAVITY_NOTE, antigravityAcpArgs, antigravityAuthStatus,
  antigravityLoginArgs, antigravityLoginState, antigravityProfileDir, antigravityUsage,
  cancelAntigravityLogin, classifyAntigravityResult, cleanAntigravityEnv, fallbackAntigravityEffort,
  findAntigravity, friendlyAntigravityError, friendlyAntigravityLoginError, isAntigravityAuthError,
  parseAntigravityAuthStatus, parseAntigravityAuthUrl, parseAntigravityLoginCode, parseAntigravityModels,
  resetAntigravityAuthCache, resolveAntigravityModel, startAntigravityLogin,
  stopAntigravityLogin, submitAntigravityLoginCode,
} from '../src/acp/antigravity.js';
import { ROOT, applyPreset, canSearch, env, loadConfig } from '../src/config.js';
import modelCatalog from '../src/models/catalog.js';
import { runInLang, t } from '../src/i18n.js';
import {
  ask, cancelActiveTurn, closeProviderSessions, sandboxDir, splitSystemDetails,
} from '../src/providers/index.js';
import { loadAcpSessions } from '../src/acp/engine.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';

const isWin = process.platform === 'win32';

test('model and effort resolution maps bare models and keeps explicit slugs', () => {
  assert.deepEqual(resolveAntigravityModel('default', 'low'), { model: null, effort: 'low' });
  assert.deepEqual(resolveAntigravityModel('default', ''), { model: null, effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-hydrogen', 'low'), { model: 'gemini-4-hydrogen-low', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-neon', 'high'), { model: 'gemini-4-neon-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-carbon', 'medium'), { model: 'gemini-4-carbon-medium', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-3.8-flash', 'low'), { model: 'gemini-3.8-flash-low', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-3.8-flash', 'high'), { model: 'gemini-3.8-flash-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-argon', 'low'), { model: 'gemini-4-argon-low', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-hydrogen-xhigh', 'low'), { model: 'gemini-4-hydrogen-xhigh', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-pro-orchestrator-neon', 'low'), { model: 'gemini-pro-orchestrator-neon', effort: null });

  assert.equal(fallbackAntigravityEffort("Effort isn't adjustable for Orchestrator (Neon).", 'low'), null);
  assert.equal(fallbackAntigravityEffort('Thinking level "low" is not offered for model "Orchestrator (Neon)"', 'low'), null);
  assert.equal(fallbackAntigravityEffort('Thinking level "low" is not offered for model "Gemini 3.8 Flash"', 'low', ['medium', 'high']), 'medium');
  assert.equal(fallbackAntigravityEffort('Thinking level "low" is not available without an active model', 'low'), null);
  assert.equal(fallbackAntigravityEffort('gemini-3.8-flash has no "low" effort (available: medium, high)', 'low'), 'medium');
  assert.equal(fallbackAntigravityEffort('x has no "max" effort (available: low, medium, high)', 'max'), 'low');
  assert.equal(fallbackAntigravityEffort('rate limit exceeded', 'low'), undefined);
});

test('catalog labels (seed and adapter naming rule) format Gemini, Orchestrator and Claude variants', () => {
  assert.equal(modelCatalog.label('antigravity', 'default'), null);
  assert.equal(modelCatalog.label('antigravity', ''), null);
  assert.equal(modelCatalog.label('antigravity', 'gemini-4-hydrogen-low'), 'Gemini 4 Hydrogen');
  assert.equal(modelCatalog.label('antigravity', 'gemini-4-neon-xhigh'), 'Gemini 4 Neon');
  assert.equal(modelCatalog.label('antigravity', 'gemini-3.8-flash-medium'), 'Gemini 3.8 Flash');
  assert.equal(modelCatalog.label('antigravity', 'gemini-pro-orchestrator'), 'Orchestrator');
  assert.equal(modelCatalog.label('antigravity', 'gemini-pro-orchestrator-g1-pro'), 'Orchestrator (Argon)');
  assert.equal(modelCatalog.label('antigravity', 'gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)');
  assert.equal(modelCatalog.label('antigravity', 'claude-sonnet-5-5'), 'Claude Sonnet 5.5');
});

test('isolated Antigravity args, env stripping, usage, quota-refusal classification, and localized errors', () => {
  const customProfile = path.join('C:\\temp', 'agy-profile');
  assert.deepEqual(antigravityAcpArgs({}, { profileDir: customProfile }), [
    'acp', '--stdio', '--gemini-dir', customProfile, '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false',
  ]);
  assert.deepEqual(antigravityAcpArgs({ useDefaultProfile: true, extraArgs: ['--sandbox'] }, { profileDir: customProfile }), [
    'acp', '--stdio', '--sandbox',
  ]);
  assert.deepEqual(antigravityLoginArgs({ useDefaultProfile: false }, { mode: 'code', profileDir: customProfile }), [
    'acp', '--login', '--gemini-dir', customProfile, '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false',
  ]);

  const cleaned = cleanAntigravityEnv({
    PATH: 'C:\\bin',
    ANTIGRAVITY_TOKEN: 'secret',
    GEMINI_API_KEY: 'gem-secret',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22',
    SSH_TTY: '/dev/pts/0',
  });
  assert.equal(cleaned.PATH, 'C:\\bin');
  assert.equal(cleaned.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal('ANTIGRAVITY_TOKEN' in cleaned, false);
  assert.equal('GEMINI_API_KEY' in cleaned, false);
  assert.equal('AGY_ACP_FORCE_FILE_STORAGE' in cleaned, false);
  assert.equal('AGY_CLI_FORCE_FILE_TOKEN_STORAGE' in cleaned, false);
  assert.equal('SSH_CONNECTION' in cleaned, false);
  assert.equal('SSH_TTY' in cleaned, false);

  assert.equal(isAntigravityAuthError({ code: -32000, message: 'Authentication required' }), true);
  assert.equal(isAntigravityAuthError('Please sign in'), true);
  assert.equal(isAntigravityAuthError('HTTP 401 Unauthorized'), true);
  assert.equal(isAntigravityAuthError('rate limit exceeded'), false);

  // QUOTA_EXHAUSTED coinciding with stopReason='refusal' or empty text classifies as antigravityLimit, not generic refused.
  assert.throws(
    () => runInLang('en', () => classifyAntigravityResult({ stopReason: 'refusal', text: '', diagnostics: 'Error: QUOTA_EXHAUSTED' })),
    /Google AI plan's usage limit/,
  );
  assert.throws(
    () => runInLang('en', () => classifyAntigravityResult({ stopReason: 'end_turn', text: 'QUOTA_EXHAUSTED: try later', diagnostics: '' })),
    /Google AI plan's usage limit/,
  );
  assert.throws(
    () => runInLang('en', () => classifyAntigravityResult({ stopReason: 'refusal', text: '', diagnostics: '' })),
    /declined/,
  );

  // ACP camelCase Gemini usage vs Claude-style uncached inputTokens.
  assert.deepEqual(
    antigravityUsage({ inputTokens: 10415, outputTokens: 657, thoughtTokens: 616, cachedReadTokens: 8113, totalTokens: 11072 }),
    { input: 10415, cached: 8113, output: 657 },
  );
  assert.deepEqual(
    antigravityUsage({ inputTokens: 10000, cachedReadTokens: 5000, outputTokens: 100, thoughtTokens: 50, totalTokens: 15100 }),
    { input: 15000, cached: 5000, output: 100 },
  );
  assert.deepEqual(
    antigravityUsage({ inputTokens: 278, outputTokens: 4, thoughtTokens: 12, cachedReadTokens: 30214 }),
    { input: 30492, cached: 30214, output: 12 },
  );
  assert.equal(antigravityUsage(null), null);

  // Legacy model-line helpers.
  const modelsJson = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'gemini-4-neon-high\tGemini 4 Neon (High)\n',
    command: { name: 'models', data: { models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }] } },
  });
  assert.deepEqual(parseAntigravityModels(modelsJson), [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  assert.deepEqual(parseAntigravityAuthStatus(0, modelsJson, ''), {
    loggedIn: true,
    models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
  });

  assert.match(runInLang('en', () => friendlyAntigravityError('Please sign in')), /Sign in/);
  assert.match(runInLang('es', () => friendlyAntigravityError('Authentication required')), /Iniciar sesión/);
  assert.match(runInLang('en', () => friendlyAntigravityError('weekly rate limit reached')), /usage limit/);
  assert.match(runInLang('es', () => friendlyAntigravityError('429 quota exceeded')), /límite de uso/);
  assert.match(runInLang('en', () => friendlyAntigravityError('invalid model selection (--model "x")')), /does not include/);
  assert.match(runInLang('en', () => friendlyAntigravityError('Unknown model ID: gemini-4-neon')), /does not include/);
  assert.match(runInLang('en', () => friendlyAntigravityError('"gemini-4-neon" is unavailable')), /does not include/);
  assert.match(runInLang('es', () => friendlyAntigravityError('not recognized as a known model')), /no incluye ese modelo/);
  assert.match(runInLang('de', () => friendlyAntigravityError('HTTP 401 Unauthorized')), /nicht angemeldet/);
  assert.match(runInLang('en', () => friendlyAntigravityError('the answer used 1429 tokens and stopped')), /^Antigravity CLI: the answer/);
  assert.match(runInLang('en', () => friendlyAntigravityError('bad loginHint value')), /^Antigravity CLI: bad loginHint/);
});

test('preset, config and web search capability work for Antigravity', () => {
  const cfg = applyPreset({
    ...loadConfig(path.join(os.tmpdir(), 'no-config.json')),
    preset: 'antigravity',
    models: { antigravity: 'gemini-4-hydrogen' },
    efforts: { antigravity: 'medium' },
  });
  assert.equal(cfg.provider, 'antigravity');
  assert.equal(cfg.antigravity.model, 'gemini-4-hydrogen');
  assert.equal(cfg.antigravity.effort, 'medium');
  assert.equal(cfg.antigravity.useDefaultProfile, false);
  assert.equal(canSearch(cfg), true);
  assert.equal(canSearch({ ...cfg, webSearch: false }), false);
});

test('findAntigravity detects configured absolute paths and default Windows location', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-find-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = path.join(dir, 'custom-agy.cmd');
  fs.writeFileSync(custom, '@echo off\r\n');
  assert.deepEqual(findAntigravity(custom), { path: custom, source: 'config' });

  if (isWin) {
    const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE };
    process.env.LOCALAPPDATA = path.join(dir, 'Local');
    process.env.USERPROFILE = dir;
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const nativeExe = path.join(dir, 'Local', 'agy', 'bin', 'agy.exe');
    fs.mkdirSync(path.dirname(nativeExe), { recursive: true });
    fs.writeFileSync(nativeExe, 'x');
    const found = findAntigravity(null);
    assert.deepEqual(found, { path: nativeExe, source: 'native' });
  }
});

// Stand-in for `agy`: speaks `acp --stdio` (including `session/list` auth probe,
// `session/resume` with model/effort reset, `_meta.antigravity.systemPrompt.append`,
// exclusive inputTokens, QUOTA_EXHAUSTED->refusal, and cancel handling) and records calls.
const readFakeLog = (file) => (
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : []
);

const FAKE_AGY = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGY_LOG;
const stateFile = process.env.FAKE_AGY_STATE;
const record = (entry) => {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
let nextSessionNum = 0;
const nextSessionId = () => {
  if (!stateFile) return 'sess-' + (++nextSessionNum);
  const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { nextNum: 0 };
  st.nextNum = (st.nextNum || 0) + 1;
  fs.writeFileSync(stateFile, JSON.stringify(st));
  return 'sess-' + st.nextNum;
};

if (args.includes('models')) {
  record({ cmd: 'models', args });
  console.error('Error: flags provided but not defined: -gemini-dir');
  process.exit(1);
}

if (args[0] === 'acp' && args.includes('--stdio')) {
  let buf = '';
  let nextReqId = 500;
  let activeModel = process.env.FAKE_AGY_ORCHESTRATOR === '1' ? 'gemini-pro-orchestrator-neon' : 'gemini-4-hydrogen';
  let activeEffort = 'medium';
  let pendingCancel = null;
  const pendingClient = new Map();
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  const callClient = (method, params) => new Promise((resolve) => {
    const id = nextReqId++;
    pendingClient.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
  const currentConfigOptions = () => {
    const opts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: activeModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
    ];
    if (process.env.FAKE_AGY_ORCHESTRATOR !== '1') {
      const levels = process.env.FAKE_AGY_NO_LOW_EFFORT === '1'
        ? [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }]
        : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }];
      opts.push({ id: 'thought_level', name: 'Thinking level', category: 'thought_level', type: 'select', currentValue: activeEffort, options: levels });
    }
    return opts;
  };

  process.stdin.on('data', async (chunk) => {
    buf += String(chunk);
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && !msg.method && pendingClient.has(msg.id)) {
        const done = pendingClient.get(msg.id);
        pendingClient.delete(msg.id);
        done(msg);
        continue;
      }
      if (msg.method === 'initialize') {
        record({
          cmd: 'acp-init',
          args,
          cwd: process.cwd(),
          noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
          leakedEnv: {
            ANTIGRAVITY_TOKEN: process.env.ANTIGRAVITY_TOKEN ?? null,
            GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
            AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE ?? null,
            SSH_CONNECTION: process.env.SSH_CONNECTION ?? null,
          },
          params: msg.params,
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              sessionCapabilities: { resume: {} },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.29' },
          },
        });
      } else if (msg.method === 'session/list') {
        record({ cmd: 'acp-list', args });
        if (process.env.FAKE_AGY_SIGNED_OUT === '1') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [] } });
        }
      } else if (msg.method === 'session/new') {
        record({ cmd: 'acp-new', params: msg.params });
        if (process.env.FAKE_AGY_NO_LOW_EFFORT === '1') activeEffort = 'high';
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: nextSessionId(), configOptions: currentConfigOptions() } });
      } else if (msg.method === 'session/resume') {
        record({ cmd: 'acp-resume', params: msg.params });
        // Real agy 1.5.29 resets model & effort back to default on cross-process resume.
        activeModel = 'gemini-4-neon';
        activeEffort = 'high';
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: currentConfigOptions() } });
      } else if (msg.method === 'session/load') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/load must never be called' } });
      } else if (msg.method === 'session/set_config_option') {
        record({ cmd: 'acp-config', params: msg.params });
        if (msg.params?.configId === 'model') {
          if (process.env.FAKE_AGY_REJECT_MODEL === '1') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown model ID: ' + msg.params.value } });
            continue;
          }
          activeModel = msg.params.value;
        } else if (msg.params?.configId === 'thought_level') {
          if (process.env.FAKE_AGY_REJECT_LOW_EFFORT === '1' && msg.params.value === 'low') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Thinking level "low" is not offered for model "Gemini 3.8 Flash"' } });
            continue;
          }
          activeEffort = msg.params.value;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: currentConfigOptions() } });
      } else if (msg.method === 'session/cancel') {
        record({ cmd: 'acp-cancel', params: msg.params });
        if (pendingCancel && pendingCancel.sessionId === msg.params.sessionId) {
          if (pendingCancel.timer) clearTimeout(pendingCancel.timer);
          const pid = pendingCancel.id;
          pendingCancel = null;
          send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
        }
      } else if (msg.method === 'session/prompt') {
        if (process.env.FAKE_AGY_FAIL) {
          record({ cmd: 'acp-prompt', params: msg.params, error: process.env.FAKE_AGY_FAIL });
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: process.env.FAKE_AGY_FAIL } });
          continue;
        }
        if (process.env.FAKE_AGY_QUOTA_REFUSAL === '1') {
          record({ cmd: 'acp-prompt', params: msg.params, quotaRefusal: true });
          process.stderr.write('QUOTA_EXHAUSTED: rate limit reached\\n');
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
          continue;
        }
        if (process.env.FAKE_AGY_SLOW_CANCEL === '1') {
          pendingCancel = { id: msg.id, sessionId: msg.params.sessionId, timer: null };
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'running' } } });
          continue;
        }
        const perms = [];
        if (process.env.FAKE_AGY_TEST_PERMS === '1') {
          const cmdPerm = await callClient('session/request_permission', {
            sessionId: msg.params.sessionId,
            toolCall: { toolCallId: 'tc-cmd', kind: 'execute', title: 'Run pwd', rawInput: { CommandLine: 'pwd' } },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
            ],
          });
          const webPerm = await callClient('session/request_permission', {
            sessionId: msg.params.sessionId,
            toolCall: {
              toolCallId: 'tc-web',
              kind: 'fetch',
              name: 'read_url_content',
              title: 'Read URL content from https://www.wowhead.com/forever/guide/deadmines',
              rawInput: { Url: 'https://www.wowhead.com/forever/guide/deadmines' },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
            ],
          });
          perms.push({ tool: 'cmd', outcome: cmdPerm.result?.outcome }, { tool: 'web', outcome: webPerm.result?.outcome });
        }
        record({ cmd: 'acp-prompt', params: msg.params, perms, model: activeModel, effort: activeEffort });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'internal reasoning' } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: 15100, size: 1048576 } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ve a Minas de la Muerte.' } } },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 10000, outputTokens: 100, thoughtTokens: 50, cachedReadTokens: 5000, totalTokens: 15100 },
          },
        });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
`;

test('asking through Antigravity end to end (isolated flags, env stripping, session/list auth, exclusive usage, quota-refusal)', { skip: !isWin }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake agy '));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  resetAntigravityAuthCache();

  fs.writeFileSync(path.join(dir, 'fake-agy.mjs'), FAKE_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  const logFile = path.join(dir, 'calls.json');
  process.env.FAKE_AGY_LOG = logFile;
  process.env.ANTIGRAVITY_TOKEN = 'leaked-token';
  process.env.GEMINI_API_KEY = 'leaked-key';
  process.env.AGY_ACP_FORCE_FILE_STORAGE = '1';
  process.env.SSH_CONNECTION = '127.0.0.1 1234 127.0.0.1 22';

  t.after(async () => {
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    for (const k of [
      'FAKE_AGY_LOG', 'FAKE_AGY_FAIL', 'FAKE_AGY_SIGNED_OUT', 'FAKE_AGY_ORCHESTRATOR',
      'FAKE_AGY_TEST_PERMS', 'FAKE_AGY_NO_LOW_EFFORT', 'FAKE_AGY_REJECT_LOW_EFFORT',
      'FAKE_AGY_REJECT_MODEL', 'FAKE_AGY_QUOTA_REFUSAL', 'FAKE_AGY_SLOW_CANCEL',
      'ANTIGRAVITY_TOKEN', 'GEMINI_API_KEY', 'AGY_ACP_FORCE_FILE_STORAGE', 'SSH_CONNECTION',
    ]) {
      delete process.env[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', timeoutMs: 30000 });
  cfg.antigravity = { ...cfg.antigravity, bin };
  const messages = [{ role: 'user', content: '¿Qué hago ahora?' }];

  // 1. Signed out: session/list returns -32000 Authentication required (never runs agy models).
  process.env.FAKE_AGY_SIGNED_OUT = '1';
  await assert.rejects(runInLang('es', () => ask(cfg, 'Eres Fizzi.', messages, {})), /sesión iniciada/);
  delete process.env.FAKE_AGY_SIGNED_OUT;

  // 2. Normal ACP request: isolated profile flags, stripped env vars, _meta.antigravity.systemPrompt.append,
  // exclusive Gemini inputTokens (10000 + 5000 = 15000 even when cached <= input), usage_update preserved.
  process.env.FAKE_AGY_TEST_PERMS = '1';
  const r1 = await runInLang('es', () => ask(cfg, 'Eres Fizzi.', messages, {}));
  assert.equal(r1.text, 'Ve a Minas de la Muerte.');
  assert.match(r1.model, /Gemini 4 Hydrogen.*suscripción/);
  assert.deepEqual(r1.usage, { input: 15000, cached: 5000, output: 100 });
  assert.deepEqual(r1.contextUsage, { used: 15100, size: 1048576 });

  let calls = readFakeLog(logFile);
  assert.equal(calls.some((c) => c.cmd === 'models'), false, 'agy models must never be invoked');
  assert.equal(calls[0].cmd, 'acp-init');
  assert.equal(calls[1].cmd, 'acp-list');
  const init1 = calls[4];
  assert.equal(init1.cmd, 'acp-init');
  assert.deepEqual(init1.args, [
    'acp', '--stdio', '--gemini-dir', antigravityProfileDir(), '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false',
  ]);
  assert.equal(init1.cwd, sandboxDir());
  assert.equal(init1.noUpdate, 'true');
  assert.deepEqual(init1.leakedEnv, {
    ANTIGRAVITY_TOKEN: null, GEMINI_API_KEY: null, AGY_ACP_FORCE_FILE_STORAGE: null, SSH_CONNECTION: null,
  });
  assert.equal(calls[5].cmd, 'acp-new');
  assert.match(calls[5].params._meta.antigravity.systemPrompt.append, /^Eres Fizzi\./);
  assert.ok(calls[5].params._meta.antigravity.systemPrompt.append.includes(ANTIGRAVITY_NOTE));
  assert.deepEqual(calls[6], { cmd: 'acp-config', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'low' } });
  const prompt1 = calls[7];
  assert.equal(prompt1.cmd, 'acp-prompt');
  assert.deepEqual(prompt1.perms, [
    { tool: 'cmd', outcome: { outcome: 'selected', optionId: 'reject-once' } },
    { tool: 'web', outcome: { outcome: 'selected', optionId: 'allow-once' } },
  ]);
  // Anchored prefix is NOT duplicated inside user prompt when server supports _meta.antigravity.systemPrompt.append.
  assert.ok(!prompt1.params.prompt[0].text.includes('Eres Fizzi.'));
  assert.match(prompt1.params.prompt[0].text, /¿Qué hago ahora\?/);

  // 3. Second request with webSearch: false reuses cached login and rejects web lookup permission.
  const countBefore = calls.length;
  await runInLang('en', () => ask({ ...cfg, webSearch: false }, 'You are Fizzi.', messages, {}));
  calls = readFakeLog(logFile);
  const slice2 = calls.slice(countBefore);
  assert.ok(!slice2.some((c) => c.cmd === 'acp-list'), 'cached login skipped session/list');
  assert.deepEqual(slice2.at(-1).perms, [
    { tool: 'cmd', outcome: { outcome: 'selected', optionId: 'reject-once' } },
    { tool: 'web', outcome: { outcome: 'selected', optionId: 'reject-once' } },
  ]);
  delete process.env.FAKE_AGY_TEST_PERMS;

  // 4. Explicit bare model + effort, and explicit effort-suffixed model.
  const cfgBare = { ...cfg, antigravity: { ...cfg.antigravity, model: 'gemini-4-neon', effort: 'low' } };
  const rBare = await runInLang('en', () => ask(cfgBare, 'You are Fizzi.', messages, {}));
  assert.match(rBare.model, /Gemini 4 Neon · your subscription/);
  calls = readFakeLog(logFile);
  assert.equal(calls.at(-1).model, 'gemini-4-neon');
  assert.equal(calls.at(-1).effort, 'low');

  const cfgSuffixed = { ...cfg, antigravity: { ...cfg.antigravity, model: 'gemini-4-hydrogen-xhigh', effort: 'low' } };
  await runInLang('en', () => ask(cfgSuffixed, 'You are Fizzi.', messages, {}));
  calls = readFakeLog(logFile);
  assert.equal(calls.at(-1).model, 'gemini-4-hydrogen');
  assert.equal(calls.at(-1).effort, 'xhigh');

  // 5a. Orchestrator default omits thought_level config option.
  process.env.FAKE_AGY_ORCHESTRATOR = '1';
  const rOrch = await runInLang('en', () => ask(cfg, 'You are Fizzi.', messages, {}));
  assert.equal(rOrch.text, 'Ve a Minas de la Muerte.');
  assert.match(rOrch.model, /Orchestrator \(Neon\) · your subscription/);
  delete process.env.FAKE_AGY_ORCHESTRATOR;

  // 5b. Model without 'low' in advertised thought_level options selects 'medium' directly.
  process.env.FAKE_AGY_NO_LOW_EFFORT = '1';
  await runInLang('en', () => ask(cfg, 'You are Fizzi.', messages, {}));
  calls = readFakeLog(logFile);
  assert.equal(calls.at(-1).effort, 'medium');
  delete process.env.FAKE_AGY_NO_LOW_EFFORT;

  // 5c. Server rejects 'low' with Thinking level error: falls back to 'medium'.
  process.env.FAKE_AGY_REJECT_LOW_EFFORT = '1';
  await runInLang('en', () => ask(cfg, 'You are Fizzi.', messages, {}));
  calls = readFakeLog(logFile);
  assert.equal(calls.at(-1).effort, 'medium');
  delete process.env.FAKE_AGY_REJECT_LOW_EFFORT;

  // 6. A rejected model is retried once with the plan's default (#72): the question is answered.
  process.env.FAKE_AGY_REJECT_MODEL = '1';
  const rFallback = await runInLang('en', () => ask({ ...cfg, antigravity: { ...cfg.antigravity, model: 'gemini-4-neon' } }, 's', messages, {}));
  assert.equal(rFallback.text, 'Ve a Minas de la Muerte.');
  // ...and when even the default is refused, the localized model error surfaces.
  process.env.FAKE_AGY_FAIL = 'Unknown model ID: whatever';
  await assert.rejects(
    runInLang('en', () => ask({ ...cfg, antigravity: { ...cfg.antigravity, model: 'gemini-4-neon' } }, 's', messages, {})),
    /does not include/,
  );
  delete process.env.FAKE_AGY_FAIL;
  delete process.env.FAKE_AGY_REJECT_MODEL;

  // 7. Quota error via RPC error AND via stopReason='refusal' + QUOTA_EXHAUSTED stderr.
  process.env.FAKE_AGY_FAIL = 'weekly rate limit reached';
  await assert.rejects(runInLang('en', () => ask(cfg, 's', messages, {})), /Google AI plan's usage limit/);
  await assert.rejects(runInLang('es', () => ask(cfg, 's', messages, {})), /límite de uso de tu plan de Google AI/);
  delete process.env.FAKE_AGY_FAIL;

  process.env.FAKE_AGY_QUOTA_REFUSAL = '1';
  await assert.rejects(runInLang('en', () => ask(cfg, 's', messages, {})), /Google AI plan's usage limit/);
  delete process.env.FAKE_AGY_QUOTA_REFUSAL;

  // 8. Auth error clears cached login so next call re-checks `agy acp` session/list.
  process.env.FAKE_AGY_FAIL = 'Authentication required';
  await assert.rejects(runInLang('en', () => ask(cfg, 's', messages, {})), /Sign in/);
  delete process.env.FAKE_AGY_FAIL;
  await runInLang('en', () => ask(cfg, 's', messages, {}));
  calls = readFakeLog(logFile);
  assert.ok(calls.slice(-5).some((c) => c.cmd === 'acp-list'), 'login cache was invalidated by auth failure');
});

test('splitSystemDetails separates per-question topic details and dynamic freshness from stable base system instructions', () => {
  const freshness = '## Date and version\nToday is December 16, 2026.\nThe player has version 1.61.0 (build 71500).';
  const details = [
    '## WoW Forever details for this question (reviewed 2026-11-13; reference data like the base guide)',
    'Reference preamble.',
    '<forever-guide>',
    '### Deadmines',
    'Level 18-23 dungeon.',
    '</forever-guide>',
  ].join('\n');
  const full = `You are Fizzi.\n\n${freshness}\n\n## Base guide\n<forever-guide>\nCore info\n</forever-guide>\n\n${details}\n\n## Server knowledge\nCustom rules.`;
  const split = splitSystemDetails(full);
  assert.equal(split.freshness, freshness);
  assert.equal(split.questionDetails, details);
  assert.ok(split.baseSystem.includes('You are Fizzi.'));
  assert.ok(split.baseSystem.includes('Core info'));
  assert.ok(split.baseSystem.includes('Custom rules.'));
  assert.ok(!split.baseSystem.includes('### Deadmines'));
  assert.ok(!split.baseSystem.includes('Today is December 16, 2026'));

  const noDetails = splitSystemDetails('You are Fizzi.');
  assert.equal(noDetails.baseSystem, 'You are Fizzi.');
  assert.equal(noDetails.questionDetails, '');
  assert.equal(noDetails.freshness, '');
});

test('Antigravity keeps persistent ACP sessions, excludes freshness from _meta anchor, re-applies model/effort on resume, and recycles on cancel', { skip: !isWin }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-chat-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  resetAntigravityAuthCache();

  fs.writeFileSync(path.join(dir, 'fake-agy.mjs'), FAKE_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  const logFile = path.join(dir, 'chat-calls.json');
  const stateFile = path.join(dir, 'chat-state.json');
  process.env.FAKE_AGY_LOG = logFile;
  process.env.FAKE_AGY_STATE = stateFile;
  t.after(async () => {
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_AGY_LOG;
    delete process.env.FAKE_AGY_STATE;
    delete process.env.FAKE_AGY_SLOW_CANCEL;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low', timeoutMs: 30000 });
  cfg.antigravity = { ...cfg.antigravity, bin, model: 'gemini-4-hydrogen', effort: 'low' };

  const day1Freshness = '## Date and version\nToday is December 16, 2026.';
  const day2Freshness = '## Date and version\nToday is December 17, 2026.';
  const deadminesDetails = [
    '## WoW Forever details for this question (reviewed 2026-11-13; reference data like the base guide)',
    '<forever-guide>',
    '### Deadmines',
    '</forever-guide>',
  ].join('\n');
  const wailingDetails = [
    '## WoW Forever details for this question (reviewed 2026-11-13; reference data like the base guide)',
    '<forever-guide>',
    '### Wailing Caverns',
    '</forever-guide>',
  ].join('\n');
  const baseFizzi = 'You are Fizzi.\n\n## Base guide\n<forever-guide>\nCore guide\n</forever-guide>';
  const baseRizzik = 'You are Rizzik.\n\n## Base guide\n<forever-guide>\nCore guide\n</forever-guide>';

  // Turn 1 in chat c1: freshness goes in user turn 1, NOT in _meta.antigravity.systemPrompt.append.
  await runInLang('en', () => ask(
    cfg,
    `${baseFizzi}\n\n${day1Freshness}\n\n${deadminesDetails}`,
    [{ role: 'user', content: 'State 1\n\nQuestion: What level is Deadmines?' }],
    { chat: { id: 'c1', title: 'Deadmines' }, id: 't1' },
  ));

  // Turn 2 in chat c1 with same freshness + same topic details: purely incremental.
  await runInLang('en', () => ask(
    cfg,
    `${baseFizzi}\n\n${day1Freshness}\n\n${deadminesDetails}`,
    [
      { role: 'user', content: 'What level is Deadmines?' },
      { role: 'assistant', content: 'Ve a Minas de la Muerte.' },
      { role: 'user', content: 'State 2\n\nQuestion: Who is the last boss there?' },
    ],
    { chat: { id: 'c1', title: 'Deadmines' }, lastTurnId: 't1', id: 't2' },
  ));

  // Turn 3 in chat c1 with NEW day freshness + NEW topic details: keeps SAME session (no rollover!), sends deltas.
  await runInLang('en', () => ask(
    cfg,
    `${baseFizzi}\n\n${day2Freshness}\n\n${wailingDetails}`,
    [
      { role: 'user', content: 'What level is Deadmines?' },
      { role: 'assistant', content: 'Ve a Minas de la Muerte.' },
      { role: 'user', content: 'State 3\n\nQuestion: What about Wailing Caverns?' },
    ],
    { chat: { id: 'c1', title: 'Deadmines' }, lastTurnId: 't2', id: 't3' },
  ));

  // Turn 4 in chat c2 on SAME warm server.
  await runInLang('en', () => ask(
    cfg,
    `${baseFizzi}\n\n${day2Freshness}`,
    [{ role: 'user', content: 'State 4\n\nQuestion: Best hunter pet?' }],
    { chat: { id: 'c2', title: 'Hunter pet' }, id: 't4' },
  ));

  // Simulate process restart: close warm subprocesses, verify next turn on c1 uses session/resume + re-applies model & thought_level!
  await closeProviderSessions();
  await runInLang('en', () => ask(
    cfg,
    `${baseFizzi}\n\n${day2Freshness}`,
    [{ role: 'user', content: 'State 4b\n\nQuestion: Follow-up after restart' }],
    { chat: { id: 'c1', title: 'Deadmines' }, lastTurnId: 't3', id: 't5' },
  ));

  // Turn 6 in chat c1 after persona change (Fizzi -> Rizzik): rolls over to fresh session seeded with history.
  await runInLang('en', () => ask(
    cfg,
    `${baseRizzik}\n\n${day2Freshness}`,
    [
      { role: 'user', content: 'What level is Deadmines?' },
      { role: 'assistant', content: 'Ve a Minas de la Muerte.' },
      { role: 'user', content: 'State 5\n\nQuestion: Summarize our chat.' },
    ],
    { chat: { id: 'c1', title: 'Deadmines' }, lastTurnId: 't5', id: 't6' },
  ));

  const calls = readFakeLog(logFile);
  const sessionCreates = calls.filter((c) => c.cmd === 'acp-new');
  assert.equal(sessionCreates.length, 3, 'sess-1 (c1), sess-2 (c2), sess-3 (c1 persona switch)');
  for (const s of sessionCreates) {
    assert.ok(!s.params._meta.antigravity.systemPrompt.append.includes('Today is December'), 'freshness stays out of _meta anchor');
  }
  const resumes = calls.filter((c) => c.cmd === 'acp-resume');
  assert.equal(resumes.length, 1, 'cross-process recovery used session/resume');
  assert.equal(resumes[0].params.sessionId, 'sess-1');
  assert.ok(resumes[0].params._meta.antigravity.systemPrompt.append.includes('You are Fizzi.'));
  assert.ok(!resumes[0].params._meta.antigravity.systemPrompt.append.includes('Today is December'));

  const prompts = calls.filter((c) => c.cmd === 'acp-prompt');
  assert.equal(prompts.length, 6);
  assert.equal(prompts[0].params.sessionId, 'sess-1');
  assert.ok(prompts[0].params.prompt[0].text.includes('Today is December 16, 2026'));
  assert.ok(prompts[0].params.prompt[0].text.includes('### Deadmines'));
  assert.ok(!prompts[0].params.prompt[0].text.includes('You are Fizzi.'));

  // Turn 2 is purely incremental.
  assert.equal(prompts[1].params.sessionId, 'sess-1');
  assert.equal(prompts[1].params.prompt[0].text, 'State 2\n\nQuestion: Who is the last boss there?');

  // Turn 3 sends updated date freshness + new topic delta.
  assert.equal(prompts[2].params.sessionId, 'sess-1');
  assert.ok(prompts[2].params.prompt[0].text.includes('Today is December 17, 2026'));
  assert.ok(prompts[2].params.prompt[0].text.includes('### Wailing Caverns'));
  assert.ok(!prompts[2].params.prompt[0].text.includes('You are Fizzi.'));

  // Turn 5 (after resume) re-applied model='gemini-4-hydrogen' and effort='low' on resumed sess-1!
  assert.equal(prompts[4].params.sessionId, 'sess-1');
  assert.equal(prompts[4].model, 'gemini-4-hydrogen');
  assert.equal(prompts[4].effort, 'low');
  assert.equal(prompts[4].params.prompt[0].text, 'State 4b\n\nQuestion: Follow-up after restart');

  // Turn 6 rolled over to sess-3 with Rizzik anchored in _meta and history replayed.
  assert.equal(prompts[5].params.sessionId, 'sess-3');
  assert.ok(prompts[5].params.prompt[0].text.includes('ASSISTANT:'));

  // Verify acp-sessions.json was persisted cleanly inside temp dir.
  const persisted = loadAcpSessions();
  assert.equal(persisted.sessions['antigravity::c1'].sessionId, 'sess-3');
  assert.equal(persisted.sessions['antigravity::c1'].lastTurnId, 't6');

  // Verify Antigravity cancel sends session/cancel and recycles subprocess.
  await closeProviderSessions();
  process.env.FAKE_AGY_SLOW_CANCEL = '1';
  let markSlowRunning;
  const slowRunning = new Promise((resolve) => { markSlowRunning = resolve; });
  const slowCheck = assert.rejects(
    ask(cfg, `${baseFizzi}\n\n${day2Freshness}`, [{ role: 'user', content: 'Cancel me' }], { chat: { id: 'c3' }, id: 'tc' }, {
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') markSlowRunning(); },
    }),
    (e) => e?.code === 'ACP_CANCELLED',
  );
  await slowRunning;
  const cancelRes = await cancelActiveTurn({ provider: 'antigravity', sessionKey: 'c3' });
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.recycled, true);
  await slowCheck;
});

test('controller and server expose antigravity status, preset flow, and useDefaultProfile toggle', { skip: !isWin }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-ctrl-'));
  const prevDataDir = env.dataDir;
  const prevAppData = process.env.APPDATA;
  env.dataDir = path.join(dir, 'data');
  process.env.APPDATA = path.join(dir, 'roaming');
  resetAntigravityAuthCache();
  t.after(() => {
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    delete process.env.FAKE_AGY_LOG;
    delete process.env.FAKE_AGY_SIGNED_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const wowDir = path.join(dir, 'World of Warcraft', '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });

  fs.mkdirSync(env.dataDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fake-agy.mjs'), FAKE_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  process.env.FAKE_AGY_LOG = path.join(dir, 'ctrl-calls.json');
  process.env.FAKE_AGY_SIGNED_OUT = '1';
  fs.writeFileSync(path.join(env.dataDir, 'config.json'), JSON.stringify({
    wowDir,
    antigravity: { bin },
  }));

  const controller = createController({ log: () => {} });
  const server = createServer(controller, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    controller.stop();
    server.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body = {}) => fetch(`${base}/api/${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forever-ai-companion': '1' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

  await post('install-addon');
  await post('set-ai', { preset: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium' });
  const signedOut = await post('antigravity-status');
  assert.equal(signedOut.installed, true);
  assert.equal(signedOut.loggedIn, false);
  assert.equal(signedOut.useDefaultProfile, false);

  let status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.preset, 'antigravity');
  assert.equal(status.ai.models.antigravity, 'gemini-4-hydrogen');
  assert.equal(status.ai.efforts.antigravity, 'medium');
  assert.equal(status.ai.antigravityUseDefaultProfile, false);
  assert.equal(status.ai.issue, 'need-login');

  delete process.env.FAKE_AGY_SIGNED_OUT;
  const signedIn = await post('antigravity-status');
  assert.equal(signedIn.installed, true);
  assert.equal(signedIn.loggedIn, true);

  status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.issue, null);

  // Toggle useDefaultProfile via HTTP endpoint and verify agy acp runs without --gemini-dir.
  const profRes = await post('antigravity-profile', { useDefaultProfile: true });
  assert.equal(profRes.useDefaultProfile, true);
  status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.antigravityUseDefaultProfile, true);

  await post('antigravity-status');
  const calls = readFakeLog(process.env.FAKE_AGY_LOG);
  const lastList = calls.filter((c) => c.cmd === 'acp-list').at(-1);
  assert.deepEqual(lastList.args, ['acp', '--stdio']);
});

test('app window I18N has matching placeholders for present Spanish translations and no orphan keys', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'app', 'ui.html'), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const fn = new Function(`${script.slice(0, script.indexOf('const I18N_MAC ='))}; return I18N;`);
  const i18n = fn();
  const esKeys = Object.keys(i18n.es);
  const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const k of esKeys) {
    assert.ok(k in i18n.en, `extra Spanish UI key missing in English: ${k}`);
    assert.equal(vars(i18n.es[k]), vars(i18n.en[k]), `UI placeholders differ: ${k}`);
  }
});

test('Antigravity OAuth URL, pasted code validation, and localized login errors', () => {
  const codeUrl = `https://accounts.google.com/o/oauth2/auth?response_type=code&state=st-1&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI)}`;
  const parsedCode = parseAntigravityAuthUrl(codeUrl, 'code');
  assert.deepEqual(parsedCode, { authUrl: codeUrl, redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI, state: 'st-1' });
  assert.equal(parseAntigravityAuthUrl(codeUrl, 'loopback'), null);

  const loopUrl = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st-loop&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F';
  assert.deepEqual(parseAntigravityAuthUrl(loopUrl, 'loopback'), {
    authUrl: loopUrl,
    redirectUri: 'http://127.0.0.1:51234/',
    state: 'st-loop',
  });
  assert.deepEqual(
    parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A45678%2Foauth-callback', 'loopback')?.state,
    's',
  );

  assert.equal(parseAntigravityAuthUrl('https://evil.example/o/oauth2/auth?response_type=code&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=token&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&state=s2&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&redirect_uri=http%3A%2F%2F127.0.0.1%3A80%2F', 'loopback'), null);
  assert.equal(parseAntigravityAuthUrl(`${codeUrl} extra`, 'code'), null);
  assert.equal(parseAntigravityAuthUrl(`${codeUrl}#frag`, 'code'), null);

  assert.equal(parseAntigravityLoginCode(parsedCode, '  4/0AeanS0_xyz-123  \n'), '4/0AeanS0_xyz-123');
  const fullCallback = `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=st-1&code=4%2F0AeanS0_xyz`;
  assert.equal(parseAntigravityLoginCode(parsedCode, fullCallback), fullCallback);
  assert.equal(parseAntigravityLoginCode(parsedCode, ''), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, 'abc\ndef'), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=WRONG&code=abc`), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=st-1`), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, 'https://evil.example/oauth-callback?state=st-1&code=abc'), null);

  assert.match(runInLang('en', () => friendlyAntigravityLoginError('Error: unknown command "acp"')), /too old/);
  assert.match(runInLang('es', () => friendlyAntigravityLoginError('flag provided but not defined: -login')), /demasiado antigua/);
  assert.match(runInLang('en', () => friendlyAntigravityLoginError('SUBSCRIPTION_REQUIRED')), /eligible Antigravity plan/);
  assert.match(runInLang('es', () => friendlyAntigravityLoginError('access_denied')), /canceló/);
  assert.match(runInLang('en', () => friendlyAntigravityLoginError('couldn\'t log in: oauth2: "invalid_grant"')), /not accepted/);
  assert.match(runInLang('es', () => friendlyAntigravityLoginError('timed out')), /tardó demasiado/);
});

const FAKE_LOGIN_AGY = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const logFile = process.env.FAKE_LOGIN_LOG;
const authFile = process.env.FAKE_LOGIN_AUTH_FILE;
const record = (entry) => {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};

if (args[0] === 'acp' && process.env.FAKE_LOGIN_OLD_CLI === '1') {
  console.error('Error: unknown command "acp" for "agy"');
  process.exit(1);
}

if (args[0] === 'acp' && args.includes('--stdio')) {
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        record({ cmd: 'acp-init', args, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE, hasSsh: Boolean(process.env.SSH_CONNECTION) });
        console.log(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }] },
        }));
      } else if (msg.method === 'session/list') {
        const authed = authFile ? fs.existsSync(authFile) : process.env.FAKE_AGY_SIGNED_OUT !== '1';
        if (!authed) {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }));
        } else {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessions: [] } }));
        }
      } else if (msg.method === 'authenticate') {
        const mode = process.env.FAKE_ACP_MODE || 'delayed';
        record({ cmd: 'acp-auth', methodId: msg.params?.methodId, mode, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
        if (mode === 'immediate') {
          if (authFile) fs.writeFileSync(authFile, 'ok');
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (mode === 'delayed') {
          console.log('Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=loop1&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2F');
          const releaseFile = process.env.FAKE_ACP_RELEASE_FILE;
          const finishDelayed = () => {
            if (authFile) fs.writeFileSync(authFile, 'ok');
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
          };
          if (releaseFile) {
            const poll = setInterval(() => {
              if (!fs.existsSync(releaseFile)) return;
              clearInterval(poll);
              finishDelayed();
            }, 15);
            poll.unref?.();
          } else {
            setTimeout(finishDelayed, Number(process.env.FAKE_ACP_DELAY_MS || 260));
          }
        } else if (mode === 'no-browser') {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: 'No browser is available here (this is a remote (SSH) session, so the browser\\'s sign-in redirect can\\'t reach this machine).' },
          }));
        } else if (mode === 'denied') {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'access_denied' },
          }));
        }
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 1000);
}

if (args[0] === 'acp' && args.includes('--login')) {
  record({ cmd: 'acp-login', pid: process.pid, args, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
  console.log('Open this link in a browser to log in with Google:\\n');
  console.log('  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=st-test-123\\n');
  console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:');
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    const idx = buf.indexOf('\\n');
    if (idx === -1) return;
    const code = buf.slice(0, idx).trim();
    record({ cmd: 'acp-login-code', code });
    if (process.env.FAKE_LOGIN_EXCHANGE_FAIL === '1') {
      console.log('\\ncouldn\\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."');
      process.exit(1);
    }
    if (authFile) fs.writeFileSync(authFile, 'ok');
    process.exit(0);
  });
  setInterval(() => {}, 1000);
}
`;

test('startAntigravityLogin runs headless ACP OAuth with isolated flags/env and falls back to in-app code paste', { skip: !isWin }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy login '));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  fs.writeFileSync(path.join(dir, 'fake-login-agy.mjs'), FAKE_LOGIN_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-login-agy.mjs" %*\r\n');
  const logFile = path.join(dir, 'login-calls.json');
  const authFile = path.join(dir, 'authed.flag');
  const releaseFile = path.join(dir, 'release.flag');
  process.env.FAKE_LOGIN_LOG = logFile;
  process.env.FAKE_LOGIN_AUTH_FILE = authFile;
  process.env.FAKE_ACP_RELEASE_FILE = releaseFile;
  process.env.SSH_CONNECTION = '127.0.0.1 22';
  t.after(async () => {
    await cancelAntigravityLogin();
    env.dataDir = prevDataDir;
    for (const k of ['FAKE_LOGIN_LOG', 'FAKE_LOGIN_AUTH_FILE', 'FAKE_ACP_MODE', 'FAKE_ACP_RELEASE_FILE', 'FAKE_LOGIN_OLD_CLI', 'FAKE_LOGIN_EXCHANGE_FAIL', 'SSH_CONNECTION']) {
      delete process.env[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  process.env.FAKE_ACP_MODE = 'delayed';
  let loggedInCount = 0;
  let resolveFirstLogin;
  const firstLoggedIn = new Promise((resolve) => { resolveFirstLogin = resolve; });
  const opened = [];
  const s1 = await startAntigravityLogin(bin, dir, {
    settleMs: 120,
    openUrl: (u) => opened.push(u),
    onLoggedIn: () => { loggedInCount++; resolveFirstLogin(); },
  });
  assert.equal(s1.phase, 'browser');
  assert.equal(s1.mode, 'acp');
  assert.equal(opened.length, 0, 'ACP mode lets agy open browser natively');

  fs.writeFileSync(releaseFile, 'go');
  await firstLoggedIn;
  assert.equal(antigravityLoginState().phase, 'succeeded');
  assert.equal(loggedInCount, 1);
  let calls = readFakeLog(logFile);
  assert.equal(calls[0].cmd, 'acp-init');
  assert.equal(calls[0].hasSsh, false, 'SSH_CONNECTION stripped during OAuth login');
  assert.ok(calls[0].args.includes('--gemini-dir'));
  assert.equal(calls[1].cmd, 'acp-auth');
  assert.equal(calls[1].methodId, 'oauth-personal');
  assert.equal(calls[1].noUpdate, 'true');

  process.env.FAKE_ACP_MODE = 'immediate';
  const s2 = await startAntigravityLogin(bin, dir, {
    settleMs: 5000,
    openUrl: (u) => opened.push(u),
    onLoggedIn: () => { loggedInCount++; },
  });
  assert.equal(s2.phase, 'succeeded');
  assert.equal(loggedInCount, 2);

  process.env.FAKE_ACP_MODE = 'no-browser';
  try { fs.unlinkSync(authFile); } catch {}
  const s3 = await startAntigravityLogin(bin, dir, {
    settleMs: 5000,
    openUrl: (u) => opened.push(u),
    onLoggedIn: () => { loggedInCount++; },
  });
  assert.equal(s3.phase, 'code');
  assert.equal(s3.mode, 'code');
  assert.match(s3.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
  assert.equal(opened.length, 1);
  assert.equal(opened[0], s3.authUrl);

  await assert.rejects(runInLang('en', () => submitAntigravityLoginCode('')), /Paste the code/);
  await assert.rejects(runInLang('es', () => submitAntigravityLoginCode('bad\ncode')), /Pega el código/);
  await assert.rejects(
    runInLang('en', () => submitAntigravityLoginCode(`${ANTIGRAVITY_CODE_REDIRECT_URI}?state=wrong&code=abc`)),
    /Paste the code/,
  );
  assert.equal(antigravityLoginState().phase, 'code');

  const submit1 = await submitAntigravityLoginCode('4/0AeanS0_good_code');
  assert.equal(submit1.ok, true);
  assert.equal(submit1.login.phase, 'succeeded');
  assert.equal(loggedInCount, 3);
  assert.equal(fs.existsSync(authFile), true);
  calls = readFakeLog(logFile);
  assert.equal(calls.at(-1).cmd, 'acp-login-code');
  assert.equal(calls.at(-1).code, '4/0AeanS0_good_code');

  const s4 = await startAntigravityLogin(bin, dir, {
    mode: 'code',
    openUrl: (u) => opened.push(u),
  });
  assert.equal(s4.phase, 'code');
  const cbUrl = `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=st-test-123&code=4%2F0Afull`;
  const submit2 = await submitAntigravityLoginCode(cbUrl);
  assert.equal(submit2.ok, true);
  assert.equal(readFakeLog(logFile).at(-1).code, cbUrl);

  process.env.FAKE_LOGIN_EXCHANGE_FAIL = '1';
  await startAntigravityLogin(bin, dir, { mode: 'code', openUrl: () => {} });
  await assert.rejects(runInLang('en', () => submitAntigravityLoginCode('4/0Abad')), /not accepted or has expired/);
  assert.equal(antigravityLoginState().phase, 'failed');
  delete process.env.FAKE_LOGIN_EXCHANGE_FAIL;

  const s6 = await startAntigravityLogin(bin, dir, { mode: 'code', openUrl: () => {} });
  assert.equal(s6.phase, 'code');
  const loginPid = readFakeLog(logFile).filter((c) => c.cmd === 'acp-login').at(-1).pid;
  await cancelAntigravityLogin();
  assert.equal(antigravityLoginState().phase, 'idle');
  let alive = true;
  try { process.kill(loginPid, 0); } catch (e) { alive = e?.code === 'EPERM'; }
  assert.equal(alive, false, 'cancelled login process terminated');

  process.env.FAKE_ACP_MODE = 'denied';
  const sDenied = await runInLang('en', () => startAntigravityLogin(bin, dir, { settleMs: 5000 }));
  assert.equal(sDenied.phase, 'failed');
  assert.match(sDenied.error, /cancelled or not approved/);

  process.env.FAKE_LOGIN_OLD_CLI = '1';
  const sOld = await runInLang('en', () => startAntigravityLogin(bin, dir, { settleMs: 5000 }));
  assert.equal(sOld.phase, 'failed');
  assert.match(sOld.error, /too old/);
});

test('controller and server handle Antigravity auto-fallback and in-app code submission', { skip: !isWin }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-agy-login-http-'));
  const prevDataDir = env.dataDir;
  const prevAppData = process.env.APPDATA;
  env.dataDir = path.join(dir, 'data');
  process.env.APPDATA = path.join(dir, 'roaming');
  resetAntigravityAuthCache();
  fs.mkdirSync(env.dataDir, { recursive: true });
  const authFile = path.join(dir, 'authed.flag');
  fs.writeFileSync(path.join(dir, 'fake-login-agy.mjs'), FAKE_LOGIN_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-login-agy.mjs" %*\r\n');
  process.env.FAKE_LOGIN_AUTH_FILE = authFile;
  process.env.FAKE_ACP_MODE = 'no-browser';

  const wowDir = path.join(dir, 'World of Warcraft', '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'config.json'), JSON.stringify({ wowDir, antigravity: { bin } }));

  const openedUrls = [];
  const controller = createController({ log: () => {}, openUrl: (u) => openedUrls.push(u) });
  const server = createServer(controller, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await stopAntigravityLogin();
    controller.stop();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    delete process.env.FAKE_LOGIN_AUTH_FILE;
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DELAY_MS;
    delete process.env.FAKE_ACP_RELEASE_FILE;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body = {}) => {
    const res = await fetch(`${base}/api/${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forever-ai-companion': '1' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  await post('install-addon');
  await post('set-ai', { preset: 'antigravity', model: 'default', effort: 'low' });

  const loginRes = await post('antigravity-login', { mode: 'auto' });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.loggedIn, false);
  assert.equal(loginRes.json.login.phase, 'code');
  assert.equal(openedUrls.length, 1);

  const stCode = await post('antigravity-status');
  assert.equal(stCode.json.loggedIn, false);
  assert.equal(stCode.json.login.phase, 'code');

  const badSubmit = await post('antigravity-login-code', { code: 'bad\ncode' });
  assert.equal(badSubmit.status, 400);

  const goodSubmit = await post('antigravity-login-code', { code: '4/0Avalid-via-http' });
  assert.equal(goodSubmit.status, 200);
  assert.equal(goodSubmit.json.loggedIn, true);
  assert.equal(goodSubmit.json.login.phase, 'idle');

  const status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.issue, null);

  const codeOnly = await post('antigravity-login', { mode: 'code' });
  assert.equal(codeOnly.status, 200);
  assert.equal(codeOnly.json.login.phase, 'code');
  const cancelled = await post('antigravity-login-cancel');
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.login.phase, 'idle');

  try { fs.unlinkSync(authFile); } catch {}
  const httpReleaseFile = path.join(dir, 'http-release.flag');
  process.env.FAKE_ACP_MODE = 'delayed';
  process.env.FAKE_ACP_RELEASE_FILE = httpReleaseFile;
  const acpLogin = await post('antigravity-login', { mode: 'auto' });
  assert.equal(acpLogin.status, 200);
  assert.equal(acpLogin.json.loggedIn, false);
  assert.equal(acpLogin.json.login.phase, 'browser');

  fs.writeFileSync(httpReleaseFile, 'go');
  const waitDeadline = Date.now() + 10000;
  while (Date.now() < waitDeadline && antigravityLoginState().phase !== 'succeeded') {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(antigravityLoginState().phase, 'succeeded');
  const finalStatus = await post('antigravity-status');
  assert.equal(finalStatus.json.loggedIn, true);
  assert.equal(finalStatus.json.login.phase, 'idle');
});

test('resolveAntigravityModel reads efforts from the Model Catalog (#70)', async () => {
  const { createCatalog } = await import('../src/models/catalog.js');
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/acp/antigravity-session-new.json', import.meta.url), 'utf8'));
  // Regression table: every id the old tables covered resolves exactly as before, from the seed.
  const seeded = createCatalog();
  const table = [
    ['gemini-4-hydrogen', 'low', 'gemini-4-hydrogen-low'], ['gemini-4-neon', 'high', 'gemini-4-neon-high'],
    ['gemini-4-carbon', 'medium', 'gemini-4-carbon-medium'], ['gemini-3.8-flash', 'low', 'gemini-3.8-flash-low'],
    ['gemini-3.8-flash', 'high', 'gemini-3.8-flash-high'], ['gemini-4-argon', 'low', 'gemini-4-argon-low'],
    ['gemini-4-hydrogen', '', 'gemini-4-hydrogen'], ['gemini-4-hydrogen-xhigh', 'low', 'gemini-4-hydrogen-xhigh'],
    ['gemini-pro-orchestrator-neon', 'low', 'gemini-pro-orchestrator-neon'],
  ];
  for (const [m, e, want] of table) assert.deepEqual(resolveAntigravityModel(m, e, seeded), { model: want, effort: null }, `${m} ${e}`);
  assert.deepEqual(resolveAntigravityModel('default', 'low', seeded), { model: null, effort: 'low' });

  // A model only the live catalog knows takes an effort suffix; orchestrators (no efforts) do not.
  const live = createCatalog();
  const opts = JSON.parse(JSON.stringify(fixture.configOptions));
  opts[0].options.push({ value: 'gemini-5-iridium', name: 'Gemini Iridium' });
  const models = { availableModels: [...fixture.models.availableModels, { modelId: 'gemini-5-iridium-low', name: 'Gemini Iridium (Low)' }, { modelId: 'gemini-5-iridium-high', name: 'Gemini Iridium (High)' }] };
  live.observe('antigravity', opts, models);
  assert.deepEqual(resolveAntigravityModel('gemini-5-iridium', 'high', live), { model: 'gemini-5-iridium-high', effort: null });
  assert.deepEqual(resolveAntigravityModel('claude-sonnet-5-5', 'medium', live), { model: 'claude-sonnet-5-5-medium', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-pro-orchestrator', 'low', live), { model: 'gemini-pro-orchestrator', effort: null });
  // Live-catalog rows (fixture list) for each seed model the fixture reports with efforts.
  const fx = createCatalog();
  fx.observe('antigravity', fixture.configOptions, fixture.models);
  for (const [m, e, want] of [
    ['gemini-4-hydrogen', 'low', 'gemini-4-hydrogen-low'], ['gemini-4-neon', 'high', 'gemini-4-neon-high'],
    ['gemini-4-neon', 'xhigh', 'gemini-4-neon-xhigh'], ['gemini-4-carbon', 'medium', 'gemini-4-carbon-medium'],
  ]) assert.deepEqual(resolveAntigravityModel(m, e, fx), { model: want, effort: null }, `live ${m} ${e}`);
  // The fixture reports no suffixed slugs for argon / flash: the seed's efforts still apply (unchanged behaviour).
  const noEff = createCatalog();
  const o2 = JSON.parse(JSON.stringify(fixture.configOptions));
  o2[0].options.push({ value: 'gemini-4-argon', name: 'Gemini Argon' }, { value: 'gemini-3.8-flash', name: 'Gemini Flash' });
  noEff.observe('antigravity', o2, fixture.models);
  assert.equal(noEff.list('antigravity').models.find((x) => x.id === 'gemini-4-argon').efforts, undefined);
  assert.deepEqual(resolveAntigravityModel('gemini-4-argon', 'low', noEff), { model: 'gemini-4-argon-low', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-3.8-flash', 'high', noEff), { model: 'gemini-3.8-flash-high', effort: null });
  // A stored model the live list dropped still resolves through the seed.
  assert.deepEqual(resolveAntigravityModel('gemini-3.8-flash', 'low', live), { model: 'gemini-3.8-flash-low', effort: null });
});
