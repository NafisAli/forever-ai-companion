// Native Windows Visual Uplink capture helper (ForeverAICompanionCapture.exe).
//
// Captures the full WoW viewport using Windows Graphics Capture (WGC, occlusion-safe,
// borderless) with automatic in-process fallback to PrintWindow(PW_RENDERFULLCONTENT)
// when WGC is unavailable or cannot suppress the Windows capture border (e.g. Windows 10).
//
// Per frame (see rune_locator.h, shared with scripts/capture-selftest.mjs):
//   1. Legacy Obsidian top-edge strip at the top-left -> emit the top --capture height (160 px).
//   2. Otherwise locate a Rune Halo Capstone: cached 80x80 ROI first, then a stride-2
//      full-viewport scan, and emit only the tight (380x336 px at 2 px per cell) crop around it.
//   StripTracker advances seq when the marker re-appears or the Capstone signature changes.
//
// CLI:
//   ForeverAICompanionCapture.exe --capture <height> [--whole-screen]
//                                 [--title <substr>] [--mode auto|wgc|printwindow]
//
// Stdout protocol (shared with companion/src/uplink/screen-reader.js and macOS App.swift):
//   READY
//   FRAME <seq> <attempt> <width> <height> <base64 RGB>

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <dwmapi.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <inspectable.h>
#include <roapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "rune_locator.h"

namespace wgc = winrt::Windows::Graphics::Capture;
namespace wgd = winrt::Windows::Graphics::DirectX;
namespace wgd3d = winrt::Windows::Graphics::DirectX::Direct3D11;

using capture::CapturePipeline;
using capture::Clock;
using capture::FrameSink;
using capture::FrameSource;
using capture::PixelView;
using capture::StripTracker;
using capture::kMarkerHeight;
using capture::kMarkerWidth;
using capture::kSlotCount;

namespace {

constexpr int kDefaultCaptureHeight = 160;
constexpr auto kGeometryRefreshInterval = std::chrono::milliseconds(500);
// Cap WGC GPU->CPU readbacks to ~30 Hz (still about 8 samples per 260 ms Beat hold) while
// draining TryGetNextFrame() immediately so the 2-buffer WGC pool never backs up DWM.
constexpr auto kWgcMinProcessInterval = std::chrono::milliseconds(33);
constexpr DWORD kDiscoveryPollMs = 2000;
constexpr DWORD kPrintWindowPollMs = 50;
constexpr DWORD kIconicSleepMs = 400;
constexpr DWORD kDeviceLostSleepMs = 1000;
constexpr DWORD kAccessDeniedSleepMs = 5000;

std::mutex g_stdoutMutex;
std::mutex g_stderrMutex;
std::atomic<bool> g_stop{false};
std::atomic<bool> g_mainExited{false};
HANDLE g_stopEvent = nullptr;

enum class CaptureMode {
  Auto,
  Wgc,
  PrintWindow,
};

struct Options {
  int captureHeight = kDefaultCaptureHeight;
  bool wholeScreen = false;
  std::wstring titleSubstr;
  CaptureMode mode = CaptureMode::Auto;
};

struct CachedGeometry {
  int offX = 0;
  int offY = 0;
  int clientW = 0;
  int clientH = 0;
  int winW = 0;
  int winH = 0;
  int winCropX = 0;
  int winCropY = 0;
  Clock::time_point refreshedAt{};
  bool valid = false;
};

void RequestStop() {
  g_stop.store(true);
  if (g_stopEvent) {
    SetEvent(g_stopEvent);
  }
}

BOOL WINAPI ConsoleCtrlHandler(DWORD) {
  RequestStop();
  return TRUE;
}

void WaitStoppable(DWORD ms) {
  if (g_stop.load()) return;
  if (g_stopEvent) {
    WaitForSingleObject(g_stopEvent, ms);
  } else {
    Sleep(ms);
  }
}

void EmitStdoutLine(const std::string& line) {
  std::lock_guard<std::mutex> lk(g_stdoutMutex);
  std::fwrite(line.data(), 1, line.size(), stdout);
  std::fputc('\n', stdout);
  std::fflush(stdout);
}

void LogStderr(const std::string& msg) {
  std::lock_guard<std::mutex> lk(g_stderrMutex);
  std::fwrite(msg.data(), 1, msg.size(), stderr);
  std::fputc('\n', stderr);
  std::fflush(stderr);
}

void EnableDpiAwareness() {
  using SetProcessDpiAwarenessContextFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    auto fn = reinterpret_cast<SetProcessDpiAwarenessContextFn>(
        GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (fn && fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      return;
    }
  }
  SetProcessDPIAware();
}

void StartStdinWatchdog() {
  std::thread([]() {
    HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
    if (!hIn || hIn == INVALID_HANDLE_VALUE) {
      return;
    }
    char buf[64];
    DWORD bytesRead = 0;
    while (!g_stop.load()) {
      BOOL ok = ReadFile(hIn, buf, sizeof(buf), &bytesRead, nullptr);
      if (!ok || bytesRead == 0) {
        RequestStop();
        // Allow main thread to tear down capture cleanly before hard exit fallback.
        for (int i = 0; i < 40 && !g_mainExited.load(); ++i) {
          Sleep(50);
        }
        if (!g_mainExited.load()) {
          ExitProcess(0);
        }
        return;
      }
    }
  }).detach();
}

std::wstring ToLower(std::wstring s) {
  std::transform(s.begin(), s.end(), s.begin(),
                 [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });
  return s;
}

std::wstring GetProcessBaseName(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return {};
  wchar_t buf[MAX_PATH]{};
  DWORD sz = MAX_PATH;
  std::wstring base;
  if (QueryFullProcessImageNameW(h, 0, buf, &sz)) {
    std::wstring full(buf, sz);
    size_t pos = full.find_last_of(L"\\/");
    base = (pos == std::wstring::npos) ? full : full.substr(pos + 1);
  }
  CloseHandle(h);
  return base;
}

HWND FindTargetWindow(const std::wstring& titleSubstr) {
  struct Search {
    std::wstring titleLower;
    HWND bestHwnd = nullptr;
    int64_t bestArea = -1;
    HWND iconicFallback = nullptr;
  } search{ToLower(titleSubstr), nullptr, -1, nullptr};

  EnumWindows(
      [](HWND hwnd, LPARAM lp) -> BOOL {
        auto* s = reinterpret_cast<Search*>(lp);
        if (!IsWindowVisible(hwnd)) return TRUE;
        if (GetWindow(hwnd, GW_OWNER) != nullptr) return TRUE;

        bool matched = false;
        int minClientWidth = 200;
        if (!s->titleLower.empty()) {
          minClientWidth = kMarkerWidth;
          wchar_t titleBuf[512]{};
          int len = GetWindowTextW(hwnd, titleBuf, static_cast<int>(std::size(titleBuf)));
          if (len > 0) {
            std::wstring title = ToLower(std::wstring(titleBuf, static_cast<size_t>(len)));
            if (title.find(s->titleLower) != std::wstring::npos) {
              matched = true;
            }
          }
        } else {
          DWORD pid = 0;
          GetWindowThreadProcessId(hwnd, &pid);
          if (pid != 0) {
            std::wstring proc = ToLower(GetProcessBaseName(pid));
            if (proc.rfind(L"wow", 0) == 0 && proc.find(L"voice") == std::wstring::npos) {
              matched = true;
            }
          }
        }

        if (!matched) return TRUE;

        if (IsIconic(hwnd)) {
          if (!s->iconicFallback) {
            s->iconicFallback = hwnd;
          }
          return TRUE;
        }

        RECT cr{};
        if (!GetClientRect(hwnd, &cr)) return TRUE;
        int cw = cr.right - cr.left;
        int ch = cr.bottom - cr.top;
        if (cw < minClientWidth || ch < kMarkerHeight) return TRUE;

        int64_t area = static_cast<int64_t>(cw) * static_cast<int64_t>(ch);
        if (area > s->bestArea) {
          s->bestArea = area;
          s->bestHwnd = hwnd;
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&search));

  return search.bestHwnd ? search.bestHwnd : search.iconicFallback;
}

bool RefreshWindowGeometry(HWND hwnd, CachedGeometry& geo) {
  RECT cr{};
  if (!GetClientRect(hwnd, &cr)) return false;
  POINT origin{0, 0};
  if (!ClientToScreen(hwnd, &origin)) return false;

  RECT wr{};
  if (!GetWindowRect(hwnd, &wr)) return false;
  RECT dwmRect{};
  if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &dwmRect, sizeof(dwmRect)))) {
    dwmRect = wr;
  }

  geo.clientW = std::max(0, static_cast<int>(cr.right - cr.left));
  geo.clientH = std::max(0, static_cast<int>(cr.bottom - cr.top));
  geo.offX = std::max(0, static_cast<int>(origin.x - dwmRect.left));
  geo.offY = std::max(0, static_cast<int>(origin.y - dwmRect.top));
  geo.winW = std::max(0, static_cast<int>(wr.right - wr.left));
  geo.winH = std::max(0, static_cast<int>(wr.bottom - wr.top));
  geo.winCropX = std::max(0, static_cast<int>(origin.x - wr.left));
  geo.winCropY = std::max(0, static_cast<int>(origin.y - wr.top));
  geo.refreshedAt = Clock::now();
  geo.valid = true;
  return true;
}

std::string Base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kTable[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  size_t i = 0;
  while (i + 3 <= len) {
    uint32_t v = (static_cast<uint32_t>(data[i]) << 16) |
                 (static_cast<uint32_t>(data[i + 1]) << 8) |
                 static_cast<uint32_t>(data[i + 2]);
    out.push_back(kTable[(v >> 18) & 63]);
    out.push_back(kTable[(v >> 12) & 63]);
    out.push_back(kTable[(v >> 6) & 63]);
    out.push_back(kTable[v & 63]);
    i += 3;
  }
  if (i < len) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) {
      v |= static_cast<uint32_t>(data[i + 1]) << 8;
    }
    out.push_back(kTable[(v >> 18) & 63]);
    out.push_back(kTable[(v >> 12) & 63]);
    out.push_back(i + 1 < len ? kTable[(v >> 6) & 63] : '=');
    out.push_back('=');
  }
  return out;
}

void EmitFrame(uint64_t seq, int attempt, int width, int height, const std::vector<uint8_t>& rgb) {
  std::string line = "FRAME " + std::to_string(seq) + " " + std::to_string(attempt) +
                     " " + std::to_string(width) + " " + std::to_string(height) + " " +
                     Base64Encode(rgb.data(), rgb.size());
  EmitStdoutLine(line);
}

// Writes pipeline FRAMEs to stdout (the READY/FRAME protocol is unchanged).
struct StdoutSink final : FrameSink {
  void Emit(uint64_t seq, int attempt, int width, int height,
            const std::vector<uint8_t>& rgb) override {
    EmitFrame(seq, attempt, width, height, rgb);
  }
};

bool IsDeviceLostHr(HRESULT hr) {
  return hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET ||
         hr == DXGI_ERROR_DEVICE_HUNG || hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR;
}

struct D3D11Bundle {
  winrt::com_ptr<ID3D11Device> device;
  winrt::com_ptr<ID3D11DeviceContext> context;
  wgd3d::IDirect3DDevice winrtDevice{nullptr};

  void Reset() {
    winrtDevice = nullptr;
    context = nullptr;
    device = nullptr;
  }

  bool EnsureCreated() {
    if (device && context && winrtDevice) {
      if (SUCCEEDED(device->GetDeviceRemovedReason())) {
        return true;
      }
      Reset();
    }
    constexpr UINT kFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    D3D_FEATURE_LEVEL fl{};
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, kFlags,
                                   nullptr, 0, D3D11_SDK_VERSION, device.put(), &fl, context.put());
    if (FAILED(hr)) {
      hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, kFlags,
                             nullptr, 0, D3D11_SDK_VERSION, device.put(), &fl, context.put());
      if (FAILED(hr)) {
        Reset();
        return false;
      }
    }
    winrt::com_ptr<IDXGIDevice> dxgiDevice = device.try_as<IDXGIDevice>();
    if (!dxgiDevice) {
      Reset();
      return false;
    }
    winrt::com_ptr<::IInspectable> inspectable;
    hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), inspectable.put());
    if (FAILED(hr) || !inspectable) {
      Reset();
      return false;
    }
    winrtDevice = inspectable.try_as<wgd3d::IDirect3DDevice>();
    if (!winrtDevice) {
      Reset();
      return false;
    }
    return true;
  }
};

enum class WgcOutcome {
  Stopped,
  WindowClosed,
  DeviceLost,
  AccessDenied,
  BorderFallback,
  Unavailable,
};

struct WgcSessionState {
  std::mutex mtx;
  std::atomic<bool> closing{false};
  std::atomic<bool> itemClosed{false};
  std::atomic<bool> deviceLost{false};
  HANDLE wakeEvent = nullptr;

  HWND hwnd = nullptr;
  bool wholeScreen = false;
  int captureHeight = kDefaultCaptureHeight;
  CachedGeometry geo{};
  winrt::Windows::Graphics::SizeInt32 poolSize{};

  winrt::com_ptr<ID3D11Device> d3dDevice;
  winrt::com_ptr<ID3D11DeviceContext> d3dContext;
  wgd3d::IDirect3DDevice winrtDevice{nullptr};
  // One staging texture per FrameSource slot (marker / ROI / full viewport / crop).
  winrt::com_ptr<ID3D11Texture2D> staging[kSlotCount];
  StripTracker* tracker = nullptr;
  CapturePipeline* pipeline = nullptr;
  bool hasProcessedFrame = false;
  Clock::time_point lastProcessedAt{};

  bool EnsureStaging(winrt::com_ptr<ID3D11Texture2D>& tex, int w, int h) {
    if (tex) {
      D3D11_TEXTURE2D_DESC d{};
      tex->GetDesc(&d);
      if (static_cast<int>(d.Width) == w && static_cast<int>(d.Height) == h) {
        return true;
      }
      tex = nullptr;
    }
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = static_cast<UINT>(w);
    desc.Height = static_cast<UINT>(h);
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    HRESULT hr = d3dDevice->CreateTexture2D(&desc, nullptr, tex.put());
    if (FAILED(hr)) {
      if (IsDeviceLostHr(hr) || FAILED(d3dDevice->GetDeviceRemovedReason())) {
        deviceLost.store(true);
        if (wakeEvent) SetEvent(wakeEvent);
      }
      return false;
    }
    return true;
  }

  // Copies a region of the captured frame into the slot's staging texture and maps it for CPU
  // reads (BGRA, top-down). The mapping stays valid until UnmapSlot(slot).
  bool MapRegion(ID3D11Texture2D* srcTex, int slot, int sx, int sy, int w, int h, PixelView& out) {
    winrt::com_ptr<ID3D11Texture2D>& stage = staging[slot];
    if (!EnsureStaging(stage, w, h)) return false;
    D3D11_BOX box{};
    box.left = static_cast<UINT>(sx);
    box.top = static_cast<UINT>(sy);
    box.front = 0;
    box.right = static_cast<UINT>(sx + w);
    box.bottom = static_cast<UINT>(sy + h);
    box.back = 1;
    d3dContext->CopySubresourceRegion(stage.get(), 0, 0, 0, 0, srcTex, 0, &box);

    D3D11_MAPPED_SUBRESOURCE mapped{};
    HRESULT hr = d3dContext->Map(stage.get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) {
      if (IsDeviceLostHr(hr) || FAILED(d3dDevice->GetDeviceRemovedReason())) {
        deviceLost.store(true);
        if (wakeEvent) SetEvent(wakeEvent);
      }
      return false;
    }
    out.base = static_cast<const uint8_t*>(mapped.pData);
    out.pitch = mapped.RowPitch;
    out.bpp = 4;
    out.w = w;
    out.h = h;
    return true;
  }

  void UnmapSlot(int slot) {
    if (staging[slot]) d3dContext->Unmap(staging[slot].get(), 0);
  }
};

// Client-area view of one WGC frame texture for the shared capture pipeline.
class WgcFrameSource final : public FrameSource {
 public:
  WgcFrameSource(WgcSessionState& state, ID3D11Texture2D* tex, int offX, int offY)
      : state_(state), tex_(tex), offX_(offX), offY_(offY) {}

  bool Map(int slot, int x, int y, int w, int h, PixelView& out) override {
    return state_.MapRegion(tex_, slot, offX_ + x, offY_ + y, w, h, out);
  }
  void Unmap(int slot) override { state_.UnmapSlot(slot); }

 private:
  WgcSessionState& state_;
  ID3D11Texture2D* tex_;
  int offX_;
  int offY_;
};

WgcOutcome RunWgcSession(const Options& opt, HWND hwnd, D3D11Bundle& d3d, StripTracker& tracker,
                         CapturePipeline& pipeline) {
  try {
    if (!wgc::GraphicsCaptureSession::IsSupported()) {
      return WgcOutcome::Unavailable;
    }
  } catch (...) {
    return WgcOutcome::Unavailable;
  }

  if (!d3d.EnsureCreated()) {
    return WgcOutcome::Unavailable;
  }

  wgc::GraphicsCaptureItem item{nullptr};
  try {
    auto interop =
        winrt::get_activation_factory<wgc::GraphicsCaptureItem, ::IGraphicsCaptureItemInterop>();
    HRESULT hr = E_FAIL;
    if (opt.wholeScreen) {
      HMONITOR hmon = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
      if (!hmon) return WgcOutcome::Unavailable;
      hr = interop->CreateForMonitor(
          hmon, winrt::guid_of<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem>(),
          winrt::put_abi(item));
    } else {
      hr = interop->CreateForWindow(
          hwnd, winrt::guid_of<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem>(),
          winrt::put_abi(item));
    }
    if (hr == E_ACCESSDENIED) {
      return WgcOutcome::AccessDenied;
    }
    if (FAILED(hr) || !item) {
      return IsDeviceLostHr(hr) ? WgcOutcome::DeviceLost : WgcOutcome::Unavailable;
    }
  } catch (const winrt::hresult_error& e) {
    if (e.code() == E_ACCESSDENIED) return WgcOutcome::AccessDenied;
    if (IsDeviceLostHr(e.code())) return WgcOutcome::DeviceLost;
    return WgcOutcome::Unavailable;
  } catch (...) {
    return WgcOutcome::Unavailable;
  }

  auto itemSize = item.Size();
  if (itemSize.Width <= 0 || itemSize.Height <= 0) {
    // A newly created window may briefly report 0x0 before DWM's first frame.
    WaitStoppable(150);
    if (g_stop.load()) return WgcOutcome::Stopped;
    if (!opt.wholeScreen && !IsWindow(hwnd)) return WgcOutcome::WindowClosed;
    itemSize = item.Size();
    if (itemSize.Width <= 0 || itemSize.Height <= 0) {
      return WgcOutcome::Unavailable;
    }
  }

  wgc::Direct3D11CaptureFramePool framePool{nullptr};
  wgc::GraphicsCaptureSession session{nullptr};
  try {
    framePool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(
        d3d.winrtDevice, wgd::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, itemSize);
    session = framePool.CreateCaptureSession(item);
  } catch (const winrt::hresult_error& e) {
    if (framePool) framePool.Close();
    if (IsDeviceLostHr(e.code()) || FAILED(d3d.device->GetDeviceRemovedReason())) {
      return WgcOutcome::DeviceLost;
    }
    return WgcOutcome::Unavailable;
  } catch (...) {
    if (framePool) framePool.Close();
    return WgcOutcome::Unavailable;
  }

  // Hide cursor in captured frames when supported.
  try {
    session.IsCursorCaptureEnabled(false);
  } catch (...) {
  }

  // Disable yellow capture border and verify readback.
  bool borderSuppressed = false;
  try {
    session.IsBorderRequired(false);
    borderSuppressed = (session.IsBorderRequired() == false);
  } catch (...) {
    borderSuppressed = false;
  }

  if (!borderSuppressed && opt.mode == CaptureMode::Auto) {
    session.Close();
    framePool.Close();
    return WgcOutcome::BorderFallback;
  }

  HANDLE wakeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  auto state = std::make_shared<WgcSessionState>();
  state->wakeEvent = wakeEvent;
  state->hwnd = hwnd;
  state->wholeScreen = opt.wholeScreen;
  state->captureHeight = opt.captureHeight;
  state->poolSize = itemSize;
  state->d3dDevice = d3d.device;
  state->d3dContext = d3d.context;
  state->winrtDevice = d3d.winrtDevice;
  state->tracker = &tracker;
  state->pipeline = &pipeline;
  if (!opt.wholeScreen) {
    RefreshWindowGeometry(hwnd, state->geo);
  }

  winrt::event_token closedToken{};
  winrt::event_token frameToken{};
  try {
    closedToken = item.Closed(
        [state](const wgc::GraphicsCaptureItem&, const winrt::Windows::Foundation::IInspectable&) {
          state->itemClosed.store(true);
          if (state->wakeEvent) SetEvent(state->wakeEvent);
        });

    frameToken = framePool.FrameArrived(
        [state](const wgc::Direct3D11CaptureFramePool& sender,
                const winrt::Windows::Foundation::IInspectable&) {
          if (g_stop.load() || state->closing.load()) return;
          std::lock_guard<std::mutex> lk(state->mtx);
          if (g_stop.load() || state->closing.load()) return;

          wgc::Direct3D11CaptureFrame frame{nullptr};
          try {
            frame = sender.TryGetNextFrame();
          } catch (const winrt::hresult_error& e) {
            if (IsDeviceLostHr(e.code()) || FAILED(state->d3dDevice->GetDeviceRemovedReason())) {
              state->deviceLost.store(true);
              if (state->wakeEvent) SetEvent(state->wakeEvent);
            }
            return;
          } catch (...) {
            return;
          }
          if (!frame) return;

          auto sz = frame.ContentSize();
          if (sz.Width <= 0 || sz.Height <= 0) return;

          if (sz.Width != state->poolSize.Width || sz.Height != state->poolSize.Height) {
            state->poolSize = sz;
            if (!state->wholeScreen) {
              RefreshWindowGeometry(state->hwnd, state->geo);
            }
            try {
              sender.Recreate(state->winrtDevice, wgd::DirectXPixelFormat::B8G8R8A8UIntNormalized,
                              2, sz);
            } catch (const winrt::hresult_error& e) {
              if (IsDeviceLostHr(e.code()) || FAILED(state->d3dDevice->GetDeviceRemovedReason())) {
                state->deviceLost.store(true);
                if (state->wakeEvent) SetEvent(state->wakeEvent);
              }
            } catch (...) {
            }
            return;
          }

          auto now = Clock::now();
          if (state->hasProcessedFrame && (now - state->lastProcessedAt) < kWgcMinProcessInterval) {
            return;
          }
          state->hasProcessedFrame = true;
          state->lastProcessedAt = now;

          if (!state->wholeScreen &&
              (!state->geo.valid || (now - state->geo.refreshedAt) >= kGeometryRefreshInterval)) {
            RefreshWindowGeometry(state->hwnd, state->geo);
          }

          winrt::com_ptr<ID3D11Texture2D> tex;
          try {
            auto surface = frame.Surface();
            auto access =
                surface.as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
            HRESULT hr = access->GetInterface(winrt::guid_of<ID3D11Texture2D>(), tex.put_void());
            if (FAILED(hr) || !tex) {
              if (IsDeviceLostHr(hr)) {
                state->deviceLost.store(true);
                if (state->wakeEvent) SetEvent(state->wakeEvent);
              }
              return;
            }
          } catch (...) {
            return;
          }

          D3D11_TEXTURE2D_DESC td{};
          tex->GetDesc(&td);
          int surfW = static_cast<int>(std::min<UINT>(td.Width, static_cast<UINT>(sz.Width)));
          int surfH = static_cast<int>(std::min<UINT>(td.Height, static_cast<UINT>(sz.Height)));

          int offX = state->wholeScreen ? 0 : state->geo.offX;
          int offY = state->wholeScreen ? 0 : state->geo.offY;
          int availW = surfW - offX;
          int availH = surfH - offY;
          if (availW < kMarkerWidth || availH < kMarkerHeight) return;

          // Client area of this frame (the pipeline reads it through the source).
          int clientW = state->wholeScreen ? availW
                                           : (state->geo.clientW >= kMarkerWidth
                                                  ? std::min(availW, state->geo.clientW)
                                                  : availW);
          int clientH = state->wholeScreen ? availH
                                           : (state->geo.clientH >= kMarkerHeight
                                                  ? std::min(availH, state->geo.clientH)
                                                  : availH);

          WgcFrameSource source(*state, tex.get(), offX, offY);
          StdoutSink sink;
          state->pipeline->Process(source, sink, clientW, clientH, *state->tracker, now);
        });

    session.StartCapture();
  } catch (const winrt::hresult_error& e) {
    state->closing.store(true);
    try { framePool.FrameArrived(frameToken); } catch (...) {}
    try { item.Closed(closedToken); } catch (...) {}
    try { session.Close(); } catch (...) {}
    try { framePool.Close(); } catch (...) {}
    if (wakeEvent) CloseHandle(wakeEvent);
    if (e.code() == E_ACCESSDENIED) return WgcOutcome::AccessDenied;
    if (IsDeviceLostHr(e.code()) || FAILED(d3d.device->GetDeviceRemovedReason())) {
      return WgcOutcome::DeviceLost;
    }
    return WgcOutcome::Unavailable;
  } catch (...) {
    state->closing.store(true);
    try { framePool.FrameArrived(frameToken); } catch (...) {}
    try { item.Closed(closedToken); } catch (...) {}
    try { session.Close(); } catch (...) {}
    try { framePool.Close(); } catch (...) {}
    if (wakeEvent) CloseHandle(wakeEvent);
    return WgcOutcome::Unavailable;
  }

  LogStderr("capture backend: wgc");

  HANDLE waitHandles[2] = {g_stopEvent, wakeEvent};
  WgcOutcome outcome = WgcOutcome::Stopped;
  while (!g_stop.load()) {
    if (state->itemClosed.load()) {
      outcome = WgcOutcome::WindowClosed;
      break;
    }
    if (state->deviceLost.load()) {
      outcome = WgcOutcome::DeviceLost;
      break;
    }
    if (!opt.wholeScreen && !IsWindow(hwnd)) {
      outcome = WgcOutcome::WindowClosed;
      break;
    }
    if (FAILED(d3d.device->GetDeviceRemovedReason())) {
      outcome = WgcOutcome::DeviceLost;
      break;
    }
    WaitForMultipleObjects(2, waitHandles, FALSE, 250);
  }

  state->closing.store(true);
  try { framePool.FrameArrived(frameToken); } catch (...) {}
  try { item.Closed(closedToken); } catch (...) {}
  try { session.Close(); } catch (...) {}
  try { framePool.Close(); } catch (...) {}
  {
    std::lock_guard<std::mutex> lk(state->mtx);
    for (auto& stage : state->staging) stage = nullptr;
    state->d3dContext = nullptr;
    state->d3dDevice = nullptr;
    state->winrtDevice = nullptr;
  }
  if (wakeEvent) CloseHandle(wakeEvent);
  return g_stop.load() ? WgcOutcome::Stopped : outcome;
}

enum class GdiOutcome {
  Stopped,
  WindowClosed,
  AccessDenied,
};

// Client-area view of the PrintWindow / BitBlt DIB for the shared capture pipeline. The DIB
// already holds the whole window, so mapping a rectangle is just pointer arithmetic.
class DibFrameSource final : public FrameSource {
 public:
  DibFrameSource(const uint8_t* bits, size_t pitch, int cropX, int cropY)
      : bits_(bits), pitch_(pitch), cropX_(cropX), cropY_(cropY) {}

  bool Map(int, int x, int y, int w, int h, PixelView& out) override {
    out.base = bits_ + static_cast<size_t>(cropY_ + y) * pitch_ + static_cast<size_t>(cropX_ + x) * 4;
    out.pitch = pitch_;
    out.bpp = 4;
    out.w = w;
    out.h = h;
    return true;
  }
  void Unmap(int) override {}

 private:
  const uint8_t* bits_;
  size_t pitch_;
  int cropX_;
  int cropY_;
};

// Whole-screen fallback: BitBlt copies only the rectangle the pipeline asks for into the DIB at the
// same place (the DIB is screen-sized, so the pointer arithmetic is unchanged). Polling the legacy
// marker and the cached ROI then costs a few KB per poll instead of a whole-screen copy.
// (PrintWindow, used for a single window, cannot render a sub-rectangle.)
class ScreenBlitSource final : public FrameSource {
 public:
  ScreenBlitSource(HDC memDC, HDC screenDC, const uint8_t* bits, size_t pitch)
      : memDC_(memDC), screenDC_(screenDC), bits_(bits), pitch_(pitch) {}

  bool Map(int, int x, int y, int w, int h, PixelView& out) override {
    const BOOL blitted = BitBlt(memDC_, x, y, w, h, screenDC_, x, y, SRCCOPY);
    if (!blitted) return false;
    out.base = bits_ + static_cast<size_t>(y) * pitch_ + static_cast<size_t>(x) * 4;
    out.pitch = pitch_;
    out.bpp = 4;
    out.w = w;
    out.h = h;
    return true;
  }
  void Unmap(int) override {}

 private:
  HDC memDC_;
  HDC screenDC_;
  const uint8_t* bits_;
  size_t pitch_;
};

GdiOutcome RunGdiSession(const Options& opt, HWND hwnd, const std::string& backendLabel,
                         StripTracker& tracker, CapturePipeline& pipeline) {
  LogStderr("capture backend: " + backendLabel);

  HDC memDC = CreateCompatibleDC(nullptr);
  if (!memDC) {
    WaitStoppable(kDiscoveryPollMs);
    return g_stop.load() ? GdiOutcome::Stopped : GdiOutcome::WindowClosed;
  }

  HBITMAP dib = nullptr;
  void* dibBits = nullptr;
  int dibW = 0;
  int dibH = 0;

  auto ensureDib = [&](int w, int h) -> bool {
    if (dib && dibW == w && dibH == h) return true;
    if (dib) {
      DeleteObject(dib);
      dib = nullptr;
      dibBits = nullptr;
      dibW = 0;
      dibH = 0;
    }
    if (w <= 0 || h <= 0) return false;
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;  // top-down BGRA
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    dib = CreateDIBSection(memDC, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0);
    if (!dib || !dibBits) return false;
    SelectObject(memDC, dib);
    dibW = w;
    dibH = h;
    return true;
  };

  CachedGeometry geo{};
  StdoutSink sink;
  GdiOutcome outcome = GdiOutcome::Stopped;

  while (!g_stop.load()) {
    if (!opt.wholeScreen) {
      if (!IsWindow(hwnd)) {
        outcome = GdiOutcome::WindowClosed;
        break;
      }
      if (IsIconic(hwnd)) {
        tracker.visible = false;
        WaitStoppable(kIconicSleepMs);
        continue;
      }
    }

    auto now = Clock::now();
    bool ok = false;
    int cropX = 0;
    int cropY = 0;
    int clientW = 0;
    int clientH = 0;

    if (opt.wholeScreen) {
      clientW = GetSystemMetrics(SM_CXSCREEN);
      clientH = GetSystemMetrics(SM_CYSCREEN);
      // The pixels are blitted on demand while the pipeline looks (see ScreenBlitSource).
      ok = clientW >= kMarkerWidth && clientH >= kMarkerHeight && ensureDib(clientW, clientH);
    } else {
      if (!geo.valid || (now - geo.refreshedAt) >= kGeometryRefreshInterval) {
        RefreshWindowGeometry(hwnd, geo);
      }
      if (geo.winW >= kMarkerWidth && geo.winH >= kMarkerHeight &&
          geo.clientW >= kMarkerWidth && geo.clientH >= kMarkerHeight) {
        cropX = geo.winCropX;
        cropY = geo.winCropY;
        clientW = std::min(geo.clientW, geo.winW - cropX);
        clientH = std::min(geo.clientH, geo.winH - cropY);
        if (clientW >= kMarkerWidth && clientH >= kMarkerHeight && ensureDib(geo.winW, geo.winH)) {
          SetLastError(0);
          ok = PrintWindow(hwnd, memDC, PW_RENDERFULLCONTENT) != FALSE;
          if (!ok && GetLastError() == ERROR_ACCESS_DENIED) {
            outcome = GdiOutcome::AccessDenied;
            break;
          }
        }
      }
    }

    if (ok && clientW >= kMarkerWidth && clientH >= kMarkerHeight) {
      if (opt.wholeScreen) {
        HDC screenDC = GetDC(nullptr);
        if (screenDC) {
          ScreenBlitSource source(memDC, screenDC, static_cast<const uint8_t*>(dibBits),
                                  static_cast<size_t>(dibW) * 4);
          pipeline.Process(source, sink, clientW, clientH, tracker, now);
          ReleaseDC(nullptr, screenDC);
        }
      } else {
        DibFrameSource source(static_cast<const uint8_t*>(dibBits), static_cast<size_t>(dibW) * 4,
                              cropX, cropY);
        pipeline.Process(source, sink, clientW, clientH, tracker, now);
      }
    }

    WaitStoppable(kPrintWindowPollMs);
  }

  if (dib) DeleteObject(dib);
  DeleteDC(memDC);
  return g_stop.load() ? GdiOutcome::Stopped : outcome;
}

Options ParseArgs(int argc, wchar_t** argv) {
  Options opt{};
  for (int i = 1; i < argc; ++i) {
    std::wstring arg = argv[i];
    if ((arg == L"--capture" || arg == L"--capture-height") && i + 1 < argc) {
      int h = _wtoi(argv[++i]);
      if (h > 0) opt.captureHeight = h;
    } else if (arg == L"--whole-screen") {
      opt.wholeScreen = true;
    } else if (arg == L"--title" && i + 1 < argc) {
      opt.titleSubstr = argv[++i];
    } else if (arg == L"--mode" && i + 1 < argc) {
      std::wstring m = ToLower(argv[++i]);
      if (m == L"wgc") opt.mode = CaptureMode::Wgc;
      else if (m == L"printwindow") opt.mode = CaptureMode::PrintWindow;
      else opt.mode = CaptureMode::Auto;
    }
  }
  return opt;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  EnableDpiAwareness();
  g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);
  StartStdinWatchdog();

  Options opt = ParseArgs(argc, argv);

  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (...) {
    // WinRT init failed; GDI fallback will still run when mode is Auto/PrintWindow.
  }

  EmitStdoutLine("READY");

  D3D11Bundle d3d{};
  StripTracker tracker{};
  CapturePipeline pipeline(opt.captureHeight);
  HWND lastAccessDeniedHwnd = nullptr;

  while (!g_stop.load()) {
    HWND target = nullptr;
    if (!opt.wholeScreen) {
      target = FindTargetWindow(opt.titleSubstr);
      if (!target) {
        tracker.visible = false;
        WaitStoppable(kDiscoveryPollMs);
        continue;
      }
      if (IsIconic(target)) {
        tracker.visible = false;
        WaitStoppable(kIconicSleepMs);
        continue;
      }
    }

    if (opt.mode == CaptureMode::PrintWindow) {
      std::string label = opt.wholeScreen ? "bitblt" : "printwindow";
      GdiOutcome res = RunGdiSession(opt, target, label, tracker, pipeline);
      if (res == GdiOutcome::AccessDenied) {
        if (target != lastAccessDeniedHwnd) {
          lastAccessDeniedHwnd = target;
          LogStderr("capture access denied for elevated window; retrying every 5 s");
        }
        WaitStoppable(kAccessDeniedSleepMs);
      } else if (!g_stop.load()) {
        WaitStoppable(kDiscoveryPollMs);
      }
      continue;
    }

    WgcOutcome res = RunWgcSession(opt, target, d3d, tracker, pipeline);
    if (res == WgcOutcome::Stopped || g_stop.load()) {
      break;
    }
    if (res == WgcOutcome::DeviceLost) {
      LogStderr("capture d3d11 device lost; recreating in 1 s");
      d3d.Reset();
      WaitStoppable(kDeviceLostSleepMs);
      continue;
    }
    if (res == WgcOutcome::AccessDenied) {
      if (target != lastAccessDeniedHwnd) {
        lastAccessDeniedHwnd = target;
        LogStderr("capture access denied for elevated window; retrying every 5 s");
      }
      WaitStoppable(kAccessDeniedSleepMs);
      continue;
    }
    if (res == WgcOutcome::WindowClosed) {
      tracker.visible = false;
      if (target == lastAccessDeniedHwnd) lastAccessDeniedHwnd = nullptr;
      WaitStoppable(kDiscoveryPollMs);
      continue;
    }

    // BorderFallback or Unavailable:
    if (opt.mode == CaptureMode::Wgc) {
      LogStderr("capture wgc unavailable; retrying in 2 s");
      WaitStoppable(kDiscoveryPollMs);
      continue;
    }

    std::string fallbackBase = opt.wholeScreen ? "bitblt" : "printwindow";
    std::string reason =
        (res == WgcOutcome::BorderFallback) ? "border fallback" : "wgc unavailable";
    GdiOutcome gdiRes = RunGdiSession(opt, target, fallbackBase + " (" + reason + ")", tracker, pipeline);
    if (gdiRes == GdiOutcome::AccessDenied) {
      if (target != lastAccessDeniedHwnd) {
        lastAccessDeniedHwnd = target;
        LogStderr("capture access denied for elevated window; retrying every 5 s");
      }
      WaitStoppable(kAccessDeniedSleepMs);
    } else if (!g_stop.load()) {
      WaitStoppable(kDiscoveryPollMs);
    }
  }

  d3d.Reset();
  g_mainExited.store(true);
  if (g_stopEvent) {
    CloseHandle(g_stopEvent);
    g_stopEvent = nullptr;
  }
  return 0;
}
