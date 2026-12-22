// The Turn Tool Policy module (#87): what each agent's tool calls are, and which of them a turn may make.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnToolTracker } from '../src/acp/engine.js';
import {
  NO_TOOLS_POLICY, answerPermissionRequest, createTurnToolPolicy, identifyToolCall, isPublicHttpUrl,
  isToolCallPermitted,
} from '../src/acp/tool-policy.js';
import { env } from '../src/config.js';
import { mapToolActivityToCue } from '../src/downlink/progress.js';

const WOW = 'forever_ai_companion_wow';
const WOW_HASHED = `${WOW}_87269b63`;

const WEB_ONLY = createTurnToolPolicy({ webSearch: true });
const WOW_ONLY = createTurnToolPolicy({ wowMcp: true });
const NORMAL = createTurnToolPolicy({ webSearch: true, wowMcp: true });
const PROACTIVE = createTurnToolPolicy({ webSearch: true, wowMcp: true, proactive: true });

const PERM_OPTIONS = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' },
];

const answer = (toolCall, policy, options = PERM_OPTIONS) => answerPermissionRequest({ toolCall, options }, { policy });

// `permit` names the part of the policy that lets the call through: 'web', 'wow', or null for a
// call no turn may make. `is` is the call's category, `ledger` the tool name the Token Usage
// Ledger records, and `cue` its Activity Cue (null: none).
const CALLS = [
  // Web lookup, as Claude and Antigravity send it.
  { label: 'WebSearch', permit: 'web', is: 'web_search', ledger: 'websearch', cue: 'web_search', call: { name: 'WebSearch', kind: 'search', title: 'Search the web', rawInput: { query: 'Westfall' } } },
  { label: 'WebFetch', permit: 'web', is: 'web_fetch', ledger: 'webfetch', cue: 'web_read', call: { name: 'WebFetch', kind: 'fetch', title: 'Fetch https://foreverdb.net/', rawInput: { url: 'https://foreverdb.net/' } } },
  { label: 'search_web', permit: 'web', is: 'web_search', ledger: 'search_web', cue: 'web_search', call: { name: 'search_web', kind: 'search', title: 'Search the web: Deadmines', rawInput: { query: 'Deadmines' } } },
  { label: 'search_web before its input arrives', permit: 'web', is: 'web_search', ledger: 'search_web', cue: 'web_search', call: { name: 'search_web', kind: 'search', title: 'Searching Forever' } },
  { label: 'read_url_content', permit: 'web', is: 'web_fetch', ledger: 'read_url_content', cue: 'web_read', call: { name: 'read_url_content', kind: 'fetch', title: 'Read URL content from https://foreverdb.net/', rawInput: { Url: 'https://foreverdb.net/' } } },
  { label: 'namespaced search_web', permit: 'web', is: 'web_search', ledger: 'search_web', cue: 'web_search', call: { name: 'default_api:search_web', rawInput: { query: 'Deadmines' } } },
  { label: 'unnamed fetch', permit: 'web', is: 'web_fetch', ledger: 'web_lookup', cue: 'web_read', call: { kind: 'fetch', title: 'Fetch https://foreverdb.net/', rawInput: { url: 'https://foreverdb.net/' } } },
  { label: 'unnamed search with a query', permit: 'web', is: 'web_search', ledger: 'web_lookup', cue: 'web_search', call: { kind: 'search', title: 'Deadmines loot', rawInput: { query: 'Deadmines loot' } } },
  { label: 'title only: Searching the web', permit: 'web', is: 'web_search', ledger: 'web_lookup', cue: 'web_search', call: { kind: 'other', title: 'Searching the web for Deadmines' } },
  { label: 'title only: Reading page', permit: null, is: 'web_fetch', ledger: 'web_lookup', cue: 'web_read', call: { title: 'Reading page https://wowhead.com/a' } },
  { label: 'title only: WebFetch', permit: null, is: 'web_fetch', ledger: 'web_lookup', cue: 'web_read', call: { title: 'WebFetch: https://wowhead.com/a' } },

  { label: 'unnamed search quoting an MCP name', permit: 'web', is: 'web_search', ledger: 'web_lookup', cue: 'web_search', call: { kind: 'search', title: '"mcp__a__b"', rawInput: { query: 'mcp__a__b' } } },
  { label: 'web search with a server in its input', permit: 'web', is: 'web_search', ledger: 'web_search', cue: 'web_search', call: { name: 'web_search', rawInput: { query: 'realm status', server: 'Whitemane' } } },
  { label: 'web tool named only by toolName', permit: 'web', is: 'web_search', ledger: 'websearch', cue: 'web_search', call: { toolName: 'WebSearch', kind: 'search', rawInput: { query: 'Westfall' } } },
  { label: 'title only: page named like our tool', permit: null, is: 'web_fetch', ledger: 'web_lookup', cue: 'web_read', call: { title: 'Reading page https://wowhead.com/get_storage' } },

  // Web lookup that is not safe, or not the web.
  { label: 'fetch of a private address', permit: null, is: 'web_fetch', ledger: 'webfetch', cue: 'web_read', call: { name: 'WebFetch', kind: 'fetch', rawInput: { url: 'http://127.0.0.1:47465/api/status' } } },
  { label: 'fetch of a file URL', permit: null, is: 'web_fetch', ledger: 'web_fetch', cue: 'web_read', call: { name: 'web_fetch', kind: 'fetch', rawInput: { url: 'file:///etc/passwd' } } },
  { label: 'private address in the title', permit: null, is: 'web_fetch', ledger: 'read_url_content', cue: 'web_read', call: { name: 'read_url_content', kind: 'fetch', title: 'Fetch http://192.168.1.1/' } },
  { label: 'fetch of a private address, input as text', permit: null, is: 'web_fetch', ledger: 'webfetch', cue: 'web_read', call: { name: 'WebFetch', kind: 'fetch', rawInput: '{"url":"http://127.0.0.1:47465/"}' } },
  { label: 'fetch with unreadable input', permit: null, is: 'web_fetch', ledger: 'webfetch', cue: 'web_read', call: { name: 'WebFetch', kind: 'fetch', rawInput: [{ url: 'http://127.0.0.1:47465/' }] } },
  { label: 'search with no input', permit: null, is: 'other', ledger: 'search', cue: null, call: { kind: 'search', title: 'Looking things up' } },
  { label: 'search with a local pattern', permit: null, is: 'other', ledger: 'search', cue: null, call: { kind: 'search', title: 'Looking', rawInput: { pattern: 'foo' } } },
  { label: 'search with an empty input', permit: null, is: 'other', ledger: 'search', cue: null, call: { kind: 'search', title: 'Looking things up', rawInput: {} } },
  { label: 'search titled as a local one', permit: null, is: 'other', ledger: 'search', cue: null, call: { kind: 'search', title: 'Search files', rawInput: { query: 'foo' } } },
  { label: 'grep', permit: null, is: 'other', ledger: 'grep', cue: null, call: { name: 'grep', kind: 'search', title: 'Grep "secret"', rawInput: { query: 'secret' } } },
  { label: 'browser subagent', permit: null, is: 'other', ledger: 'browser_subagent', cue: null, call: { name: 'browser_subagent', kind: 'fetch', title: 'Open browser' } },

  // The companion's own WoW MCP tools, in every form an agent names them.
  { label: 'mcp__server__tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `mcp__${WOW}__get_storage`, kind: 'other' } },
  { label: 'mcp__server_hash__tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `mcp__${WOW_HASHED}__get_storage`, kind: 'other' } },
  { label: 'mcp_server_tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `mcp_${WOW}_get_storage`, kind: 'other' } },
  { label: 'mcp_server_hash_tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `mcp_${WOW_HASHED}_get_storage`, kind: 'other' } },
  { label: 'server/tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `${WOW}/get_storage`, kind: 'other' } },
  { label: 'server_hash/tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `${WOW_HASHED}/get_storage`, title: 'MCP tool: get_storage', kind: 'other' } },
  { label: 'server:tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `${WOW}:get_storage` } },
  { label: 'explicit serverName', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: 'get_storage', serverName: WOW, kind: 'other' } },
  { label: 'call_mcp_tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool get_storage', rawInput: { ServerName: WOW_HASHED, ToolName: 'get_storage', Arguments: '{"section":"bank"}' } } },
  { label: 'call_mcp_tool with server/tool keys', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: 'call_mcp_tool', kind: 'execute', rawInput: { server: WOW, tool: 'get_storage' } } },
  { label: 'call_mcp_tool by title', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: 'call_mcp_tool', kind: 'other', title: `${WOW_HASHED}/get_storage` } },
  { label: 'title only: server/tool', permit: 'wow', is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { kind: 'other', title: `MCP tool ${WOW_HASHED}/get_storage` } },
  { label: 'save_memory', permit: 'wow', is: 'wow_mcp', ledger: 'save_memory', cue: 'memory_save', call: { name: `mcp__${WOW}__save_memory`, kind: 'other' } },

  // Ours by name, but not safe or not certain enough.
  { label: 'call_mcp_tool by title, as execute', permit: null, is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: 'call_mcp_tool', kind: 'execute', title: `${WOW}:get_storage` } },
  { label: 'our tool as execute', permit: null, is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `${WOW}/get_storage`, kind: 'execute' } },
  { label: 'our tool with a path', permit: null, is: 'wow_mcp', ledger: 'get_storage', cue: 'storage', call: { name: `mcp__${WOW}__get_storage`, kind: 'other', rawInput: { path: '/etc/passwd' } } },
  { label: 'our server, dangerous tool', permit: null, is: 'wow_mcp', ledger: 'run_command', cue: null, call: { name: `${WOW_HASHED}/run_command`, kind: 'other' } },
  { label: 'our server, bad suffix', permit: null, is: 'other_mcp', ledger: 'get_storage', cue: null, call: { name: `${WOW}_evil/get_storage`, kind: 'other' } },
  { label: 'our server, no tool', permit: null, is: 'wow_mcp', ledger: 'other', cue: null, call: { name: `mcp__${WOW}__`, serverName: WOW, kind: 'other' } },
  { label: 'title only: bare tool name', permit: null, is: 'other', ledger: 'execute', cue: 'storage', call: { kind: 'execute', title: 'MCP Tool get_storage' } },
  { label: 'bare tool name', permit: null, is: 'other', ledger: 'get_storage', cue: 'storage', call: { name: 'get_storage', kind: 'other' } },

  // Other servers and local tools.
  { label: 'other server', permit: null, is: 'other_mcp', ledger: 'get_storage', cue: null, call: { name: 'mcp__other__get_storage', kind: 'other' } },
  { label: 'other server, explicit', permit: null, is: 'other_mcp', ledger: 'get_storage', cue: null, call: { name: 'get_storage', serverName: 'other', kind: 'other' } },
  { label: 'other server, colon', permit: null, is: 'other_mcp', ledger: 'save_memory', cue: null, call: { name: 'other:save_memory', kind: 'other' } },
  { label: 'other server, title only', permit: null, is: 'other', ledger: 'other', cue: null, call: { kind: 'other', title: 'other/get_storage' } },
  { label: 'other server, tool given as a URL', permit: null, is: 'other_mcp', ledger: 'tool', cue: null, call: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'other', ToolName: 'https://example.com/abc' } } },
  { label: 'other server titled as ours', permit: null, is: 'other_mcp', ledger: 'get_storage', cue: null, call: { name: 'call_mcp_tool', kind: 'execute', title: `${WOW}/get_storage`, rawInput: { ServerName: 'other', ToolName: 'get_storage' } } },
  { label: 'other server web_search', permit: null, is: 'other_mcp', ledger: 'web_search', cue: null, call: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'other', ToolName: 'web_search' } } },
  { label: 'bash', permit: null, is: 'other', ledger: 'bash', cue: null, call: { name: 'bash', kind: 'execute', title: 'Run ls', rawInput: { command: 'ls' } } },
  { label: 'read', permit: null, is: 'other', ledger: 'read_file', cue: null, call: { name: 'read_file', kind: 'read', title: 'Read config.json', locations: [{ path: 'C:\\config.json' }] } },
  { label: 'edit', permit: null, is: 'other', ledger: 'edit', cue: null, call: { kind: 'edit', title: 'Edit file' } },
  { label: 'delete', permit: null, is: 'other', ledger: 'delete', cue: null, call: { kind: 'delete', title: 'Delete file' } },
];

test('a turn permits web lookup and the companion\'s own WoW MCP tools, and nothing else', () => {
  for (const { label, call, permit } of CALLS) {
    assert.equal(isToolCallPermitted(call, NORMAL), permit !== null, `${label}: normal turn`);
    assert.equal(isToolCallPermitted(call, WEB_ONLY), permit === 'web', `${label}: web only`);
    assert.equal(isToolCallPermitted(call, WOW_ONLY), permit === 'wow', `${label}: WoW MCP only`);
    assert.equal(isToolCallPermitted(call, NO_TOOLS_POLICY), false, `${label}: no tools`);
    assert.equal(isToolCallPermitted(call, null), false, `${label}: no policy`);
  }
});

test('the ledger and the Activity Cues read each tool call as the policy does', () => {
  for (const { label, call, is, ledger, cue } of CALLS) {
    assert.equal(identifyToolCall(call).category, is, `${label}: category`);

    const tracker = createTurnToolTracker();
    tracker.observeAcpToolCall({ toolCallId: 't1', ...call });
    const counted = tracker.summarize();
    assert.deepEqual({ ...counted.byName }, { [ledger]: 1 }, `${label}: ledger name`);
    assert.equal(counted.webSearchCalls, is.startsWith('web_') ? 1 : 0, `${label}: counted as web`);

    // With the WoW MCP server counting its own calls, only those are left out here.
    const besideMcp = createTurnToolTracker({ mcpAuthoritative: true });
    besideMcp.observeAcpToolCall({ toolCallId: 't1', ...call });
    assert.equal(besideMcp.summarize().totalCalls, is === 'wow_mcp' ? 0 : 1, `${label}: counted beside the WoW MCP server`);

    assert.equal(mapToolActivityToCue(call)?.cue ?? null, cue, `${label}: cue`);
  }
});

test('a wrapped call keeps its own arguments for the cue', () => {
  const inner = { section: 'bank', query: 'Frost Oil' };
  for (const rawInput of [
    { ServerName: WOW, ToolName: 'get_storage', Arguments: inner },
    { ServerName: WOW, ToolName: 'get_storage', Arguments: JSON.stringify(inner) },
    { server: WOW, tool: 'get_storage', arguments: inner },
  ]) {
    assert.deepEqual(mapToolActivityToCue({ name: 'call_mcp_tool', kind: 'execute', rawInput }), { cue: 'storage', arg: 'Frost Oil', source: 'Bank' });
  }
});

test('describing a call that cannot be read never throws', () => {
  const hostile = JSON.parse('{"toString":null}');
  for (const call of [
    null, undefined, 'WebSearch', 7, [], {}, { name: hostile, title: hostile, kind: hostile, rawInput: hostile },
    { kind: 'search', title: 'x' }, { name: 'call_mcp_tool', rawInput: '{bad' }, { name: 'WebFetch', rawInput: { url: hostile } },
    { name: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { query: hostile, section: hostile } },
  ]) {
    assert.doesNotThrow(() => identifyToolCall(call));
    assert.doesNotThrow(() => mapToolActivityToCue(call));
    const tracker = createTurnToolTracker();
    assert.doesNotThrow(() => { tracker.observeAcpToolCall(call); tracker.recordPermissionDenial(call); tracker.summarize(); });
  }
});

test('a proactive turn is offline and read-only, whichever way the agent names a tool', () => {
  const forms = (tool) => [
    { name: `mcp__${WOW}__${tool}`, kind: 'other' },
    { name: `mcp__${WOW_HASHED}__${tool}`, kind: 'other' },
    { name: `mcp_${WOW}_${tool}`, kind: 'other' },
    { name: `mcp_${WOW_HASHED}_${tool}`, kind: 'other' },
    { name: `${WOW}/${tool}`, kind: 'other' },
    { name: `${WOW_HASHED}:${tool}` },
    { name: tool, serverName: WOW },
    { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: WOW_HASHED, ToolName: tool } },
    { name: 'call_mcp_tool', kind: 'execute', rawInput: { server: WOW, tool } },
    { kind: 'other', title: `${WOW_HASHED}/${tool}` },
  ];
  for (const [tool, onTip] of [['get_memories', true], ['save_memory', false], ['forget_memory', false]]) {
    for (const call of forms(tool)) {
      assert.equal(isToolCallPermitted(call, PROACTIVE), onTip, `tip: ${JSON.stringify(call)}`);
      assert.equal(isToolCallPermitted(call, NORMAL), true, `normal: ${JSON.stringify(call)}`);
    }
  }
  for (const { label, call, permit } of CALLS) {
    if (permit === 'web') assert.equal(isToolCallPermitted(call, PROACTIVE), false, label);
  }
});

test('a search request with no input is refused and counted, not answered with an error (#87)', () => {
  const toolCall = { toolCallId: 'tc-s', kind: 'search', title: 'Looking things up' };
  const tracker = createTurnToolTracker();
  tracker.observeAcpToolCall(toolCall);
  const res = answerPermissionRequest(
    { toolCall, options: PERM_OPTIONS },
    { policy: NORMAL, onDenied: (tc) => tracker.recordPermissionDenial(tc) },
  );
  assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  const counted = tracker.summarize();
  assert.equal(counted.denialCount, 1);
  assert.equal(counted.totalCalls, 0);
});

test('a refused permission request is written to the denials log, and a permitted one is not', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-denials-'));
  const prevDataDir = env.dataDir;
  const prevTestContext = process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    env.dataDir = prevDataDir;
    if (prevTestContext !== undefined) process.env.NODE_TEST_CONTEXT = prevTestContext;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  env.dataDir = dir;
  delete process.env.NODE_TEST_CONTEXT; // the writer skips under `node --test`
  const ask = (toolCall) => answerPermissionRequest({ sessionId: 's-1', toolCall, options: PERM_OPTIONS }, { policy: NORMAL });
  ask({ name: 'WebSearch', kind: 'search', rawInput: { query: 'Westfall' } });
  ask({ toolCallId: 'tc-1', name: 'bash', kind: 'execute', title: 'Run ls', rawInput: { command: 'ls' } });
  const lines = fs.readFileSync(path.join(dir, 'acp-permission-denials.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  const { at, ...line } = lines[0];
  assert.ok(Date.parse(at));
  assert.deepEqual(line, {
    via: 'session/request_permission',
    sessionId: 's-1',
    toolCall: { toolCallId: 'tc-1', name: 'bash', title: 'Run ls', kind: 'execute', rawInput: { command: 'ls' } },
    options: ['allow_once', 'allow_always', 'reject_once', 'reject_always'],
    outcome: { outcome: 'selected', optionId: 'reject-once' },
  });
});

test('a refusal is reported even when the agent offers no option kinds, or no options', () => {
  const toolCall = { name: 'bash', kind: 'execute' };
  for (const [options, outcome] of [
    [[{ optionId: 'allow' }, { optionId: 'deny' }], { outcome: 'selected', optionId: 'deny' }],
    [[], { outcome: 'cancelled' }],
    [undefined, { outcome: 'cancelled' }],
  ]) {
    const denied = [];
    const res = answerPermissionRequest({ toolCall, options }, { policy: NORMAL, onDenied: (tc) => denied.push(tc) });
    assert.deepEqual(res, { outcome });
    assert.equal(denied.length, 1);
  }
});

test('a call that cannot be read never throws and is never permitted', () => {
  const hostile = JSON.parse('{"toString":null}');
  for (const call of [
    null, undefined, 'WebSearch', 7, [], {},
    { name: ['bash'], kind: 'fetch' }, { name: hostile, kind: 'fetch' }, { name: 'WebSearch', title: hostile },
    { name: 'WebSearch', kind: 5 }, { kind: 'search', title: 'x', rawInput: { query: 3 } },
    { kind: 'search', title: 'Deadmines', rawInput: '{"query":"Deadmines"}' }, { kind: 'search', title: 'Deadmines', rawInput: ['Deadmines'] },
    { name: 'call_mcp_tool', kind: 'execute', rawInput: JSON.stringify({ ServerName: WOW, ToolName: 'get_storage' }) },
    { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: hostile, ToolName: 'get_storage' } },
    { name: 'get_storage', _meta: 'x' },
  ]) {
    assert.equal(isToolCallPermitted(call, NORMAL), false, JSON.stringify(call));
  }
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

test('a permission request is answered with the agent\'s own allow or reject option, failing closed', () => {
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
      answer(tc, NO_TOOLS_POLICY),
      { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    );
  }

  assert.equal(isToolCallPermitted(webFetch, WEB_ONLY), true);
  assert.equal(isToolCallPermitted(webSearch, WEB_ONLY), true);
  assert.deepEqual(
    answer(webFetch, WEB_ONLY, PERM_OPTIONS),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  assert.deepEqual(
    answer(webSearch, WEB_ONLY, PERM_OPTIONS),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );

  for (const denied of [localCmd, localRead, localEdit, localDelete, localGrep, localFind, browserTool, execUrlTool, mcpTool, wowMcpTool, ssrfFetch, fileUriFetch]) {
    assert.equal(isToolCallPermitted(denied, WEB_ONLY), false, denied.title || denied.name);
    assert.deepEqual(
      answer(denied, WEB_ONLY, PERM_OPTIONS),
      { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    );
  }

  // The companion's own MCP tools are permitted; unknown MCP and local tools stay blocked.
  assert.equal(isToolCallPermitted(wowMcpTool, WOW_ONLY), true);
  assert.equal(isToolCallPermitted(mcpTool, WOW_ONLY), false);
  assert.deepEqual(
    answer(wowMcpTool, WOW_ONLY),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  assert.deepEqual(
    answer(mcpTool, WOW_ONLY),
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
  assert.equal(isToolCallPermitted(agyLazyMcp, WOW_ONLY), true);
  assert.equal(isToolCallPermitted(agyDirectSlash, WOW_ONLY), true);
  assert.equal(isToolCallPermitted(agyTitleOnly, WOW_ONLY), true);
  assert.equal(isToolCallPermitted(agyLazyMcp, WEB_ONLY), false);

  // Live agy 1.6.0 permission request captured in #45: the call_mcp_tool wrapper is `kind: "execute"`.
  const agyLiveLazyMcp = {
    toolCallId: 'call_8804505042098912345',
    name: 'call_mcp_tool',
    title: 'MCP Tool get_recipes',
    kind: 'execute',
    rawInput: { Arguments: '{"profession":"Tailoring"}', ServerName: 'forever_ai_companion_wow', ToolName: 'get_recipes' },
  };
  assert.equal(isToolCallPermitted(agyLiveLazyMcp, WOW_ONLY), true);
  assert.deepEqual(
    answer(agyLiveLazyMcp, WOW_ONLY),
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );
  // `execute` stays fail-closed for anything that is not one of our own tools in the wrapper.
  for (const deniedExecute of [
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, ServerName: 'other_mcp_server' } },
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, ToolName: 'run_command' } },
    { ...agyLiveLazyMcp, rawInput: { ...agyLiveLazyMcp.rawInput, Command: 'del /s *' } },
    { ...agyLiveLazyMcp, name: 'run_command', rawInput: { ServerName: 'forever_ai_companion_wow', ToolName: 'get_recipes' } },
    { name: 'forever_ai_companion_wow/get_recipes', kind: 'execute' },
  ]) {
    assert.equal(isToolCallPermitted(deniedExecute, WOW_ONLY), false, JSON.stringify(deniedExecute));
  }

  // Fail-closed checks for spoofed/foreign/dangerous MCP calls through call_mcp_tool or bad suffixes.
  for (const deniedMcp of [
    { name: 'call_mcp_tool', title: 'forever_ai_companion_wow/get_abilities', rawInput: { ServerName: 'other_mcp_server', ToolName: 'get_abilities' } },
    { name: 'call_mcp_tool', rawInput: { ServerName: 'forever_ai_companion_wow_nothex!!', ToolName: 'get_abilities' } },
    { name: 'call_mcp_tool', rawInput: { ServerName: 'forever_ai_companion_wow_87269b63', ToolName: 'read_file' } },
    { name: 'forever_ai_companion_wow_evil/get_abilities', kind: 'other' },
    { name: 'forever_ai_companion_wow_87269b63/run_command', kind: 'other' },
  ]) {
    assert.equal(isToolCallPermitted(deniedMcp, WOW_ONLY), false, JSON.stringify(deniedMcp));
  }

  assert.deepEqual(
    answer(localCmd, WEB_ONLY, [{ optionId: 'no-always', name: 'No', kind: 'reject_always' }]),
    { outcome: { outcome: 'selected', optionId: 'no-always' } },
  );
  assert.deepEqual(
    answer(localCmd, WEB_ONLY, []),
    { outcome: { outcome: 'cancelled' } },
  );
});
