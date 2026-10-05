// Direct2D implements the engine ABI while the SDK owns all transport resources.
#include "engine.h"
#include "scene.h"
#include <dxgi1_6.h>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <stdexcept>
#include <string>
using Microsoft::WRL::ComPtr;

struct Engine {
  ComPtr<ID3D11Device> device;
  Direct2DScene scene;
  double speed = 1;
  bool cube = false;
};
static void diagnostic(char* error, size_t size, const char* text) { if (size) std::snprintf(error, size, "%s", text); }
static void* create(void* configuration, char* error, size_t size) {
  try {
    auto engine = std::make_unique<Engine>();
    const std::string preference(static_cast<const char*>(configuration));
    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) throw std::runtime_error("Cannot create DXGI factory");
    ComPtr<IDXGIAdapter1> adapter;
    if (preference.find(':') != std::string::npos) {
      unsigned high = 0, low = 0; char trailing;
      if (std::sscanf(preference.c_str(), "%x:%x%c", &high, &low, &trailing) != 2) throw std::runtime_error("Invalid adapter LUID");
      LUID luid{low, static_cast<LONG>(high)};
      if (FAILED(factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter)))) throw std::runtime_error("Adapter LUID is unavailable");
    } else {
      if (preference != "high" && preference != "low") throw std::runtime_error("Adapter preference must be high, low, or a LUID");
      if (FAILED(factory->EnumAdapterByGpuPreference(0, preference == "high" ? DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE : DXGI_GPU_PREFERENCE_MINIMUM_POWER, IID_PPV_ARGS(&adapter)))) throw std::runtime_error("Preferred adapter is unavailable");
    }
    if (FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &engine->device, nullptr, nullptr))) throw std::runtime_error("Cannot create Direct3D device");
    std::string failure;
    if (!engine->scene.initialize(engine->device.Get(), failure)) throw std::runtime_error(failure);
    return engine.release();
  } catch (const std::exception& failure) { diagnostic(error, size, failure.what()); return nullptr; }
  catch (...) { diagnostic(error, size, "Direct2D initialization failed"); return nullptr; }
}
static void destroy(void* value) { delete static_cast<Engine*>(value); }
static void* create_cube(void* configuration, char* error, size_t size) {
  auto value = static_cast<Engine*>(create(configuration, error, size));
  if (value) value->cube = true;
  return value;
}
static void* device(void* value) { return static_cast<Engine*>(value)->device.Get(); }
static int update(void* value, const char* json, char* error, size_t size) {
  // The example accepts one explicit state field; input identity is supplied by the SDK.
  double speed = 0; int consumed = 0;
  if (std::sscanf(json, "{\"speed\":%lf}%n", &speed, &consumed) != 1 || consumed == 0 || json[consumed] != '\0' || !std::isfinite(speed) || speed < 0 || speed > 4) {
    diagnostic(error, size, "Direct2D state must contain speed between 0 and 4"); return 0;
  }
  static_cast<Engine*>(value)->speed = speed; return 1;
}
static int render(void* value, const dsh_render_target* target, char* error, size_t size) {
  try {
    auto& engine = *static_cast<Engine*>(value);
    std::string failure;
    if (!engine.scene.render(static_cast<ID3D11Texture2D*>(target->texture), target->width, target->height,
        static_cast<uint64_t>(target->frame_id * engine.speed), target->input_sequence, *target, failure, engine.cube)) {
      diagnostic(error, size, failure.c_str()); return 0;
    }
    return 1;
  } catch (const std::exception& failure) { diagnostic(error, size, failure.what()); return 0; }
  catch (...) { diagnostic(error, size, "Direct2D drawing failed"); return 0; }
}
dsh_render_engine_v1 dsh_direct2d_factory(const char* preference, bool cube) {
  return {1, sizeof(dsh_render_engine_v1), const_cast<char*>(preference), cube ? create_cube : create, destroy, device, update, render};
}
