// Exercise real NT-handle identity, keyed ownership, and retirement of cached relay imports.
#include "../src/transport.cc"
#include <cstdio>
#include <stdexcept>
#include <thread>
using namespace dsh_frame_forwarding;
using Microsoft::WRL::ComPtr;
static void require(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
static void check(HRESULT value) { require(value == S_OK, "GPU operation failed"); }
struct Texture {
  ComPtr<ID3D11Texture2D> image;
  ComPtr<IDXGIKeyedMutex> mutex;
  HANDLE handle = nullptr;
  ~Texture() { if (handle) CloseHandle(handle); }
};
int main() {
  try {
    ComPtr<ID3D11Device> device; ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
      nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context));
    auto make = [&](Texture& value, unsigned char color) {
      D3D11_TEXTURE2D_DESC desc{}; desc.Width = 64; desc.Height = 64; desc.MipLevels = 1; desc.ArraySize = 1;
      desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM; desc.SampleDesc.Count = 1;
      desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
      desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
      check(device->CreateTexture2D(&desc, nullptr, &value.image)); check(value.image.As(&value.mutex));
      ComPtr<IDXGIResource1> shared; check(value.image.As(&shared));
      check(shared->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &value.handle));
      std::vector<unsigned char> pixels(64 * 64 * 4, color);
      check(value.mutex->AcquireSync(0, 1000)); context->UpdateSubresource(value.image.Get(), 0, nullptr, pixels.data(), 256, 0);
      check(value.mutex->ReleaseSync(0)); context->Flush();
    };
    Texture first, second; make(first, 17); make(second, 93);
    std::shared_ptr<RelaySource> imported;
    std::shared_ptr<RelayReadback> slot; std::string diagnostic, adapter; bool keyed = false;
    auto begin = [&](HANDLE handle, uint32_t width = 64, uint32_t stride = 256) {
      return relay_readback_begin(reinterpret_cast<uintptr_t>(handle), width, 64, stride, slot, imported, diagnostic, adapter, &keyed,
        std::chrono::steady_clock::now() + std::chrono::milliseconds(100));
    };
    auto finish = [&](unsigned char color) {
      const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
      int ready;
      while ((ready = relay_readback_ready(slot, false, diagnostic)) == 0) {
        require(std::chrono::steady_clock::now() < deadline, "Copy timed out"); std::this_thread::yield();
      }
      require(ready == 1, "Copy failed");
      int read;
      do {
        read = relay_with_pixels(slot, [&](const uint8_t* pixels, uint32_t stride) {
          for (unsigned y = 0; y < 64; ++y) for (unsigned x = 0; x < 256; ++x)
            if (pixels[y * stride + x] != color) {
              std::fprintf(stderr, "pixel %u/%u expected %u got %u\n", x, y, color, pixels[y * stride + x]);
              return false;
            }
          return true;
        }, diagnostic);
        require(std::chrono::steady_clock::now() < deadline, "Readback map timed out");
        if (read == 0) std::this_thread::yield();
      } while (read == 0);
      require(read == 1, "Pixels differ");
    };
    require(begin(first.handle), "First import failed"); finish(17); require(keyed, "Keyed texture not detected");
    auto original = imported->texture; const auto held = imported->handle;
    Texture duplicate; require(DuplicateHandle(GetCurrentProcess(), first.handle, GetCurrentProcess(), &duplicate.handle,
      0, FALSE, DUPLICATE_SAME_ACCESS) != FALSE, "Duplicate failed");
    require(begin(duplicate.handle), "Duplicated handle rejected"); finish(17);
    require(imported->texture.Get() == original.Get() && imported->handle == held, "Same object reopened");
    require(!begin(first.handle, 63) && !begin(first.handle, 64, 255), "Cached dimensions or stride bypassed validation");
    check(first.mutex->AcquireSync(0, 1000)); require(!begin(first.handle), "Cached import bypassed key ownership");
    check(first.mutex->ReleaseSync(0));
    require(begin(second.handle), "Replacement import failed"); finish(93);
    require(imported->texture.Get() != original.Get(), "Different NT object reused stale content");
    auto second_import = imported;
    imported.reset(); require(begin(first.handle), "New allocation import failed"); finish(17);
    auto first_import = imported;
    const auto first_texture = first_import->texture.Get(), second_texture = second_import->texture.Get();
    for (int index = 0; index < 8; ++index) {
      imported = index % 2 ? first_import : second_import;
      require(begin(index % 2 ? first.handle : second.handle), "Rotating allocation failed");
      finish(index % 2 ? 17 : 93);
      require(imported->texture.Get() == (index % 2 ? first_texture : second_texture), "Rotating allocation reopened");
    }
    slot.reset(); imported = second_import;
    require(begin(second.handle), "New staging slot failed"); finish(93);
    require(imported->texture.Get() == second_texture, "New staging slot reopened allocation");
    require(begin(second.handle), "Retirement copy failed");
    const auto retired_handle = imported->handle;
    second_import.reset(); imported.reset(); imported.reset();
    DWORD flags; require(!GetHandleInformation(retired_handle, &flags), "Retirement retained handle");
    finish(93);
    require(begin(first.handle), "Import after retirement failed"); finish(17);
    slot.reset(); imported.reset(); first_import.reset(); clear_validation_device();
    std::puts("same-object reuse; rotating allocations and staging; changed-object pixels; dimensions; stride; keyed timeout; retirement: passed");
    return 0;
  } catch (const std::exception& error) { std::fprintf(stderr, "%s\n", error.what()); return 1; }
}
