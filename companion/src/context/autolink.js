// Deterministic answer post-processing helpers:
// 1. Entity auto-linker: extracts verified item/spell/quest IDs from character
//    state (live + cached Tier-3 sections) and wraps the first matching mention
//    in unified {{item:ID|Name}}, {{spell:ID|Name}}, or {{quest:ID|Title}} tokens.
// 2. Markdown table flattener: converts GFM tables into narrow in-game bullets.

const MAX_ID_DIGITS = 10;
const MIN_ENTITY_NAME_CHARS = 3;

function validId(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  const s = String(n);
  return s.length <= MAX_ID_DIGITS ? s : null;
}

function validName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length < MIN_ENTITY_NAME_CHARS) return null;
  if (/[{}|\r\n]/.test(name)) return null;
  return name;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readCached(section, context, charKey, contextCache) {
  const out = [];
  if (context && context[section] !== undefined) out.push(context[section]);
  const cached = charKey ? contextCache?.[charKey]?.[section]?.value : undefined;
  if (cached !== undefined && cached !== context?.[section]) out.push(cached);
  return out;
}

// Collects verified { kind, id, name, key } records from character state and
// cached Tier-3 sections. Higher-priority sources win on name collisions.
export function extractEntityIndex(context, { charKey = null, contextCache = null } = {}) {
  const byNameLower = new Map();
  const add = (kind, rawId, rawName) => {
    const id = validId(rawId);
    const name = validName(rawName);
    if (!id || !name) return;
    const lower = name.toLowerCase();
    if (byNameLower.has(lower)) return;
    byNameLower.set(lower, { kind, id, name, key: `${kind}:${id}` });
  };

  const addItem = (obj) => {
    if (obj && typeof obj === 'object') add('item', obj.itemId, obj.name);
  };
  const addSpell = (obj) => {
    if (obj && typeof obj === 'object') add('spell', obj.spellId, obj.name);
  };
  const addQuest = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    add('quest', obj.id, obj.title || obj.name);
    for (const r of obj.rewardItems || []) addItem(r);
    for (const r of obj.rewardChoices || []) addItem(r);
    for (const r of obj.rewards?.items || []) addItem(r);
    for (const r of obj.rewards?.choices || []) addItem(r);
    for (const r of obj.requiredItems || []) addItem(r);
  };
  const addSpellList = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.spellId) addSpell(entry);
      if (Array.isArray(entry.spells)) addSpellList(entry.spells);
      if (Array.isArray(entry.notLearned)) addSpellList(entry.notLearned);
    }
  };

  if (context && typeof context === 'object') {
    // 1. Shift-clicked linkedItems (highest intent signal).
    for (const li of Array.isArray(context.linkedItems) ? context.linkedItems : []) {
      if (!li || typeof li !== 'object') continue;
      if (li.itemId) addItem(li);
      else if (li.spellId) addSpell(li);
    }

    // 2. Open in-game windows (merchant, trainer, quest offer/progress/reward, loot, AH).
    const screen = context.screen && typeof context.screen === 'object' ? context.screen : null;
    if (screen) {
      addQuest(screen.questOffer);
      addQuest(screen.questProgress);
      addQuest(screen.questReward);
      for (const it of screen.merchant?.items || []) addItem(it);
      for (const sv of screen.trainer?.services || []) addSpell(sv);
      for (const it of Array.isArray(screen.loot) ? screen.loot : []) addItem(it);
      for (const it of screen.auction?.results || []) addItem(it);
      for (const it of screen.auction?.myAuctions || []) addItem(it);
    }
  }

  // 3. Active & recently completed quests (live + cached).
  for (const list of readCached('quests', context, charKey, contextCache)) {
    if (Array.isArray(list)) list.forEach(addQuest);
  }
  for (const list of readCached('recentlyCompletedQuests', context, charKey, contextCache)) {
    if (Array.isArray(list)) list.forEach(addQuest);
  }

  // 4. Equipped gear (array or slot-keyed object).
  for (const gear of readCached('gear', context, charKey, contextCache)) {
    if (Array.isArray(gear)) gear.forEach(addItem);
    else if (gear && typeof gear === 'object') Object.values(gear).forEach(addItem);
  }

  // 5. Inventory bags, auction prices, and bank.
  for (const sec of ['inventory', 'auctionPrices', 'bank']) {
    for (const list of readCached(sec, context, charKey, contextCache)) {
      if (Array.isArray(list)) list.forEach(addItem);
    }
  }

  // 6. Spells, unlearned spells, action bars, and active pet abilities.
  for (const sec of ['spells', 'notLearned', 'spellsNotOnBars', 'actionBars']) {
    for (const list of readCached(sec, context, charKey, contextCache)) {
      addSpellList(list);
    }
  }
  if (Array.isArray(context?.pet?.abilities)) addSpellList(context.pet.abilities);

  // Longest names first so "Greater Healing Potion" matches before "Healing Potion".
  return [...byNameLower.values()].sort((a, b) => b.name.length - a.name.length);
}

// Extracts already-emitted item/spell/quest keys ("item:1234") from raw tokens
// so auto-linking never creates a duplicate link for an entity already linked.
export function collectLinkedEntityKeys(tokens = []) {
  const keys = new Set();
  for (const tok of tokens) {
    const m = /^\{\{(item|spell|quest):(\d+)\|/.exec(String(tok || ''));
    if (m) keys.add(`${m[1]}:${m[2]}`);
  }
  return keys;
}

// Replaces the first unlinked occurrence of each verified entity in plain prose
// lines (skipping markdown headings and shielded marker ranges) with
// {{kind:ID|Name}}. Single-word names require exact case (or [Brackets]) to
// avoid false-positive linking common lowercase verbs like "heal" or "charge".
export function autoLinkEntities(text, entityIndex, {
  alreadyLinked = null,
  shieldFn = (tok) => tok,
} = {}) {
  if (!text || !Array.isArray(entityIndex) || entityIndex.length === 0) return String(text || '');

  const usedKeys = new Set(alreadyLinked || []);
  const candidates = entityIndex.filter((e) => !usedKeys.has(e.key));
  if (candidates.length === 0) return text;

  const lines = String(text).split('\n');
  for (const entity of candidates) {
    if (usedKeys.has(entity.key)) continue;
    const isSingleWord = !/\s/.test(entity.name);
    const esc = escapeRegExp(entity.name);
    // Match either [Entity Name] (case-insensitive) or bare word-bounded Entity Name.
    const bracketRe = new RegExp(`\\[${esc}\\]`, 'iu');
    const bareRe = new RegExp(
      `(?<![\\p{L}\\p{N}_\\u0007])${esc}(?![\\p{L}\\p{N}_\\u0007])`,
      isSingleWord ? 'u' : 'iu',
    );

    const rawToken = `{{${entity.kind}:${entity.id}|${entity.name}}}`;
    let matched = false;
    for (let i = 0; i < lines.length && !matched; i++) {
      const line = lines[i];
      // Leave markdown headings clean (cleanAnswer turns headings into {{h:...}}).
      if (/^\s*#{1,6}\s+/.test(line)) continue;
      // Split around \u0007...\u0007 shielded markers so we never match inside them.
      const segments = line.split(/(\u0007[^\u0007]+\u0007)/g);
      for (let s = 0; s < segments.length && !matched; s++) {
        if (s % 2 === 1) continue; // shielded marker
        const seg = segments[s];
        if (!seg) continue;
        const mBracket = bracketRe.exec(seg);
        const mBare = bareRe.exec(seg);
        let chosen = null;
        if (mBracket && mBare) {
          chosen = mBracket.index <= mBare.index ? mBracket : mBare;
        } else {
          chosen = mBracket || mBare;
        }
        if (chosen) {
          segments[s] = `${seg.slice(0, chosen.index)}${shieldFn(rawToken)}${seg.slice(chosen.index + chosen[0].length)}`;
          matched = true;
        }
      }
      if (matched) {
        lines[i] = segments.join('');
        usedKeys.add(entity.key);
      }
    }
  }
  return lines.join('\n');
}

function splitTableRow(line) {
  let s = String(line || '').trim();
  if (!s.includes('|')) return null;
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = s.split('|').map((c) => c.trim());
  return cells.length >= 2 ? cells : null;
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  if (!cells) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function stripCellEmphasis(s) {
  return String(s || '').replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, '$1').trim();
}

// Flattens GFM markdown tables into concise "- " bullets suitable for narrow
// in-game chat FontStrings, leaving ordinary lines with "|" untouched.
export function flattenMarkdownTables(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (i + 1 < lines.length) {
      const headers = splitTableRow(lines[i]);
      if (headers && isTableSeparator(lines[i + 1])) {
        const cleanHeaders = headers.map(stripCellEmphasis);
        let j = i + 2;
        const rows = [];
        while (j < lines.length) {
          const row = splitTableRow(lines[j]);
          if (!row) break;
          rows.push(row);
          j++;
        }
        if (rows.length > 0) {
          for (const row of rows) {
            const first = row[0] || '';
            const rest = [];
            for (let c = 1; c < Math.max(row.length, cleanHeaders.length); c++) {
              const val = (row[c] || '').trim();
              if (!val) continue;
              const hdr = cleanHeaders[c] || '';
              if (cleanHeaders.length === 2) rest.push(val);
              else rest.push(hdr ? `${hdr}: ${val}` : val);
            }
            const firstLabel = first && !first.includes('\u0007') && !first.includes('**')
              ? `**${first}**`
              : first;
            if (firstLabel && rest.length) {
              const sep = cleanHeaders.length === 2 ? ': ' : ' — ';
              out.push(`- ${firstLabel}${sep}${rest.join('; ')}`);
            } else if (firstLabel) {
              out.push(`- ${firstLabel}`);
            } else if (rest.length) {
              out.push(`- ${rest.join('; ')}`);
            }
          }
          i = j;
          continue;
        }
      }
    }
    out.push(lines[i]);
    i++;
  }
  return out.join('\n');
}
