// WowMcpServer tests: all 6 read-only tools + freshness metadata (`live`,
// `cached`, `not yet scanned`), localhost HTTP `/mcp` bearer auth & JSON-RPC,
// ACP `type: "acp"` `mcp/message` dispatch, fail-closed permission allowlist,
// normalized `tool_activity` events, and extensible `registerTools`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createForeverAlmanac, parseGuide } from '../src/context/almanac.js';
import { resolveContext } from '../src/context/cache.js';
import {
  WOW_MCP_ALLOWED_TOOLS, WOW_MCP_SERVER_NAME, WOW_MCP_TOOL_NAMES, createWowMcpServer,
} from '../src/context/wow-mcp.js';
import { acpPermissionResponse } from '../src/acp/rpc.js';
import { createAcpEngine } from '../src/acp/engine.js';

function makeAlmanac(kDir = null) {
  return createForeverAlmanac({
    knowledgeDir: kDir,
    autoStart: false,
    baseGuideOverride: parseGuide([
      '---',
      'date: 2026-12-16',
      'gameVersion: 1.60.1',
      'build: 71346',
      '---',
      '## World of Warcraft: Forever base guide',
      '### The Barrow Deeps',
      'keywords: barrow deeps, raid',
      '- 10-player raid under Mount Hyjal, live since December 9, 2026.',
      'Forever facts. '.repeat(70),
    ].join('\n')),
    topicsGuideOverride: parseGuide([
      '---',
      'date: 2026-12-16',
      'gameVersion: 1.60.1',
      'build: 71346',
      '---',
      '# World of Warcraft: Forever detailed topics',
      '### The Barrow Deeps',
      'keywords: barrow deeps, raid, sonya darkhallow',
      '- 10-player raid, 8 bosses, no attunement required.',
      '### Engineering',
      'keywords: engineering, repair bot',
      '- Repair Bot is T2 camp feature.',
    ].join('\n')),
  });
}

test('WowMcpServer serves all 6 read-only tools with honest live/cached/not-yet-scanned freshness metadata', async (t) => {
  const kDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-mcp-uk-'));
  t.after(() => fs.rmSync(kDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(kDir, '01.md'), 'A'.repeat(33000));
  fs.writeFileSync(path.join(kDir, '02.md'), '### Hyjal Attunement Notes\nOur guild meets at Darkwhisper Gorge.');

  const cache = {};
  resolveContext({
    charKey: 'Sharp-Forever',
    context: {
      bank: { seenAt: '2026-12-15 19:00', items: [{ name: 'Arcanite Bar', itemId: 12360, count: 4 }] },
      knownRecipes: [
        {
          profession: 'Engineering',
          rank: 300,
          max: 300,
          seenAt: '2026-12-15 18:00',
          recipes: [
            { name: 'Repair Bot 74A', difficulty: 'green', canMake: 1, reagents: '1x Thorium Bar, 2x Fused Wiring' },
            { name: 'Goblin Jumper Cables', difficulty: 'grey', canMake: 0, reagents: '2x Iron Bar' },
          ],
        },
      ],
      knownFlightPaths: ['Orgrimmar, Durotar', 'Rog\'mar, Riverglades'],
      reputations: [{ name: 'Frostwolf Clan', standing: 'Revered', progress: '4000/21000' }],
    },
    hashes: { bank: 10, knownRecipes: 20, knownFlightPaths: 30, reputations: 40 },
  }, cache);

  const liveContext = {
    character: { name: 'Sharp', level: 60 },
    inventory: [
      { name: 'Thorium Bar', itemId: 12359, count: 12, type: 'Trade Goods' },
      { name: 'Nightslayer Boots', itemId: 16824, quality: 'epic', itemLevel: 66, equipSlot: 'INVTYPE_FEET', stats: { AGILITY: 21 } },
    ],
    bags: { freeSlots: 14, totalSlots: 80 },
    ammo: { name: 'Thorium Headed Arrow', equipped: 200 },
    spells: [{ tab: 'Marksmanship', spells: ['Aimed Shot (Rank 6)'], notLearned: ['Sniper Shot (level 60)'] }],
    actionBars: ['Aimed Shot [1]'],
    spellsNotOnBars: ['Track Beasts'],
    quests: [
      {
        id: 94001,
        title: 'Secret of the Barrow Deeps',
        level: 60,
        zone: 'Winterspring',
        goal: 'Deliver the Corrupted Gemstone to Thera Duskwhisper.',
        rewardItems: [{ name: 'Watcher Seal', itemId: 99100 }],
      },
    ],
    screen: {
      merchant: {
        npc: 'Quartermaster Zip',
        items: [{ name: 'Heavy Arrow', price: '0g 5s 0c' }],
        canRepair: true,
        repairAllCost: '2g 10s 0c',
      },
    },
    localTime: '2026-12-16 20:15',
  };

  const activities = [];
  const mcp = createWowMcpServer({
    almanac: makeAlmanac(kDir),
    getContextCache: () => cache,
    onToolActivity: (ev) => activities.push(ev),
    now: () => new Date('2026-12-16T20:15:00.000Z'),
  });

  const listed = await mcp.dispatchMcpMethod('tools/list', {});
  assert.deepEqual(listed.tools.map((x) => x.name), WOW_MCP_TOOL_NAMES);

  const call = async (name, args = {}, ctx = liveContext) => {
    const res = await mcp.dispatchMcpMethod('tools/call', { name, arguments: args }, {
      charKey: 'Sharp-Forever',
      context: ctx,
      client: { version: '1.60.1', build: 71346 },
      sessionId: 's-1',
      toolPolicy: { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS },
    });
    assert.equal(res.isError, false);
    return res.structuredContent;
  };

  // 1. get_storage (live inventory + cached bank + not yet scanned auctionPrices).
  const bankOnly = await call('get_storage', { scope: 'bank', query: 'arcanite' });
  assert.equal(bankOnly.source, 'cached');
  assert.equal(bankOnly.seenAt, '2026-12-15 19:00');
  assert.equal(bankOnly.bank.items.length, 1);
  assert.equal(bankOnly.bank.items[0].itemId, 12360);

  const invEquippable = await call('get_storage', { scope: 'inventory', equippableOnly: true });
  assert.equal(invEquippable.source, 'live');
  assert.equal(invEquippable.inventory.length, 1);
  assert.equal(invEquippable.inventory[0].stats.AGILITY, 21);

  const missingPrices = await call('get_storage', { scope: 'auctionPrices' });
  assert.equal(missingPrices.source, 'not yet scanned');
  assert.equal(missingPrices.seenAt, null);

  // 2. get_recipes.
  const recipes = await call('get_recipes', { profession: 'Eng', difficulty: 'green', canMakeOnly: true });
  assert.equal(recipes.source, 'cached');
  assert.equal(recipes.professions[0].recipes.length, 1);
  assert.equal(recipes.professions[0].recipes[0].name, 'Repair Bot 74A');

  // 3. get_abilities.
  const abilities = await call('get_abilities', { notOnBarsOnly: true });
  assert.equal(abilities.source, 'live');
  assert.deepEqual(abilities.spellsNotOnBars, ['Track Beasts']);

  // 4. get_world_state.
  const world = await call('get_world_state', { scope: 'quests', questId: 94001 });
  assert.equal(world.source, 'live');
  assert.equal(world.quests[0].goal, 'Deliver the Corrupted Gemstone to Thera Duskwhisper.');
  const reps = await call('get_world_state', { scope: 'reputations' });
  assert.equal(reps.source, 'cached');
  assert.equal(reps.reputations[0].name, 'Frostwolf Clan');

  // 5. get_open_window (live when open; reports closed even if old screen was cached when live context omits screen).
  const winOpen = await call('get_open_window', { window: 'merchant' });
  assert.equal(winOpen.open, true);
  assert.equal(winOpen.source, 'live');
  assert.equal(winOpen.windows.merchant.repairAllCost, '2g 10s 0c');

  cache['Sharp-Forever'].screen = { hash: 99, value: { merchant: { npc: 'Old' } }, seenAt: '2026-12-15 00:00' };
  const winClosed = await call('get_open_window', {}, { character: { name: 'Sharp' }, localTime: '2026-12-16 20:20' });
  assert.equal(winClosed.open, false);
  assert.equal(winClosed.source, 'live');

  // 6. search_forever_guide (finds almanac + user knowledge overflow with [reviewedDate, build, stale]).
  const guideHits = await call('search_forever_guide', { query: 'Barrow Deeps raid' });
  assert.ok(guideHits.results.some((r) => r.source === 'almanac' && r.reviewedDate === '2026-12-16' && r.build === 71346 && r.stale === false));
  const ukHits = await call('search_forever_guide', { query: 'Darkwhisper Gorge guild' });
  assert.ok(ukHits.results.some((r) => r.source === 'user_knowledge'));

  assert.ok(activities.some((a) => a.toolName === 'get_storage' && a.status === 'in_progress'));
  assert.ok(activities.some((a) => a.toolName === 'get_storage' && a.status === 'completed'));
});

test('WowMcpServer HTTP /mcp enforces Host + per-session bearer auth, executes tools, and supports registerTools()', async (t) => {
  const mcp = createWowMcpServer({ almanac: makeAlmanac() });
  t.after(() => mcp.close());

  mcp.registerTools([
    {
      name: 'get_memories',
      description: 'Read durable memories',
      inputSchema: { type: 'object', properties: { scope: { type: 'string' } } },
      handler: async (args) => ({ notes: ['Farm Timbermaw rep'], scope: args?.scope || 'all' }),
    },
  ]);

  const binding = await mcp.createHttpBinding('chat-http');
  const turnEvents = [];
  binding.setTurn({
    charKey: 'Kael-Forever',
    context: { character: { name: 'Kael' }, bags: { freeSlots: 5, totalSlots: 20 } },
    onUpdate: (ev) => turnEvents.push(ev),
    sessionId: 'http-sess-1',
    toolPolicy: { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS },
  });

  // Unauthenticated request rejected with 401.
  const unauth = await fetch(binding.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(unauth.status, 401);

  // Wrong path -> 404.
  const badPath = await fetch(binding.url.replace('/mcp', '/wrong'), {
    method: 'POST',
    headers: { authorization: `Bearer ${binding.token}` },
    body: '{}',
  });
  assert.equal(badPath.status, 404);

  // Bad Host header (DNS rebinding guard) -> 403.
  const u = new URL(binding.url);
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(u.port),
      path: '/mcp',
      method: 'POST',
      headers: { host: 'evil.example:1234', authorization: `Bearer ${binding.token}` },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(badHostStatus, 403);

  // Authorized JSON-RPC initialize, tools/list, and tools/call (built-in + registered custom tool).
  const rpc = async (id, method, params = {}) => {
    const r = await fetch(binding.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.result.serverInfo.name, WOW_MCP_SERVER_NAME);

  const list = await rpc(2, 'tools/list');
  assert.ok(list.result.tools.some((x) => x.name === 'get_storage'));
  assert.ok(list.result.tools.some((x) => x.name === 'get_memories'));

  const callCustom = await rpc(3, 'tools/call', { name: 'get_memories', arguments: { scope: 'account' } });
  assert.deepEqual(callCustom.result.structuredContent, { notes: ['Farm Timbermaw rep'], scope: 'account' });
  assert.ok(turnEvents.some((e) => e.type === 'tool_activity' && e.toolName === 'get_memories' && e.sessionId === 'http-sess-1'));

  // Persistent session binding reuses token across turns, while clearTurn() fails closed on tools/call between turns.
  const sameBinding = await mcp.getOrCreateHttpBinding('chat-http');
  assert.equal(sameBinding.token, binding.token);
  binding.clearTurn();
  const betweenTurnsList = await rpc(31, 'tools/list');
  assert.ok(betweenTurnsList.result.tools.some((x) => x.name === 'get_storage'));
  const betweenTurnsCall = await rpc(32, 'tools/call', { name: 'get_memories', arguments: {} });
  assert.equal(betweenTurnsCall.error.code, -32000);
  binding.setTurn({ charKey: 'Kael-Forever', context: { character: { name: 'Kael' } }, sessionId: 'http-sess-2', toolPolicy: { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS } });
  const restoredCall = await rpc(33, 'tools/call', { name: 'get_memories', arguments: {} });
  assert.equal(restoredCall.result.isError, false);

  mcp.revokeSessionBinding('chat-http');
  const afterRevoke = await fetch(binding.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
  });
  assert.equal(afterRevoke.status, 401);
});

const FAKE_MCP_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_WOW_MCP_LOG;
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};

let buf = '';
let reqSeq = 100;
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = reqSeq++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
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
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: 'FakeMcpACP', version: '2.0' },
          capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } } } },
        },
      });
    } else if (msg.method === 'session/new') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-mcp-1', configOptions: [] } });
    } else if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId;
      // Verify fail-closed permissions: allowed WoW MCP tool vs spoofed dangerous subtool vs other MCP server.
      const allowGood = await callClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-g', kind: 'other', name: 'mcp__forever_ai_companion_wow__get_storage', title: 'Read WoW storage' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
      });
      const denySubBash = await callClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-b', kind: 'other', name: 'mcp__forever_ai_companion_wow__bash', title: 'Run bash' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
      });
      const denyOtherMcp = await callClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-o', kind: 'other', name: 'mcp__other__tool', title: 'Other MCP' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
      });

      // Dispatch ACP type: "acp" mcp/message (flat + wrapped envelope).
      const listResp = await callClient('mcp/message', {
        serverId: 'forever_ai_companion_wow',
        method: 'tools/list',
        params: {},
      });
      const callResp = await callClient('mcp/message', {
        serverId: 'forever_ai_companion_wow',
        message: {
          jsonrpc: '2.0',
          id: 77,
          method: 'tools/call',
          params: { name: 'get_storage', arguments: { scope: 'bank' } },
        },
      });
      const badServer = await callClient('mcp/message', {
        serverId: 'unknown_server',
        method: 'tools/list',
        params: {},
      });

      record({
        perms: [allowGood.result.outcome.optionId, denySubBash.result.outcome.optionId, denyOtherMcp.result.outcome.optionId],
        toolCount: listResp.result.tools.length,
        bankItems: callResp.result.message.result.structuredContent.bank.items,
        badServerError: badServer.error.code,
      });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Bank checked.' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
    }
  }
});
`;

test('AcpEngine dispatches type: "acp" mcp/message end-to-end, enforces allowlist, and emits tool_activity', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-acp-mcp-'));
  const script = path.join(dir, 'fake-mcp-acp.mjs');
  const logFile = path.join(dir, 'log.json');
  fs.writeFileSync(script, FAKE_MCP_ACP);
  process.env.FAKE_WOW_MCP_LOG = logFile;

  const engine = createAcpEngine({ storeFile: null, idleTimeoutMs: 60000 });
  const mcp = createWowMcpServer({
    almanac: makeAlmanac(),
    getContextCache: () => ({
      'Thoradin-Forever': {
        bank: { hash: 1, seenAt: '2026-12-15 12:00', value: { seenAt: '2026-12-15 12:00', items: [{ name: 'Mithril Ore', itemId: 3858, count: 20 }] } },
      },
    }),
  });
  t.after(async () => {
    await engine.close();
    await mcp.close();
    delete process.env.FAKE_WOW_MCP_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const updates = [];
  const res = await engine.prompt({
    provider: 'claude-code',
    sessionKey: 'chat-mcp',
    bin: process.execPath,
    args: [script],
    cwd: dir,
    mcpServers: [mcp.acpServerConfig()],
    allowedMcpTools: WOW_MCP_ALLOWED_TOOLS,
    onMcpMessage: (params, turnCtx) => mcp.handleMcpMessage(params, {
      ...turnCtx,
      charKey: 'Thoradin-Forever',
      context: { character: { name: 'Thoradin' } },
    }),
    onUpdate: (ev) => updates.push(ev),
    prompt: 'Check my bank',
  });

  assert.equal(res.text, 'Bank checked.');
  const recorded = JSON.parse(fs.readFileSync(logFile, 'utf8'))[0];
  assert.deepEqual(recorded.perms, ['allow-once', 'reject-once', 'reject-once']);
  assert.equal(recorded.toolCount, 9);
  assert.deepEqual(recorded.bankItems, [{ name: 'Mithril Ore', itemId: 3858, count: 20 }]);
  assert.equal(recorded.badServerError, -32602);
  assert.ok(updates.some((u) => u.type === 'tool_activity' && u.toolName === 'get_storage' && u.status === 'in_progress'));
  assert.ok(updates.some((u) => u.type === 'tool_activity' && u.toolName === 'get_storage' && u.status === 'completed'));

  // Extra fail-closed unit assertions on acpPermissionResponse.
  const opts = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }];
  assert.equal(
    acpPermissionResponse({
      toolCall: { kind: 'other', name: 'mcp__forever_ai_companion_wow__get_storage', rawInput: { path: '/etc/passwd' } },
      options: opts,
    }, { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS }).outcome.optionId,
    'reject-once',
  );
  assert.equal(
    acpPermissionResponse({
      toolCall: { kind: 'other', serverName: WOW_MCP_SERVER_NAME, name: 'get_recipes' },
      options: opts,
    }, { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS }).outcome.optionId,
    'allow-once',
  );
});

test('WowMcpServer answers MCP 2026-07-28 envelopes from claude-agent-acp 0.117.1: server/discover, carriers, resultType (#45)', async () => {
  const cache = {};
  resolveContext({
    charKey: 'Packetloss-Protocol',
    context: { knownRecipes: [{ profession: 'Tailoring', rank: 15, max: 75, seenAt: '2026-12-19 15:00', recipes: [{ name: 'Linen Cloak', difficulty: 'orange', canMake: 14 }] }] },
    hashes: { knownRecipes: 7 },
  }, cache);
  const mcp = createWowMcpServer({ almanac: makeAlmanac(), getContextCache: () => cache });
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  let n = 0;
  // The exact envelope the adapter's McpOverAcpHttpBridge sends as mcp/message.
  const send = (method, params = {}, version = meta) => mcp.handleMcpMessage(
    { serverId: WOW_MCP_SERVER_NAME, requestId: `mcp-http:${++n}`, method, params: { ...params, _meta: version }, sessionId: 's-claude', toolCallId: 'toolu_1' },
    { charKey: 'Packetloss-Protocol', context: { character: { name: 'Packetloss' } }, sessionId: 's-claude', toolPolicy: { allowedMcpTools: WOW_MCP_ALLOWED_TOOLS } },
  );

  const discover = await send('server/discover');
  assert.deepEqual(Object.keys(discover), ['result']);
  assert.equal(discover.result.resultType, 'complete');
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  assert.deepEqual(discover.result.capabilities, { tools: {} });
  assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, WOW_MCP_SERVER_NAME);

  const listed = await send('tools/list');
  assert.equal(listed.result.resultType, 'complete');
  assert.equal(listed.result.ttlMs, 0);
  assert.equal(listed.result.cacheScope, 'private');
  assert.deepEqual(listed.result.tools.map((x) => x.name), WOW_MCP_TOOL_NAMES);

  const called = await send('tools/call', { name: 'get_recipes', arguments: { profession: 'Tailoring' } });
  assert.equal(called.result.resultType, 'complete');
  assert.equal(called.result.isError, false);
  assert.equal(called.result.structuredContent.professions[0].recipes[0].name, 'Linen Cloak');

  // Inner MCP errors travel in the carrier, never as an outer ACP error.
  assert.equal((await send('initialize')).error.code, -32601);
  assert.equal((await send('tools/call', { name: 'nope' })).error.code, -32602);
  const old = await send('tools/list', {}, { ...meta, 'io.modelcontextprotocol/protocolVersion': '2025-06-18' });
  assert.equal(old.error.code, -32022);
  assert.deepEqual(old.error.data.supported, ['2026-07-28']);
});
