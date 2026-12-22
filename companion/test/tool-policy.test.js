// The Turn Tool Policy module (#87): what each agent's tool calls are, and which of them a turn may make.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WOW_MCP_ALLOWED_TOOLS } from '../src/context/wow-mcp.js';
import { isToolCallPermitted } from '../src/acp/rpc.js';

const WOW = 'forever_ai_companion_wow';
const WOW_HASHED = `${WOW}_87269b63`;

const permits = (call, { web, wow }) => isToolCallPermitted(call, {
  allowWeb: web, allowedMcpTools: wow ? WOW_MCP_ALLOWED_TOOLS : null,
});

// `permit` names the part of the policy that lets the call through: 'web', 'wow', or null for a
// call no turn may make.
const CALLS = [
  // Web lookup, as Claude and Antigravity send it.
  { label: 'WebSearch', permit: 'web', call: { name: 'WebSearch', kind: 'search', title: 'Search the web', rawInput: { query: 'Westfall' } } },
  { label: 'WebFetch', permit: 'web', call: { name: 'WebFetch', kind: 'fetch', title: 'Fetch https://foreverdb.net/', rawInput: { url: 'https://foreverdb.net/' } } },
  { label: 'search_web', permit: 'web', call: { name: 'search_web', kind: 'search', title: 'Search the web: Deadmines', rawInput: { query: 'Deadmines' } } },
  { label: 'search_web before its input arrives', permit: 'web', call: { name: 'search_web', kind: 'search', title: 'Searching Forever' } },
  { label: 'read_url_content', permit: 'web', call: { name: 'read_url_content', kind: 'fetch', title: 'Read URL content from https://foreverdb.net/', rawInput: { Url: 'https://foreverdb.net/' } } },
  { label: 'namespaced search_web', permit: 'web', call: { name: 'default_api:search_web', rawInput: { query: 'Deadmines' } } },
  { label: 'unnamed fetch', permit: 'web', call: { kind: 'fetch', title: 'Fetch https://foreverdb.net/', rawInput: { url: 'https://foreverdb.net/' } } },
  { label: 'unnamed search with a query', permit: 'web', call: { kind: 'search', title: 'Deadmines loot', rawInput: { query: 'Deadmines loot' } } },
  { label: 'title only: Searching the web', permit: 'web', call: { kind: 'other', title: 'Searching the web for Deadmines' } },
  { label: 'title only: Reading page', permit: null, call: { title: 'Reading page https://wowhead.com/a' } },
  { label: 'title only: WebFetch', permit: null, call: { title: 'WebFetch: https://wowhead.com/a' } },

  // Web lookup that is not safe, or not the web.
  { label: 'fetch of a private address', permit: null, call: { name: 'WebFetch', kind: 'fetch', rawInput: { url: 'http://127.0.0.1:47465/api/status' } } },
  { label: 'fetch of a file URL', permit: null, call: { name: 'web_fetch', kind: 'fetch', rawInput: { url: 'file:///etc/passwd' } } },
  { label: 'private address in the title', permit: null, call: { name: 'read_url_content', kind: 'fetch', title: 'Fetch http://192.168.1.1/' } },
  { label: 'search with a local pattern', permit: null, call: { kind: 'search', title: 'Looking', rawInput: { pattern: 'foo' } } },
  { label: 'search with an empty input', permit: null, call: { kind: 'search', title: 'Looking things up', rawInput: {} } },
  { label: 'search titled as a local one', permit: null, call: { kind: 'search', title: 'Search files', rawInput: { query: 'foo' } } },
  { label: 'grep', permit: null, call: { name: 'grep', kind: 'search', title: 'Grep "secret"', rawInput: { query: 'secret' } } },
  { label: 'browser subagent', permit: null, call: { name: 'browser_subagent', kind: 'fetch', title: 'Open browser' } },

  // The companion's own WoW MCP tools, in every form an agent names them.
  { label: 'mcp__server__tool', permit: 'wow', call: { name: `mcp__${WOW}__get_storage`, kind: 'other' } },
  { label: 'mcp__server_hash__tool', permit: 'wow', call: { name: `mcp__${WOW_HASHED}__get_storage`, kind: 'other' } },
  { label: 'mcp_server_tool', permit: 'wow', call: { name: `mcp_${WOW}_get_storage`, kind: 'other' } },
  { label: 'mcp_server_hash_tool', permit: 'wow', call: { name: `mcp_${WOW_HASHED}_get_storage`, kind: 'other' } },
  { label: 'server/tool', permit: 'wow', call: { name: `${WOW}/get_storage`, kind: 'other' } },
  { label: 'server_hash/tool', permit: 'wow', call: { name: `${WOW_HASHED}/get_storage`, title: 'MCP tool: get_storage', kind: 'other' } },
  { label: 'server:tool', permit: 'wow', call: { name: `${WOW}:get_storage` } },
  { label: 'explicit serverName', permit: 'wow', call: { name: 'get_storage', serverName: WOW, kind: 'other' } },
  { label: 'call_mcp_tool', permit: 'wow', call: { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool get_storage', rawInput: { ServerName: WOW_HASHED, ToolName: 'get_storage', Arguments: '{"section":"bank"}' } } },
  { label: 'call_mcp_tool with server/tool keys', permit: 'wow', call: { name: 'call_mcp_tool', kind: 'execute', rawInput: { server: WOW, tool: 'get_storage' } } },
  { label: 'call_mcp_tool by title', permit: 'wow', call: { name: 'call_mcp_tool', kind: 'other', title: `${WOW_HASHED}/get_storage` } },
  { label: 'title only: server/tool', permit: 'wow', call: { kind: 'other', title: `MCP tool ${WOW_HASHED}/get_storage` } },
  { label: 'save_memory', permit: 'wow', call: { name: `mcp__${WOW}__save_memory`, kind: 'other' } },

  // Ours by name, but not safe or not certain enough.
  { label: 'call_mcp_tool by title, as execute', permit: null, call: { name: 'call_mcp_tool', kind: 'execute', title: `${WOW}:get_storage` } },
  { label: 'our tool as execute', permit: null, call: { name: `${WOW}/get_storage`, kind: 'execute' } },
  { label: 'our tool with a path', permit: null, call: { name: `mcp__${WOW}__get_storage`, kind: 'other', rawInput: { path: '/etc/passwd' } } },
  { label: 'our server, dangerous tool', permit: null, call: { name: `${WOW_HASHED}/run_command`, kind: 'other' } },
  { label: 'our server, bad suffix', permit: null, call: { name: `${WOW}_evil/get_storage`, kind: 'other' } },
  { label: 'bare tool name', permit: null, call: { name: 'get_storage', kind: 'other' } },

  // Other servers and local tools.
  { label: 'other server', permit: null, call: { name: 'mcp__other__get_storage', kind: 'other' } },
  { label: 'other server, explicit', permit: null, call: { name: 'get_storage', serverName: 'other', kind: 'other' } },
  { label: 'other server titled as ours', permit: null, call: { name: 'call_mcp_tool', kind: 'execute', title: `${WOW}/get_storage`, rawInput: { ServerName: 'other', ToolName: 'get_storage' } } },
  { label: 'other server web_search', permit: null, call: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'other', ToolName: 'web_search' } } },
  { label: 'bash', permit: null, call: { name: 'bash', kind: 'execute', title: 'Run ls', rawInput: { command: 'ls' } } },
  { label: 'read', permit: null, call: { name: 'read_file', kind: 'read', title: 'Read config.json', locations: [{ path: 'C:\\config.json' }] } },
  { label: 'edit', permit: null, call: { kind: 'edit', title: 'Edit file' } },
  { label: 'delete', permit: null, call: { kind: 'delete', title: 'Delete file' } },
];

test('a turn permits web lookup and the companion\'s own WoW MCP tools, and nothing else', () => {
  for (const { label, call, permit } of CALLS) {
    assert.equal(permits(call, { web: true, wow: true }), permit !== null, `${label}: web and WoW MCP`);
    assert.equal(permits(call, { web: true, wow: false }), permit === 'web', `${label}: web only`);
    assert.equal(permits(call, { web: false, wow: true }), permit === 'wow', `${label}: WoW MCP only`);
    assert.equal(permits(call, { web: false, wow: false }), false, `${label}: no tools`);
  }
});
