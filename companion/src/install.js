// Installs the addon into WoW Forever and delegates Slot Pool creation / reset
// to downlink.js. WoW must be fully restarted after slots/ is newly created:
// it only discovers files that exist when it starts.
//
// Subsequent Lua-only updates write only top-level addon source files (*.lua,
// .toc) and never touch slots/, so they need only /reload.
//
// Legacy installs (AzerothIA* before the rename, or ForeverAICompanion_S01..S50
// and ForeverAICompanion/sig/ from the mailbox transport) are cleaned up once
// WoW is closed (finishLegacyMigration).
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_NAME, LEGACY_NAME, wowPaths } from './config.js';
import { LEGACY_MIGRATION_ENABLED } from './identity.js';
import { addonFiles } from './assets.js';
import { isWowRunning } from './detect.js';
import { POOL_SIZE, ensurePool, isPoolReady, resetPool } from './downlink/pool.js';
import { migrateSavedVariables } from './migrate.js';

export const TOC_NAME = `${ADDON_NAME}.toc`;

export function addonVersion(tocText) {
  return (String(tocText || '').match(/^## Version:\s*(.+)$/m) || [])[1]?.trim() || null;
}

// Version of the bundled addon files.
export const bundledAddonVersion = (files = addonFiles()) => addonVersion(files[TOC_NAME]);

// Version of the installed addon, or null when the current addon is not there
// (also when only the addon under the previous name is: it needs installing).
export function installedAddonVersion(wowDir) {
  const toc = path.join(wowPaths(wowDir).addonDir, TOC_NAME);
  return fs.existsSync(toc) ? addonVersion(fs.readFileSync(toc, 'utf8')) : null;
}

export function isAddonInstalled(wowDir, { poolSize = POOL_SIZE } = {}) {
  const p = wowPaths(wowDir);
  return fs.existsSync(path.join(p.addonDir, TOC_NAME)) && isPoolReady(wowDir, { poolSize });
}

// Legacy folders to clean up once WoW is closed:
//   - AzerothIA / AzerothIA_S01..S50 (before the rename)
//   - ForeverAICompanion_S01..S50 (retired LoadOnDemand mailbox slots)
//   - ForeverAICompanion/sig (retired .wav signal & beacon files)
const LEGACY_RENAMED_FOLDER = new RegExp(`^${LEGACY_NAME}(_S\\d+)?$`, 'i');
const LEGACY_SLOT_FOLDER = new RegExp(`^${ADDON_NAME}_S\\d+$`, 'i');

export function legacyAddonFolders(wowDir) {
  if (!LEGACY_MIGRATION_ENABLED) return [];
  const p = wowPaths(wowDir);
  let names = [];
  try { names = fs.readdirSync(p.addons); } catch { /* no AddOns folder */ }
  const found = names
    .filter((n) => LEGACY_RENAMED_FOLDER.test(n) || LEGACY_SLOT_FOLDER.test(n))
    .map((n) => path.join(p.addons, n));
  if (fs.existsSync(p.sigDir)) {
    found.push(p.sigDir);
  }
  return found;
}

export const hasLegacyAddon = (wowDir) => legacyAddonFolders(wowDir).length > 0;

// Removes retired legacy addon folders and sig/ (best effort). Returns true when
// nothing of them is left. Never call while the game runs: it may have them loaded.
export function removeLegacyAddon(wowDir) {
  let left = 0;
  for (const dir of legacyAddonFolders(wowDir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { left++; }
  }
  return left === 0 && !hasLegacyAddon(wowDir);
}

// Copies saved chats from the previous addon name and, when the game is closed,
// removes legacy AzerothIA*, ForeverAICompanion_S01..S50, and sig/ directories.
// Safe to call often. wowRunning: true / false, or undefined to check.
export function finishLegacyMigration(wowDir, { wowRunning, log = () => {} } = {}) {
  if (!hasLegacyAddon(wowDir)) return true;
  const copied = migrateSavedVariables(wowDir);
  if (copied.length) log(`Saved chats and settings copied to the new addon name (${copied.length} file${copied.length === 1 ? '' : 's'}).`);
  if (wowRunning ?? isWowRunning({ unknown: true })) return false; // the running game may still use them
  const removed = removeLegacyAddon(wowDir);
  log(removed ? 'Removed legacy addon folders and signal files.' : 'Could not remove every legacy addon folder yet; will retry.');
  return removed;
}

function isSafeAddonRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === 'slots')) return false;
  return true;
}

// Copies addon source & asset files (including subfolders and binary assets)
// while strictly excluding slots/, preserving live /reload updates while WoW runs.
export function writeAddonFiles(wowDir, files = addonFiles()) {
  const p = wowPaths(wowDir);
  const addonRoot = path.resolve(p.addonDir);
  fs.mkdirSync(addonRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    if (!isSafeAddonRelPath(relPath)) continue;
    const parts = relPath.replace(/\\/g, '/').split('/');
    const dest = path.resolve(addonRoot, ...parts);
    if (!dest.startsWith(addonRoot + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      fs.writeFileSync(dest, content);
    } else {
      fs.writeFileSync(dest, String(content), 'utf8');
    }
  }
}

// Deletes .lua/.xml files in the installed addon folder that the bundle no longer
// ships (e.g. root copies left behind when files moved into core/ or transport/),
// then removes folders that ended up empty. Never enters slots/ (any case), never
// follows links, never touches other file types or anything outside the addon
// folder. Returns the removed file paths.
export function pruneStaleAddonFiles(wowDir, files = addonFiles()) {
  const addonRoot = path.resolve(wowPaths(wowDir).addonDir);
  const bundled = new Set(Object.keys(files).map((rel) => rel.replace(/\\/g, '/').toLowerCase()));
  const removed = [];
  const walk = (dir, relDir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'slots') continue;
        walk(full, rel);
        try { fs.rmdirSync(full); } catch { /* not empty (or in use): keep it */ }
      } else if (entry.isFile() && /\.(lua|xml)$/i.test(entry.name) && !bundled.has(rel.toLowerCase())) {
        try { fs.rmSync(full); removed.push(full); } catch { /* locked: try again next update */ }
      }
    }
  };
  walk(addonRoot, '');
  return removed;
}

// Only a full bundle (it carries the toc) may prune; a partial map would look like
// "everything else is stale".
const pruneIfFullBundle = (wowDir, files) => {
  if (files && TOC_NAME in files) pruneStaleAddonFiles(wowDir, files);
};

export function install(cfg, {
  wowDir = cfg.wowDir,
  files = addonFiles(),
  log = console.log,
  resetState = true,
  wowRunning,
  stateFile,
  poolSize = POOL_SIZE,
} = {}) {
  const p = wowPaths(wowDir);
  fs.mkdirSync(p.addons, { recursive: true });
  fs.mkdirSync(p.screenshots, { recursive: true });

  writeAddonFiles(wowDir, files);
  pruneIfFullBundle(wowDir, files);

  const running = wowRunning ?? isWowRunning({ unknown: true });
  const hadPool = isPoolReady(wowDir, { poolSize });
  if (running || !resetState) {
    // Non-destructive while WoW is running (or when resetState is false):
    // never truncate live slots.
    ensurePool(wowDir, { poolSize });
  } else {
    resetPool(wowDir, { stateFile, poolSize, log });
  }

  finishLegacyMigration(wowDir, { wowRunning: running, log });
  log(`Addon installed in: ${p.addonDir}`);
  return { ...p, poolCreated: !hadPool };
}

// Installs the addon when it is missing but legacy addon folders exist (upgrade
// from AzerothIA* or from mailbox S01..S50/sig/), updates top-level source files
// without touching slots/, and finishes legacy cleanup once WoW exits.
// Returns true when the addon is ready.
export function ensureAddon(cfg, {
  wowDir = cfg.wowDir,
  files = addonFiles(),
  log = () => {},
  wowRunning,
  stateFile,
  poolSize = POOL_SIZE,
} = {}) {
  const bundled = bundledAddonVersion(files);
  const running = wowRunning ?? isWowRunning({ unknown: true });
  if (!isAddonInstalled(wowDir, { poolSize })) {
    const hasToc = fs.existsSync(path.join(wowPaths(wowDir).addonDir, TOC_NAME));
    if (!hasLegacyAddon(wowDir) && !hasToc) return false;
    install(cfg, { wowDir, files, log, resetState: !running, wowRunning: running, stateFile, poolSize });
    log(`Addon ${bundled} installed with Metric Font Downlink slot pool.`);
    return true;
  }
  if (installedAddonVersion(wowDir) !== bundled) {
    writeAddonFiles(wowDir, files);
    pruneIfFullBundle(wowDir, files);
    log(`Addon updated to ${bundled}`);
  }
  finishLegacyMigration(wowDir, { wowRunning: running, log });
  return true;
}

export function uninstall(cfg, wowDir = cfg.wowDir) {
  const p = wowPaths(wowDir);
  fs.rmSync(p.addonDir, { recursive: true, force: true });
  removeLegacyAddon(wowDir);
}
