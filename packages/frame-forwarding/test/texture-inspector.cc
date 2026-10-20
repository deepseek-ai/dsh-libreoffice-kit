// Test-only adapter discovery and BGRA readback of a held receiver texture.
#define NOMINMAX
#include <windows.h>
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <cstdio>
#include <cstdint>
#include <cstdlib>
#include <fcntl.h>
#include <io.h>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
#include <cstring>
#ifdef DSH_TEXTURE_OBSERVER_NODE
#include <node_api.h>
#endif
using Microsoft::WRL::ComPtr;
void check(HRESULT result) {
  if (FAILED(result)) throw std::runtime_error("Texture inspection HRESULT=" + std::to_string(result));
}
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value) CloseHandle(value); }
};

struct Pixels {
  UINT width, height;
  std::vector<uint8_t> bytes;
};

Pixels readTexture(HANDLE shared) {
  ComPtr<IDXGIFactory2> factory; LUID luid{};
  check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)));
  check(factory->GetSharedResourceAdapterLuid(shared, &luid));
  ComPtr<IDXGIAdapter1> selected;
  for (UINT index = 0;; ++index) {
    ComPtr<IDXGIAdapter1> candidate;
    check(factory->EnumAdapters1(index, &candidate));
    DXGI_ADAPTER_DESC1 description{}; check(candidate->GetDesc1(&description));
    if (description.AdapterLuid.HighPart == luid.HighPart && description.AdapterLuid.LowPart == luid.LowPart) {
      selected = candidate; break;
    }
  }
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;
  check(D3D11CreateDevice(selected.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context));
  ComPtr<ID3D11Device1> device1; check(device.As(&device1));
  ComPtr<ID3D11Texture2D> texture, staging;
  check(device1->OpenSharedResource1(shared, IID_PPV_ARGS(&texture)));
  ComPtr<IDXGIKeyedMutex> mutex; check(texture.As(&mutex));
  if (mutex->AcquireSync(0, 10000) != S_OK) throw std::runtime_error("Test texture mutex did not become available");
  Pixels result{};
  try {
    D3D11_TEXTURE2D_DESC description{}; texture->GetDesc(&description);
    if (!description.Width || !description.Height || description.Width > 8192 || description.Height > 8192 ||
        description.Format != DXGI_FORMAT_B8G8R8A8_UNORM)
      throw std::runtime_error("Unsupported test texture format or dimensions");
    result = {description.Width, description.Height, std::vector<uint8_t>(static_cast<size_t>(description.Width) * description.Height * 4)};
    description.Usage = D3D11_USAGE_STAGING; description.BindFlags = 0;
    description.MiscFlags = 0; description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check(device->CreateTexture2D(&description, nullptr, &staging));
    context->CopyResource(staging.Get(), texture.Get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped));
    for (UINT row = 0; row < result.height; ++row)
      std::memcpy(result.bytes.data() + static_cast<size_t>(row) * result.width * 4,
        static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch,
        static_cast<size_t>(result.width) * 4);
    context->Unmap(staging.Get(), 0);
  } catch (...) { mutex->ReleaseSync(0); throw; }
  check(mutex->ReleaseSync(0));
  return result;
}

#ifdef DSH_TEXTURE_OBSERVER_NODE
static napi_value inspect(napi_env env, napi_callback_info info) {
  try {
    napi_value args[3]; size_t argc = 3, length = 0; void* data = nullptr;
    uint32_t width = 0, height = 0;
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3 ||
        napi_get_buffer_info(env, args[0], &data, &length) != napi_ok || length != sizeof(HANDLE) ||
        napi_get_value_uint32(env, args[1], &width) != napi_ok ||
        napi_get_value_uint32(env, args[2], &height) != napi_ok)
      throw std::runtime_error("Expected a retained texture handle and dimensions");
    HANDLE handle = nullptr; std::memcpy(&handle, data, sizeof(handle));
    auto pixels = readTexture(handle);
    if (pixels.width != width || pixels.height != height) throw std::runtime_error("Shared texture dimensions differ");
    napi_value result;
    if (napi_create_buffer_copy(env, pixels.bytes.size(), pixels.bytes.data(), nullptr, &result) != napi_ok)
      throw std::runtime_error("Cannot allocate texture readback buffer");
    return result;
  } catch (const std::exception& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
static napi_value initialize(napi_env env, napi_value exports) {
  napi_value function;
  if (napi_create_function(env, "inspect", NAPI_AUTO_LENGTH, inspect, nullptr, &function) != napi_ok ||
      napi_set_named_property(env, exports, "inspect", function) != napi_ok) {
    napi_throw_error(env, nullptr, "Cannot initialize texture observer"); return nullptr;
  }
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
#else
int main(int argc, char** argv) {
  try {
    Handle source_process, shared;
    if (argc == 4) {
      source_process.value = OpenProcess(PROCESS_DUP_HANDLE, FALSE, std::strtoul(argv[2], nullptr, 10));
      if (!source_process.value || !DuplicateHandle(source_process.value,
          reinterpret_cast<HANDLE>(std::strtoull(argv[3], nullptr, 10)), GetCurrentProcess(),
          &shared.value, 0, FALSE, DUPLICATE_SAME_ACCESS)) throw std::runtime_error("Cannot borrow test texture handle");
      const auto pixels = readTexture(shared.value);
      _setmode(_fileno(stdout), _O_BINARY);
      if (std::fwrite(pixels.bytes.data(), 1, pixels.bytes.size(), stdout) != pixels.bytes.size())
        throw std::runtime_error("Cannot write inspected pixels");
      return 0;
    } else if (argc != 2) return 2;
    if (std::strcmp(argv[1], "adapters") == 0) {
      // Every hardware adapter, one per line.
      ComPtr<IDXGIFactory1> factory; ComPtr<IDXGIAdapter1> candidate;
      check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)));
      for (UINT index = 0; factory->EnumAdapters1(index, &candidate) != DXGI_ERROR_NOT_FOUND; ++index) {
        DXGI_ADAPTER_DESC1 description{}; check(candidate->GetDesc1(&description));
        if (description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
        std::cout << std::hex << static_cast<uint32_t>(description.AdapterLuid.HighPart) << ':' << description.AdapterLuid.LowPart << '\n';
      }
      return 0;
    }
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE,
      nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context));
    ComPtr<IDXGIDevice> dxgi; ComPtr<IDXGIAdapter> adapter; DXGI_ADAPTER_DESC description{};
    check(device.As(&dxgi)); check(dxgi->GetAdapter(&adapter)); check(adapter->GetDesc(&description));
    std::cout << std::hex << static_cast<uint32_t>(description.AdapterLuid.HighPart) << ':' << description.AdapterLuid.LowPart;
    return 0;
  } catch (const std::exception& error) { std::fprintf(stderr, "%s\n", error.what()); return 1; }
}
#endif
