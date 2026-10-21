// Real Windows textures with independently controlled writer ownership and hello capability.
#define NOMINMAX
#include <windows.h>
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include "transport.h"
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>
#include <thread>
using Microsoft::WRL::ComPtr;
using namespace dsh_frame_forwarding;

namespace {
constexpr uint32_t width = 1024, height = 1024;
void check(HRESULT value) {
  if (value != S_OK) throw std::runtime_error("Fixture HRESULT=" + std::to_string(value));
}
void send(Channel& channel, const Packet& packet, uintptr_t resource = 0) {
  if (!channel.send(packet, resource)) throw std::runtime_error("Fixture channel send failed");
}
Packet receive(Channel& channel) {
  Received incoming;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
  while (std::chrono::steady_clock::now() < deadline) {
    const auto result = channel.receive(incoming, 100);
    if (result > 0) return incoming.packet;
    if (result < 0) throw std::runtime_error("Fixture channel closed");
  }
  throw std::runtime_error("Fixture channel timed out");
}
void finish(ID3D11Device* device, ID3D11DeviceContext* context) {
  D3D11_QUERY_DESC description{D3D11_QUERY_EVENT, 0};
  ComPtr<ID3D11Query> query; check(device->CreateQuery(&description, &query));
  context->End(query.Get()); context->Flush();
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
  HRESULT result;
  while ((result = context->GetData(query.Get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH)) == S_FALSE) {
    if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Legacy GPU completion timed out");
    std::this_thread::yield();
  }
  check(result);
}
struct SharedHandle {
  HANDLE value = nullptr;
  ~SharedHandle() { if (value) CloseHandle(value); }
};
}

int main(int argc, char** argv) {
  try {
    if (argc != 3) return 2;
    const std::string mode = argv[2];
    const bool keyed = mode == "keyed" || mode == "held";
    const bool advertised = keyed || mode == "forged";
    auto endpoint = parse_endpoint(argv[1]);
    auto channel = connect_channel(endpoint);
    ComPtr<ID3D11Device> device; ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
      D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context));
    Packet greeting; greeting.kind = hello; greeting.max_frames = (advertised ? hello_keyed_mutex : 0) | hello_transferable | hello_producer_local_handles;
    std::strcpy(greeting.token, endpoint.token.c_str());
    std::strcpy(greeting.text, device_adapter(device.Get()).c_str());
    send(*channel, greeting);
    const auto accepted = receive(*channel);
    if (accepted.kind != ready || !parse_connection(accepted.token)) throw std::runtime_error("Fixture handshake rejected");
    channel->bind_connection(parse_connection(accepted.token));
    Packet budget; budget.kind = message;
    std::snprintf(budget.text, sizeof(budget.text), "{\"sourceBudget\":%llu}",
      static_cast<unsigned long long>(accepted.max_bytes));
    send(*channel, budget);
    Packet allocation; allocation.kind = allocate; allocation.allocation_id = 1;
    allocation.max_bytes = static_cast<uint64_t>(width) * height * 4;
    send(*channel, allocation);
    if (receive(*channel).kind != allocated) throw std::runtime_error("Fixture allocation rejected");
    D3D11_TEXTURE2D_DESC description{};
    description.Width = width; description.Height = height; description.MipLevels = 1; description.ArraySize = 1;
    description.Format = DXGI_FORMAT_B8G8R8A8_UNORM; description.SampleDesc.Count = 1;
    description.Usage = D3D11_USAGE_DEFAULT;
    description.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    description.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE |
      (keyed ? D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX : D3D11_RESOURCE_MISC_SHARED);
    ComPtr<ID3D11Texture2D> texture; check(device->CreateTexture2D(&description, nullptr, &texture));
    ComPtr<IDXGIResource1> resource; check(texture.As(&resource));
    SharedHandle handle;
    check(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &handle.value));
    ComPtr<IDXGIKeyedMutex> mutex;
    if (keyed) check(texture.As(&mutex));
    ComPtr<ID3D11RenderTargetView> target; check(device->CreateRenderTargetView(texture.Get(), nullptr, &target));
    for (uint64_t id = 151; id <= 152; ++id) {
      if (keyed) check(mutex->AcquireSync(0, 10000));
      for (unsigned draw = 0; draw < 512; ++draw) {
        const float intermediate[]{draw % 2 ? 1.f : 0.f, 0.f, 1.f, 1.f};
        context->ClearRenderTargetView(target.Get(), intermediate);
      }
      const float first[]{0.8f, 0.4f, 0.2f, 1.f}, second[]{0.4f, 0.2f, 0.8f, 1.f};
      context->ClearRenderTargetView(target.Get(), id == 151 ? first : second);
      if (keyed && mode != "held") check(mutex->ReleaseSync(0));
      context->Flush();
      if (!keyed) finish(device.Get(), context.Get());
      Packet frame_packet; frame_packet.kind = frame; frame_packet.frame_id = id; frame_packet.allocation_id = 1;
      frame_packet.width = width; frame_packet.height = height; frame_packet.stride = width * 4;
      std::strcpy(frame_packet.text, "{}");
      send(*channel, frame_packet, reinterpret_cast<uintptr_t>(handle.value));
      if (mode == "held" || mode == "forged") {
        // stdin keeps the violating writer alive until the test observes receiver failure.
        std::getchar();
        if (keyed) check(mutex->ReleaseSync(0));
        return 0;
      }
      auto released = receive(*channel);
      if (released.kind != release || released.frame_id != id) throw std::runtime_error("Fixture release mismatch");
    }
    Packet ending; ending.kind = goodbye; send(*channel, ending);
    return 0;
  } catch (const std::exception& error) {
    std::fprintf(stderr, "%s\n", error.what()); return 1;
  }
}
