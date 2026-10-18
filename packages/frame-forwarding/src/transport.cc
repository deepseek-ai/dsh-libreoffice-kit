#include "transport.h"
#include <algorithm>
#include <cstring>
#include <sstream>
#include <stdexcept>
#include <vector>
#include <chrono>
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
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#endif
namespace dsh_frame_forwarding {
Endpoint parse_endpoint(const std::string& value) {
  auto a = value.find('|'), b = value.find('|', a + 1), c = value.find('|', b + 1);
  if (a == std::string::npos || b == std::string::npos || c == std::string::npos || value.substr(0, a) != "1")
    throw std::runtime_error("Unsupported frame-forwarding endpoint");
  auto pid_text = value.substr(a + 1, b - a - 1);
  size_t used = 0;
  auto pid = std::stoul(pid_text, &used);
  Endpoint result{static_cast<uint32_t>(pid), value.substr(b + 1, c - b - 1), value.substr(c + 1)};
  if (used != pid_text.size() || !pid || pid > UINT32_MAX || result.token.size() != 64 || result.name.empty() || result.name.size() > 200)
    throw std::runtime_error("Invalid frame-forwarding endpoint");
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
      { if (local_) mach_port_mod_refs(mach_task_self(), local_, MACH_PORT_RIGHT_RECEIVE, -1); throw std::runtime_error("Cannot allocate frame-forwarding Mach port"); }
    kern_return_t result;
    if (server_) result = bootstrap_register(bootstrap_port, const_cast<char*>(endpoint_.name.c_str()), local_);
    else result = bootstrap_look_up(bootstrap_port, const_cast<char*>(endpoint_.name.c_str()), &remote_);
    if (result != KERN_SUCCESS) {
      mach_port_deallocate(mach_task_self(), local_);
      mach_port_mod_refs(mach_task_self(), local_, MACH_PORT_RIGHT_RECEIVE, -1);
      throw std::runtime_error("Cannot register or discover frame-forwarding Mach endpoint");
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
std::unique_ptr<Channel> connect_channel(const Endpoint& endpoint, const std::function<bool()>& cancelled) {
  if (cancelled && cancelled()) throw std::runtime_error("Frame-forwarding connection cancelled or timed out");
  return std::make_unique<MachChannel>(endpoint, false);
}
uint32_t process_id() { return getpid(); }
void clear_validation_device() {}
std::string resource_adapter(uintptr_t) { return "IOSurface"; }
std::string device_adapter(void*) { return "IOSurface"; }
void release_resource(uintptr_t resource) { if (resource) CFRelease(reinterpret_cast<IOSurfaceRef>(resource)); }
uint64_t resource_bytes(uintptr_t resource) { return IOSurfaceGetAllocSize(reinterpret_cast<IOSurfaceRef>(resource)); }
bool resource_dimensions(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride, std::string& diagnostic, std::string& adapter, bool* keyed_mutex) {
  if (keyed_mutex) *keyed_mutex = false;
  diagnostic = "IOSurface format or dimensions differ"; adapter = "IOSurface";
  auto surface = reinterpret_cast<IOSurfaceRef>(resource);
  return surface && IOSurfaceGetWidth(surface) == width && IOSurfaceGetHeight(surface) == height &&
    IOSurfaceGetBytesPerRow(surface) == stride && IOSurfaceGetBytesPerElement(surface) == 4 && IOSurfaceGetPixelFormat(surface) == 0x42475241;
}
#else
using Microsoft::WRL::ComPtr;
HANDLE create_deadline_timer() {
  // The SDK also compiles with Windows 8 target headers, which omit this flag.
  constexpr DWORD high_resolution_timer = 0x00000002;
  auto timer = CreateWaitableTimerExW(nullptr, nullptr, high_resolution_timer, TIMER_MODIFY_STATE | SYNCHRONIZE);
  if (!timer && GetLastError() == ERROR_INVALID_PARAMETER)
    timer = CreateWaitableTimerExW(nullptr, nullptr, 0, TIMER_MODIFY_STATE | SYNCHRONIZE);
  return timer;
}
struct ReadbackSync {
  ComPtr<ID3D11Fence> fence;
  ComPtr<ID3D11DeviceContext4> signaling;
  ComPtr<ID3D11Query> query;
  HANDLE event = nullptr;
  uint64_t value = 0;
  bool pending = false, fence_submitted = false, event_armed = false;
  ~ReadbackSync() { if (event) CloseHandle(event); }
};
bool gpu_failure(std::string& diagnostic, const char* operation, HRESULT result) {
  std::ostringstream text; text << operation << " HRESULT=0x" << std::hex << static_cast<uint32_t>(result);
  diagnostic = text.str(); return false;
}
bool finish_gpu_submission(ID3D11DeviceContext* context, ReadbackSync& sync, std::string& diagnostic) {
  // The query remains valid when fence submission or notification fails after a copy.
  context->End(sync.query.Get());
  sync.pending = true; sync.fence_submitted = false; sync.event_armed = false;
  HRESULT result = S_OK;
  const char* operation = "Cannot signal GPU completion";
  if (sync.fence) {
    result = sync.signaling->Signal(sync.fence.Get(), ++sync.value);
    if (SUCCEEDED(result)) {
      sync.fence_submitted = true;
      operation = "Cannot arm GPU completion event";
      result = sync.fence->SetEventOnCompletion(sync.value, sync.event);
      sync.event_armed = SUCCEEDED(result);
    }
  }
  context->Flush();
  return SUCCEEDED(result) || gpu_failure(diagnostic, operation, result);
}
// Pending=0, completed=1, device removed=2; other errors retain ownership.
int poll_gpu_submission(ID3D11Device* device, ID3D11DeviceContext* context,
    ReadbackSync& sync, bool retiring, std::string& diagnostic) {
  if (!sync.pending) return 1;
  if (retiring && FAILED(device->GetDeviceRemovedReason())) { sync.pending = false; return 2; }
  if (sync.fence_submitted) {
    const auto completed = sync.fence->GetCompletedValue();
    if (completed == UINT64_MAX) { sync.pending = false; gpu_failure(diagnostic, "GPU device removed", DXGI_ERROR_DEVICE_REMOVED); return 2; }
    if (completed >= sync.value) { sync.pending = false; return 1; }
    return 0;
  }
  const auto result = context->GetData(sync.query.Get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH);
  if (result == S_OK) { sync.pending = false; return 1; }
  if (FAILED(device->GetDeviceRemovedReason())) { sync.pending = false; gpu_failure(diagnostic, "GPU device removed", DXGI_ERROR_DEVICE_REMOVED); return 2; }
  if (result == S_FALSE) return 0;
  gpu_failure(diagnostic, "Cannot query GPU completion", result); return -1;
}
uintptr_t create_gpu_retry_timer() { return reinterpret_cast<uintptr_t>(create_deadline_timer()); }
thread_local ID3D11Device1* validation_device = nullptr;
void clear_validation_device() {
  if (validation_device) { validation_device->Release(); validation_device = nullptr; }
}
std::string adapter_id(LUID luid) {
  std::ostringstream id; id << std::hex << static_cast<uint32_t>(luid.HighPart) << ':' << luid.LowPart;
  return id.str();
}
std::string device_adapter(void* device) {
  if (!device) return {};
  ComPtr<IDXGIDevice> dxgi; ComPtr<IDXGIAdapter> adapter; DXGI_ADAPTER_DESC desc{};
  if (FAILED(static_cast<ID3D11Device*>(device)->QueryInterface(IID_PPV_ARGS(&dxgi))) ||
      FAILED(dxgi->GetAdapter(&adapter)) || FAILED(adapter->GetDesc(&desc))) return {};
  return adapter_id(desc.AdapterLuid);
}
std::string resource_adapter(uintptr_t resource) {
  ComPtr<IDXGIFactory2> factory; LUID luid{};
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) ||
      FAILED(factory->GetSharedResourceAdapterLuid(reinterpret_cast<HANDLE>(resource), &luid))) return {};
  return adapter_id(luid);
}
class PipeChannel final : public Channel {
  HANDLE pipe_ = INVALID_HANDLE_VALUE, stop_ = nullptr, deadline_ = nullptr;
  bool server_, connected_ = false;
  Endpoint endpoint_;
  std::atomic<uint32_t> peer_{0};
  std::mutex writes_;
  bool wait(OVERLAPPED& operation, DWORD timeout, DWORD& count) {
    HANDLE events[] = {operation.hEvent, stop_, deadline_};
    const bool timed = timeout != 0 && timeout != INFINITE;
    if (timed) {
      LARGE_INTEGER due; due.QuadPart = -static_cast<LONGLONG>(timeout) * 10000;
      if (!SetWaitableTimer(deadline_, &due, 0, nullptr, nullptr, FALSE)) {
        const auto error = GetLastError();
        CancelIoEx(pipe_, &operation);
        if (GetOverlappedResult(pipe_, &operation, &count, TRUE)) return true;
        SetLastError(error);
        return false;
      }
    }
    // A millisecond pipe poll must not round up to the system's coarse clock tick.
    auto result = WaitForMultipleObjects(timed ? 3 : 2, events, FALSE, timed ? INFINITE : timeout);
    if (timed) {
      CancelWaitableTimer(deadline_);
      if (result == WAIT_OBJECT_0 + 2) result = WAIT_TIMEOUT;
    }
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
  PipeChannel(Endpoint endpoint, bool server, const std::function<bool()>& cancelled = {}) : server_(server), endpoint_(std::move(endpoint)) {
    stop_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    try {
    deadline_ = create_deadline_timer();
    if (!stop_ || !deadline_) throw std::runtime_error("Cannot create frame-forwarding I/O wait events");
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
      while (!WaitNamedPipeA(endpoint_.name.c_str(), cancelled ? 100 : 10000)) {
        const auto error = GetLastError();
        if (cancelled && cancelled()) throw std::runtime_error("Frame-forwarding connection cancelled or timed out");
        if (!cancelled || (error != ERROR_SEM_TIMEOUT && error != ERROR_PIPE_BUSY))
          throw std::runtime_error("Frame-forwarding receiver unavailable");
      }
      pipe_ = CreateFileA(endpoint_.name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
      DWORD mode = PIPE_READMODE_MESSAGE; SetNamedPipeHandleState(pipe_, &mode, nullptr, nullptr);
      ULONG pid = 0;
      if (!GetNamedPipeServerProcessId(pipe_, &pid) || pid != endpoint_.pid) {
        CloseHandle(pipe_); pipe_ = INVALID_HANDLE_VALUE; throw std::runtime_error("Frame-forwarding receiver identity mismatch");
      }
      peer_ = pid; connected_ = true;
    }
    if (pipe_ == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot open private frame-forwarding pipe");
    } catch (...) {
      if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_);
      if (stop_) CloseHandle(stop_);
      if (deadline_) CloseHandle(deadline_);
      throw;
    }
  }
  ~PipeChannel() override { interrupt(); if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_); if (stop_) CloseHandle(stop_); if (deadline_) CloseHandle(deadline_); }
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
std::unique_ptr<Channel> connect_channel(const Endpoint& endpoint, const std::function<bool()>& cancelled) { return std::make_unique<PipeChannel>(endpoint, false, cancelled); }
uint32_t process_id() { return GetCurrentProcessId(); }
void release_resource(uintptr_t resource) { if (resource) CloseHandle(reinterpret_cast<HANDLE>(resource)); }
uint64_t resource_bytes(uintptr_t) { return 0; }
bool resource_dimensions(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride, std::string& diagnostic, std::string& adapter, bool* keyed_mutex) {
  const auto failed = [&](const char* operation, HRESULT result) {
    std::ostringstream text; text << operation << " HRESULT=0x" << std::hex << static_cast<uint32_t>(result);
    if (!adapter.empty()) text << " adapter=" << adapter;
    diagnostic = text.str(); return false;
  };
  adapter = resource_adapter(resource);
  if (adapter.empty()) return failed("Cannot identify shared texture adapter", E_INVALIDARG);
  if (validation_device && device_adapter(validation_device) != adapter) clear_validation_device();
  if (!validation_device) {
    ComPtr<IDXGIFactory1> factory; ComPtr<IDXGIAdapter1> selected;
    auto result = CreateDXGIFactory1(IID_PPV_ARGS(&factory));
    if (FAILED(result)) return failed("Cannot enumerate shared texture adapters", result);
    for (UINT index = 0; ; ++index) {
      ComPtr<IDXGIAdapter1> candidate;
      result = factory->EnumAdapters1(index, &candidate);
      if (result == DXGI_ERROR_NOT_FOUND) break;
      if (FAILED(result)) return failed("Cannot enumerate shared texture adapters", result);
      DXGI_ADAPTER_DESC1 desc{};
      if (SUCCEEDED(candidate->GetDesc1(&desc)) && adapter_id(desc.AdapterLuid) == adapter) { selected = candidate; break; }
    }
    if (!selected) return failed("Shared texture adapter is unavailable", DXGI_ERROR_NOT_FOUND);
    ComPtr<ID3D11Device> device; ComPtr<ID3D11Device1> device1;
    result = D3D11CreateDevice(selected.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr);
    if (FAILED(result)) return failed("D3D11 hardware receiver unavailable", result);
    result = device.As(&device1);
    if (FAILED(result)) return failed("D3D11.1 receiver unavailable", result);
    validation_device = device1.Detach();
  }
  ComPtr<ID3D11Texture2D> texture;
  auto result = validation_device->OpenSharedResource1(reinterpret_cast<HANDLE>(resource), IID_PPV_ARGS(&texture));
  if (FAILED(result)) return failed("Shared texture is incompatible with receiver GPU", result);
  D3D11_TEXTURE2D_DESC desc{}; texture->GetDesc(&desc);
  if (keyed_mutex) *keyed_mutex = (desc.MiscFlags & D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX) != 0;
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
#include "relay-transport.inc"
#endif
uintptr_t receive_resource(Received& received) { auto resource = received.resource; received.resource = 0; return resource; }
}
