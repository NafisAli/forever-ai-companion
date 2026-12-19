// Smoke test of the built ForeverAICompanion.exe on Windows, the way a player
// uses it (run by .github/workflows/build-windows.yml after the build):
//   1. opening the exe installs it (into a test folder) and starts it;
//   2. the addon is installed into a stand-in WoW folder;
//   3. invisible sending: the silent voice is registered (administrator, like
//      on a PC) and a question is "spoken" with Windows' speech system, as WoW
//      does; the answer must reach the addon's inboxes;
//   4. updating: a stand-in GitHub offers a newer version; the app downloads,
//      checks and installs it, and starts again;
//   5. a screenshot of the app window in Edge (and the app keeps running
//      when that window closes);
//   6. uninstalling removes the addon and the voice.
//
//   node scripts/smoke-windows.mjs dist/ForeverAICompanion.exe <out folder>
//
// Nothing outside the test folders is left behind (the uninstall step removes
// the voice registration). Exits with an error at the first step that fails.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { adler32 } from '../src/downlink/codec.js';
import { decodeSlotFont } from '../src/downlink/pool.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { decodeGrid } from '../src/uplink/grid.js';
import { CAPTURE_EXE_NAME, parseHelperLine } from '../src/uplink/screen-reader.js';
import { findForbiddenCrtImports, readPeImports } from './build-capture.mjs';

const exe = path.resolve(process.argv[2] || 'dist/ForeverAICompanion.exe');
const out = path.resolve(process.argv[3] || 'smoke-out');
if (process.argv[2] !== '--pixel-strip-only') fs.mkdirSync(out, { recursive: true });

if (process.argv[2] === '--pixel-strip-only') {
  const capExe = path.resolve(process.argv[3] || `dist/${CAPTURE_EXE_NAME}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-strip-smoke-'));
  try {
    const imports = readPeImports(fs.readFileSync(capExe));
    const forbidden = findForbiddenCrtImports(imports);
    if (forbidden.length) throw new Error(`Forbidden dynamic CRT imports: ${forbidden.join(', ')}`);
    const { backend } = await verifyOccludedPixelStrip(capExe, tmp);
    console.log(`  OK  occluded-window Pixel Strip decoded (${backend}), 0 dynamic CRT imports`);
  } catch (e) {
    console.error(`  FAIL ${e.stack || e}`);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  }
  process.exit(process.exitCode || 0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-smoke-'));
const dataDir = path.join(root, 'data');
const installDir = path.join(root, 'install');
const wowDir = path.join(root, 'World of Warcraft', '_forever_');
fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
const addons = path.join(wowDir, 'Interface', 'AddOns');
const logFile = path.join(dataDir, 'forever-ai-companion.log');

const HEADER = { 'x-forever-ai-companion': '1', 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`\n=== ${msg}`);
const ok = (msg) => console.log(`  OK  ${msg}`);

// Encodes a JSON request into a genuine Uplink.lua v1 Pixel Strip (3 px cells,
// dark gray levels [0, 40, 80, 120]) and returns an uncompressed 24-bit BMP.
function buildUplinkStripBmp(reqObj, { width = 300, height = 240 } = {}) {
  const CELL_PX = 3;
  const LEVELS = [0, 40, 80, 120];
  const payload = Buffer.from(JSON.stringify(reqObj), 'utf8');
  const head = Buffer.alloc(8);
  head.write('FAIC', 0, 'latin1');
  head[4] = 1;
  head[5] = (payload.length >> 16) & 255;
  head[6] = (payload.length >> 8) & 255;
  head[7] = payload.length & 255;
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(adler32(payload) >>> 0);
  const frame = Buffer.concat([head, payload, sum]);

  const symbols = [];
  for (let i = 0; i < frame.length; i += 3) {
    const b1 = frame[i];
    const b2 = frame[i + 1] || 0;
    const b3 = frame[i + 2] || 0;
    const n = (b1 << 16) | (b2 << 8) | b3;
    symbols.push((n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63);
  }

  const W = Math.floor(width / CELL_PX);
  const dataCols = W - 1;
  const H = 2 + Math.ceil(symbols.length / dataCols);
  if (H * CELL_PX > height) throw new Error(`Strip height ${H * CELL_PX} exceeds test window ${height}`);

  const rgb = Buffer.alloc(width * height * 3, 24);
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
      const cr = LEVELS[(v >> 4) & 3];
      const cg = LEVELS[(v >> 2) & 3];
      const cb = LEVELS[v & 3];
      for (let dy = 0; dy < CELL_PX; dy++) {
        for (let dx = 0; dx < CELL_PX; dx++) {
          const idx = ((r * CELL_PX + dy) * width + (c * CELL_PX + dx)) * 3;
          rgb[idx] = cr;
          rgb[idx + 1] = cg;
          rgb[idx + 2] = cb;
        }
      }
    }
  }

  // Self-verify the rendered strip against grid.js before displaying it.
  const check = decodeGrid({ width, height, channels: 3, data: rgb });
  assert.deepEqual(JSON.parse(check.toString('utf8')), reqObj, 'in-memory strip self-check failed');

  // Top-down 24-bit uncompressed BMP (biHeight = -height).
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
      bmp[d] = rgb[s + 2];
      bmp[d + 1] = rgb[s + 1];
      bmp[d + 2] = rgb[s];
    }
  }
  return bmp;
}

// Spawns a test window rendering a genuine Uplink.lua Pixel Strip completely
// covered by a topmost window, runs ForeverAICompanionCapture.exe against it,
// and verifies grid.js decodeGrid() recovers the exact JSON request.
async function verifyOccludedPixelStrip(captureExePath, tempDir) {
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
  const width = 300;
  const height = 240;
  const bmpPath = path.join(tempDir, 'smoke-strip.bmp');
  fs.writeFileSync(bmpPath, buildUplinkStripBmp(stripReq, { width, height }));
  const title = `FAIC-Smoke-Strip-${process.pid}-${Date.now()}`;

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace FaicSmoke -Name Win32 -MemberDefinition @'
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
'@
try {
  if (-not [FaicSmoke.Win32]::SetProcessDpiAwarenessContext([System.IntPtr](-4))) {
    [void][FaicSmoke.Win32]::SetProcessDPIAware()
  }
} catch {
  [void][FaicSmoke.Win32]::SetProcessDPIAware()
}
$bmpBytes = [System.IO.File]::ReadAllBytes($env:FAIC_SMOKE_BMP)
$bmpStream = New-Object System.IO.MemoryStream(,$bmpBytes)
$bmp = [System.Drawing.Image]::FromStream($bmpStream)
$target = New-Object System.Windows.Forms.Form
$target.Text = $env:FAIC_SMOKE_TITLE
$target.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::Sizable
$target.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$target.Location = New-Object System.Drawing.Point(80, 80)
$target.ClientSize = New-Object System.Drawing.Size(${width}, ${height})
$target.BackgroundImage = $bmp
$target.BackgroundImageLayout = [System.Windows.Forms.ImageLayout]::None

$occluder = New-Object System.Windows.Forms.Form
$occluder.Text = 'FAIC-Smoke-Occluder'
$occluder.TopMost = $true
$occluder.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$occluder.Location = New-Object System.Drawing.Point(40, 40)
$occluder.Size = New-Object System.Drawing.Size(520, 420)
$occluder.BackColor = [System.Drawing.Color]::LimeGreen

$target.Add_Shown({
  [void][FaicSmoke.Win32]::ShowWindow($target.Handle, 4)
  $occluder.Show()
  [void][FaicSmoke.Win32]::ShowWindow($occluder.Handle, 4)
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
      env: { ...process.env, FAIC_SMOKE_BMP: bmpPath, FAIC_SMOKE_TITLE: title },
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

    const decoded = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No valid FRAME received within 15 s (stderr: ${capErr.join('; ')})`)), 15000);
      const rl = readline.createInterface({ input: capture.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const parsed = parseHelperLine(line);
        if (parsed?.type !== 'frame') return;
        try {
          const payload = decodeGrid(parsed.frame);
          if (!payload) return;
          const obj = JSON.parse(payload.toString('utf8'));
          clearTimeout(timer);
          rl.close();
          resolve(obj);
        } catch {
          // Wait for subsequent attempts if a frame arrived mid-paint.
        }
      });
      capture.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Capture helper exited early (code ${code}, stderr: ${capErr.join('; ')})`));
      });
    });

    assert.deepEqual(decoded, stripReq, 'Decoded occluded Pixel Strip JSON mismatch');
    return { backend: capErr.find((l) => l.includes('capture backend:')) || capErr.join('; ') || 'unknown' };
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

function fail(msg) {
  console.error(`  FAIL ${msg}`);
  try { console.error(`\n--- app log ---\n${fs.readFileSync(logFile, 'utf8')}`); } catch { /* no log yet */ }
  try { fs.copyFileSync(logFile, path.join(out, 'app.log')); } catch { /* none */ }
  try {
    console.error(`--- running: ${execFileSync('tasklist', ['/FI', 'IMAGENAME eq ForeverAICompanion.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).trim()}`);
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
  for (let port = 47365; port < 47375; port++) {
    try {
      const r = await request('GET', `http://127.0.0.1:${port}/api/ping`, null, 800);
      if (r.json.app === 'ForeverAICompanion') return `http://127.0.0.1:${port}/`;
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
      assets: [{ name: 'ForeverAICompanion.exe', size: exeBytes.length, digest: `sha256:${sha}`, browser_download_url: `http://127.0.0.1:${port}/exe` }],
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
      ok(`${prefix}${name} saved`);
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
const installed = path.join(installDir, 'ForeverAICompanion.exe');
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
if (!fs.existsSync(path.join(addons, 'ForeverAICompanion', 'ForeverAICompanion.toc'))) fail('addon files missing');
const sentinelPath = path.join(addons, 'ForeverAICompanion', 'slots', 'sentinel.ttf');
const slot2000Path = path.join(addons, 'ForeverAICompanion', 'slots', '2000.ttf');
if (!fs.existsSync(sentinelPath) || fs.statSync(sentinelPath).size === 0) fail('slots/sentinel.ttf missing or empty');
if (!fs.existsSync(slot2000Path)) fail('slots/2000.ttf missing');
if (!decodeSlotFont(fs.readFileSync(sentinelPath)).isSentinel) fail('slots/sentinel.ttf is not a valid Sentinel Font');
if (fs.existsSync(path.join(addons, 'ForeverAICompanion_S50'))) fail('legacy S50 mailbox folder should not be installed');
if (fs.existsSync(path.join(addons, 'ForeverAICompanion', 'sig'))) fail('legacy sig/ folder should not be installed');
ok(`addon ${s.wow.addonVersion} and 2,000-slot Metric Font pool installed (wowRunning=${inst.wowRunning})`);

// 2b. Native Pixel Strip capture helper -----------------------------------------
step('2b. Native Pixel Strip capture helper: extracted, zero dynamic CRT, occluded capture');
const captureExe = path.join(installDir, CAPTURE_EXE_NAME);
await until(`${CAPTURE_EXE_NAME} extracted and active`, () => fs.existsSync(captureExe) && log().includes('Screen reader active.'), 30000);
const captureImports = readPeImports(fs.readFileSync(captureExe));
const forbiddenImports = findForbiddenCrtImports(captureImports);
if (forbiddenImports.length) fail(`${CAPTURE_EXE_NAME} imports dynamic CRT DLL(s): ${forbiddenImports.join(', ')}`);
if (log().includes('FaicReader')) fail('legacy PowerShell screen reader was referenced in log');
const captureRunning = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${CAPTURE_EXE_NAME}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
if (!captureRunning.includes(CAPTURE_EXE_NAME)) fail(`${CAPTURE_EXE_NAME} is not running`);
ok(`${CAPTURE_EXE_NAME} extracted in installDir, running, 0 dynamic CRT imports, log reports "Screen reader active."`);

const stripCheck = await verifyOccludedPixelStrip(captureExe, root).catch((e) => fail(`occluded Pixel Strip check: ${e.message}`));
ok(`occluded-window Pixel Strip decoded to exact JSON request (${stripCheck.backend})`);

// 3. Invisible sending, end to end ----------------------------------------------
step('3. Invisible sending: silent voice + a question spoken like WoW does');
const v = await api(base, 'voice-install', {}, 600000).catch((e) => fail(`voice install: ${e.message}`));
if (!v.active) fail('the voice is not visible to Windows after installing it');
ok('silent voice registered (administrator step done)');

const req = { id: 'smoke-voice-1', question: 'Hola desde la prueba de Windows', lang: 'es', context: { character: { name: 'Smoke', class: 'Hunter', level: 20, race: 'Dwarf' } }, history: [] };
const payload = Buffer.from(JSON.stringify(req), 'utf8');
const head = Buffer.alloc(8);
head.write('FAIC', 0, 'latin1');
head[4] = 1;
head[5] = (payload.length >> 16) & 255; head[6] = (payload.length >> 8) & 255; head[7] = payload.length & 255;
const sum = Buffer.alloc(4);
sum.writeUInt32BE(adler32(payload) >>> 0);
const message = `FAIC:${req.id}:1/1:${Buffer.concat([head, payload, sum]).toString('base64')}`;
// SAPI, like WoW: the voice is chosen from SAPI's own list, and the "audio"
// goes to a file (GitHub's machines have no sound device).
const voices = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', `
$ErrorActionPreference = 'Stop'
$v = New-Object -ComObject SAPI.SpVoice
$tokens = $v.GetVoices()
$names = @(); $ours = $null
for ($i = 0; $i -lt $tokens.Count; $i++) {
  $t = $tokens.Item($i); $n = $t.GetDescription(); $names += $n
  if ($n -like 'ForeverAICompanion*') { $ours = $t }
}
$names -join ', '
if (-not $ours) { throw 'SAPI does not list the ForeverAICompanion voice' }
$v.Voice = $ours
$fs = New-Object -ComObject SAPI.SpFileStream
$fs.Open($env:FAIC_WAV, 3, $false)
$v.AudioOutputStream = $fs
$v.Volume = 0
[void]$v.Speak($env:FAIC_MSG, 0)
$fs.Close()
'spoken'`], { env: { ...process.env, FAIC_MSG: message, FAIC_WAV: path.join(root, 'spoken.wav') }, encoding: 'utf8', timeout: 120000 });
console.log(`  voices: ${voices.trim().replace(/\s*\r?\n\s*/g, ' | ')}`);
const slotsDir = path.join(addons, 'ForeverAICompanion', 'slots');
const answered = await until('the decoded .ttf reply reached slots/', () => {
  for (let i = 1; i <= 20; i++) {
    const file = path.join(slotsDir, `${String(i).padStart(4, '0')}.ttf`);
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
step('6. Uninstalling');
await api(base2, 'uninstall', {}, 600000);
await until('the app closes', async () => !(await findApp()), 60000);
if (fs.existsSync(path.join(addons, 'ForeverAICompanion'))) fail('the addon is still there');
if (fs.existsSync(path.join(addons, 'ForeverAICompanion_S01'))) fail('legacy mailbox folders are still there');
let voiceLeft = true;
try {
  execFileSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Speech\\Voices\\Tokens\\ForeverAICompanion', '/reg:64'], { stdio: 'ignore' });
} catch { voiceLeft = false; }
if (voiceLeft) fail('the voice is still registered');
ok('addon, slots, voice and settings removed; app closed');

gh.close();
console.log('\nAll steps passed.');
process.exit(0);
