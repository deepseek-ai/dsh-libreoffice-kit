// Private instrumentation retains the real GPU and HWND implementation.
#define NOMINMAX
#include "window-presentation.h"
#include <node_api.h>
#include <uv.h>
#include <windows.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <atomic>
using namespace dsh_render;
static std::atomic<unsigned> controls{0}, copies{0}, readbacks{0}, uploads{0};
static std::atomic<unsigned> waits{0}, upload_retries{0}, upload_spins{0}, changed_deadlines{0};
static std::atomic<unsigned> readback_polls{0}, readback_spins{0};
static std::atomic<unsigned> flip_waits{0};
static unsigned previous_wait = 0;
static unsigned previous_readback_wait = 0;
static std::atomic<unsigned> previous_readback_controls{0};
static std::chrono::steady_clock::time_point previous_deadline;
static HANDLE gate = nullptr;
static HANDLE occlusion_gate = nullptr;
static std::atomic<bool> fixture_occluded{false};
static std::mutex adapter_mutex;
static std::string adapter_override;
static uint64_t adapter_revision = 0;
static WindowState fixture_state(const std::shared_ptr<NativeWindow>& window) {
  auto state = window_state(window);
  std::lock_guard<std::mutex> lock(adapter_mutex);
  if (!adapter_override.empty()) state.adapter = adapter_override;
  state.revision += adapter_revision << 32; return state;
}
static int fixture_present(const std::shared_ptr<WindowSwapchain>& chain, std::string& diagnostic) {
  if (controls.load() & 4) { controls.fetch_and(~4u); fixture_occluded = true; return 0; }
  return window_present(chain, diagnostic);
}
static uintptr_t fixture_occlusion_event(const std::shared_ptr<WindowSwapchain>& chain) {
  return fixture_occluded ? reinterpret_cast<uintptr_t>(occlusion_gate) : window_occlusion_event(chain);
}
static int fixture_occlusion_test(const std::shared_ptr<WindowSwapchain>& chain, std::string& diagnostic) {
  if (fixture_occluded.exchange(false)) return 1;
  return window_occlusion_test(chain, diagnostic);
}
static uintptr_t fixture_latency(const std::shared_ptr<WindowSwapchain>& chain) {
  return controls.load() & 1 ? reinterpret_cast<uintptr_t>(gate) : window_latency_event(chain);
}
static bool fixture_copy(const std::shared_ptr<WindowSwapchain>& chain, const std::shared_ptr<RelayTexture>& image, std::string& diagnostic) {
  const auto copied = window_copy(chain, image, diagnostic); if (copied) ++copies; return copied;
}
static bool fixture_readback(uintptr_t resource, uint32_t width, uint32_t height,
    std::shared_ptr<RelayReadback>& slot, std::string& diagnostic, std::chrono::steady_clock::time_point deadline) {
  const auto copied = relay_readback_begin(resource, width, height, slot, diagnostic, deadline); if (copied) ++readbacks; return copied;
}
static int fixture_ready(const std::shared_ptr<RelayReadback>& slot, bool retiring, std::string& diagnostic) {
  const auto ready = relay_readback_ready(slot, retiring, diagnostic);
  const auto flags = controls.load();
  if (!retiring && ready > 0 && (flags & 2)) {
    if (flags & 64) {
      if (previous_readback_controls != flags) { readback_polls = 0; readback_spins = 0; }
      const auto count = readback_polls.fetch_add(1), epoch = waits.load();
      if (count && previous_readback_wait == epoch) ++readback_spins;
      previous_readback_wait = epoch; previous_readback_controls = flags;
    }
    return 0;
  }
  return ready;
}
static int fixture_advance(const std::shared_ptr<RelayTexture>& slot, const std::atomic<bool>& stopped,
    std::chrono::steady_clock::time_point deadline, std::string& diagnostic) {
  const auto ready = relay_advance(slot, stopped, deadline, diagnostic);
  return ready > 0 && (controls.load() & 2) ? 0 : ready;
}
static int fixture_upload(const std::shared_ptr<RelayReadback>& source, uint32_t width, uint32_t height,
    const std::string& adapter, std::shared_ptr<RelayDevice>& display, std::shared_ptr<RelayTexture>& target,
    std::chrono::steady_clock::time_point deadline, const std::atomic<bool>& stopped, std::string& diagnostic) {
  if (controls.load() & 16) {
    const auto count = upload_retries.fetch_add(1);
    const auto epoch = waits.load();
    if (count && epoch == previous_wait) ++upload_spins;
    if (count && deadline != previous_deadline) ++changed_deadlines;
    previous_wait = epoch; previous_deadline = deadline;
    return 0;
  }
  const auto uploaded = relay_upload(source, width, height, adapter, display, target, deadline, stopped, diagnostic);
  if (uploaded > 0) ++uploads; return uploaded;
}
static DWORD WINAPI fixture_wait(DWORD count, const HANDLE* handles, BOOL all, DWORD timeout) {
  for (DWORD index = 0; index < count; ++index) if (handles[index] == gate) ++flip_waits;
  ++waits; return WaitForMultipleObjects(count, handles, all, timeout);
}
#define window_latency_event fixture_latency
#define window_state fixture_state
#define window_present fixture_present
#define window_occlusion_event fixture_occlusion_event
#define window_occlusion_test fixture_occlusion_test
#define window_copy fixture_copy
#define relay_readback_begin fixture_readback
#define relay_readback_ready fixture_ready
#define relay_advance fixture_advance
#define relay_upload fixture_upload
#define WaitForMultipleObjects fixture_wait
#undef NAPI_MODULE
#define NAPI_MODULE(name, entry)
#include "window-test-receiver.inc"
#undef WaitForMultipleObjects
#undef relay_upload
#undef relay_advance
#undef relay_readback_ready
#undef relay_readback_begin
#undef window_copy
#undef window_latency_event
#undef window_state
#undef window_present
#undef window_occlusion_event
#undef window_occlusion_test
#undef NAPI_MODULE

static napi_value control(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2; uint32_t flags = 0; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto value = receiver(env, args[0]); if (!value || napi_get_value_uint32(env, args[1], &flags) != napi_ok) return nullptr;
  if ((flags & 16) && !(controls.load() & 16)) { upload_retries = 0; upload_spins = 0; changed_deadlines = 0; }
  controls = flags;
  if (flags & 8) SetEvent(occlusion_gate);
  if (flags & 1) ResetEvent(gate); else SetEvent(gate);
  value->notify_jobs(); return number(env, 0);
}
static napi_value stats(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto value = receiver(env, args[0]); if (!value) return nullptr;
  napi_value result; napi_create_object(env, &result);
  property(env, result, "copies", number(env, copies)); property(env, result, "readbacks", number(env, readbacks)); property(env, result, "uploads", number(env, uploads));
  property(env, result, "uploadRetries", number(env, upload_retries)); property(env, result, "uploadSpins", number(env, upload_spins));
  property(env, result, "changedDeadlines", number(env, changed_deadlines));
  property(env, result, "readbackPolls", number(env, readback_polls)); property(env, result, "readbackSpins", number(env, readback_spins));
  property(env, result, "readbackControls", number(env, previous_readback_controls));
  property(env, result, "flipWaits", number(env, flip_waits));
  {
    std::lock_guard<std::mutex> lock(value->capture_mutex);
    property(env, result, "capturePending", number(env, value->capture_work && !value->capture_work->finished));
  }
  size_t sources = 0;
  { std::lock_guard<std::mutex> lock(value->ledger->mutex); for (auto& frame : value->ledger->frames) if (frame.second.resource) ++sources; }
  property(env, result, "sources", number(env, static_cast<double>(sources)));
  property(env, result, "occluded", number(env, fixture_occluded));
  if (value->window) {
    const auto state = window_state(value->window);
    property(env, result, "visible", number(env, state.visible)); property(env, result, "revision", number(env, static_cast<double>(state.revision)));
    property(env, result, "adapter", string(env, state.adapter));
  }
  { std::lock_guard<std::mutex> lock(value->ledger->budget->mutex); property(env, result, "budget", number(env, static_cast<double>(value->ledger->budget->used))); }
  return result;
}
static napi_value source_state(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto value = receiver(env, args[0]); if (!value) return nullptr;
  napi_value result, queued, sources; napi_create_object(env, &result);
  napi_create_array(env, &queued); napi_create_array(env, &sources);
  std::lock_guard<std::mutex> jobs(value->jobs_mutex);
  std::lock_guard<std::mutex> ledger(value->ledger->mutex);
  unsigned index = 0;
  for (const auto& job : value->jobs) if (job.event) napi_set_element(env, queued, index++, number(env, job.event->packet.frame_id));
  index = 0;
  for (const auto& frame : value->ledger->frames) if (frame.second.resource) napi_set_element(env, sources, index++, number(env, frame.second.source_id));
  property(env, result, "queued", queued); property(env, result, "sources", sources); return result;
}
static napi_value cpu(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto value = receiver(env, args[0]); if (!value) return nullptr;
  uint64_t elapsed = 0;
  for (auto thread : {&value->worker, &value->writer, &value->copier}) if (thread->joinable()) {
    FILETIME created{}, exited{}, kernel{}, user{};
    if (GetThreadTimes(thread->native_handle(), &created, &exited, &kernel, &user))
      elapsed += (static_cast<uint64_t>(kernel.dwHighDateTime) << 32) + kernel.dwLowDateTime +
        (static_cast<uint64_t>(user.dwHighDateTime) << 32) + user.dwLowDateTime;
  }
  return number(env, static_cast<double>(elapsed) / 10000);
}
static napi_value select_adapter(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto value = receiver(env, args[0]); if (!value) return nullptr;
  char adapter[64]; size_t length = 0;
  if (napi_get_value_string_utf8(env, args[1], adapter, sizeof(adapter), &length) != napi_ok || length >= sizeof(adapter)) return nullptr;
  { std::lock_guard<std::mutex> lock(adapter_mutex); adapter_override = adapter; ++adapter_revision; }
  value->notify_jobs(); return number(env, 0);
}
static HWND hwnd_arg(napi_env env, napi_value value) {
  void* data = nullptr; size_t size = 0; uintptr_t window = 0;
  if (napi_get_buffer_info(env, value, &data, &size) != napi_ok || size != sizeof(window)) return nullptr;
  std::memcpy(&window, data, size); return reinterpret_cast<HWND>(window);
}
static napi_value inspect(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto parent = hwnd_arg(env, args[0]); napi_value result, children; napi_create_object(env, &result); napi_create_array(env, &children);
  unsigned index = 0;
  for (auto child = GetTopWindow(parent); child; child = GetWindow(child, GW_HWNDNEXT)) {
    char name[256]; GetClassNameA(child, name, sizeof(name)); POINT origin{}; ClientToScreen(child, &origin); ScreenToClient(parent, &origin);
    napi_value item; napi_create_object(env, &item); property(env, item, "class", string(env, name));
    property(env, item, "x", number(env, origin.x)); property(env, item, "y", number(env, origin.y));
    property(env, item, "thread", number(env, GetWindowThreadProcessId(child, nullptr)));
    property(env, item, "visible", number(env, IsWindowVisible(child)));
    napi_set_element(env, children, index++, item);
  }
  napi_value adapters; napi_create_array(env, &adapters);
  Microsoft::WRL::ComPtr<IDXGIFactory1> factory;
  if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) for (UINT i = 0;; ++i) {
    Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
    if (factory->EnumAdapters1(i, &adapter) != S_OK) break;
    DXGI_ADAPTER_DESC1 description{};
    if (FAILED(adapter->GetDesc1(&description))) break;
    char luid[32]; std::snprintf(luid, sizeof(luid), "%x:%x", static_cast<unsigned>(description.AdapterLuid.HighPart), description.AdapterLuid.LowPart);
    napi_value entry, name; napi_create_object(env, &entry);
    napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(description.Description), NAPI_AUTO_LENGTH, &name);
    property(env, entry, "name", name); property(env, entry, "luid", string(env, luid));
    property(env, entry, "flags", number(env, description.Flags)); napi_set_element(env, adapters, i, entry);
  }
  property(env, result, "adapters", adapters);
  property(env, result, "children", children); property(env, result, "thread", number(env, GetWindowThreadProcessId(parent, nullptr)));
  return result;
}
static napi_value pixel(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t count = 3; int32_t x = 0, y = 0; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto parent = hwnd_arg(env, args[0]); napi_get_value_int32(env, args[1], &x); napi_get_value_int32(env, args[2], &y);
  POINT point{x, y}; ClientToScreen(parent, &point); auto dc = GetDC(nullptr); const auto color = GetPixel(dc, point.x, point.y); ReleaseDC(nullptr, dc);
  return number(env, color);
}
static napi_value window_identity(napi_env env, HWND window) {
  napi_value result; napi_create_object(env, &result);
  char name[256]{}; DWORD pid = 0; GetClassNameA(window, name, sizeof(name));
  property(env, result, "class", string(env, name));
  property(env, result, "thread", number(env, GetWindowThreadProcessId(window, &pid)));
  property(env, result, "pid", number(env, pid));
  property(env, result, "handle", number(env, reinterpret_cast<uintptr_t>(window)));
  return result;
}
static std::string object_name(HANDLE object) {
  char name[256]{}; DWORD needed = 0;
  return GetUserObjectInformationA(object, UOI_NAME, name, sizeof(name), &needed) ? name : "unavailable";
}
static napi_value desktop(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto parent = hwnd_arg(env, args[0]); napi_value result, samples; napi_create_object(env, &result); napi_create_array(env, &samples);
  property(env, result, "foreground", window_identity(env, GetForegroundWindow()));
  property(env, result, "parent", window_identity(env, parent));
  property(env, result, "threadDesktop", string(env, object_name(GetThreadDesktop(GetCurrentThreadId()))));
  const auto input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  property(env, result, "inputDesktop", string(env, input ? object_name(input) : "unavailable"));
  if (input) CloseDesktop(input);
  USEROBJECTFLAGS station{}; DWORD needed = 0;
  GetUserObjectInformationA(GetProcessWindowStation(), UOI_FLAGS, &station, sizeof(station), &needed);
  property(env, result, "stationVisible", number(env, !!(station.dwFlags & WSF_VISIBLE)));
  POINT points[]{{96, 96}, {300, 96}, {8, 8}};
  for (unsigned index = 0; index < 3; ++index) {
    auto point = points[index]; ClientToScreen(parent, &point);
    auto window = WindowFromPoint(point); auto sample = window_identity(env, window);
    property(env, sample, "x", number(env, point.x)); property(env, sample, "y", number(env, point.y));
    property(env, sample, "root", window_identity(env, GetAncestor(window, GA_ROOT)));
    napi_set_element(env, samples, index, sample);
  }
  property(env, result, "samples", samples);
  RECT client{}; POINT origin{};
  GetClientRect(parent, &client); ClientToScreen(parent, &origin);
  const auto left = origin.x, top = origin.y, width = client.right, height = client.bottom;
  if (width <= 0 || height <= 0 || static_cast<uint64_t>(width) * height > 67108864) return fail(env, "Invalid diagnostic desktop size");
  BITMAPINFO bitmap{}; bitmap.bmiHeader.biSize = sizeof(BITMAPINFOHEADER); bitmap.bmiHeader.biWidth = width;
  bitmap.bmiHeader.biHeight = -height; bitmap.bmiHeader.biPlanes = 1; bitmap.bmiHeader.biBitCount = 32;
  auto screen = GetDC(nullptr); auto memory = CreateCompatibleDC(screen); void* pixels = nullptr;
  auto image = CreateDIBSection(screen, &bitmap, DIB_RGB_COLORS, &pixels, nullptr, 0);
  auto previous = image ? SelectObject(memory, image) : nullptr;
  const auto copied = image && BitBlt(memory, 0, 0, width, height, screen, left, top, SRCCOPY | CAPTUREBLT);
  napi_value bytes;
  if (copied) {
    const auto size = static_cast<size_t>(width) * height * 4;
    auto data = static_cast<uint8_t*>(pixels);
    for (size_t offset = 3; offset < size; offset += 4) data[offset] = 255;
    napi_create_buffer_copy(env, size, pixels, nullptr, &bytes);
  }
  if (previous) SelectObject(memory, previous);
  if (image) DeleteObject(image);
  if (memory) DeleteDC(memory);
  if (screen) ReleaseDC(nullptr, screen);
  if (!copied) return fail(env, "Cannot capture diagnostic desktop");
  property(env, result, "pixels", bytes); property(env, result, "width", number(env, width)); property(env, result, "height", number(env, height));
  property(env, result, "left", number(env, left)); property(env, result, "top", number(env, top));
  return result;
}
static napi_value input(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4; int32_t x = 0, y = 0, wheel = 0; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  auto parent = hwnd_arg(env, args[0]); napi_get_value_int32(env, args[1], &x); napi_get_value_int32(env, args[2], &y); napi_get_value_int32(env, args[3], &wheel);
  POINT point{x, y}; ClientToScreen(parent, &point); SetForegroundWindow(parent); SetCursorPos(point.x, point.y);
  INPUT events[2]{}; events[0].type = events[1].type = INPUT_MOUSE;
  if (wheel) { events[0].mi.dwFlags = MOUSEEVENTF_WHEEL; events[0].mi.mouseData = static_cast<DWORD>(wheel); }
  else { events[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN; events[1].mi.dwFlags = MOUSEEVENTF_LEFTUP; }
  return number(env, SendInput(wheel ? 1 : 2, events, sizeof(INPUT)));
}
NAPI_MODULE_INIT() {
  initialize(env, exports); gate = CreateEventW(nullptr, TRUE, TRUE, nullptr); occlusion_gate = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  napi_add_env_cleanup_hook(env, [](void*) { CloseHandle(gate); CloseHandle(occlusion_gate); }, nullptr);
  const napi_property_descriptor methods[] = {
    {"control", nullptr, control, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stats", nullptr, stats, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"sourceState", nullptr, source_state, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"receiverCpu", nullptr, cpu, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"selectAdapter", nullptr, select_adapter, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"inspect", nullptr, inspect, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"pixel", nullptr, pixel, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"desktop", nullptr, desktop, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"input", nullptr, input, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods); return exports;
}
