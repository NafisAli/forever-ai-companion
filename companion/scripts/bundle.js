// Bundles the app into one CommonJS file with every asset embedded (the
// addon, the window, the guides, the icons...), so the packaged app is
// self-contained. Shared by the Windows (build.js) and macOS (build-mac.js) builds.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { build } from 'esbuild';
import { ROOT } from '../src/config.js';
import { readDevBuildInfo } from '../src/identity.js';
import { GUIDE_FILES, addonFiles, appIconIco, appIconPng, foreverGuide, knowledgeReadme, sampleContext, trayCsSource, ttsEngineSource, uiHtml } from '../src/assets.js';

// Binary files are deflated: WoW needs its textures as plain TGA, and the large ones
// shrink to about a sixth. The emitted code needs `inflateSync` in scope.
export function serializeEmbeddedAddonFiles(files) {
  const text = {};
  const bin = {};
  for (const [relPath, content] of Object.entries(files)) {
    const normalized = String(relPath).replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) continue;
    const segments = normalized.split('/');
    if (!normalized || segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === 'slots')) {
      continue;
    }
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      bin[normalized] = deflateSync(content, { level: 9 }).toString('base64');
    } else {
      text[normalized] = String(content);
    }
  }
  return [
    `const ADDON_TEXT = ${JSON.stringify(text)};`,
    `const ADDON_BIN = ${JSON.stringify(bin)};`,
    `export const addonFiles = () => {`,
    `  const out = { ...ADDON_TEXT };`,
    `  for (const [k, b64] of Object.entries(ADDON_BIN)) out[k] = inflateSync(Buffer.from(b64, 'base64'));`,
    `  return out;`,
    `};`,
  ].join('\n');
}

export async function bundleApp(outfile) {
  let captureEmbed = `export const captureHelperExe = () => null;\nexport const captureHelperSha256 = () => null;`;
  if (process.platform === 'win32') {
    const captureExePath = path.join(ROOT, 'dist', 'ForeverAICompanionCapture.exe');
    if (!fs.existsSync(captureExePath)) {
      throw new Error(`Missing ${captureExePath}: run "npm run build:capture" before bundling on Windows.`);
    }
    const captureBytes = fs.readFileSync(captureExePath);
    const captureSha = crypto.createHash('sha256').update(captureBytes).digest('hex');
    captureEmbed = [
      `const CAPTURE_EXE = ${JSON.stringify(captureBytes.toString('base64'))};`,
      `const CAPTURE_SHA256 = ${JSON.stringify(captureSha)};`,
      `export const captureHelperExe = () => Buffer.from(CAPTURE_EXE, 'base64');`,
      `export const captureHelperSha256 = () => CAPTURE_SHA256;`,
    ].join('\n');
  }
  // Replace src/assets.js with a module that has every file embedded.
  const embedded = `
import { inflateSync } from 'node:zlib';
${serializeEmbeddedAddonFiles(addonFiles())}
const UI = ${JSON.stringify(uiHtml())};
const SAMPLES = ${JSON.stringify({ es: sampleContext('es'), en: sampleContext('en') })};
const KNOWLEDGE = ${JSON.stringify(knowledgeReadme())};
const TTS = ${JSON.stringify(ttsEngineSource())};
const ICON = ${JSON.stringify(appIconPng().toString('base64'))};
export const appIconPng = () => Buffer.from(ICON, 'base64');
const ICO = ${JSON.stringify(appIconIco().toString('base64'))};
export const appIconIco = () => Buffer.from(ICO, 'base64');
const TRAY = ${JSON.stringify(trayCsSource())};
export const trayCsSource = () => TRAY;
${captureEmbed}
export const GUIDE_FILES = ${JSON.stringify(GUIDE_FILES)};
const GUIDES = ${JSON.stringify(Object.fromEntries(GUIDE_FILES.map((f) => [f, foreverGuide(f)])))};
export const foreverGuide = (file = 'wow-forever.md') => GUIDES[file] || '';
export const ttsEngineSource = () => TTS;
export const uiHtml = () => UI;
export const sampleContext = (lang = 'en') => structuredClone(lang === 'es' ? SAMPLES.es : SAMPLES.en);
export const knowledgeReadme = () => KNOWLEDGE;
`;
  const assetsPath = path.join(ROOT, 'src', 'assets.js');
  const embedAssets = {
    name: 'embed-assets',
    setup(b) {
      b.onLoad({ filter: /[\\/]src[\\/]assets\.js$/ }, (args) =>
        (path.resolve(args.path) === assetsPath ? { contents: embedded, loader: 'js' } : undefined));
    },
  };
  const gitSha = readDevBuildInfo(ROOT)?.sha || null;
  await build({
    entryPoints: [path.join(ROOT, 'src', 'app', 'main.js')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    plugins: [embedAssets],
    define: { 'import.meta.url': '__faic_import_meta_url' },
    banner: {
      js: `const __faic_import_meta_url = require("url").pathToFileURL(__filename).href; globalThis.__FAIC_GIT_SHA__ = ${JSON.stringify(gitSha)};`,
    },
    logLevel: 'warning',
  });
}
