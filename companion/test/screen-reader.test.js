// Cross-platform, MSVC-free unit tests for companion/src/screen-reader.js
// and static invariants of companion/capture/ForeverAICompanionCapture.cpp.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from '../src/config.js';
import {
  CAPTURE_EXE_NAME,
  WINDOWS_BACKOFF_MS,
  ensureCaptureHelper,
  parseHelperLine,
  startScreenReader,
} from '../src/uplink/screen-reader.js';
import { findForbiddenCrtImports } from '../scripts/build-capture.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
}

test('parseHelperLine parses READY, NOPERM, valid FRAME, and rejects malformed lines', () => {
  assert.deepEqual(parseHelperLine('READY'), { type: 'ready' });
  assert.deepEqual(parseHelperLine('READY\r'), { type: 'ready' });
  assert.deepEqual(parseHelperLine('NOPERM'), { type: 'noperm' });

  const rgb = Buffer.from([10, 20, 30, 40, 50, 60]); // 2x1 RGB
  const line = `FRAME 7 2 2 1 ${rgb.toString('base64')}`;
  const parsed = parseHelperLine(line);
  assert.equal(parsed?.type, 'frame');
  assert.equal(parsed.frame.seq, 7);
  assert.equal(parsed.frame.attempt, 2);
  assert.equal(parsed.frame.width, 2);
  assert.equal(parsed.frame.height, 1);
  assert.equal(parsed.frame.channels, 3);
  assert.deepEqual(parsed.frame.data, rgb);

  // Malformed inputs
  assert.equal(parseHelperLine(''), null);
  assert.equal(parseHelperLine('OTHER foo'), null);
  assert.equal(parseHelperLine('FRAME 1 1 2 1'), null);
  assert.equal(parseHelperLine('FRAME 1 1 2 1 AAAA extra'), null);
  assert.equal(parseHelperLine('FRAME 0 1 2 1 ' + rgb.toString('base64')), null);
  assert.equal(parseHelperLine('FRAME 1 0 2 1 ' + rgb.toString('base64')), null);
  assert.equal(parseHelperLine('FRAME 1 1 0 1 ' + rgb.toString('base64')), null);
  assert.equal(parseHelperLine('FRAME 1 1 2 2 ' + rgb.toString('base64')), null); // wrong byte count
  assert.equal(parseHelperLine('FRAME 1 1 2 1 !!!!!!!!'), null); // invalid base64 chars
  assert.equal(parseHelperLine('FRAME NaN 1 2 1 ' + rgb.toString('base64')), null);
});

test('ensureCaptureHelper handles first extract, SHA-256 skip, locked-file .old-* swap & cleanup, and dev mode', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-capture-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Dev mode missing vs present
  const missingDev = path.join(dir, 'dist', CAPTURE_EXE_NAME);
  assert.equal(ensureCaptureHelper({ exeBytes: null, expectedSha256: null, dir, devExePath: missingDev }), null);
  fs.mkdirSync(path.dirname(missingDev), { recursive: true });
  fs.writeFileSync(missingDev, Buffer.from('dev-binary'));
  assert.equal(ensureCaptureHelper({ exeBytes: null, expectedSha256: null, dir, devExePath: missingDev }), missingDev);

  // 2. Packaged first extract (no .source-sha256 sidecar)
  const v1 = Buffer.from('capture-helper-v1-bytes');
  const sha1 = crypto.createHash('sha256').update(v1).digest('hex');
  const install = path.join(dir, 'install');
  const extracted = ensureCaptureHelper({ exeBytes: v1, expectedSha256: sha1, dir: install });
  assert.equal(extracted, path.join(install, CAPTURE_EXE_NAME));
  assert.deepEqual(fs.readFileSync(extracted), v1);
  assert.deepEqual(fs.readdirSync(install), [CAPTURE_EXE_NAME]);

  // 3. SHA-256 match skips rewriting
  let writes = 0;
  const trackingFs = {
    ...fs,
    writeFileSync: (...a) => { writes++; return fs.writeFileSync(...a); },
  };
  const skipped = ensureCaptureHelper({ exeBytes: v1, expectedSha256: sha1, dir: install, fsOps: trackingFs });
  assert.equal(skipped, extracted);
  assert.equal(writes, 0);

  // 4. Locked-file .old-* swap when existing .exe cannot be unlinked, followed by sweep on next call
  const v2 = Buffer.from('capture-helper-v2-bytes-updated');
  const sha2 = crypto.createHash('sha256').update(v2).digest('hex');
  let lockedOldPath = null;
  const lockedFs = {
    ...fs,
    rmSync(p, opts) {
      if (p === extracted) {
        const e = new Error('EBUSY: file locked');
        e.code = 'EBUSY';
        throw e;
      }
      if (path.basename(p).startsWith(`${CAPTURE_EXE_NAME}.old-`)) {
        lockedOldPath = p;
        const e = new Error('EPERM: still running');
        e.code = 'EPERM';
        throw e;
      }
      return fs.rmSync(p, opts);
    },
  };
  const updated = ensureCaptureHelper({ exeBytes: v2, expectedSha256: sha2, dir: install, fsOps: lockedFs });
  assert.equal(updated, extracted);
  assert.deepEqual(fs.readFileSync(updated), v2);
  assert.ok(lockedOldPath && fs.existsSync(lockedOldPath), 'locked old binary was renamed to .old-*');
  assert.deepEqual(fs.readFileSync(lockedOldPath), v1);

  // Next startup sweeps the stale .old-* file once unlocked.
  ensureCaptureHelper({ exeBytes: v2, expectedSha256: sha2, dir: install });
  assert.equal(fs.existsSync(lockedOldPath), false, 'stale .old-* swept on subsequent check');
  assert.deepEqual(fs.readdirSync(install), [CAPTURE_EXE_NAME]);
});

test('startScreenReader logs dev-mode hint and returns no-op when dev exe is missing', () => {
  const logs = [];
  const missing = path.join(os.tmpdir(), `faic-nonexistent-${Date.now()}.exe`);
  const reader = startScreenReader({
    onFrame: () => {},
    log: (m) => logs.push(m),
    platform: 'win32',
    packaged: false,
    devExePath: missing,
  });
  assert.equal(typeof reader.stop, 'function');
  reader.stop();
  assert.ok(logs.includes('Screen reader unavailable in dev mode: run "npm run build:capture" first.'));
});

test('startScreenReader handles READY, FRAME, stderr logs, and stdin-EOF graceful shutdown with a fake child', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-sr-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const eofMarker = path.join(dir, 'eof-exit.txt');
  const script = path.join(dir, 'fake-helper.mjs');
  const rgb = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]); // 2x2 RGB
  fs.writeFileSync(script, `
import fs from 'node:fs';
process.stderr.write('capture backend: wgc\\n');
process.stdout.write('READY\\n');
process.stdout.write('FRAME 1 1 2 2 ${rgb.toString('base64')}\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(eofMarker)}, 'clean-eof');
  process.exit(0);
});
`);

  const devExe = path.join(dir, CAPTURE_EXE_NAME);
  fs.writeFileSync(devExe, 'placeholder');
  const logs = [];
  const frames = [];
  let capturedSpawn = null;

  const reader = startScreenReader({
    onFrame: (f) => frames.push(f),
    log: (m) => logs.push(m),
    captureHeight: 160,
    platform: 'win32',
    packaged: false,
    devExePath: devExe,
    spawnImpl: (exe, args, opts) => {
      capturedSpawn = { exe, args, opts };
      return spawn(process.execPath, [script, ...args], opts);
    },
  });
  t.after(() => reader.stop());

  await waitFor(() => frames.length === 1 && logs.includes('Screen reader active.'));
  assert.equal(capturedSpawn.exe, devExe);
  assert.deepEqual(capturedSpawn.args, ['--capture', '160']);
  assert.deepEqual(capturedSpawn.opts.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(capturedSpawn.opts.windowsHide, true);
  assert.ok(logs.includes('Screen reader: capture backend: wgc'));
  assert.equal(frames[0].seq, 1);
  assert.equal(frames[0].attempt, 1);
  assert.equal(frames[0].width, 2);
  assert.equal(frames[0].height, 2);
  assert.equal(frames[0].channels, 3);
  assert.deepEqual(frames[0].data, rgb);

  reader.stop();
  await waitFor(() => fs.existsSync(eofMarker));
  assert.equal(fs.readFileSync(eofMarker, 'utf8'), 'clean-eof');
});

test('startScreenReader applies capped Windows crash backoff and resets on READY', async (t) => {
  assert.deepEqual(WINDOWS_BACKOFF_MS, [3000, 10000, 30000]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-sr-backoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const counterFile = path.join(dir, 'run-count.txt');
  const script = path.join(dir, 'crash-helper.mjs');
  // Runs 1..3: crash immediately before READY -> delays 40, 120, 240 (capped).
  // Run 4: emit READY (resets backoff!) then crash -> delay resets to 40.
  // Run 5: emit READY and stay alive until stdin EOF.
  fs.writeFileSync(script, `
import fs from 'node:fs';
const f = ${JSON.stringify(counterFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
if (n <= 3) process.exit(1);
if (n === 4) {
  process.stdout.write('READY\\n');
  setTimeout(() => process.exit(2), 20);
} else {
  process.stdout.write('READY\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
`);

  const devExe = path.join(dir, CAPTURE_EXE_NAME);
  fs.writeFileSync(devExe, 'placeholder');
  const spawnTimes = [];
  const exitTimes = [];
  const logs = [];

  const reader = startScreenReader({
    onFrame: () => {},
    log: (m) => logs.push(m),
    platform: 'win32',
    packaged: false,
    devExePath: devExe,
    windowsBackoffMs: [40, 200, 400],
    spawnImpl: (_exe, args, opts) => {
      spawnTimes.push(Date.now());
      const child = spawn(process.execPath, [script, ...args], opts);
      child.on('exit', () => exitTimes.push(Date.now()));
      return child;
    },
  });
  t.after(() => reader.stop());

  await waitFor(() => spawnTimes.length >= 5 && logs.filter((l) => l === 'Screen reader active.').length >= 2, 6000);
  reader.stop();

  const exitLogs = logs.filter((l) => l.startsWith('The screen reader exited'));
  assert.equal(exitLogs.length, 4);
  // Measure pure restart timer delay (exit -> next spawn) without process startup jitter.
  // Runs 1->2 (40ms), 2->3 (200ms), 3->4 (400ms), 4->5 (reset to 40ms after READY).
  const gap12 = spawnTimes[1] - exitTimes[0];
  const gap23 = spawnTimes[2] - exitTimes[1];
  const gap34 = spawnTimes[3] - exitTimes[2];
  const gap45 = spawnTimes[4] - exitTimes[3];
  assert.ok(gap23 > gap12, `second backoff (${gap23}ms) should exceed first (${gap12}ms)`);
  assert.ok(gap34 > gap23, `third backoff (${gap34}ms) should exceed second (${gap23}ms)`);
  assert.ok(gap45 < gap34, `backoff after READY (${gap45}ms) should reset below cap (${gap34}ms)`);
});

test('startScreenReader preserves macOS NOPERM and exit-code-3 quiet retry behavior', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-sr-mac-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const counterFile = path.join(dir, 'mac-runs.txt');
  const script = path.join(dir, 'fake-mac.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
const f = ${JSON.stringify(counterFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
if (n <= 2) {
  process.stdout.write('NOPERM\\n');
  setTimeout(() => process.exit(3), 10);
} else {
  process.stdout.write('READY\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
`);

  const logs = [];
  let launchCount = 0;
  let capturedArgs = null;

  const reader = startScreenReader({
    onFrame: () => {},
    log: (m) => logs.push(m),
    platform: 'darwin',
    helper: () => '/fake/ForeverAICompanion',
    macRetryMs: 60,
    spawnImpl: (_exe, args, opts) => {
      launchCount++;
      capturedArgs = args;
      return spawn(process.execPath, [script, ...args], opts);
    },
  });
  t.after(() => reader.stop());

  await waitFor(() => launchCount >= 3 && logs.includes('Screen reader active.'), 5000);
  reader.stop();

  assert.deepEqual(capturedArgs, ['--capture', '160', '--no-prompt']);
  const noPermLogs = logs.filter((l) => l.includes('no Screen Recording permission'));
  assert.equal(noPermLogs.length, 1, 'NOPERM message logged only once across quiet retries');
  assert.equal(logs.filter((l) => l.includes('exited (code 3)')).length, 0, 'exit code 3 retries quietly');
});

test('ForeverAICompanionCapture.cpp satisfies required native Win32/WinRT static invariants', () => {
  const cppPath = path.join(ROOT, 'capture', 'ForeverAICompanionCapture.cpp');
  const src = fs.readFileSync(cppPath, 'utf8');
  assert.ok(src.includes('DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2'), 'sets Per-Monitor V2 DPI awareness');
  assert.ok(src.includes('IsBorderRequired'), 'suppresses & verifies WGC yellow capture border');
  assert.ok(src.includes('IsCursorCaptureEnabled'), 'disables cursor capture in WGC');
  assert.ok(src.includes('PW_RENDERFULLCONTENT'), 'uses PrintWindow(PW_RENDERFULLCONTENT) fallback');
  assert.ok(src.includes('STD_INPUT_HANDLE') && src.includes('ReadFile'), 'watches stdin EOF for clean exit');
  assert.ok(src.includes('CreateForWindow') && src.includes('CreateForMonitor'), 'supports window and monitor WGC');
  assert.ok(src.includes('DXGI_ERROR_DEVICE_REMOVED') && src.includes('D3D_DRIVER_TYPE_WARP'), 'handles device loss with WARP fallback');
  assert.ok(src.includes('E_ACCESSDENIED'), 'handles UIPI E_ACCESSDENIED backoff');

  // Verify build-capture.mjs forbidden CRT matcher catches dynamic CRT DLLs and allows OS DLLs.
  assert.deepEqual(findForbiddenCrtImports(['KERNEL32.dll', 'USER32.dll', 'd3d11.dll', 'dwmapi.dll']), []);
  assert.deepEqual(
    findForbiddenCrtImports(['KERNEL32.dll', 'VCRUNTIME140.dll', 'MSVCP140.dll', 'ucrtbase.dll']),
    ['VCRUNTIME140.dll', 'MSVCP140.dll', 'ucrtbase.dll'],
  );
});

// ---- Track 8 (#43): Rune Halo Capstone locator + StripTracker signature --------------------
// Static, MSVC-free pins of the wire contract in test/fixtures/rune-halo/README.md §2/§4.
// The behavioural proof (golden TGAs through the real locator) is scripts/capture-selftest.mjs.

const captureSource = () => {
  const cpp = fs.readFileSync(path.join(ROOT, 'capture', 'ForeverAICompanionCapture.cpp'), 'utf8');
  const hdrPath = path.join(ROOT, 'capture', 'rune_locator.h');
  assert.ok(fs.existsSync(hdrPath), 'pure locator/tracker logic lives in capture/rune_locator.h');
  const hdr = fs.readFileSync(hdrPath, 'utf8');
  assert.match(cpp, /#include "rune_locator\.h"/, 'the helper includes the shared locator header');
  return { cpp, hdr, all: `${hdr}\n${cpp}` };
};

// Body of the function whose declaration matches `re` (which must end right before the `{`).
function functionBody(src, re) {
  const m = re.exec(src);
  assert.ok(m, `function ${re} not found`);
  let i = m.index + m[0].length;
  assert.equal(src[i], '{', `${re} must be followed by a body`);
  let depth = 0;
  const start = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unbalanced braces');
}

test('StripTracker hashes the Capstone signature and advances seq / resets tries when it changes', () => {
  const { all } = captureSource();
  const tracker = /struct StripTracker \{[\s\S]*?\n\};/.exec(all);
  assert.ok(tracker, 'StripTracker struct present');
  assert.match(tracker[0], /uint32_t signature/, 'tracker keeps the last Capstone signature');
  assert.match(tracker[0], /bool hasSignature/, 'tracker distinguishes legacy strips (no signature)');
  assert.match(tracker[0], /bool visible/, 'tracker still tracks marker visibility');

  const body = functionBody(all, /bool ShouldEmitStrip\([^)]*\)\s*/);
  assert.match(body, /!hasMarker[\s\S]*visible = false/, 'marker loss resets visibility');
  assert.match(body, /tracker\.signature != signature/, 'a different signature is a new strip');
  assert.match(body, /tracker\.seq\+\+/, 'new strip advances seq');
  assert.match(body, /tracker\.tries = 0/, 'new strip resets tries');
  assert.match(body, /lastEmitAt = Clock::time_point\{\}/, 'new strip resets the retry spacing');
  assert.match(body, /tracker\.tries >= kMaxAttempts/, 'at most kMaxAttempts tries per seq');
  assert.match(body, /kAttemptSpacing/, 'retry spacing is enforced');
  assert.match(all, /constexpr int kMaxAttempts = 3;/);
  assert.match(all, /kAttemptSpacing = std::chrono::milliseconds\(40\)/);
});

test('Capstone signature is FNV-1a 32 over the 26 CAPSTONE_HDR cells in contract order', () => {
  const { all } = captureSource();
  assert.match(all, /2166136261u?/, 'FNV-1a 32 offset basis');
  assert.match(all, /16777619u?/, 'FNV-1a 32 prime');
  const m = /kCapstoneHdr\[26\]\[2\]\s*=\s*\{([\s\S]*?)\};/.exec(all);
  assert.ok(m, 'kCapstoneHdr[26][2] table present');
  const cells = [...m[1].matchAll(/\{\s*(\d+)\s*,\s*(\d+)\s*\}/g)].map((x) => `${x[1]},${x[2]}`);
  const readme = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'rune-halo', 'README.md'), 'utf8');
  const block = /CAPSTONE_HDR` coordinates:\s*```\s*([\s\S]*?)```/.exec(readme);
  assert.ok(block, 'contract lists CAPSTONE_HDR');
  const contract = [...block[1].matchAll(/\((\d+),(\d+)\)/g)].map((x) => `${x[1]},${x[2]}`);
  assert.equal(contract.length, 26);
  assert.deepEqual(cells, contract, 'header cells match the contract, in order');
  // Capstone keystone signature cells (9,1)=2 (10,1)=3 (10,2)=1.
  assert.match(all, /CellDigit\(v, x0, y0, s, cal, 9, 1\) == 2/);
  assert.match(all, /CellDigit\(v, x0, y0, s, cal, 10, 1\) == 3/);
  assert.match(all, /CellDigit\(v, x0, y0, s, cal, 10, 2\) == 1/);
});

test('Locator keeps the verified prototype thresholds and the relaxed swatch test (dist >= white / 6)', () => {
  const { all } = captureSource();
  assert.match(all, /kFlipThreshold = 24 \* 3/, '|dlum| >= 24 (in 3x luminance units)');
  assert.match(all, /kMinFlips = 8/, '>= 8 evenly spaced flips');
  assert.match(all, /gap >= 2 && gap <= 8/, 'flip gap 2..8');
  assert.match(all, /std::abs\(gap - spacing\) <= 1/, 'gap tolerance +-1');
  const swatches = functionBody(all, /bool SwatchesDistinct\([^)]*\)\s*/);
  assert.match(swatches, /white \/ 6/, 'dist >= white / 6');
  assert.match(swatches, /std::sqrt/, 'euclidean RGB distance (not GrayRgb) so coloured swatches pass');
  assert.doesNotMatch(swatches, /GrayRgb/, 'relaxed GrayRgb for the Capstone path');
  // The legacy strip detector is not relaxed: it still demands gray calibration cells.
  const legacy = functionBody(all, /bool DetectMarkerRgb\([^)]*\)\s*/);
  assert.match(legacy, /GrayRgb/);
  assert.match(legacy, /white \/ 6/);
});

test('Capture pipeline checks legacy strip, then cached 80x80 ROI, then a stride=2 full scan; tight crop box', () => {
  const { all } = captureSource();
  assert.match(all, /kScanStride = 2/);
  assert.match(all, /kRoiSize = 80/);
  assert.match(all, /kCropLeft = 90/);
  assert.match(all, /kCropTop = 80/);
  assert.match(all, /kCropRight = 100/);
  assert.match(all, /kCropBottom = 88/);
  const proc = functionBody(all, /void Process\(FrameSource& src[^)]*\)\s*/);
  const iLegacy = proc.indexOf('DetectMarkerRgb');
  const iRoi = proc.indexOf('kSlotRoi');
  const iFull = proc.indexOf('kSlotFull');
  assert.ok(iLegacy >= 0 && iRoi > iLegacy && iFull > iRoi, 'legacy -> cached ROI -> full-viewport scan');
  assert.match(proc, /captureHeight/, 'legacy strip crop is still the --capture height (160)');
  assert.match(all, /kDefaultCaptureHeight = 160/);
  assert.match(all, /hit\.x - kCropLeft \* hit\.cell/, 'crop is anchored on the Capstone origin');
});

test('idle full-viewport scans throttle (100 ms cold / 250 ms cached), WGC caps at ~30 Hz, and per-poll ROI check stays', () => {
  const { all, cpp } = captureSource();
  assert.match(all, /kFullScanInterval = std::chrono::milliseconds\(100\)/);
  assert.match(all, /kCachedFullScanInterval = std::chrono::milliseconds\(250\)/);
  assert.match(cpp, /kWgcMinProcessInterval = std::chrono::milliseconds\(33\)/);
  // A hold lasts >= 260 ms: at 100 ms cold a full scan lands inside the first hold, and at 33 ms WGC polling the ROI runs ~8x/hold.
  const hold = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'rune-halo', 'README.md'), 'utf8');
  assert.match(hold, /`hold` \| `gap`[\s\S]*\| 0\.26,/);
  const proc = functionBody(all, /void Process\(FrameSource& src[^)]*\)\s*/);
  assert.match(proc, /if \(cacheValid_\) \{[\s\S]*kSlotRoi/, 'the cached ROI is checked on every poll');
  assert.match(proc, /fullInterval = cacheValid_ \? kCachedFullScanInterval : kFullScanInterval/);
  assert.match(proc, /!found && \(!fullScanned_ \|\| \(now - lastFullScanAt_\) >= fullInterval\)/, 'only the idle full scan is throttled');
});

test('the whole-screen GDI fallback blits only the rectangles the pipeline asks for, not the whole screen each poll', () => {
  const { cpp } = captureSource();
  assert.match(cpp, /class ScreenBlitSource final : public FrameSource/, 'a FrameSource that blits per Map()');
  const map = functionBody(cpp, /bool Map\(int, int x, int y, int w, int h, PixelView& out\) override\s*(?=\{[^}]*BitBlt)/);
  assert.match(map, /BitBlt\(memDC_, x, y, w, h, screenDC_, x, y, SRCCOPY\)/, 'partial BitBlt of exactly the requested rectangle');
  const session = functionBody(cpp, /GdiOutcome RunGdiSession\([^)]*\)\s*/);
  assert.doesNotMatch(session, /BitBlt\(memDC, 0, 0, clientW, clientH/, 'no unconditional full-screen BitBlt per poll');
});

test('READY / FRAME stdout framing is unchanged and the build still statically links the CRT', () => {
  const { cpp } = captureSource();
  assert.match(cpp, /EmitStdoutLine\("READY"\)/);
  const emit = functionBody(cpp, /void EmitFrame\([^)]*\)\s*/);
  assert.match(
    emit,
    /"FRAME " \+ std::to_string\(seq\) \+ " " \+ std::to_string\(attempt\) \+\s*" " \+ std::to_string\(width\) \+ " " \+ std::to_string\(height\) \+ " " \+\s*Base64Encode/,
  );
  assert.match(cpp, /\/\/   FRAME <seq> <attempt> <width> <height> <base64 RGB>/);
  const build = fs.readFileSync(path.join(ROOT, 'scripts', 'build-capture.mjs'), 'utf8');
  assert.match(build, /'\/MT'/, 'static CRT (/MT, never /MD)');
  assert.doesNotMatch(build, /'\/MD'/);
  assert.match(build, /findForbiddenCrtImports\(imports\)/, 'build refuses dynamic CRT imports');
});
