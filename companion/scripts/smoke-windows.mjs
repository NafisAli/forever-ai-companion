// Smoke test of the built Forever AI Companion Next exe on Windows, the way a player
// uses it (run by .github/workflows/build-windows.yml after the build):
//   1. opening the exe installs it (into a test folder) and starts it;
//   2. the addon is installed into a stand-in WoW folder;
//   2b. the native capture helper reads an occluded window showing a Rune Halo (and a
//      legacy Pixel Strip) and the companion decodes what the helper emits;
//   3. invisible sending: the silent voice is registered (administrator, like
//      on a PC) and a question is "spoken" with Windows' speech system, as WoW
//      does; the answer must reach the addon's inboxes;
//   4. updating: a stand-in GitHub offers a newer version; the app downloads,
//      checks and installs it, and starts again;
//   5. a screenshot of the app window in Edge (and the app keeps running
//      when that window closes);
//   6. uninstalling removes the addon and the voice.
//
//   node scripts/smoke-windows.mjs [--no-voice] dist/ForeverAICompanionNext.exe <out folder>
//   node scripts/smoke-windows.mjs --pixel-strip-only [dist/ForeverAICompanionCapture.exe]
//
// Step 3 needs an administrator (the voice is registered machine-wide, one UAC prompt). When
// the process is not elevated, or with --no-voice, step 3 is skipped ("SKIPPED (needs
// administrator)"), nothing in the run can raise a prompt, and step 6 asserts that no
// Next-edition voice exists instead of uninstalling one. CI runs elevated.
//
// Everything the app writes goes to test folders (FAIC_DATA_DIR, FAIC_INSTALL_DIR,
// FAIC_WOW_DIR, FAIC_NO_SHORTCUTS), except what Windows keeps machine-wide: the voice (see
// nextVoiceFootprint in smoke-support.mjs: the run refuses to start when one already exists)
// and the Start menu / Desktop shortcut, which the app's uninstall removes even in the sandbox
// (guardShortcuts puts a player's own copy back). Exits with an error at the first step that fails.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { POOL_SIZE, decodeSlotFont, isPoolReady } from '../src/downlink/pool.js';
import { wowPaths } from '../src/config.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { decodeGrid } from '../src/uplink/grid.js';
import { APP_ID, ADDON_NAME, BASE_PORT, EXE_NAME, FRAME_MAGIC, VOICE_NAME } from '../src/identity.js';
import { PORT_RANGE } from '../src/app/server.js';
import { WINDOWS_ASSET } from '../src/updater.js';
import { CAPTURE_EXE_NAME, parseHelperLine } from '../src/uplink/screen-reader.js';
import { findForbiddenCrtImports, readPeImports } from './build-capture.mjs';
import {
  guardShortcuts, haloWindowImage, hklmVoiceKey, isElevated, legacyStripImage, loadGoldenHalo,
  nextVoiceFootprint, toBmp, uplinkFrame, voiceMachineDir, voiceMessage,
} from './smoke-support.mjs';

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const stripOnly = flags.has('--pixel-strip-only');
const exe = path.resolve((!stripOnly && positional[0]) || `dist/${EXE_NAME}`);
const out = path.resolve((!stripOnly && positional[1]) || 'smoke-out');
if (!stripOnly) fs.mkdirSync(out, { recursive: true });

if (stripOnly) {
  const capExe = path.resolve(positional[0] || `dist/${CAPTURE_EXE_NAME}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fain-capture-smoke-'));
  try {
    const imports = readPeImports(fs.readFileSync(capExe));
    const forbidden = findForbiddenCrtImports(imports);
    if (forbidden.length) throw new Error(`Forbidden dynamic CRT imports: ${forbidden.join(', ')}`);
    const results = await verifyOccludedCapture(capExe, tmp);
    for (const r of results) console.log(`  OK  ${r.what} (${r.backend})`);
    console.log('  OK  0 dynamic CRT imports');
  } catch (e) {
    console.error(`  FAIL ${e.stack || e}`);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  }
  process.exit(process.exitCode || 0);
}

if (process.platform !== 'win32') {
  console.error('smoke-windows.mjs needs Windows.');
  process.exit(2);
}

// Administrator: the voice (step 3) is registered machine-wide behind one UAC prompt. Nobody
// may be at the desktop to answer it (and a developer's own session is usually not elevated),
// so without elevation, or with --no-voice, the voice steps are skipped and nothing can prompt.
const elevated = isElevated();
const voiceMode = elevated && !flags.has('--no-voice');
const voiceSkipReason = flags.has('--no-voice') ? '--no-voice' : 'needs administrator';
console.log(`administrator: ${elevated ? 'yes' : 'no'}; voice steps: ${voiceMode ? 'run' : `SKIPPED (${voiceSkipReason})`}`);

// The voice is machine-wide, so the sandbox below cannot isolate it. A Next voice that is
// already registered would be replaced by step 3 and removed by step 6 (which would also raise
// a UAC prompt when not elevated): never start in that state.
const existingVoice = nextVoiceFootprint();
if (existingVoice.length) {
  console.error(`Refusing to run: the ${VOICE_NAME} voice is already registered on this machine, and the app's uninstall (step 6) would remove it:`);
  for (const f of existingVoice) console.error(`  ${f}`);
  console.error('Uninstall it first (or run this on a clean machine, like CI).');
  process.exit(2);
}
// The app's uninstall removes the player's Start menu / Desktop shortcut even in the sandbox.
const shortcuts = guardShortcuts();
if (shortcuts.saved.length) console.log(`kept a copy of ${shortcuts.saved.length} shortcut(s) of the installed app, restored when this run ends`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fain-smoke-'));
const dataDir = path.join(root, 'data');
const installDir = path.join(root, 'install');
const wowDir = path.join(root, 'World of Warcraft', '_forever_');
fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
const addons = path.join(wowDir, 'Interface', 'AddOns');
const addonDir = path.join(addons, ADDON_NAME);
const logFile = path.join(dataDir, 'forever-ai-companion.log');
// Safety: every folder the app is told to use must be under the temp root.
for (const dir of [dataDir, installDir, wowDir]) assert.ok(path.resolve(dir).startsWith(`${root}${path.sep}`), `${dir} is outside the test folder`);

const HEADER = { 'x-forever-ai-companion': '1', 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`\n=== ${msg}`);
const ok = (msg) => console.log(`  OK  ${msg}`);
const skipped = (msg) => console.log(`  SKIPPED ${msg}`);

// Stops whatever runs from the test install folder (the app, its tray icon and the capture
// helper; only processes whose exe lives under the temp root), and removes the temp folders.
// Runs when the script ends, however it ends.
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:SMOKE_ROOT + '\\', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
    { env: { ...process.env, SMOKE_ROOT: root }, windowsHide: true, stdio: 'ignore', timeout: 30000 });
  } catch { /* best-effort */ }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* best-effort */ }
  const back = shortcuts.restore();
  if (back.length) console.log(`restored shortcut(s) removed by the app's uninstall: ${back.join(', ')}`);
}
process.on('exit', cleanup);

// Spawns a test window showing `image` (an RGB image rendered into its client area),
// completely covered by a topmost window, runs ForeverAICompanionCapture.exe against it
// and resolves with the first payload that grid.js decodeGrid() reads from the helper's
// FRAME lines, plus the helper's backend line. The window is closed afterwards.
async function captureOccluded(captureExePath, tempDir, image, label) {
  const { width, height } = image;
  const bmpPath = path.join(tempDir, `smoke-${label}.bmp`);
  fs.writeFileSync(bmpPath, toBmp(image));
  const title = `Smoke-${label}-${process.pid}-${Date.now()}`;

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace SmokeWin -Name Win32 -MemberDefinition @'
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
'@
try {
  if (-not [SmokeWin.Win32]::SetProcessDpiAwarenessContext([System.IntPtr](-4))) {
    [void][SmokeWin.Win32]::SetProcessDPIAware()
  }
} catch {
  [void][SmokeWin.Win32]::SetProcessDPIAware()
}
$bmpBytes = [System.IO.File]::ReadAllBytes($env:SMOKE_BMP)
$bmpStream = New-Object System.IO.MemoryStream(,$bmpBytes)
$bmp = [System.Drawing.Image]::FromStream($bmpStream)
$target = New-Object System.Windows.Forms.Form
$target.Text = $env:SMOKE_TITLE
$target.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::Sizable
$target.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$target.Location = New-Object System.Drawing.Point(80, 80)
$target.ClientSize = New-Object System.Drawing.Size(${width}, ${height})
$target.BackgroundImage = $bmp
$target.BackgroundImageLayout = [System.Windows.Forms.ImageLayout]::None

$occluder = New-Object System.Windows.Forms.Form
$occluder.Text = 'Smoke-Occluder'
$occluder.TopMost = $true
$occluder.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$occluder.Location = New-Object System.Drawing.Point(20, 20)
$occluder.Size = New-Object System.Drawing.Size(${width + 220}, ${height + 220})
$occluder.BackColor = [System.Drawing.Color]::LimeGreen

$target.Add_Shown({
  [void][SmokeWin.Win32]::ShowWindow($target.Handle, 4)
  $occluder.Show()
  [void][SmokeWin.Win32]::ShowWindow($occluder.Handle, 4)
  $occluder.BringToFront()
  $target.Refresh()
  $occluder.Refresh()
  [Console]::Out.WriteLine('WINDOWS_READY')
  [Console]::Out.Flush()
})

$watchdog = New-Object System.Threading.Thread([System.Threading.ThreadStart]{
  while ($null -ne [Console]::In.ReadLine()) {}
  try { $target.BeginInvoke([Action]{ [System.Windows.Forms.Application]::Exit() }) | Out-Null } catch {}
})
$watchdog.IsBackground = $true
$watchdog.Start()

[System.Windows.Forms.Application]::Run($target)
$occluder.Dispose()
$target.Dispose()
$bmp.Dispose()
$bmpStream.Dispose()
`;

  const winHost = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      env: { ...process.env, SMOKE_BMP: bmpPath, SMOKE_TITLE: title },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let capture = null;
  const hostErr = [];
  const capErr = [];
  winHost.stderr.on('data', (d) => hostErr.push(String(d).trim()));

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Test window did not become ready (${hostErr.join(' ')})`)), 20000);
      const rl = readline.createInterface({ input: winHost.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (line.trim() === 'WINDOWS_READY') {
          clearTimeout(timer);
          rl.close();
          resolve();
        }
      });
      winHost.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Test window exited early (code ${code}): ${hostErr.join(' ')}`));
      });
    });

    capture = spawn(captureExePath, ['--capture', '160', '--title', title], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    capture.stderr.on('data', (d) => {
      for (const l of String(d).split(/\r?\n/)) if (l.trim()) capErr.push(l.trim());
    });

    let frames = 0;
    let lastDecodeError = 'none';
    const payload = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `No decodable FRAME within 15 s (${frames} frame(s) received, last decode problem: ${lastDecodeError}; stderr: ${capErr.join('; ')})`,
      )), 15000);
      const rl = readline.createInterface({ input: capture.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const parsed = parseHelperLine(line);
        if (parsed?.type !== 'frame') return;
        frames++;
        try {
          const decoded = decodeGrid(parsed.frame);
          if (!decoded) { lastDecodeError = `decodeGrid returned null for a ${parsed.frame.width}x${parsed.frame.height} frame`; return; }
          clearTimeout(timer);
          rl.close();
          resolve(decoded);
        } catch (e) {
          // Wait for subsequent attempts if a frame arrived mid-paint.
          lastDecodeError = e.message;
        }
      });
      capture.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Capture helper exited early (code ${code}, stderr: ${capErr.join('; ')})`));
      });
    });
    return { payload, backend: capErr.find((l) => l.includes('capture backend:')) || capErr.join('; ') || 'unknown' };
  } finally {
    if (capture) {
      try { capture.stdin.end(); } catch { /* ignore */ }
      setTimeout(() => { try { capture.kill(); } catch { /* ignore */ } }, 1000).unref?.();
    }
    try { winHost.stdin.end(); } catch { /* ignore */ }
    if (winHost.exitCode === null && winHost.signalCode === null) {
      await new Promise((r) => {
        const t = setTimeout(() => { try { winHost.kill(); } catch { /* ignore */ } r(); }, 1500);
        winHost.once('exit', () => { clearTimeout(t); r(); });
      });
    }
  }
}

// What the capture helper must do with an occluded window, end to end:
//  1. LIVE PATH: a window showing a golden Rune Halo (the addon's on-screen Uplink since
//     Track 8), covered by a topmost window, is captured with the helper's occlusion-safe
//     backend; the Capstone is located and cropped, and decodeGrid() recovers the golden's
//     exact bytes from the helper's FRAME output.
//  2. LEGACY PATH: the helper still checks the Obsidian top-edge strip first (rune_locator.h
//     CapturePipeline::Process step 1, scripts/capture-selftest.mjs scenario D), so a legacy
//     Pixel Strip with the Next edition's magic is captured and decoded the same way.
async function verifyOccludedCapture(captureExePath, tempDir) {
  const results = [];

  const golden = loadGoldenHalo();
  const halo = await captureOccluded(captureExePath, tempDir, haloWindowImage(golden), 'halo');
  assert.deepEqual(halo.payload, golden.payload, 'Rune Halo: the bytes decoded from the helper output differ from the golden');
  assert.equal(halo.payload.toString('utf8'), golden.text);
  results.push({ what: `occluded-window Rune Halo (golden ${golden.name}) captured and decoded to the golden bytes`, backend: halo.backend });

  const stripReq = {
    id: 'smoke-strip-1',
    question: 'Occluded Pixel Strip smoke test',
    lang: 'en',
    context: {
      character: { name: 'Smoke', class: 'Mage', level: 60, race: 'Human' },
      zone: 'Stormwind City',
    },
    history: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Ready.' }],
  };
  const strip = await captureOccluded(captureExePath, tempDir, legacyStripImage(stripReq, { width: 300, height: 240 }), 'strip');
  assert.deepEqual(JSON.parse(strip.payload.toString('utf8')), stripReq, 'Decoded occluded legacy Pixel Strip JSON mismatch');
  results.push({ what: `occluded-window legacy Pixel Strip (${FRAME_MAGIC}) decoded to the exact JSON request`, backend: strip.backend });
  return results;
}

function fail(msg) {
  console.error(`  FAIL ${msg}`);
  try { console.error(`\n--- app log ---\n${fs.readFileSync(logFile, 'utf8')}`); } catch { /* no log yet */ }
  try { fs.copyFileSync(logFile, path.join(out, 'app.log')); } catch { /* none */ }
  try {
    console.error(`--- running: ${execFileSync('tasklist', ['/FI', `IMAGENAME eq ${EXE_NAME}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).trim()}`);
  } catch { /* no tasklist */ }
  for (const dir of [installDir, path.join(dataDir, 'updates')]) {
    try { console.error(`--- ${dir}: ${fs.readdirSync(dir).join(', ')}`); } catch { /* none */ }
  }
  process.exit(1);
}

// Any unexpected error: report it with the app's log, like a failed step.
process.on('uncaughtException', (e) => fail(`unexpected error: ${e.stack || e}`));
process.on('unhandledRejection', (e) => fail(`unexpected error: ${e?.stack || e}`));

async function until(what, fn, ms = 60000, every = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch { /* not yet */ }
    await sleep(every);
  }
  return fail(`${what} (waited ${ms / 1000} s)`);
}

// Requests to the app on a fresh connection each time. (fetch reuses idle
// connections, and the app's server closes them after 5 s: a POST sent on one
// that just closed fails with ECONNRESET and is not retried. Browsers retry.)
function request(method, url, body = null, timeout = 300000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method, agent: false, timeout,
      headers: { ...HEADER, ...(data ? { 'content-length': data.length } : {}) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try { resolve({ ok: res.statusCode < 400, status: res.statusCode, json: JSON.parse(text) }); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

async function findApp() {
  for (let port = BASE_PORT; port < BASE_PORT + PORT_RANGE; port++) {
    try {
      const r = await request('GET', `http://127.0.0.1:${port}/api/ping`, null, 800);
      if (r.json.app === APP_ID) return `http://127.0.0.1:${port}/`;
    } catch { /* not here */ }
  }
  return null;
}

const api = async (base, name, body = {}, timeout = 300000) => {
  const r = await request('POST', `${base}api/${name}`, body, timeout);
  if (!r.ok) throw new Error(`${name}: ${r.json.error || r.status}`);
  return r.json;
};
const status = async (base) => (await request('GET', `${base}api/status`)).json;
const log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };

// A stand-in for GitHub's "latest release" answer, offering this same exe as 9.9.9.
const exeBytes = fs.readFileSync(exe);
const sha = crypto.createHash('sha256').update(exeBytes).digest('hex');
const gh = http.createServer((req, res) => {
  const port = gh.address().port;
  if (req.url === '/release') {
    res.end(JSON.stringify({
      tag_name: 'v9.9.9', draft: false, prerelease: false, html_url: 'http://127.0.0.1/notes',
      assets: [{ name: WINDOWS_ASSET, size: exeBytes.length, digest: `sha256:${sha}`, browser_download_url: `http://127.0.0.1:${port}/exe` }],
    }));
  } else if (req.url === '/exe') {
    res.writeHead(200, { 'content-length': exeBytes.length });
    res.end(exeBytes);
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((r) => gh.listen(0, '127.0.0.1', r));

const env = {
  ...process.env,
  FAIC_DATA_DIR: dataDir, FAIC_INSTALL_DIR: installDir, FAIC_NO_SHORTCUTS: '1', FAIC_WOW_DIR: wowDir,
  FAIC_PROVIDER: 'echo', FAIC_LANG: 'es', FAIC_UPDATE_API: `http://127.0.0.1:${gh.address().port}/release`,
  // Without the voice nothing speaks into %APPDATA%\\<app>\\tts-inbox, so the app's inbox is moved
  // into the test folder too. With the voice, the engine (a DLL SAPI loads in another process)
  // writes to the real %APPDATA% by Windows' own folder API: the app has to read it from there.
  ...(voiceMode ? {} : { APPDATA: path.join(root, 'roaming') }),
};

// Screenshots of the app window with Edge (headless); each one opens and
// closes the page, like a player opening and closing the window.
async function screenshots(url, prefix) {
  const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
  if (!edge) { console.log('  (Edge not found: no screenshot)'); return; }
  for (const [name, w, h] of [['window.png', 1000, 860], ['window-tall.png', 1000, 2200]]) {
    try {
      execFileSync(edge, ['--headless=new', '--disable-gpu', `--window-size=${w},${h}`, '--virtual-time-budget=8000',
        `--user-data-dir=${path.join(root, 'edge')}`, `--screenshot=${path.join(out, prefix + name)}`, url], { timeout: 120000, stdio: 'ignore' });
      // Edge exits 0 even when it could not make the picture (the tall one, on a short screen),
      // and its launcher can return before the file is written: give it a moment to appear.
      const shot = path.join(out, prefix + name);
      for (let i = 0; i < 30 && !fs.existsSync(shot); i++) await sleep(500);
      if (fs.existsSync(shot)) ok(`${prefix}${name} saved`);
      else if (name === 'window.png') fail(`Edge did not produce ${prefix}${name}`);
      else console.log(`  (${prefix}${name} was not produced by Edge)`);
    } catch (e) {
      console.log(`  (screenshot failed: ${e.message})`);
    }
  }
}

// 1. Opening the downloaded exe ----------------------------------------------
step('1. Opening the exe: it installs itself and starts');
if (await findApp()) fail('another copy of the app is already running');
spawn(exe, ['--no-window'], { env, detached: true, stdio: 'ignore' }).unref();
const base = await until('the app answers on 127.0.0.1', findApp, 90000);
const installed = path.join(installDir, EXE_NAME);
if (!fs.existsSync(installed)) fail(`not installed in ${installed}`);
ok(`installed in ${installed}, running at ${base}`);
let s = await status(base);
if (s.platform !== 'win32') fail(`platform is ${s.platform}`);
if (!s.wow.valid) fail('the WoW folder was not taken');
ok(`version ${s.version}, Windows, game folder found`);
await until('the icon next to the clock starts', async () => (await status(base)).tray, 60000);
ok('icon next to the clock (tray) running');
await api(base, 'close-action', { action: 'tray' }); // the Edge screenshot below closes a window

// 2. The addon ------------------------------------------------------------------
step('2. Installing the addon');
const inst = await api(base, 'install-addon');
s = await status(base);
if (!s.wow.addonInstalled) fail('the addon is not installed');
if (!fs.existsSync(path.join(addonDir, `${ADDON_NAME}.toc`))) fail('addon files missing');
// Slots live in buckets: slots/<bucket>/NNNN.ttf (src/config.js wowPaths), with slots/sentinel.ttf.
const paths = wowPaths(wowDir);
const sentinelPath = paths.sentinelFont;
if (!fs.existsSync(sentinelPath) || fs.statSync(sentinelPath).size === 0) fail('slots/sentinel.ttf missing or empty');
if (!fs.existsSync(paths.downlinkSlot(1))) fail(`${paths.downlinkSlot(1)} missing`);
if (!fs.existsSync(paths.downlinkSlot(POOL_SIZE))) fail(`${paths.downlinkSlot(POOL_SIZE)} missing`);
if (!isPoolReady(wowDir)) fail('the Slot Pool is not ready');
if (!decodeSlotFont(fs.readFileSync(sentinelPath)).isSentinel) fail('slots/sentinel.ttf is not a valid Sentinel Font');
if (fs.existsSync(path.join(addons, `${ADDON_NAME}_S50`))) fail('legacy S50 mailbox folder should not be installed');
if (fs.existsSync(path.join(addonDir, 'sig'))) fail('legacy sig/ folder should not be installed');
if (fs.readdirSync(addons).some((n) => n !== ADDON_NAME)) fail(`unexpected folders next to the addon: ${fs.readdirSync(addons).join(', ')}`);
ok(`addon ${s.wow.addonVersion} and ${POOL_SIZE.toLocaleString('en-US')}-slot Metric Font pool installed (wowRunning=${inst.wowRunning})`);

// 2b. Native capture helper ---------------------------------------------------------
step('2b. Native capture helper: extracted, zero dynamic CRT, occluded Rune Halo capture');
const captureExe = path.join(installDir, CAPTURE_EXE_NAME);
await until(`${CAPTURE_EXE_NAME} extracted and active`, () => fs.existsSync(captureExe) && log().includes('Screen reader active.'), 30000);
const captureImports = readPeImports(fs.readFileSync(captureExe));
const forbiddenImports = findForbiddenCrtImports(captureImports);
if (forbiddenImports.length) fail(`${CAPTURE_EXE_NAME} imports dynamic CRT DLL(s): ${forbiddenImports.join(', ')}`);
if (log().includes('FaicReader')) fail('legacy PowerShell screen reader was referenced in log');
const captureRunning = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${CAPTURE_EXE_NAME}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
if (!captureRunning.includes(CAPTURE_EXE_NAME)) fail(`${CAPTURE_EXE_NAME} is not running`);
ok(`${CAPTURE_EXE_NAME} extracted in installDir, running, 0 dynamic CRT imports, log reports "Screen reader active."`);

// GitHub's hosted Windows runners offer no Windows Graphics Capture, the only backend that
// reads a covered window, so there the occluded check can't pass; a desktop PC must run it.
const noWgcRunner = (e) => process.env.GITHUB_ACTIONS === 'true' && /wgc unavailable/.test(e.message);
let captureSkip = '';
const captureChecks = await verifyOccludedCapture(captureExe, root).catch((e) => {
  if (!noWgcRunner(e)) fail(`occluded capture check: ${e.message}`);
  captureSkip = e.message;
  return [];
});
if (captureSkip) skipped(`(no Windows Graphics Capture on this CI runner): occluded Rune Halo capture not checked; run this smoke test on a desktop PC to cover it [${captureSkip}]`);
for (const r of captureChecks) ok(`${r.what} (${r.backend})`);

// 3. Invisible sending, end to end ----------------------------------------------
step('3. Invisible sending: silent voice + a question spoken like WoW does');
if (!voiceMode) {
  skipped(`(${voiceSkipReason}): the voice is registered machine-wide with a UAC prompt, which this run never raises; no question is spoken`);
} else {
  const v = await api(base, 'voice-install', {}, 600000).catch((e) => fail(`voice install: ${e.message}`));
  if (!v.active) fail('the voice is not visible to Windows after installing it');
  ok('silent voice registered (administrator step done)');

  const req = { id: 'smoke-voice-1', question: 'Hola desde la prueba de Windows', lang: 'es', context: { character: { name: 'Smoke', class: 'Hunter', level: 20, race: 'Dwarf' } }, history: [] };
  const message = voiceMessage(req.id, uplinkFrame(req));
  // SAPI, like WoW: the voice is chosen from SAPI's own list (exactly ours: the upstream
  // edition's voice has a name that is a prefix of this one), and the "audio" goes to a
  // file (GitHub's machines have no sound device).
  const voices = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', `
$ErrorActionPreference = 'Stop'
$v = New-Object -ComObject SAPI.SpVoice
$tokens = $v.GetVoices()
$names = @(); $ours = $null
for ($i = 0; $i -lt $tokens.Count; $i++) {
  $t = $tokens.Item($i); $n = $t.GetDescription(); $names += $n
  if ($t.Id -like ('*\\Tokens\\' + $env:SMOKE_VOICE)) { $ours = $t }
}
$names -join ', '
if (-not $ours) { throw ('SAPI does not list the ' + $env:SMOKE_VOICE + ' voice') }
$v.Voice = $ours
$fs = New-Object -ComObject SAPI.SpFileStream
$fs.Open($env:SMOKE_WAV, 3, $false)
$v.AudioOutputStream = $fs
$v.Volume = 0
[void]$v.Speak($env:SMOKE_MSG, 0)
$fs.Close()
'spoken'`], { env: { ...process.env, SMOKE_VOICE: VOICE_NAME, SMOKE_MSG: message, SMOKE_WAV: path.join(root, 'spoken.wav') }, encoding: 'utf8', timeout: 120000 });
  console.log(`  voices: ${voices.trim().replace(/\s*\r?\n\s*/g, ' | ')}`);
  const answered = await until('the decoded .ttf reply reached the slot pool', () => {
    for (let i = 1; i <= 20; i++) {
      const file = paths.downlinkSlot(i);
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) continue;
      try {
        const frame = decodeSlotFont(fs.readFileSync(file));
        if (!frame.isSentinel && frame.type === FRAME_TYPE.REPLY && frame.payload?.id === 'smoke-voice-1' && frame.payload?.ok === true) {
          return { file, frame };
        }
      } catch { /* still being written */ }
    }
    return null;
  }, 60000);
  if (answered) ok(`question received through the silent voice and decoded .ttf reply from ${path.basename(answered.file)}`);
  if (!log().includes('Hola desde la prueba de Windows')) fail('the question is not in the app log');
}

// The window opened and closed right after the first start.
step('3b. The app window opens and closes (Edge) after the first start');
await screenshots(base, 'first-');
// Right away, while the app is handling the closed window (this order once
// lost the app without a trace on GitHub's machine).
const early = await api(base, 'update-check').catch((e) => fail(`the app stopped answering right after its window closed: ${e.message}`));
ok(`the app answers right after its window closed (update ${early.status})`);
await sleep(3000);
if (!(await findApp())) fail('the app closed after the Edge window closed (first start)');
ok('the app keeps running after its window closed');

// 4. Updating -------------------------------------------------------------------
step('4. Updating from GitHub (stand-in): download, check, replace, start again');
const u = await api(base, 'update-check');
if (u.status !== 'available' || u.latest !== '9.9.9') fail(`update not offered: ${JSON.stringify(u)}`);
ok('update 9.9.9 offered');
const before = log();
await api(base, 'update-install', {}, 600000);
await until('the updated app starts again', async () => {
  const now = log();
  return now.length > before.length && /Installed in/.test(now.slice(before.length)) && await findApp();
}, 120000);
if (!/downloaded and verified \(SHA-256\)/.test(log())) fail('the download was not verified');
ok('downloaded and verified (SHA-256), replaced and started again');
const base2 = await findApp();
s = await status(base2);
if (!s.wow.addonInstalled) fail('after updating, the addon is no longer seen');
ok(`running again at ${base2}, settings kept`);
fs.writeFileSync(path.join(out, 'app.log'), log());

// 5. The app window --------------------------------------------------------------
step('5. Screenshot of the app window (Edge), again after updating');
await screenshots(base2, '');
await sleep(3000); // the app hears that the page closed
if (!(await findApp())) fail('the app closed after the Edge window closed');
ok('the app keeps running after its window closed');
fs.writeFileSync(path.join(out, 'app.log'), log());

// 6. Uninstalling ---------------------------------------------------------------
// Without the voice nothing registered it, so the app's uninstall finds nothing machine-wide
// (uninstallVoiceMachineWide only asks for administrator when the voice or its Program Files
// folder exists, and none existed when this run started): it cannot raise a UAC prompt.
step('6. Uninstalling');
await api(base2, 'uninstall', {}, 600000);
await until('the app closes', async () => !(await findApp()), 60000);
if (fs.existsSync(addonDir)) fail('the addon is still there');
if (fs.existsSync(path.join(addons, `${ADDON_NAME}_S01`))) fail('legacy mailbox folders are still there');
const voiceLeft = nextVoiceFootprint();
if (voiceMode) {
  if (voiceLeft.length) fail(`the voice is still registered: ${voiceLeft.join(', ')}`);
  ok('addon, slots, voice and settings removed; app closed');
} else {
  if (voiceLeft.length) fail(`a ${VOICE_NAME} voice exists after the uninstall although the voice was never installed: ${voiceLeft.join(', ')}`);
  ok(`addon, slots and settings removed; app closed; no ${VOICE_NAME} voice key (${hklmVoiceKey()}) or folder (${voiceMachineDir()}) exists`);
}

gh.close();
console.log('\nAll steps passed.');
process.exit(0);
