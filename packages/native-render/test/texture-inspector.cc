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
using Microsoft::WRL::ComPtr;
void check(HRESULT result) {
  if (FAILED(result)) throw std::runtime_error("Texture inspection HRESULT=" + std::to_string(result));
}
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value) CloseHandle(value); }
};
int main(int argc, char** argv) {
  try {
    ComPtr<IDXGIAdapter1> selected;
    Handle source_process, shared;
    if (argc == 4) {
      source_process.value = OpenProcess(PROCESS_DUP_HANDLE, FALSE, std::strtoul(argv[2], nullptr, 10));
      if (!source_process.value || !DuplicateHandle(source_process.value,
          reinterpret_cast<HANDLE>(std::strtoull(argv[3], nullptr, 10)), GetCurrentProcess(),
          &shared.value, 0, FALSE, DUPLICATE_SAME_ACCESS)) throw std::runtime_error("Cannot borrow test texture handle");
      ComPtr<IDXGIFactory2> factory; LUID luid{};
      check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)));
      check(factory->GetSharedResourceAdapterLuid(shared.value, &luid));
      for (UINT index = 0;; ++index) {
        ComPtr<IDXGIAdapter1> candidate;
        check(factory->EnumAdapters1(index, &candidate));
        DXGI_ADAPTER_DESC1 description{}; check(candidate->GetDesc1(&description));
        if (description.AdapterLuid.HighPart == luid.HighPart && description.AdapterLuid.LowPart == luid.LowPart) {
          selected = candidate; break;
        }
      }
    } else if (argc != 2) return 2;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(selected.Get(), selected ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
      nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context));
    if (!shared.value) {
      ComPtr<IDXGIDevice> dxgi; ComPtr<IDXGIAdapter> adapter; DXGI_ADAPTER_DESC description{};
      check(device.As(&dxgi)); check(dxgi->GetAdapter(&adapter)); check(adapter->GetDesc(&description));
      std::cout << std::hex << static_cast<uint32_t>(description.AdapterLuid.HighPart) << ':' << description.AdapterLuid.LowPart;
      return 0;
    }
    ComPtr<ID3D11Device1> device1; check(device.As(&device1));
    ComPtr<ID3D11Texture2D> texture, staging;
    check(device1->OpenSharedResource1(shared.value, IID_PPV_ARGS(&texture)));
    ComPtr<IDXGIKeyedMutex> mutex; check(texture.As(&mutex));
    if (mutex->AcquireSync(0, 10000) != S_OK) throw std::runtime_error("Test texture mutex did not become available");
    D3D11_TEXTURE2D_DESC description{}; texture->GetDesc(&description);
    description.Usage = D3D11_USAGE_STAGING; description.BindFlags = 0;
    description.MiscFlags = 0; description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check(device->CreateTexture2D(&description, nullptr, &staging));
    context->CopyResource(staging.Get(), texture.Get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped));
    _setmode(_fileno(stdout), _O_BINARY);
    for (UINT row = 0; row < description.Height; ++row)
      if (std::fwrite(static_cast<const char*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch,
          4, description.Width, stdout) != description.Width) throw std::runtime_error("Cannot write inspected pixels");
    context->Unmap(staging.Get(), 0);
    check(mutex->ReleaseSync(0));
    return 0;
  } catch (const std::exception& error) { std::fprintf(stderr, "%s\n", error.what()); return 1; }
}
