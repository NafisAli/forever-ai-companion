// Atomic per-wowDir persistence for the Downlink Cursor and processed request ids.
// Stores { version: 2, wowDirs: { [normalizedWowDir]: { poolGen, nextSlot, processed } } }
// and safely ignores legacy flat { nextSig, answers } state files on load.
import fs from 'node:fs';
import path from 'node:path';
import { env } from './config.js';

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

function defaultEntry() {
  return { poolGen: 1, nextSlot: 1, processed: [] };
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
  return {
    poolGen: positiveInt(entry.poolGen, 1),
    nextSlot: positiveInt(entry.nextSlot, 1),
    processed: Array.isArray(entry.processed)
      ? entry.processed.filter((id) => typeof id === 'string').slice(-MAX_PROCESSED)
      : [],
  };
}

export function saveState(wowDir, state, file = stateFile()) {
  if (!wowDir) throw new Error('saveState requires a wowDir');
  const wowDirs = readAll(file);
  const clean = {
    poolGen: positiveInt(state.poolGen, 1),
    nextSlot: positiveInt(state.nextSlot, 1),
    processed: Array.isArray(state.processed)
      ? state.processed.filter((id) => typeof id === 'string').slice(-MAX_PROCESSED)
      : [],
  };
  wowDirs[normalizeStateKey(wowDir)] = clean;
  writeAtomic(file, JSON.stringify({ version: STATE_VERSION, wowDirs }, null, 2) + '\n');
  return clean;
}
