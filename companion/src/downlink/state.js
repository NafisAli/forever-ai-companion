// Atomic per-wowDir persistence for the Downlink Cursor and processed request ids.
// Stores { version: 2, wowDirs: { [normalizedWowDir]: { poolGen, overflowGen, nextSlot, maxWrittenSlot, writtenSlots, processed } } }
// and safely ignores legacy flat { nextSig, answers } state files on load.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';

const STATE_VERSION = 2;
const MAX_PROCESSED = 200;
let tmpSeq = 0;

export const stateFile = () => path.join(env.dataDir, 'state.json');

export function normalizeStateKey(wowDir) {
  const resolved = path.resolve(String(wowDir || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch {
    // On Windows a file being read can block rename for a moment: retry once.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    try {
      fs.renameSync(tmp, file);
    } catch (e2) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e2;
    }
  }
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

function nonNegInt(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function normalizeOverflowGen(value) {
  return Number.isInteger(value) && value >= 2 ? value : 0;
}

function normalizeWrittenSlots(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (Number.isInteger(item) && item >= 1 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function defaultEntry() {
  return {
    poolGen: 1,
    overflowGen: 0,
    nextSlot: 1,
    maxWrittenSlot: 0,
    writtenSlots: [],
    processed: [],
  };
}

function readAll(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && raw.wowDirs && typeof raw.wowDirs === 'object' && !Array.isArray(raw.wowDirs)) {
      return { ...raw.wowDirs };
    }
  } catch {
    // Missing, corrupt, or unreadable file: start fresh.
  }
  return {};
}

export function loadState(wowDir, file = stateFile()) {
  if (!wowDir) return defaultEntry();
  const wowDirs = readAll(file);
  const entry = wowDirs[normalizeStateKey(wowDir)];
  if (!entry || typeof entry !== 'object') return defaultEntry();
  const writtenSlots = normalizeWrittenSlots(entry.writtenSlots);
  let maxWrittenSlot = nonNegInt(entry.maxWrittenSlot, 0);
  for (const s of writtenSlots) {
    if (s > maxWrittenSlot) maxWrittenSlot = s;
  }
  return {
    poolGen: positiveInt(entry.poolGen, 1),
    overflowGen: normalizeOverflowGen(entry.overflowGen),
    nextSlot: positiveInt(entry.nextSlot, 1),
    maxWrittenSlot,
    writtenSlots,
    processed: Array.isArray(entry.processed)
      ? entry.processed.filter((id) => typeof id === 'string').slice(-MAX_PROCESSED)
      : [],
  };
}

export function saveState(wowDir, state, file = stateFile()) {
  if (!wowDir) throw new Error('saveState requires a wowDir');
  const wowDirs = readAll(file);
  const writtenSlots = normalizeWrittenSlots(state.writtenSlots);
  let maxWrittenSlot = nonNegInt(state.maxWrittenSlot, 0);
  for (const s of writtenSlots) {
    if (s > maxWrittenSlot) maxWrittenSlot = s;
  }
  const clean = {
    poolGen: positiveInt(state.poolGen, 1),
    overflowGen: normalizeOverflowGen(state.overflowGen),
    nextSlot: positiveInt(state.nextSlot, 1),
    maxWrittenSlot,
    writtenSlots,
    processed: Array.isArray(state.processed)
      ? state.processed.filter((id) => typeof id === 'string').slice(-MAX_PROCESSED)
      : [],
  };
  wowDirs[normalizeStateKey(wowDir)] = clean;
  writeAtomic(file, JSON.stringify({ version: STATE_VERSION, wowDirs }, null, 2) + '\n');
  return clean;
}
