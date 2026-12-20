// Helpers of scripts/smoke-windows.mjs, kept apart so `npm test` can exercise the
// pure parts (frames, images, elevation parsing) without a Windows desktop.
//
// Every edition-specific literal (frame magic, voice name, addon folder, exe name)
// comes from src/identity.js: the smoke test must follow the edition, never hard-code
// the upstream names (see docs/adr/0006-fork-edition-isolation.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LANGUAGE, DISPLAY_NAME, FRAME_MAGIC, VOICE_ENGINE_CLSID, VOICE_NAME } from '../src/identity.js';
import { LANGS } from '../src/i18n.js';
import { frameV1 } from '../src/uplink/rune-halo.js';
import { decodeGrid, parseFrame } from '../src/uplink/grid.js';
import { decodeTGA } from '../src/uplink/image.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GOLDEN_DIR = path.join(ROOT, 'test', 'fixtures', 'rune-halo');
const SNOW = [212, 220, 228]; // the bright background the Rune Halo goldens were composited over

// --- Smoke CLI, env & voice request ----------------------------------------------------
export function parseSmokeArgs(argv) {
  let stripOnly = false;
  let noVoice = false;
  let lang = null;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pixel-strip-only') { stripOnly = true; continue; }
    if (a === '--no-voice') { noVoice = true; continue; }
    if (a === '--lang' || a.startsWith('--lang=')) {
      const raw = a === '--lang' ? argv[++i] : a.slice('--lang='.length);
      if (!raw || raw.startsWith('--')) {
        throw new Error(`Missing value for --lang. Expected one of: ${LANGS.join(', ')}.`);
      }
      const code = raw.trim().toLowerCase();
      if (!LANGS.includes(code)) {
        throw new Error(`Unsupported --lang value "${raw}". Expected one of: ${LANGS.join(', ')}.`);
      }
      lang = code;
      continue;
    }
    if (a.startsWith('--')) continue;
    positional.push(a);
  }
  return { stripOnly, noVoice, lang, expectedLang: lang || DEFAULT_LANGUAGE, positional };
}

export function buildSmokeEnv(baseEnv, { dataDir, installDir, wowDir, updateApi, root, voiceMode, lang = null }) {
  const env = { ...baseEnv };
  // Never let a developer's shell language leak into the default smoke run
  // (case-insensitive because Windows env keys can arrive in any casing).
  for (const k of Object.keys(env)) {
    if (/^FAIC_LANG$|^AZIA_LANG$/i.test(k)) delete env[k];
  }
  Object.assign(env, {
    FAIC_DATA_DIR: dataDir,
    FAIC_INSTALL_DIR: installDir,
    FAIC_NO_SHORTCUTS: '1',
    FAIC_NO_NOTIFICATIONS: '1',
    FAIC_WOW_DIR: wowDir,
    FAIC_PROVIDER: 'echo',
    FAIC_UPDATE_API: updateApi,
    // Without the voice nothing speaks into %APPDATA%\<app>\tts-inbox, so the app's inbox is moved
    // into the test folder too. With the voice, the engine (a DLL SAPI loads in another process)
    // writes to the real %APPDATA% by Windows' own folder API: the app has to read it from there.
    ...(voiceMode ? {} : { APPDATA: path.join(root, 'roaming') }),
  });
  if (lang) env.FAIC_LANG = lang;
  return env;
}

const SMOKE_QUESTIONS = {
  en: 'Hello from the Windows smoke test',
  es: 'Hola desde la prueba de Windows',
  de: 'Hallo vom Windows-Smoketest',
};

export function smokeVoiceRequest(lang = DEFAULT_LANGUAGE) {
  const code = LANGS.includes(lang) ? lang : DEFAULT_LANGUAGE;
  return {
    id: 'smoke-voice-1',
    question: SMOKE_QUESTIONS[code],
    lang: code,
    context: { character: { name: 'Smoke', class: 'Hunter', level: 20, race: 'Dwarf' } },
    history: [],
  };
}

// --- Frames ----------------------------------------------------------------------------
// A request as the addon frames it for the Uplink: FRAME_MAGIC (FAIN), v1, length, payload, Adler-32.
export const uplinkFrame = (reqObj) => frameV1(Buffer.from(JSON.stringify(reqObj), 'utf8'));

// What WoW "speaks" with the silent voice (voice-inbox.js reads `<FRAME_MAGIC>:<id>:<part>/<parts>:<base64>`).
export const voiceMessage = (id, frame, part = 1, parts = 1) => `${FRAME_MAGIC}:${id}:${part}/${parts}:${frame.toString('base64')}`;

// --- Images ----------------------------------------------------------------------------
// Renders a request into a genuine legacy Obsidian Pixel Strip (3 px cells, dark gray
// levels [0, 40, 80, 120], the way Uplink.lua v1 drew it) on a dark window background.
// Returns { width, height, channels: 3, data } and verifies it decodes before returning.
export function legacyStripImage(reqObj, { width = 300, height = 240 } = {}) {
  const CELL_PX = 3;
  const LEVELS = [0, 40, 80, 120];
  const frame = uplinkFrame(reqObj);
  const symbols = [];
  for (let i = 0; i < frame.length; i += 3) {
    const n = (frame[i] << 16) | ((frame[i + 1] || 0) << 8) | (frame[i + 2] || 0);
    symbols.push((n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63);
  }
  const W = Math.floor(width / CELL_PX);
  const dataCols = W - 1;
  const H = 2 + Math.ceil(symbols.length / dataCols);
  if (H * CELL_PX > height) throw new Error(`Strip height ${H * CELL_PX} exceeds test window ${height}`);

  const data = Buffer.alloc(width * height * 3, 24);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      let v;
      if (r === 0) v = c % 2 === 0 ? 63 : 0;
      else if (c === 0) v = r % 2 === 0 ? 63 : 0;
      else if (r === 1) {
        if (c === 5) v = Math.floor(W / 64) % 64;
        else if (c === 6) v = W % 64;
        else if (c === 7) v = Math.floor(H / 64) % 64;
        else if (c === 8) v = H % 64;
        else v = ((c - 1) % 4) * 21;
      } else {
        v = symbols[(r - 2) * dataCols + (c - 1)] || 0;
      }
      const rgb = [LEVELS[(v >> 4) & 3], LEVELS[(v >> 2) & 3], LEVELS[v & 3]];
      for (let dy = 0; dy < CELL_PX; dy++) {
        for (let dx = 0; dx < CELL_PX; dx++) {
          const idx = ((r * CELL_PX + dy) * width + (c * CELL_PX + dx)) * 3;
          data[idx] = rgb[0]; data[idx + 1] = rgb[1]; data[idx + 2] = rgb[2];
        }
      }
    }
  }
  const img = { width, height, channels: 3, data };
  const check = decodeGrid(img);
  assert.ok(check, 'in-memory legacy strip self-check: decodeGrid returned null');
  assert.deepEqual(JSON.parse(check.toString('utf8')), reqObj, 'in-memory legacy strip self-check failed');
  return img;
}

// A golden Rune Halo Beat (test/fixtures/rune-halo, contract in its README.md): one
// single-Beat case by default. Returns the decoded TGA plus what it must decode to.
export function loadGoldenHalo(name = 'tip-fizzi4-c2', dir = GOLDEN_DIR) {
  const vectors = JSON.parse(fs.readFileSync(path.join(dir, 'vectors.json'), 'utf8'));
  const c = vectors.cases.find((x) => x.name === name);
  assert.ok(c, `golden case ${name} not found in vectors.json`);
  assert.equal(c.beats.length, 1, `golden case ${name} must be a single-Beat case`);
  const beat = c.beats[0];
  const crop = decodeTGA(zlib.gunzipSync(fs.readFileSync(path.join(dir, beat.tga))));
  const frame = Buffer.from(c.singleFrameHex, 'hex');
  // The bytes the helper's output must decode to: the frame's own payload (the request JSON).
  assert.equal(frame.toString('latin1', 0, 4), FRAME_MAGIC, 'golden frame carries the Next edition magic');
  const payload = parseFrame(frame);
  assert.equal(payload.toString('utf8'), c.text, 'golden frameHex agrees with its text');
  return { name, crop, payload, text: c.text, frame };
}

// Pastes the golden onto a bright, window-sized canvas (like the world around a halo in
// the game) at `at`. Returns { width, height, channels: 3, data }; the canvas decodes to the
// golden's payload through decodeGrid, which is checked here before the helper is involved.
export function haloWindowImage(golden, { margin = { x: 70, y: 50 }, at = { x: 50, y: 30 } } = {}) {
  const width = golden.crop.width + margin.x * 2;
  const height = golden.crop.height + margin.y * 2;
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) { data[i * 3] = SNOW[0]; data[i * 3 + 1] = SNOW[1]; data[i * 3 + 2] = SNOW[2]; }
  for (let y = 0; y < golden.crop.height; y++) {
    golden.crop.data.copy(data, ((y + at.y) * width + at.x) * 3, y * golden.crop.width * 3, (y + 1) * golden.crop.width * 3);
  }
  const img = { width, height, channels: 3, data };
  const check = decodeGrid(img);
  assert.ok(check, 'in-memory Rune Halo self-check: decodeGrid returned null');
  assert.deepEqual(check, golden.payload, 'in-memory Rune Halo self-check failed');
  return img;
}

// Top-down 24-bit uncompressed BMP of an RGB image (biHeight < 0).
export function toBmp({ width, height, data }) {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const bmp = Buffer.alloc(54 + pixelBytes);
  bmp.write('BM', 0, 'latin1');
  bmp.writeUInt32LE(54 + pixelBytes, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(-height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 3;
      const d = 54 + y * rowStride + x * 3;
      bmp[d] = data[s + 2];
      bmp[d + 1] = data[s + 1];
      bmp[d + 2] = data[s];
    }
  }
  return bmp;
}

// --- Administrator ---------------------------------------------------------------------
// `whoami /groups` lists the token's integrity level: High (S-1-16-12288) or System
// (S-1-16-16384) means an elevated process. (`net session` would also work, but needs
// the Server service.) Non-Windows hosts are never elevated for our purposes.
export const parseElevation = (whoamiGroups) => /S-1-16-(?:12288|16384)\b/.test(String(whoamiGroups));
export function isElevated() {
  if (process.platform !== 'win32') return false;
  try {
    return parseElevation(execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }));
  } catch {
    return false;
  }
}

// --- Machine-wide state the sandbox cannot isolate ---------------------------------------
// FAIC_INSTALL_DIR / FAIC_DATA_DIR / FAIC_WOW_DIR / FAIC_NO_SHORTCUTS sandbox the app's
// folders, but the silent voice (HKLM + %ProgramFiles%) is machine-wide: installing or
// uninstalling it would replace or remove the player's own. Returns what is already there.
const regKeyExists = (key, extra = []) => {
  try { execFileSync('reg.exe', ['query', key, ...extra], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
};
export const hklmVoiceKey = () => `HKLM\\SOFTWARE\\Microsoft\\Speech\\Voices\\Tokens\\${VOICE_NAME}`;
export const voiceMachineDir = () => path.win32.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', VOICE_NAME);
export function nextVoiceFootprint() {
  const found = [];
  if (regKeyExists(hklmVoiceKey(), ['/reg:64'])) found.push(hklmVoiceKey());
  const user = [
    `HKCU\\Software\\Microsoft\\Speech\\Voices\\Tokens\\${VOICE_NAME}`,
    `HKCU\\Software\\Classes\\CLSID\\${VOICE_ENGINE_CLSID}`,
    `HKCU\\Software\\Classes\\WOW6432Node\\CLSID\\${VOICE_ENGINE_CLSID}`,
  ];
  for (const key of user) if (regKeyExists(key)) found.push(key);
  if (regKeyExists(`HKLM\\SOFTWARE\\Classes\\CLSID\\${VOICE_ENGINE_CLSID}`, ['/reg:64'])) found.push(`HKLM\\SOFTWARE\\Classes\\CLSID\\${VOICE_ENGINE_CLSID}`);
  if (fs.existsSync(voiceMachineDir())) found.push(voiceMachineDir());
  return found;
}

// The app's uninstall removes "<DISPLAY_NAME>.lnk" from the Start menu and the Desktop even
// when FAIC_NO_SHORTCUTS is set (system.js removeShortcuts is not sandboxed). If the player
// has those shortcuts, keep a copy and put it back when the smoke test ends, however it ends.
export function guardShortcuts() {
  const saved = [];
  for (const folder of ['Programs', 'Desktop']) {
    let dir = '';
    try {
      dir = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Environment]::GetFolderPath('${folder}')`], { encoding: 'utf8', windowsHide: true }).trim();
    } catch { continue; }
    const file = path.join(dir, `${DISPLAY_NAME}.lnk`);
    if (dir && fs.existsSync(file)) saved.push({ file, bytes: fs.readFileSync(file) });
  }
  let restored = false;
  const restore = () => {
    if (restored) return [];
    restored = true;
    const back = [];
    for (const s of saved) {
      if (!fs.existsSync(s.file)) { try { fs.writeFileSync(s.file, s.bytes); back.push(s.file); } catch { /* best-effort */ } }
    }
    return back;
  };
  process.on('exit', restore);
  return { saved: saved.map((s) => s.file), restore };
}
