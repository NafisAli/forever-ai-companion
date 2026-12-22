// Turn Tool Policy (#51): the per-turn set of tools a turn may call is checked
// where a WoW MCP tool call lands, on every provider. Claude ACP never sends
// `session/request_permission` for MCP tools, so the permission handler alone
// is not enough; Antigravity is checked at both places.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpEngine } from '../src/acp/engine.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { env } from '../src/config.js';
import { createWowMcpServer } from '../src/context/wow-mcp.js';
import { NO_TOOLS_POLICY, WOW_MCP_SERVER_NAME, createTurnToolPolicy } from '../src/acp/tool-policy.js';

const WOW_POLICY = createTurnToolPolicy({ wowMcp: true });

// A WoW MCP server with one spy tool, so a test can see whether a handler ran.
function spyServer() {
  const ran = [];
  const refused = [];
  const activity = [];
  const mcp = createWowMcpServer({ onToolRefused: (entry) => refused.push(entry) });
  mcp.registerTools({
    name: 'probe_tool',
    description: 'Spy tool',
    handler: async (args) => { ran.push(args); return { ok: true }; },
  });
  return { mcp, ran, refused, activity };
}

// The exact envelope claude-agent-acp 0.117.1 sends as `mcp/message` (#45).
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
let requestSeq = 0;
const claudeEnvelope = (method, params = {}) => ({
  serverId: WOW_MCP_SERVER_NAME,
  requestId: `mcp-http:${++requestSeq}`,
  method,
  params: { ...params, _meta: META },
  sessionId: 's-claude',
});

test('a Claude mcp/message tools/call runs when the Turn Tool Policy permits it', async (t) => {
  const { mcp, ran, refused, activity } = spyServer();
  t.after(() => mcp.close());
  const res = await mcp.handleMcpMessage(claudeEnvelope('tools/call', { name: 'probe_tool', arguments: { n: 1 } }), {
    sessionId: 's-claude',
    turnActive: true,
    toolPolicy: WOW_POLICY,
    onUpdate: (ev) => activity.push(ev),
  });
  assert.equal(res.result.isError, false);
  assert.deepEqual(res.result.structuredContent, { ok: true });
  assert.deepEqual(ran, [{ n: 1 }]);
  assert.deepEqual(refused, []);
  assert.deepEqual(activity.map((ev) => ev.status), ['in_progress', 'completed']);
});

test('a Claude mcp/message tools/call the Turn Tool Policy refuses never runs and answers a tool error', async (t) => {
  const policies = {
    'no tools': NO_TOOLS_POLICY,
    'web lookup only': createTurnToolPolicy({ webSearch: true }),
    'no policy': undefined,
  };
  for (const [label, toolPolicy] of Object.entries(policies)) {
    const { mcp, ran, refused, activity } = spyServer();
    t.after(() => mcp.close());
    const res = await mcp.handleMcpMessage(claudeEnvelope('tools/call', { name: 'probe_tool', arguments: { n: 2 } }), {
      sessionId: 's-claude',
      turnActive: true,
      toolPolicy,
      onUpdate: (ev) => activity.push(ev),
    });
    assert.equal(res.result.isError, true, label);
    assert.equal(res.result.resultType, 'complete', label);
    assert.match(res.result.content[0].text, /probe_tool/, label);
    assert.deepEqual(ran, [], label);
    assert.deepEqual(activity, [], label);
    assert.equal(refused.length, 1, label);
    assert.equal(refused[0].via, 'mcp/message', label);
    assert.equal(refused[0].sessionId, 's-claude', label);
    assert.equal(refused[0].toolCall.name, 'mcp__forever_ai_companion_wow__probe_tool', label);
  }
});

test('a Claude mcp/message tools/call outside a turn gets "No active turn", while discovery still answers', async (t) => {
  const { mcp, ran } = spyServer();
  t.after(() => mcp.close());
  const outside = { sessionId: 's-claude', turnActive: false, toolPolicy: WOW_POLICY };

  const call = await mcp.handleMcpMessage(claudeEnvelope('tools/call', { name: 'probe_tool', arguments: {} }), outside);
  assert.deepEqual(call, { error: { code: -32000, message: 'No active turn' } });
  assert.deepEqual(ran, []);

  const flat = await mcp.handleMcpMessage(
    { serverId: WOW_MCP_SERVER_NAME, method: 'tools/call', params: { name: 'probe_tool', arguments: {} } },
    outside,
  ).then(() => null, (e) => e.rpcCode);
  assert.equal(flat, -32000);

  const discover = await mcp.handleMcpMessage(claudeEnvelope('server/discover'), outside);
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  const listed = await mcp.handleMcpMessage(claudeEnvelope('tools/list'), outside);
  assert.ok(listed.result.tools.some((tool) => tool.name === 'probe_tool'));
});

test('an Antigravity HTTP /mcp tools/call is checked against the bound turn\'s Turn Tool Policy', async (t) => {
  const { mcp, ran, refused } = spyServer();
  t.after(() => mcp.close());
  const binding = await mcp.createHttpBinding('chat-agy');
  const rpc = async (id, method, params) => (await fetch(binding.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })).json();

  binding.setTurn({ sessionId: 'agy-1', toolPolicy: WOW_POLICY });
  const allowed = await rpc(1, 'tools/call', { name: 'probe_tool', arguments: { n: 3 } });
  assert.equal(allowed.result.isError, false);
  assert.deepEqual(ran, [{ n: 3 }]);

  binding.setTurn({ sessionId: 'agy-2', toolPolicy: NO_TOOLS_POLICY });
  const refusedCall = await rpc(2, 'tools/call', { name: 'probe_tool', arguments: { n: 4 } });
  assert.equal(refusedCall.result.isError, true);
  assert.deepEqual(ran, [{ n: 3 }]);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].via, 'http');
  assert.equal(refused[0].sessionId, 'agy-2');

  binding.setTurn({ sessionId: 'agy-3' });
  const noPolicy = await rpc(3, 'tools/call', { name: 'probe_tool', arguments: {} });
  assert.equal(noPolicy.result.isError, true);
  assert.deepEqual(ran, [{ n: 3 }]);

  binding.clearTurn();
  const between = await rpc(4, 'tools/call', { name: 'probe_tool', arguments: {} });
  assert.deepEqual(between.error, { code: -32000, message: 'No active turn' });
  const listed = await rpc(5, 'tools/list', {});
  assert.ok(listed.result.tools.some((tool) => tool.name === 'probe_tool'));
});

// Fake Claude-style ACP v2 agent: calls the WoW MCP `probe_tool` through
// `mcp/message` once while creating the session (outside any turn) and once
// inside the prompt turn, never sending `session/request_permission`.
const FAKE_CLAUDE_MCP_AGENT = `
import fs from 'node:fs';
const logFile = process.env.FAKE_TURN_POLICY_LOG;
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
let buf = '';
let reqSeq = 500;
let sessionSeq = 0;
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = reqSeq++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const probe = (sessionId, at) => callClient('mcp/message', {
  serverId: 'forever_ai_companion_wow',
  requestId: 'mcp-http:' + at + ':' + sessionId,
  method: 'tools/call',
  params: { name: 'probe_tool', arguments: { at }, _meta: META },
  sessionId,
});
process.stdin.on('data', async (chunk) => {
  buf += String(chunk);
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
      const done = pending.get(msg.id);
      pending.delete(msg.id);
      done(msg);
      continue;
    }
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: 2,
        info: { name: 'FakeClaudeTurnPolicy', version: '2.0' },
        capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } } } },
      } });
    } else if (msg.method === 'session/new') {
      const sessionId = 's-pol-' + (++sessionSeq);
      const res = await probe(sessionId, 'session/new');
      record({ sessionId, at: 'session/new', reply: res.result?.result ?? res.result?.error ?? res.error });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: [] } });
    } else if (msg.method === 'session/prompt') {
      const sessionId = msg.params.sessionId;
      const res = await probe(sessionId, 'session/prompt');
      record({ sessionId, at: 'session/prompt', reply: res.result?.result ?? res.result?.error ?? res.error });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
    }
  }
});
`;

test('AcpEngine hands the WoW MCP server each turn\'s own Turn Tool Policy and refuses calls outside a turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-turn-policy-'));
  const script = path.join(dir, 'fake-claude-mcp.mjs');
  const logFile = path.join(dir, 'log.json');
  fs.writeFileSync(script, FAKE_CLAUDE_MCP_AGENT);
  process.env.FAKE_TURN_POLICY_LOG = logFile;
  const { mcp, ran } = spyServer();
  const engine = createAcpEngine({ storeFile: null, idleTimeoutMs: 60000 });
  t.after(async () => {
    await engine.close();
    await mcp.close();
    delete process.env.FAKE_TURN_POLICY_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = {
    provider: 'claude-code',
    bin: process.execPath,
    args: [script],
    cwd: dir,
    mcpServers: [mcp.acpServerConfig()],
    onMcpMessage: (params, turnCtx) => mcp.handleMcpMessage(params, turnCtx),
    prompt: 'Probe',
  };
  const replies = () => JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const NO_TURN = { code: -32000, message: 'No active turn' };

  // Shared engine, permissive turn.
  await engine.prompt({ ...base, sessionKey: 'chat-allow', toolPolicy: WOW_POLICY });
  let [created, inTurn] = replies().slice(-2);
  assert.deepEqual(created.reply, NO_TURN);
  assert.equal(inTurn.reply.isError, false);
  assert.deepEqual(ran, [{ at: 'session/prompt' }]);

  // Shared engine, a turn with no MCP tools allowed (like a handoff summary).
  await engine.prompt({ ...base, sessionKey: 'chat-deny', toolPolicy: NO_TOOLS_POLICY });
  [created, inTurn] = replies().slice(-2);
  assert.deepEqual(created.reply, NO_TURN);
  assert.equal(inTurn.reply.isError, true);
  assert.equal(ran.length, 1);

  // A turn on its own process (no sessionKey), permissive then with no policy at all.
  await engine.prompt({ ...base, toolPolicy: WOW_POLICY });
  [created, inTurn] = replies().slice(-2);
  assert.deepEqual(created.reply, NO_TURN);
  assert.equal(inTurn.reply.isError, false);
  assert.equal(ran.length, 2);

  await engine.prompt({ ...base, toolPolicy: undefined });
  [, inTurn] = replies().slice(-2);
  assert.equal(inTurn.reply.isError, true);
  assert.equal(ran.length, 2);
});

test('Field Notes tips refuse memory writes on both transports, and the nested envelope carries refusals', async (t) => {
  const mcp = createWowMcpServer({ onToolRefused: () => {} });
  t.after(() => mcp.close());
  const tipCtx = { sessionId: 's-tip', proactive: true, toolPolicy: createTurnToolPolicy({ wowMcp: true, proactive: true }) };
  const writes = [
    ['save_memory', { scope: 'account', category: 'goal', text: 'Farm Timbermaw rep' }],
    ['forget_memory', { id: 'm-1' }],
  ];

  for (const [name, args] of writes) {
    const viaClaude = await mcp.handleMcpMessage(claudeEnvelope('tools/call', { name, arguments: args }), tipCtx);
    assert.equal(viaClaude.result.isError, true, name);
  }

  const binding = await mcp.createHttpBinding('chat-tip');
  binding.setTurn(tipCtx);
  for (const [name, args] of writes) {
    const viaHttp = await (await fetch(binding.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json();
    assert.equal(viaHttp.result.isError, true, name);
  }

  // Nested `{ serverId, message }` envelope: a policy refusal and an out-of-turn call.
  const nested = (turnCtx) => mcp.handleMcpMessage({
    serverId: WOW_MCP_SERVER_NAME,
    message: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_memories', arguments: {} } },
  }, turnCtx);
  assert.equal((await nested({ sessionId: 's-n', toolPolicy: NO_TOOLS_POLICY })).message.result.isError, true);
  assert.deepEqual((await nested({ sessionId: 's-n', turnActive: false })).message.error, { code: -32000, message: 'No active turn' });
});

test('a tip cannot run a registered tool that writes memory under a name the policy does not know, and the refusal is logged once', async (t) => {
  const refused = [];
  const telemetry = [];
  let ran = 0;
  const mcp = createWowMcpServer({ onToolRefused: (entry) => refused.push(entry) });
  t.after(() => mcp.close());
  mcp.registerTools({ name: 'jot_note', writeMemory: true, handler: async () => { ran += 1; return {}; } });
  const call = (ctx) => mcp.handleMcpMessage(claudeEnvelope('tools/call', { name: 'jot_note', arguments: {} }), {
    sessionId: 's-tip', onToolTelemetry: (ev) => telemetry.push(ev), ...ctx,
  });

  const onTip = await call({ proactive: true, toolPolicy: createTurnToolPolicy({ wowMcp: true, proactive: true }) });
  assert.equal(onTip.result.isError, true);
  assert.equal(ran, 0);
  assert.deepEqual(refused.map((r) => [r.toolCall.name, r.via, r.outcome.reason]), [['mcp__forever_ai_companion_wow__jot_note', 'mcp/message', 'proactive']]);
  assert.deepEqual(telemetry.map((ev) => ev.type), ['denial']);

  const manual = await call({ proactive: false, toolPolicy: WOW_POLICY });
  assert.equal(manual.result.isError, false);
  assert.equal(ran, 1);
});

test('a compaction in the middle of an Antigravity turn may use no tools, and the retried turn gets its own back', async (t) => {
  const { mcp, ran, refused } = spyServer();
  t.after(() => mcp.close());
  let binding = null;
  const wowMcp = { ...mcp, getOrCreateHttpBinding: async (key) => { binding = await mcp.getOrCreateHttpBinding(key); return binding; } };
  const probe = async (at) => (await (await fetch(binding.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe_tool', arguments: { at } } }),
  })).json()).result?.isError;

  const answers = [];
  let attempts = 0;
  await runHybridAcpTurn({
    engine: {
      getSessionInfo: () => null,
      getPendingHandoff: () => null,
      prompt: async (opts) => {
        opts.onSessionActive('agy-1');
        attempts += 1;
        answers.push([`attempt ${attempts}`, await probe(`attempt ${attempts}`)]);
        if (attempts === 1) throw new Error('maximum context length exceeded');
        return { text: 'ok', stopReason: 'end_turn' };
      },
    },
    compactor: {
      preemptBackground: async () => {},
      runInlineCompaction: async () => { answers.push(['compaction', await probe('compaction')]); },
      scheduleBackgroundCompaction: () => {},
    },
    wowMcp, provider: 'antigravity', cfg: {}, messages: [{ role: 'user', content: 'hi' }],
    req: { id: 'r1', chat: { id: 'chat-ovf' }, question: 'hi' }, transport: 'http',
    buildBaseEngineOpts: () => ({ buildSessionParams: () => ({}) }),
    formatAnswer: (r) => ({ text: r.text }),
  });
  assert.deepEqual(answers, [['attempt 1', false], ['compaction', true], ['attempt 2', false]]);
  assert.deepEqual(ran.map((r) => r.at), ['attempt 1', 'attempt 2']);
  assert.equal(refused.length, 1);
});

test('a server refusal is written to the denials log with its transport', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-denials-'));
  const prevDataDir = env.dataDir;
  const prevTestContext = process.env.NODE_TEST_CONTEXT;
  const mcp = createWowMcpServer();
  t.after(() => {
    env.dataDir = prevDataDir;
    if (prevTestContext !== undefined) process.env.NODE_TEST_CONTEXT = prevTestContext;
    mcp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  env.dataDir = dir;
  delete process.env.NODE_TEST_CONTEXT; // the writer skips under `node --test`
  try {
    await mcp.handleMcpMessage(claudeEnvelope('tools/call', { name: 'get_memories', arguments: { scope: 'account' } }), {
      sessionId: 's-log',
      toolPolicy: NO_TOOLS_POLICY,
    });
  } finally {
    if (prevTestContext !== undefined) process.env.NODE_TEST_CONTEXT = prevTestContext;
  }
  const lines = fs.readFileSync(path.join(dir, 'acp-permission-denials.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].via, 'mcp/message');
  assert.equal(lines[0].sessionId, 's-log');
  assert.equal(lines[0].toolCall.name, 'mcp__forever_ai_companion_wow__get_memories');
  assert.deepEqual(lines[0].toolCall.rawInput, { scope: 'account' });
  assert.deepEqual(lines[0].outcome, { outcome: 'refused', reason: 'policy' });
});
