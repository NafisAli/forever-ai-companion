// In-process WoW MCP server (`forever_ai_companion_wow`) with dual transport
// over one handler table: localhost HTTP `/mcp` (Antigravity) and in-process
// ACP `type: "acp"` `mcp/message` dispatch (Claude ACP). Zero subprocesses,
// zero Downlink Slots, fail-closed, extensible tool registry for Track 4.
import crypto from 'node:crypto';
import http from 'node:http';
import { readContextSection } from './cache.js';

export const WOW_MCP_SERVER_NAME = 'forever_ai_companion_wow';
export const WOW_MCP_TOOL_NAMES = [
  'get_storage',
  'get_recipes',
  'get_abilities',
  'get_world_state',
  'get_open_window',
  'search_forever_guide',
];
export const WOW_MCP_ALLOWED_TOOLS = [
  `mcp__${WOW_MCP_SERVER_NAME}__*`,
  `mcp_${WOW_MCP_SERVER_NAME}_*`,
  `${WOW_MCP_SERVER_NAME}:*`,
  `${WOW_MCP_SERVER_NAME}/*`,
];

const PROTOCOL_VERSION = '2025-03-26';
const MAX_HTTP_BODY_BYTES = 1024 * 1024;

function summarizeFreshness(entries) {
  const valid = entries.filter(Boolean);
  const live = valid.find((e) => e.source === 'live');
  if (live) {
    return { source: 'live', seenAt: live.seenAt || null };
  }
  const cached = valid.find((e) => e.source === 'cached');
  if (cached) {
    return { source: 'cached', seenAt: cached.seenAt || null };
  }
  return { source: 'not yet scanned', seenAt: null };
}

function itemMatches(item, queryLower, itemId) {
  if (itemId !== null && Number(item?.itemId) !== itemId) return false;
  if (!queryLower) return true;
  const hay = [
    item?.name,
    item?.type,
    item?.equipSlot,
    item?.slot,
    ...(Array.isArray(item?.effects) ? item.effects : []),
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(queryLower);
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createWowMcpServer({
  almanac = null,
  getContextCache = () => ({}),
  onToolActivity = null,
  now = () => new Date(),
} = {}) {
  const tools = new Map();
  let callSeq = 0;

  let httpServer = null;
  let httpPort = null;
  let httpStarting = null;
  const httpBindings = new Map(); // token -> { sessionKey, turnCtx }
  const sessionBindings = new Map(); // sessionKey -> bindingHandle

  const activeNow = (turnCtx) => turnCtx?.now || now();

  const readSection = (section, turnCtx) => {
    const contextCache = turnCtx?.contextCache
      || (typeof getContextCache === 'function' ? getContextCache() : (getContextCache || {}));
    return readContextSection({
      section,
      charKey: turnCtx?.charKey || null,
      context: turnCtx?.context || null,
      same: turnCtx?.same || null,
      contextCache,
      now: activeNow(turnCtx),
    });
  };

  function registerOne(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('Tool spec must be an object');
    const name = String(spec.name || '').trim();
    if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new Error(`Invalid MCP tool name: "${name}"`);
    }
    if (typeof spec.handler !== 'function') {
      throw new Error(`MCP tool "${name}" requires a handler function`);
    }
    tools.set(name, {
      name,
      description: String(spec.description || name),
      inputSchema: spec.inputSchema && typeof spec.inputSchema === 'object'
        ? spec.inputSchema
        : { type: 'object', properties: {} },
      handler: spec.handler,
    });
  }

  function registerTools(extraTools) {
    if (!extraTools) return [];
    const list = Array.isArray(extraTools) ? extraTools : [extraTools];
    for (const spec of list) registerOne(spec);
    return listTools();
  }

  function unregisterTool(name) {
    return tools.delete(String(name || '').trim());
  }

  function listTools() {
    return [...tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  // --- Built-in 6 read-only WoW tools ---------------------------------------

  registerTools([
    {
      name: 'get_storage',
      description: 'Read raw character bank, full inventory item stats/effects, bags/ammo, auctionPrices, or detailed equipped gear with freshness metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'bank', 'inventory', 'auctionPrices', 'gear'] },
          query: { type: 'string' },
          itemId: { type: 'number' },
          equippableOnly: { type: 'boolean' },
          limit: { type: 'number' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const scope = String(args.scope || 'all');
        const queryLower = String(args.query || '').trim().toLowerCase();
        const itemId = args.itemId !== undefined && args.itemId !== null && Number.isFinite(Number(args.itemId))
          ? Number(args.itemId)
          : null;
        const equippableOnly = Boolean(args.equippableOnly);
        const limit = Math.max(1, Math.min(500, Number(args.limit) || 100));

        const secNames = scope === 'bank'
          ? ['bank']
          : scope === 'inventory'
          ? ['inventory', 'bags', 'ammo']
          : scope === 'auctionPrices'
          ? ['auctionPrices']
          : scope === 'gear'
          ? ['gear']
          : ['bank', 'inventory', 'bags', 'ammo', 'auctionPrices', 'gear'];

        const sections = Object.fromEntries(secNames.map((s) => [s, readSection(s, turnCtx)]));
        const freshness = Object.fromEntries(
          Object.entries(sections).map(([k, v]) => [k, { source: v.source, seenAt: v.seenAt }]),
        );
        const top = summarizeFreshness(Object.values(sections));

        const filterItems = (list) => (Array.isArray(list) ? list : [])
          .filter((it) => itemMatches(it, queryLower, itemId))
          .filter((it) => !equippableOnly || Boolean(it?.equipSlot || it?.slot || it?.stats || it?.slots))
          .slice(0, limit);

        const out = {
          charKey: turnCtx?.charKey || null,
          source: top.source,
          seenAt: top.seenAt,
          freshness,
        };

        if (sections.bank) {
          const bankVal = sections.bank.value;
          const rawItems = Array.isArray(bankVal) ? bankVal : bankVal?.items;
          out.bank = bankVal
            ? { seenAt: bankVal.seenAt || sections.bank.seenAt, items: filterItems(rawItems) }
            : null;
        }
        if (sections.inventory) {
          out.inventory = sections.inventory.value ? filterItems(sections.inventory.value) : null;
        }
        if (sections.bags) out.bags = sections.bags.value;
        if (sections.ammo) out.ammo = sections.ammo.value;
        if (sections.auctionPrices) {
          const rawPrices = sections.auctionPrices.value;
          out.auctionPrices = Array.isArray(rawPrices)
            ? rawPrices.filter((p) => itemMatches(p, queryLower, itemId)).slice(0, limit)
            : null;
        }
        if (sections.gear) {
          out.gear = sections.gear.value ? filterItems(sections.gear.value) : null;
        }
        return out;
      },
    },
    {
      name: 'get_recipes',
      description: 'Read and filter knownRecipes by profession, skill-up difficulty (orange/yellow/green/grey), reagent, or query.',
      inputSchema: {
        type: 'object',
        properties: {
          profession: { type: 'string' },
          difficulty: { type: 'string', enum: ['all', 'orange', 'yellow', 'green', 'grey'] },
          reagent: { type: 'string' },
          query: { type: 'string' },
          canMakeOnly: { type: 'boolean' },
          limit: { type: 'number' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const rec = readSection('knownRecipes', turnCtx);
        const profFilter = String(args.profession || '').trim().toLowerCase();
        const diffFilter = args.difficulty && args.difficulty !== 'all' ? String(args.difficulty).toLowerCase() : '';
        const reagentFilter = String(args.reagent || '').trim().toLowerCase();
        const queryLower = String(args.query || '').trim().toLowerCase();
        const canMakeOnly = Boolean(args.canMakeOnly);
        const limit = Math.max(1, Math.min(500, Number(args.limit) || 100));

        const list = Array.isArray(rec.value) ? rec.value : [];
        const professions = [];
        let remaining = limit;

        for (const p of list) {
          if (!p || typeof p !== 'object') continue;
          if (profFilter && !String(p.profession || '').toLowerCase().includes(profFilter)) continue;
          const recipes = [];
          for (const r of Array.isArray(p.recipes) ? p.recipes : []) {
            if (remaining <= 0) break;
            if (diffFilter && String(r?.difficulty || '').toLowerCase() !== diffFilter) continue;
            if (canMakeOnly && !(Number(r?.canMake) > 0)) continue;
            if (reagentFilter && !String(r?.reagents || '').toLowerCase().includes(reagentFilter)) continue;
            if (queryLower) {
              const hay = `${p.profession || ''} ${r?.name || ''} ${r?.reagents || ''}`.toLowerCase();
              if (!hay.includes(queryLower)) continue;
            }
            recipes.push(r);
            remaining--;
          }
          professions.push({
            profession: p.profession || null,
            rank: p.rank ?? null,
            max: p.max ?? null,
            seenAt: p.seenAt || rec.seenAt,
            totalRecipes: Array.isArray(p.recipes) ? p.recipes.length : 0,
            recipes,
          });
        }

        return {
          charKey: turnCtx?.charKey || null,
          source: rec.source,
          seenAt: rec.seenAt,
          freshness: { knownRecipes: { source: rec.source, seenAt: rec.seenAt } },
          professions,
        };
      },
    },
    {
      name: 'get_abilities',
      description: 'Read player spells, notLearned spells, actionBars, spellsNotOnBars, hunter beastTraining, and stable pets.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'spells', 'actionBars', 'beastTraining', 'stable'] },
          tab: { type: 'string' },
          query: { type: 'string' },
          notOnBarsOnly: { type: 'boolean' },
          unlearnedOnly: { type: 'boolean' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const scope = String(args.scope || 'all');
        const tabFilter = String(args.tab || '').trim().toLowerCase();
        const queryLower = String(args.query || '').trim().toLowerCase();
        const notOnBarsOnly = Boolean(args.notOnBarsOnly);
        const unlearnedOnly = Boolean(args.unlearnedOnly);

        const secNames = scope === 'spells'
          ? ['spells', 'notLearned']
          : scope === 'actionBars'
          ? ['actionBars', 'spellsNotOnBars']
          : scope === 'beastTraining'
          ? ['beastTraining']
          : scope === 'stable'
          ? ['stable']
          : ['spells', 'notLearned', 'actionBars', 'spellsNotOnBars', 'beastTraining', 'stable'];

        const sections = Object.fromEntries(secNames.map((s) => [s, readSection(s, turnCtx)]));
        const freshness = Object.fromEntries(
          Object.entries(sections).map(([k, v]) => [k, { source: v.source, seenAt: v.seenAt }]),
        );
        const top = summarizeFreshness(Object.values(sections));
        const matchStr = (v) => !queryLower || String(v || '').toLowerCase().includes(queryLower);

        const out = {
          charKey: turnCtx?.charKey || null,
          source: top.source,
          seenAt: top.seenAt,
          freshness,
        };

        if (sections.spells && !notOnBarsOnly) {
          const tabs = Array.isArray(sections.spells.value) ? sections.spells.value : [];
          out.spells = sections.spells.value
            ? tabs
              .filter((t) => !tabFilter || String(t?.tab || '').toLowerCase().includes(tabFilter))
              .map((t) => ({
                tab: t.tab,
                ...(unlearnedOnly ? {} : { spells: (t.spells || []).filter(matchStr) }),
                ...(Array.isArray(t.notLearned) ? { notLearned: t.notLearned.filter(matchStr) } : {}),
              }))
            : null;
        }
        if (sections.notLearned && !notOnBarsOnly) {
          out.notLearned = Array.isArray(sections.notLearned.value)
            ? sections.notLearned.value.filter(matchStr)
            : sections.notLearned.value;
        }
        if (sections.actionBars && !unlearnedOnly && !notOnBarsOnly) {
          out.actionBars = Array.isArray(sections.actionBars.value)
            ? sections.actionBars.value.filter(matchStr)
            : sections.actionBars.value;
        }
        if (sections.spellsNotOnBars && !unlearnedOnly) {
          out.spellsNotOnBars = Array.isArray(sections.spellsNotOnBars.value)
            ? sections.spellsNotOnBars.value.filter(matchStr)
            : sections.spellsNotOnBars.value;
        }
        if (sections.beastTraining) {
          const bt = sections.beastTraining.value;
          out.beastTraining = bt
            ? {
              ...bt,
              abilities: Array.isArray(bt.abilities)
                ? bt.abilities.filter((a) => matchStr(`${a?.name || ''} ${a?.rank || ''} ${a?.status || ''}`))
                : bt.abilities,
            }
            : null;
        }
        if (sections.stable) {
          out.stable = Array.isArray(sections.stable.value)
            ? sections.stable.value.filter((p) => matchStr(`${p?.name || ''} ${p?.family || ''}`))
            : sections.stable.value;
        }
        return out;
      },
    },
    {
      name: 'get_world_state',
      description: 'Read reputations, knownFlightPaths, lockouts, currencies, recentlyCompletedQuests, and full quests goals/rewards/waypoints.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['all', 'reputations', 'flightPaths', 'lockouts', 'currencies', 'quests', 'completedQuests'],
          },
          query: { type: 'string' },
          questId: { type: 'number' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const scope = String(args.scope || 'all');
        const queryLower = String(args.query || '').trim().toLowerCase();
        const questId = args.questId !== undefined && args.questId !== null && Number.isFinite(Number(args.questId))
          ? Number(args.questId)
          : null;

        const map = {
          reputations: ['reputations'],
          flightPaths: ['knownFlightPaths'],
          lockouts: ['lockouts'],
          currencies: ['currencies'],
          quests: ['quests'],
          completedQuests: ['recentlyCompletedQuests'],
        };
        const secNames = map[scope] || ['reputations', 'knownFlightPaths', 'lockouts', 'currencies', 'quests', 'recentlyCompletedQuests'];

        const sections = Object.fromEntries(secNames.map((s) => [s, readSection(s, turnCtx)]));
        const freshness = Object.fromEntries(
          Object.entries(sections).map(([k, v]) => [k, { source: v.source, seenAt: v.seenAt }]),
        );
        const top = summarizeFreshness(Object.values(sections));
        const matchObj = (v) => !queryLower || JSON.stringify(v || '').toLowerCase().includes(queryLower);

        const out = {
          charKey: turnCtx?.charKey || null,
          source: top.source,
          seenAt: top.seenAt,
          freshness,
        };

        if (sections.reputations) {
          out.reputations = Array.isArray(sections.reputations.value)
            ? sections.reputations.value.filter(matchObj)
            : sections.reputations.value;
        }
        if (sections.knownFlightPaths) {
          out.knownFlightPaths = Array.isArray(sections.knownFlightPaths.value)
            ? sections.knownFlightPaths.value.filter((f) => !queryLower || String(f || '').toLowerCase().includes(queryLower))
            : sections.knownFlightPaths.value;
        }
        if (sections.lockouts) {
          out.lockouts = Array.isArray(sections.lockouts.value)
            ? sections.lockouts.value.filter(matchObj)
            : sections.lockouts.value;
        }
        if (sections.currencies) {
          out.currencies = Array.isArray(sections.currencies.value)
            ? sections.currencies.value.filter(matchObj)
            : sections.currencies.value;
        }
        if (sections.recentlyCompletedQuests) {
          out.recentlyCompletedQuests = Array.isArray(sections.recentlyCompletedQuests.value)
            ? sections.recentlyCompletedQuests.value.filter(matchObj)
            : sections.recentlyCompletedQuests.value;
        }
        if (sections.quests) {
          out.quests = Array.isArray(sections.quests.value)
            ? sections.quests.value.filter((q) => (questId === null || Number(q?.id) === questId) && matchObj(q))
            : sections.quests.value;
        }
        return out;
      },
    },
    {
      name: 'get_open_window',
      description: 'Read untrimmed open screen window details (merchant, trainer, auction, questOffer/Progress/Reward/Greeting, gossip, loot, flightMap).',
      inputSchema: {
        type: 'object',
        properties: {
          window: { type: 'string', enum: ['all', 'merchant', 'trainer', 'auction', 'quest', 'loot', 'flightMap', 'gossip'] },
          query: { type: 'string' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const winFilter = String(args.window || 'all');
        const queryLower = String(args.query || '').trim().toLowerCase();
        const nowIso = activeNow(turnCtx).toISOString();

        // Live context without `screen` means no window is currently open (do not serve stale cached screen).
        let sec;
        if (turnCtx?.context && typeof turnCtx.context === 'object' && turnCtx.context.screen === undefined) {
          sec = {
            value: null,
            source: 'live',
            seenAt: turnCtx.context.localTime || nowIso,
          };
        } else {
          sec = readSection('screen', turnCtx);
        }

        const raw = sec.value && typeof sec.value === 'object' ? sec.value : null;
        if (!raw || !Object.keys(raw).length) {
          return {
            charKey: turnCtx?.charKey || null,
            open: false,
            source: sec.source,
            seenAt: sec.seenAt,
            freshness: { screen: { source: sec.source, seenAt: sec.seenAt } },
            windows: {},
          };
        }

        const allowedKeys = winFilter === 'all'
          ? null
          : winFilter === 'quest'
          ? new Set(['questOffer', 'questProgress', 'questReward', 'questGreeting'])
          : new Set([winFilter]);

        const windows = {};
        for (const [k, v] of Object.entries(raw)) {
          if (allowedKeys && !allowedKeys.has(k)) continue;
          if (queryLower && Array.isArray(v?.items)) {
            windows[k] = { ...v, items: v.items.filter((it) => JSON.stringify(it).toLowerCase().includes(queryLower)) };
          } else if (queryLower && Array.isArray(v?.services)) {
            windows[k] = { ...v, services: v.services.filter((sv) => JSON.stringify(sv).toLowerCase().includes(queryLower)) };
          } else if (queryLower && Array.isArray(v?.results)) {
            windows[k] = { ...v, results: v.results.filter((ar) => JSON.stringify(ar).toLowerCase().includes(queryLower)) };
          } else {
            windows[k] = v;
          }
        }

        return {
          charKey: turnCtx?.charKey || null,
          open: Object.keys(windows).length > 0,
          source: sec.source,
          seenAt: sec.seenAt,
          freshness: { screen: { source: sec.source, seenAt: sec.seenAt } },
          windows,
        };
      },
    },
    {
      name: 'search_forever_guide',
      description: 'Search the local Forever Almanac topics and any overflow user knowledge/ notes, returning [reviewedDate, build, stale] metadata.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          maxResults: { type: 'number' },
          maxChars: { type: 'number' },
        },
      },
      handler: async (args = {}, turnCtx = {}) => {
        const query = String(args.query || '').trim();
        const activeAlmanac = turnCtx?.almanac || (typeof almanac === 'function' ? almanac() : almanac);
        if (!activeAlmanac || typeof activeAlmanac.search !== 'function') {
          return {
            source: 'not yet scanned',
            seenAt: null,
            query,
            results: [],
            totalMatches: 0,
            freshness: { reviewedDate: null, build: null, stale: true },
          };
        }
        const res = activeAlmanac.search(query, {
          maxResults: args.maxResults,
          maxChars: args.maxChars,
          client: turnCtx?.client || turnCtx?.context?.client || null,
          now: activeNow(turnCtx),
        });
        return {
          source: 'live',
          seenAt: res.freshness?.reviewedDate || null,
          ...res,
        };
      },
    },
  ]);

  function emitActivity(turnCtx, payload) {
    try { turnCtx?.onUpdate?.(payload); } catch { /* ignore */ }
    try { onToolActivity?.(payload); } catch { /* ignore */ }
  }

  async function dispatchMcpMethod(method, params = {}, turnCtx = {}) {
    if (method === 'initialize') {
      return {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: WOW_MCP_SERVER_NAME, version: '1.13.1' },
      };
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      return {};
    }
    if (method === 'tools/list') {
      return { tools: listTools() };
    }
    if (method === 'tools/call') {
      const requestedName = String(params?.name || '').trim();
      const shortName = requestedName.replace(new RegExp(`^mcp__${WOW_MCP_SERVER_NAME}__`, 'i'), '');
      const tool = tools.get(requestedName) || tools.get(shortName);
      if (!tool) {
        const err = new Error(`Unknown MCP tool: ${requestedName}`);
        err.rpcCode = -32602;
        throw err;
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const toolCallId = `wowmcp-${++callSeq}`;
      const activityBase = {
        type: 'tool_activity',
        sessionId: turnCtx?.sessionId || null,
        toolCallId,
        kind: 'other',
        server: WOW_MCP_SERVER_NAME,
        name: `mcp__${WOW_MCP_SERVER_NAME}__${tool.name}`,
        toolName: tool.name,
        title: `${WOW_MCP_SERVER_NAME}:${tool.name}`,
        rawInput: args,
        locations: null,
      };
      emitActivity(turnCtx, { ...activityBase, status: 'in_progress' });
      try {
        const data = await tool.handler(args, turnCtx);
        emitActivity(turnCtx, { ...activityBase, status: 'completed' });
        return {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
          isError: false,
        };
      } catch (e) {
        emitActivity(turnCtx, { ...activityBase, status: 'failed' });
        return {
          content: [{ type: 'text', text: String(e?.message || e || 'Tool execution failed') }],
          isError: true,
        };
      }
    }
    const missing = new Error(`Method not found: ${method}`);
    missing.rpcCode = -32601;
    throw missing;
  }

  // In-process ACP `type: "acp"` `mcp/message` handler (Claude ACP).
  // Supports both flat `{ serverId, method, params }` and nested `{ serverId, message: { jsonrpc, id, method, params } }`.
  async function handleMcpMessage(params = {}, turnCtx = {}) {
    const serverId = params?.serverId;
    if (serverId !== WOW_MCP_SERVER_NAME) {
      const err = new Error(`Unknown MCP serverId: ${String(serverId || '')}`);
      err.rpcCode = -32602;
      throw err;
    }
    if (params?.message && typeof params.message === 'object') {
      const inner = params.message;
      try {
        const result = await dispatchMcpMethod(inner.method, inner.params || {}, turnCtx);
        return { message: { jsonrpc: '2.0', id: inner.id ?? null, result } };
      } catch (e) {
        return {
          message: {
            jsonrpc: '2.0',
            id: inner.id ?? null,
            error: { code: typeof e?.rpcCode === 'number' ? e.rpcCode : -32603, message: e?.message || 'Internal error' },
          },
        };
      }
    }
    return dispatchMcpMethod(params?.method, params?.params || {}, turnCtx);
  }

  function acpServerConfig() {
    return {
      type: 'acp',
      name: WOW_MCP_SERVER_NAME,
      serverId: WOW_MCP_SERVER_NAME,
    };
  }

  function authenticateToken(authHeader) {
    const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim());
    if (!m) return null;
    const supplied = m[1].trim();
    for (const [token, binding] of httpBindings.entries()) {
      if (safeTokenEqual(supplied, token)) return binding;
    }
    return null;
  }

  async function ensureHttpServer() {
    if (httpServer && httpPort) return { url: `http://127.0.0.1:${httpPort}/mcp`, port: httpPort };
    if (httpStarting) return httpStarting;

    httpStarting = new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        const port = srv.address()?.port;
        const host = String(req.headers.host || '');
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
          res.writeHead(403).end();
          return;
        }
        const url = new URL(req.url || '/', `http://${host}`);
        if (url.pathname !== '/mcp') {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'not found' }));
          return;
        }
        const binding = authenticateToken(req.headers.authorization);
        if (!binding) {
          res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (req.method === 'DELETE') {
          res.writeHead(204).end();
          return;
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'method not allowed' }));
          return;
        }

        let raw = '';
        let totalBytes = 0;
        try {
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_HTTP_BODY_BYTES) {
              res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'payload too large' }));
              return;
            }
            raw += buf.toString('utf8');
          }
        } catch {
          res.writeHead(400).end();
          return;
        }

        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }));
          return;
        }

        if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg?.id ?? null,
            error: { code: -32600, message: 'Invalid Request' },
          }));
          return;
        }

        const isNotification = msg.id === undefined || msg.id === null;
        if (msg.method === 'tools/call' && !binding.turnCtx) {
          if (isNotification) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: 'No active turn' },
            }),
          );
          return;
        }
        try {
          const result = await dispatchMcpMethod(msg.method, msg.params || {}, binding.turnCtx || {});
          if (isNotification) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }),
          );
        } catch (e) {
          if (isNotification) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: typeof e?.rpcCode === 'number' ? e.rpcCode : -32603, message: e?.message || 'Internal error' },
            }),
          );
        }
      });

      srv.once('error', (err) => {
        httpStarting = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        httpServer = srv;
        httpPort = srv.address().port;
        srv.unref?.();
        httpStarting = null;
        resolve({ url: `http://127.0.0.1:${httpPort}/mcp`, port: httpPort });
      });
    });

    return httpStarting;
  }

  async function createHttpBinding(sessionKey = null) {
    const { url } = await ensureHttpServer();
    const token = crypto.randomBytes(24).toString('hex');
    const binding = { sessionKey, turnCtx: null };
    httpBindings.set(token, binding);
    const handle = {
      token,
      url,
      serverConfig: {
        type: 'http',
        name: WOW_MCP_SERVER_NAME,
        url,
        headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      },
      setTurn(turnCtx) {
        binding.turnCtx = turnCtx || null;
      },
      clearTurn() {
        binding.turnCtx = null;
      },
      revoke() {
        binding.turnCtx = null;
        httpBindings.delete(token);
        if (sessionKey && sessionBindings.get(sessionKey) === handle) {
          sessionBindings.delete(sessionKey);
        }
      },
    };
    if (sessionKey) {
      const prev = sessionBindings.get(sessionKey);
      if (prev && prev !== handle) prev.revoke();
      sessionBindings.set(sessionKey, handle);
    }
    return handle;
  }

  async function getOrCreateHttpBinding(sessionKey = null) {
    if (sessionKey && httpServer && httpPort && sessionBindings.has(sessionKey)) {
      return sessionBindings.get(sessionKey);
    }
    return createHttpBinding(sessionKey);
  }

  function revokeSessionBinding(sessionKey) {
    if (!sessionKey) return false;
    const handle = sessionBindings.get(sessionKey);
    if (!handle) return false;
    handle.revoke();
    return true;
  }

  async function close() {
    sessionBindings.clear();
    httpBindings.clear();
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      httpPort = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  return {
    serverName: WOW_MCP_SERVER_NAME,
    listTools,
    registerTools,
    unregisterTool,
    dispatchMcpMethod,
    handleMcpMessage,
    acpServerConfig,
    ensureHttpServer,
    createHttpBinding,
    getOrCreateHttpBinding,
    revokeSessionBinding,
    close,
  };
}
