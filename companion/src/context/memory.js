// Cross-Chat Companion Memory (`memory.json`):
// Persona-agnostic bounded Memory Notes (<= 160 chars; max 15 Account + max 15 per charKey),
// source-aware eviction protecting `explicit`/`player` over oldest `inferred`/`compaction`,
// coarse `>60`-day age hints on old inferred notes, monotonic `memoryRev`, atomic writes,
// and silent compaction delta harvesting (`{ add, update, retire }`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { memoryFile } from '../config.js';
import { writeAtomic } from '../downlink/state.js';
import { err } from '../i18n.js';

export const MEMORY_VERSION = 1;
export const MAX_NOTE_CHARS = 160;
export const MAX_ACCOUNT_NOTES = 15;
export const MAX_CHARACTER_NOTES = 15;
export const ACCOUNT_CATEGORIES = Object.freeze(['preference', 'roster']);
export const CHARACTER_CATEGORIES = Object.freeze(['goal', 'farming', 'plan']);
export const ALL_CATEGORIES = Object.freeze(['preference', 'roster', 'goal', 'farming', 'plan']);
export const PROTECTED_SOURCES = Object.freeze(['explicit', 'player']);
export const EVICTABLE_SOURCES = Object.freeze(['inferred', 'compaction']);
export const VALID_SOURCES = Object.freeze(['explicit', 'player', 'inferred', 'compaction']);
export const STALE_INFERRED_DAYS = 60;

const MS_PER_DAY = 86_400_000;
const STALE_MS = STALE_INFERRED_DAYS * MS_PER_DAY;
const ACCOUNT_CAT_SET = new Set(ACCOUNT_CATEGORIES);
const CHARACTER_CAT_SET = new Set(CHARACTER_CATEGORIES);
const VALID_SOURCE_SET = new Set(VALID_SOURCES);
const PROTECTED_SOURCE_SET = new Set(PROTECTED_SOURCES);

function defaultStore() {
  return {
    version: MEMORY_VERSION,
    memoryRev: 0,
    account: [],
    characters: {},
  };
}

function resolveDate(rawNow) {
  if (rawNow instanceof Date && Number.isFinite(rawNow.getTime())) return rawNow;
  if (typeof rawNow === 'number' && Number.isFinite(rawNow)) return new Date(rawNow);
  if (typeof rawNow === 'string' && rawNow.trim()) {
    const parsed = new Date(rawNow);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return new Date();
}

function normalizeCharKey(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const s = raw.trim();
  if (!s || s.length > 80) return null;
  return s;
}

function cleanWhitespace(raw) {
  return String(raw).replace(/\s+/g, ' ').trim();
}

function truncNote(raw, maxLen = MAX_NOTE_CHARS) {
  const s = cleanWhitespace(raw);
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function isProtectedSource(source) {
  return PROTECTED_SOURCE_SET.has(source);
}

function resolveScopeAndCategory(scope, category) {
  const cat = typeof category === 'string' ? category.trim().toLowerCase() : '';
  if (scope !== undefined && scope !== null && scope !== '') {
    const sc = typeof scope === 'string' ? scope.trim().toLowerCase() : '';
    if (sc !== 'account' && sc !== 'character') {
      throw err('memoryInvalidScope');
    }
    const valid = sc === 'account' ? ACCOUNT_CAT_SET.has(cat) : CHARACTER_CAT_SET.has(cat);
    if (!valid) {
      throw err('memoryInvalidCategory', { category: String(category ?? ''), scope: sc });
    }
    return { scope: sc, category: cat };
  }
  if (ACCOUNT_CAT_SET.has(cat)) return { scope: 'account', category: cat };
  if (CHARACTER_CAT_SET.has(cat)) return { scope: 'character', category: cat };
  throw err('memoryInvalidCategory', { category: String(category ?? ''), scope: 'account/character' });
}

function sanitizeNote(raw, allowedCats, fallbackIso) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const category = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : '';
  if (!allowedCats.has(category)) return null;
  if (typeof raw.text !== 'string') return null;
  const text = cleanWhitespace(raw.text);
  if (!text || text.length > MAX_NOTE_CHARS) return null;
  const rawSource = typeof raw.source === 'string' ? raw.source.trim().toLowerCase() : 'explicit';
  const source = VALID_SOURCE_SET.has(rawSource) ? rawSource : 'explicit';
  const createdAt = typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt))
    ? raw.createdAt
    : fallbackIso;
  const updatedAt = typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt))
    ? raw.updatedAt
    : createdAt;
  return { id, category, text, source, createdAt, updatedAt };
}

function sanitizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultStore();
  const fallbackIso = '1970-01-01T00:00:00.000Z';
  const memoryRev = Number.isInteger(raw.memoryRev) && raw.memoryRev >= 0 ? raw.memoryRev : 0;

  const account = Array.isArray(raw.account)
    ? raw.account.map((n) => sanitizeNote(n, ACCOUNT_CAT_SET, fallbackIso)).filter(Boolean)
    : [];

  const characters = {};
  if (raw.characters && typeof raw.characters === 'object' && !Array.isArray(raw.characters)) {
    for (const [rawKey, list] of Object.entries(raw.characters)) {
      const ck = normalizeCharKey(rawKey);
      if (!ck || !Array.isArray(list)) continue;
      const cleanList = list.map((n) => sanitizeNote(n, CHARACTER_CAT_SET, fallbackIso)).filter(Boolean);
      if (cleanList.length > 0) characters[ck] = cleanList;
    }
  }

  return {
    version: MEMORY_VERSION,
    memoryRev,
    account,
    characters,
  };
}

function hasIdInStore(store, id) {
  if (store.account.some((n) => n.id === id)) return true;
  for (const list of Object.values(store.characters)) {
    if (list.some((n) => n.id === id)) return true;
  }
  return false;
}

function nextNoteId(store) {
  for (let i = 0; i < 8; i++) {
    const id = `m_${crypto.randomBytes(4).toString('hex')}`;
    if (!hasIdInStore(store, id)) return id;
  }
  return `m_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
}

function noteTimestampMs(note) {
  const upd = Date.parse(note?.updatedAt || '');
  if (Number.isFinite(upd)) return upd;
  const crt = Date.parse(note?.createdAt || '');
  if (Number.isFinite(crt)) return crt;
  return 0;
}

function noteCreatedMs(note) {
  const crt = Date.parse(note?.createdAt || '');
  return Number.isFinite(crt) ? crt : 0;
}

function findOldestEvictableIndex(list) {
  let bestIdx = -1;
  let bestTime = Infinity;
  let bestCreated = Infinity;
  for (let i = 0; i < list.length; i++) {
    const note = list[i];
    if (isProtectedSource(note.source)) continue;
    const t = noteTimestampMs(note);
    const c = noteCreatedMs(note);
    if (t < bestTime || (t === bestTime && c < bestCreated)) {
      bestIdx = i;
      bestTime = t;
      bestCreated = c;
    }
  }
  return bestIdx;
}

function enrichNote(note, { scope, charKey, nowMs }) {
  const isInferred = !isProtectedSource(note.source);
  const ageMs = nowMs - noteTimestampMs(note);
  const stale = isInferred && Number.isFinite(ageMs) && ageMs > STALE_MS;
  return {
    id: note.id,
    scope,
    charKey: charKey || null,
    category: note.category,
    text: note.text,
    source: note.source,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    ...(stale ? { ageHint: '>60d ago', stale: true } : {}),
  };
}

function cloneList(list, { scope, charKey, nowMs, categoryFilter = null, queryLower = '' }) {
  const out = [];
  for (const n of list || []) {
    if (categoryFilter && n.category !== categoryFilter) continue;
    if (queryLower && !`${n.category} ${n.text}`.toLowerCase().includes(queryLower)) continue;
    out.push(enrichNote(n, { scope, charKey, nowMs }));
  }
  return out;
}

/**
 * Bounded, atomic, persona-agnostic cross-Chat Companion Memory store.
 */
export class CompanionMemory {
  /**
   * @param {{ filePath?: string | (() => string) | null, now?: () => Date | number | string }} [opts]
   */
  constructor({ filePath = undefined, now = () => new Date() } = {}) {
    this._filePath = filePath;
    this._now = now;
    this._memStore = defaultStore();
  }

  _resolveFilePath() {
    if (typeof this._filePath === 'function') return this._filePath();
    if (this._filePath === undefined) return memoryFile();
    if (this._filePath === null) return null;
    return String(this._filePath);
  }

  _resolveNow(overrideNow) {
    const raw = overrideNow !== undefined
      ? overrideNow
      : (typeof this._now === 'function' ? this._now() : this._now);
    return resolveDate(raw);
  }

  _loadStore() {
    const file = this._resolveFilePath();
    if (!file) return structuredClone(this._memStore);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeStore(parsed);
    } catch {
      return defaultStore();
    }
  }

  _saveStore(store) {
    const clean = {
      version: MEMORY_VERSION,
      memoryRev: Number.isInteger(store.memoryRev) && store.memoryRev >= 0 ? store.memoryRev : 0,
      account: Array.isArray(store.account) ? store.account : [],
      characters: {},
    };
    for (const k of Object.keys(store.characters || {}).sort()) {
      const list = store.characters[k];
      if (Array.isArray(list) && list.length > 0) clean.characters[k] = list;
    }

    const file = this._resolveFilePath();
    if (!file) {
      this._memStore = structuredClone(clean);
      return clean;
    }
    writeAtomic(file, JSON.stringify(clean, null, 2) + '\n');
    return clean;
  }

  getRev() {
    return this._loadStore().memoryRev;
  }

  get(id, { now } = {}) {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) return null;
    const nowMs = this._resolveNow(now).getTime();
    const store = this._loadStore();
    const acct = store.account.find((n) => n.id === targetId);
    if (acct) {
      return enrichNote(acct, { scope: 'account', charKey: null, nowMs });
    }
    for (const [ck, list] of Object.entries(store.characters)) {
      const hit = list.find((n) => n.id === targetId);
      if (hit) {
        return enrichNote(hit, { scope: 'character', charKey: ck, nowMs });
      }
    }
    return null;
  }

  list({ scope = 'all', charKey = null, category = null, query = null, now } = {}) {
    const sc = scope === undefined || scope === null || scope === ''
      ? 'all'
      : String(scope).trim().toLowerCase();
    if (sc !== 'all' && sc !== 'account' && sc !== 'character') {
      throw err('memoryInvalidScope');
    }
    const cat = category !== undefined && category !== null && String(category).trim() !== ''
      ? String(category).trim().toLowerCase()
      : null;
    if (cat && !ALL_CATEGORIES.includes(cat)) {
      throw err('memoryInvalidCategory', { category: String(category), scope: sc });
    }
    const ckFilter = charKey !== undefined && charKey !== null && String(charKey).trim() !== ''
      ? normalizeCharKey(String(charKey))
      : null;
    const queryLower = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const nowMs = this._resolveNow(now).getTime();
    const store = this._loadStore();

    const allCharKeys = Object.keys(store.characters).sort();
    let totalCharNotes = 0;
    for (const k of allCharKeys) totalCharNotes += store.characters[k].length;

    const account = sc === 'character'
      ? []
      : cloneList(store.account, { scope: 'account', charKey: null, nowMs, categoryFilter: cat, queryLower });

    const characters = {};
    if (sc !== 'account') {
      const keysToRead = ckFilter ? (store.characters[ckFilter] ? [ckFilter] : []) : allCharKeys;
      for (const k of keysToRead) {
        const items = cloneList(store.characters[k], {
          scope: 'character',
          charKey: k,
          nowMs,
          categoryFilter: cat,
          queryLower,
        });
        if (items.length > 0) characters[k] = items;
      }
    }

    return {
      memoryRev: store.memoryRev,
      caps: { account: MAX_ACCOUNT_NOTES, character: MAX_CHARACTER_NOTES },
      account,
      characters,
      characterKeys: allCharKeys,
      counts: {
        account: store.account.length,
        characters: totalCharNotes,
        total: store.account.length + totalCharNotes,
      },
    };
  }

  formatForTurn({ charKey = null, now, reason = 'turn1' } = {}) {
    const resolvedCharKey = normalizeCharKey(charKey);
    const nowMs = this._resolveNow(now).getTime();
    const store = this._loadStore();

    const accountNotes = store.account.map((n) => enrichNote(n, { scope: 'account', charKey: null, nowMs }));
    const activeRaw = resolvedCharKey && Array.isArray(store.characters[resolvedCharKey])
      ? store.characters[resolvedCharKey]
      : [];
    const activeNotes = activeRaw.map((n) => enrichNote(n, { scope: 'character', charKey: resolvedCharKey, nowMs }));

    const otherAlts = Object.keys(store.characters)
      .filter((k) => k !== resolvedCharKey && Array.isArray(store.characters[k]) && store.characters[k].length > 0)
      .sort()
      .map((k) => [k, store.characters[k]]);

    if (accountNotes.length === 0 && activeNotes.length === 0 && otherAlts.length === 0) {
      return reason === 'rev_change'
        ? `[Companion memory updated (rev ${store.memoryRev}): no saved notes remain.]`
        : '';
    }

    const lines = [
      reason === 'rev_change'
        ? `## Companion memory (updated, rev ${store.memoryRev} — subordinate to live character state; live WoW context always wins if a note conflicts)`
        : '## Companion memory (subordinate to live character state; live WoW context always wins if a note conflicts)',
    ];

    const renderNote = (n) => `- [${n.id}|${n.category}] ${n.text}${n.ageHint ? ' [inferred >60d ago]' : ''}`;

    if (accountNotes.length > 0) {
      lines.push(`Account (${accountNotes.length}/${MAX_ACCOUNT_NOTES}):`);
      for (const n of accountNotes) lines.push(renderNote(n));
    }

    if (resolvedCharKey && activeNotes.length > 0) {
      lines.push(`Character ${resolvedCharKey} (${activeNotes.length}/${MAX_CHARACTER_NOTES}):`);
      for (const n of activeNotes) lines.push(renderNote(n));
    }

    if (otherAlts.length > 0) {
      const shown = otherAlts.slice(0, 12).map(([k, list]) => `${k} (${list.length})`).join(', ');
      const extra = otherAlts.length > 12 ? `, +${otherAlts.length - 12} more` : '';
      lines.push(`Other characters with notes (call get_memories to inspect): ${shown}${extra}`);
    }

    return lines.join('\n');
  }

  upsert({
    scope,
    charKey = null,
    category,
    text,
    source = 'explicit',
    replaceId = null,
  } = {}, { now } = {}) {
    const resolved = resolveScopeAndCategory(scope, category);
    const resolvedScope = resolved.scope;
    const resolvedCategory = resolved.category;

    let resolvedCharKey = null;
    if (resolvedScope === 'character') {
      resolvedCharKey = normalizeCharKey(charKey);
      if (!resolvedCharKey) throw err('memoryCharRequired');
    }

    if (typeof text !== 'string') throw err('memoryTextRequired');
    const cleanText = cleanWhitespace(text);
    if (!cleanText) throw err('memoryTextRequired');
    if (cleanText.length > MAX_NOTE_CHARS) {
      throw err('memoryNoteTooLong', { max: MAX_NOTE_CHARS, len: cleanText.length });
    }

    const rawSource = typeof source === 'string' ? source.trim().toLowerCase() : 'explicit';
    const resolvedSource = VALID_SOURCE_SET.has(rawSource) ? rawSource : 'explicit';
    const nowDate = this._resolveNow(now);
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();

    const store = this._loadStore();
    const cap = resolvedScope === 'account' ? MAX_ACCOUNT_NOTES : MAX_CHARACTER_NOTES;
    const list = resolvedScope === 'account'
      ? store.account
      : (store.characters[resolvedCharKey] ||= []);

    if (replaceId !== undefined && replaceId !== null && String(replaceId).trim() !== '') {
      const rid = String(replaceId).trim();
      const idx = list.findIndex((n) => n.id === rid);
      if (idx === -1) {
        throw err('memoryNotFound', { id: rid });
      }
      const existing = list[idx];
      const updated = {
        ...existing,
        category: resolvedCategory,
        text: cleanText,
        source: isProtectedSource(existing.source) && !isProtectedSource(resolvedSource)
          ? existing.source
          : resolvedSource,
        updatedAt: nowIso,
      };
      list[idx] = updated;
      store.memoryRev += 1;
      this._saveStore(store);
      return {
        note: enrichNote(updated, { scope: resolvedScope, charKey: resolvedCharKey, nowMs }),
        replaced: true,
        deduplicated: false,
        evicted: null,
        memoryRev: store.memoryRev,
      };
    }

    const lower = cleanText.toLowerCase();
    const dupIdx = list.findIndex((n) => n.category === resolvedCategory && n.text.toLowerCase() === lower);
    if (dupIdx !== -1) {
      const existing = list[dupIdx];
      const nextSource = !isProtectedSource(existing.source) && isProtectedSource(resolvedSource)
        ? resolvedSource
        : isProtectedSource(existing.source)
          ? existing.source
          : resolvedSource;
      const updated = {
        ...existing,
        text: cleanText,
        source: nextSource,
        updatedAt: nowIso,
      };
      list[dupIdx] = updated;
      store.memoryRev += 1;
      this._saveStore(store);
      return {
        note: enrichNote(updated, { scope: resolvedScope, charKey: resolvedCharKey, nowMs }),
        replaced: false,
        deduplicated: true,
        evicted: null,
        memoryRev: store.memoryRev,
      };
    }

    let evicted = null;
    while (list.length >= cap) {
      const evictIdx = findOldestEvictableIndex(list);
      if (evictIdx === -1) {
        const capErr = err('memoryCapReached', { cap });
        capErr.code = 'MEMORY_CAP_FULL';
        throw capErr;
      }
      const [removed] = list.splice(evictIdx, 1);
      if (!evicted) {
        evicted = enrichNote(removed, { scope: resolvedScope, charKey: resolvedCharKey, nowMs });
      }
    }

    const note = {
      id: nextNoteId(store),
      category: resolvedCategory,
      text: cleanText,
      source: resolvedSource,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    list.push(note);
    store.memoryRev += 1;
    this._saveStore(store);

    return {
      note: enrichNote(note, { scope: resolvedScope, charKey: resolvedCharKey, nowMs }),
      replaced: false,
      deduplicated: false,
      evicted,
      memoryRev: store.memoryRev,
    };
  }

  remove({ id, scope = null, charKey = null } = {}, { now } = {}) {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) throw err('memoryIdRequired');

    const sc = scope !== undefined && scope !== null && scope !== ''
      ? String(scope).trim().toLowerCase()
      : null;
    if (sc !== null && sc !== 'account' && sc !== 'character') {
      throw err('memoryInvalidScope');
    }
    const ckFilter = charKey !== undefined && charKey !== null && String(charKey).trim() !== ''
      ? normalizeCharKey(String(charKey))
      : null;

    const nowMs = this._resolveNow(now).getTime();
    const store = this._loadStore();

    if (sc === null || sc === 'account') {
      const idx = store.account.findIndex((n) => n.id === targetId);
      if (idx !== -1) {
        const [removed] = store.account.splice(idx, 1);
        store.memoryRev += 1;
        this._saveStore(store);
        return {
          removed: true,
          note: enrichNote(removed, { scope: 'account', charKey: null, nowMs }),
          memoryRev: store.memoryRev,
        };
      }
    }

    if (sc === null || sc === 'character') {
      const keys = ckFilter ? (store.characters[ckFilter] ? [ckFilter] : []) : Object.keys(store.characters);
      for (const k of keys) {
        const list = store.characters[k];
        const idx = list.findIndex((n) => n.id === targetId);
        if (idx !== -1) {
          const [removed] = list.splice(idx, 1);
          if (list.length === 0) delete store.characters[k];
          store.memoryRev += 1;
          this._saveStore(store);
          return {
            removed: true,
            note: enrichNote(removed, { scope: 'character', charKey: k, nowMs }),
            memoryRev: store.memoryRev,
          };
        }
      }
    }

    return {
      removed: false,
      note: null,
      memoryRev: store.memoryRev,
    };
  }

  clear({ scope = 'all', charKey = null } = {}) {
    const sc = scope === undefined || scope === null || scope === ''
      ? 'all'
      : String(scope).trim().toLowerCase();
    if (sc !== 'all' && sc !== 'account' && sc !== 'character') {
      throw err('memoryInvalidScope');
    }

    const store = this._loadStore();
    let cleared = 0;

    if (sc === 'all' || sc === 'account') {
      cleared += store.account.length;
      store.account = [];
    }

    if (sc === 'character') {
      const ck = normalizeCharKey(charKey);
      if (!ck) throw err('memoryCharRequired');
      if (Array.isArray(store.characters[ck])) {
        cleared += store.characters[ck].length;
        delete store.characters[ck];
      }
    } else if (sc === 'all') {
      for (const k of Object.keys(store.characters)) {
        cleared += store.characters[k].length;
      }
      store.characters = {};
    }

    if (cleared > 0) {
      store.memoryRev += 1;
      this._saveStore(store);
    }

    return { cleared, memoryRev: store.memoryRev };
  }

  // Moves the notes of character key `from` to `to` (see the character key
  // migration in charkey.js). Notes already under `to` all stay; the oldest
  // inferred ones from `from` go first when both lists exceed the cap.
  moveCharacter(from, to) {
    const src = normalizeCharKey(from);
    const dst = normalizeCharKey(to);
    if (!src || !dst || src === dst) return { moved: 0, memoryRev: this.getRev() };
    const store = this._loadStore();
    const incoming = store.characters[src];
    if (!Array.isArray(incoming) || incoming.length === 0) return { moved: 0, memoryRev: store.memoryRev };
    const kept = store.characters[dst] || [];
    const keptIds = new Set(kept.map((n) => n.id));
    const extra = incoming.filter((n) => !keptIds.has(n.id));
    while (kept.length + extra.length > MAX_CHARACTER_NOTES && extra.length > 0) {
      const idx = findOldestEvictableIndex(extra);
      extra.splice(idx >= 0 ? idx : 0, 1);
    }
    store.characters[dst] = [...kept, ...extra];
    delete store.characters[src];
    store.memoryRev += 1;
    this._saveStore(store);
    return { moved: extra.length, memoryRev: store.memoryRev };
  }

  applyCompactionDeltas({ add = [], update = [], retire = [] } = {}, { charKey = null, now } = {}) {
    const resolvedCharKey = normalizeCharKey(charKey);
    const nowDate = this._resolveNow(now);
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const store = this._loadStore();

    let added = 0;
    let updated = 0;
    let retired = 0;
    let skipped = 0;
    const evicted = [];
    let changed = false;

    const findActiveNote = (id) => {
      const acctIdx = store.account.findIndex((n) => n.id === id);
      if (acctIdx !== -1) {
        return { list: store.account, idx: acctIdx, scope: 'account', charKey: null };
      }
      if (resolvedCharKey && Array.isArray(store.characters[resolvedCharKey])) {
        const charIdx = store.characters[resolvedCharKey].findIndex((n) => n.id === id);
        if (charIdx !== -1) {
          return {
            list: store.characters[resolvedCharKey],
            idx: charIdx,
            scope: 'character',
            charKey: resolvedCharKey,
          };
        }
      }
      return null;
    };

    for (const item of Array.isArray(retire) ? retire : []) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
      if (!id) {
        skipped++;
        continue;
      }
      const hit = findActiveNote(id);
      if (!hit) {
        skipped++;
        continue;
      }
      hit.list.splice(hit.idx, 1);
      if (hit.scope === 'character' && hit.list.length === 0) {
        delete store.characters[hit.charKey];
      }
      retired++;
      changed = true;
    }

    for (const item of Array.isArray(update) ? update : []) {
      if (!item || typeof item !== 'object') {
        skipped++;
        continue;
      }
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const cleanText = typeof item.text === 'string' ? truncNote(item.text) : '';
      if (!id || !cleanText) {
        skipped++;
        continue;
      }
      const hit = findActiveNote(id);
      if (!hit) {
        skipped++;
        continue;
      }
      const existing = hit.list[hit.idx];
      let nextCat = existing.category;
      if (item.category !== undefined && item.category !== null && String(item.category).trim() !== '') {
        const candCat = String(item.category).trim().toLowerCase();
        const valid = hit.scope === 'account' ? ACCOUNT_CAT_SET.has(candCat) : CHARACTER_CAT_SET.has(candCat);
        if (!valid) {
          skipped++;
          continue;
        }
        nextCat = candCat;
      }
      hit.list[hit.idx] = {
        ...existing,
        category: nextCat,
        text: cleanText,
        source: isProtectedSource(existing.source) ? existing.source : 'compaction',
        updatedAt: nowIso,
      };
      updated++;
      changed = true;
    }

    for (const item of Array.isArray(add) ? add : []) {
      if (!item || typeof item !== 'object') {
        skipped++;
        continue;
      }
      const cleanText = typeof item.text === 'string' ? truncNote(item.text) : '';
      if (!cleanText) {
        skipped++;
        continue;
      }
      let resolved;
      try {
        resolved = resolveScopeAndCategory(item.scope, item.category);
      } catch {
        skipped++;
        continue;
      }
      if (resolved.scope === 'character') {
        if (!resolvedCharKey) {
          skipped++;
          continue;
        }
        if (item.charKey !== undefined && item.charKey !== null && normalizeCharKey(String(item.charKey)) !== resolvedCharKey) {
          skipped++;
          continue;
        }
      }

      const cap = resolved.scope === 'account' ? MAX_ACCOUNT_NOTES : MAX_CHARACTER_NOTES;
      const list = resolved.scope === 'account'
        ? store.account
        : (store.characters[resolvedCharKey] ||= []);

      const lower = cleanText.toLowerCase();
      const dupIdx = list.findIndex((n) => n.category === resolved.category && n.text.toLowerCase() === lower);
      if (dupIdx !== -1) {
        const existing = list[dupIdx];
        list[dupIdx] = {
          ...existing,
          text: cleanText,
          updatedAt: nowIso,
        };
        updated++;
        changed = true;
        continue;
      }

      if (list.length >= cap) {
        const evictIdx = findOldestEvictableIndex(list);
        if (evictIdx === -1) {
          skipped++;
          continue;
        }
        const [removed] = list.splice(evictIdx, 1);
        evicted.push(enrichNote(removed, {
          scope: resolved.scope,
          charKey: resolved.scope === 'character' ? resolvedCharKey : null,
          nowMs,
        }));
      }

      list.push({
        id: nextNoteId(store),
        category: resolved.category,
        text: cleanText,
        source: 'compaction',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      added++;
      changed = true;
    }

    if (changed) {
      store.memoryRev += 1;
      this._saveStore(store);
    }

    return {
      added,
      updated,
      retired,
      evicted,
      skipped,
      changed,
      memoryRev: store.memoryRev,
    };
  }
}

export function createCompanionMemory(opts = {}) {
  return new CompanionMemory(opts);
}
