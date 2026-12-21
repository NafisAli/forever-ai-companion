// In-process WoW MCP server (`forever_ai_companion_wow`) with dual transport
// over one handler table: localhost HTTP `/mcp` (Antigravity) and in-process
// ACP `type: "acp"` `mcp/message` dispatch (Claude ACP). Zero subprocesses,
// zero Downlink Slots, fail-closed, extensible tool registry for Track 4.
import crypto from 'node:crypto';
import http from 'node:http';
import { readContextSection } from './cache.js';
import { ACCOUNT_CATEGORIES, ALL_CATEGORIES, CHARACTER_CATEGORIES, MAX_NOTE_CHARS } from './memory.js';
import { err } from '../i18n.js';
import { recordToolDenial } from '../acp/denials.js';
// Cyclic with rpc.js, which re-exports this module's constants: safe because
// isToolCallPermitted is only called at request time, never at module load.
import { isToolCallPermitted } from '../acp/rpc.js';

export const WOW_MCP_SERVER_NAME = 'forever_ai_companion_wow';
export const WOW_MCP_WRITE_TOOL_NAMES = Object.freeze(['save_memory', 'forget_memory']);
export const WOW_MCP_TOOL_NAMES = [
  'get_storage',
  'get_recipes',
  'get_abilities',
  'get_world_state',
  'get_open_window',
  'search_forever_guide',
  'get_memories',
  'save_memory',
  'forget_memory',
];
export const WOW_MCP_ALLOWED_TOOLS = [
  `mcp__${WOW_MCP_SERVER_NAME}__*`,
  `mcp_${WOW_MCP_SERVER_NAME}_*`,
  `${WOW_MCP_SERVER_NAME}:*`,
  `${WOW_MCP_SERVER_NAME}/*`,
];

const PROTOCOL_VERSION = '2025-03-26';
const MODERN_MCP_VERSION = '2026-07-28';
const MCP_META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const MCP_META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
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
  memory = null,
  getMemory = null,
  getContextCache = () => ({}),
  onToolActivity = null,
  onToolRefused = recordToolDenial,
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
  const activeMemory = (turnCtx) => turnCtx?.memory || (typeof getMemory === 'function' ? getMemory() : memory);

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
      writeMemory: Boolean(spec.writeMemory),
      validate: typeof spec.validate === 'function' ? spec.validate : null,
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

  function listTools({ readOnly = false } = {}) {
    return [...tools.values()]
      .filter((t) => !readOnly || !t.writeMemory)
      .map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }));
  }

  // --- Built-in 6 read-only WoW tools + 3 Companion Memory tools -----------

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
        const matchSpell = (v) => {
          if (!queryLower) return true;
          if (v && typeof v === 'object') {
            return `${v.name || ''} ${v.rank || ''} ${v.spellId ?? ''}`.toLowerCase().includes(queryLower);
          }
          return String(v || '').toLowerCase().includes(queryLower);
        };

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
                ...(unlearnedOnly ? {} : { spells: (t.spells || []).filter(matchSpell) }),
                ...(Array.isArray(t.notLearned) ? { notLearned: t.notLearned.filter(matchSpell) } : {}),
              }))
            : null;
        }
        if (sections.notLearned && !notOnBarsOnly) {
          out.notLearned = Array.isArray(sections.notLearned.value)
            ? sections.notLearned.value.filter(matchSpell)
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
    {
      name: 'get_memories',
      description: 'Read durable cross-Chat Companion Memory notes (account-wide preference/roster or per-character goal/farming/plan, including other alts).',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'account', 'character'] },
          charKey: { type: 'string' },
          category: { type: 'string', enum: ['preference', 'roster', 'goal', 'farming', 'plan'] },
          query: { type: 'string' },
        },
      },
      validate: (args = {}, turnCtx = {}) => {
        if (args.scope !== undefined && args.scope !== null && !['all', 'account', 'character'].includes(String(args.scope).trim().toLowerCase())) {
          throw err('memoryInvalidScope');
        }
        if (args.category !== undefined && args.category !== null && String(args.category).trim() !== '') {
          const cat = String(args.category).trim().toLowerCase();
          if (!ALL_CATEGORIES.includes(cat)) {
            throw err('memoryInvalidCategory', { category: String(args.category), scope: String(args.scope || 'all') });
          }
        }
        if (args.charKey !== undefined && args.charKey !== null) {
          if (typeof args.charKey !== 'string' || /[\x00-\x1f\x7f]/.test(args.charKey) || args.charKey.trim().length > 80) {
            throw err('memoryCharRequired');
          }
        }
        if (String(args.scope || '').trim().toLowerCase() === 'character') {
          const ck = String(args.charKey || turnCtx?.charKey || '').trim();
          if (!ck) throw err('memoryCharRequired');
        }
      },
      handler: async (args = {}, turnCtx = {}) => {
        const mem = activeMemory(turnCtx);
        if (!mem) {
          return {
            available: false,
            activeCharKey: turnCtx?.charKey || null,
            memoryRev: 0,
            account: [],
            characters: {},
            characterKeys: [],
            counts: { account: 0, characters: 0, total: 0 },
          };
        }
        const scope = args.scope ? String(args.scope).trim().toLowerCase() : 'all';
        const explicitChar = args.charKey !== undefined && args.charKey !== null && String(args.charKey).trim() !== ''
          ? String(args.charKey).trim()
          : null;
        const resolvedCharKey = scope === 'character'
          ? (explicitChar || (turnCtx?.charKey ? String(turnCtx.charKey).trim() : null))
          : explicitChar;
        const listed = mem.list({
          scope,
          charKey: resolvedCharKey,
          category: args.category || null,
          query: args.query || null,
          now: activeNow(turnCtx),
        });
        return {
          available: true,
          activeCharKey: turnCtx?.charKey || null,
          ...listed,
        };
      },
    },
    {
      name: 'save_memory',
      description: 'Save or update a durable, persona-agnostic Memory Note (<= 160 chars). Character notes (goal/farming/plan) bind to the active character; account notes (preference/roster) apply across characters. Disabled on Field Notes tips.',
      writeMemory: true,
      inputSchema: {
        type: 'object',
        required: ['scope', 'category', 'text'],
        properties: {
          scope: { type: 'string', enum: ['account', 'character'] },
          category: { type: 'string', enum: ['preference', 'roster', 'goal', 'farming', 'plan'] },
          text: { type: 'string', minLength: 1, maxLength: MAX_NOTE_CHARS },
          replaceId: { type: 'string' },
          source: { type: 'string', enum: ['explicit', 'inferred'] },
          charKey: { type: 'string' },
        },
      },
      validate: (args = {}, turnCtx = {}) => {
        if (turnCtx?.proactive) throw err('memoryProactiveLocked');
        if (!activeMemory(turnCtx)) throw new Error('Companion memory store is unavailable.');
        const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : '';
        if (scope !== 'account' && scope !== 'character') throw err('memoryInvalidScope');
        const category = typeof args.category === 'string' ? args.category.trim().toLowerCase() : '';
        const allowedCats = scope === 'account' ? ACCOUNT_CATEGORIES : CHARACTER_CATEGORIES;
        if (!allowedCats.includes(category)) {
          throw err('memoryInvalidCategory', { category: String(args.category ?? ''), scope });
        }
        if (typeof args.text !== 'string') throw err('memoryTextRequired');
        const cleanText = args.text.replace(/\s+/g, ' ').trim();
        if (!cleanText) throw err('memoryTextRequired');
        if (cleanText.length > MAX_NOTE_CHARS) {
          throw err('memoryNoteTooLong', { max: MAX_NOTE_CHARS, len: cleanText.length });
        }
        if (args.source !== undefined && args.source !== null) {
          const src = String(args.source).trim().toLowerCase();
          if (src !== 'explicit' && src !== 'inferred') {
            throw new Error('Memory tool source must be "explicit" or "inferred".');
          }
        }
        if (args.replaceId !== undefined && args.replaceId !== null && (typeof args.replaceId !== 'string' || !args.replaceId.trim())) {
          throw err('memoryIdRequired');
        }
        if (scope === 'account') {
          if (args.charKey !== undefined && args.charKey !== null && String(args.charKey).trim() !== '') {
            throw new Error('Account-scoped memory notes must not specify charKey.');
          }
        } else {
          const activeChar = turnCtx?.charKey ? String(turnCtx.charKey).trim() : '';
          if (!activeChar) throw err('memoryCharRequired');
          if (args.charKey !== undefined && args.charKey !== null && String(args.charKey).trim() !== '') {
            if (String(args.charKey).trim() !== activeChar) {
              throw err('memoryWrongCharacter', { charKey: activeChar });
            }
          }
        }
      },
      handler: async (args = {}, turnCtx = {}) => {
        const mem = activeMemory(turnCtx);
        const scope = String(args.scope).trim().toLowerCase();
        const charKey = scope === 'character' ? String(turnCtx.charKey).trim() : null;
        const source = args.source ? String(args.source).trim().toLowerCase() : 'explicit';
        const res = mem.upsert({
          scope,
          charKey,
          category: String(args.category).trim().toLowerCase(),
          text: args.text,
          source,
          replaceId: args.replaceId || null,
        }, { now: activeNow(turnCtx) });
        turnCtx?.onMemoryMutated?.(res.memoryRev);
        return { saved: true, ...res };
      },
    },
    {
      name: 'forget_memory',
      description: 'Retire/delete an obsolete Memory Note by id (scoped to account or active character). Disabled on Field Notes tips.',
      writeMemory: true,
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 1 },
          reason: { type: 'string', maxLength: 120 },
        },
      },
      validate: (args = {}, turnCtx = {}) => {
        if (turnCtx?.proactive) throw err('memoryProactiveLocked');
        const mem = activeMemory(turnCtx);
        if (!mem) throw new Error('Companion memory store is unavailable.');
        if (typeof args.id !== 'string' || !args.id.trim()) throw err('memoryIdRequired');
        if (args.reason !== undefined && args.reason !== null && (typeof args.reason !== 'string' || args.reason.length > 120)) {
          throw new Error('forget_memory reason must be a string up to 120 characters.');
        }
        const existing = mem.get(args.id.trim(), { now: activeNow(turnCtx) });
        if (existing && existing.scope === 'character') {
          const activeChar = turnCtx?.charKey ? String(turnCtx.charKey).trim() : '';
          if (!activeChar || existing.charKey !== activeChar) {
            throw err('memoryWrongCharacter', { charKey: activeChar || 'none' });
          }
        }
      },
      handler: async (args = {}, turnCtx = {}) => {
        const mem = activeMemory(turnCtx);
        const id = String(args.id).trim();
        const res = mem.remove({ id }, { now: activeNow(turnCtx) });
        if (res.removed) turnCtx?.onMemoryMutated?.(res.memoryRev);
        return { id, ...res };
      },
    },
  ]);

  function emitActivity(turnCtx, payload) {
    try { turnCtx?.onUpdate?.(payload); } catch { /* ignore */ }
    try { onToolActivity?.(payload); } catch { /* ignore */ }
  }

  // `turnCtx` is the active turn's context: `null` or `turnActive: false`
  // means no turn, and `toolPolicy` is its Turn Tool Policy. `via` names the
  // transport (`mcp/message` or `http`) for the denials log.
  async function dispatchMcpMethod(method, params = {}, turnCtx = {}, via = null) {
    if (method === 'initialize') {
      return {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: WOW_MCP_SERVER_NAME, version: '2.2.0' },
      };
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      return {};
    }
    if (method === 'tools/list') {
      // Always the full list, tips included: clients list once per session and
      // keep it, and a Field Notes session starts on a tip. A tip's memory writes
      // are refused at the call (below) and by the permission layer instead.
      return { tools: listTools() };
    }
    if (method === 'tools/call') {
      if (!turnCtx || turnCtx.turnActive === false) {
        const noTurn = new Error('No active turn');
        noTurn.rpcCode = -32000;
        throw noTurn;
      }
      const requestedName = String(params?.name || '').trim();
      const shortName = requestedName.replace(new RegExp(`^mcp__${WOW_MCP_SERVER_NAME}__`, 'i'), '');
      const tool = tools.get(requestedName) || tools.get(shortName);
      if (!tool) {
        const err = new Error(`Unknown MCP tool: ${requestedName}`);
        err.rpcCode = -32602;
        throw err;
      }
      const reportTelemetry = (ev) => {
        try { turnCtx?.onToolTelemetry?.(ev); } catch { /* telemetry only */ }
      };
      // Turn Tool Policy (#51): checked here for every provider, because Claude
      // ACP never sends `session/request_permission` for MCP tools. The check
      // sees the canonical name only; each tool validates its own arguments.
      // A turn context without a policy fails closed.
      const toolCall = { name: `mcp__${WOW_MCP_SERVER_NAME}__${tool.name}`, kind: 'other' };
      if (!turnCtx.toolPolicy || !isToolCallPermitted(toolCall, turnCtx.toolPolicy)) {
        reportTelemetry({ type: 'denial', name: tool.name, via, reason: turnCtx.toolPolicy ? 'policy' : 'no-policy' });
        try {
          onToolRefused?.({
            via,
            sessionId: turnCtx.sessionId || null,
            toolCall: { ...toolCall, rawInput: params?.arguments ?? null },
            outcome: { outcome: 'refused', reason: turnCtx.toolPolicy ? 'policy' : 'no-policy' },
          });
        } catch { /* diagnostics only */ }
        return {
          content: [{ type: 'text', text: err('mcpToolRefused', { tool: tool.name }).message }],
          isError: true,
        };
      }
      if (tool.writeMemory && turnCtx?.proactive) {
        reportTelemetry({ type: 'denial', name: tool.name, via, reason: 'proactive' });
        return {
          content: [{ type: 'text', text: err('memoryProactiveLocked').message }],
          isError: true,
        };
      }
      if (params?.arguments !== undefined && (typeof params.arguments !== 'object' || params.arguments === null || Array.isArray(params.arguments))) {
        return {
          content: [{ type: 'text', text: 'Tool arguments must be a JSON object.' }],
          isError: true,
        };
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (typeof tool.validate === 'function') {
        try {
          tool.validate(args, turnCtx);
        } catch (e) {
          return {
            content: [{ type: 'text', text: String(e?.message || e || 'Invalid tool arguments') }],
            isError: true,
          };
        }
      }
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
      reportTelemetry({ type: 'call', name: tool.name, via });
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

  // MCP 2026-07-28 over ACP, as claude-agent-acp 0.117.1 speaks it: each
  // `mcp/message` envelope carries a `requestId`, and the protocol version and
  // client capabilities in `params._meta`. There is no `initialize` (clients
  // open with `server/discover`), results carry `resultType` (and cache hints
  // on list results), and the reply is an outcome carrier: `{ result }` or
  // `{ error }`, with inner MCP errors inside it rather than as ACP errors.
  async function handleModernMcpMessage(envelope, turnCtx) {
    const method = String(envelope.method || '');
    const params = envelope.params && typeof envelope.params === 'object' ? envelope.params : {};
    const version = params._meta?.[MCP_META_PROTOCOL_VERSION];
    if (version !== MODERN_MCP_VERSION) {
      return { error: { code: -32022, message: 'Unsupported protocol version', data: { supported: [MODERN_MCP_VERSION], requested: version ?? null } } };
    }
    const { _meta: _ignored, ...args } = params;
    try {
      let result;
      if (method === 'server/discover') {
        result = { supportedVersions: [MODERN_MCP_VERSION], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' };
      } else if (method === 'initialize' || method.startsWith('notifications/')) {
        throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
      } else {
        result = await dispatchMcpMethod(method, args, turnCtx, 'mcp/message');
        if (method === 'tools/list') result = { ...result, ttlMs: 0, cacheScope: 'private' };
      }
      return {
        result: {
          ...result,
          resultType: 'complete',
          _meta: { ...(result?._meta || {}), [MCP_META_SERVER_INFO]: { name: WOW_MCP_SERVER_NAME, version: '2.2.0' } },
        },
      };
    } catch (e) {
      return { error: { code: typeof e?.rpcCode === 'number' ? e.rpcCode : -32603, message: e?.message || 'Internal error' } };
    }
  }

  // In-process ACP `type: "acp"` `mcp/message` handler (Claude ACP).
  // Supports MCP 2026-07-28 envelopes (`requestId`, see above), and the older
  // flat `{ serverId, method, params }` and nested `{ serverId, message: { jsonrpc, id, method, params } }`.
  async function handleMcpMessage(params = {}, turnCtx = {}) {
    const serverId = params?.serverId;
    if (serverId !== WOW_MCP_SERVER_NAME) {
      const err = new Error(`Unknown MCP serverId: ${String(serverId || '')}`);
      err.rpcCode = -32602;
      throw err;
    }
    if (params?.requestId !== undefined && typeof params?.method === 'string') {
      return handleModernMcpMessage(params, turnCtx);
    }
    if (params?.message && typeof params.message === 'object') {
      const inner = params.message;
      try {
        const result = await dispatchMcpMethod(inner.method, inner.params || {}, turnCtx, 'mcp/message');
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
    return dispatchMcpMethod(params?.method, params?.params || {}, turnCtx, 'mcp/message');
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
        try {
          // Between turns `binding.turnCtx` is null, so `tools/call` answers "No active turn".
          const result = await dispatchMcpMethod(msg.method, msg.params || {}, binding.turnCtx, 'http');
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
