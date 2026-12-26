// Behavioural self-test for the Windows capture helper's Rune Halo locator, StripTracker and
// capture pipeline (companion/capture/rune_locator.h). NOT part of `npm test`: it needs MSVC.
//
//   node scripts/capture-selftest.mjs [--keep] [--quiet]
//
// It compiles a tiny throwaway C++ harness (cl.exe, same toolchain discovery as
// build-capture.mjs; output in the OS temp dir, never dist/) that #includes the SAME header the
// real helper uses, then feeds it the golden Rune Halo TGAs (test/fixtures/rune-halo) pasted into
// bright 1920x1080 and 3440x1440 canvases at several offsets, plus a legacy Obsidian strip.
// The harness replays "polls" through CapturePipeline::Process exactly like the exe does and the
// assertions below check the contract (README §2 / §4): origin, cell, signature, tight crop,
// ROI-then-full scan, tracker seq/tries, legacy 160 px path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.js';
import { findVcvars64 } from './build-capture.mjs';
import { renderGrid } from '../test/helpers.js';
import { beatLayout, paintBeat } from '../test/halo-image.js';
import { beltCells, paintCells, styleDigits, SWATCHES } from '../test/style-image.js';
import { UPLINK_STYLES, capstoneSignature, locate, uplinkStyle } from '../src/uplink/rune-halo.js';
import { PERSONAS } from '../src/context/personas.js';
import { startScreenReader } from '../src/uplink/screen-reader.js';

const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'rune-halo');
const CAPTURE_DIR = path.join(ROOT, 'capture');
const SNOW = [212, 220, 228]; // the bright background the goldens were composited over
const CAPSTONE_HDR = [
  [1, 2], [9, 2], [0, 3], [1, 3], [5, 3], [9, 3], [10, 3], [0, 4], [1, 4], [4, 4], [5, 4], [6, 4],
  [9, 4], [10, 4], [0, 5], [1, 5], [5, 5], [9, 5], [10, 5], [1, 6], [2, 6], [8, 6], [9, 6], [2, 7],
  [5, 7], [8, 7],
];
const ARGS = new Set(process.argv.slice(2));
const log = (...a) => { if (!ARGS.has('--quiet')) console.log(...a); };

// ------------------------------------------------------------------------------------------
// The harness (compiled with cl.exe). Everything interesting lives in rune_locator.h.
// ------------------------------------------------------------------------------------------
const HARNESS_CPP = String.raw`
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <sstream>
#include <string>
#include <vector>
// The helper itself, minus its entry point: the wire command below prints FRAME lines with its own encoder.
#define wmain CaptureHelperMain
#include "ForeverAICompanionCapture.cpp"
#undef wmain

using namespace capture;

struct Halo { std::vector<uint8_t> rgb; int w = 0, h = 0; };
struct Canvas { std::vector<uint8_t> px; int W = 0, H = 0, bpp = 3; };

class CanvasSource final : public FrameSource {
 public:
  explicit CanvasSource(Canvas& c) : c_(c) {}
  bool Map(int, int x, int y, int w, int h, PixelView& out) override {
    out.pitch = static_cast<size_t>(c_.W) * c_.bpp;
    out.base = c_.px.data() + static_cast<size_t>(y) * out.pitch + static_cast<size_t>(x) * c_.bpp;
    out.bpp = c_.bpp; out.w = w; out.h = h;
    return true;
  }
  void Unmap(int) override {}
 private:
  Canvas& c_;
};

static uint32_t Fnv(const uint8_t* p, size_t n) {
  uint32_t h = kFnvOffsetBasis;
  for (size_t i = 0; i < n; ++i) { h ^= p[i]; h *= kFnvPrime; }
  return h;
}

struct Sink final : FrameSink {
  bool wire = false; bool got = false; uint64_t seq = 0; int attempt = 0, w = 0, h = 0; uint32_t hash = 0;
  void Emit(uint64_t s, int a, int ww, int hh, const std::vector<uint8_t>& rgb) override {
    got = true; seq = s; attempt = a; w = ww; h = hh; hash = Fnv(rgb.data(), rgb.size());
    if (wire) EmitFrame(s, a, ww, hh, rgb);
  }
};

static void SetPx(Canvas& c, int x, int y, uint8_t r, uint8_t g, uint8_t b) {
  uint8_t* p = c.px.data() + (static_cast<size_t>(y) * c.W + x) * c.bpp;
  if (c.bpp == 4) { p[0] = b; p[1] = g; p[2] = r; p[3] = 255; } else { p[0] = r; p[1] = g; p[2] = b; }
}

static double TimeNs(int iters, auto&& fn) {
  auto t0 = std::chrono::steady_clock::now();
  for (int i = 0; i < iters; ++i) fn();
  auto t1 = std::chrono::steady_clock::now();
  return std::chrono::duration<double, std::nano>(t1 - t0).count() / iters;
}

int main(int argc, char** argv) {
  if (argc < 2) return 2;
  std::ifstream script(argv[1]);
  std::map<std::string, Halo> halos;
  std::map<std::string, Canvas> canvases;
  auto pipeline = std::make_unique<CapturePipeline>(160);
  StripTracker tracker{};
  const Clock::time_point epoch(std::chrono::seconds(100));
  std::string line;
  int pollNo = 0;
  bool wire = false;
  volatile int sink_hits = 0;
  while (std::getline(script, line)) {
    std::istringstream in(line);
    std::string cmd; in >> cmd;
    if (cmd == "halo") {
      std::string id, path; Halo h; in >> id >> path >> h.w >> h.h;
      std::ifstream f(path, std::ios::binary);
      h.rgb.resize(static_cast<size_t>(h.w) * h.h * 3);
      f.read(reinterpret_cast<char*>(h.rgb.data()), static_cast<std::streamsize>(h.rgb.size()));
      if (!f) { std::printf("ERROR halo %s\n", path.c_str()); return 1; }
      halos[id] = std::move(h);
    } else if (cmd == "canvas") {
      std::string id; Canvas c; in >> id >> c.W >> c.H >> c.bpp;
      c.px.assign(static_cast<size_t>(c.W) * c.H * c.bpp, 0);
      canvases[id] = std::move(c);
    } else if (cmd == "fill") {
      std::string id; int r, g, b; in >> id >> r >> g >> b;
      Canvas& c = canvases[id];
      for (int y = 0; y < c.H; ++y) for (int x = 0; x < c.W; ++x) SetPx(c, x, y, (uint8_t)r, (uint8_t)g, (uint8_t)b);
    } else if (cmd == "busy") {  // hostile "game world": constant luminance flips, no ruler
      std::string id; in >> id;
      Canvas& c = canvases[id];
      for (int y = 0; y < c.H; ++y) for (int x = 0; x < c.W; ++x)
        SetPx(c, x, y, (uint8_t)((x * 7 + y * 3) % 256), (uint8_t)((x * 13) % 256), (uint8_t)((y * 5) % 256));
    } else if (cmd == "paste") {
      std::string cid, hid; int ox, oy; in >> cid >> hid >> ox >> oy;
      Canvas& c = canvases[cid]; const Halo& h = halos[hid];
      for (int y = 0; y < h.h; ++y) for (int x = 0; x < h.w; ++x) {
        int cx = ox + x, cy = oy + y;
        if (cx < 0 || cy < 0 || cx >= c.W || cy >= c.H) continue;
        const uint8_t* s = &h.rgb[(static_cast<size_t>(y) * h.w + x) * 3];
        SetPx(c, cx, cy, s[0], s[1], s[2]);
      }
    } else if (cmd == "reset") {
      int ch; in >> ch;
      pipeline = std::make_unique<CapturePipeline>(ch);
      tracker = StripTracker{};
    } else if (cmd == "wire") {
      wire = true;
    } else if (cmd == "poll") {
      std::string cid; int ms; in >> cid >> ms;
      Canvas& c = canvases[cid];
      CanvasSource src(c); Sink sink; sink.wire = wire;
      pipeline->Process(src, sink, c.W, c.H, tracker, epoch + std::chrono::milliseconds(ms));
      const PipelineStats& st = pipeline->stats;
      const CapstoneHit& hit = pipeline->Cached();
      std::printf("POLL n=%d emit=%d seq=%llu attempt=%d w=%d h=%d hash=%08x tseq=%llu visible=%d tsig=%08x "
                  "hassig=%d roi=%d full=%d fullhits=%d legacy=%d crops=%d cache=%d cx=%d cy=%d cc=%d csig=%08x\n",
                  pollNo++, sink.got ? 1 : 0, (unsigned long long)sink.seq, sink.attempt, sink.w, sink.h, sink.hash,
                  (unsigned long long)tracker.seq, tracker.visible ? 1 : 0, tracker.signature,
                  tracker.hasSignature ? 1 : 0, st.roiHits, st.fullScans, st.fullHits, st.legacyEmits, st.cropEmits,
                  pipeline->HasCache() ? 1 : 0, hit.x, hit.y, hit.cell, hit.signature);
    } else if (cmd == "bench") {
      std::string label, cid; int iters; in >> label >> cid >> iters;
      Canvas& c = canvases[cid];
      PixelView full; full.base = c.px.data(); full.pitch = (size_t)c.W * c.bpp; full.bpp = c.bpp; full.w = c.W; full.h = c.H;
      CapstoneHit hit;
      bool found = LocateCapstone(full, kScanStride, hit);
      double fullNs = TimeNs(iters, [&] { CapstoneHit h2; sink_hits = sink_hits + (LocateCapstone(full, kScanStride, h2) ? 1 : 0); });
      std::printf("BENCH label=%s found=%d full_ns=%.0f", label.c_str(), found ? 1 : 0, fullNs);
      if (found) {
        Rect roi = RoiRect(hit, c.W, c.H);
        PixelView rv = full; rv.base = full.At(roi.x, roi.y); rv.w = roi.w; rv.h = roi.h;
        double roiNs = TimeNs(iters * 20, [&] { CapstoneHit h2; sink_hits = sink_hits + (LocateCapstone(rv, kScanStride, h2) ? 1 : 0); });
        std::printf(" roi_ns=%.0f roi=%dx%d", roiNs, roi.w, roi.h);
      }
      std::printf("\n");
    }
  }
  std::printf("DONE\n");
  return 0;
}
`;

// ------------------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------------------
function readTga(buf) {
  const idLen = buf[0];
  assert.equal(buf[2], 2, 'uncompressed true-colour TGA');
  const w = buf.readUInt16LE(12);
  const h = buf.readUInt16LE(14);
  const bpp = buf[16];
  assert.ok(bpp === 24 || bpp === 32, `TGA bpp ${bpp}`);
  const topDown = (buf[17] & 0x20) !== 0;
  const bytes = bpp / 8;
  const rgb = Buffer.alloc(w * h * 3);
  const base = 18 + idLen;
  for (let y = 0; y < h; y++) {
    const sy = topDown ? y : h - 1 - y;
    for (let x = 0; x < w; x++) {
      const i = base + (sy * w + x) * bytes;
      const o = (y * w + x) * 3;
      rgb[o] = buf[i + 2];
      rgb[o + 1] = buf[i + 1];
      rgb[o + 2] = buf[i];
    }
  }
  return { w, h, rgb };
}

function fnv1a32(bytes) {
  let h = 2166136261;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// Independent (JS) reading of the Capstone header digits from a golden TGA: nearest of the four
// calibration swatches (1..4,1), exactly as the contract describes.
function capstoneDigits(halo, origin, s) {
  const at = (cx, cy) => {
    const x = origin.x + cx * s + (s >> 1);
    const y = origin.y + cy * s + (s >> 1);
    const o = (y * halo.w + x) * 3;
    return [halo.rgb[o], halo.rgb[o + 1], halo.rgb[o + 2]];
  };
  const cal = [1, 2, 3, 4].map((c) => at(c, 1));
  const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  const nearest = (p) => {
    let best = 0;
    for (let k = 1; k < 4; k++) if (d2(p, cal[k]) < d2(p, cal[best])) best = k;
    return best;
  };
  assert.deepEqual([nearest(at(9, 1)), nearest(at(10, 1)), nearest(at(10, 2))], [2, 3, 1], 'golden Capstone keystone signature');
  return CAPSTONE_HDR.map(([c, r]) => nearest(at(c, r)));
}

// FNV-1a32 of the crop the helper must emit for halos pasted (in order, later wins) onto a bright
// canvas. Each layer is { halo, paste: {x, y} }.
function expectedCrop({ W, H }, layers, hit) {
  const x0 = Math.max(0, hit.x - 90 * hit.cell);
  const y0 = Math.max(0, hit.y - 80 * hit.cell);
  const x1 = Math.min(W, hit.x + 100 * hit.cell);
  const y1 = Math.min(H, hit.y + 88 * hit.cell);
  const out = Buffer.alloc((x1 - x0) * (y1 - y0) * 3);
  let o = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      let px = SNOW;
      for (const { halo, paste } of layers) {
        const hx = x - paste.x;
        const hy = y - paste.y;
        if (hx >= 0 && hy >= 0 && hx < halo.w && hy < halo.h) {
          const i = (hy * halo.w + hx) * 3;
          px = [halo.rgb[i], halo.rgb[i + 1], halo.rgb[i + 2]];
        }
      }
      out[o++] = px[0]; out[o++] = px[1]; out[o++] = px[2];
    }
  }
  return { w: x1 - x0, h: y1 - y0, hash: fnv1a32(out) };
}

const HEX_KEYS = new Set(['hash', 'tsig', 'csig']);
function parseKv(line) {
  const o = {};
  for (const tok of line.split(' ').slice(1)) {
    const [k, v] = tok.split('=');
    o[k] = HEX_KEYS.has(k) ? parseInt(v, 16) >>> 0 : (/^-?\d+$/.test(v) ? Number(v) : v);
  }
  return o;
}
const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');

// Runs a harness script in place of the capture helper, under the companion's own screen reader,
// and resolves with the first frame that arrives in Node.
function frameThroughScreenReader(exe, scriptPath) {
  return new Promise((resolve, reject) => {
    const logs = [];
    const timer = setTimeout(() => { reader.stop(); reject(new Error(`no frame reached Node: ${logs.join('; ')}`)); }, 15000);
    const reader = startScreenReader({
      platform: 'win32', packaged: false, devExePath: exe, log: (m) => logs.push(m),
      spawnImpl: (file, _args, opts) => spawn(file, [scriptPath], opts),
      onFrame: (frame) => { clearTimeout(timer); reader.stop(); resolve(frame); },
    });
  });
}

function compileHarness(dir) {
  const src = path.join(dir, 'harness.cpp');
  const exe = path.join(dir, 'harness.exe');
  fs.writeFileSync(src, HARNESS_CPP);
  const vcvars = findVcvars64();
  const flags = [
    '/nologo', '/std:c++20', '/O2', '/MT', '/W4', '/WX', '/EHsc', '/DNOMINMAX', '/DUNICODE', '/D_UNICODE',
    `/I"${CAPTURE_DIR}"`, `/Fo"${path.join(dir, 'harness.obj')}"`, `/Fe"${exe}"`, `"${src}"`,
    '/link', 'windowsapp.lib', 'd3d11.lib', 'dxgi.lib', 'dwmapi.lib', 'user32.lib', 'gdi32.lib',
  ].join(' ');
  execFileSync('cmd.exe', ['/d', '/s', '/c', `"call "${vcvars}" >nul && cl.exe ${flags}"`], {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    windowsVerbatimArguments: true,
    cwd: dir,
  });
  return exe;
}

// ------------------------------------------------------------------------------------------
// Scenarios
// ------------------------------------------------------------------------------------------
async function main() {
  if (process.platform !== 'win32') {
    console.error('capture-selftest needs Windows + MSVC (same as build:capture).');
    process.exit(2);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-capture-selftest-'));
  const vectors = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'vectors.json'), 'utf8'));
  const script = [];
  const checks = []; // one entry per `poll` line, in order: (r) => void
  const benches = [];
  let passed = 0;
  const check = (cond, msg) => { assert.ok(cond, msg); passed++; };
  const eq = (a, b, msg) => { assert.equal(a, b, msg); passed++; };

  // Canvases: 1080p RGB (bpp 3), 1080p BGRA (bpp 4) and 1440p ultrawide BGRA.
  const CANVASES = {
    c1080rgb: { W: 1920, H: 1080, bpp: 3 },
    c1080bgra: { W: 1920, H: 1080, bpp: 4 },
    c1440: { W: 3440, H: 1440, bpp: 4 },
    c1440q: { W: 2560, H: 1440, bpp: 4 },
  };
  for (const [id, c] of Object.entries(CANVASES)) {
    script.push(`canvas ${id} ${c.W} ${c.H} ${c.bpp}`);
  }
  const fill = (id) => script.push(`fill ${id} ${SNOW.join(' ')}`);
  const poll = (id, ms, fn) => { script.push(`poll ${id} ${ms}`); checks.push(fn); };

  // Saves a painted image ({ width, height, data }); returns the line that loads it as `id`.
  const imageLine = (id, img) => {
    const raw = path.join(tmp, `${id}.rgb`);
    fs.writeFileSync(raw, img.data);
    return `halo ${id} ${raw.replaceAll('\\', '/')} ${img.width} ${img.height}`;
  };

  // Load the goldens once.
  const beats = []; // { caseName, caseIdx, beatIdx, id, halo, origin, cell, digits, sig, multi, count }
  vectors.cases.forEach((cs, ci) => {
    cs.beats.forEach((b, bi) => {
      const halo = readTga(zlib.gunzipSync(fs.readFileSync(path.join(FIXTURES, b.tga))));
      assert.equal(halo.w, b.size.w);
      assert.equal(halo.h, b.size.h);
      const raw = path.join(tmp, `${cs.name}.b${bi}.rgb`);
      fs.writeFileSync(raw, halo.rgb);
      const id = `h${ci}_${bi}`;
      script.push(`halo ${id} ${raw.replaceAll('\\', '/')} ${halo.w} ${halo.h}`);
      const digits = capstoneDigits(halo, b.origin, cs.cellPx);
      if (b.cells) { // cross-check against the generator's own cell list
        const byXY = new Map(b.cells.split(';').map((t) => t.split(',')).map(([x, y, v]) => [`${x},${y}`, v]));
        const fromVectors = CAPSTONE_HDR.map(([c, r]) => Number(byXY.get(`${c},${r}`)));
        assert.deepEqual(digits, fromVectors, `${cs.name} b${bi}: header digits agree with vectors.json`);
      }
      beats.push({
        caseName: cs.name, caseIdx: ci, beatIdx: bi, id, halo, origin: b.origin, cell: cs.cellPx,
        digits, sig: fnv1a32(digits), multi: cs.beats.length > 1, count: cs.beats.length,
      });
    });
  });
  log(`Loaded ${beats.length} golden Beats from ${vectors.cases.length} cases.`);

  // ---- A. every golden Beat, several offsets, both canvas sizes -----------------------------
  const OFFSETS = [
    { canvas: 'c1080rgb', paste: { x: 700, y: 300 }, tag: '1080p mid' },
    { canvas: 'c1080bgra', paste: { x: 1380, y: 720 }, tag: '1080p low-right (BGRA)' },
    { canvas: 'c1080rgb', paste: { x: -100, y: -100 }, tag: '1080p clipped top-left (crop clamped)' },
    { canvas: 'c1440', paste: { x: 1500, y: 600 }, tag: '1440p mid' },
    { canvas: 'c1440', paste: { x: 3154, y: 1148 }, tag: '1440p bottom-right' },
    { canvas: 'c1440', paste: { x: -60, y: -70 }, tag: '1440p clipped top-left' },
  ];
  let scenarios = 0;
  for (const bt of beats) {
    for (const off of OFFSETS) {
      const cv = CANVASES[off.canvas];
      const want = { x: off.paste.x + bt.origin.x, y: off.paste.y + bt.origin.y, cell: bt.cell };
      const crop = expectedCrop(cv, [{ halo: bt.halo, paste: off.paste }], want);
      const who = `${bt.caseName} b${bt.beatIdx} @ ${off.tag}`;
      script.push('reset 160');
      fill(off.canvas);
      script.push(`paste ${off.canvas} ${bt.id} ${off.paste.x} ${off.paste.y}`);
      poll(off.canvas, 0, (r) => {
        eq(r.emit, 1, `${who}: first poll emits`);
        eq(r.cx, want.x, `${who}: Capstone origin x`);
        eq(r.cy, want.y, `${who}: Capstone origin y`);
        eq(r.cc, want.cell, `${who}: cell == cellPx`);
        eq(r.csig, bt.sig, `${who}: signature == FNV-1a32 of the header digits (${hex8(bt.sig)})`);
        eq(r.seq, 1, `${who}: seq 1`);
        eq(r.attempt, 1, `${who}: attempt 1`);
        eq(r.w, crop.w, `${who}: crop width`);
        eq(r.h, crop.h, `${who}: crop height`);
        eq(r.hash, crop.hash, `${who}: crop pixels`);
        eq(r.full, 1, `${who}: found by the full scan`);
        eq(r.roi, 0, `${who}: no ROI yet`);
        eq(r.legacy, 0, `${who}: not legacy`);
      });
      poll(off.canvas, 50, (r) => {
        eq(r.roi, 1, `${who}: ROI hit after the first find`);
        eq(r.full, 1, `${who}: no second full scan`);
        eq(r.seq, 1, `${who}: same strip`);
        eq(r.attempt, 2, `${who}: attempt 2`);
        eq(r.hash, crop.hash, `${who}: ROI path emits the same crop`);
      });
      scenarios++;
    }
  }
  log(`A. ${scenarios} golden-Beat placements queued (${beats.length} Beats x ${OFFSETS.length} offsets).`);

  // ---- B. multi-Beat bursts: seq advances per Beat with NO marker gap ----------------------
  let bursts = 0;
  const byCase = new Map();
  for (const bt of beats) (byCase.get(bt.caseIdx) ?? byCase.set(bt.caseIdx, []).get(bt.caseIdx)).push(bt);
  for (const group of byCase.values()) {
    if (group.length < 2) continue;
    bursts++;
    const name = group[0].caseName;
    const cv = 'c1080rgb';
    // The Capstone stays put between Beats (as on screen); each Beat repaints its own rectangle.
    const anchor = { x: 700, y: 300 };
    const pasteOf = (g) => ({ x: anchor.x - g.origin.x, y: anchor.y - g.origin.y });
    const layers = [];
    const sigs = group.map((g) => g.sig);
    check(new Set(sigs).size === sigs.length, `${name}: every Beat has a distinct signature`);
    for (let i = 1; i < sigs.length; i++) check(sigs[i] !== sigs[i - 1], `${name}: Beat ${i} signature differs from Beat ${i - 1}`);
    script.push('reset 160');
    fill(cv);
    let t = 0;
    group.forEach((g, j) => {
      const paste = pasteOf(g);
      const want = { x: anchor.x, y: anchor.y, cell: g.cell };
      layers.push({ halo: g.halo, paste });
      const crop = expectedCrop(CANVASES[cv], layers, want);
      // Paint the next Beat straight over the previous one: the marker never disappears.
      script.push(`paste ${cv} ${g.id} ${paste.x} ${paste.y}`);
      const tag = `${name} burst Beat ${j}`;
      // Poll 10 ms after the last emit of the previous Beat: spacing must NOT block a new strip.
      poll(cv, t, (r) => {
        eq(r.emit, 1, `${tag}: new strip emits immediately (retry spacing reset)`);
        eq(r.seq, j + 1, `${tag}: seq advances by one per Beat`);
        eq(r.attempt, 1, `${tag}: tries reset to 0 -> attempt 1`);
        eq(r.hash, crop.hash, `${tag}: crop pixels`);
        eq(r.csig, g.sig, `${tag}: signature`);
        eq(r.hassig, 1, `${tag}: tracker holds a signature`);
      });
      poll(cv, t + 10, (r) => { eq(r.emit, 0, `${tag}: <40 ms later does not retry`); eq(r.tseq, j + 1, `${tag}: same seq`); });
      poll(cv, t + 50, (r) => { eq(r.emit, 1, `${tag}: retry 2`); eq(r.attempt, 2, `${tag}: attempt 2`); eq(r.seq, j + 1, `${tag}: same seq`); });
      poll(cv, t + 100, (r) => { eq(r.emit, 1, `${tag}: retry 3`); eq(r.attempt, 3, `${tag}: attempt 3`); });
      if (j === group.length - 1) {
        poll(cv, t + 150, (r) => { eq(r.emit, 0, `${tag}: at most 3 tries per seq`); eq(r.attempt, 0, `${tag}: nothing emitted`); eq(r.tseq, j + 1, `${tag}: tracker seq unchanged`); });
        t += 160;
      } else {
        t += 110; // next Beat appears 10 ms after the last retry, painted over this one: no gap poll
      }
    });
    // Same Beat pasted again with the marker never lost: same signature => no new strip.
    const last = group[group.length - 1];
    const lastPaste = pasteOf(last);
    script.push(`paste ${cv} ${last.id} ${lastPaste.x} ${lastPaste.y}`);
    poll(cv, t, (r) => { eq(r.emit, 0, `${name}: identical Beat is not a new strip`); eq(r.tseq, group.length, `${name}: seq unchanged`); });
    // Marker loss resets visibility; the same Beat re-appearing is a new strip.
    fill(cv);
    poll(cv, t + 20, (r) => { eq(r.emit, 0, `${name}: no marker -> no emit`); eq(r.visible, 0, `${name}: marker loss resets visibility`); });
    script.push(`paste ${cv} ${last.id} ${lastPaste.x} ${lastPaste.y}`);
    poll(cv, t + 40, (r) => { eq(r.emit, 1, `${name}: marker back -> new strip`); eq(r.seq, group.length + 1, `${name}: seq++ after marker loss`); eq(r.attempt, 1, `${name}: attempt 1`); });
  }
  log(`B. ${bursts} multi-Beat bursts queued (seq advances per Beat, no marker gap).`);

  // ---- C. ROI follow, moved halo, full-scan throttle, negatives ------------------------------
  {
    const g = beats.find((b) => b.caseName === 'ask-fizzi4-c2' && b.beatIdx === 0);
    const cv = 'c1080bgra';
    const at = (p) => ({ x: p.x + g.origin.x, y: p.y + g.origin.y });
    script.push('reset 160');
    fill(cv);
    script.push(`paste ${cv} ${g.id} 700 300`);
    poll(cv, 0, (r) => { eq(r.full, 1, 'C: first find is a full scan'); eq(r.roi, 0, 'C: ...not ROI'); });
    poll(cv, 50, (r) => { eq(r.roi, 1, 'C: second poll hits the cached ROI'); eq(r.full, 1, 'C: ...without a full scan'); });
    // Nudged by (+6,+4): still inside the 80x80 ROI -> ROI finds it, no full scan.
    fill(cv);
    script.push(`paste ${cv} ${g.id} 706 304`);
    poll(cv, 100, (r) => {
      eq(r.roi, 2, 'C: nudged halo found through the ROI');
      eq(r.full, 1, 'C: no full scan for a small nudge');
      eq(r.cx, at({ x: 706, y: 304 }).x, 'C: nudged origin x'); eq(r.cy, at({ x: 706, y: 304 }).y, 'C: nudged origin y');
      eq(r.tseq, 1, 'C: same strip (signature unchanged, marker never lost)');
    });
    // Moved far away (mover dragged): ROI misses, the full scan finds it once the cached full-scan
    // interval (250 ms) elapses.
    fill(cv);
    script.push(`paste ${cv} ${g.id} 1200 150`);
    poll(cv, 260, (r) => {
      eq(r.full, 2, 'C: moved halo needs a full scan');
      eq(r.fullhits, 2, 'C: ...which finds it');
      eq(r.cx, at({ x: 1200, y: 150 }).x, 'C: moved origin x'); eq(r.cy, at({ x: 1200, y: 150 }).y, 'C: moved origin y');
      eq(r.tseq, 1, 'C: a move alone is not a new strip');
    });
    poll(cv, 310, (r) => { eq(r.roi, 3, 'C: ROI follows the new place'); });
    // Gone: no marker anywhere (ROI miss + full scan miss once 250 ms elapses) -> visibility reset.
    fill(cv);
    poll(cv, 520, (r) => { eq(r.emit, 0, 'C: empty canvas emits nothing'); eq(r.visible, 0, 'C: marker lost'); eq(r.full, 3, 'C: a full scan confirmed it'); });
    // Reappears elsewhere 10 ms after that full scan: cached idle full scans are throttled (250 ms).
    script.push(`paste ${cv} ${g.id} 300 500`);
    poll(cv, 530, (r) => { eq(r.emit, 0, 'C: full scan throttled within 250 ms'); eq(r.full, 3, 'C: ...no scan'); });
    poll(cv, 760, (r) => { eq(r.emit, 0, 'C: still throttled 240 ms after the last scan'); eq(r.full, 3, 'C: ...still no scan'); });
    poll(cv, 775, (r) => { eq(r.emit, 1, 'C: found by the next full scan'); eq(r.full, 4, 'C: scan ran'); eq(r.seq, 2, 'C: marker returned -> new strip'); });
    // Negatives: flat bright world and a hostile busy world never look like a Capstone.
    for (const world of ['fill', 'busy']) {
      script.push('reset 160');
      script.push(world === 'fill' ? `fill ${cv} ${SNOW.join(' ')}` : `busy ${cv}`);
      poll(cv, 0, (r) => { eq(r.emit, 0, `C: ${world} world: no emit`); eq(r.full, 1, `C: ${world} world scanned`); eq(r.fullhits, 0, `C: ${world} world: no false positive`); });
    }
  }

  // ---- D. legacy Obsidian strip: top 160 px, exactly as before ---------------------------------
  {
    const W = 640; const H = 53; // 3 px cells: 1920 x 159 px strip
    const LV = [0, 80, 160, 240];
    const cells = new Array(W * H).fill(0).map((_, i) => ((i * 2654435761) >>> 0) & 63);
    for (let c = 0; c < W; c++) cells[c] = c % 2 === 0 ? 63 : 0; // ruler
    cells[W] = 0;
    for (let k = 1; k <= 4; k++) cells[W + k] = (k - 1) * 21; // gray calibration ramp
    const img = renderGrid(W, H, cells, { pitch: 3, width: 1920, height: 1080, levels: LV });
    const raw = path.join(tmp, 'legacy.rgb');
    fs.writeFileSync(raw, img.data);
    script.push(`halo legacy ${raw.replaceAll('\\', '/')} 1920 1080`);
    const g = beats[0];
    const top160 = fnv1a32(img.data.subarray(0, 1920 * 160 * 3));
    script.push('reset 160');
    fill('c1080rgb');
    script.push('paste c1080rgb legacy 0 0');
    script.push(`paste c1080rgb ${g.id} 700 500`); // a halo elsewhere must NOT win over the legacy strip
    // (the halo paste overwrote part of the world only; the strip rows are untouched)
    poll('c1080rgb', 0, (r) => {
      eq(r.emit, 1, 'D: legacy strip emits');
      eq(r.legacy, 1, 'D: via the legacy path');
      eq(r.crops, 0, 'D: not the Capstone crop');
      eq(r.full, 0, 'D: no scan needed');
      eq(r.w, 1920, 'D: full-width strip'); eq(r.h, 160, 'D: top 160 px');
      eq(r.hash, top160, 'D: strip pixels');
      eq(r.seq, 1, 'D: seq 1'); eq(r.hassig, 0, 'D: legacy strips carry no signature');
    });
    poll('c1080rgb', 10, (r) => { eq(r.emit, 0, 'D: 40 ms retry spacing'); });
    poll('c1080rgb', 50, (r) => { eq(r.emit, 1, 'D: retry 2'); eq(r.attempt, 2, 'D: attempt 2'); eq(r.seq, 1, 'D: same strip'); });
    poll('c1080rgb', 100, (r) => { eq(r.emit, 1, 'D: retry 3'); eq(r.attempt, 3, 'D: attempt 3'); });
    poll('c1080rgb', 150, (r) => { eq(r.emit, 0, 'D: at most 3 tries'); eq(r.tseq, 1, 'D: legacy seq never advances while visible'); });
    // --capture <height> still decides the legacy crop.
    script.push('reset 100');
    poll('c1080rgb', 0, (r) => { eq(r.h, 100, 'D: --capture 100 -> 100 px strip'); eq(r.legacy, 1, 'D: legacy'); });
  }

  // ---- E. every size: the next Beat is found through the cached area -----------------------------
  for (const cell of [2, 3, 4]) {
    const cv = 'c1080bgra';
    const anchor = { x: 900, y: 500 };
    const paint = (j) => {
      const img = paintBeat(Buffer.alloc(300, 0x5a), beatLayout(j), { cell });
      const o = locate(img);
      script.push(imageLine(`e${cell}_${j}`, img));
      script.push(`paste ${cv} e${cell}_${j} ${anchor.x - o.x} ${anchor.y - o.y}`);
    };
    script.push('reset 160');
    fill(cv);
    paint(0);
    poll(cv, 0, (r) => { eq(r.full, 1, `E: ${cell} px: first Beat needs the full scan`); eq(r.cc, cell, `E: ${cell} px: cell size`); });
    fill(cv);
    poll(cv, 40, (r) => { eq(r.visible, 0, `E: ${cell} px: gap between the Beats`); });
    paint(1);
    poll(cv, 80, (r) => {
      eq(r.roi, 1, `E: ${cell} px: second Beat found through the cached area`);
      eq(r.full, 1, `E: ${cell} px: ...without a full scan`);
      eq(r.emit, 1, `E: ${cell} px: second Beat emits`);
      eq(r.seq, 2, `E: ${cell} px: as a new strip`);
      eq(r.cx, anchor.x, `E: ${cell} px: origin x`); eq(r.cy, anchor.y, `E: ${cell} px: origin y`);
    });
  }

  // ---- F. the largest style allowed: 160 x 140 cells at 4 px per cell ----------------------------
  // x -75..84, y -66..73 around the Capstone, every cell painted except the Capstone's own area.
  const wide = { cell: 4, anchor: { x: 900, y: 500 }, canvas: 'c1080bgra', data: [] };
  for (let y = -66; y < 74; y++) {
    for (let x = -75; x < 85; x++) {
      if (x < -1 || x > 11 || y < -6 || y > 8) wide.data.push([x, y, ((x + 75) * 7 + (y + 66) * 13) % 4]);
    }
  }
  wide.img = paintCells([...wide.data, ...beltCells(styleDigits({ phase: 5, seed: 18 }))], { cell: wide.cell });
  wide.paste = { x: wide.anchor.x - wide.img.origin.x, y: wide.anchor.y - wide.img.origin.y };
  const wideCanvas = CANVASES[wide.canvas];
  wide.script = [
    `canvas ${wide.canvas} ${wideCanvas.W} ${wideCanvas.H} ${wideCanvas.bpp}`, imageLine('wide', wide.img),
    `fill ${wide.canvas} ${SNOW.join(' ')}`, `paste ${wide.canvas} wide ${wide.paste.x} ${wide.paste.y}`,
    'wire', `poll ${wide.canvas} 0`,
  ];
  const checkWide = (frame) => {
    eq(frame.width, 190 * 4, 'F: crop width'); eq(frame.height, 168 * 4, 'F: crop height');
    const at = locate(frame);
    assert.deepEqual(at, { x: 90 * 4, y: 80 * 4, cell: 4 }, 'F: the Capstone sits at the crop anchor');
    const bad = wide.data.filter(([c, r, v]) => {
      const i = ((at.y + r * 4 + 2) * frame.width + at.x + c * 4 + 2) * 3;
      return SWATCHES[v].some((ch, k) => frame.data[i + k] !== ch);
    });
    eq(bad.length, 0, `F: every data cell reaches Node unchanged (${wide.data.length} cells)`);
    const crop = expectedCrop(wideCanvas, [{ halo: { w: wide.img.width, h: wide.img.height, rgb: wide.img.data }, paste: wide.paste }], { ...wide.anchor, cell: 4 });
    eq(fnv1a32(frame.data), crop.hash, 'F: every pixel of the crop reaches Node unchanged');
  };

  // ---- G. new header: the belt alone identifies the Beat, and C++ and JS agree --------------------
  {
    const cv = 'c1080bgra';
    // Old-layout header cells outside the belt; in the new layout they belong to the silhouette.
    const silhouette = (v) => CAPSTONE_HDR.filter(([, y]) => y > 2).map(([x, y]) => [x, y, v]);
    const frames = [
      { d: styleDigits({ bitsCode: 2, wireId: 5, phase: 0, seed: 11 }), fill: 0, seq: 1, what: 'Beat 0' },
      { d: styleDigits({ bitsCode: 2, wireId: 5, phase: 1, seed: 11 }), fill: 0, seq: 2, what: 'Beat 1 differs only in row 2' },
      { d: styleDigits({ bitsCode: 2, wireId: 5, phase: 1, seed: 11 }), fill: 3, seq: 2, what: 'same row 2, other silhouette' },
    ];
    script.push('reset 160');
    fill(cv);
    frames.forEach((f, i) => {
      const img = paintCells([...beltCells(f.d), ...silhouette(f.fill)], { cell: 3 });
      // Row 2, columns 1..9, as the contract lists them.
      const row2 = [f.d[0], f.d[2], f.d[3], f.d[4], f.d[6], f.d[7], f.d[8], f.d[9], f.d[1]];
      script.push(imageLine(`g${i}`, img), `paste ${cv} g${i} ${900 - img.origin.x} ${500 - img.origin.y}`);
      poll(cv, i * 10, (r) => {
        eq(r.csig, fnv1a32(row2), `G: ${f.what}: C++ hashes the nine row-2 digits`);
        eq(capstoneSignature(img, img.origin.x, img.origin.y, 3), r.csig, `G: ${f.what}: JS computes the same signature`);
        eq(r.tseq, f.seq, `G: ${f.what}: strip number`);
      });
    });
  }

  // ---- H. every Persona's Uplink Style in its own colours, at both colour depths and every size ----
  // The new header hashes only the nine row-2 digits, read against the palette's own swatches.
  let styleBeats = 0;
  const personas = Object.values(PERSONAS);
  assert.deepEqual(personas.map((p) => p.uplinkStyle).sort(), UPLINK_STYLES.map((s) => s.id).sort(), 'H: every style belongs to a Persona');
  for (const { palette, uplinkStyle: style } of personas) {
    const { wireId, rev } = uplinkStyle(style);
    for (const depth of [4, 8]) {
      for (const cell of [2, 3, 4]) {
        const cv = 'c1080bgra';
        const anchor = { x: 900, y: 500 };
        const layers = [];
        script.push('reset 160');
        fill(cv);
        // Six Beats show every pose of every style; the larger sizes repeat the first four.
        for (let j = 0; j < (cell === 2 ? 6 : 4); j++) {
          const h = beatLayout(j, { style, depth });
          const d = styleDigits({ bitsCode: depth === 8 ? 2 : 1, wireId, rev, phase: j, seed: h.seed });
          const img = paintBeat(Buffer.alloc(300, 0x35 + j * 40), h, { cell, palette });
          const o = locate(img);
          const paste = { x: anchor.x - o.x, y: anchor.y - o.y };
          layers.push({ halo: { w: img.width, h: img.height, rgb: img.data }, paste });
          // Every pixel of one Beat per palette and depth; the crop size and place for the rest.
          const crop = cell === 2 && j === 0 ? expectedCrop(CANVASES[cv], layers, { ...anchor, cell }) : null;
          const id = `i_${style}_${depth}_${cell}_${j}`;
          const who = `H: ${style} in ${palette}, ${depth}c at ${cell} px, Beat ${j}`;
          script.push(imageLine(id, img), `paste ${cv} ${id} ${paste.x} ${paste.y}`);
          poll(cv, j * 10, (r) => {
            eq(r.emit, 1, `${who}: emits at once`);
            eq(r.seq, j + 1, `${who}: a new strip`);
            eq(r.cx, anchor.x, `${who}: Capstone x`); eq(r.cy, anchor.y, `${who}: Capstone y`); eq(r.cc, cell, `${who}: cell size`);
            eq(r.csig, fnv1a32([0, 2, 3, 4, 6, 7, 8, 9, 1].map((k) => d[k])), `${who}: signature of the nine row-2 digits`);
            eq(capstoneSignature(img, o.x, o.y, cell), r.csig, `${who}: same signature in JS`);
            if (crop) eq(r.hash, crop.hash, `${who}: crop pixels`);
          });
          styleBeats++;
        }
      }
    }
  }
  log(`H. ${styleBeats} Beats queued: ${personas.length} styles in their Persona's colours, at 4c and 8c, 2 to 4 px per cell.`);

  // ---- I. timings --------------------------------------------------------------------------------
  {
    const g = beats.find((b) => b.caseName === 'ask-fizzi4-c2' && b.beatIdx === 0);
    for (const [cv, label, p] of [
      ['c1080rgb', '1920x1080', { x: 1380, y: 800 }],
      ['c1440q', '2560x1440', { x: 2100, y: 1100 }],
      ['c1440', '3440x1440', { x: 3000, y: 1100 }],
    ]) {
      fill(cv);
      script.push(`paste ${cv} ${g.id} ${p.x} ${p.y}`);
      script.push(`bench ${label}-halo-low-right ${cv} 200`);
      fill(cv);
      script.push(`bench ${label}-flat-miss ${cv} 200`);
      script.push(`busy ${cv}`);
      script.push(`bench ${label}-busy-miss ${cv} 100`);
      benches.push(`${label}-halo-low-right`, `${label}-flat-miss`, `${label}-busy-miss`);
    }
  }

  // ---- run -----------------------------------------------------------------------------------------
  try {
    log('Compiling harness with MSVC (shares capture/rune_locator.h with the real exe)...');
    const exe = compileHarness(tmp);
    const scriptPath = path.join(tmp, 'script.txt');
    fs.writeFileSync(scriptPath, script.join('\n') + '\n');
    const out = execFileSync(exe, [scriptPath], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const lines = out.split(/\r?\n/);
    assert.ok(lines.includes('DONE'), 'harness completed');
    const polls = lines.filter((l) => l.startsWith('POLL ')).map(parseKv);
    assert.equal(polls.length, checks.length, 'one result per poll');
    polls.forEach((r, i) => checks[i](r));
    const widePath = path.join(tmp, 'wide.txt');
    fs.writeFileSync(widePath, wide.script.join('\n') + '\n');
    checkWide(await frameThroughScreenReader(exe, widePath));
    const bench = lines.filter((l) => l.startsWith('BENCH ')).map((l) => {
      const kv = Object.fromEntries(l.split(' ').slice(1).map((t) => t.split('=')));
      return kv;
    });
    assert.equal(bench.length, benches.length);

    console.log(`\nPASS: ${passed} assertions over ${polls.length} polls (${scenarios} golden placements, ${bursts} multi-Beat bursts).`);
    console.log('\nTimings (LocateCapstone only; excludes the WGC copy/Map, which the exe pays separately):');
    const ms = (ns) => (Number(ns) / 1e6).toFixed(3).padStart(8);
    for (const b of bench) {
      const roi = b.roi_ns !== undefined ? `  ROI ${b.roi} : ${ms(b.roi_ns)} ms` : '';
      console.log(`  ${b.label.padEnd(30)} full scan: ${ms(b.full_ns)} ms (${b.found === '1' ? 'hit' : 'miss'})${roi}`);
    }
    const slow = bench.filter((b) => Number(b.full_ns) > 1e6 && b.found === '1');
    if (slow.length) console.log('  NOTE: full-scan hit above the 1 ms target (memory-bandwidth bound; runs at most every 100 ms and only when the ROI misses):', slow.map((b) => b.label).join(', '));
  } finally {
    if (!ARGS.has('--keep')) fs.rmSync(tmp, { recursive: true, force: true });
    else console.log(`kept ${tmp}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
