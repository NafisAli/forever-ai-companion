// 3-tier compact structured text renderer, transactional Context Delta
// diff/rollback, companion-driven dual-band Handoff Summary Auto-Compaction,
// and shared hybrid ACP turn orchestration.
import { ACP_TOPICS_BUDGET, createForeverAlmanac } from './almanac.js';
import { PROACTIVE_TURN, buildAcpSystem, flattenPrompt, guideSection } from './prompt.js';
import { proactiveQuestion, proactiveTopicQuery } from './proactive.js';
import { extractMcpToolCall, isAllowedMcpTool, isWebLookupTool } from '../acp/rpc.js';
import { normalizeErrorCode } from '../downlink/progress.js';
import { WOW_MCP_ALLOWED_TOOLS } from './wow-mcp.js';

export const SOFT_CONTEXT_RATIO = 0.6;
export const SOFT_CONTEXT_CAP = 320_000;
export const HARD_CONTEXT_RATIO = 0.8;
export const HARD_CONTEXT_CAP = 400_000;
export const SOFT_TURN_BACKSTOP = 100;
export const SOFT_TURN_BACKSTOP_NO_USAGE = 50;

export const HANDOFF_SUMMARY_PROMPT = [
  'Our adventure log is getting long, so summarize this conversation as an in-world continuity digest so we can continue seamlessly.',
  'Include: (1) current player goals and plans, (2) key decisions, quests, gear/item comparisons, or routes already agreed on, (3) open threads or pending follow-ups, and (4) current location/character context if relevant.',
  'Keep it under 350 words in plain text. Never mention technical systems, prompts, tools, or summaries.',
  'If durable cross-chat player goals, farming plans, or playstyle preferences emerged or became obsolete, optionally append a trailing <memory-deltas>{"add":[{"scope":"character","category":"goal|farming|plan","text":"..."}],"update":[{"id":"m_...","text":"..."}],"retire":["m_..."]}</memory-deltas> block (account categories: preference, roster; max 160 chars per note; never live stats/gear).',
].join(' ');

const MEMORY_DELTAS_RE = /<memory-deltas>([\s\S]*?)<\/memory-deltas>/gi;
const UNCLOSED_MEMORY_DELTAS_RE = /<memory-deltas>[\s\S]*$/gi;

function cleanDeltaJson(rawBlock) {
  let body = String(rawBlock || '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
  if (fenced) body = fenced[1].trim();
  if (!body) return null;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const add = Array.isArray(parsed.add) ? parsed.add : [];
    const update = Array.isArray(parsed.update) ? parsed.update : [];
    const retire = Array.isArray(parsed.retire) ? parsed.retire : [];
    if (add.length === 0 && update.length === 0 && retire.length === 0) return null;
    return { add, update, retire };
  } catch {
    return null;
  }
}

export function parseHandoffOutput(rawText) {
  const input = String(rawText || '');
  let memoryDeltas = null;
  let summary = input.replace(MEMORY_DELTAS_RE, (_m, inner) => {
    const parsed = cleanDeltaJson(inner);
    if (parsed) {
      if (!memoryDeltas) {
        memoryDeltas = { add: [...parsed.add], update: [...parsed.update], retire: [...parsed.retire] };
      } else {
        memoryDeltas.add.push(...parsed.add);
        memoryDeltas.update.push(...parsed.update);
        memoryDeltas.retire.push(...parsed.retire);
      }
    }
    return '';
  });
  summary = summary.replace(UNCLOSED_MEMORY_DELTAS_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return { summary, memoryDeltas };
}

const TIER1_KEYS = [
  'character',
  'position',
  'target',
  'bags',
  'ammo',
  'gearStatus',
  'group',
  'buffs',
  'debuffs',
  'recentErrors',
  'recentDeaths',
  'screen',
  'linkedItems',
  'time',
];

const TIER2_KEYS = [
  'specialization',
  'stats',
  'professions',
  'skills',
  'lockouts',
  'currencies',
  'pet',
  'recentlyCompletedQuests',
  'gear',
  'quests',
  'inventory',
];

const ALL_SECTION_KEYS = [...TIER1_KEYS, ...TIER2_KEYS, 'manifest'];

let fallbackAlmanac = null;
function defaultAlmanac() {
  if (!fallbackAlmanac) fallbackAlmanac = createForeverAlmanac({ autoStart: false });
  return fallbackAlmanac;
}

function trunc(s, max = 140) {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!str) return '';
  return str.length > max ? `${str.slice(0, Math.max(1, max - 3))}...` : str;
}

function coarsenTime(val) {
  const s = String(val || '').trim();
  const m = /^(.*\b\d{1,2}):\d{2}$/.exec(s);
  return m ? `${m[1]}:00` : s;
}

function formatStatsMap(stats, maxKeys = 8) {
  if (!stats || typeof stats !== 'object') return '';
  const entries = Object.entries(stats).filter(([, v]) => v !== undefined && v !== null);
  if (!entries.length) return '';
  return entries.slice(0, maxKeys).map(([k, v]) => `${k}:${v}`).join(', ');
}

export function resolveCharKey(context, explicitCharKey) {
  if (explicitCharKey) return String(explicitCharKey);
  const name = context?.character?.name;
  if (!name) return null;
  // Forever has no realms: the surname tells characters apart (#48).
  const realm = context?.character?.realm || context?.character?.surname || 'Forever';
  return `${name}-${realm}`;
}

function countCachedOrLive(section, context, charKey, contextCache) {
  if (context && context[section] !== undefined) return { val: context[section], source: 'live' };
  const hit = charKey ? contextCache?.[charKey]?.[section]?.value : undefined;
  if (hit !== undefined) return { val: hit, source: 'cached' };
  return { val: undefined, source: 'missing' };
}

function formatCharacter(ch) {
  if (!ch || typeof ch !== 'object') return '';
  const race = ch.raceToken && ch.race && ch.raceToken !== ch.race ? `${ch.race} (${ch.raceToken})` : (ch.race || ch.raceToken || '?');
  const head = [
    `${ch.name || '?'} L${ch.level ?? '?'} ${race} ${ch.class || ch.classToken || '?'}`,
    ch.faction,
    ch.realm,
    ch.guild ? `<${ch.guild}>` : null,
  ].filter(Boolean).join(' · ');

  const parts = [head];
  if (ch.xp !== undefined || ch.xpMax !== undefined) {
    parts.push(`XP: ${ch.xp ?? '?'}/${ch.xpMax ?? '?'}${ch.xpPct !== undefined ? ` (${ch.xpPct}%)` : ''}`);
  }
  if (ch.restedXp !== undefined) {
    parts.push(`Rested: ${ch.restedXp} XP${ch.restedPctOfLevel !== undefined ? ` (${ch.restedPctOfLevel}% lvl)` : ''}`);
  }
  if (ch.healthPct !== undefined || ch.maxHealth !== undefined) {
    parts.push(`HP: ${ch.healthPct ?? '?'}%/${ch.maxHealth ?? '?'}`);
  }
  if (ch.powerType || ch.maxPower !== undefined) {
    parts.push(`${ch.powerType || 'Power'}: ${ch.powerPct ?? '?'}%/${ch.maxPower ?? '?'}`);
  }
  if (ch.money) parts.push(`Money: ${ch.money}`);
  if (ch.hearthstoneBind) {
    parts.push(`Hearth: ${ch.hearthstoneBind}${ch.hearthstoneCooldownMin ? ` (${ch.hearthstoneCooldownMin}m cd)` : ''}`);
  }
  const flags = ['inCombat', 'dead', 'newMail', 'pvpFlagged', 'hardcore'].filter((k) => ch[k]);
  if (flags.length) parts.push(`Flags: ${flags.join(',')}`);
  return parts.join(' | ');
}

function formatPosition(pos) {
  if (!pos || typeof pos !== 'object') return '';
  const loc = [pos.zone, pos.subzone, pos.continent].filter(Boolean).join(' - ');
  const coords = pos.x !== undefined && pos.y !== undefined ? `(${pos.x}, ${pos.y})` : '';
  const inst = pos.instanceName ? `Instance: ${pos.instanceName}${pos.difficulty ? ` [${pos.difficulty}]` : ''}` : '';
  const flags = ['resting', 'mounted', 'swimming', 'flying', 'indoors'].filter((k) => pos[k]);
  return [
    [loc, coords, pos.facing ? `facing ${pos.facing}` : null].filter(Boolean).join(' '),
    inst || null,
    pos.zonePvp ? `PvP:${pos.zonePvp}` : null,
    flags.length ? flags.join(',') : null,
  ].filter(Boolean).join(' | ');
}

function formatTarget(t) {
  if (!t || typeof t !== 'object') return '';
  const lvl = t.level === -1 ? 'skull' : t.level;
  const head = [
    t.name || '?',
    lvl !== undefined ? `L${lvl}` : null,
    t.classification && t.classification !== 'normal' ? t.classification : null,
    t.creatureType || null,
    t.family ? `family:${t.family}` : null,
    t.reaction || null,
    t.healthPct !== undefined ? `${t.healthPct}% HP` : null,
    t.npcId ? `npcId:${t.npcId}` : null,
    t.questRelated ? 'quest-related' : null,
  ].filter(Boolean).join(' · ');
  const tips = Array.isArray(t.tooltip) && t.tooltip.length ? ` | ${t.tooltip.map((l) => trunc(l, 80)).join('; ')}` : '';
  return `${head}${tips}`;
}

function formatCompactScreen(screen) {
  if (!screen || typeof screen !== 'object') return '';
  const lines = [];
  if (screen.questOffer) {
    const q = screen.questOffer;
    const rItems = [
      ...(q.rewards?.items || []).map((i) => i.itemId ? `#${i.itemId} ${i.name}` : i.name),
      ...(q.rewards?.choices || []).map((i) => `choice:${i.itemId ? `#${i.itemId} ` : ''}${i.name}`),
    ];
    lines.push(`questOffer (${q.npc || '?'}): ${q.title || '?'}${q.questId ? ` #${q.questId}` : ''}${q.objectives ? ` | ${trunc(q.objectives, 120)}` : ''}${q.rewards?.xp ? ` | ${q.rewards.xp}xp` : ''}${rItems.length ? ` | ${rItems.join(', ')}` : ''}`);
  }
  if (screen.questProgress) {
    const q = screen.questProgress;
    lines.push(`questProgress (${q.npc || '?'}): ${q.title || '?'} | completable:${Boolean(q.canComplete)}${q.requiredItems ? ` | req: ${q.requiredItems.map((r) => `${r.name} x${r.count || 1}`).join(', ')}` : ''}`);
  }
  if (screen.questReward) {
    const q = screen.questReward;
    const choices = (q.rewards?.choices || []).map((c) => `${c.itemId ? `#${c.itemId} ` : ''}${c.name}${c.itemLevel ? ` (ilvl ${c.itemLevel})` : ''}`).join(', ');
    lines.push(`questReward (${q.npc || '?'}): ${q.title || '?'}${choices ? ` | choices: ${choices}` : ''}`);
  }
  if (screen.questGreeting) {
    const q = screen.questGreeting;
    lines.push(`questGreeting (${q.npc || '?'}): avail=${(q.availableQuests || []).length}, active=${(q.activeQuests || []).length}`);
  }
  if (screen.gossip) {
    const g = screen.gossip;
    lines.push(`gossip (${g.npc || '?'}): opts=${(g.options || []).slice(0, 5).join(', ') || 'none'}; availQ=${(g.availableQuests || []).length}; activeQ=${(g.activeQuests || []).length}`);
  }
  if (screen.merchant) {
    const m = screen.merchant;
    const preview = (m.items || []).slice(0, 6).map((i) => `${i.name}${i.price ? ` (${i.price})` : ''}`).join(', ');
    lines.push(`merchant (${m.npc || '?'}): ${(m.items || []).length} items${preview ? ` [${preview}]` : ''}${m.canRepair ? ` | repair:${m.repairAllCost || 'yes'}` : ''}`);
  }
  if (screen.trainer) {
    const tr = screen.trainer;
    const svcs = Array.isArray(tr.services) ? tr.services : [];
    const avail = svcs.filter((s) => s.status === 'available').slice(0, 6).map((s) => `${s.name}${s.cost ? ` (${s.cost})` : ''}`).join(', ');
    lines.push(`${tr.beastTraining ? 'beastTraining' : 'trainer'} (${tr.npc || '?'}): ${svcs.length} services${avail ? ` [avail: ${avail}]` : ''}`);
  }
  if (screen.loot) {
    lines.push(`loot: ${screen.loot.map((i) => `${i.itemId ? `#${i.itemId} ` : ''}${i.name}${i.count > 1 ? ` x${i.count}` : ''}`).join(', ')}`);
  }
  if (screen.flightMap) {
    const f = screen.flightMap;
    lines.push(`flightMap (from ${f.from || '?'}): ${(f.destinations || []).length} destinations`);
  }
  if (screen.auction) {
    const a = screen.auction;
    lines.push(`auction: results=${(a.results || []).length}${a.search ? `, search=${a.search.name}` : ''}, mine=${(a.myAuctions || []).length}`);
  }
  return lines.join('\n');
}

function formatGearIndex(gear) {
  const map = {};
  if (!Array.isArray(gear)) return map;
  for (const item of gear) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.slot || item.name || Object.keys(map).length);
    const meta = [
      item.quality,
      item.itemLevel ? `ilvl ${item.itemLevel}` : null,
      item.durabilityPct !== undefined ? `dur ${item.durabilityPct}%` : null,
      item.enchanted ? 'ench' : null,
      item.weaponDamage ? `dmg ${item.weaponDamage}/${item.weaponSpeed || '?'}` : null,
      formatStatsMap(item.stats, 5),
    ].filter(Boolean).join(', ');
    map[key] = `${item.itemId ? `#${item.itemId} ` : ''}${item.name || '?'}${meta ? ` (${meta})` : ''}`;
  }
  return map;
}

function formatQuestsIndex(quests) {
  const map = {};
  if (!Array.isArray(quests)) return map;
  for (const q of quests) {
    if (!q || typeof q !== 'object') continue;
    const key = q.id ? `#${q.id}` : String(q.title || Object.keys(map).length);
    const flags = [
      q.level !== undefined ? `L${q.level}` : null,
      q.zone || null,
      q.tag || null,
      q.group ? `g${q.group}` : null,
      q.complete ? 'COMPLETE' : q.failed ? 'FAILED' : null,
    ].filter(Boolean).join(', ');
    const obj = Array.isArray(q.objectives) ? q.objectives.join('; ') : '';
    const loc = [
      q.where ? `where:${q.where.zone || ''}${q.where.mapId ? `#${q.where.mapId}` : ''} (${q.where.x},${q.where.y})` : null,
      q.waypoint ? `wp:${q.waypoint.zone || ''}${q.waypoint.mapId ? `#${q.waypoint.mapId}` : ''} (${q.waypoint.x},${q.waypoint.y})` : null,
      q.distanceYards !== undefined ? `${q.distanceYards}yd` : null,
      q.nextStep ? `next:${trunc(q.nextStep, 60)}` : null,
    ].filter(Boolean).join(' | ');
    const rw = [
      q.rewardXp ? `${q.rewardXp}xp` : null,
      q.rewardMoney || null,
      ...(q.rewardItems || []).map((i) => `${i.itemId ? `#${i.itemId} ` : ''}${i.name}`),
      ...(q.rewardChoices || []).map((i) => `choice:${i.itemId ? `#${i.itemId} ` : ''}${i.name}`),
    ].filter(Boolean).join(', ');
    map[key] = `${q.title || '?'} [${flags}]${obj ? `: ${obj}` : ''}${loc ? ` | ${loc}` : ''}${rw ? ` | rw: ${rw}` : ''}`;
  }
  return map;
}

function formatInventoryIndex(inventory) {
  const map = {};
  if (!Array.isArray(inventory)) return map;
  for (const it of inventory) {
    if (!it || typeof it !== 'object') continue;
    const baseKey = it.itemId ? `#${it.itemId}` : String(it.name || Object.keys(map).length);
    const key = Object.hasOwn(map, baseKey) ? `${baseKey}:${Object.keys(map).length}` : baseKey;
    const meta = [
      it.quality && it.quality !== 'common' ? it.quality : null,
      it.itemLevel ? `ilvl ${it.itemLevel}` : null,
      it.equipSlot || null,
      !it.equipSlot && it.type ? it.type : null,
    ].filter(Boolean).join(', ');
    map[key] = `${it.name || '?'} x${it.count ?? 1}${meta ? ` (${meta})` : ''}`;
  }
  return map;
}

function formatManifest({ context, charKey, contextCache, hasMcp }) {
  if (!hasMcp) return '';
  const bank = countCachedOrLive('bank', context, charKey, contextCache);
  const recipes = countCachedOrLive('knownRecipes', context, charKey, contextCache);
  const spells = countCachedOrLive('spells', context, charKey, contextCache);
  const offBar = countCachedOrLive('spellsNotOnBars', context, charKey, contextCache);
  const reps = countCachedOrLive('reputations', context, charKey, contextCache);
  const flights = countCachedOrLive('knownFlightPaths', context, charKey, contextCache);
  const prices = countCachedOrLive('auctionPrices', context, charKey, contextCache);
  const bt = countCachedOrLive('beastTraining', context, charKey, contextCache);
  const stable = countCachedOrLive('stable', context, charKey, contextCache);

  const bankCount = Array.isArray(bank.val) ? bank.val.length : Array.isArray(bank.val?.items) ? bank.val.items.length : null;
  const storageParts = [
    bankCount !== null ? `bank:${bankCount}(${bank.source})` : 'bank:unscanned',
    Array.isArray(prices.val) ? `prices:${prices.val.length}` : null,
  ].filter(Boolean).join(',');

  const recParts = Array.isArray(recipes.val) && recipes.val.length
    ? recipes.val.map((p) => `${p.profession}:${(p.recipes || []).length}`).join(',')
    : recipes.source === 'missing' ? 'unscanned' : '0';

  const abilParts = [
    Array.isArray(spells.val) ? `spells:${spells.val.length}tabs` : 'spells:unscanned',
    Array.isArray(offBar.val) && offBar.val.length ? `offBar:${offBar.val.length}` : null,
    bt.val ? 'beastTraining' : null,
    Array.isArray(stable.val) && stable.val.length ? `stable:${stable.val.length}` : null,
  ].filter(Boolean).join(',');

  const worldParts = [
    Array.isArray(reps.val) ? `reps:${reps.val.length}` : null,
    Array.isArray(flights.val) ? `flights:${flights.val.length}` : null,
    'full quests',
  ].filter(Boolean).join(',');

  // Identical on tips and manual turns: a tip's read-only Memory is refused per turn.
  const memTools = 'get_memories | save_memory | forget_memory';
  return `MCP tools (forever_ai_companion_wow): get_storage(${storageParts}) | get_recipes(${recParts}) | get_abilities(${abilParts}) | get_world_state(${worldParts}) | get_open_window(${context?.screen ? 'open' : 'none'}) | search_forever_guide | ${memTools}`;
}

// Renders Tier-1 + Tier-2 compact text and Tier-3 MCP manifest from raw context.
export function renderCompactContext(context = {}, {
  charKey = null,
  contextCache = null,
  hasMcp = true,
} = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const resolvedCharKey = resolveCharKey(ctx, charKey);
  const sections = {};
  const indexed = { gear: {}, quests: {}, inventory: {} };

  if (ctx.character) sections.character = formatCharacter(ctx.character);
  if (ctx.position) sections.position = formatPosition(ctx.position);
  if (ctx.target) sections.target = formatTarget(ctx.target);
  if (ctx.bags) {
    sections.bags = `${ctx.bags.freeSlots ?? '?'}/${ctx.bags.totalSlots ?? '?'} free${ctx.bags.containers?.length ? ` (${ctx.bags.containers.join(', ')})` : ''}`;
  }
  if (ctx.ammo) sections.ammo = `${ctx.ammo.name || '?'} x${ctx.ammo.equipped ?? '?'}`;
  if (ctx.emptySlots?.length || ctx.lowestDurabilityPct !== undefined) {
    sections.gearStatus = [
      ctx.emptySlots?.length ? `empty:[${ctx.emptySlots.join(',')}]` : null,
      ctx.lowestDurabilityPct !== undefined ? `lowestDur:${ctx.lowestDurabilityPct}%` : null,
    ].filter(Boolean).join(' | ');
  }
  if (ctx.group && (ctx.group.size > 1 || ctx.group.members?.length)) {
    const members = (ctx.group.members || []).map((m) => `L${m.level ?? '?'} ${m.class || '?'}${m.role && m.role !== 'NONE' ? `/${m.role}` : ''}${m.healthPct !== undefined ? `(${m.healthPct}%)` : ''}`).join(', ');
    sections.group = `size:${ctx.group.size}${ctx.group.raid ? ' raid' : ''}${members ? ` [${members}]` : ''}`;
  } else if (ctx.group?.size === 1) {
    sections.group = 'solo';
  }
  if (Array.isArray(ctx.buffs) && ctx.buffs.length) {
    sections.buffs = ctx.buffs.map((b) => `${b.name}${b.stacks > 1 ? ` x${b.stacks}` : ''}${b.minutesLeft !== undefined ? ` (${b.minutesLeft}m)` : ''}`).join(', ');
  }
  if (Array.isArray(ctx.debuffs) && ctx.debuffs.length) {
    sections.debuffs = ctx.debuffs.map((b) => `${b.name}${b.stacks > 1 ? ` x${b.stacks}` : ''}${b.minutesLeft !== undefined ? ` (${b.minutesLeft}m)` : ''}`).join(', ');
  }
  if (Array.isArray(ctx.recentErrors) && ctx.recentErrors.length) {
    sections.recentErrors = ctx.recentErrors.map((e) => `${trunc(e.text, 80)} (${e.minutesAgo ?? 0}m ago)`).join('; ');
  }
  if (Array.isArray(ctx.recentDeaths) && ctx.recentDeaths.length) {
    sections.recentDeaths = ctx.recentDeaths.map((d) => `L${d.level ?? '?'} ${d.zone || '?'}${d.subzone ? `-${d.subzone}` : ''}${d.target ? ` vs ${d.target}${d.targetLevel ? `(${d.targetLevel})` : ''}` : ''} (${d.minutesAgo ?? 0}m ago)`).join('; ');
  }
  if (ctx.screen) {
    const scr = formatCompactScreen(ctx.screen);
    if (scr) sections.screen = scr;
  }
  if (Array.isArray(ctx.linkedItems) && ctx.linkedItems.length) {
    sections.linkedItems = ctx.linkedItems.map((li) => {
      if (li.kind && li.kind !== 'item') return `[${li.kind}${li.id ? ` #${li.id}` : ''}: ${li.name}${li.description ? ` - ${trunc(li.description, 160)}` : ''}]`;
      const meta = [
        li.quality,
        li.itemLevel ? `ilvl ${li.itemLevel}` : null,
        li.slots?.length ? `slots:${li.slots.join('/')}` : null,
        li.weaponDamage ? `dmg ${li.weaponDamage}/${li.weaponSpeed || '?'}` : null,
        formatStatsMap(li.stats, 8),
        ...(li.effects || []),
      ].filter(Boolean).join('; ');
      return `${li.itemId ? `#${li.itemId} ` : ''}${li.name || '?'}${meta ? ` (${meta})` : ''}`;
    }).join('\n');
  }
  if (ctx.localTime || ctx.serverTime) {
    const tParts = [
      ctx.localTime ? `local ${coarsenTime(ctx.localTime)}` : null,
      ctx.serverTime ? `server ${coarsenTime(ctx.serverTime)}` : null,
    ].filter(Boolean);
    if (tParts.length) sections.time = tParts.join(' | ');
  }

  // Tier 2
  if (ctx.specialization) {
    const sp = ctx.specialization;
    const trees = Array.isArray(sp.talents?.trees)
      ? sp.talents.trees.map((t) => `${t.name} ${t.points ?? 0}${Array.isArray(t.talents) && t.talents.length ? ` (${t.talents.join(', ')})` : ''}`).join(' / ')
      : Array.isArray(sp.talents?.chosen) ? sp.talents.chosen.slice(0, 20).join(', ') : '';
    sections.specialization = [
      sp.spec || null,
      sp.role || null,
      trees || null,
      sp.talents?.unspentPoints ? `unspent:${sp.talents.unspentPoints}` : null,
    ].filter(Boolean).join(' | ');
  }
  if (ctx.stats) {
    const st = ctx.stats;
    const base = [
      st.itemLevel !== undefined ? `ilvl:${st.itemLevel}` : null,
      st.strength !== undefined ? `STR:${st.strength}` : null,
      st.agility !== undefined ? `AGI:${st.agility}` : null,
      st.stamina !== undefined ? `STA:${st.stamina}` : null,
      st.intellect !== undefined ? `INT:${st.intellect}` : null,
      st.spirit !== undefined ? `SPI:${st.spirit}` : null,
      st.armor !== undefined ? `Armor:${st.armor}` : null,
      st.attackPower !== undefined ? `AP:${st.attackPower}` : null,
      st.rangedAttackPower !== undefined ? `rAP:${st.rangedAttackPower}` : null,
      st.meleeDamage ? `Dmg:${st.meleeDamage}/${st.meleeSpeed || '?'}` : null,
      st.rangedDamage ? `rDmg:${st.rangedDamage}/${st.rangedSpeed || '?'}` : null,
      st.critPct !== undefined ? `Crit:${st.critPct}%` : null,
      st.rangedCritPct !== undefined ? `rCrit:${st.rangedCritPct}%` : null,
      st.spellCritPct !== undefined ? `sCrit:${st.spellCritPct}%` : null,
      st.hitPct !== undefined ? `Hit:${st.hitPct}%` : null,
      st.spellPower !== undefined ? `SP:${st.spellPower}` : null,
      st.healingPower !== undefined ? `Heal:${st.healingPower}` : null,
      st.hastePct !== undefined ? `Haste:${st.hastePct}%` : null,
      st.dodgePct !== undefined ? `Dodge:${st.dodgePct}%` : null,
    ].filter(Boolean).join(', ');
    if (base) sections.stats = base;
  }
  if (Array.isArray(ctx.professions) && ctx.professions.length) {
    sections.professions = ctx.professions.map((p) => `${p.name} ${p.rank ?? '?'}/${p.max ?? '?'}`).join(', ');
  }
  if (Array.isArray(ctx.skills) && ctx.skills.length) {
    sections.skills = ctx.skills.map((s) => `${s.name} ${s.rank ?? '?'}/${s.max ?? '?'}`).join(', ');
  }
  if (Array.isArray(ctx.lockouts) && ctx.lockouts.length) {
    sections.lockouts = ctx.lockouts.map((l) => `${l.name}${l.players ? ` (${l.players}p${l.difficulty ? ` ${l.difficulty}` : ''})` : ''}${l.resetHours ? ` ${l.resetHours}h` : ''}`).join(', ');
  }
  if (Array.isArray(ctx.currencies) && ctx.currencies.length) {
    sections.currencies = ctx.currencies.map((c) => `${c.name}: ${c.quantity}${c.max ? `/${c.max}` : ''}`).join(', ');
  }
  if (ctx.pet) {
    const p = ctx.pet;
    sections.pet = [
      `${p.name || '?'} L${p.level ?? '?'} ${p.family || ''}`.trim(),
      p.healthPct !== undefined ? `HP:${p.healthPct}%` : null,
      p.happiness ? `${p.happiness}${p.damagePct ? ` (${p.damagePct}% dmg)` : ''}` : null,
      p.loyalty || null,
      p.mode || null,
      p.trainingPoints ? `TP:${p.trainingPoints.available}/${p.trainingPoints.spent}` : null,
      Array.isArray(p.abilities) && p.abilities.length ? p.abilities.join(', ') : null,
    ].filter(Boolean).join(' | ');
  }
  if (Array.isArray(ctx.recentlyCompletedQuests) && ctx.recentlyCompletedQuests.length) {
    sections.recentlyCompletedQuests = ctx.recentlyCompletedQuests.slice(0, 12).map((q) => (typeof q === 'string' ? q : `${q.id ? `#${q.id} ` : ''}${q.title || q.name || ''}`)).join(', ');
  }

  indexed.gear = formatGearIndex(ctx.gear);
  if (Object.keys(indexed.gear).length) {
    sections.gear = Object.entries(indexed.gear).map(([k, v]) => `${k}: ${v}`).join('\n');
  }
  indexed.quests = formatQuestsIndex(ctx.quests);
  if (Object.keys(indexed.quests).length) {
    sections.quests = Object.entries(indexed.quests).map(([k, v]) => `${k} ${v}`).join('\n');
  }
  indexed.inventory = formatInventoryIndex(ctx.inventory);
  if (Object.keys(indexed.inventory).length) {
    sections.inventory = Object.entries(indexed.inventory).map(([k, v]) => `${k}: ${v}`).join('\n');
  }

  const manifest = formatManifest({ context: ctx, charKey: resolvedCharKey, contextCache, hasMcp });
  if (manifest) sections.manifest = manifest;

  const lines = [];
  for (const k of ALL_SECTION_KEYS) {
    if (!sections[k]) continue;
    const v = sections[k];
    lines.push(v.includes('\n') ? `${k}:\n${v}` : `${k}: ${v}`);
  }
  const text = lines.length ? `Character state:\n${lines.join('\n')}` : 'Character state: (none)';
  return { charKey: resolvedCharKey, sections, indexed, text };
}

function diffIndexedMap(key, prevMap = {}, nextMap = {}, fullSectionText) {
  const diffLines = [];
  for (const k of Object.keys(nextMap)) {
    if (!Object.hasOwn(prevMap, k)) {
      diffLines.push(`+ ${k}: ${nextMap[k]}`);
    } else if (prevMap[k] !== nextMap[k]) {
      diffLines.push(`~ ${k}: ${nextMap[k]}`);
    }
  }
  for (const k of Object.keys(prevMap)) {
    if (!Object.hasOwn(nextMap, k)) {
      diffLines.push(`- ${k}: ${prevMap[k]}`);
    }
  }
  if (!diffLines.length) return null;
  const diffBlock = `${key} delta:\n${diffLines.join('\n')}`;
  const fullBlock = `${key}:\n${fullSectionText}`;
  return diffBlock.length < fullBlock.length ? diffBlock : fullBlock;
}

// Builds baseline or transactional Context Delta relative to `prevSnapshot`.
// Mutates nothing; caller stores `result.snapshot` in AcpEngine `workingState`.
export function buildContextTurn({
  prevSnapshot = null,
  context = {},
  charKey = null,
  contextCache = null,
  hasMcp = true,
} = {}) {
  const next = renderCompactContext(context, { charKey, contextCache, hasMcp });

  if (!prevSnapshot) {
    return {
      mode: 'baseline',
      text: next.text,
      changedSections: Object.keys(next.sections),
      snapshot: next,
    };
  }

  if (prevSnapshot.charKey && next.charKey && prevSnapshot.charKey !== next.charKey) {
    return {
      mode: 'alt_reset',
      text: `[Character switched: ${prevSnapshot.charKey} -> ${next.charKey}; fresh baseline below]\n${next.text}`,
      changedSections: Object.keys(next.sections),
      snapshot: next,
    };
  }

  const changedSections = [];
  const deltaBlocks = [];
  const prevSecs = prevSnapshot.sections || {};
  const nextSecs = next.sections || {};

  for (const k of ALL_SECTION_KEYS) {
    const prevVal = prevSecs[k];
    const nextVal = nextSecs[k];
    if (prevVal === nextVal) continue;
    changedSections.push(k);
    if (!nextVal) {
      deltaBlocks.push(`${k}: (cleared)`);
      continue;
    }
    if ((k === 'gear' || k === 'quests' || k === 'inventory') && prevVal) {
      const rendered = diffIndexedMap(k, prevSnapshot.indexed?.[k], next.indexed?.[k], nextVal);
      if (rendered) deltaBlocks.push(rendered);
      continue;
    }
    deltaBlocks.push(nextVal.includes('\n') ? `${k}:\n${nextVal}` : `${k}: ${nextVal}`);
  }

  const text = deltaBlocks.length
    ? `Context delta:\n${deltaBlocks.join('\n')}`
    : '[Character state unchanged since last turn.]';

  return {
    mode: 'delta',
    text,
    changedSections,
    snapshot: next,
  };
}

// --- Companion-driven dual-band Auto-Compaction -----------------------------

export function isContextOverflowError(error) {
  const msg = typeof error === 'string' ? error : String(error?.message || '');
  if (/QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|weekly.*limit|spend[- ]?cap|rate limit|\b429\b/i.test(msg)) {
    return false;
  }
  return /context\s*(?:length|limit|window|overflow|full)|prompt\s+is\s+too\s+long|maximum\s+context|too\s+many\s+tokens|input\s+(?:is\s+)?too\s+long|exceed(?:s|ed)\s+(?:the\s+)?(?:context|token)\s+limit/i.test(msg);
}

export function evaluateCompaction({
  contextUsage = null,
  turnCount = 0,
  config = {},
} = {}) {
  const softRatio = config.softRatio ?? SOFT_CONTEXT_RATIO;
  const softCap = config.softCap ?? SOFT_CONTEXT_CAP;
  const hardRatio = config.hardRatio ?? HARD_CONTEXT_RATIO;
  const hardCap = config.hardCap ?? HARD_CONTEXT_CAP;
  const turnBackstop = config.turnBackstop ?? SOFT_TURN_BACKSTOP;
  const turnBackstopNoUsage = config.turnBackstopNoUsage ?? SOFT_TURN_BACKSTOP_NO_USAGE;

  const hasUsage = Boolean(
    contextUsage
    && typeof contextUsage.used === 'number' && Number.isFinite(contextUsage.used)
    && typeof contextUsage.size === 'number' && Number.isFinite(contextUsage.size) && contextUsage.size > 0,
  );
  const used = hasUsage ? Math.round(contextUsage.used) : null;
  const size = hasUsage ? Math.round(contextUsage.size) : null;
  const softLimit = hasUsage ? Math.min(Math.floor(size * softRatio), softCap) : null;
  const hardLimit = hasUsage ? Math.min(Math.floor(size * hardRatio), hardCap) : null;
  const turnLimit = hasUsage ? turnBackstop : turnBackstopNoUsage;

  if (hasUsage && used >= hardLimit) {
    return { band: 'hard', reason: 'tokens', used, size, softLimit, hardLimit, turnCount, turnLimit };
  }
  if (hasUsage && used >= softLimit) {
    return { band: 'soft', reason: 'tokens', used, size, softLimit, hardLimit, turnCount, turnLimit };
  }
  if (turnCount >= turnLimit) {
    return { band: 'soft', reason: 'turns', used, size, softLimit, hardLimit, turnCount, turnLimit };
  }
  return { band: 'none', reason: null, used, size, softLimit, hardLimit, turnCount, turnLimit };
}

export function buildHistoryFallbackSummary(history = [], maxChars = 1500) {
  const turns = Array.isArray(history) ? history.filter((t) => t && t.q && t.a) : [];
  if (!turns.length) return 'Continuing ongoing conversation with the adventurer.';
  const recent = turns.slice(-6);
  const lines = ['Continuing recent topics from this conversation:'];
  let used = lines[0].length;
  for (const t of recent) {
    const line = `- Player asked: "${trunc(t.q, 110)}" -> Companion advised: "${trunc(t.a, 140)}"`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export function createCompactionCoordinator({
  engine,
  memory = null,
  onCompactionSummary = null,
  usageLedger = null,
  onUsageRecord = null,
  log = () => {},
  defaultBackgroundDelayMs = 250,
} = {}) {
  const scheduled = new Map(); // chatKey -> { timer, preempted, provider, chatId }
  const inFlight = new Map();  // chatKey -> { preempted, promise, provider, chatId }
  const chatKeyFor = (provider, chatId) => `${String(provider || 'generic')}::${String(chatId)}`;

  function emitUsage(rec, perCallLedger = null, perCallHook = null) {
    try {
      const fn = perCallHook || onUsageRecord;
      if (typeof fn === 'function') fn(rec);
      else (perCallLedger || usageLedger)?.record?.(rec);
    } catch { /* fail-open telemetry */ }
  }

  async function invokeHook(hook, payload) {
    const fn = hook || onCompactionSummary;
    if (typeof fn !== 'function') return;
    try {
      await fn(payload);
    } catch (e) {
      log(`onCompactionSummary hook failed: ${e.message}`);
    }
  }

  async function harvestAndNotify({ hook, perCallMemory = null, chatId, charKey, summary, memoryDeltas, provider }) {
    const activeMem = perCallMemory || memory;
    let memoryHarvest = null;
    let memoryApplied = false;
    if (memoryDeltas && activeMem && typeof activeMem.applyCompactionDeltas === 'function') {
      try {
        memoryHarvest = activeMem.applyCompactionDeltas(memoryDeltas, { charKey });
        memoryApplied = true;
      } catch (e) {
        log(`Companion memory compaction harvest failed: ${e.message}`);
      }
    }
    await invokeHook(hook, {
      chatId,
      charKey,
      summary,
      memoryDeltas: memoryDeltas || null,
      ...(memoryHarvest ? { memoryHarvest } : {}),
      memoryApplied,
      provider,
    });
  }

  async function generateHandoffSummary({
    provider,
    chatId,
    charKey = null,
    enginePromptOpts,
    history,
    allowEmergencyCompact,
    isBackground = false,
    meta = {},
    perCallLedger = null,
    perCallUsageHook = null,
  }) {
    const safeOpts = {
      ...enginePromptOpts,
      sessionKey: chatId,
      internal: true,
      webSearch: false,
      allowTool: null,
      allowedMcpTools: null,
      buildPrompt: null,
      validateResult: null,
    };

    const runCompactionPrompt = async (promptText, compactionStage) => {
      const startedAt = Date.now();
      const baseProvider = {
        id: provider,
        preset: meta.preset || provider,
        requestedModel: meta.requestedModel || enginePromptOpts?.model || null,
        effort: meta.effort || enginePromptOpts?.effort || null,
        webSearchEnabled: false,
      };
      const extras = {
        compactionStage,
        ...(meta.triggerBand ? { compactionBand: meta.triggerBand } : {}),
        ...(meta.triggerReason ? { triggerReason: meta.triggerReason } : {}),
        background: Boolean(isBackground),
      };
      try {
        const res = await engine.prompt({ ...safeOpts, prompt: promptText });
        emitUsage({
          kind: 'compaction',
          outcome: 'ok',
          attempt: 1,
          turnId: meta.turnId || null,
          chatId,
          sessionId: res?.sessionId || null,
          charKey,
          provider: {
            ...baseProvider,
            resolvedModel: res?.model || null,
            effort: res?.effort ?? baseProvider.effort,
            protocolGen: res?.protocolGen || null,
          },
          usage: res?.usage || null,
          contextUsage: res?.contextUsage || null,
          rawUsage: res?.rawUsage ?? null,
          timing: { durationMs: Math.max(0, Date.now() - startedAt) },
          replyChars: String(res?.text || '').length,
          errCode: null,
          proactiveKind: null,
          session: {
            isNew: Boolean(res?.isNewSession),
            reused: Boolean(res?.reusedSession),
            resumed: Boolean(res?.resumedSession),
            turnIndex: res?.turnCount ?? null,
            compactionSource: null,
          },
          context: null,
          tools: res?.toolTelemetry || null,
          extras,
        }, perCallLedger, perCallUsageHook);
        return res;
      } catch (e) {
        const ut = e?.usageTelemetry || null;
        const outcome = e?.code === 'ACP_CANCELLED'
          ? 'cancelled'
          : (e?.code === 'ACP_TIMEOUT' ? 'timeout' : 'error');
        const errCode = outcome === 'cancelled'
          ? 'cancelled'
          : (normalizeErrorCode(e).errCode || null);
        emitUsage({
          kind: 'compaction',
          outcome,
          attempt: 1,
          turnId: meta.turnId || null,
          chatId,
          sessionId: ut?.sessionId || null,
          charKey,
          provider: {
            ...baseProvider,
            resolvedModel: ut?.resolvedModel || null,
            effort: ut?.effort ?? baseProvider.effort,
            protocolGen: ut?.protocolGen || null,
          },
          usage: ut?.usage || null,
          contextUsage: ut?.contextUsage || null,
          rawUsage: ut?.rawUsage ?? null,
          timing: { durationMs: Math.max(0, Date.now() - startedAt) },
          replyChars: ut?.replyChars ?? 0,
          errCode,
          proactiveKind: null,
          session: ut ? {
            isNew: Boolean(ut.isNewSession),
            reused: Boolean(ut.reusedSession),
            resumed: Boolean(ut.resumedSession),
            turnIndex: ut.turnIndex ?? null,
            compactionSource: null,
          } : null,
          context: null,
          tools: ut?.tools || null,
          extras,
        }, perCallLedger, perCallUsageHook);
        throw e;
      }
    };

    try {
      const res = await runCompactionPrompt(HANDOFF_SUMMARY_PROMPT, 'handoff');
      if (String(res?.text || '').trim()) {
        const parsed = parseHandoffOutput(res.text);
        if (parsed.summary) {
          return { summary: parsed.summary, memoryDeltas: parsed.memoryDeltas, source: 'handoff' };
        }
        return {
          summary: buildHistoryFallbackSummary(history),
          memoryDeltas: parsed.memoryDeltas,
          source: parsed.memoryDeltas ? 'handoff' : 'history_fallback',
        };
      }
    } catch (e) {
      if (e?.code === 'ACP_CANCELLED') throw e;
      if (!allowEmergencyCompact) {
        return { summary: buildHistoryFallbackSummary(history), memoryDeltas: null, source: 'history_fallback' };
      }
    }

    if (allowEmergencyCompact) {
      try {
        const rescue = await runCompactionPrompt('/compact', 'compact_rescue');
        try {
          const retry = await runCompactionPrompt(HANDOFF_SUMMARY_PROMPT, 'compact_retry');
          if (String(retry?.text || '').trim()) {
            const parsed = parseHandoffOutput(retry.text);
            return {
              summary: parsed.summary || buildHistoryFallbackSummary(history),
              memoryDeltas: parsed.memoryDeltas,
              source: 'compact_rescue',
            };
          }
        } catch (retryErr) {
          if (retryErr?.code === 'ACP_CANCELLED') throw retryErr;
        }
        if (String(rescue?.text || '').trim()) {
          return { summary: rescue.text.trim(), memoryDeltas: null, source: 'compact_rescue' };
        }
      } catch (compactErr) {
        if (compactErr?.code === 'ACP_CANCELLED') throw compactErr;
      }
    }

    return { summary: buildHistoryFallbackSummary(history), memoryDeltas: null, source: 'history_fallback' };
  }

  async function runInlineCompaction({
    provider,
    chatId,
    charKey = null,
    enginePromptOpts,
    history = [],
    memory: perCallMemory = null,
    onUpdate = null,
    onCompactionSummary: perCallHook = null,
    turnId = null,
    preset = null,
    requestedModel = null,
    effort = null,
    triggerBand = 'hard',
    triggerReason = null,
    usageLedger: perCallLedger = null,
    onUsageRecord: perCallUsageHook = null,
  }) {
    if (!chatId) return null;
    await preemptBackground({ provider, chatId });

    const key = chatKeyFor(provider, chatId);
    const prev = inFlight.get(key);
    if (prev) return prev.promise;

    const sessInfo = engine.getSessionInfo?.(provider, chatId) || null;
    const sessionId = sessInfo?.sessionId || null;

    const promise = (async () => {
      onUpdate?.({ type: 'compaction_update', sessionId, status: 'in_progress' });
      const { summary, memoryDeltas, source } = await generateHandoffSummary({
        provider,
        chatId,
        charKey,
        enginePromptOpts,
        history,
        allowEmergencyCompact: true,
        isBackground: false,
        meta: { turnId, preset, requestedModel, effort, triggerBand, triggerReason },
        perCallLedger,
        perCallUsageHook,
      });
      engine.setPendingHandoff?.(provider, chatId, {
        summary,
        charKey,
        source,
        createdAt: Date.now(),
      });
      onUpdate?.({ type: 'compaction_update', sessionId, status: 'completed', summary });
      await harvestAndNotify({
        hook: perCallHook,
        perCallMemory,
        chatId,
        charKey,
        summary,
        memoryDeltas,
        provider,
      });
      return { summary, memoryDeltas, source };
    })().finally(() => {
      const cur = inFlight.get(key);
      if (cur?.promise === promise) inFlight.delete(key);
    });

    inFlight.set(key, { isBackground: false, preempted: false, promise, provider, chatId });
    return promise;
  }

  function scheduleBackgroundCompaction({
    provider,
    chatId,
    charKey = null,
    enginePromptOpts,
    history = [],
    memory: perCallMemory = null,
    onCompactionSummary: perCallHook = null,
    delayMs = defaultBackgroundDelayMs,
    turnId = null,
    preset = null,
    requestedModel = null,
    effort = null,
    triggerBand = 'soft',
    triggerReason = null,
    usageLedger: perCallLedger = null,
    onUsageRecord: perCallUsageHook = null,
  }) {
    if (!chatId) return false;
    const key = chatKeyFor(provider, chatId);
    if (scheduled.has(key) || inFlight.has(key)) return false;

    const entry = { timer: null, preempted: false, provider, chatId };
    entry.timer = setTimeout(() => {
      if (scheduled.get(key) === entry) scheduled.delete(key);
      if (entry.preempted) return;

      const flight = { isBackground: true, preempted: false, provider, chatId, promise: null };
      flight.promise = (async () => {
        try {
          const { summary, memoryDeltas, source } = await generateHandoffSummary({
            provider,
            chatId,
            charKey,
            enginePromptOpts,
            history,
            allowEmergencyCompact: false,
            isBackground: true,
            meta: { turnId, preset, requestedModel, effort, triggerBand, triggerReason },
            perCallLedger,
            perCallUsageHook,
          });
          if (flight.preempted || entry.preempted) return;
          engine.setPendingHandoff?.(provider, chatId, {
            summary,
            charKey,
            source,
            createdAt: Date.now(),
          });
          await harvestAndNotify({
            hook: perCallHook,
            perCallMemory,
            chatId,
            charKey,
            summary,
            memoryDeltas,
            provider,
          });
        } catch (e) {
          if (e?.code !== 'ACP_CANCELLED') {
            log(`Background auto-compaction skipped (${provider}/${chatId}): ${e.message}`);
          }
        }
      })().finally(() => {
        if (inFlight.get(key) === flight) inFlight.delete(key);
      });

      inFlight.set(key, flight);
    }, Math.max(0, Number(delayMs) || 0));

    entry.timer.unref?.();
    scheduled.set(key, entry);
    return true;
  }

  async function preemptBackground({ provider, chatId = null } = {}) {
    let preemptedAny = false;
    for (const [k, s] of scheduled.entries()) {
      if (provider && s.provider !== provider) continue;
      if (chatId && s.chatId !== chatId) continue;
      s.preempted = true;
      clearTimeout(s.timer);
      scheduled.delete(k);
      preemptedAny = true;
    }

    const waits = [];
    for (const f of inFlight.values()) {
      if (!f.isBackground) continue;
      if (provider && f.provider !== provider) continue;
      if (chatId && f.chatId !== chatId) continue;
      f.preempted = true;
      preemptedAny = true;
      waits.push(f.promise.catch(() => {}));
    }

    // Cancel any active internal background compaction turn on this provider/session.
    const res = await engine.cancelActiveTurn?.({
      provider: provider || null,
      sessionKey: chatId || null,
      internalOnly: true,
    });
    if (res?.cancelled) preemptedAny = true;
    if (!res?.cancelled && provider && chatId) {
      // Also preempt any other chat's background compaction occupying this provider's shared subprocess.
      for (const f of inFlight.values()) {
        if (f.isBackground && f.provider === provider && !f.preempted) {
          f.preempted = true;
          preemptedAny = true;
          waits.push(f.promise.catch(() => {}));
        }
      }
      const sharedRes = await engine.cancelActiveTurn?.({
        provider,
        sessionKey: null,
        internalOnly: true,
      });
      if (sharedRes?.cancelled) preemptedAny = true;
    }
    if (waits.length) await Promise.all(waits);
    return { preempted: preemptedAny };
  }

  function cancelAll() {
    for (const s of scheduled.values()) {
      s.preempted = true;
      clearTimeout(s.timer);
    }
    scheduled.clear();
    for (const f of inFlight.values()) {
      f.preempted = true;
    }
  }

  return {
    scheduleBackgroundCompaction,
    runInlineCompaction,
    preemptBackground,
    cancelAll,
    recordUsage: (rec) => emitUsage(rec),
  };
}

function dedupeMcpServers(list) {
  const out = [];
  const seen = new Set();
  for (const s of list || []) {
    if (!s || typeof s !== 'object') continue;
    const key = `${s.type || ''}:${s.name || ''}:${s.serverId || s.url || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

// Shared hybrid ACP turn orchestrator for Antigravity & Claude ACP.
// Coordinates background preemption, inline hard-band / overflow compaction,
// anchored prefix, ForeverAlmanac user-side freshness + deduped ~6 KB topics,
// 3-tier compact context + transactional deltas, dual MCP transport, and
// post-Downlink soft-band background compaction (`afterDelivery`).
export async function runHybridAcpTurn({
  engine,
  compactor = null,
  wowMcp = null,
  almanac = null,
  memory = null,
  provider,
  cfg,
  messages,
  req = {},
  opts = {},
  transport = 'http', // 'http' (Antigravity) | 'acp' (Claude ACP)
  providerNote = '',
  buildBaseEngineOpts,
  formatAnswer,
  shouldRetryOverflow = true,
}) {
  const alm = almanac || defaultAlmanac();
  const mem = memory || opts.memory || null;
  const sessionKey = req?.chat?.id ? String(req.chat.id) : null;
  const charKey = resolveCharKey(req.context, req.charKey);
  const isProactive = req?.proactive !== undefined;
  // One persistent session per chat (contract §6): the anchored prefix and the
  // session parameters follow `cfg.webSearch` only, so a Field Notes tip and a
  // manual follow-up in the same chat never recreate the session. An automated
  // turn refuses the provider's web tools per turn instead (`turnWebSearch`
  // feeds the permission layer; `allowedMcpTools` / `allowTool` below).
  const sessionWebSearch = cfg.webSearch !== false;
  const turnWebSearch = sessionWebSearch && !isProactive;
  const nowVal = opts.now instanceof Date ? opts.now : new Date();
  // A structured tip may arrive with a blank question (the watcher normally
  // fills it, `withProactiveQuestion`): synthesize it rather than ask nothing.
  const lastQuestion = String(
    (isProactive && !String(req?.question ?? '').trim() ? proactiveQuestion(req.proactive) : '')
    || req?.question
    || [...(messages || [])].reverse().find((m) => m?.role === 'user')?.content
    || '',
  );
  // What the Forever Almanac is searched with: a tip's kind keywords plus its
  // zone / instance / profession, not the synthesized prose.
  const topicQuery = (isProactive && proactiveTopicQuery(req.proactive)) || lastQuestion;

  if (compactor && sessionKey) {
    await compactor.preemptBackground({ provider, chatId: sessionKey });
  }

  const uk = alm.getUserKnowledgeInline();
  const baseGuide = alm.getBaseGuide();
  const anchoredPrefix = buildAcpSystem(uk.inline, req?.assistant || 'fizzi', {
    canSearch: sessionWebSearch,
    guide: baseGuide,
    client: req?.context?.client || null,
    lang: req?.lang || null,
    hasMcp: Boolean(wowMcp),
    knowledgeOverflow: uk.truncated,
    providerNote,
  });

  const baseEngineOpts = buildBaseEngineOpts({ anchoredPrefix, webSearch: sessionWebSearch, sessionKey });
  const compactionMeta = {
    turnId: req?.id || null,
    preset: cfg?.preset || provider,
    requestedModel: baseEngineOpts.model || null,
    effort: baseEngineOpts.effort || null,
    usageLedger: opts?.usageLedger || null,
    onUsageRecord: opts?.onUsageRecord || null,
  };

  // Pre-turn Hard Band Auto-Compaction check (strictly Chat-scoped).
  if (compactor && sessionKey && !engine.getPendingHandoff?.(provider, sessionKey)) {
    const sessInfo = engine.getSessionInfo?.(provider, sessionKey);
    if (sessInfo) {
      const preEval = evaluateCompaction({
        contextUsage: sessInfo.contextUsage,
        turnCount: sessInfo.turnCount || 0,
        config: opts.compactionConfig,
      });
      if (preEval.band === 'hard') {
        await compactor.runInlineCompaction({
          provider,
          chatId: sessionKey,
          charKey,
          enginePromptOpts: baseEngineOpts,
          history: req?.history || [],
          memory: mem,
          onUpdate: opts?.onUpdate || null,
          onCompactionSummary: opts?.onCompactionSummary || null,
          ...compactionMeta,
          triggerBand: 'hard',
          triggerReason: preEval.reason || 'tokens',
        });
      }
    }
  }

  const extraAllowedMcp = Array.isArray(opts.allowedMcpTools) ? opts.allowedMcpTools : [];
  const baseAllowedMcp = wowMcp
    ? [...new Set([...WOW_MCP_ALLOWED_TOOLS, ...extraAllowedMcp])]
    : (opts.allowedMcpTools || null);
  // Automated turns (Field Notes tips) are read-only and offline, per turn:
  // Companion Memory writes and the provider's web search / fetch tools are
  // refused by the permission layer, whichever way the provider names them
  // (WebSearch/WebFetch for Claude, search_web/read_url_content for Antigravity).
  const isMemoryWriteCall = (toolCall) => {
    const extracted = extractMcpToolCall(toolCall);
    const rawName = String(toolCall?.name || toolCall?.toolName || '').trim().toLowerCase();
    const re = /(?:^|__|[:_/])(?:save_memory|forget_memory)$/;
    return re.test(rawName) || re.test(extracted.toolName || '') || re.test(extracted.fullName || '');
  };
  const refusedOnTip = (toolCall) => isMemoryWriteCall(toolCall) || isWebLookupTool(toolCall);
  const allowedMcpTools = isProactive && baseAllowedMcp
    ? (toolCall) => !isMemoryWriteCall(toolCall) && isAllowedMcpTool(toolCall, baseAllowedMcp)
    : baseAllowedMcp;
  // A caller-supplied `allowTool` overrides the web / MCP rules entirely, so
  // an automated turn narrows it too.
  const allowTool = isProactive && typeof opts?.allowTool === 'function'
    ? (toolCall) => !refusedOnTip(toolCall) && Boolean(opts.allowTool(toolCall))
    : (opts?.allowTool || null);

  // This turn's Turn Tool Policy (#51), the same values the permission layer
  // gets. The WoW MCP server checks it at `tools/call`: on `mcp/message`
  // (Claude) the engine supplies the active turn's own policy in `extra`, on
  // HTTP `/mcp` (Antigravity) the binding carries this one.
  const turnToolPolicy = { allowWeb: turnWebSearch, allowTool, allowedMcpTools };

  const createMcpStats = () => ({ totalCalls: 0, byName: Object.create(null), denialCount: 0 });
  let currentMcpStats = createMcpStats();
  let lastContextTelemetry = null;
  let attempt = 1;
  let attemptStarted = Date.now();
  const recordMcpTelemetry = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'denial') {
      currentMcpStats.denialCount += 1;
    } else if (ev.type === 'call') {
      currentMcpStats.totalCalls += 1;
      const name = String(ev.name || 'mcp_tool');
      if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype') {
        currentMcpStats.byName[name] = (currentMcpStats.byName[name] || 0) + 1;
      }
    }
  };

  let activeWorkingState = null;
  const makeMcpTurnCtx = (sessionId = null, extra = {}) => ({
    ...extra,
    toolPolicy: extra && 'toolPolicy' in extra ? extra.toolPolicy : turnToolPolicy,
    charKey,
    context: req.context,
    same: req.same || null,
    contextCache: opts.contextCache || null,
    almanac: alm,
    memory: mem,
    proactive: isProactive,
    client: req.context?.client || null,
    onUpdate: opts?.onUpdate || null,
    onToolTelemetry: recordMcpTelemetry,
    onMemoryMutated: (rev) => {
      if (activeWorkingState && typeof rev === 'number') {
        activeWorkingState.lastMemoryRev = rev;
      }
    },
    sessionId,
    now: nowVal,
  });

  let httpBinding = null;
  if (wowMcp && transport === 'http') {
    httpBinding = wowMcp.getOrCreateHttpBinding
      ? await wowMcp.getOrCreateHttpBinding(sessionKey)
      : await wowMcp.createHttpBinding(sessionKey);
    httpBinding.setTurn(makeMcpTurnCtx(null));
  }

  const buildMcpList = (capabilities) => {
    const list = [...(opts.mcpServers || [])];
    if (wowMcp) {
      if (transport === 'http' && httpBinding && capabilities?.supportsHttpMcp !== false) {
        // Attach HTTP MCP whenever capability advertises `http: true` (or if explicit flag allows);
        // note: if server explicitly advertises `mcpCapabilities` without `http`, skip gracefully.
        const explicitCaps = capabilities?.hasMcpCapsFlag === true;
        if (!explicitCaps || capabilities?.supportsHttpMcp) {
          list.push(httpBinding.serverConfig);
        }
      } else if (transport === 'acp' && capabilities?.supportsAcpMcp !== false) {
        const explicitCaps = capabilities?.hasMcpCapsFlag === true;
        if (!explicitCaps || capabilities?.supportsAcpMcp) {
          list.push(wowMcp.acpServerConfig());
        }
      }
    }
    return dedupeMcpServers(list);
  };

  const makeTurnPromptOpts = () => ({
    ...baseEngineOpts,
    anchoredPrefix,
    lastTurnId: req?.lastTurnId,
    turnId: req?.id,
    webSearch: turnWebSearch,
    allowTool,
    allowedMcpTools,
    mcpAuthoritative: Boolean(wowMcp),
    externalToolTelemetry: currentMcpStats,
    onMcpMessage: wowMcp && transport === 'acp'
      ? (params, turnCtx) => wowMcp.handleMcpMessage(params, makeMcpTurnCtx(turnCtx?.sessionId || null, turnCtx))
      : undefined,
    buildSessionParams: (ctx) => {
      const mcpServers = buildMcpList(ctx?.capabilities);
      return baseEngineOpts.buildSessionParams({ ...ctx, mcpServers });
    },
    mcpServers: dedupeMcpServers(opts.mcpServers || []),
    onSessionActive: (sid) => {
      if (httpBinding) {
        httpBinding.setTurn(makeMcpTurnCtx(sid));
      }
    },
    buildPrompt({ isNewSession, sessionId, state, capabilities, pendingHandoff }) {
      activeWorkingState = state;
      if (httpBinding) {
        httpBinding.setTurn(makeMcpTurnCtx(sessionId));
      }
      const parts = [];

      // 1. User-side Date / Build / Almanac freshness (outside immutable anchored prefix).
      if (isNewSession) {
        state.freshnessKey = alm.formatFreshnessDelta(null, req.context?.client || null, nowVal).key;
        parts.push(alm.formatFreshnessTurn1(req.context?.client || null, nowVal));
        state.sentTopics = [];
        state.compactSnapshot = null;
        state.lastMemoryRev = null;
        state.lastMemoryCharKey = null;
        state.lastMemoryHadNotes = false;
      } else {
        const fd = alm.formatFreshnessDelta(state.freshnessKey || null, req.context?.client || null, nowVal);
        if (fd.changed) {
          state.freshnessKey = fd.key;
          parts.push(fd.text);
        }
      }

      // 2. Continuity on new session: Handoff Summary from Auto-Compaction, else addon history.
      let historyTurns = 0;
      if (isNewSession) {
        if (pendingHandoff?.summary) {
          parts.push(`## Previous adventure summary\n${pendingHandoff.summary}`);
        } else if (!isProactive && Array.isArray(req?.history) && req.history.length > 0) {
          const historyLines = [];
          for (const turn of req.history) {
            if (turn && turn.q && turn.a) {
              historyLines.push(`PLAYER:\n${String(turn.q)}\n\nASSISTANT:\n${String(turn.a)}`);
              historyTurns += 1;
            }
          }
          if (historyLines.length) parts.push(historyLines.join('\n\n'));
        }
      }

      // 3. Per-topic-deduped ~6 KB Forever Almanac pre-match (suppressed when stale + webSearch on).
      const sentSet = new Set(Array.isArray(state.sentTopics) ? state.sentTopics : []);
      const pre = alm.selectPreMatch({
        question: topicQuery,
        context: req.context,
        webSearch: turnWebSearch,
        client: req.context?.client || null,
        now: nowVal,
        sentTopics: sentSet,
        budget: opts.topicsBudget || ACP_TOPICS_BUDGET,
      });
      if (!pre.suppressed && pre.text) {
        state.sentTopics = [...sentSet, ...pre.titles];
        parts.push(guideSection(pre.text, 'WoW Forever details for this question (reference data)'));
      }

      // 4. 3-tier compact context (Turn 1 / alt reset) or transactional Context Delta.
      const ctxTurn = buildContextTurn({
        prevSnapshot: isNewSession ? null : (state.compactSnapshot || null),
        context: req.context,
        charKey,
        contextCache: opts.contextCache || null,
        hasMcp: Boolean(wowMcp),
      });
      state.compactSnapshot = ctxTurn.snapshot;

      // 4b. Cross-Chat Companion Memory (user-side outside anchored prefix; Turn 1, alt switch, or out-of-band rev change).
      let memoryIncluded = false;
      if (mem) {
        const currentMemRev = mem.getRev();
        const altSwitched = Boolean(
          ctxTurn.mode === 'alt_reset'
          || (state.lastMemoryCharKey != null && charKey != null && state.lastMemoryCharKey !== charKey),
        );
        const revChanged = state.lastMemoryRev !== currentMemRev;
        if (isNewSession || altSwitched || revChanged) {
          const reason = isNewSession || state.lastMemoryRev == null
            ? 'turn1'
            : altSwitched
              ? 'alt_switch'
              : (state.lastMemoryHadNotes ? 'rev_change' : 'turn1');
          const memText = mem.formatForTurn({ charKey, now: nowVal, reason });
          if (memText) parts.push(memText);
          state.lastMemoryHadNotes = Boolean(memText && memText.startsWith('## Companion memory'));
          memoryIncluded = state.lastMemoryHadNotes;
        }
        state.lastMemoryRev = currentMemRev;
        state.lastMemoryCharKey = charKey ?? null;
      }

      parts.push(ctxTurn.text);

      // 5. A tip's own instructions (never in the anchored prefix), then the question.
      if (isProactive) parts.push(PROACTIVE_TURN);
      parts.push(`Question: ${lastQuestion}`);

      const userPayload = parts.filter(Boolean).join('\n\n');
      lastContextTelemetry = {
        mode: ctxTurn.mode,
        sentSections: Array.isArray(opts.sentSections) ? [...opts.sentSections] : Object.keys(ctxTurn.snapshot?.sections || {}),
        changedSections: [...(ctxTurn.changedSections || [])],
        anchoredPrefixChars: anchoredPrefix.length,
        userPayloadChars: userPayload.length,
        almanacTopics: {
          titles: pre.suppressed ? [] : [...(pre.titles || [])],
          chars: pre.suppressed ? 0 : String(pre.text || '').length,
          suppressed: Boolean(pre.suppressed),
        },
        memoryIncluded,
        historyTurns,
      };
      if (
        isNewSession
        && transport === 'http'
        && capabilities
        && capabilities.supportsAntigravitySystemPromptAppend === false
      ) {
        return flattenPrompt(anchoredPrefix, [{ role: 'user', content: userPayload }]);
      }
      return userPayload;
    },
    onUpdate: opts?.onUpdate || null,
  });

  const emitOverflowRetry = (e) => {
    const ut = e?.usageTelemetry || null;
    const rec = {
      kind: isProactive ? 'proactive' : 'manual',
      outcome: 'overflow_retry',
      attempt: 1,
      turnId: req?.id || null,
      chatId: sessionKey,
      sessionId: ut?.sessionId || null,
      charKey,
      provider: {
        id: provider,
        preset: cfg?.preset || provider,
        requestedModel: baseEngineOpts.model || null,
        resolvedModel: ut?.resolvedModel || null,
        effort: ut?.effort ?? baseEngineOpts.effort ?? null,
        protocolGen: ut?.protocolGen || null,
        webSearchEnabled: turnWebSearch,
      },
      usage: ut?.usage || null,
      contextUsage: ut?.contextUsage || null,
      rawUsage: ut?.rawUsage ?? null,
      timing: { durationMs: Math.max(0, Date.now() - attemptStarted) },
      replyChars: ut?.replyChars ?? 0,
      errCode: 'context_overflow',
      proactiveKind: req?.proactive?.kind || null,
      session: ut ? {
        isNew: Boolean(ut.isNewSession),
        reused: Boolean(ut.reusedSession),
        resumed: Boolean(ut.resumedSession),
        turnIndex: ut.turnIndex ?? null,
        compactionSource: ut.compactionSource || null,
      } : null,
      context: lastContextTelemetry,
      tools: ut?.tools || { totalCalls: currentMcpStats.totalCalls, byName: { ...currentMcpStats.byName }, webSearchCalls: 0, denialCount: currentMcpStats.denialCount },
      extras: {},
    };
    try {
      if (typeof opts?.onUsageRecord === 'function') opts.onUsageRecord(rec);
      else if (opts?.usageLedger?.record) opts.usageLedger.record(rec);
      else compactor?.recordUsage?.(rec);
    } catch { /* fail-open telemetry */ }
  };

  const attachAttemptTelemetry = (e) => {
    if (e && typeof e === 'object') {
      e.usageTelemetry = {
        ...(e.usageTelemetry || {}),
        attempt,
        durationMs: Math.max(0, Date.now() - attemptStarted),
        webSearchEnabled: turnWebSearch,
        context: lastContextTelemetry,
      };
    }
  };

  const resetAttemptTelemetry = () => {
    currentMcpStats = createMcpStats();
    lastContextTelemetry = null;
  };

  try {
    let result;
    try {
      result = await engine.prompt({ ...makeTurnPromptOpts(), onAttemptReset: resetAttemptTelemetry });
    } catch (e) {
      if (shouldRetryOverflow && sessionKey && compactor && isContextOverflowError(e)) {
        emitOverflowRetry(e);
        await compactor.runInlineCompaction({
          provider,
          chatId: sessionKey,
          charKey,
          enginePromptOpts: baseEngineOpts,
          history: req?.history || [],
          memory: mem,
          onUpdate: opts?.onUpdate || null,
          onCompactionSummary: opts?.onCompactionSummary || null,
          ...compactionMeta,
          triggerBand: 'overflow',
          triggerReason: 'overflow',
        });
        attempt = 2;
        resetAttemptTelemetry();
        attemptStarted = Date.now();
        try {
          result = await engine.prompt({ ...makeTurnPromptOpts(), onAttemptReset: resetAttemptTelemetry });
        } catch (retryErr) {
          attachAttemptTelemetry(retryErr);
          throw retryErr;
        }
      } else {
        attachAttemptTelemetry(e);
        throw e;
      }
    }

    const durationMs = Math.max(0, Date.now() - attemptStarted);
    const telemetry = {
      attempt,
      durationMs,
      effort: result.effort ?? baseEngineOpts.effort ?? null,
      protocolGen: result.protocolGen || null,
      sessionId: result.sessionId || null,
      webSearchEnabled: turnWebSearch,
      session: {
        isNew: Boolean(result.isNewSession),
        reused: Boolean(result.reusedSession),
        resumed: Boolean(result.resumedSession),
        turnIndex: result.turnCount ?? null,
        compactionSource: result.compactionSource || null,
      },
      context: lastContextTelemetry,
      tools: result.toolTelemetry || null,
    };

    let formatted;
    try {
      formatted = formatAnswer(result);
    } catch (formatErr) {
      if (formatErr && typeof formatErr === 'object') {
        formatErr.usageTelemetry = {
          usage: result.usage || null,
          rawUsage: result.rawUsage ?? null,
          contextUsage: result.contextUsage || null,
          resolvedModel: result.model || null,
          effort: telemetry.effort,
          protocolGen: telemetry.protocolGen,
          sessionId: telemetry.sessionId,
          webSearchEnabled: turnWebSearch,
          attempt,
          durationMs,
          isNewSession: telemetry.session.isNew,
          reusedSession: telemetry.session.reused,
          resumedSession: telemetry.session.resumed,
          turnIndex: telemetry.session.turnIndex,
          compactionSource: telemetry.session.compactionSource,
          context: lastContextTelemetry,
          tools: telemetry.tools,
          replyChars: String(result.text || '').length,
        };
      }
      throw formatErr;
    }

    // Post-turn Soft Band (and post-response Hard Band) background Auto-Compaction hook.
    let afterDelivery = null;
    if (compactor && sessionKey) {
      const postEval = evaluateCompaction({
        contextUsage: result.contextUsage,
        turnCount: result.turnCount || 0,
        config: opts.compactionConfig,
      });
      if (postEval.band === 'soft' || postEval.band === 'hard') {
        afterDelivery = () => {
          compactor.scheduleBackgroundCompaction({
            provider,
            chatId: sessionKey,
            charKey,
            enginePromptOpts: baseEngineOpts,
            history: req?.history || [],
            memory: mem,
            onCompactionSummary: opts?.onCompactionSummary || null,
            ...compactionMeta,
            triggerBand: postEval.band,
            triggerReason: postEval.reason || 'tokens',
          });
        };
      }
    }

    return {
      ...formatted,
      usage: result.usage,
      rawUsage: result.rawUsage ?? null,
      resolvedModel: result.model || null,
      contextUsage: result.contextUsage || null,
      telemetry,
      ...(afterDelivery ? { afterDelivery } : {}),
    };
  } finally {
    if (sessionKey) httpBinding?.clearTurn();
    else httpBinding?.revoke();
  }
}
