// Centralized edition identity for the personal fork (`next`).
// Keeps `Forever AI Companion Next` isolated from upstream (`ForeverAICompanion`)
// across Windows install/data paths, single-instance ports, WoW addon folders,
// Voice Uplink, and Pixel Strip / Downlink framing.
// See docs/adr/0006-fork-edition-isolation.md.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EDITION = 'next';
export const EDITION_BADGE = 'NEXT';
export const DISPLAY_NAME = 'Forever AI Companion Next';
export const APP_ID = 'ForeverAICompanionNext';
export const DEV_APP_ID = `${APP_ID}-dev`;
export const ADDON_NAME = APP_ID;

// Tracked addon source folder in Git remains `addon/ForeverAICompanion/` so
// periodic `git merge main` from upstream stays low-conflict; assets.js and
// install.js map the emitted folder and .toc to ADDON_NAME at bundle/install time.
export const ADDON_SRC_DIR_NAME = 'ForeverAICompanion';
export const ADDON_SAVED_VARS = `${ADDON_NAME}_DB`;
export const ADDON_COMPARTMENT_FUNC = `${ADDON_NAME}_Toggle`;

export const EXE_NAME = `${APP_ID}.exe`;
export const TRAY_EXE_NAME = `${APP_ID}Tray.exe`;
export const BUNDLE_ID = 'io.github.nafisali.ForeverAICompanionNext';

export const BASE_PORT = 47465;
export const FRAME_MAGIC = 'FAIN';
// Other editions' valid Uplink magics ignored silently by Pixel Strip decoding
// so opening both companion windows side-by-side causes zero false read errors.
export const OTHER_EDITION_MAGICS = Object.freeze(['FAIC', 'AZIA']);

export const VOICE_NAME = APP_ID;
export const VOICE_VENDOR = DISPLAY_NAME;
// Dedicated SAPI 5 COM CLSID distinct from upstream's {DE6988DD-75DB-43E9-9021-43C884474FEE}.
export const VOICE_ENGINE_CLSID = '{4A9C7E12-6D3B-4F8A-9B21-7C5E3A8D1F04}';
export const VOICE_ENGINE_CLASS = `${APP_ID}.Tts.Engine`;
export const VOICE_ENGINE_DLL = `${APP_ID}Tts.dll`;
export const VOICE_ENGINE_ASSEMBLY = `${APP_ID}Tts, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null`;

// Disable upstream GitHub auto-updater and upstream legacy cleanup (`AzerothIA`,
// `ForeverAICompanion_S*`, `sig/`) so the fork can never self-overwrite with
// upstream or delete a co-installed upstream addon.
export const UPSTREAM_UPDATER_ENABLED = false;
export const LEGACY_MIGRATION_ENABLED = false;

// English-first default for the companion app on `next` (explicit config.json
// `language` — including `"auto"` for OS locale — or `FAIC_LANG` still overrides).
export const DEFAULT_LANGUAGE = 'en';

export const displayVersion = (version) => `${version}-${EDITION}`;

let cachedDevBuild;
export function readDevBuildInfo(cwd) {
  if (cachedDevBuild !== undefined) return cachedDevBuild;
  try {
    const opts = { cwd, encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).trim();
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], opts).trim();
    cachedDevBuild = branch || sha ? { branch: branch || null, sha: sha || null } : null;
  } catch {
    cachedDevBuild = null;
  }
  return cachedDevBuild;
}

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function getBuildGitSha(cwd = DEFAULT_ROOT) {
  if (typeof globalThis.__FAIC_GIT_SHA__ === 'string' && globalThis.__FAIC_GIT_SHA__.trim()) {
    return globalThis.__FAIC_GIT_SHA__.trim();
  }
  if (globalThis.__FAIC_GIT_SHA__ === null) return null;
  return readDevBuildInfo(cwd)?.sha || null;
}
