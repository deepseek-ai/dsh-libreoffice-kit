#include "window-presentation.h"
#if defined(_WIN32)
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <d3d11.h>
#include <dxgi1_3.h>
#include <wincodec.h>
#include <wrl/client.h>
#include <algorithm>
#include <cstdio>
#include <stdexcept>
namespace dsh_render {
using Microsoft::WRL::ComPtr;
namespace {
constexpr UINT dpi_changed_after_parent = 0x02e3;
bool failure(std::string& diagnostic, const char* operation, HRESULT result) {
  char code[32]; std::snprintf(code, sizeof(code), " (0x%08lx)", static_cast<unsigned long>(result));
  diagnostic = std::string(operation) + code; return false;
}
std::string monitor_adapter(HWND window) {
  const auto monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
  MONITORINFOEXW info{}; info.cbSize = sizeof(info);
  if (!GetMonitorInfoW(monitor, &info)) throw std::runtime_error("Cannot identify native presentation monitor");
  for (unsigned attempt = 0; attempt < 4; ++attempt) {
    UINT32 path_count = 0, mode_count = 0;
    auto result = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &path_count, &mode_count);
    if (result != ERROR_SUCCESS) throw std::runtime_error("Cannot query active display path sizes");
    std::vector<DISPLAYCONFIG_PATH_INFO> paths(path_count);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(mode_count);
    result = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &path_count, paths.data(), &mode_count, modes.data(), nullptr);
    if (result == ERROR_INSUFFICIENT_BUFFER) continue;
    if (result != ERROR_SUCCESS) throw std::runtime_error("Cannot query active display paths");
    for (UINT32 index = 0; index < path_count; ++index) {
      const auto& source = paths[index].sourceInfo;
      DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
      name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME; name.header.size = sizeof(name);
      name.header.adapterId = source.adapterId; name.header.id = source.id;
      if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS || _wcsicmp(name.viewGdiDeviceName, info.szDevice) != 0) continue;
      char luid[32]; std::snprintf(luid, sizeof(luid), "%x:%x", static_cast<unsigned>(source.adapterId.HighPart), source.adapterId.LowPart);
      return luid;
    }
    throw std::runtime_error("Native presentation monitor has no active display adapter");
  }
  throw std::runtime_error("Display topology did not stabilize");
}
}
struct NativeWindow {
  HWND parent = nullptr, child = nullptr, widget = nullptr;
  WindowGeometry geometry;
  std::function<void()> wake, stop;
  std::mutex mutex;
  WindowState state;
  bool subclassed = false, updating = false;
  std::string error;
  ~NativeWindow() {
    if (widget) RemoveWindowSubclass(widget, widget_proc, reinterpret_cast<UINT_PTR>(this));
    if (subclassed) RemoveWindowSubclass(parent, parent_proc, reinterpret_cast<UINT_PTR>(this));
    if (child) { SetWindowLongPtrW(child, GWLP_USERDATA, 0); DestroyWindow(child); }
  }
  void maintain_order() {
    if (!widget) for (auto candidate = GetTopWindow(parent); candidate; candidate = GetWindow(candidate, GW_HWNDNEXT)) {
      wchar_t name[128]; GetClassNameW(candidate, name, 128);
      if (std::wcscmp(name, L"Chrome_RenderWidgetHostHWND") == 0 && GetWindowThreadProcessId(candidate, nullptr) == GetCurrentThreadId()) {
        if (SetWindowSubclass(candidate, widget_proc, reinterpret_cast<UINT_PTR>(this), reinterpret_cast<DWORD_PTR>(this))) widget = candidate;
        break;
      }
    }
    if (child && GetTopWindow(parent) != child)
      SetWindowPos(child, HWND_TOP, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
  }
  void refresh() {
    if (updating || !child) return;
    updating = true;
    maintain_order();
    const bool shown = geometry.visible && geometry.rect.width > 0 && geometry.rect.height > 0 &&
      geometry.clip.width > 0 && geometry.clip.height > 0 && IsWindowVisible(parent) && !IsIconic(parent);
    ShowWindow(child, shown ? SW_SHOWNOACTIVATE : SW_HIDE);
    try {
      const auto adapter = monitor_adapter(child);
      std::lock_guard<std::mutex> lock(mutex);
      state.handle = reinterpret_cast<uintptr_t>(child); state.visible = shown;
      state.adapter = adapter; ++state.revision; error.clear();
    } catch (const std::exception& exception) {
      std::lock_guard<std::mutex> lock(mutex); error = exception.what(); ++state.revision;
    }
    updating = false; wake();
  }
  static LRESULT CALLBACK child_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    auto self = reinterpret_cast<NativeWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
      self = static_cast<NativeWindow*>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams);
      SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
    }
    if (message == WM_NCHITTEST) return HTTRANSPARENT;
    if (message == WM_ERASEBKGND) return 1;
    if (self && (message == WM_DISPLAYCHANGE || message == dpi_changed_after_parent)) self->refresh();
    if (self && message == WM_NCDESTROY) { self->child = nullptr; self->stop(); }
    return DefWindowProcW(window, message, wparam, lparam);
  }
  static LRESULT CALLBACK parent_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam, UINT_PTR, DWORD_PTR data) {
    auto self = reinterpret_cast<NativeWindow*>(data);
    if (message == WM_NCDESTROY) {
      self->subclassed = false; RemoveWindowSubclass(window, parent_proc, reinterpret_cast<UINT_PTR>(self)); self->stop();
    }
    const auto result = DefSubclassProc(window, message, wparam, lparam);
    if (message == WM_WINDOWPOSCHANGED || message == WM_SIZE || message == WM_SHOWWINDOW ||
        message == WM_DISPLAYCHANGE || message == WM_DPICHANGED || message == WM_PARENTNOTIFY) self->refresh();
    return result;
  }
  static LRESULT CALLBACK widget_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam, UINT_PTR, DWORD_PTR data) {
    auto self = reinterpret_cast<NativeWindow*>(data);
    if (message == WM_NCDESTROY) { self->widget = nullptr; RemoveWindowSubclass(window, widget_proc, reinterpret_cast<UINT_PTR>(self)); }
    const auto result = DefSubclassProc(window, message, wparam, lparam);
    if (message == WM_WINDOWPOSCHANGED) self->maintain_order();
    return result;
  }
};
std::shared_ptr<NativeWindow> window_create(uintptr_t parent, std::function<void()> wake, std::function<void()> stop) {
  const auto hwnd = reinterpret_cast<HWND>(parent); DWORD pid = 0;
  const auto thread = GetWindowThreadProcessId(hwnd, &pid);
  if (!IsWindow(hwnd) || pid != GetCurrentProcessId() || thread != GetCurrentThreadId())
    throw std::runtime_error("Native presentation requires a parent HWND on the creating UI thread");
  auto value = std::make_shared<NativeWindow>(); value->parent = hwnd; value->wake = std::move(wake); value->stop = std::move(stop);
  HMODULE module = nullptr;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
    reinterpret_cast<LPCWSTR>(NativeWindow::child_proc), &module);
  WNDCLASSW klass{}; klass.lpfnWndProc = NativeWindow::child_proc; klass.hInstance = module; klass.lpszClassName = L"DSH.NativeRender.Viewport";
  if (!RegisterClassW(&klass) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) throw std::runtime_error("Cannot register native presentation window");
  value->child = CreateWindowExW(WS_EX_NOREDIRECTIONBITMAP | WS_EX_TRANSPARENT, klass.lpszClassName, L"", WS_CHILD | WS_VISIBLE,
    0, 0, 0, 0, hwnd, nullptr, module, value.get());
  if (!value->child) throw std::runtime_error("Cannot create native presentation child window");
  if (!SetWindowSubclass(hwnd, NativeWindow::parent_proc, reinterpret_cast<UINT_PTR>(value.get()), reinterpret_cast<DWORD_PTR>(value.get())))
    throw std::runtime_error("Cannot observe native presentation parent window");
  value->subclassed = true;
  SetWindowPos(value->child, HWND_TOP, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
  value->refresh(); return value;
}
void window_geometry(const std::shared_ptr<NativeWindow>& window, const WindowGeometry& geometry) {
  if (!window->child) throw std::runtime_error("Native presentation window is closed");
  const auto& rect = geometry.rect; const auto& clip = geometry.clip;
  const auto left = std::max(rect.x, clip.x), top = std::max(rect.y, clip.y);
  const auto right = std::max(left, std::min(rect.x + rect.width, clip.x + clip.width));
  const auto bottom = std::max(top, std::min(rect.y + rect.height, clip.y + clip.height));
  auto region = CreateRectRgn(left - rect.x, top - rect.y, right - rect.x, bottom - rect.y);
  if (!region) throw std::runtime_error("Cannot create native presentation clip");
  if (!SetWindowRgn(window->child, region, FALSE)) { DeleteObject(region); throw std::runtime_error("Cannot set native presentation clip"); }
  if (!SetWindowPos(window->child, nullptr, rect.x, rect.y, rect.width, rect.height,
      SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOCOPYBITS)) throw std::runtime_error("Cannot position native presentation window");
  window->geometry = geometry;
  window->geometry.clip.width = right - left; window->geometry.clip.height = bottom - top;
  window->refresh();
}
WindowState window_state(const std::shared_ptr<NativeWindow>& window) {
  std::lock_guard<std::mutex> lock(window->mutex);
  if (!window->error.empty()) throw std::runtime_error(window->error);
  return window->state;
}
struct WindowSwapchain {
  ComPtr<IDXGIFactory2> factory;
  ComPtr<IDXGISwapChain2> chain;
  ComPtr<ID3D11Device> device;
  HANDLE latency = nullptr;
  HANDLE occlusion = nullptr;
  DWORD occlusion_cookie = 0;
  bool occlusion_registered = false;
  uint32_t width = 0, height = 0;
  ~WindowSwapchain() {
    if (occlusion_registered) factory->UnregisterOcclusionStatus(occlusion_cookie);
    if (occlusion) CloseHandle(occlusion);
    chain.Reset();
    if (latency) CloseHandle(latency);
    ComPtr<ID3D11DeviceContext> context; if (device) { device->GetImmediateContext(&context); context->ClearState(); context->Flush(); }
  }
};
bool window_swapchain(uintptr_t window, const std::shared_ptr<RelayTexture>& image,
    uint32_t width, uint32_t height, std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic) {
  if (swapchain && swapchain->width == width && swapchain->height == height) return true;
  swapchain.reset();
  auto value = std::make_shared<WindowSwapchain>(); value->device = static_cast<ID3D11Device*>(relay_output_device(image));
  ComPtr<IDXGIDevice> dxgi; ComPtr<IDXGIAdapter> adapter;
  auto result = value->device.As(&dxgi);
  if (SUCCEEDED(result)) result = dxgi->GetAdapter(&adapter);
  if (SUCCEEDED(result)) result = adapter->GetParent(IID_PPV_ARGS(&value->factory));
  if (FAILED(result)) return failure(diagnostic, "Cannot find native presentation factory", result);
  DXGI_SWAP_CHAIN_DESC1 description{};
  description.Width = width; description.Height = height; description.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  description.SampleDesc.Count = 1; description.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  description.BufferCount = 2; description.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
  description.Scaling = DXGI_SCALING_STRETCH;
  // HWND viewports are opaque; their BGRA input can still contain premultiplied pixels.
  description.AlphaMode = DXGI_ALPHA_MODE_IGNORE; description.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
  ComPtr<IDXGISwapChain1> chain;
  result = value->factory->CreateSwapChainForHwnd(value->device.Get(), reinterpret_cast<HWND>(window), &description, nullptr, nullptr, &chain);
  if (SUCCEEDED(result)) result = chain.As(&value->chain);
  if (SUCCEEDED(result)) result = value->chain->SetMaximumFrameLatency(1);
  if (FAILED(result)) return failure(diagnostic, "Cannot create native presentation swapchain", result);
  value->factory->MakeWindowAssociation(reinterpret_cast<HWND>(window), DXGI_MWA_NO_ALT_ENTER);
  value->latency = value->chain->GetFrameLatencyWaitableObject();
  if (!value->latency) return failure(diagnostic, "Cannot wait for native presentation", HRESULT_FROM_WIN32(GetLastError()));
  value->occlusion = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  if (!value->occlusion) return failure(diagnostic, "Cannot observe native presentation occlusion", HRESULT_FROM_WIN32(GetLastError()));
  result = value->factory->RegisterOcclusionStatusEvent(value->occlusion, &value->occlusion_cookie);
  if (FAILED(result)) return failure(diagnostic, "Cannot observe native presentation occlusion", result);
  value->occlusion_registered = true;
  value->width = width; value->height = height; swapchain = std::move(value); return true;
}
uintptr_t window_latency_event(const std::shared_ptr<WindowSwapchain>& swapchain) { return swapchain ? reinterpret_cast<uintptr_t>(swapchain->latency) : 0; }
uintptr_t window_occlusion_event(const std::shared_ptr<WindowSwapchain>& swapchain) { return swapchain ? reinterpret_cast<uintptr_t>(swapchain->occlusion) : 0; }
int window_occlusion_test(const std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic) {
  const auto result = swapchain->chain->Present(0, DXGI_PRESENT_TEST);
  if (result == DXGI_STATUS_OCCLUDED) return 0;
  if (FAILED(result)) { failure(diagnostic, "Cannot test native presentation occlusion", result); return -1; }
  return 1;
}
bool window_factory_current(const std::shared_ptr<WindowSwapchain>& swapchain) { return !swapchain || swapchain->factory->IsCurrent(); }
bool window_flip_complete(const std::shared_ptr<WindowSwapchain>& swapchain) {
  return !swapchain || FAILED(swapchain->device->GetDeviceRemovedReason()) || WaitForSingleObject(swapchain->latency, 0) == WAIT_OBJECT_0;
}
bool window_copy(const std::shared_ptr<WindowSwapchain>& swapchain, const std::shared_ptr<RelayTexture>& image, std::string& diagnostic) {
  ComPtr<ID3D11Texture2D> buffer;
  const auto result = swapchain->chain->GetBuffer(0, IID_PPV_ARGS(&buffer));
  if (FAILED(result)) return failure(diagnostic, "Cannot access native presentation backbuffer", result);
  return relay_copy_output(image, buffer.Get(), diagnostic);
}
int window_present(const std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic) {
  const auto result = swapchain->chain->Present(1, 0);
  if (result == DXGI_STATUS_OCCLUDED) return 0;
  if (FAILED(result)) { failure(diagnostic, "Native presentation failed", result); return -1; }
  return 1;
}
int window_png(const std::shared_ptr<RelayReadback>& staging, uint32_t width, uint32_t height,
    std::vector<uint8_t>& png, std::string& diagnostic) {
  const auto initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(initialized)) { failure(diagnostic, "Cannot initialize native screenshot encoder", initialized); return -1; }
  struct ComScope { ~ComScope() { CoUninitialize(); } } scope;
  ComPtr<IWICImagingFactory> factory; ComPtr<IStream> stream; ComPtr<IWICBitmapEncoder> encoder;
  ComPtr<IWICBitmapFrameEncode> frame; ComPtr<IPropertyBag2> properties;
  auto result = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
  if (SUCCEEDED(result)) result = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
  if (SUCCEEDED(result)) result = factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder);
  if (SUCCEEDED(result)) result = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
  if (SUCCEEDED(result)) result = encoder->CreateNewFrame(&frame, &properties);
  if (SUCCEEDED(result)) result = frame->Initialize(properties.Get());
  if (SUCCEEDED(result)) result = frame->SetSize(width, height);
  WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
  if (SUCCEEDED(result)) result = frame->SetPixelFormat(&format);
  if (FAILED(result)) { failure(diagnostic, "Cannot create native screenshot PNG", result); return -1; }
  const auto mapped = relay_with_pixels(staging, [&](const uint8_t* pixels, uint32_t stride) {
      ComPtr<IWICBitmap> bitmap; ComPtr<IWICFormatConverter> converter;
      auto encoded = factory->CreateBitmapFromMemory(width, height, GUID_WICPixelFormat32bppPBGRA, stride, stride * height,
        const_cast<BYTE*>(pixels), &bitmap);
      if (SUCCEEDED(encoded)) encoded = factory->CreateFormatConverter(&converter);
      if (SUCCEEDED(encoded)) encoded = converter->Initialize(bitmap.Get(), format, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom);
      if (SUCCEEDED(encoded)) encoded = frame->WriteSource(converter.Get(), nullptr);
      return SUCCEEDED(encoded) || failure(diagnostic, "Cannot encode native screenshot pixels", encoded);
    }, diagnostic);
  if (mapped <= 0) return mapped;
  result = frame->Commit(); if (SUCCEEDED(result)) result = encoder->Commit();
  STATSTG stat{}; if (SUCCEEDED(result)) result = stream->Stat(&stat, STATFLAG_NONAME);
  if (FAILED(result) || stat.cbSize.HighPart) { failure(diagnostic, "Cannot finish native screenshot PNG", FAILED(result) ? result : E_OUTOFMEMORY); return -1; }
  LARGE_INTEGER start{}; result = stream->Seek(start, STREAM_SEEK_SET, nullptr);
  png.resize(stat.cbSize.LowPart); ULONG count = 0;
  if (SUCCEEDED(result)) result = stream->Read(png.data(), static_cast<ULONG>(png.size()), &count);
  if (FAILED(result) || count != png.size()) { failure(diagnostic, "Cannot read native screenshot PNG", FAILED(result) ? result : E_FAIL); return -1; }
  return 1;
}
}
#endif
