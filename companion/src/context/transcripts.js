// Local per-character transcript store for restoring Chats after a SavedVariables wipe (#54).
// See docs/adr/0020-savedvariables-wipe-chat-restore.md.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';
import { lzwCompress } from '../downlink/codec.js';
import { SOFT_WIRE_CAP } from '../downlink/frame.js';
import { writeAtomic } from '../downlink/state.js';
import { isKnownPersona } from './personas.js';

export const TRANSCRIPTS_VERSION = 1;
export const MAX_CHATS_PER_CHAR = 60;
export const MAX_MESSAGES_PER_CHAT = 40;
export const MAX_MSG_CHARS = 2000;
export const MAX_FORGOTTEN_PER_CHAR = 200;
export const MAX_KNOWN_TOKENS_PER_CHAR = 20;
export const RESTORE_MAX_RAW_BYTES = 24000;
export const RESTORE_MAX_WIRE_BYTES = SOFT_WIRE_CAP - 128;

export const transcriptsFile = () => path.join(env.dataDir, 'transcripts.json');

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const trunc = (s, max) => {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  let end = max;
  // Avoid splitting a UTF-16 surrogate pair (would emit a lone surrogate in JSON).
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  }
  return s.slice(0, end);
};
const safeKey = (k) => (typeof k === 'string' && k.trim() && k !== '__proto__' && k !== 'constructor' && k !== 'prototype' ? k.trim() : null);

function sanitizeEffort(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || clean.toLowerCase() === 'default') return null;
  return trunc(clean, 40);
}

function sanitizeProactive(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (typeof raw.kind === 'string' && raw.kind) out.kind = trunc(raw.kind, 40);
  if (typeof raw.key === 'string' && raw.key) out.key = trunc(raw.key, 120);
  return Object.keys(out).length ? out : null;
}

function sanitizeMessage(m, fallbackTs) {
  if (!isPlainObject(m) || typeof m.id !== 'string' || !m.id) return null;
  const proactive = sanitizeProactive(m.proactive);
  return {
    id: trunc(m.id, 80),
    question: trunc(String(m.question || ''), MAX_MSG_CHARS),
    status: m.status === 'cancelled' ? 'cancelled' : 'done',
    t: Number.isFinite(m.t) ? m.t : fallbackTs,
    ...(typeof m.answer === 'string' && m.answer ? { answer: trunc(m.answer, MAX_MSG_CHARS) } : {}),
    ...(typeof m.summary === 'string' && m.summary ? { summary: trunc(m.summary, 200) } : {}),
    ...(proactive ? { proactive } : {}),
    ...(typeof m.milestone === 'string' && m.milestone ? { milestone: trunc(m.milestone, 120) } : {}),
  };
}

function defaultData() {
  return { version: TRANSCRIPTS_VERSION, characters: {} };
}

function defaultCharBucket() {
  return {
    assistant: null,
    chats: {},
    forgotten: [],
    restoredTokens: [],
  };
}

function normalizeCharBucket(raw) {
  const b = defaultCharBucket();
  if (!isPlainObject(raw)) return b;
  const fallbackTs = Math.floor(Date.now() / 1000);
  if (isKnownPersona(raw.assistant)) b.assistant = raw.assistant;
  if (isPlainObject(raw.chats)) {
    for (const [id, c] of Object.entries(raw.chats)) {
      const cid = safeKey(id);
      if (!cid || !isPlainObject(c)) continue;
      const msgs = Array.isArray(c.messages)
        ? c.messages.map((m) => sanitizeMessage(m, fallbackTs)).filter(Boolean).slice(-MAX_MESSAGES_PER_CHAT)
        : [];
      const effort = sanitizeEffort(c.effort);
      b.chats[cid] = {
        id: cid,
        title: trunc(String(c.title || ''), 60) || 'Chat',
        ...(c.fieldNotes ? { fieldNotes: true, pinned: true, proactive: true } : {}),
        ...(typeof c.charKey === 'string' ? { charKey: c.charKey } : {}),
        ...(typeof c.icon === 'string' && c.icon.startsWith('Interface\\Icons\\') ? { icon: c.icon } : {}),
        ...(typeof c.iconAuto === 'string' && c.iconAuto.startsWith('Interface\\Icons\\') ? { iconAuto: c.iconAuto } : {}),
        ...(c.iconManual ? { iconManual: true } : {}),
        ...(effort ? { effort } : {}),
        created: Number.isFinite(c.created) ? c.created : fallbackTs,
        updated: Number.isFinite(c.updated) ? c.updated : fallbackTs,
        messages: msgs,
      };
    }
    const ids = Object.keys(b.chats);
    if (ids.length > MAX_CHATS_PER_CHAR) {
      const removable = ids
        .filter((id) => !b.chats[id]?.fieldNotes)
        .sort((a, z) => (b.chats[a]?.updated || 0) - (b.chats[z]?.updated || 0));
      while (Object.keys(b.chats).length > MAX_CHATS_PER_CHAR && removable.length > 0) {
        delete b.chats[removable.shift()];
      }
    }
  }
  if (Array.isArray(raw.forgotten)) {
    b.forgotten = [...new Set(raw.forgotten.filter((x) => typeof x === 'string' && x && !x.startsWith('fn:')))].slice(-MAX_FORGOTTEN_PER_CHAR);
  }
  if (Array.isArray(raw.restoredTokens)) {
    b.restoredTokens = [...new Set(raw.restoredTokens.filter((x) => typeof x === 'string' && x))].slice(-MAX_KNOWN_TOKENS_PER_CHAR);
  }
  return b;
}

export function createTranscriptStore({
  file = undefined,
  now = () => Math.floor(Date.now() / 1000),
  log = () => {},
} = {}) {
  const isDefaultFile = file === undefined;
  const resolveFile = () => (typeof file === 'function' ? file() : (file ?? transcriptsFile()));
  const blockedByTestGuard = () => Boolean(isDefaultFile && process.env.NODE_TEST_CONTEXT);

  let cache = null;
  let cacheFile = null;

  function load() {
    if (blockedByTestGuard()) return defaultData();
    const p = resolveFile();
    if (!p) return defaultData();
    if (cache && cacheFile === p) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const data = defaultData();
      if (isPlainObject(raw?.characters)) {
        for (const [ck, bucket] of Object.entries(raw.characters)) {
          const k = safeKey(ck);
          if (k) data.characters[k] = normalizeCharBucket(bucket);
        }
      }
      cache = data;
      cacheFile = p;
      return data;
    } catch {
      const data = defaultData();
      cache = data;
      cacheFile = p;
      return data;
    }
  }

  function save(data) {
    if (blockedByTestGuard()) return false;
    const p = resolveFile();
    if (!p) return false;
    try {
      writeAtomic(p, JSON.stringify(data, null, 2) + '\n');
      cache = data;
      cacheFile = p;
      return true;
    } catch (e) {
      // Invalidate in-memory cache so future reads do not diverge from disk.
      cache = null;
      cacheFile = null;
      try { log(`Could not write transcripts.json: ${e.message}`); } catch { /* ignore */ }
      return false;
    }
  }

  function ensureChar(data, charKey) {
    const ck = safeKey(charKey);
    if (!ck) return null;
    if (!data.characters[ck]) data.characters[ck] = defaultCharBucket();
    return data.characters[ck];
  }

  function migrateLegacyBucket(data, ck, lk) {
    if (!ck || !lk || lk === ck || !data.characters[lk]) return;
    const oldBucket = data.characters[lk];
    const dst = ensureChar(data, ck);
    if (!dst.assistant && oldBucket.assistant) dst.assistant = oldBucket.assistant;
    for (const [id, chat] of Object.entries(oldBucket.chats)) {
      if (!dst.chats[id] && !dst.forgotten.includes(id)) {
        dst.chats[id] = { ...chat, charKey: ck };
      }
    }
    for (const fid of oldBucket.forgotten) {
      if (!dst.forgotten.includes(fid)) dst.forgotten.push(fid);
    }
    dst.forgotten = dst.forgotten.slice(-MAX_FORGOTTEN_PER_CHAR);
    for (const tok of oldBucket.restoredTokens || []) {
      if (!dst.restoredTokens.includes(tok)) dst.restoredTokens.push(tok);
    }
    dst.restoredTokens = dst.restoredTokens.slice(-MAX_KNOWN_TOKENS_PER_CHAR);
    delete data.characters[lk];
  }

  function resolveBucket(data, charKey, legacyCharKey) {
    const ck = safeKey(charKey);
    const lk = safeKey(legacyCharKey);
    const hasChats = (b) => Boolean(b && Object.keys(b.chats).length > 0);
    const cb = ck ? data.characters[ck] : null;
    const lb = (lk && lk !== ck) ? data.characters[lk] : null;
    if (cb && hasChats(cb)) return cb;
    if (lb && hasChats(lb)) return lb;
    return cb || lb || null;
  }

  function pruneChats(bucket) {
    const ids = Object.keys(bucket.chats);
    if (ids.length <= MAX_CHATS_PER_CHAR) return;
    const removable = ids
      .filter((id) => !bucket.chats[id]?.fieldNotes)
      .sort((a, b) => (bucket.chats[a]?.updated || 0) - (bucket.chats[b]?.updated || 0));
    while (Object.keys(bucket.chats).length > MAX_CHATS_PER_CHAR && removable.length > 0) {
      delete bucket.chats[removable.shift()];
    }
  }

  function recordTurn({
    charKey,
    legacyCharKey = null,
    chatId,
    title = null,
    fieldNotes = false,
    assistant = null,
    icon = null,
    iconAuto = null,
    iconManual = null,
    topicIcon = null,
    effort = undefined,
    message = null,
  } = {}) {
    if (blockedByTestGuard()) return false;
    const ck = safeKey(charKey);
    const lk = safeKey(legacyCharKey);
    const cid = safeKey(chatId);
    if (!ck || !cid || !isPlainObject(message) || typeof message.id !== 'string' || !message.id) return false;
    const data = load();
    // Migrate legacy character bucket forward on first write under a new CharKey.
    migrateLegacyBucket(data, ck, lk);

    const bucket = ensureChar(data, ck);
    if (bucket.forgotten.includes(cid)) return false;
    if (isKnownPersona(assistant)) bucket.assistant = assistant;

    const ts = Number.isFinite(message.t) ? message.t : now();
    const isFieldNotes = Boolean(fieldNotes || cid.startsWith('fn:'));
    let chat = bucket.chats[cid];
    if (!chat) {
      chat = {
        id: cid,
        title: trunc(String(title || (isFieldNotes ? 'Field Notes' : 'Chat')), 60),
        ...(isFieldNotes ? { fieldNotes: true, pinned: true, proactive: true } : {}),
        charKey: ck,
        created: ts,
        updated: ts,
        messages: [],
      };
      bucket.chats[cid] = chat;
    }
    if (title && !isFieldNotes) chat.title = trunc(String(title), 60);
    if (iconManual === false && chat.iconManual) {
      delete chat.iconManual;
      if (chat.iconAuto) chat.icon = chat.iconAuto;
      else delete chat.icon;
    }
    if (typeof icon === 'string' && icon.startsWith('Interface\\Icons\\')) {
      chat.icon = icon;
      chat.iconManual = true;
    } else if (!chat.iconManual && typeof topicIcon === 'string' && topicIcon.startsWith('Interface\\Icons\\')) {
      chat.icon = topicIcon;
      chat.iconAuto = topicIcon;
    } else if (!chat.iconManual && !chat.icon && typeof iconAuto === 'string' && iconAuto.startsWith('Interface\\Icons\\')) {
      chat.icon = iconAuto;
      chat.iconAuto = iconAuto;
    }
    if (effort !== undefined) {
      const cleanEffort = sanitizeEffort(effort);
      if (cleanEffort) chat.effort = cleanEffort;
      else delete chat.effort;
    }
    chat.updated = Math.max(chat.updated || 0, ts);

    const cleanMsg = sanitizeMessage(message, ts);
    if (!cleanMsg) return false;
    const existingIdx = chat.messages.findIndex((m) => m.id === cleanMsg.id);
    if (existingIdx >= 0) chat.messages[existingIdx] = cleanMsg;
    else chat.messages.push(cleanMsg);
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages = chat.messages.slice(-MAX_MESSAGES_PER_CHAT);
    }

    pruneChats(bucket);
    return save(data);
  }

  function recordForget(charKey, chatIds = [], legacyCharKey = null) {
    if (blockedByTestGuard()) return [];
    const ck = safeKey(charKey);
    const lk = safeKey(legacyCharKey);
    if (!ck || !Array.isArray(chatIds) || chatIds.length === 0) return [];
    const data = load();
    // Preserve pre-wipe legacy chats when forget arrives before the first new-key turn.
    migrateLegacyBucket(data, ck, lk);
    const bucket = ensureChar(data, ck);
    const forgottenNow = [];
    for (const rawId of chatIds) {
      const cid = safeKey(rawId);
      if (!cid || cid.startsWith('fn:')) continue;
      if (!bucket.forgotten.includes(cid)) bucket.forgotten.push(cid);
      if (bucket.chats[cid]) delete bucket.chats[cid];
      forgottenNow.push(cid);
    }
    bucket.forgotten = bucket.forgotten.slice(-MAX_FORGOTTEN_PER_CHAR);
    if (forgottenNow.length > 0) save(data);
    return forgottenNow;
  }

  function recordChatMeta(charKey, chatsMeta = [], legacyCharKey = null) {
    if (blockedByTestGuard()) return false;
    const ck = safeKey(charKey);
    if (!ck || !Array.isArray(chatsMeta) || chatsMeta.length === 0) return false;
    const data = load();
    const bucket = resolveBucket(data, ck, legacyCharKey);
    if (!bucket) return false;
    let changed = false;
    for (const meta of chatsMeta) {
      if (!isPlainObject(meta)) continue;
      const cid = safeKey(meta.id);
      const chat = cid && bucket.chats[cid];
      if (!chat) continue;
      if (typeof meta.icon === 'string' && meta.icon.startsWith('Interface\\Icons\\') && chat.icon !== meta.icon) {
        chat.icon = meta.icon;
        changed = true;
      }
      if (meta.iconManual === true && !chat.iconManual) {
        chat.iconManual = true;
        changed = true;
      } else if (meta.iconManual === false && chat.iconManual) {
        delete chat.iconManual;
        changed = true;
      }
    }
    if (changed) save(data);
    return changed;
  }

  function shouldRestore(charKey, legacyCharKey, dbToken, dbFresh) {
    if (!dbFresh || typeof dbToken !== 'string' || !dbToken.trim()) return false;
    if (blockedByTestGuard()) return false;
    const data = load();
    const bucket = resolveBucket(data, charKey, legacyCharKey);
    if (!bucket) return false;
    if (bucket.restoredTokens.includes(dbToken)) return false;
    const forgotten = new Set(bucket.forgotten);
    return Object.values(bucket.chats).some((c) => !forgotten.has(c.id) && Array.isArray(c.messages) && c.messages.length > 0);
  }

  function getRestoreBundle(charKey, legacyCharKey, {
    maxChats = 16,
    maxMessages = MAX_MESSAGES_PER_CHAT,
    maxChars = MAX_MSG_CHARS,
    excludeIds = null,
    excludeFieldNotesMsgIds = null,
  } = {}) {
    if (blockedByTestGuard()) return { assistant: null, chats: [] };
    const data = load();
    const ck = safeKey(charKey);
    const bucket = resolveBucket(data, ck, legacyCharKey);
    if (!bucket) return { assistant: null, chats: [] };
    const forgotten = new Set(bucket.forgotten);
    const excludedChats = new Set(Array.isArray(excludeIds) ? excludeIds.filter((x) => typeof x === 'string' && x) : []);
    const excludedFnMsgs = new Set(Array.isArray(excludeFieldNotesMsgIds) ? excludeFieldNotesMsgIds.filter((x) => typeof x === 'string' && x) : []);
    const list = Object.values(bucket.chats)
      .filter((c) => {
        if (forgotten.has(c.id)) return false;
        if (!c.fieldNotes && excludedChats.has(c.id)) return false;
        if (!Array.isArray(c.messages) || c.messages.length === 0) return false;
        if (c.fieldNotes && excludedFnMsgs.size > 0) {
          return c.messages.some((m) => !excludedFnMsgs.has(m.id));
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.fieldNotes) !== Boolean(b.fieldNotes)) return a.fieldNotes ? -1 : 1;
        return (b.updated || 0) - (a.updated || 0);
      })
      .slice(0, Math.max(0, maxChats))
      .map((c) => {
        const msgs = (c.fieldNotes && excludedFnMsgs.size > 0)
          ? c.messages.filter((m) => !excludedFnMsgs.has(m.id))
          : c.messages;
        return {
          id: c.id,
          title: c.title,
          ...(c.fieldNotes ? { fieldNotes: true, pinned: true, proactive: true, charKey: ck || c.charKey } : {}),
          ...(c.icon ? { icon: c.icon } : {}),
          ...(c.iconAuto ? { iconAuto: c.iconAuto } : {}),
          ...(c.iconManual ? { iconManual: true } : {}),
          ...(c.effort ? { effort: c.effort } : {}),
          created: c.created,
          updated: c.updated,
          messages: msgs.slice(-maxMessages).map((m) => ({
            id: m.id,
            question: trunc(m.question || '', maxChars),
            status: m.status || 'done',
            t: m.t,
            ...(m.answer ? { answer: trunc(m.answer, maxChars) } : {}),
            ...(m.summary ? { summary: trunc(m.summary, 200) } : {}),
            ...(m.proactive ? { proactive: m.proactive } : {}),
            ...(m.milestone ? { milestone: m.milestone } : {}),
          })),
        };
      });
    return { assistant: bucket.assistant || null, chats: list };
  }

  function markTokenRestored(charKey, legacyCharKey, dbToken) {
    if (blockedByTestGuard()) return;
    if (typeof dbToken !== 'string' || !dbToken.trim()) return;
    const data = load();
    const bucket = resolveBucket(data, charKey, legacyCharKey);
    if (!bucket) return;
    if (!bucket.restoredTokens.includes(dbToken)) {
      bucket.restoredTokens.push(dbToken);
      bucket.restoredTokens = bucket.restoredTokens.slice(-MAX_KNOWN_TOKENS_PER_CHAR);
      save(data);
    }
  }

  return {
    recordTurn,
    recordForget,
    recordChatMeta,
    shouldRestore,
    getRestoreBundle,
    markTokenRestored,
    getFile: resolveFile,
    clearCache: () => { cache = null; cacheFile = null; },
  };
}

// Greedily packs restored chats into independent single-frame CONTROL(restore) payloads
// under RESTORE_MAX_RAW_BYTES and RESTORE_MAX_WIRE_BYTES (leaving margin for ts/gen added
// by downlink.sendControl beneath Downlink's 32 KB raw / 6 KB wire caps).
export function packRestoreFrames(bundle, {
  dbToken,
  maxSlots = 16,
  maxRawBytes = RESTORE_MAX_RAW_BYTES,
  maxWireBytes = RESTORE_MAX_WIRE_BYTES,
} = {}) {
  const chats = Array.isArray(bundle?.chats) ? bundle.chats : [];
  if (!chats.length || !dbToken) return [];

  const fitsFrame = (chatsList) => {
    const rawBuf = Buffer.from(JSON.stringify({
      ts: 1999999999,
      gen: 999999,
      kind: 'restore',
      dbToken,
      part: 99,
      total: 99,
      chats: chatsList,
    }), 'utf8');
    if (rawBuf.length > maxRawBytes) return false;
    if (rawBuf.length <= maxWireBytes) return true;
    return lzwCompress(rawBuf).length <= maxWireBytes;
  };

  const shrinkChatToFit = (chat) => {
    if (fitsFrame([chat])) return chat;
    const msgs = [...(chat.messages || [])];
    while (msgs.length > 1 && !fitsFrame([{ ...chat, messages: msgs }])) {
      msgs.shift();
    }
    let candidate = { ...chat, messages: msgs };
    if (fitsFrame([candidate])) return candidate;
    if (msgs.length === 1) {
      let m = { ...msgs[0] };
      let limit = Math.max(m.answer?.length || 0, m.question?.length || 0);
      while (limit > 120 && !fitsFrame([{ ...candidate, messages: [m] }])) {
        limit = Math.max(120, Math.floor(limit / 2));
        m = {
          ...m,
          question: trunc(m.question || '', limit),
          ...(m.answer ? { answer: trunc(m.answer, limit) } : {}),
          ...(m.summary ? { summary: trunc(m.summary, Math.min(limit, 200)) } : {}),
        };
      }
      candidate = { ...candidate, messages: [m] };
    }
    return fitsFrame([candidate]) ? candidate : null;
  };

  const frameGroups = [];
  let cur = [];

  for (const chat of chats) {
    const fitChat = shrinkChatToFit(chat);
    if (!fitChat) continue;
    const candidate = [...cur, fitChat];
    if (cur.length > 0 && !fitsFrame(candidate)) {
      frameGroups.push(cur);
      if (frameGroups.length >= maxSlots) break;
      cur = [fitChat];
    } else {
      cur = candidate;
    }
  }
  if (cur.length > 0 && frameGroups.length < maxSlots) {
    frameGroups.push(cur);
  }

  const total = frameGroups.length;
  return frameGroups.map((group, idx) => ({
    kind: 'restore',
    dbToken,
    part: idx + 1,
    total,
    chats: group,
  }));
}

let defaultStore = null;
export function getTranscriptStore() {
  if (!defaultStore) defaultStore = createTranscriptStore();
  return defaultStore;
}
