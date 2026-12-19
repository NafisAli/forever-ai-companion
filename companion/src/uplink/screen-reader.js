// Reads the addon's Pixel Strip straight from the game window while it runs.
//
// Windows: a build-time-compiled pure-native x64 C++20/WinRT helper
// (capture/ForeverAICompanionCapture.cpp -> ForeverAICompanionCapture.exe)
// watches the top-left 40x9 px marker box of the WoW window using Windows
// Graphics Capture (WGC, occlusion-safe, borderless) with automatic fallback
// to PrintWindow(PW_RENDERFULLCONTENT).
//
// macOS: the app's native part does the same with ScreenCaptureKit
// (macos/App.swift, --capture), which also reads the game window when other
// windows cover it. It needs the Screen Recording permission: without it the
// helper exits ("NOPERM") instead of asking, and is tried again now and then
// (the player is asked when they choose the on-screen line, see mac-voice.js).
//
// Both helpers speak the same line protocol on stdout:
//   READY
//   NOPERM                                         (macOS only)
//   FRAME <seq> <attempt> <width> <height> <base64 RGB>
// `seq` counts strip appearances; each appearance is grabbed up to 3 times.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { captureHelperExe, captureHelperSha256 } from '../assets.js';
import { ROOT } from '../config.js';
import { installDir, isPackaged, nativeHelper } from '../app/system.js';

export const CAPTURE_HEIGHT = 160; // px from the top of the window
export const CAPTURE_EXE_NAME = 'ForeverAICompanionCapture.exe';
export const WINDOWS_BACKOFF_MS = [3000, 10000, 30000];
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sweepOldHelpers(dir, fsOps = fs) {
  try {
    for (const name of fsOps.readdirSync(dir)) {
      if (name.startsWith(`${CAPTURE_EXE_NAME}.old-`)) {
        try { fsOps.rmSync(path.join(dir, name), { force: true }); } catch { /* still in use */ }
      }
    }
  } catch { /* folder may not exist yet */ }
}

// Parses one stdout line emitted by the Windows or macOS capture helper.
// Returns { type: 'ready' } | { type: 'noperm' } | { type: 'frame', frame } | null.
export function parseHelperLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return null;
  if (trimmed === 'READY') return { type: 'ready' };
  if (trimmed === 'NOPERM') return { type: 'noperm' };
  if (!trimmed.startsWith('FRAME ')) return null;
  const parts = trimmed.split(' ');
  if (parts.length !== 6) return null;
  const seq = Number(parts[1]);
  const attempt = Number(parts[2]);
  const width = Number(parts[3]);
  const height = Number(parts[4]);
  const b64 = parts[5];
  if (
    !Number.isInteger(seq) || seq < 1
    || !Number.isInteger(attempt) || attempt < 1
    || !Number.isInteger(width) || width < 1
    || !Number.isInteger(height) || height < 1
    || !b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)
  ) {
    return null;
  }
  const data = Buffer.from(b64, 'base64');
  if (data.length !== width * height * 3) return null;
  return {
    type: 'frame',
    frame: { seq, attempt, width, height, channels: 3, data },
  };
}

// Ensures ForeverAICompanionCapture.exe is ready on disk and returns its path,
// or null when unavailable in dev mode.
// - Packaged mode (exeBytes provided): verifies direct on-disk SHA-256 against
//   expectedSha256 (no sidecar file), writes via .new, renames a locked .exe
//   to .old-<ticks>, and sweeps stale .old-* files best-effort.
// - Dev mode (exeBytes null/undefined): returns devExePath when present, else null.
export function ensureCaptureHelper({
  exeBytes = null,
  expectedSha256 = null,
  dir = installDir(),
  devExePath = path.join(ROOT, 'dist', CAPTURE_EXE_NAME),
  fsOps = fs,
} = {}) {
  if (!exeBytes) {
    return devExePath && fsOps.existsSync(devExePath) ? devExePath : null;
  }
  const bytes = Buffer.isBuffer(exeBytes) ? exeBytes : Buffer.from(exeBytes);
  const wantSha = String(expectedSha256 || sha256Hex(bytes)).toLowerCase();
  const target = path.join(dir, CAPTURE_EXE_NAME);

  if (fsOps.existsSync(target)) {
    try {
      const currentSha = sha256Hex(fsOps.readFileSync(target));
      if (currentSha === wantSha) {
        sweepOldHelpers(dir, fsOps);
        return target;
      }
    } catch { /* fall through to re-extract */ }
  }

  fsOps.mkdirSync(dir, { recursive: true });
  const tmp = `${target}.new-${process.pid}-${Date.now()}`;
  let movedOld = null;
  try {
    fsOps.writeFileSync(tmp, bytes);
    if (fsOps.existsSync(target)) {
      try {
        fsOps.rmSync(target);
      } catch {
        movedOld = `${target}.old-${Date.now()}`;
        fsOps.renameSync(target, movedOld);
      }
    }
    fsOps.renameSync(tmp, target);
  } catch (e) {
    if (movedOld && !fsOps.existsSync(target)) {
      try { fsOps.renameSync(movedOld, target); } catch { /* best-effort rollback */ }
    }
    throw e;
  } finally {
    try { fsOps.rmSync(tmp, { force: true }); } catch { /* already moved or absent */ }
  }
  sweepOldHelpers(dir, fsOps);
  return target;
}

// Starts the native capture helper and restarts it if it dies.
// onFrame({ seq, attempt, width, height, channels, data }).
// wholeScreen: watch the top of the primary screen instead of the WoW window (tests).
export function startScreenReader({
  onFrame,
  log = () => {},
  captureHeight = CAPTURE_HEIGHT,
  wholeScreen = false,
  helper = nativeHelper,
  platform = process.platform,
  packaged = isPackaged(),
  spawnImpl = spawn,
  captureDir = installDir(),
  captureExeBytes = captureHelperExe,
  captureExeSha256 = captureHelperSha256,
  devExePath = path.join(ROOT, 'dist', CAPTURE_EXE_NAME),
  windowsBackoffMs = WINDOWS_BACKOFF_MS,
  macRetryMs = 30000,
  stopKillTimeoutMs = 1500,
} = {}) {
  const mac = platform === 'darwin';
  const win = platform === 'win32';
  if (!win && !mac) return { stop() {} };

  let exe = null;
  let args = [];
  let spawnOpts = { stdio: ['pipe', 'pipe', 'pipe'] };

  if (mac) {
    exe = helper();
    if (!exe) return { stop() {} };
    args = ['--capture', String(captureHeight), '--no-prompt', ...(wholeScreen ? ['--whole-screen'] : [])];
  } else {
    try {
      exe = packaged
        ? ensureCaptureHelper({
          exeBytes: typeof captureExeBytes === 'function' ? captureExeBytes() : captureExeBytes,
          expectedSha256: typeof captureExeSha256 === 'function' ? captureExeSha256() : captureExeSha256,
          dir: captureDir,
          devExePath: null,
        })
        : ensureCaptureHelper({ exeBytes: null, expectedSha256: null, dir: captureDir, devExePath });
    } catch (e) {
      log(`Could not prepare the screen reader: ${e.message}`);
      return { stop() {} };
    }
    if (!exe) {
      log('Screen reader unavailable in dev mode: run "npm run build:capture" first.');
      return { stop() {} };
    }
    args = ['--capture', String(captureHeight), ...(wholeScreen ? ['--whole-screen'] : [])];
    spawnOpts = { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  }

  let child = null;
  let stopped = false;
  let restartTimer = null;
  let killTimer = null;
  let noPermission = false;
  let backoffIndex = 0;

  const launch = () => {
    if (stopped) return;
    // stdin stays open: the helper exits cleanly on stdin EOF when this app stops.
    child = spawnImpl(exe, args, spawnOpts);
    child.stdin?.on('error', () => {});
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const parsed = parseHelperLine(line);
      if (!parsed) return;
      if (parsed.type === 'ready') {
        noPermission = false;
        backoffIndex = 0;
        log('Screen reader active.');
        return;
      }
      if (parsed.type === 'noperm') {
        if (!noPermission) log('Screen reader: no Screen Recording permission (only needed for the on-screen line).');
        noPermission = true;
        return;
      }
      if (parsed.type === 'frame') {
        try {
          onFrame(parsed.frame);
        } catch (e) {
          log(`Error processing the strip: ${e.message}`);
        }
      }
    });
    child.stderr?.on('data', (d) => {
      for (const raw of String(d).split(/\r?\n/)) {
        const text = raw.trim();
        if (text) log(`Screen reader: ${text}`);
      }
    });
    child.on('exit', (code) => {
      lines.close();
      clearTimeout(killTimer);
      killTimer = null;
      child = null;
      if (stopped) return;
      // No permission yet (macOS): checked again every half a minute, quietly.
      if (mac && code === 3) {
        restartTimer = setTimeout(launch, macRetryMs);
        return;
      }
      const delay = win
        ? windowsBackoffMs[Math.min(backoffIndex, windowsBackoffMs.length - 1)]
        : windowsBackoffMs[0];
      if (win) backoffIndex = Math.min(backoffIndex + 1, windowsBackoffMs.length - 1);
      log(`The screen reader exited (code ${code}); restarting in ${Math.round(delay / 1000)} s.`);
      restartTimer = setTimeout(launch, delay);
    });
    child.on('error', (e) => log(`Could not start the screen reader: ${e.message}`));
  };
  launch();

  return {
    stop() {
      stopped = true;
      clearTimeout(restartTimer);
      restartTimer = null;
      if (!child) return;
      const c = child;
      clearTimeout(killTimer);
      try { c.stdin?.end(); } catch { /* already closed */ }
      killTimer = setTimeout(() => {
        if (c.exitCode === null && c.signalCode === null) {
          try { c.kill(); } catch { /* already gone */ }
        }
      }, stopKillTimeoutMs);
      killTimer.unref?.();
    },
  };
}
