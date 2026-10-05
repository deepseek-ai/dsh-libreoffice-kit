// The exported object carries native callbacks; no texture pointers enter JavaScript.
#include "dsh_render_node.h"
#include "engine.h"
#include <string>
#include <cstdio>
#ifdef DSH_D2D_DIAGNOSTIC
#include "scene.h"
#include <Windows.h>
#include <psapi.h>
#include <dwmapi.h>
#include <dxgi1_6.h>
#endif
struct Factory { std::string preference; dsh_render_engine_v1 descriptor; };
static void finalize(napi_env, void*, void* hint) { delete static_cast<Factory*>(hint); }
static napi_value create_engine(napi_env env, napi_callback_info info) {
  size_t count = 2; napi_value arguments[2];
  if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count < 1) { napi_throw_type_error(env, nullptr, "Expected an adapter preference"); return nullptr; }
  const auto argument = arguments[0];
  char scene[16] = "vectors"; size_t scene_length = 0;
  if (count == 2 && (napi_get_value_string_utf8(env, arguments[1], scene, sizeof(scene), &scene_length) != napi_ok || (std::string(scene) != "vectors" && std::string(scene) != "cube"))) { napi_throw_type_error(env, nullptr, "Expected vectors or cube scene"); return nullptr; }
  size_t length = 0;
  if (napi_get_value_string_utf8(env, argument, nullptr, 0, &length) != napi_ok || length == 0 || length > 64) { napi_throw_type_error(env, nullptr, "Invalid adapter preference"); return nullptr; }
  auto holder = new Factory();
  holder->preference.resize(length + 1);
  if (napi_get_value_string_utf8(env, argument, holder->preference.data(), length + 1, &length) != napi_ok) { delete holder; napi_throw_type_error(env, nullptr, "Invalid adapter preference"); return nullptr; }
  holder->preference.resize(length);
  holder->descriptor = dsh_direct2d_factory(holder->preference.c_str(), std::string(scene) == "cube");
  napi_value result;
  if (dsh_render_export_engine(env, &holder->descriptor, finalize, holder, &result) != napi_ok) { delete holder; napi_throw_error(env, nullptr, "Cannot export Direct2D engine"); return nullptr; }
  return result;
}
#ifdef DSH_D2D_DIAGNOSTIC
static napi_value adapters(napi_env env, napi_callback_info) {
  Microsoft::WRL::ComPtr<IDXGIFactory1> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) { napi_throw_error(env, nullptr, "Adapter enumeration failed"); return nullptr; }
  std::string json = "[";
  for (UINT index = 0;; ++index) {
    Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
    const HRESULT status = factory->EnumAdapters1(index, &adapter);
    if (status == DXGI_ERROR_NOT_FOUND) break;
    DXGI_ADAPTER_DESC1 description{};
    if (FAILED(status) || FAILED(adapter->GetDesc1(&description))) { napi_throw_error(env, nullptr, "Adapter description failed"); return nullptr; }
    if (description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
    char item[256];
    std::snprintf(item, sizeof(item), "%s{\"id\":\"%x:%x\",\"vendorId\":%u,\"deviceId\":%u}", json.size() > 1 ? "," : "", static_cast<unsigned>(description.AdapterLuid.HighPart), description.AdapterLuid.LowPart, description.VendorId, description.DeviceId);
    json += item;
  }
  json += "]";
  napi_value result; napi_create_string_utf8(env, json.c_str(), json.size(), &result); return result;
}
static napi_value display_timing(napi_env env, napi_callback_info) {
  DWM_TIMING_INFO timing{}; timing.cbSize = sizeof(timing);
  const HRESULT status = DwmGetCompositionTimingInfo(nullptr, &timing);
  LARGE_INTEGER frequency{}; QueryPerformanceFrequency(&frequency);
  char json[512];
  std::snprintf(json, sizeof(json), "{\"status\":%ld,\"refreshNumerator\":%u,\"refreshDenominator\":%u,\"composeNumerator\":%u,\"composeDenominator\":%u,\"qpcRefreshPeriodMs\":%.8f,\"qpcVBlank\":%llu}", static_cast<long>(status), timing.rateRefresh.uiNumerator, timing.rateRefresh.uiDenominator, timing.rateCompose.uiNumerator, timing.rateCompose.uiDenominator, static_cast<double>(timing.qpcRefreshPeriod) * 1000.0 / frequency.QuadPart, static_cast<unsigned long long>(timing.qpcVBlank));
  napi_value result; napi_create_string_utf8(env, json, NAPI_AUTO_LENGTH, &result); return result;
}
static napi_value process_memory(napi_env env, napi_callback_info) {
  PROCESS_MEMORY_COUNTERS counters{};
  if (!GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof(counters))) { napi_throw_error(env, nullptr, "Process memory query failed"); return nullptr; }
  napi_value result, current, peak; napi_create_object(env, &result);
  napi_create_double(env, static_cast<double>(counters.WorkingSetSize), &current);
  napi_create_double(env, static_cast<double>(counters.PeakWorkingSetSize), &peak);
  napi_set_named_property(env, result, "rssBytes", current); napi_set_named_property(env, result, "peakRssBytes", peak);
  const auto timings = dsh_direct2d_timings_json();
  napi_value stages; napi_create_string_utf8(env, timings.c_str(), timings.size(), &stages); napi_set_named_property(env, result, "stages", stages);
  return result;
}
#endif
static napi_value initialize(napi_env env, napi_value exports) {
  napi_value function;
  if (napi_create_function(env, "createEngine", NAPI_AUTO_LENGTH, create_engine, nullptr, &function) != napi_ok || napi_set_named_property(env, exports, "createEngine", function) != napi_ok) return nullptr;
#ifdef DSH_D2D_DIAGNOSTIC
  if (napi_create_function(env, "getProcessMemory", NAPI_AUTO_LENGTH, process_memory, nullptr, &function) != napi_ok || napi_set_named_property(env, exports, "getProcessMemory", function) != napi_ok) return nullptr;
  if (napi_create_function(env, "getDisplayTiming", NAPI_AUTO_LENGTH, display_timing, nullptr, &function) != napi_ok || napi_set_named_property(env, exports, "getDisplayTiming", function) != napi_ok) return nullptr;
  if (napi_create_function(env, "getAdapters", NAPI_AUTO_LENGTH, adapters, nullptr, &function) != napi_ok || napi_set_named_property(env, exports, "getAdapters", function) != napi_ok) return nullptr;
#endif
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
