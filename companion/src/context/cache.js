// Per-character raw game-state cache (`context-cache.json`).
// The addon sends changed sections with `hashes` and skips unchanged ones:
//  - legacy addons name them in `same: { section: hash }` (resolveContext);
//  - Context Sync addons send a Context Sync Token `sync` plus `gone`
//    (resolveSync, contract §1 in test/fixtures/context-sync/README.md).
// This module fills missing sections on Uplink requests and exposes raw
// cached/live lookups with freshness metadata for MCP.
//
// A cache entry is `{ hash, value, seenAt, synced }`. `synced` is sync
// bookkeeping only (an entry without it counts as synced): `value`/`seenAt`
// stay readable by readContextSection and WoW MCP whatever it says.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';

const cacheFile = () => path.join(env.dataDir, 'context-cache.json');

export function loadContextCache(file = cacheFile()) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

export function saveContextCache(cache, file = cacheFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cache));
}

export function extractSeenAt(value) {
  if (!value || typeof value !== 'object') return null;
  if (!Array.isArray(value) && typeof value.seenAt === 'string' && value.seenAt.trim()) {
    return value.seenAt.trim();
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && typeof item.seenAt === 'string' && item.seenAt.trim()) {
        return item.seenAt.trim();
      }
    }
  }
  return null;
}

// Completes req.context in place and stores the new sections.
// Returns the names of sections the addon skipped but we don't have.
export function resolveContext(req, cache, { now = new Date() } = {}) {
  if (!req.charKey) return [];
  const store = (cache[req.charKey] ||= {});
  const ctx = (req.context ||= {});
  const same = req.same || {};
  const missing = [];
  const stamp = now instanceof Date ? now.toISOString() : String(now || new Date().toISOString());
  for (const [name, hash] of Object.entries(same)) {
    const hit = store[name];
    if (hit && hit.hash === hash) ctx[name] = hit.value;
    else missing.push(name);
  }
  for (const [name, hash] of Object.entries(req.hashes || {})) {
    if (ctx[name] !== undefined && !(name in same)) {
      store[name] = {
        hash,
        value: ctx[name],
        seenAt: extractSeenAt(ctx[name]) || req.context?.localTime || stamp,
      };
    }
  }
  return missing;
}

const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// Context Sync Token over a skipped set `{ section: hash }`: Adler-32 of the
// canonical string `name=decimalHash;` (sorted by name, byte order), rendered
// as `%04x(b)%04x(a)`. The empty set is "00000001".
export function contextSyncToken(skipped = {}) {
  const canonical = Object.keys(skipped)
    .sort(byteOrder)
    .map((name) => `${name}=${String(skipped[name])};`)
    .join('');
  let a = 1;
  let b = 0;
  for (const byte of Buffer.from(canonical, 'utf8')) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const hex = (n) => n.toString(16).padStart(4, '0');
  return hex(b) + hex(a);
}

// Resolves a request that carries a Context Sync Token (`req.sync`) in place.
// Returns `{ matched, filled }`: on a match `req.context` is completed from the
// synced entries the addon skipped and `req.same` is derived from them for
// downstream code (compactor, WoW MCP, the ack's `delta`); on a mismatch every
// entry of the character is marked unsynced and the request stays incomplete.
export function resolveSync(req, cache, { now = new Date() } = {}) {
  if (!req.charKey) return { matched: false, filled: [] };
  const store = (cache[req.charKey] ||= {});
  const ctx = (req.context ||= {});
  const stamp = now instanceof Date ? now.toISOString() : String(now || new Date().toISOString());
  const hashes = req.hashes || {};

  for (const [name, hash] of Object.entries(hashes)) {
    if (ctx[name] !== undefined) {
      store[name] = {
        hash,
        value: ctx[name],
        seenAt: extractSeenAt(ctx[name]) || req.context?.localTime || stamp,
        synced: true,
      };
    }
  }
  const gone = Array.isArray(req.gone) ? req.gone : [];
  for (const name of gone) if (store[name]) store[name].synced = false;

  const goneSet = new Set(gone);
  const candidates = {};
  for (const [name, entry] of Object.entries(store)) {
    if (entry?.synced === false || entry?.hash === undefined) continue;
    if (name in ctx || goneSet.has(name)) continue;
    candidates[name] = entry.hash;
  }

  if (contextSyncToken(candidates) !== req.sync) {
    for (const entry of Object.values(store)) if (entry) entry.synced = false;
    return { matched: false, filled: [] };
  }
  const filled = Object.keys(candidates);
  for (const name of filled) ctx[name] = store[name].value;
  if (filled.length) req.same = candidates;
  return { matched: true, filled };
}

// Reads one raw section from live `req.context` or `contextCache[charKey]` and
// reports honest freshness metadata (`live` | `cached` | `not yet scanned`).
export function readContextSection({
  section,
  charKey = null,
  context = null,
  same = null,
  contextCache = null,
  now = new Date(),
} = {}) {
  const cacheEntry = charKey && contextCache?.[charKey]?.[section] ? contextCache[charKey][section] : null;
  const nowIso = now instanceof Date ? now.toISOString() : String(now || new Date().toISOString());

  if (context && Object.hasOwn(context, section) && context[section] !== undefined) {
    const val = context[section];
    const fromSame = Boolean(same && Object.hasOwn(same, section));
    if (fromSame) {
      return {
        value: val,
        source: 'cached',
        seenAt: extractSeenAt(val) || cacheEntry?.seenAt || context?.localTime || null,
      };
    }
    return {
      value: val,
      source: 'live',
      seenAt: extractSeenAt(val) || context?.localTime || cacheEntry?.seenAt || nowIso,
    };
  }

  if (cacheEntry && cacheEntry.value !== undefined) {
    return {
      value: cacheEntry.value,
      source: 'cached',
      seenAt: extractSeenAt(cacheEntry.value) || cacheEntry.seenAt || null,
    };
  }

  return {
    value: null,
    source: 'not yet scanned',
    seenAt: null,
  };
}
