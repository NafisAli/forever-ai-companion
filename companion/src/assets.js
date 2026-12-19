// Files the app needs at runtime. In development they are read from disk;
// scripts/build.js replaces this whole module with embedded copies so the
// packaged ForeverAICompanion.exe is self-contained.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_NAME, ADDON_SRC, ROOT } from './config.js';
import { ADDON_COMPARTMENT_FUNC, ADDON_SAVED_VARS, ADDON_SRC_DIR_NAME, DISPLAY_NAME } from './identity.js';

const SOURCE_TOC_NAME = `${ADDON_SRC_DIR_NAME}.toc`;
const TARGET_TOC_NAME = `${ADDON_NAME}.toc`;
const TEXT_EXTS = new Set(['.lua', '.toc', '.xml', '.txt', '.md']);

export function transformAddonToc(tocText) {
  return String(tocText)
    .replace(/^## Title:.*$/m, `## Title: ${DISPLAY_NAME}`)
    .replace(/^## Author:.*$/m, `## Author: ${DISPLAY_NAME}`)
    .replace(/^## SavedVariables:.*$/m, `## SavedVariables: ${ADDON_SAVED_VARS}`)
    .replace(/^## AddonCompartmentFunc:.*$/m, `## AddonCompartmentFunc: ${ADDON_COMPARTMENT_FUNC}`);
}

// { "ForeverAICompanionNext.toc": "...", "Core.lua": "...", "transport/Live.lua": "...", ... }
export function addonFiles(srcDir = ADDON_SRC) {
  const out = {};
  function walk(dir, relPrefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === '.DS_Store') continue;
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'slots') continue;
        const nextPrefix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        walk(path.join(dir, entry.name), nextPrefix);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXTS.has(ext)) {
        const raw = fs.readFileSync(full, 'utf8');
        if (rel === SOURCE_TOC_NAME) {
          out[TARGET_TOC_NAME] = transformAddonToc(raw);
        } else {
          out[rel] = raw;
        }
      } else {
        out[rel] = fs.readFileSync(full);
      }
    }
  }
  walk(srcDir, '');
  return out;
}

export function uiHtml() {
  return fs.readFileSync(path.join(ROOT, 'src', 'app', 'ui.html'), 'utf8');
}

// The test character: a Spanish client for Spanish, an English one otherwise,
// so the AI test answers in the app's language.
export function sampleContext(lang = 'en') {
  const file = lang === 'es' ? 'sample-context.json' : 'sample-context.en.json';
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'sample', file), 'utf8'));
}

// C# source of the silent voice; compiled on the player's PC with the
// compiler that ships with Windows.
export function ttsEngineSource() {
  return fs.readFileSync(path.join(ROOT, 'tts', 'ForeverAICompanionTts.cs'), 'utf8');
}

export function knowledgeReadme() {
  return fs.readFileSync(path.join(ROOT, 'knowledge', 'README.md'), 'utf8');
}

// Icon shown in the app window (tab / taskbar) and its header.
export function appIconPng() {
  return fs.readFileSync(path.join(ROOT, 'assets', 'icon-256.png'));
}

// Icon file for the program next to the clock (tray/Tray.cs).
export function appIconIco() {
  return fs.readFileSync(path.join(ROOT, 'assets', 'app.ico'));
}

export function trayCsSource() {
  return fs.readFileSync(path.join(ROOT, 'tray', 'Tray.cs'), 'utf8');
}

// Native Windows Pixel Strip capture helper (dist/ForeverAICompanionCapture.exe).
// In packaged Windows builds bundle.js embeds the bytes + SHA-256; on macOS both return null.
export function captureHelperExe() {
  if (process.platform !== 'win32') return null;
  const file = path.join(ROOT, 'dist', 'ForeverAICompanionCapture.exe');
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

export function captureHelperSha256() {
  const bytes = captureHelperExe();
  return bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
}

// Built-in guides about WoW Forever for the AI (knowledge-builtin/): the base
// guide (wow-forever.md) and the detailed topics (wow-forever-topics.md).
export const GUIDE_FILES = ['wow-forever.md', 'wow-forever-topics.md'];
export function foreverGuide(file = 'wow-forever.md') {
  try {
    return fs.readFileSync(path.join(ROOT, 'knowledge-builtin', file), 'utf8');
  } catch {
    return '';
  }
}
