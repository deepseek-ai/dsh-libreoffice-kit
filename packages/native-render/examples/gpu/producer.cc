// Windows hardware acceptance producer: GPU clears, resize, alpha and input echoes.
#define NOMINMAX
#include "dsh_render.h"
#include <d3d11_1.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>
using Microsoft::WRL::ComPtr;

static std::string field(const std::string& json, const char* key) {
  const std::string token = std::string("\"") + key + "\":";
  auto start = std::string(key) == "type" ? json.rfind(token) : json.find(token);
  if (start == std::string::npos) return "";
  start += std::string(key).size() + 3;
  if (json[start] == '"') { start++; return json.substr(start, json.find('"', start) - start); }
  return json.substr(start, json.find_first_of(",}", start) - start);
}
static bool paint(ID3D11Device* device, ID3D11Texture2D* texture, int width, int height, uint64_t sequence) {
  ComPtr<ID3D11DeviceContext> base; device->GetImmediateContext(&base);
  ComPtr<ID3D11DeviceContext1> context; if (FAILED(base.As(&context))) return false;
  ComPtr<ID3D11RenderTargetView> view;
  if (FAILED(device->CreateRenderTargetView(texture, nullptr, &view))) return false;
  const float colors[4][4] = {{sequence % 2 ? 0.f : 1.f, sequence % 2 ? 1.f : 0.f, 0, 1}, {0, 0, 1, 1}, {0.25f, 0.125f, 0, 0.5f}, {0, 0, 0, 0}};
  for (int i = 0; i < 4; ++i) {
    D3D11_RECT rect{ i % 2 ? width / 2 : 0, i / 2 ? height / 2 : 0, i % 2 ? width : width / 2, i / 2 ? height : height / 2 };
    context->ClearView(view.Get(), colors[i], &rect, 1);
  }
  return true;
}
int main(int argc, char** argv) {
  if (argc != 3) return 2;
  ComPtr<IDXGIFactory6> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return 3;
  ComPtr<IDXGIAdapter1> adapter;
  if (std::string(argv[2]).rfind("other:", 0) == 0) {
    unsigned high = 0, low = 0; if (std::sscanf(argv[2] + 6, "%x:%x", &high, &low) != 2) return 4;
    for (UINT index = 0;; ++index) {
      ComPtr<IDXGIAdapter1> candidate;
      const auto found = factory->EnumAdapters1(index, &candidate);
      if (found == DXGI_ERROR_NOT_FOUND) break;
      if (FAILED(found)) return 5;
      DXGI_ADAPTER_DESC1 description{};
      if (FAILED(candidate->GetDesc1(&description))) return 5;
      if (description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
      if (static_cast<unsigned>(description.AdapterLuid.HighPart) == high && description.AdapterLuid.LowPart == low) continue;
      adapter = candidate; break;
    }
    if (!adapter) return 6;
  } else if (std::string(argv[2]).find(':') != std::string::npos) {
    unsigned high = 0, low = 0; if (std::sscanf(argv[2], "%x:%x", &high, &low) != 2) return 4;
    LUID luid{low, static_cast<LONG>(high)};
    if (FAILED(factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter)))) return 5;
  } else if (FAILED(factory->EnumAdapterByGpuPreference(0, std::string(argv[2]) == "high" ? DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE : DXGI_GPU_PREFERENCE_MINIMUM_POWER, IID_PPV_ARGS(&adapter)))) return 6;
  DXGI_ADAPTER_DESC1 desc{}; adapter->GetDesc1(&desc);
  std::printf("{\"adapter\":\"%x:%x\",\"vendor\":%u}\n", static_cast<unsigned>(desc.AdapterLuid.HighPart), desc.AdapterLuid.LowPart, desc.VendorId); std::fflush(stdout);
  ComPtr<ID3D11Device> device;
  if (FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr))) return 7;
  char error[256]{}; auto client = dsh_render_connect_with_device(argv[1], device.Get(), error, sizeof(error));
  if (!client) { std::fprintf(stderr, "%s\n", error); return 8; }
  uint64_t frame = 0, sequence = 0; int width = 0, height = 0, generation = 0; bool requested = false, visible = false;
  int result = 0;
  while (true) {
    if (requested && visible) {
      auto surface = dsh_render_acquire(client, width, height);
      if (surface) {
        auto mutex = static_cast<IDXGIKeyedMutex*>(dsh_render_surface_keyed_mutex(surface));
        if (!mutex || mutex->AcquireSync(0, 1000) != S_OK) { result = 9; break; }
        const auto painted = paint(device.Get(), static_cast<ID3D11Texture2D*>(dsh_render_surface_native(surface)), width, height, sequence);
        if (mutex->ReleaseSync(0) != S_OK || !painted) { result = 9; break; }
        char metadata[256]; ++frame;
        std::snprintf(metadata, sizeof(metadata), "{\"requestId\":\"frame-%llu\",\"generation\":%d,\"revision\":%llu,\"inputSequence\":%llu}", frame, generation, frame, sequence);
        if (!dsh_render_submit(client, surface, frame, metadata)) { result = 10; break; }
        requested = false;
      }
    }
    dsh_render_event event{};
    if (dsh_render_poll(client, requested && visible ? 1 : 100, &event) < 0) break;
    if (event.kind != 1) continue;
    const std::string json(event.text), type = field(json, "type");
    if (type == "viewport") {
      width = std::stoi(field(json, "width")); height = std::stoi(field(json, "height")); generation = std::stoi(field(json, "version")); visible = field(json, "visible") == "true"; requested = true;
      dsh_render_send(client, ("{\"type\":\"viewport-applied\",\"requestId\":\"" + field(json, "requestId") + "\"}").c_str());
    } else if (type == "input" || type == "cancel-input") {
      sequence = std::stoull(field(json, "sequence")); requested = true;
      dsh_render_send(client, ("{\"type\":\"input-applied\",\"sequence\":" + std::to_string(sequence) + "}").c_str());
    }
  }
  dsh_render_close(client); return result;
}
