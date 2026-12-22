// ACP RPC transport and AcpEngine tests: usage normalization, v1/v2 negotiation,
// config selectors, SSRF-safe + MCP allowlist permissions, atomic persistence,
// session/resume recovery, rollover, quarantine + 1x retry, delta rollback,
// send-barrier cancellation, and activity-based inactivity watchdogs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  acpContextUsage, acpPermissionResponse, acpUsage, configOptionId, findConfigOption,
  flattenConfigOptions, isAllowedMcpTool, isPublicHttpUrl, isWebLookupTool,
  pickFallbackEffort, setConfigOptionParams,
} from '../src/acp/rpc.js';
import {
  createAcpEngine, createAcpSessionPool, detectAcpVersion, loadAcpSessions,
} from '../src/acp/engine.js';

const PERM_OPTIONS = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' },
];

test('acpUsage normalizes camelCase, Gemini exclusive input, Claude uncached/write input, and ignores usage_update occupancy', () => {
  assert.deepEqual(
    acpUsage({ inputTokens: 10415, outputTokens: 657, thoughtTokens: 616, cachedReadTokens: 8113, totalTokens: 11072 }),
    { input: 10415, cached: 8113, output: 657 },
  );
  // Gemini agy 1.5.29 exclusive inputTokens even when cachedReadTokens <= inputTokens (totalTokens = input + cachedRead + output).
  assert.deepEqual(
    acpUsage({ inputTokens: 10000, cachedReadTokens: 5000, outputTokens: 100, thoughtTokens: 50, totalTokens: 15100 }),
    { input: 15000, cached: 5000, output: 100 },
  );
  // Real agy 1.5.29 Turn 2 from #25.
  assert.deepEqual(
    acpUsage({ inputTokens: 2290, cachedReadTokens: 8757, outputTokens: 64, thoughtTokens: 52, totalTokens: 11111 }),
    { input: 11047, cached: 8757, output: 64 },
  );
  // Claude-style uncached inputTokens (< cachedReadTokens) plus cachedWriteTokens and thoughtTokens > outputTokens.
  assert.deepEqual(
    acpUsage({ inputTokens: 278, outputTokens: 4, thoughtTokens: 12, cachedReadTokens: 30214, cachedWriteTokens: 100 }),
    { input: 30592, cached: 30214, output: 12 },
  );
  // Claude ACP Turn 1 with cachedWriteTokens > 0 and cachedReadTokens === 0.
  assert.deepEqual(
    acpUsage({ inputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 802, outputTokens: 50 }),
    { input: 804, cached: 0, output: 50 },
  );
  assert.deepEqual(
    acpUsage({ input_tokens: 120, output_tokens: 15, thinking_tokens: 5, cache_read_tokens: 40 }),
    { input: 120, cached: 40, output: 15 },
  );
  // Context occupancy notifications must never clobber turn token counts.
  assert.equal(acpUsage({ sessionUpdate: 'usage_update', used: 10970, size: 1048576 }), null);
  assert.deepEqual(
    acpContextUsage({ sessionUpdate: 'usage_update', used: 10970, size: 1048576 }),
    { used: 10970, size: 1048576 },
  );
  assert.equal(acpContextUsage({ used: 100, size: 0 }), null);
  assert.equal(acpUsage(null), null);
  assert.equal(acpUsage({}), null);
});

test('config option helpers flatten groups, locate v1/v2 selectors, build params, and choose effort fallbacks', () => {
  const flat = flattenConfigOptions([
    { value: 'low', name: 'Low' },
    { group: 'advanced', name: 'Advanced', options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
  ]);
  assert.deepEqual(flat.map((o) => o.value), ['low', 'high', 'xhigh']);

  const cfgOpts = [
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
    { id: 'model_select', name: 'Model', category: 'model', type: 'select', currentValue: 'a', options: [] },
    { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: 'medium', options: [] },
  ];
  assert.equal(findConfigOption(cfgOpts, 'model')?.id, 'model_select');
  assert.equal(findConfigOption(cfgOpts, 'thought_level')?.id, 'reasoning_effort');

  // ACP v2 uses configId + type: 'id'.
  const v2Opts = [
    { configId: 'model', category: 'model', currentValue: 'sonnet', options: [] },
    { configId: 'thought_level', currentValue: 'low', options: [] },
  ];
  assert.equal(configOptionId(v2Opts[0]), 'model');
  assert.equal(findConfigOption(v2Opts, 'thought_level')?.configId, 'thought_level');
  assert.deepEqual(setConfigOptionParams('v1', 's1', cfgOpts[2], 'high'), {
    sessionId: 's1', configId: 'reasoning_effort', value: 'high',
  });
  assert.deepEqual(setConfigOptionParams('v2', 's2', v2Opts[0], 'opus'), {
    sessionId: 's2', configId: 'model', type: 'id', value: 'opus',
  });

  assert.equal(pickFallbackEffort(['medium', 'high'], 'low'), 'medium');
  assert.equal(pickFallbackEffort(['low', 'medium', 'high'], 'max'), 'low');
  assert.equal(pickFallbackEffort(['high'], 'low'), 'high');
  assert.equal(pickFallbackEffort([], 'low'), null);
});

test('isPublicHttpUrl blocks private, loopback, link-local and non-HTTP URLs', () => {
  assert.equal(isPublicHttpUrl('https://www.wowhead.com/forever/guide/deadmines'), true);
  assert.equal(isPublicHttpUrl('http://example.com/path?q=1'), true);
  assert.equal(isPublicHttpUrl('http://127.0.0.1:47365/api/status'), false);
  assert.equal(isPublicHttpUrl('http://localhost:8080/'), false);
  assert.equal(isPublicHttpUrl('http://sub.localhost/'), false);
  assert.equal(isPublicHttpUrl('http://myhost.local/'), false);
  assert.equal(isPublicHttpUrl('http://[::1]:3000/'), false);
  assert.equal(isPublicHttpUrl('http://[::ffff:127.0.0.1]/'), false);
  assert.equal(isPublicHttpUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isPublicHttpUrl('http://10.0.0.1/'), false);
  assert.equal(isPublicHttpUrl('http://172.16.0.1/'), false);
  assert.equal(isPublicHttpUrl('http://192.168.1.1/'), false);
  assert.equal(isPublicHttpUrl('file:///etc/passwd'), false);
  assert.equal(isPublicHttpUrl('not a url'), false);
});

test('acpPermissionResponse enforces allowWeb, extensible MCP allowlist, and fail-closed safety rules', () => {
  const webFetch = {
    toolCallId: 'tc1',
    kind: 'fetch',
    name: 'read_url_content',
    title: 'Read URL content from https://www.wowhead.com/forever/guide/deadmines',
    rawInput: { Url: 'https://www.wowhead.com/forever/guide/deadmines' },
  };
  const webSearch = {
    toolCallId: 'tc2',
    kind: 'search',
    name: 'search_web',
    title: 'Search the web: Deadmines WoW Forever',
    rawInput: { query: 'Deadmines WoW Forever' },
  };
  const localCmd = { toolCallId: 'tc3', kind: 'execute', title: 'Run ls', rawInput: { CommandLine: 'ls' } };
  const localRead = { toolCallId: 'tc4', kind: 'read', title: 'Read config.json', locations: [{ path: 'C:\\config.json' }] };
  const localEdit = { toolCallId: 'tc5', kind: 'edit', title: 'Edit file' };
  const localDelete = { toolCallId: 'tc6', kind: 'delete', title: 'Delete file' };
  const localGrep = { toolCallId: 'tc7', kind: 'search', title: 'Grep "secret" in /', rawInput: { DirectoryPath: '/' } };
  const localFind = { toolCallId: 'tc8', kind: 'search', title: 'Files named *.js', rawInput: { Pattern: '*.js' } };
  const browserTool = { toolCallId: 'tc9', kind: 'fetch', name: 'browser_subagent', title: 'Open browser' };
  const execUrlTool = { toolCallId: 'tc10', kind: 'fetch', name: 'execute_url', title: 'Execute URL' };
  const mcpTool = { toolCallId: 'tc11', kind: 'other', name: 'mcp_server_fetch', title: 'Calling MCP tool' };
  const wowMcpTool = { toolCallId: 'tc11b', kind: 'other', name: 'mcp__forever_ai_companion_wow__get_bank', title: 'Read WoW bank' };
  const ssrfFetch = {
    toolCallId: 'tc12',
    kind: 'fetch',
    name: 'read_url_content',
    title: 'Fetch http://127.0.0.1:47365/api/status',
    rawInput: { Url: 'http://127.0.0.1:47365/api/status' },
  };
  const fileUriFetch = {
    toolCallId: 'tc13',
    kind: 'fetch',
    name: 'web_fetch',
    rawInput: { url: 'file:///etc/passwd' },
  };

  for (const tc of [webFetch, webSearch, localCmd, localRead, localEdit, wowMcpTool]) {
    assert.deepEqual(
      acpPermissionResponse({ toolCall: tc, options: PERM_OPTIONS }, { allowWeb: false }),
      { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    );
  }

  assert.equal(isWebLookupTool(webFetch), true);
  assert.equal(isWebLookupTool(webSearch), true);
  assert.deepEqual(
    acpPermissionResponse({ toolCall: webFetch, options: PERM_OPTIONS }, { allowWeb: true }),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  assert.deepEqual(
    acpPermissionResponse({ toolCall: webSearch, options: PERM_OPTIONS }, { allowWeb: true }),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );

  for (const denied of [localCmd, localRead, localEdit, localDelete, localGrep, localFind, browserTool, execUrlTool, mcpTool, wowMcpTool, ssrfFetch, fileUriFetch]) {
    assert.equal(isWebLookupTool(denied), false, denied.title || denied.name);
    assert.deepEqual(
      acpPermissionResponse({ toolCall: denied, options: PERM_OPTIONS }, { allowWeb: true }),
      { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    );
  }

  // Extensible allowlist permits explicit companion MCP tools while keeping unknown MCP/local tools blocked.
  const allowedMcp = ['mcp__forever_ai_companion_wow__*'];
  assert.equal(isAllowedMcpTool(wowMcpTool, allowedMcp), true);
  assert.equal(isAllowedMcpTool(mcpTool, allowedMcp), false);
  assert.deepEqual(
    acpPermissionResponse({ toolCall: wowMcpTool, options: PERM_OPTIONS }, { allowWeb: false, allowedMcpTools: allowedMcp }),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  assert.deepEqual(
    acpPermissionResponse({ toolCall: mcpTool, options: PERM_OPTIONS }, { allowWeb: false, allowedMcpTools: allowedMcp }),
    { outcome: { outcome: 'selected', optionId: 'reject-once' } },
  );

  // Antigravity 1.6+ lazy MCP wrapper (`call_mcp_tool`) + per-session `_<8hex>` server suffix + "MCP tool" title.
  const agyLazyMcp = {
    name: 'call_mcp_tool',
    title: 'Call MCP tool forever_ai_companion_wow_87269b63/get_abilities',
    kind: 'other',
    rawInput: {
      ServerName: 'forever_ai_companion_wow_87269b63',
      ToolName: 'get_abilities',
      Arguments: '{}',
    },
  };
  const agyDirectSlash = {
    name: 'forever_ai_companion_wow_87269b63/get_storage',
    title: 'MCP tool: get_storage',
    kind: 'other',
  };
  const agyTitleOnly = {
    title: 'MCP tool forever_ai_companion_wow_87269b63/get_abilities',
    kind: 'other',
  };
  assert.equal(isAllowedMcpTool(agyLazyMcp, allowedMcp), true);
  assert.equal(isAllowedMcpTool(agyDirectSlash, allowedMcp), true);
  assert.equal(isAllowedMcpTool(agyTitleOnly, allowedMcp), true);
  assert.equal(isWebLookupTool(agyLazyMcp), false);

  // Live agy 1.6.0 permission request captured in #45: the call_mcp_tool wrapper is `kind: "execute"`.
  const agyLiveLazyMcp = {
    toolCallId: 'call_8804505042098912345',
    name: 'call_mcp_tool',
    title: 'MCP Tool get_recipes',
    kind: 'execute',
    rawInput: { Arguments: '{"profession":"Tailoring"}', ServerName: 'forever_ai_companion_wow', ToolName: 'get_recipes' },
  };
  assert.equal(isAllowedMcpTool(agyLiveLazyMcp, allowedMcp), true);
  assert.deepEqual(
    acpPermissionResponse({ toolCall: agyLiveLazyMcp, options: PERM_OPTIONS }, { allowedMcpTools: allowedMcp }),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  // `execute` stays fail-closed for anything that is not an allowlisted wrapped MCP tool.
  for (const deniedExecute of [
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, ServerName: 'other_mcp_server' } },
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, ToolName: 'run_command' } },
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, Command: 'del /s *' } },
    { ...agyLiveLazyMcp, name: 'run_command', rawInput: { ServerName: 'forever_ai_companion_wow', ToolName: 'get_recipes' } },
    { name: 'forever_ai_companion_wow/get_recipes', kind: 'execute' },
  ]) {
    assert.equal(isAllowedMcpTool(deniedExecute, allowedMcp), false, JSON.stringify(deniedExecute));
  }

  // Fail-closed checks for spoofed/foreign/dangerous MCP calls through call_mcp_tool or bad suffixes.
  for (const deniedMcp of [
    { name: 'call_mcp_tool', title: 'forever_ai_companion_wow/get_abilities', rawInput: { ServerName: 'other_mcp_server', ToolName: 'get_abilities' } },
    { name: 'call_mcp_tool', rawInput: { ServerName: 'forever_ai_companion_wow_nothex!!', ToolName: 'get_abilities' } },
    { name: 'call_mcp_tool', rawInput: { ServerName: 'forever_ai_companion_wow_87269b63', ToolName: 'read_file' } },
    { name: 'forever_ai_companion_wow_evil/get_abilities', kind: 'other' },
    { name: 'forever_ai_companion_wow_87269b63/run_command', kind: 'other' },
  ]) {
    assert.equal(isAllowedMcpTool(deniedMcp, allowedMcp), false, JSON.stringify(deniedMcp));
  }

  assert.deepEqual(
    acpPermissionResponse({ toolCall: localCmd, options: [{ optionId: 'no-always', name: 'No', kind: 'reject_always' }] }, { allowWeb: true }),
    { outcome: { outcome: 'selected', optionId: 'no-always' } },
  );
  assert.deepEqual(
    acpPermissionResponse({ toolCall: localCmd, options: [] }, { allowWeb: true }),
    { outcome: { outcome: 'cancelled' } },
  );
});

const FAKE_GENERIC_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_ACP_TEST_LOG;
const mode = process.env.FAKE_ACP_TEST_MODE || 'standard';
const record = (entry) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};

let buf = '';
let nextReqId = 100;
let nextSessionNum = 0;
let dropNextSession = false;
const activeSessions = new Set();
const pendingClient = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = nextReqId++;
  pendingClient.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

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
    record({ method: msg.method, params: msg.params });
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'FakeACP', version: '1.0' } } });
    } else if (msg.method === 'session/new') {
      if (mode === 'legacy') {
        activeSessions.add('s-legacy');
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-legacy', models: { currentModelId: 'default-model', availableModels: [] } } });
      } else {
        const sid = 's-' + (++nextSessionNum);
        activeSessions.add(sid);
        if (mode === 'expire-second' && nextSessionNum === 1) dropNextSession = true;
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: sid,
            configOptions: [
              { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm-default', options: [{ value: 'm-default', name: 'Default' }, { value: 'm-fast', name: 'Fast' }] },
              { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] },
            ],
          },
        });
      }
    } else if (msg.method === 'session/set_config_option') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: msg.params.configId === 'model' ? msg.params.value : 'm-fast', options: [{ value: 'm-default', name: 'Default' }, { value: 'm-fast', name: 'Fast' }] },
            { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: msg.params.configId === 'thought_level' ? msg.params.value : 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] },
          ],
        },
      });
    } else if (msg.method === 'session/set_model') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/prompt') {
      if (mode === 'hang') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'running' } } });
        continue;
      }
      if (dropNextSession && msg.params.sessionId === 's-1' && !activeSessions.has('s-1')) {
        dropNextSession = false;
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown session: s-1' } });
        continue;
      }
      if (dropNextSession && msg.params.sessionId === 's-1') {
        activeSessions.delete('s-1');
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-web',
            kind: 'fetch',
            name: 'read_url_content',
            title: 'Read URL content from https://example.com',
            rawInput: { Url: 'https://example.com' },
          },
        },
      });
      const webPerm = await callClient('session/request_permission', {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: 'tc-web', title: 'Read URL content from https://example.com' },
        options: [
          { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const fsResp = await callClient('fs/read_text_file', { sessionId: msg.params.sessionId, path: 'secret.txt' });
      record({ permDecision: webPerm.result, fsError: fsResp.error });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echoed user' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secret thought' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world.' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, cachedReadTokens: 20, totalTokens: 60 } } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

test('a turn without a session key executes the full ACP lifecycle, merges tool_call context, and cleans up on timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-acp-test-'));
  const script = path.join(dir, 'fake-acp.mjs');
  const logFile = path.join(dir, 'calls.json');
  fs.writeFileSync(script, FAKE_GENERIC_ACP);
  process.env.FAKE_ACP_TEST_LOG = logFile;
  t.after(() => {
    delete process.env.FAKE_ACP_TEST_LOG;
    delete process.env.FAKE_ACP_TEST_MODE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = ({ timers, ...opts }) => createAcpEngine({ storeFile: null, timers }).prompt(opts);
  const r1 = await run({
    bin: process.execPath,
    args: [script],
    cwd: dir,
    prompt: 'Hi',
    model: 'm-fast',
    effort: 'low',
    webSearch: true,
    timeoutMs: 10000,
  });
  assert.equal(r1.text, 'Hello world.');
  assert.equal(r1.model, 'm-fast');
  assert.equal(r1.stopReason, 'end_turn');
  assert.deepEqual(r1.usage, { input: 50, cached: 20, output: 10 });

  const calls1 = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.deepEqual(calls1[0], {
    method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'forever-ai-companion', version: 'unknown' } },
  });
  assert.deepEqual(calls1[1], { method: 'session/new', params: { cwd: dir, mcpServers: [] } });
  assert.deepEqual(calls1[2], { method: 'session/set_config_option', params: { sessionId: 's-1', configId: 'model', value: 'm-fast' } });
  assert.deepEqual(calls1[3], { method: 'session/set_config_option', params: { sessionId: 's-1', configId: 'thought_level', value: 'low' } });
  assert.deepEqual(calls1[5].permDecision, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.equal(calls1[5].fsError.code, -32601);

  fs.writeFileSync(logFile, '[]');
  process.env.FAKE_ACP_TEST_MODE = 'legacy';
  const r2 = await run({
    bin: process.execPath,
    args: [script],
    cwd: dir,
    prompt: 'Hi',
    model: 'legacy-m',
    effort: 'low',
    webSearch: false,
    timeoutMs: 10000,
  });
  assert.equal(r2.model, 'legacy-m');
  const calls2 = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.ok(calls2.some((c) => c.method === 'session/set_model' && c.params.modelId === 'legacy-m'));
  assert.deepEqual(calls2.find((c) => c.permDecision)?.permDecision, { outcome: { outcome: 'selected', optionId: 'reject-once' } });

  fs.writeFileSync(logFile, '[]');
  process.env.FAKE_ACP_TEST_MODE = 'hang';
  const hangClock = createFakeTimers();
  let markHangRunning;
  const hangRunning = new Promise((resolve) => { markHangRunning = resolve; });
  let hangRejected = false;
  const hangPromise = run({
    bin: process.execPath,
    args: [script],
    cwd: dir,
    prompt: 'Hi',
    timeoutMs: 10000,
    inactivityTimeoutMs: 250,
    timers: hangClock,
    onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') markHangRunning(); },
  });
  hangPromise.catch(() => { hangRejected = true; });
  await hangRunning;
  await hangClock.tick(249);
  assert.equal(hangRejected, false, 'the inactivity timeout must not fire before 250ms');
  await hangClock.tick(1);
  await assert.rejects(hangPromise, (e) => e?.code === 'ACP_TIMEOUT');
  const calls3 = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.ok(calls3.some((c) => c.method === 'session/cancel' && c.params.sessionId === 's-1'));
});

test('createAcpSessionPool reuses server and per-chat sessions, handles context switches and stale session recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-acp-pool-'));
  const script = path.join(dir, 'fake-acp.mjs');
  const logFile = path.join(dir, 'calls.json');
  fs.writeFileSync(script, FAKE_GENERIC_ACP);
  process.env.FAKE_ACP_TEST_LOG = logFile;
  const pool = createAcpSessionPool({ idleTimeoutMs: 60000, maxSessions: 10 });
  t.after(async () => {
    await pool.close();
    delete process.env.FAKE_ACP_TEST_LOG;
    delete process.env.FAKE_ACP_TEST_MODE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const baseOpts = { bin: process.execPath, args: [script], cwd: dir, timeoutMs: 10000 };

  const a1 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-A',
    contextKey: 'ctx-v1',
    model: 'm-fast',
    effort: 'low',
    webSearch: true,
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: chat A turn 1' : 'INC: chat A turn 1'),
  });
  assert.equal(a1.sessionId, 's-1');
  assert.equal(a1.reusedSession, false);
  assert.equal(a1.text, 'Hello world.');
  assert.deepEqual(pool.stats(), { servers: 1, sessions: 1 });

  const a2 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-A',
    contextKey: 'ctx-v1',
    model: 'm-fast',
    effort: 'low',
    webSearch: false,
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: chat A turn 2' : 'INC: chat A turn 2'),
  });
  assert.equal(a2.sessionId, 's-1');
  assert.equal(a2.reusedSession, true);

  const b1 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-B',
    contextKey: 'ctx-v1',
    webSearch: true,
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: chat B turn 1' : 'INC: chat B turn 1'),
  });
  assert.equal(b1.sessionId, 's-2');
  assert.equal(b1.reusedSession, false);
  assert.deepEqual(pool.stats(), { servers: 1, sessions: 2 });

  const a3 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-A',
    contextKey: 'ctx-v2',
    webSearch: true,
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: chat A ctx-v2' : 'INC: chat A ctx-v2'),
  });
  assert.equal(a3.sessionId, 's-3');
  assert.equal(a3.reusedSession, false);

  const calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(calls.filter((c) => c.method === 'initialize').length, 1, 'server initialized only once');
  assert.equal(calls.filter((c) => c.method === 'session/new').length, 3, 'one session/new per new chat/context');
  const prompts = calls.filter((c) => c.method === 'session/prompt');
  assert.deepEqual(
    prompts.map((p) => [p.params.sessionId, p.params.prompt[0].text]),
    [
      ['s-1', 'SEED: chat A turn 1'],
      ['s-1', 'INC: chat A turn 2'],
      ['s-2', 'SEED: chat B turn 1'],
      ['s-3', 'SEED: chat A ctx-v2'],
    ],
  );
  const perms = calls.filter((c) => c.permDecision).map((c) => c.permDecision.outcome.optionId);
  assert.deepEqual(perms, ['allow-once', 'reject-once', 'allow-once', 'allow-once']);

  await pool.close();
  assert.deepEqual(pool.stats(), { servers: 0, sessions: 0 });
  fs.writeFileSync(logFile, '[]');
  process.env.FAKE_ACP_TEST_MODE = 'expire-second';
  const e1 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-exp',
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: exp 1' : 'INC: exp 1'),
  });
  assert.equal(e1.sessionId, 's-1');
  const e2 = await pool.prompt({
    ...baseOpts,
    sessionKey: 'chat-exp',
    buildPrompt: ({ isNewSession }) => (isNewSession ? 'SEED: exp 2' : 'INC: exp 2'),
  });
  assert.equal(e2.sessionId, 's-2');
  assert.equal(e2.reusedSession, false);
  const expPrompts = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.method === 'session/prompt');
  assert.deepEqual(
    expPrompts.map((p) => [p.params.sessionId, p.params.prompt[0].text]),
    [
      ['s-1', 'SEED: exp 1'],
      ['s-1', 'INC: exp 2'],
      ['s-2', 'SEED: exp 2'],
    ],
  );

  await pool.close();
  delete process.env.FAKE_ACP_TEST_MODE;
  const idleClock = createFakeTimers();
  const idlePool = createAcpSessionPool({ idleTimeoutMs: 80, timers: idleClock });
  t.after(() => idlePool.close());
  await idlePool.prompt({ ...baseOpts, sessionKey: 'idle-chat', prompt: 'Hi' });
  assert.equal(idlePool.stats().servers, 1);
  await idleClock.tick(79);
  assert.equal(idlePool.stats().servers, 1);
  await idleClock.tick(1);
  assert.equal(idlePool.stats().servers, 0);
  await idlePool.close();
});

test('detectAcpVersion checks "info" in response (never protocolVersion)', () => {
  assert.equal(detectAcpVersion({ protocolVersion: 2, agentInfo: { name: 'agy', version: '1.5.29' }, agentCapabilities: {} }), 'v1');
  assert.equal(detectAcpVersion({ protocolVersion: 1, info: { name: 'claude-agent-acp', version: '0.117.1' }, capabilities: {} }), 'v2');
  assert.equal(detectAcpVersion({ protocolVersion: 2, info: { name: 'claude-agent-acp', version: '0.117.1' }, capabilities: {} }), 'v2');
  assert.equal(detectAcpVersion(null), 'v1');
});

const FAKE_ENGINE_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_ENG_LOG;
const stateFile = process.env.FAKE_ENG_STATE;
const modeFile = process.env.FAKE_ENG_MODE_FILE;
const getCtrl = () => {
  try { return modeFile && fs.existsSync(modeFile) ? JSON.parse(fs.readFileSync(modeFile, 'utf8')) : {}; }
  catch { return {}; }
};
const record = (entry) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { nextNum: 0, sessions: {} });
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));

let buf = '';
let nextReqId = 900;
const pendingClient = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = nextReqId++;
  pendingClient.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

let activePrompt = null;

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
    record({ method: msg.method, params: msg.params });

    if (msg.method === 'initialize') {
      const isV2 = Boolean(getCtrl().v2 ?? (process.env.FAKE_ENG_V2 === '1'));
      if (isV2) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'FakeV2', version: '2.0' },
            capabilities: { session: { compaction: {}, systemPrompt: { mode: { override: {} } } } },
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2, // intentionally 2 without "info" to verify "info" in response rule
            agentInfo: { name: 'FakeV1', version: '1.5.29' },
            agentCapabilities: { sessionCapabilities: { resume: {} } },
          },
        });
      }
      continue;
    }

    const isV2 = Boolean(getCtrl().v2 ?? (process.env.FAKE_ENG_V2 === '1'));
    const makeConfig = (m, e) => (isV2
      ? [
        { configId: 'model', category: 'model', currentValue: m, options: [{ value: 'm-default', name: 'Default' }, { value: 'm-fast', name: 'Fast' }] },
        { configId: 'thought_level', category: 'thought_level', currentValue: e, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      ]
      : [
        { id: 'model', category: 'model', currentValue: m, options: [{ value: 'm-default', name: 'Default' }, { value: 'm-fast', name: 'Fast' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: e, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      ]);

    if (msg.method === 'session/new') {
      const st = readState();
      const sid = 'eng-s-' + (++st.nextNum);
      st.sessions[sid] = { model: 'm-default', effort: 'high' };
      writeState(st);
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: makeConfig('m-default', 'high') } });
    } else if (msg.method === 'session/resume') {
      const st = readState();
      if (getCtrl().corruptResume || process.env.FAKE_ENG_CORRUPT_RESUME === '1' || !st.sessions[msg.params.sessionId]) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid session: corrupted' } });
        continue;
      }
      // Cross-process resume resets model/effort back to defaults (just like agy 1.5.29).
      st.sessions[msg.params.sessionId] = { model: 'm-default', effort: 'high' };
      writeState(st);
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { sessionId: msg.params.sessionId, configOptions: makeConfig('m-default', 'high') },
      });
    } else if (msg.method === 'session/load') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/load must never be called' } });
    } else if (msg.method === 'session/set_config_option') {
      const st = readState();
      const cur = st.sessions[msg.params.sessionId] || { model: 'm-default', effort: 'high' };
      if (msg.params.configId === 'model') cur.model = msg.params.value;
      if (msg.params.configId === 'thought_level') cur.effort = msg.params.value;
      st.sessions[msg.params.sessionId] = cur;
      writeState(st);
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeConfig(cur.model, cur.effort) } });
    } else if (msg.method === 'session/cancel') {
      record({ method: 'session/cancel', sessionId: msg.params.sessionId });
      if (activePrompt && activePrompt.sessionId === msg.params.sessionId) {
        if (activePrompt.timer) clearTimeout(activePrompt.timer);
        const promptId = activePrompt.id;
        activePrompt = null;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' } } });
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
      }
    } else if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId;
      const ctrl = getCtrl();
      const mode = ctrl.promptMode || process.env.FAKE_ENG_PROMPT_MODE || 'normal';
      if (mode === 'corrupt-once') {
        if (modeFile) fs.writeFileSync(modeFile, JSON.stringify({ ...ctrl, promptMode: 'normal' }));
        process.env.FAKE_ENG_PROMPT_MODE = 'normal';
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Corrupted session state: ' + sid } });
        continue;
      }
      if (mode === 'refuse') {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
        continue;
      }
      if (mode === 'stream-slow') {
        const waitGate = async (step) => {
          if (!ctrl.stepUrl) return;
          await fetch(ctrl.stepUrl + '/' + step);
        };
        (async () => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } } } });
          await waitGate(1);
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } } } });
          await waitGate(2);
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'C' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } } });
        })().catch(() => {});
        continue;
      }
      if (mode === 'mcp-slow') {
        (async () => {
          await callClient('mcp/message', {
            sessionId: sid,
            message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } },
          });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PermOK' } } } });
          if (ctrl.pauseAfterMcp && ctrl.stepUrl) await fetch(ctrl.stepUrl + '/after-mcp');
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
        })().catch(() => {});
        continue;
      }
      if (mode === 'wait-cancel') {
        activePrompt = { id: msg.id, sessionId: sid, timer: null };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'running' } } });
        continue;
      }
      if (mode === 'hang') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'running' } } });
        continue;
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', status: 'in_progress', kind: 'search', name: 'search_web', title: 'Searching Forever' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'compaction_update', status: 'in_progress' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'compaction_update', status: 'completed', summary: 'compact ok' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 2500, size: 1000000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Engine reply.' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } } });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 12, totalTokens: 192 },
        },
      });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

test('AcpEngine handles v1/v2 configId, atomic persistence, session/resume, rollover, quarantine, delta rollback, and onUpdate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-engine-'));
  const script = path.join(dir, 'fake-engine.mjs');
  const logFile = path.join(dir, 'eng-calls.json');
  const stateFile = path.join(dir, 'eng-state.json');
  const modeFile = path.join(dir, 'eng-mode.json');
  const storeFile = path.join(dir, 'acp-sessions.json');
  const setCtrl = (patch) => fs.writeFileSync(modeFile, JSON.stringify(patch));
  setCtrl({});
  fs.writeFileSync(script, FAKE_ENGINE_ACP);
  process.env.FAKE_ENG_LOG = logFile;
  process.env.FAKE_ENG_STATE = stateFile;
  process.env.FAKE_ENG_MODE_FILE = modeFile;

  let engine = createAcpEngine({ storeFile, idleTimeoutMs: 60000 });
  t.after(async () => {
    await engine.close();
    for (const k of ['FAKE_ENG_LOG', 'FAKE_ENG_STATE', 'FAKE_ENG_MODE_FILE', 'FAKE_ENG_V2', 'FAKE_ENG_PROMPT_MODE', 'FAKE_ENG_CORRUPT_RESUME']) {
      delete process.env[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = {
    provider: 'test-v1',
    bin: process.execPath,
    args: [script],
    cwd: dir,
    sessionKey: 'chat-1',
    anchoredPrefix: 'prefix-A',
    model: 'm-fast',
    effort: 'low',
    timeoutMs: 10000,
  };

  // 1. Turn 1 creates eng-s-1, emits normalized onUpdate events, and persists AcpSessionRecord.
  const updates = [];
  const r1 = await engine.prompt({
    ...base,
    turnId: 't1',
    buildPrompt: ({ state }) => {
      state.lastMemoryRev = 7;
      state.sentDelta = 'delta-1';
      return 'Turn 1';
    },
    onUpdate: (ev) => updates.push(ev),
  });
  assert.equal(r1.protocolGen, 'v1');
  assert.equal(r1.sessionId, 'eng-s-1');
  assert.equal(r1.resumedSession, false);
  assert.deepEqual(r1.usage, { input: 180, cached: 80, output: 12 });
  assert.deepEqual(r1.contextUsage, { used: 2500, size: 1000000 });
  assert.ok(updates.some((u) => u.type === 'thought_delta' && u.text === 'pondering'));
  assert.ok(updates.some((u) => u.type === 'text_delta' && u.text === 'Engine reply.'));
  assert.ok(updates.some((u) => u.type === 'tool_activity' && u.name === 'search_web'));
  assert.ok(updates.some((u) => u.type === 'usage_update' && u.used === 2500 && u.size === 1000000));
  assert.ok(updates.some((u) => u.type === 'compaction_update' && u.status === 'completed'));
  assert.ok(updates.some((u) => u.type === 'status' && u.state === 'idle'));

  const persisted1 = loadAcpSessions(storeFile);
  const rec1 = persisted1.sessions['test-v1::chat-1'];
  assert.equal(rec1.sessionId, 'eng-s-1');
  assert.equal(rec1.lastTurnId, 't1');
  assert.equal(rec1.turnCount, 1);
  assert.equal(rec1.contextState.lastMemoryRev, 7);

  // 2. Refusal rolls back volatile workingState delta and keeps turnCount / lastTurnId unchanged.
  setCtrl({ promptMode: 'refuse' });
  await assert.rejects(
    engine.prompt({
      ...base,
      lastTurnId: 't1',
      turnId: 't2-refused',
      buildPrompt: ({ state }) => {
        state.lastMemoryRev = 999;
        state.sentDelta = 'should-rollback';
        return 'Turn 2 refused';
      },
    }),
    /declined/,
  );
  setCtrl({});
  const afterRefusal = loadAcpSessions(storeFile).sessions['test-v1::chat-1'];
  assert.equal(afterRefusal.lastTurnId, 't1');
  assert.equal(afterRefusal.turnCount, 1);
  assert.equal(afterRefusal.contextState.lastMemoryRev, 7);
  assert.equal(afterRefusal.contextState.sentDelta, 'delta-1');

  // 3. Restart engine -> recovers via session/resume (NEVER session/load) and re-applies model + thought_level.
  await engine.close();
  fs.writeFileSync(logFile, '[]');
  const observed = [];
  engine = createAcpEngine({ storeFile, idleTimeoutMs: 60000, catalog: { observe: (...args) => observed.push(args) } });
  let seenStateOnResume = null;
  const r2 = await engine.prompt({
    ...base,
    lastTurnId: 't1',
    turnId: 't2',
    buildPrompt: ({ isNewSession, isResumedSession, state }) => {
      seenStateOnResume = { isNewSession, isResumedSession, ...state };
      state.lastMemoryRev = 8;
      return 'Turn 2 resumed';
    },
  });
  assert.equal(r2.sessionId, 'eng-s-1');
  assert.equal(r2.resumedSession, true);
  // The resume path feeds the Model Catalog too (not only session/new).
  assert.equal(observed.length, 1);
  assert.equal(observed[0][0], 'test-v1');
  assert.deepEqual(observed[0][1].find((o) => o.category === 'model').options.map((o) => o.value), ['m-default', 'm-fast']);
  assert.deepEqual(seenStateOnResume, { isNewSession: false, isResumedSession: true, lastMemoryRev: 7, sentDelta: 'delta-1' });
  const resumeCalls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.ok(resumeCalls.some((c) => c.method === 'session/resume' && c.params.sessionId === 'eng-s-1'));
  assert.ok(!resumeCalls.some((c) => c.method === 'session/load'), 'session/load must never be called');
  const setCfgs = resumeCalls.filter((c) => c.method === 'session/set_config_option');
  assert.ok(setCfgs.some((c) => c.params.configId === 'model' && c.params.value === 'm-fast'));
  assert.ok(setCfgs.some((c) => c.params.configId === 'thought_level' && c.params.value === 'low'));

  // 4. Corrupted session on session/resume is quarantined and retries 1x with fresh session/new.
  await engine.close();
  setCtrl({ corruptResume: true });
  engine = createAcpEngine({ storeFile, idleTimeoutMs: 60000 });
  const r3 = await engine.prompt({ ...base, lastTurnId: 't2', turnId: 't3', prompt: 'Turn 3' });
  setCtrl({});
  assert.equal(r3.sessionId, 'eng-s-2');
  assert.equal(r3.resumedSession, false);
  const afterQuarantine = loadAcpSessions(storeFile);
  assert.ok(afterQuarantine.quarantined.some((q) => q.sessionId === 'eng-s-1'));
  assert.equal(afterQuarantine.sessions['test-v1::chat-1'].sessionId, 'eng-s-2');

  // 4b. Corrupted session on session/prompt is quarantined and retries 1x with fresh session/new.
  setCtrl({ promptMode: 'corrupt-once' });
  const r3b = await engine.prompt({ ...base, lastTurnId: 't3', turnId: 't3b', prompt: 'Turn 3b' });
  setCtrl({});
  assert.equal(r3b.sessionId, 'eng-s-3');
  assert.ok(loadAcpSessions(storeFile).quarantined.some((q) => q.sessionId === 'eng-s-2'));

  // 5. Rollover on lastTurnId divergence or anchoredPrefix change.
  const r4 = await engine.prompt({ ...base, lastTurnId: 'other-turn', turnId: 't4', prompt: 'Diverged' });
  assert.equal(r4.sessionId, 'eng-s-4');
  const r5 = await engine.prompt({ ...base, anchoredPrefix: 'prefix-B', lastTurnId: 't4', turnId: 't5', prompt: 'Prefix drift' });
  assert.equal(r5.sessionId, 'eng-s-5');

  // 6. ACP v2 uses configId + type: "id".
  setCtrl({ v2: true });
  fs.writeFileSync(logFile, '[]');
  const rv2 = await engine.prompt({
    ...base,
    provider: 'test-v2',
    sessionKey: 'chat-v2',
    turnId: 'v2-1',
    prompt: 'Hello v2',
  });
  setCtrl({});
  assert.equal(rv2.protocolGen, 'v2');
  const v2Calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const v2Configs = v2Calls.filter((c) => c.method === 'session/set_config_option');
  assert.deepEqual(v2Configs[0].params, { sessionId: rv2.sessionId, configId: 'model', type: 'id', value: 'm-fast' });
  assert.deepEqual(v2Configs[1].params, { sessionId: rv2.sessionId, configId: 'thought_level', type: 'id', value: 'low' });
});

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  const setTimeoutFn = (fn, ms = 0) => {
    const id = nextId++;
    const due = now + Math.max(0, Number(ms) || 0);
    const task = { id, fn, due, active: true };
    tasks.set(id, task);
    return { id, unref() { return this; } };
  };
  const clearTimeoutFn = (handle) => {
    const id = typeof handle === 'object' && handle ? handle.id : handle;
    const task = tasks.get(id);
    if (task) task.active = false;
    tasks.delete(id);
  };
  const tick = async (ms) => {
    const target = now + Math.max(0, Number(ms) || 0);
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (!task.active || task.due > target) continue;
        if (!earliest || task.due < earliest.due || (task.due === earliest.due && task.id < earliest.id)) earliest = task;
      }
      if (!earliest) break;
      tasks.delete(earliest.id);
      earliest.active = false;
      now = earliest.due;
      earliest.fn();
      await new Promise((r) => setImmediate(r));
    }
    now = target;
    await new Promise((r) => setImmediate(r));
  };
  return { setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, tick };
}

test('AcpEngine supports send-barrier cancel (recycleOnCancel vs fast cancel) and activity-based inactivity watchdog', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-cancel-'));
  const script = path.join(dir, 'fake-engine.mjs');
  const logFile = path.join(dir, 'cancel-calls.json');
  const stateFile = path.join(dir, 'cancel-state.json');
  const modeFile = path.join(dir, 'cancel-mode.json');
  const storeFile = path.join(dir, 'acp-sessions.json');
  const setCtrl = (patch) => fs.writeFileSync(modeFile, JSON.stringify(patch));
  setCtrl({});
  fs.writeFileSync(script, FAKE_ENGINE_ACP);
  process.env.FAKE_ENG_LOG = logFile;
  process.env.FAKE_ENG_STATE = stateFile;
  process.env.FAKE_ENG_MODE_FILE = modeFile;

  const gates = new Map();
  const pendingDone = [];
  const gateServer = http.createServer((req, res) => {
    const step = (req.url || '').replace(/^\//, '');
    if (gates.has(step)) {
      const done = () => { res.writeHead(200); res.end('ok'); };
      pendingDone.push(done);
      gates.get(step)(done);
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolve) => gateServer.listen(0, '127.0.0.1', resolve));
  const stepUrl = `http://127.0.0.1:${gateServer.address().port}`;

  const clock = createFakeTimers();
  const engine = createAcpEngine({ storeFile, idleTimeoutMs: 60000, defaultCancelGraceMs: 400, timers: clock });
  t.after(async () => {
    for (const done of pendingDone) { try { done(); } catch {} }
    await engine.close();
    gateServer.closeAllConnections?.();
    await new Promise((resolve) => gateServer.close(resolve));
    for (const k of ['FAKE_ENG_LOG', 'FAKE_ENG_STATE', 'FAKE_ENG_MODE_FILE', 'FAKE_ENG_PROMPT_MODE']) delete process.env[k];
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const base = { bin: process.execPath, args: [script], cwd: dir, timeoutMs: 10000 };
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  // 1. Fast cancel (Claude ACP: recycleOnCancel: false) keeps warm subprocess alive.
  setCtrl({ promptMode: 'wait-cancel' });
  const fastRunning = deferred();
  const fastCheck = assert.rejects(
    engine.prompt({
      ...base,
      provider: 'claude',
      sessionKey: 'c-fast',
      recycleOnCancel: false,
      prompt: 'Slow',
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') fastRunning.resolve(); },
    }),
    (e) => e?.code === 'ACP_CANCELLED',
  );
  await fastRunning.promise;
  const fastCancel = await engine.cancelActiveTurn({ provider: 'claude', sessionKey: 'c-fast' });
  assert.equal(fastCancel.cancelled, true);
  assert.equal(fastCancel.recycled, false);
  await fastCheck;
  assert.equal(engine.stats().servers, 1);

  // 2. Post-interrupt recycle (Antigravity: recycleOnCancel: true) waits for settle then recycles subprocess.
  const agyRunning = deferred();
  const agyCheck = assert.rejects(
    engine.prompt({
      ...base,
      provider: 'agy',
      sessionKey: 'c-agy',
      recycleOnCancel: true,
      prompt: 'Slow agy',
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') agyRunning.resolve(); },
    }),
    (e) => e?.code === 'ACP_CANCELLED',
  );
  await agyRunning.promise;
  const agyCancel = await engine.cancelActiveTurn({ provider: 'agy', sessionKey: 'c-agy' });
  assert.equal(agyCancel.cancelled, true);
  assert.equal(agyCancel.recycled, true);
  await agyCheck;
  assert.equal(engine.stats().servers, 1, 'only agy server was recycled; claude stayed warm');

  // 3. Activity-based watchdog: streaming chunks keep turn alive past inactivityTimeoutMs; silent hang times out.
  const step1 = deferred();
  const step2 = deferred();
  gates.set('1', (done) => { step1.promise.then(done); });
  gates.set('2', (done) => { step2.promise.then(done); });
  const gotA = deferred();
  const gotB = deferred();
  setCtrl({ promptMode: 'stream-slow', stepUrl });
  const streamPromise = engine.prompt({
    ...base,
    provider: 'stream',
    sessionKey: 'c-stream',
    timeoutMs: 5000,
    inactivityTimeoutMs: 140,
    prompt: 'Stream',
    onUpdate: (ev) => {
      if (ev?.type === 'text_delta' && ev.text === 'A') gotA.resolve();
      if (ev?.type === 'text_delta' && ev.text === 'B') gotB.resolve();
    },
  });
  await gotA.promise;
  await clock.tick(100);
  step1.resolve();
  await gotB.promise;
  await clock.tick(100); // total 200ms > 140ms inactivityTimeoutMs without chunk activity reset
  step2.resolve();
  const streamRes = await streamPromise;
  assert.equal(streamRes.text, 'ABC');

  // Async mcp/message handler pauses inactivity timer and resumes it when done.
  const mcpEntered = deferred();
  const mcpRelease = deferred();
  const mcpChunk = deferred();
  const afterMcp = deferred();
  gates.set('after-mcp', (done) => { afterMcp.promise.then(done); });
  setCtrl({ promptMode: 'mcp-slow', pauseAfterMcp: true, stepUrl });
  let mcpRejected = false;
  const mcpPromise = engine.prompt({
    ...base,
    provider: 'stream',
    sessionKey: 'c-stream',
    webSearch: true,
    timeoutMs: 5000,
    inactivityTimeoutMs: 100,
    onUpdate: (ev) => { if (ev?.type === 'text_delta' && ev.text === 'PermOK') mcpChunk.resolve(); },
    onMcpMessage: async () => {
      mcpEntered.resolve();
      await mcpRelease.promise;
      return { jsonrpc: '2.0', id: 1, result: { content: [] } };
    },
    prompt: 'Perm',
  });
  mcpPromise.catch(() => { mcpRejected = true; });
  await mcpEntered.promise;
  await clock.tick(200);
  assert.equal(mcpRejected, false, 'pauseInactivity must hold timer open past 100ms');
  mcpRelease.resolve();
  await mcpChunk.promise;
  await clock.tick(99);
  assert.equal(mcpRejected, false, 'resumed inactivity timer must not fire before 100ms');
  afterMcp.resolve();
  const mcpRes = await mcpPromise;
  assert.equal(mcpRes.text, 'PermOK');

  // Genuine silence past inactivityTimeoutMs cancels and throws ACP_TIMEOUT.
  setCtrl({ promptMode: 'hang' });
  const hangRunning = deferred();
  let hangRejected = false;
  const hangPromise = engine.prompt({
    ...base,
    provider: 'stream',
    sessionKey: 'c-stream',
    timeoutMs: 5000,
    inactivityTimeoutMs: 120,
    prompt: 'Hang',
    onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') hangRunning.resolve(); },
  });
  hangPromise.catch(() => { hangRejected = true; });
  await hangRunning.promise;
  await clock.tick(119);
  assert.equal(hangRejected, false, 'inactivity timeout must not fire before 120ms');
  await clock.tick(1);
  await assert.rejects(hangPromise, (e) => e?.code === 'ACP_TIMEOUT');
  const cancelCalls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.ok(cancelCalls.some((c) => c.method === 'session/cancel'), 'timeout must emit session/cancel');
});
