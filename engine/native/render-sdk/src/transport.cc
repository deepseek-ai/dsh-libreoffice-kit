#include "transport.h"
#include <cstring>
#include <sstream>
#include <stdexcept>
#include <vector>
#if defined(__APPLE__)
#include <CoreFoundation/CoreFoundation.h>
#include <IOSurface/IOSurface.h>
#include <bsm/libbsm.h>
#include <mach/mach.h>
#include <mach/notify.h>
#include <servers/bootstrap.h>
#include <unistd.h>
#else
#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <d3d11_1.h>
#include <wrl/client.h>
#endif
namespace dsh_render {
Endpoint parse_endpoint(const std::string& value) {
  auto a = value.find('|'), b = value.find('|', a + 1), c = value.find('|', b + 1);
  if (a == std::string::npos || b == std::string::npos || c == std::string::npos || value.substr(0, a) != "1")
    throw std::runtime_error("Unsupported native render endpoint");
  auto pid_text = value.substr(a + 1, b - a - 1);
  size_t used = 0;
  auto pid = std::stoul(pid_text, &used);
  Endpoint result{static_cast<uint32_t>(pid), value.substr(b + 1, c - b - 1), value.substr(c + 1)};
  if (used != pid_text.size() || !pid || pid > UINT32_MAX || result.token.size() != 64 || result.name.empty() || result.name.size() > 200)
    throw std::runtime_error("Invalid native render endpoint");
  return result;
}
#if defined(__APPLE__)
struct MachMessage {
  mach_msg_header_t header;
  mach_msg_body_t body;
  mach_msg_port_descriptor_t port;
  Packet packet;
  mach_msg_audit_trailer_t trailer;
};
class MachChannel final : public Channel {
  mach_port_t local_ = MACH_PORT_NULL, remote_ = MACH_PORT_NULL;
  Endpoint endpoint_;
  bool server_;
  std::atomic<bool> stopped_{false};
  std::atomic<uint32_t> peer_{0};
  std::mutex writes_;
 public:
  MachChannel(Endpoint endpoint, bool server) : endpoint_(std::move(endpoint)), server_(server) {
    if (mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &local_) != KERN_SUCCESS ||
        mach_port_insert_right(mach_task_self(), local_, local_, MACH_MSG_TYPE_MAKE_SEND) != KERN_SUCCESS)
      { if (local_) mach_port_mod_refs(mach_task_self(), local_, MACH_PORT_RIGHT_RECEIVE, -1); throw std::runtime_error("Cannot allocate native render Mach port"); }
    kern_return_t result;
    if (server_) result = bootstrap_register(bootstrap_port, const_cast<char*>(endpoint_.name.c_str()), local_);
    else result = bootstrap_look_up(bootstrap_port, const_cast<char*>(endpoint_.name.c_str()), &remote_);
    if (result != KERN_SUCCESS) {
      mach_port_deallocate(mach_task_self(), local_);
      mach_port_mod_refs(mach_task_self(), local_, MACH_PORT_RIGHT_RECEIVE, -1);
      throw std::runtime_error("Cannot register or discover native render Mach endpoint");
    }
    if (!server_) watch_peer();
  }
  ~MachChannel() override {
    if (server_) { const auto ignored = bootstrap_register(bootstrap_port, const_cast<char*>(endpoint_.name.c_str()), MACH_PORT_NULL); (void)ignored; }
    if (remote_) mach_port_deallocate(mach_task_self(), remote_);
    if (local_) { mach_port_deallocate(mach_task_self(), local_); mach_port_mod_refs(mach_task_self(), local_, MACH_PORT_RIGHT_RECEIVE, -1); }
  }
  void watch_peer() {
    mach_port_t previous = MACH_PORT_NULL;
    auto result = mach_port_request_notification(mach_task_self(), remote_, MACH_NOTIFY_DEAD_NAME, 0, local_, MACH_MSG_TYPE_MAKE_SEND_ONCE, &previous);
    if (previous) mach_port_deallocate(mach_task_self(), previous);
    if (result != KERN_SUCCESS) stopped_ = true;
  }
  uint32_t peer_pid() const override { return peer_; }
  void interrupt() override { stopped_ = true; }
  bool send(const Packet& packet, uintptr_t resource) override {
    std::lock_guard<std::mutex> lock(writes_);
    if (stopped_ || !remote_) return false;
    MachMessage msg{};
    msg.header.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0) | MACH_MSGH_BITS_COMPLEX;
    msg.header.msgh_size = offsetof(MachMessage, trailer);
    msg.header.msgh_remote_port = remote_;
    msg.header.msgh_id = magic;
    msg.body.msgh_descriptor_count = 1;
    msg.port.type = MACH_MSG_PORT_DESCRIPTOR;
    msg.port.disposition = MACH_MSG_TYPE_COPY_SEND;
    mach_port_t surface_port = MACH_PORT_NULL;
    if (packet.kind == hello) msg.port.name = local_;
    else if (resource) msg.port.name = surface_port = IOSurfaceCreateMachPort(reinterpret_cast<IOSurfaceRef>(resource));
    msg.packet = packet;
    auto result = mach_msg(&msg.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, msg.header.msgh_size, 0, MACH_PORT_NULL, 1000, MACH_PORT_NULL);
    if (surface_port) mach_port_deallocate(mach_task_self(), surface_port);
    return result == KERN_SUCCESS;
  }
  int receive(Received& out, uint32_t timeout) override {
    if (stopped_) return -1;
    MachMessage msg{};
    auto result = mach_msg(&msg.header, MACH_RCV_MSG | MACH_RCV_TIMEOUT |
        MACH_RCV_TRAILER_TYPE(MACH_MSG_TRAILER_FORMAT_0) | MACH_RCV_TRAILER_ELEMENTS(MACH_RCV_TRAILER_AUDIT),
        0, sizeof(msg), local_, timeout, MACH_PORT_NULL);
    if (result == MACH_RCV_TIMED_OUT) return stopped_ ? -1 : 0;
    if (result != KERN_SUCCESS) return -1;
    if (msg.header.msgh_size != offsetof(MachMessage, trailer) || !(msg.header.msgh_bits & MACH_MSGH_BITS_COMPLEX) ||
        msg.body.msgh_descriptor_count != 1 || msg.port.type != MACH_MSG_PORT_DESCRIPTOR) {
      mach_msg_destroy(&msg.header); return -1;
    }
    auto* trailer = reinterpret_cast<mach_msg_audit_trailer_t*>(reinterpret_cast<char*>(&msg) + msg.header.msgh_size);
    if (trailer->msgh_trailer_size < sizeof(mach_msg_audit_trailer_t)) { mach_msg_destroy(&msg.header); return -1; }
    out.pid = static_cast<uint32_t>(audit_token_to_pid(trailer->msgh_audit));
    out.packet = msg.packet;
    if (server_ && out.packet.kind == hello && !remote_ && std::strncmp(out.packet.token, endpoint_.token.c_str(), sizeof(out.packet.token)) == 0) {
      remote_ = msg.port.name; peer_ = out.pid; msg.port.name = MACH_PORT_NULL; watch_peer();
    } else if (out.packet.kind == frame && msg.port.name) {
      out.resource = reinterpret_cast<uintptr_t>(IOSurfaceLookupFromMachPort(msg.port.name));
    }
    if (msg.port.name) mach_port_deallocate(mach_task_self(), msg.port.name);
    if (!server_ && out.pid != endpoint_.pid) { release_resource(out.resource); out.resource = 0; return -1; }
    if (!server_) peer_ = out.pid;
    return 1;
  }
};
std::unique_ptr<Channel> listen_channel(Endpoint& endpoint) { return std::make_unique<MachChannel>(endpoint, true); }
std::unique_ptr<Channel> connect_channel(const Endpoint& endpoint) { return std::make_unique<MachChannel>(endpoint, false); }
uint32_t process_id() { return getpid(); }
void clear_validation_device() {}
void release_resource(uintptr_t resource) { if (resource) CFRelease(reinterpret_cast<IOSurfaceRef>(resource)); }
uint64_t resource_bytes(uintptr_t resource) { return IOSurfaceGetAllocSize(reinterpret_cast<IOSurfaceRef>(resource)); }
bool resource_dimensions(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride, std::string& diagnostic, std::string& adapter) {
  diagnostic = "IOSurface format or dimensions differ"; adapter = "IOSurface";
  auto surface = reinterpret_cast<IOSurfaceRef>(resource);
  return surface && IOSurfaceGetWidth(surface) == width && IOSurfaceGetHeight(surface) == height &&
    IOSurfaceGetBytesPerRow(surface) == stride && IOSurfaceGetBytesPerElement(surface) == 4 && IOSurfaceGetPixelFormat(surface) == 0x42475241;
}
#else
using Microsoft::WRL::ComPtr;
thread_local ID3D11Device1* validation_device = nullptr;
void clear_validation_device() { if (validation_device) { validation_device->Release(); validation_device = nullptr; } }
class PipeChannel final : public Channel {
  HANDLE pipe_ = INVALID_HANDLE_VALUE, stop_ = nullptr;
  bool server_, connected_ = false;
  Endpoint endpoint_;
  std::atomic<uint32_t> peer_{0};
  std::mutex writes_;
  bool wait(OVERLAPPED& operation, DWORD timeout, DWORD& count) {
    HANDLE events[] = {operation.hEvent, stop_};
    auto result = WaitForMultipleObjects(2, events, FALSE, timeout);
    if (result != WAIT_OBJECT_0) {
      CancelIoEx(pipe_, &operation);
      const bool completed = GetOverlappedResult(pipe_, &operation, &count, TRUE) != FALSE;
      // Completion can race the deadline; preserve a successfully received message.
      if (result == WAIT_TIMEOUT && completed) return true;
      SetLastError(result == WAIT_TIMEOUT ? ERROR_OPERATION_ABORTED : ERROR_BROKEN_PIPE);
      return false;
    }
    return GetOverlappedResult(pipe_, &operation, &count, FALSE) != FALSE;
  }
 public:
  PipeChannel(Endpoint endpoint, bool server) : server_(server), endpoint_(std::move(endpoint)) {
    stop_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (server_) {
      HANDLE token = nullptr; DWORD size = 0;
      if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) throw std::runtime_error("Cannot inspect receiver identity");
      GetTokenInformation(token, TokenUser, nullptr, 0, &size);
      std::vector<unsigned char> data(size);
      bool ok = GetTokenInformation(token, TokenUser, data.data(), size, &size) != FALSE;
      CloseHandle(token);
      LPSTR sid = nullptr;
      if (!ok || !ConvertSidToStringSidA(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &sid)) throw std::runtime_error("Cannot encode receiver identity");
      std::string sddl = std::string("D:P(A;;GA;;;") + sid + ")"; LocalFree(sid);
      PSECURITY_DESCRIPTOR descriptor = nullptr;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) throw std::runtime_error("Cannot restrict render pipe");
      SECURITY_ATTRIBUTES security{sizeof(security), descriptor, FALSE};
      pipe_ = CreateNamedPipeA(endpoint_.name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
          PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, sizeof(Packet) * 4, sizeof(Packet) * 4, 0, &security);
      LocalFree(descriptor);
    } else {
      if (!WaitNamedPipeA(endpoint_.name.c_str(), 10000)) throw std::runtime_error("Native render receiver unavailable");
      pipe_ = CreateFileA(endpoint_.name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
      DWORD mode = PIPE_READMODE_MESSAGE; SetNamedPipeHandleState(pipe_, &mode, nullptr, nullptr);
      ULONG pid = 0;
      if (!GetNamedPipeServerProcessId(pipe_, &pid) || pid != endpoint_.pid) {
        CloseHandle(pipe_); pipe_ = INVALID_HANDLE_VALUE; throw std::runtime_error("Native render receiver identity mismatch");
      }
      peer_ = pid; connected_ = true;
    }
    if (pipe_ == INVALID_HANDLE_VALUE) { CloseHandle(stop_); throw std::runtime_error("Cannot open private native render pipe"); }
  }
  ~PipeChannel() override { interrupt(); if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_); if (stop_) CloseHandle(stop_); }
  uint32_t peer_pid() const override { return peer_; }
  void interrupt() override { SetEvent(stop_); CancelIoEx(pipe_, nullptr); }
  bool send(const Packet& source, uintptr_t resource) override {
    std::lock_guard<std::mutex> lock(writes_);
    if (!connected_ || WaitForSingleObject(stop_, 0) == WAIT_OBJECT_0) return false;
    Packet packet = source;
    HANDLE remote_handle = nullptr, target = nullptr;
    if (resource) {
      target = OpenProcess(PROCESS_DUP_HANDLE, FALSE, peer_);
      if (!target || !DuplicateHandle(GetCurrentProcess(), reinterpret_cast<HANDLE>(resource), target, &remote_handle, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        if (target) CloseHandle(target); return false;
      }
      packet.resource = reinterpret_cast<uintptr_t>(remote_handle);
    }
    OVERLAPPED operation{}; operation.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr); DWORD count = 0;
    bool ok = WriteFile(pipe_, &packet, sizeof(packet), &count, &operation) != FALSE;
    if (!ok && GetLastError() == ERROR_IO_PENDING) ok = wait(operation, INFINITE, count);
    CloseHandle(operation.hEvent);
    if (!ok && remote_handle) {
      HANDLE reclaimed = nullptr;
      if (DuplicateHandle(target, remote_handle, GetCurrentProcess(), &reclaimed, 0, FALSE, DUPLICATE_CLOSE_SOURCE | DUPLICATE_SAME_ACCESS)) CloseHandle(reclaimed);
    }
    if (target) CloseHandle(target);
    return ok && count == sizeof(packet);
  }
  int receive(Received& out, uint32_t timeout) override {
    if (WaitForSingleObject(stop_, 0) == WAIT_OBJECT_0) return -1;
    OVERLAPPED operation{}; operation.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr); DWORD count = 0;
    if (!connected_) {
      bool ok = ConnectNamedPipe(pipe_, &operation) != FALSE;
      auto error = GetLastError();
      if (!ok && error == ERROR_PIPE_CONNECTED) ok = true;
      else if (!ok && error == ERROR_IO_PENDING) ok = wait(operation, timeout, count);
      if (!ok) { CloseHandle(operation.hEvent); return WaitForSingleObject(stop_, 0) == WAIT_OBJECT_0 ? -1 : 0; }
      ULONG pid = 0;
      if (!GetNamedPipeClientProcessId(pipe_, &pid)) { CloseHandle(operation.hEvent); return -1; }
      peer_ = pid; connected_ = true; ResetEvent(operation.hEvent);
    }
    bool ok = ReadFile(pipe_, &out.packet, sizeof(Packet), &count, &operation) != FALSE;
    if (!ok && GetLastError() == ERROR_IO_PENDING) ok = wait(operation, timeout, count);
    auto error = GetLastError(); CloseHandle(operation.hEvent);
    if (!ok) return error == ERROR_OPERATION_ABORTED && WaitForSingleObject(stop_, 0) != WAIT_OBJECT_0 ? 0 : -1;
    if (count != sizeof(Packet)) return -1;
    out.pid = peer_; out.resource = static_cast<uintptr_t>(out.packet.resource);
    return 1;
  }
};
std::unique_ptr<Channel> listen_channel(Endpoint& endpoint) { return std::make_unique<PipeChannel>(endpoint, true); }
std::unique_ptr<Channel> connect_channel(const Endpoint& endpoint) { return std::make_unique<PipeChannel>(endpoint, false); }
uint32_t process_id() { return GetCurrentProcessId(); }
void release_resource(uintptr_t resource) { if (resource) CloseHandle(reinterpret_cast<HANDLE>(resource)); }
uint64_t resource_bytes(uintptr_t) { return 0; }
bool resource_dimensions(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride, std::string& diagnostic, std::string& adapter) {
  const auto failed = [&](const char* operation, HRESULT result) {
    std::ostringstream text; text << operation << " HRESULT=0x" << std::hex << static_cast<uint32_t>(result);
    if (!adapter.empty()) text << " adapter=" << adapter;
    diagnostic = text.str(); return false;
  };
  if (!validation_device) {
    ComPtr<ID3D11Device> device; ComPtr<ID3D11Device1> device1;
    auto result = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr);
    if (FAILED(result)) return failed("D3D11 hardware receiver unavailable", result);
    result = device.As(&device1);
    if (FAILED(result)) return failed("D3D11.1 receiver unavailable", result);
    validation_device = device1.Detach();
  }
  ComPtr<IDXGIDevice> dxgi; ComPtr<IDXGIAdapter> device_adapter; DXGI_ADAPTER_DESC description{};
  if (SUCCEEDED(validation_device->QueryInterface(IID_PPV_ARGS(&dxgi))) && SUCCEEDED(dxgi->GetAdapter(&device_adapter)) && SUCCEEDED(device_adapter->GetDesc(&description))) {
    std::ostringstream id; id << std::hex << static_cast<uint32_t>(description.AdapterLuid.HighPart) << ':' << description.AdapterLuid.LowPart;
    adapter = id.str();
  }
  ComPtr<ID3D11Texture2D> texture;
  auto result = validation_device->OpenSharedResource1(reinterpret_cast<HANDLE>(resource), IID_PPV_ARGS(&texture));
  if (FAILED(result)) return failed("Shared texture is incompatible with receiver GPU", result);
  D3D11_TEXTURE2D_DESC desc{}; texture->GetDesc(&desc);
  const bool valid = desc.Width == width && desc.Height == height && desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM &&
    stride == width * 4 && desc.MipLevels == 1 && desc.ArraySize == 1 && desc.SampleDesc.Count == 1 && (desc.MiscFlags & D3D11_RESOURCE_MISC_SHARED_NTHANDLE);
  if (!valid) diagnostic = "Shared D3D11 texture format, dimensions or sharing flags differ; adapter=" + adapter;
  texture.Reset();
  // This context submits no GPU work; Flush retires released validation textures.
  ComPtr<ID3D11DeviceContext> reclamation;
  validation_device->GetImmediateContext(&reclamation);
  reclamation->Flush();
  return valid;

}
#endif
uintptr_t receive_resource(Received& received) { auto resource = received.resource; received.resource = 0; return resource; }
}
