// Pure (no Windows / WinRT) locator, signature tracker and capture pipeline for the
// Windows capture helper. Included by ForeverAICompanionCapture.cpp and, unchanged, by
// scripts/capture-selftest.mjs so the golden Rune Halo vectors exercise the code that ships.
//
// Wire contract: test/fixtures/rune-halo/README.md §2 (Capstone) and §4 (capture helper).
// The thresholds below are ported verbatim from the live-verified prototype
// (origin/prototype/visual-uplink: uplink-proto.js locate / refine / markerAt). Do not "clean
// them up": every constant was tuned against real WoW screenshots.
//
// Luminance note: the prototype's lum is (r + g + b) / 3 as a float. This file works in "3x
// luminance" (the plain channel sum), so every prototype comparison is multiplied by 3 and stays
// exact in integers (|dlum| >= 24  <=>  |dsum| >= 72, white < 50  <=>  sum < 150, ...). Channel
// order never matters (sum, euclidean distance and the legacy gray test are all permutation
// invariant), so BGRA readbacks are scanned in place without converting to RGB.
#pragma once

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <vector>

namespace capture {

using Clock = std::chrono::steady_clock;

// ---- Constants -------------------------------------------------------------------------------

// Legacy Obsidian top-edge strip (unchanged).
constexpr int kMarkerWidth = 40;
constexpr int kMarkerHeight = 9;

// StripTracker rules (unchanged).
constexpr int kMaxAttempts = 3;
constexpr auto kAttemptSpacing = std::chrono::milliseconds(40);

// Rune Halo locator.
constexpr int kScanStride = 2;           // rows between coarse scan lines of the full-viewport scan
constexpr int kRoiSize = 80;             // cached ROI: must reach the Capstone corner at 4 px per cell (24 + 42)
constexpr int kRoiBefore = 24;           // ROI starts this far left of / above the cached origin
constexpr int kFlipThreshold = 24 * 3;   // |dlum| >= 24
constexpr int kMinFlips = 8;             // >= 8 evenly spaced luminance flips on the ruler row
// Idle full scans are throttled: each is a whole-viewport GPU->CPU copy (~20-33 MB at 1440p/4K).
// Before a Capstone has ever been seen, scan every 100 ms so the very first 200 ms hold is caught
// promptly. Once a Capstone origin is cached, the 80x80 ROI still runs on every poll, so idle
// full-viewport fallbacks (only needed after the player drags the mover) relax to 250 ms.
constexpr auto kFullScanInterval = std::chrono::milliseconds(100);
constexpr auto kCachedFullScanInterval = std::chrono::milliseconds(250);

// Tight crop around the Capstone origin (ox, oy) with cell size s:
//   x in [ox - 90 s, ox + 100 s),  y in [oy - 80 s, oy + 88 s)   (clamped to the frame).
// Holds the largest Uplink Style: 160x140 cells centred on the Capstone.
constexpr int kCropLeft = 90;
constexpr int kCropTop = 80;
constexpr int kCropRight = 100;
constexpr int kCropBottom = 88;

// FNV-1a 32.
constexpr uint32_t kFnvOffsetBasis = 2166136261u;
constexpr uint32_t kFnvPrime = 16777619u;

// The 26 base-4 header cells of the Capstone (contract §2, in header order).
constexpr int kCapstoneHdr[26][2] = {
    {1, 2}, {9, 2}, {0, 3}, {1, 3}, {5, 3}, {9, 3}, {10, 3},
    {0, 4}, {1, 4}, {4, 4}, {5, 4}, {6, 4}, {9, 4}, {10, 4},
    {0, 5}, {1, 5}, {5, 5}, {9, 5}, {10, 5},
    {1, 6}, {2, 6}, {8, 6}, {9, 6},
    {2, 7}, {5, 7}, {8, 7}
};

// Staging slots a FrameSource keeps mapped independently.
constexpr int kSlotMarker = 0;
constexpr int kSlotRoi = 1;
constexpr int kSlotFull = 2;
constexpr int kSlotCrop = 3;
constexpr int kSlotCount = 4;

// ---- Pixel access ----------------------------------------------------------------------------

// A top-down 24/32 bpp pixel window. bpp 4 is BGRA (D3D / DIB), bpp 3 is RGB.
struct PixelView {
  const uint8_t* base = nullptr;
  size_t pitch = 0;
  int bpp = 4;
  int w = 0;
  int h = 0;

  const uint8_t* At(int x, int y) const {
    return base + static_cast<size_t>(y) * pitch + static_cast<size_t>(x) * static_cast<size_t>(bpp);
  }
  int Sum(int x, int y) const {
    const uint8_t* p = At(x, y);
    return static_cast<int>(p[0]) + static_cast<int>(p[1]) + static_cast<int>(p[2]);
  }
};

struct Rect {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
};

// Copies a rectangle of `v` into tightly packed RGB.
inline void ViewRectToRgb(const PixelView& v, int sx, int sy, int width, int height,
                          std::vector<uint8_t>& outRgb) {
  outRgb.resize(static_cast<size_t>(width) * static_cast<size_t>(height) * 3);
  for (int y = 0; y < height; ++y) {
    uint8_t* dst = outRgb.data() + static_cast<size_t>(y) * static_cast<size_t>(width) * 3;
    const uint8_t* row = v.At(sx, sy + y);
    if (v.bpp == 4) {
      for (int x = 0; x < width; ++x) {  // BGRA -> RGB
        dst[x * 3 + 0] = row[x * 4 + 2];
        dst[x * 3 + 1] = row[x * 4 + 1];
        dst[x * 3 + 2] = row[x * 4 + 0];
      }
    } else {
      std::copy(row, row + static_cast<size_t>(width) * 3, dst);
    }
  }
}

// ---- Legacy Obsidian strip (unchanged) -------------------------------------------------------

// Identical marker detector to companion/src/uplink/screen-reader.js and macOS App.swift.
inline int LumRgb(const uint8_t* rgb, int w, int x, int y) {
  int i = (y * w + x) * 3;
  return (static_cast<int>(rgb[i]) + static_cast<int>(rgb[i + 1]) + static_cast<int>(rgb[i + 2])) / 3;
}

inline bool GrayRgb(const uint8_t* rgb, int w, int x, int y) {
  int i = (y * w + x) * 3;
  return std::abs(static_cast<int>(rgb[i]) - static_cast<int>(rgb[i + 1])) < 12 &&
         std::abs(static_cast<int>(rgb[i + 1]) - static_cast<int>(rgb[i + 2])) < 12;
}

inline bool DetectMarkerRgb(const uint8_t* rgb, int w, int h) {
  if (w < kMarkerWidth || h < kMarkerHeight) return false;
  int white = LumRgb(rgb, w, 1, 1);
  if (white < 60 || !GrayRgb(rgb, w, 1, 1)) return false;
  for (int i = 0; i < 8; ++i) {
    int x = i * 3 + 1;
    int v = LumRgb(rgb, w, x, 1);
    if (i % 2 == 0) {
      if (std::abs(v - white) > white / 4 || !GrayRgb(rgb, w, x, 1)) return false;
    } else if (v > white / 4) {
      return false;
    }
  }
  int prev = -1;
  for (int k = 1; k <= 4; ++k) {
    int x = k * 3 + 1;
    if (!GrayRgb(rgb, w, x, 4)) return false;
    int v = LumRgb(rgb, w, x, 4);
    if (k > 1 && v < prev + white / 6) return false;
    prev = v;
  }
  return true;
}

// ---- Rune Halo Capstone locator --------------------------------------------------------------

struct CapstoneHit {
  int x = 0;  // top-left pixel of the ruler's first white cell (view coordinates)
  int y = 0;
  int cell = 0;  // physical pixels per cell
  uint32_t signature = 0;
};

inline int Dist2(const uint8_t* a, const uint8_t* b) {
  const int dr = static_cast<int>(a[0]) - static_cast<int>(b[0]);
  const int dg = static_cast<int>(a[1]) - static_cast<int>(b[1]);
  const int db = static_cast<int>(a[2]) - static_cast<int>(b[2]);
  return dr * dr + dg * dg + db * db;
}

inline const uint8_t* CellPtr(const PixelView& v, int x0, int y0, int s, int cx, int cy) {
  return v.At(x0 + cx * s + (s >> 1), y0 + cy * s + (s >> 1));
}

// Quantizes one cell to the nearest of the 4 calibration swatches (ties keep the lowest index).
inline int CellDigit(const PixelView& v, int x0, int y0, int s, const uint8_t* const* cal, int cx,
                     int cy) {
  const uint8_t* p = CellPtr(v, x0, y0, s, cx, cy);
  int best = 0;
  int bestD = Dist2(p, cal[0]);
  for (int k = 1; k < 4; ++k) {
    const int d = Dist2(p, cal[k]);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}

// The four calibration swatches (1..4, 1) must be pairwise clearly distinct: dist >= white / 6.
// This is the relaxed GrayRgb: gray ramps (legacy) and coloured persona palettes both pass.
inline bool SwatchesDistinct(const PixelView& v, int x0, int y0, int s, int white3) {
  const double white = white3 / 3.0;
  const uint8_t* cal[4];
  for (int k = 0; k < 4; ++k) cal[k] = CellPtr(v, x0, y0, s, k + 1, 1);
  for (int a = 0; a < 4; ++a) {
    for (int b = a + 1; b < 4; ++b) {
      if (std::sqrt(static_cast<double>(Dist2(cal[a], cal[b]))) < white / 6) return false;
    }
  }
  return true;
}

// Ruler + calibration verification (prototype markerAt). `s` is the cell size in pixels.
inline bool MarkerAt(const PixelView& v, int x0, int y0, int s) {
  if (x0 + 9 * s >= v.w || y0 + 3 * s > v.h) return false;
  auto c = [&](int cx, int cy) { return v.Sum(x0 + cx * s + (s >> 1), y0 + cy * s + (s >> 1)); };
  const int white3 = c(0, 0);
  if (white3 < 50 * 3) return false;
  for (int i = 0; i < 8; ++i) {
    const int v3 = c(i, 0);
    // Even cells: |v - white| > white / 4 fails; odd cells: v > white / 4 fails.
    if (i % 2 == 0 ? std::abs(v3 - white3) * 4 > white3 : v3 * 4 > white3) return false;
  }
  for (int r = 1; r < 3; ++r) {  // (0,1) = D, (0,2) = W
    const int v3 = c(0, r);
    if (r % 2 == 0 ? std::abs(v3 - white3) * 4 > white3 : v3 * 4 > white3) return false;
  }
  if (!SwatchesDistinct(v, x0, y0, s, white3)) return false;
  // The pixel left of / above the corner must not continue the white cell.
  if (x0 > 0 && std::abs(v.Sum(x0 - 1, y0 + 1) - white3) < 10 * 3) return false;
  if (y0 > 0 && std::abs(v.Sum(x0 + 1, y0 - 1) - white3) < 10 * 3) return false;
  return true;
}

// Capstone keystone signature cells (9,1)=2, (10,1)=3, (10,2)=1 (nearest calibration swatch).
inline bool CapstoneAt(const PixelView& v, int x0, int y0, int s) {
  if (x0 + 10 * s + (s >> 1) >= v.w || y0 + 7 * s + (s >> 1) >= v.h) return false;
  const uint8_t* cal[4];
  for (int k = 0; k < 4; ++k) cal[k] = CellPtr(v, x0, y0, s, k + 1, 1);
  return CellDigit(v, x0, y0, s, cal, 9, 1) == 2 && CellDigit(v, x0, y0, s, cal, 10, 1) == 3 &&
         CellDigit(v, x0, y0, s, cal, 10, 2) == 1;
}

// FNV-1a 32 over the header digits that identify a Beat (one byte each, 0..3). When (9,2) is 3 (the
// Uplink Style header) those are the nine belt cells (1..9, 2), whatever the style draws around
// them. Otherwise all 26 CAPSTONE_HDR cells, in header order.
inline uint32_t CapstoneSignature(const PixelView& v, int x0, int y0, int s) {
  const uint8_t* cal[4];
  for (int k = 0; k < 4; ++k) cal[k] = CellPtr(v, x0, y0, s, k + 1, 1);
  uint32_t h = kFnvOffsetBasis;
  auto hashCell = [&](int cx, int cy) {
    h ^= static_cast<uint32_t>(CellDigit(v, x0, y0, s, cal, cx, cy));
    h *= kFnvPrime;
  };
  if (CellDigit(v, x0, y0, s, cal, 9, 2) == 3) {
    for (int cx = 1; cx <= 9; ++cx) hashCell(cx, 2);
  } else {
    for (const auto& cell : kCapstoneHdr) hashCell(cell[0], cell[1]);
  }
  return h;
}

// Snaps a ruler run to the exact corner and verifies the whole Capstone (prototype refine).
inline bool Refine(const PixelView& v, int runStart, int runEnd, int y, int s, CapstoneHit& hit) {
  // The run's boundaries are s apart; white cell 0 starts at one of them (the first may be the
  // housing edge just left of the grid).
  for (int x0 = std::max(0, runStart - 2 * s); x0 <= runEnd; x0 += s) {
    int x = std::min(v.w - 1, x0 + 1);
    const int ref = v.Sum(x, y);
    if (ref < 50 * 3) continue;
    while (x > 0 && std::abs(v.Sum(x - 1, y) - ref) < 10 * 3) x--;
    int yy = y;
    while (yy > 0 && x + 1 < v.w && std::abs(v.Sum(x + 1, yy - 1) - ref) < 10 * 3) yy--;
    if (MarkerAt(v, x, yy, s) && CapstoneAt(v, x, yy, s)) {
      hit.x = x;
      hit.y = yy;
      hit.cell = s;
      hit.signature = CapstoneSignature(v, x, yy, s);
      return true;
    }
  }
  return false;
}

// Coarse row scan (every `stride`-th row): >= 8 evenly spaced luminance flips are the ruler.
// Only ruler row 0 has them, so the scan skips everything else cheaply.
inline bool LocateCapstone(const PixelView& v, int stride, CapstoneHit& hit) {
  for (int y = 0; y < v.h; y += stride) {
    int runStart = -1;
    int last = -1;
    int spacing = 0;
    int flips = 0;
    const uint8_t* row = v.At(0, y);
    const size_t bpp = static_cast<size_t>(v.bpp);
    int prev = static_cast<int>(row[0]) + row[1] + row[2];
    for (int x = 1; x < v.w; ++x) {
      const uint8_t* p = row + static_cast<size_t>(x) * bpp;
      const int cur = static_cast<int>(p[0]) + p[1] + p[2];
      const bool jump = std::abs(cur - prev) >= kFlipThreshold;
      prev = cur;
      if (!jump) continue;
      if (last >= 0) {
        const int gap = x - last;
        if (gap >= 2 && gap <= 8 && (flips == 0 || std::abs(gap - spacing) <= 1)) {
          if (flips == 0) {
            spacing = gap;
            runStart = last;
          }
          flips++;
          if (flips >= kMinFlips) {
            const int candidates[3] = {spacing, spacing - 1, spacing + 1};
            for (int cs : candidates) {
              if (cs >= 2 && Refine(v, runStart, x, y, cs, hit)) return true;
            }
            flips = 0;
          }
        } else {
          flips = 0;
        }
      }
      last = x;
    }
  }
  return false;
}

// 80x80 ROI around the cached Capstone origin, clamped to the client area.
inline Rect RoiRect(const CapstoneHit& cached, int clientW, int clientH) {
  Rect r;
  r.x = std::max(0, cached.x - kRoiBefore);
  r.y = std::max(0, cached.y - kRoiBefore);
  r.w = std::min(clientW, r.x + kRoiSize) - r.x;
  r.h = std::min(clientH, r.y + kRoiSize) - r.y;
  return r;
}

// Tight crop: x in [ox - 90 s, ox + 100 s), y in [oy - 80 s, oy + 88 s), clamped to the frame.
inline Rect CropRect(const CapstoneHit& hit, int clientW, int clientH) {
  const int x0 = std::max(0, hit.x - kCropLeft * hit.cell);
  const int y0 = std::max(0, hit.y - kCropTop * hit.cell);
  const int x1 = std::min(clientW, hit.x + kCropRight * hit.cell);
  const int y1 = std::min(clientH, hit.y + kCropBottom * hit.cell);
  return Rect{x0, y0, x1 - x0, y1 - y0};
}

// ---- StripTracker ----------------------------------------------------------------------------

struct StripTracker {
  uint64_t seq = 0;
  int tries = 0;
  bool visible = false;
  // Capstone signature of the strip being emitted. Legacy strips have none (hasSignature false).
  bool hasSignature = false;
  uint32_t signature = 0;
  Clock::time_point lastEmitAt{};
};

// Decides whether this observation may emit a FRAME. A strip is "new" (seq++, tries = 0) when the
// marker re-appears after being lost or, for Rune Halo, when the Capstone signature changes:
// every Beat carries a new phase/seed, so a poll that skipped the 50 ms gap still sees a new strip.
inline bool ShouldEmitStrip(StripTracker& tracker, bool hasMarker, Clock::time_point now,
                            bool hasSignature = false, uint32_t signature = 0) {
  if (!hasMarker) {
    tracker.visible = false;
    return false;
  }
  if (!tracker.visible || tracker.hasSignature != hasSignature || tracker.signature != signature) {
    tracker.visible = true;
    tracker.hasSignature = hasSignature;
    tracker.signature = signature;
    tracker.seq++;
    tracker.tries = 0;
    tracker.lastEmitAt = Clock::time_point{};
  }
  if (tracker.tries >= kMaxAttempts) {
    return false;
  }
  if (tracker.tries > 0 && (now - tracker.lastEmitAt) < kAttemptSpacing) {
    return false;
  }
  return true;
}

// ---- Pipeline --------------------------------------------------------------------------------

// Backend-neutral access to the captured client area. Map() exposes the client-area rectangle
// (x, y, w, h) -- already inside the client bounds -- as a top-down pixel window that stays valid
// until the matching Unmap(slot). WGC copies the rectangle into a staging texture; PrintWindow just
// points into its DIB.
struct FrameSource {
  virtual ~FrameSource() = default;
  virtual bool Map(int slot, int x, int y, int w, int h, PixelView& out) = 0;
  virtual void Unmap(int slot) = 0;
};

struct FrameSink {
  virtual ~FrameSink() = default;
  virtual void Emit(uint64_t seq, int attempt, int width, int height,
                    const std::vector<uint8_t>& rgb) = 0;
};

struct PipelineStats {
  int legacyEmits = 0;
  int roiAttempts = 0;
  int roiHits = 0;
  int fullScans = 0;
  int fullHits = 0;
  int cropEmits = 0;
};

class CapturePipeline {
 public:
  explicit CapturePipeline(int captureHeight) : captureHeight_(captureHeight) {}

  PipelineStats stats;

  bool HasCache() const { return cacheValid_; }
  const CapstoneHit& Cached() const { return cache_; }

  // Examines one captured frame (client-area coordinates) and emits at most one FRAME.
  void Process(FrameSource& src, FrameSink& sink, int clientW, int clientH, StripTracker& tracker,
               Clock::time_point now) {
    if (clientW < kMarkerWidth || clientH < kMarkerHeight) return;

    // 1. Legacy Obsidian top-edge strip, exactly as before: top `captureHeight` px at full width.
    PixelView v;
    if (!src.Map(kSlotMarker, 0, 0, kMarkerWidth, kMarkerHeight, v)) return;
    ViewRectToRgb(v, 0, 0, kMarkerWidth, kMarkerHeight, markerRgb_);
    src.Unmap(kSlotMarker);
    if (DetectMarkerRgb(markerRgb_.data(), kMarkerWidth, kMarkerHeight)) {
      if (!ShouldEmitStrip(tracker, true, now)) return;
      const int stripH = std::min(captureHeight_, clientH);
      if (stripH < kMarkerHeight) return;
      if (!src.Map(kSlotCrop, 0, 0, clientW, stripH, v)) return;
      ViewRectToRgb(v, 0, 0, clientW, stripH, rgb_);
      src.Unmap(kSlotCrop);
      Emit(sink, tracker, clientW, stripH, now);
      stats.legacyEmits++;
      return;
    }

    // 2. Rune Halo Capstone: cached ROI first (tiny), then the stride-2 full-viewport scan.
    CapstoneHit hit;
    bool found = false;
    if (cacheValid_) {
      const Rect roi = RoiRect(cache_, clientW, clientH);
      if (roi.w > 0 && roi.h > 0 && src.Map(kSlotRoi, roi.x, roi.y, roi.w, roi.h, v)) {
        stats.roiAttempts++;
        found = LocateCapstone(v, kScanStride, hit);
        src.Unmap(kSlotRoi);
        if (found) {
          hit.x += roi.x;
          hit.y += roi.y;
          stats.roiHits++;
        }
      }
    }
    const auto fullInterval = cacheValid_ ? kCachedFullScanInterval : kFullScanInterval;
    bool cropReady = false;
    Rect crop{};
    if (!found && (!fullScanned_ || (now - lastFullScanAt_) >= fullInterval)) {
      fullScanned_ = true;
      lastFullScanAt_ = now;
      if (src.Map(kSlotFull, 0, 0, clientW, clientH, v)) {
        stats.fullScans++;
        found = LocateCapstone(v, kScanStride, hit);
        if (found) {
          stats.fullHits++;
          cache_ = hit;
          cacheValid_ = true;
          if (ShouldEmitStrip(tracker, true, now, true, hit.signature)) {
            crop = CropRect(hit, clientW, clientH);
            if (crop.w > 0 && crop.h > 0) {
              // Reuse the already-mapped full-viewport view directly (skip redundant kSlotCrop copy).
              ViewRectToRgb(v, crop.x, crop.y, crop.w, crop.h, rgb_);
              cropReady = true;
            }
          }
          src.Unmap(kSlotFull);
          if (cropReady) {
            Emit(sink, tracker, crop.w, crop.h, now);
            stats.cropEmits++;
          }
          return;
        }
        src.Unmap(kSlotFull);
      }
    }
    if (!found) {
      ShouldEmitStrip(tracker, false, now);  // marker loss resets visibility
      return;
    }
    cache_ = hit;
    cacheValid_ = true;
    if (!ShouldEmitStrip(tracker, true, now, true, hit.signature)) return;

    crop = CropRect(hit, clientW, clientH);
    if (crop.w <= 0 || crop.h <= 0) return;
    if (!src.Map(kSlotCrop, crop.x, crop.y, crop.w, crop.h, v)) return;
    ViewRectToRgb(v, 0, 0, crop.w, crop.h, rgb_);
    src.Unmap(kSlotCrop);
    Emit(sink, tracker, crop.w, crop.h, now);
    stats.cropEmits++;
  }

 private:
  void Emit(FrameSink& sink, StripTracker& tracker, int width, int height, Clock::time_point now) {
    tracker.tries++;
    tracker.lastEmitAt = now;
    sink.Emit(tracker.seq, tracker.tries, width, height, rgb_);
  }

  int captureHeight_;
  CapstoneHit cache_{};
  bool cacheValid_ = false;
  bool fullScanned_ = false;
  Clock::time_point lastFullScanAt_{};
  std::vector<uint8_t> markerRgb_;
  std::vector<uint8_t> rgb_;
};

}  // namespace capture
