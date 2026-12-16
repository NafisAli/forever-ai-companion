// Per-character raw game-state cache (`context-cache.json`).
// The addon sends changed sections with `hashes` and skips unchanged ones via
// `same: { section: hash }`; this module fills missing sections on Uplink
// requests and exposes raw cached/live lookups with freshness metadata for MCP.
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
