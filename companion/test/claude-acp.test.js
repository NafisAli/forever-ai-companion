// Claude Subscription ACP v2 tests: direct node.exe spawn, experimental v2
// negotiation, #25 tool/MCP lockdown (strictMcpConfig, settingSources, tools,
// no disable-slash-commands), ADR-0013 prefix hygiene, fail-closed permissions,
// fast cancel, on-demand install/status, and automatic legacy claude -p fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CLAUDE_ACP_VERSION, claudeAcpEntrypoint, claudeAcpInitializeParams, claudeAcpInstallDir,
  claudeAcpSessionParams, claudeAcpStatus, findClaudeAcp, installClaudeAcp, verifyClaudeAcpLockdown,
} from '../src/acp/claude.js';
import { applyPreset, env, loadConfig } from '../src/config.js';
import { runInLang } from '../src/i18n.js';
import { ask, cancelActiveTurn, closeProviderSessions } from '../src/providers/index.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { list as catalogList } from '../src/models/catalog.js';
import { createWowMcpServer } from '../src/context/wow-mcp.js';

const FAKE_CLAUDE_ACP_V2 = `
import fs from 'node:fs';
const logFile = process.env.FAKE_CLAUDE_ACP_LOG;
const record = (entry) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};

let buf = '';
let nextReqId = 700;
let nextSessionNum = 0;
let activeModel = 'claude-opus-5-5';
let activeEffort = 'medium';
let pendingCancel = null;
const pendingClient = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = nextReqId++;
  pendingClient.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const v2ConfigOptions = () => [
  {
    configId: 'model',
    category: 'model',
    name: 'Model',
    type: 'select',
    currentValue: activeModel,
    options: [
      { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { value: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    ],
  },
  {
    configId: 'thought_level',
    category: 'thought_level',
    name: 'Effort',
    type: 'select',
    currentValue: activeEffort,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
];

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
        cmd: 'init',
        v2Env: process.env.CLAUDE_AGENT_ACP_EXPERIMENTAL_V2,
        thinkingDisplayEnv: process.env.CLAUDE_CODE_THINKING_DISPLAY,
        argv: process.argv.slice(2),
        params: msg.params,
      });
      if (process.env.FAKE_CLAUDE_ACP_UNLOCKED === '1') {
        // Missing v2 capabilities.session.systemPrompt.mode.override -> must fail lockdown and fall back!
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1' },
            capabilities: { session: {} },
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.117.1' },
            capabilities: {
              session: {
                mcp: { stdio: {}, http: {}, acp: {} },
                systemPrompt: { mode: { override: {} } },
                compaction: {},
              },
            },
            authMethods: [],
          },
        });
      }
    } else if (msg.method === 'session/new') {
      record({ cmd: 'new', params: msg.params });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'c-sess-' + (++nextSessionNum), configOptions: v2ConfigOptions() } });
    } else if (msg.method === 'session/close') {
      record({ cmd: 'close', params: msg.params });
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/resume') {
      record({ cmd: 'resume', params: msg.params });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: v2ConfigOptions() } });
    } else if (msg.method === 'session/set_config_option') {
      record({ cmd: 'set_config_option', params: msg.params });
      if (msg.params?.type !== 'id') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'v2 requires type: "id"' } });
        continue;
      }
      if (msg.params.configId === 'model') activeModel = msg.params.value;
      if (msg.params.configId === 'thought_level') activeEffort = msg.params.value;
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: v2ConfigOptions() } });
    } else if (msg.method === 'session/cancel') {
      record({ cmd: 'cancel', params: msg.params });
      if (pendingCancel && pendingCancel.sessionId === msg.params.sessionId) {
        clearTimeout(pendingCancel.timer);
        const pid = pendingCancel.id;
        pendingCancel = null;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' } } });
        if (pid != null) send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
      }
    } else if (msg.method === 'session/prompt') {
      const asyncTurn = process.env.FAKE_CLAUDE_ACP_ASYNC_TURN;
      if (asyncTurn) {
        // Real claude-agent-acp 0.117.1 (captured live, #45): session/prompt is
        // acknowledged at once with only { messageId }; the reply streams after
        // it and the turn ends with a state_update idle carrying the stopReason.
        const sid = msg.params.sessionId;
        const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } });
        record({ cmd: 'prompt', params: msg.params, model: activeModel, effort: activeEffort });
        update({ sessionUpdate: 'user_message', messageId: 'u-1', content: [{ type: 'text', text: 'q' }] });
        send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'u-1' } });
        update({ sessionUpdate: 'state_update', state: 'running', background: [] });
        if (asyncTurn === 'cancel') {
          pendingCancel = { id: null, sessionId: sid, timer: null };
          continue;
        }
        setTimeout(() => {
          update({ sessionUpdate: 'usage_update', used: 930, size: 1000000 });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello there' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ', nice to meet you!' } });
          update({
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
            usage: { inputTokens: 2, outputTokens: 14, cachedReadTokens: 0, cachedWriteTokens: 914, totalTokens: 930 },
          });
        }, 40);
        continue;
      }
      if (process.env.FAKE_CLAUDE_ACP_WAIT_CANCEL === '1') {
        pendingCancel = { id: msg.id, sessionId: msg.params.sessionId, timer: null };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'running', background: [] } } });
        continue;
      }
      const perms = [];
      if (process.env.FAKE_CLAUDE_ACP_PERMS === '1') {
        const webPerm = await callClient('session/request_permission', {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tc-w', kind: 'search', name: 'WebSearch', title: 'Search the web', rawInput: { query: 'Wowhead Forever' } },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
        });
        const mcpPerm = await callClient('session/request_permission', {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tc-m', kind: 'other', name: 'mcp__claude_ai__gmail', title: 'Read Gmail' },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
        });
        const wowMcpPerm = await callClient('session/request_permission', {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tc-wow', kind: 'other', name: 'mcp__forever_ai_companion_wow__get_bank', title: 'Read bank' },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
        });
        perms.push(
          { tool: 'web', outcome: webPerm.result?.outcome },
          { tool: 'leaked-mcp', outcome: mcpPerm.result?.outcome },
          { tool: 'wow-mcp', outcome: wowMcpPerm.result?.outcome },
        );
      }
      record({ cmd: 'prompt', params: msg.params, perms, model: activeModel, effort: activeEffort });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: 2167, size: 1000000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Go to Deadmines.' } } } });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 2, cachedReadTokens: 1655, cachedWriteTokens: 510, outputTokens: 45 },
        },
      });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const FAKE_CLAUDE_LEGACY = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLAUDE_LEGACY_LOG;
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claudeai' }));
  process.exit(0);
}
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  if (logFile) fs.writeFileSync(logFile, JSON.stringify({ args, stdin }));
  console.log(JSON.stringify({
    is_error: false,
    result: 'Legacy claude -p fallback answer.',
    modelUsage: { 'claude-sonnet-5-5': { inputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 706, outputTokens: 15 } },
  }));
});
`;

test('claudeAcpInitializeParams, claudeAcpSessionParams, and verifyClaudeAcpLockdown enforce #25 security requirements', () => {
  const init = claudeAcpInitializeParams({ name: 'test', version: '1.0' });
  assert.equal(init.protocolVersion, 2);
  assert.deepEqual(init.capabilities, { session: { compaction: {} } });

  const mcpServers = [{ type: 'acp', name: 'forever_ai_companion_wow', serverId: 'forever_ai_companion_wow' }];
  const withWeb = claudeAcpSessionParams({ anchoredPrefix: 'You are Fizzi.', webSearch: true, cwd: 'C:\\sandbox', mcpServers });
  assert.deepEqual(withWeb.systemPrompt, { mode: 'override', content: [{ type: 'text', text: 'You are Fizzi.' }] });
  assert.equal(withWeb._meta.systemPrompt, 'You are Fizzi.');
  assert.deepEqual(withWeb._meta.claudeCode.options, {
    strictMcpConfig: true,
    settingSources: [],
    tools: ['WebSearch', 'WebFetch'],
  });
  assert.deepEqual(withWeb.mcpServers, mcpServers);
  assert.equal(JSON.stringify(withWeb).includes('disable-slash-commands'), false);

  const noWeb = claudeAcpSessionParams({ anchoredPrefix: 'You are Fizzi.', webSearch: false, cwd: 'C:\\sandbox' });
  assert.deepEqual(noWeb._meta.claudeCode.options.tools, []);

  assert.doesNotThrow(() => verifyClaudeAcpLockdown({
    protocolVersion: 2,
    info: { name: 'claude-agent-acp', version: '0.117.1' },
    capabilities: { session: { systemPrompt: { mode: { override: {} } } } },
  }));
  assert.throws(
    () => verifyClaudeAcpLockdown({ protocolVersion: 2, agentInfo: { name: 'v1' }, agentCapabilities: {} }),
    (e) => e?.code === 'CLAUDE_ACP_LOCKDOWN_FAILED',
  );
  assert.throws(
    () => verifyClaudeAcpLockdown({ protocolVersion: 2, info: { name: 'claude' }, capabilities: { session: {} } }),
    (e) => e?.code === 'CLAUDE_ACP_LOCKDOWN_FAILED',
  );
});

test('ClaudeAcpAdapter runs locked-down v2 ACP via direct node.exe spawn, supports resume/fast-cancel, and falls back to claude -p', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-acp-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');

  const logFile = path.join(dir, 'claude-acp-calls.json');
  const legacyLog = path.join(dir, 'claude-legacy.json');
  const legacyScript = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(legacyScript, FAKE_CLAUDE_LEGACY);
  const legacyBin = process.platform === 'win32'
    ? path.join(dir, 'claude.cmd')
    : path.join(dir, 'claude');
  if (process.platform === 'win32') {
    fs.writeFileSync(legacyBin, `@node "%~dp0fake-claude.mjs" %*\r\n`);
  } else {
    fs.writeFileSync(legacyBin, `#!/bin/sh\nexec "${process.execPath}" "${legacyScript}" "$@"\n`, { mode: 0o755 });
  }

  process.env.FAKE_CLAUDE_ACP_LOG = logFile;
  process.env.FAKE_CLAUDE_LEGACY_LOG = legacyLog;

  t.after(async () => {
    await closeProviderSessions();
    env.dataDir = prevDataDir;
    for (const k of ['FAKE_CLAUDE_ACP_LOG', 'FAKE_CLAUDE_LEGACY_LOG', 'FAKE_CLAUDE_ACP_PERMS', 'FAKE_CLAUDE_ACP_UNLOCKED', 'FAKE_CLAUDE_ACP_WAIT_CANCEL']) {
      delete process.env[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'claude-code', model: 'sonnet', effort: 'low', timeoutMs: 20000 });
  cfg.claudeCode = { ...cfg.claudeCode, bin: legacyBin, model: 'sonnet', effort: 'low', acpVersion: DEFAULT_CLAUDE_ACP_VERSION };

  const system = 'You are Fizzi.\n\n## Date and version\nToday is December 16, 2026.\n\n## Base guide\n<forever-guide>\nForever.\n</forever-guide>';
  const messages = [{ role: 'user', content: 'Where should I go?' }];
  const context = { character: { name: 'Thrall', class: 'Shaman', level: 18 } };

  // 1. Not installed yet -> automatic fallback to claude -p.
  assert.equal(findClaudeAcp(cfg.claudeCode), null);
  const fb1 = await runInLang('en', () => ask(cfg, system, messages, { context }));
  assert.equal(fb1.text, 'Legacy claude -p fallback answer.');
  assert.match(fb1.model, /Claude Sonnet 5\.5/);
  assert.ok(fs.existsSync(legacyLog));

  // 2. Install fake claude-agent-acp entrypoint into managed tools dir -> runs v2 ACP directly via node.exe.
  const entry = claudeAcpEntrypoint(claudeAcpInstallDir(DEFAULT_CLAUDE_ACP_VERSION));
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, FAKE_CLAUDE_ACP_V2);
  const foundAcp = findClaudeAcp(cfg.claudeCode);
  assert.equal(foundAcp.kind, 'script');
  assert.equal(foundAcp.scriptPath, entry);

  process.env.FAKE_CLAUDE_ACP_PERMS = '1';
  const wowMcp = createWowMcpServer();
  t.after(() => wowMcp.close());
  const acpRes1 = await runInLang('en', () => ask(
    cfg,
    system,
    messages,
    { chat: { id: 'cc-1', effort: 'low' }, id: 't1', context },
    {
      wowMcp,
      now: new Date(2026, 11, 16, 12),
    },
  ));
  assert.equal(acpRes1.text, 'Go to Deadmines.');
  assert.match(acpRes1.model, /Claude Sonnet 5\.5 · your subscription/);
  assert.deepEqual(acpRes1.usage, { input: 2167, cached: 1655, output: 45 });
  assert.deepEqual(acpRes1.contextUsage, { used: 2167, size: 1000000 });

  // The session's reported model list reaches the Model Catalog for free (#69).
  const liveModels = catalogList('claude-code');
  assert.equal(liveModels.source, 'live');
  assert.deepEqual(liveModels.models.map((m) => m.id), ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']);

  let calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const initCall = calls.find((c) => c.cmd === 'init');
  assert.equal(initCall.v2Env, '1');
  assert.equal(initCall.thinkingDisplayEnv, 'summarized');
  assert.deepEqual(initCall.params.capabilities, { session: { compaction: {} } });

  const newCall = calls.find((c) => c.cmd === 'new');
  assert.deepEqual(newCall.params.mcpServers, [{ type: 'acp', name: 'forever_ai_companion_wow', serverId: 'forever_ai_companion_wow' }]);
  assert.equal(newCall.params.systemPrompt.mode, 'override');
  assert.ok(newCall.params.systemPrompt.content[0].text.includes('You are Fizzi'));
  assert.ok(!newCall.params.systemPrompt.content[0].text.includes('Today is December 16, 2026'), 'ADR-0013: freshness kept outside anchored prefix');
  assert.deepEqual(newCall.params._meta.claudeCode.options, {
    strictMcpConfig: true,
    settingSources: [],
    tools: ['WebSearch', 'WebFetch'],
    model: 'sonnet',
    settings: { model: 'sonnet' },
  });
  assert.equal(JSON.stringify(calls).includes('disable-slash-commands'), false);

  const cfgCalls = calls.filter((c) => c.cmd === 'set_config_option');
  assert.equal(cfgCalls.some((c) => c.params.configId === 'model' && c.params.type === 'id' && c.params.value === 'claude-sonnet-5-5'), true);
  assert.equal(cfgCalls.some((c) => c.params.configId === 'thought_level' && c.params.type === 'id' && c.params.value === 'low'), true);

  const promptCall = calls.find((c) => c.cmd === 'prompt');
  assert.ok(promptCall.params.prompt[0].text.includes('Today is December 16, 2026'), 'freshness delivered on Turn 1 user side');
  assert.deepEqual(promptCall.perms, [
    { tool: 'web', outcome: { outcome: 'selected', optionId: 'allow-once' } },
    { tool: 'leaked-mcp', outcome: { outcome: 'selected', optionId: 'reject-once' } },
    { tool: 'wow-mcp', outcome: { outcome: 'selected', optionId: 'allow-once' } },
  ]);
  delete process.env.FAKE_CLAUDE_ACP_PERMS;

  // 3. Cross-process session/resume preserves lockdown options and reuses sessionId.
  await closeProviderSessions();
  const acpRes2 = await runInLang('en', () => ask(
    cfg,
    system,
    [{ role: 'user', content: 'Follow-up' }],
    { chat: { id: 'cc-1' }, lastTurnId: 't1', id: 't2', context },
  ));
  assert.equal(acpRes2.text, 'Go to Deadmines.');
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const resumeCall = calls.find((c) => c.cmd === 'resume');
  assert.equal(resumeCall.params.sessionId, 'c-sess-1');
  assert.equal(resumeCall.params.systemPrompt.mode, 'override');
  assert.equal(resumeCall.params._meta.claudeCode.options.strictMcpConfig, true);
  assert.deepEqual(resumeCall.params._meta.claudeCode.options.settingSources, []);
  assert.deepEqual(resumeCall.params._meta.claudeCode.options.tools, newCall.params._meta.claudeCode.options.tools);
  assert.equal(resumeCall.params._meta.claudeCode.options.model, resumeCall.params._meta.claudeCode.options.settings.model);

  // Web search off changes the instructions, so the chat rolls over to a session without web tools.
  await runInLang('en', () => ask(
    { ...cfg, webSearch: false },
    system,
    [{ role: 'user', content: 'Offline follow-up' }],
    { chat: { id: 'cc-1' }, lastTurnId: 't2', id: 't3', context },
  ));
  const offlineCall = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.cmd === 'new').at(-1);
  assert.deepEqual(offlineCall.params._meta.claudeCode.options.tools, []);

  // 4. Fast cancel keeps warm subprocess alive (recycled: false).
  await closeProviderSessions();
  process.env.FAKE_CLAUDE_ACP_WAIT_CANCEL = '1';
  let markRunning;
  const isRunning = new Promise((resolve) => { markRunning = resolve; });
  const slowCheck = assert.rejects(
    ask(cfg, system, messages, { chat: { id: 'cc-2' }, id: 'tc', context }, {
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') markRunning(); },
    }),
    (e) => e?.code === 'ACP_CANCELLED',
  );
  await isRunning;
  const cancelRes = await cancelActiveTurn({ provider: 'claude-code', sessionKey: 'cc-2' });
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.recycled, false);
  await slowCheck;
  delete process.env.FAKE_CLAUDE_ACP_WAIT_CANCEL;

  // A request without character data gets the same instructions and prompt, and is answered.
  const plain = await runInLang('en', () => ask(cfg, 'ignored', messages, {}));
  assert.equal(plain.text, 'Go to Deadmines.');
  assert.equal(plain.telemetry.context.mode, 'baseline');
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.match(calls.findLast((c) => c.cmd === 'new').params.systemPrompt.content[0].text, /You are Fizzi/);
  assert.match(calls.at(-1).params.prompt[0].text, /Question: Where should I go\?$/);

  // An adapter that cannot be started falls back to claude -p.
  fs.rmSync(legacyLog, { force: true });
  const fb = await runInLang('en', () => ask(cfg, system, messages, { context }, {
    findClaudeAcp: () => ({ kind: 'bin', binPath: path.join(dir, 'missing-claude-acp.exe') }),
  }));
  assert.equal(fb.text, 'Legacy claude -p fallback answer.');
  assert.ok(fs.existsSync(legacyLog));

  // 5. Lockdown verification failure falls back automatically to claude -p.
  await closeProviderSessions();
  fs.rmSync(legacyLog, { force: true });
  process.env.FAKE_CLAUDE_ACP_UNLOCKED = '1';
  const fb2 = await runInLang('en', () => ask(cfg, system, messages, { context }));
  assert.equal(fb2.text, 'Legacy claude -p fallback answer.');
  assert.ok(fs.existsSync(legacyLog));
});

test('Claude ACP 0.117.1 turns end on state_update idle, not on the session/prompt acknowledgement (#45)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-async-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  process.env.FAKE_CLAUDE_ACP_LOG = path.join(dir, 'calls.json');
  t.after(async () => {
    await closeProviderSessions();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_CLAUDE_ACP_LOG;
    delete process.env.FAKE_CLAUDE_ACP_ASYNC_TURN;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const entry = claudeAcpEntrypoint(claudeAcpInstallDir(DEFAULT_CLAUDE_ACP_VERSION));
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, FAKE_CLAUDE_ACP_V2);
  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'claude-code', model: 'sonnet', effort: 'low', timeoutMs: 20000 });
  cfg.claudeCode = { ...cfg.claudeCode, bin: path.join(dir, 'no-claude.exe'), model: 'sonnet', effort: 'low', acpVersion: DEFAULT_CLAUDE_ACP_VERSION };
  const system = 'You are Fizzi.\n\n## Date and version\nToday is December 19, 2026.';
  process.env.FAKE_CLAUDE_ACP_ASYNC_TURN = '1';

  // Chat turn on a warm session.
  const res = await runInLang('en', () => ask(cfg, system, [{ role: 'user', content: 'Say hello.' }], { chat: { id: 'async-1' }, id: 'a1', context: {} }));
  assert.equal(res.text, 'Hello there, nice to meet you!');
  assert.deepEqual(res.usage, { input: 916, cached: 0, output: 14 });

  // The desktop "Save & test" path: a context-carrying request with no chat.
  const { sampleContext } = await import('../src/assets.js');
  const probe = await runInLang('en', () => ask(cfg, system, [{ role: 'user', content: 'Hi' }], { id: 'test', context: sampleContext(), history: [] }));
  assert.equal(probe.text, 'Hello there, nice to meet you!');

  // Stop while the turn runs: the idle state_update carries stopReason cancelled.
  await closeProviderSessions();
  process.env.FAKE_CLAUDE_ACP_ASYNC_TURN = 'cancel';
  let markAsyncRunning;
  const asyncRunning = new Promise((resolve) => { markAsyncRunning = resolve; });
  const stopped = assert.rejects(
    ask(cfg, system, [{ role: 'user', content: 'Long one' }], { chat: { id: 'async-2' }, id: 'a2', context: {} }, {
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') markAsyncRunning(); },
    }),
    (e) => e?.code === 'ACP_CANCELLED',
  );
  await asyncRunning;
  const cancelRes = await cancelActiveTurn({ provider: 'claude-code', sessionKey: 'async-2' });
  assert.equal(cancelRes.cancelled, true);
  await stopped;
});

test('installClaudeAcp and controller/server endpoints manage on-demand Claude ACP install and status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-inst-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');

  const wowDir = path.join(dir, 'World of Warcraft', '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });

  const legacyScript = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(legacyScript, FAKE_CLAUDE_LEGACY);
  const legacyBin = process.platform === 'win32' ? path.join(dir, 'claude.cmd') : path.join(dir, 'claude');
  if (process.platform === 'win32') {
    fs.writeFileSync(legacyBin, `@node "%~dp0fake-claude.mjs" %*\r\n`);
  } else {
    fs.writeFileSync(legacyBin, `#!/bin/sh\nexec "${process.execPath}" "${legacyScript}" "$@"\n`, { mode: 0o755 });
  }
  fs.mkdirSync(env.dataDir, { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'config.json'), JSON.stringify({ wowDir, claudeCode: { bin: legacyBin } }));

  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Direct installClaudeAcp unit check with mocked npm execution.
  let seenNpmArgs = null;
  const installed = await installClaudeAcp({
    version: '0.117.1',
    findNodeImpl: () => process.execPath,
    findNpmImpl: () => ({ kind: 'cli', nodePath: process.execPath, scriptPath: 'npm-cli.js' }),
    execImpl: (_bin, args, _opts, cb) => {
      seenNpmArgs = args;
      const entry = claudeAcpEntrypoint(claudeAcpInstallDir('0.117.1'));
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, FAKE_CLAUDE_ACP_V2);
      cb(null, '', '');
    },
  });
  assert.ok(seenNpmArgs.includes('@agentclientprotocol/claude-agent-acp@0.117.1'));
  assert.ok(fs.existsSync(installed.path));
  assert.equal(claudeAcpStatus({ acpVersion: '0.117.1' }).installed, true);

  // Controller & server claude-status exposes `acp` and claude-acp-install detects existing install.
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

  const st = await post('claude-status');
  assert.equal(st.installed, true);
  assert.equal(st.loggedIn, true);
  assert.equal(st.acp.installed, true);
  assert.equal(st.acp.source, 'managed');
  assert.equal(st.acp.version, '0.117.1');

  const instRes = await post('claude-acp-install');
  assert.equal(instRes.already, true);
  assert.equal(instRes.acp.installed, true);
});
