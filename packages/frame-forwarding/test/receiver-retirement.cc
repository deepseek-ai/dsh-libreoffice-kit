// Production completion and cleanup code runs against controlled GPU completion signals.
#include <atomic>
#include <algorithm>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <future>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using HRESULT = int;
using HANDLE = void*;
using DWORD = uint32_t;
constexpr DWORD MAXDWORD = UINT32_MAX;
constexpr unsigned D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX = 256;
#define IID_PPV_ARGS(value) value
constexpr HRESULT S_OK = 0, S_FALSE = 1, E_FAIL = -1, DXGI_ERROR_DEVICE_REMOVED = -2;
constexpr HRESULT WAIT_TIMEOUT = 258, DXGI_ERROR_WAS_STILL_DRAWING = -3;
constexpr unsigned D3D11_MAP_READ = 1, D3D11_MAP_FLAG_DO_NOT_WAIT = 1;
constexpr unsigned D3D11_ASYNC_GETDATA_DONOTFLUSH = 1;
#define SUCCEEDED(value) ((value) >= 0)
#define FAILED(value) ((value) < 0)
void CloseHandle(HANDLE) {}
void ResetEvent(HANDLE) {}
template<class T> struct ComPtr {
  T* value = nullptr;
  T* Get() const { return value; }
  T* operator->() const { return value; }
  T** operator&() { return &value; }
  explicit operator bool() const { return value != nullptr; }
};
struct ID3D11Query {};
struct IDXGIKeyedMutex;
struct D3D11_TEXTURE2D_DESC { unsigned MiscFlags = 0; };
struct ID3D11Texture2D {
  unsigned device = 1;
  IDXGIKeyedMutex* mutex = nullptr;
  HRESULT query_mutex = S_OK;
  void GetDesc(D3D11_TEXTURE2D_DESC* desc) { desc->MiscFlags = mutex ? D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX : 0; }
  HRESULT QueryInterface(IDXGIKeyedMutex** output) { *output = mutex; return query_mutex; }
};
struct D3D11_MAPPED_SUBRESOURCE { void* pData = nullptr; unsigned RowPitch = 0; };
struct ID3D11Fence {
  uint64_t completed = 0;
  HRESULT armed = S_OK;
  std::vector<std::string>* calls;
  uint64_t GetCompletedValue() { return completed; }
  HRESULT SetEventOnCompletion(uint64_t, HANDLE) { calls->push_back("SetEvent"); return armed; }
};
struct ID3D11Device {
  HRESULT removed = S_OK;
  HRESULT GetDeviceRemovedReason() { return removed; }
};
struct ID3D11DeviceContext {
  HRESULT query = S_FALSE;
  std::vector<std::string> calls;
  unsigned copies = 0, maps = 0, uploads = 0;
  void CopyResource(ID3D11Texture2D* target, ID3D11Texture2D* source) {
    assert(target && source && target->device == source->device);
    ++copies; calls.push_back("Copy");
  }
  HRESULT Map(ID3D11Texture2D*, unsigned, unsigned, unsigned, D3D11_MAPPED_SUBRESOURCE*) {
    ++maps; return E_FAIL;
  }
  void Unmap(ID3D11Texture2D*, unsigned) {}
  void UpdateSubresource(ID3D11Texture2D*, unsigned, void*, void*, unsigned, unsigned) { ++uploads; }
  void End(ID3D11Query*) { calls.push_back("End"); }
  void Flush() { calls.push_back("Flush"); }
  HRESULT GetData(ID3D11Query*, void*, unsigned, unsigned flags) {
    assert(flags == D3D11_ASYNC_GETDATA_DONOTFLUSH);
    return query;
  }
};
struct ID3D11DeviceContext4 : ID3D11DeviceContext {
  HRESULT signal = S_OK;
  HRESULT Signal(ID3D11Fence*, uint64_t) { calls.push_back("Signal"); return signal; }
};
using ID3D11Device1 = ID3D11Device;
struct IDXGIKeyedMutex {
  HRESULT acquire = S_OK;
  bool locked = false;
  bool source = false;
  std::vector<std::string>* calls = nullptr;
  HRESULT AcquireSync(uint64_t key, unsigned timeout) {
    assert(key == 0 && !locked);
    assert(source ? timeout > 0 && timeout < MAXDWORD : timeout == 0);
    calls->push_back(source ? "AcquireSource" : "Acquire");
    if (acquire == S_OK) locked = true;
    return acquire;
  }
  HRESULT ReleaseSync(uint64_t key) {
    assert(key == 0 && locked); locked = false; calls->push_back(source ? "ReleaseSource" : "Release"); return S_OK;
  }
};
#include "retirement-sync.inc"
#include "retirement-path.inc"

struct Packet { uint64_t allocation_id = 0; };
struct RelayTexture;
struct RelayReadback;
#ifndef _WIN32
#define _WIN32
#define DSH_TEST_UNDEFINE_WIN32
#endif
#include "retirement-budget.inc"
struct Event {
  std::string type;
  Packet packet;
  std::atomic<unsigned>* destroyed = nullptr;
  ~Event() { if (destroyed) ++*destroyed; }
};
#include "retirement-relay.inc"
#include "retirement-relay-advance.inc"
// All OS calls in these extracted sections are replaced above; exercise Windows cleanup on every CI host.
#ifndef _WIN32
#define _WIN32
#define DSH_TEST_UNDEFINE_WIN32
#endif
#include "retirement-job.inc"
struct PostOwner {
  std::mutex jobs_mutex;
  std::deque<GpuJob> jobs;
  bool stopped = false;
  unsigned notifications = 0;
  void notify_jobs() { ++notifications; }
#include "retirement-post.inc"
};

unsigned validation_clears = 0;
void clear_validation_device() { ++validation_clears; }
struct TestLedger { std::shared_ptr<Budget> budget; };
struct CopierProbe {
  std::mutex jobs_mutex, completion_mutex;
  std::condition_variable completion_ready;
  std::condition_variable jobs_ready;
  std::deque<GpuJob> jobs;
  bool input_done = true, completed = false;
  std::atomic<bool> stopped{false};
  uint32_t readback_timeout = 60000;
  PresentationPath presentation_path = PresentationPath::gpu_copy;
  HANDLE jobs_event = nullptr;
  std::promise<void> waiting;
  std::shared_ptr<TestLedger> ledger = std::make_shared<TestLedger>();
  std::map<uint64_t, std::shared_ptr<RelayTexture>> relay_textures;
  std::shared_ptr<RelayDevice> relay_device = std::make_shared<RelayDevice>();
  std::atomic<unsigned> events_destroyed{0}, textures_destroyed{0};
  void stop() { stopped = true; }
  void fail_connection(const char*) { assert(false && "Unexpected cleanup error"); }
  void report_blocked(const char*) { assert(false && "Unexpected stalled cleanup"); }
  bool gpu_idle(std::string&) { std::lock_guard<std::mutex> lock(completion_mutex); return completed; }
  void wait_gpu(const std::deque<GpuJob>& active, bool retiring) {
    assert(retiring && active.size() == 1);
    std::unique_lock<std::mutex> lock(completion_mutex);
    waiting.set_value();
    completion_ready.wait(lock, [&] { return completed; });
  }
  void prepare_frame(GpuJob& job) {
    auto slot = std::shared_ptr<RelayTexture>(new RelayTexture, [this](RelayTexture* value) {
      ++textures_destroyed; delete value;
    });
    relay_textures[job.allocation] = slot; job.texture = std::move(slot);
    stopped = true;
  }
  bool advance(GpuJob&) { assert(false && "Stopped submissions cannot advance"); return false; }
  void deliver_ready(std::deque<GpuJob>& active) { assert(active.empty()); }
  void deliver_frame(std::unique_ptr<Event>) { assert(false && "Stopped submissions cannot be delivered"); }
  void relay_loop() { assert(false && "Copy fixture must use its selected presentation path"); }
  void window_loop() { assert(false && "Copy fixture must use its selected presentation path"); }
#include "retirement-loop.inc"
};
#ifdef DSH_TEST_UNDEFINE_WIN32
#undef _WIN32
#endif

void completion_signals() {
  ID3D11Device device; ID3D11DeviceContext4 context; ID3D11Fence fence; ID3D11Query query;
  fence.calls = &context.calls;
  ReadbackSync sync; sync.fence.value = &fence; sync.query.value = &query; sync.signaling.value = &context;
  std::string diagnostic;
  assert(finish_gpu_submission(&context, sync, diagnostic));
  assert((context.calls == std::vector<std::string>{"End", "Signal", "SetEvent", "Flush"}));
  assert(sync.pending && sync.fence_submitted && sync.event_armed);
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 0 && sync.pending);
  fence.completed = sync.value;
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 1 && !sync.pending);
  context.calls.clear(); context.signal = E_FAIL;
  assert(!finish_gpu_submission(&context, sync, diagnostic));
  assert(diagnostic.find("Cannot signal GPU completion") != std::string::npos);
  assert((context.calls == std::vector<std::string>{"End", "Signal", "Flush"}));
  assert(sync.pending && !sync.fence_submitted && !sync.event_armed);
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 0 && sync.pending);
  context.query = E_FAIL;
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == -1 && sync.pending);
  context.query = S_OK;
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 1 && !sync.pending);
  context.calls.clear(); context.signal = S_OK; context.query = S_FALSE; fence.armed = E_FAIL;
  assert(!finish_gpu_submission(&context, sync, diagnostic));
  assert(diagnostic.find("Cannot arm GPU completion event") != std::string::npos);
  assert((context.calls == std::vector<std::string>{"End", "Signal", "SetEvent", "Flush"}));
  assert(sync.pending && sync.fence_submitted && !sync.event_armed);
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 0 && sync.pending);
  device.removed = DXGI_ERROR_DEVICE_REMOVED;
  assert(poll_gpu_submission(&device, &context, sync, true, diagnostic) == 2 && !sync.pending);
  device.removed = S_OK; fence.armed = S_OK;
  assert(finish_gpu_submission(&context, sync, diagnostic)); fence.completed = UINT64_MAX;
  assert(poll_gpu_submission(&device, &context, sync, false, diagnostic) == 2 && !sync.pending);
  sync.fence.value = nullptr; context.calls.clear();
  assert(finish_gpu_submission(&context, sync, diagnostic));
  assert((context.calls == std::vector<std::string>{"End", "Flush"}));
  assert(sync.pending && !sync.fence_submitted && !sync.event_armed);
  device.removed = DXGI_ERROR_DEVICE_REMOVED;
  assert(poll_gpu_submission(&device, &context, sync, false, diagnostic) == 2 && !sync.pending);
}

void budget_wakes_waiting_writer() {
  Budget budget(100);
  auto first_wake = std::make_shared<GrantWake>(), second_wake = std::make_shared<GrantWake>();
  auto first = budget.request(1, 100, first_wake), second = budget.request(2, 100, second_wake);
  assert(first->granted && !second->granted && first_wake->grants_pending && !second_wake->grants_pending);
  std::promise<void> listening;
  auto observed = std::async(std::launch::async, [&] {
    std::unique_lock<std::mutex> lock(second_wake->mutex); listening.set_value();
    second_wake->ready.wait(lock, [&] { return second_wake->grants_pending; });
    return second->granted.load();
  });
  listening.get_future().wait(); budget.release(first);
  assert(observed.get());
  assert(budget.used == 100); budget.release(first); assert(budget.used == 100);
  budget.release(second); assert(budget.used == 0);
}

void budget_groups_grant_live_members_atomically() {
  Budget budget(100);
  auto wake = std::make_shared<GrantWake>();
  auto held = budget.request(1, 80, wake);
  auto source = std::make_shared<Reservation>(), target = std::make_shared<Reservation>();
  source->id = 2; source->bytes = 30; target->id = 3; target->bytes = 20;
  budget.request_group({source, target});
  assert(!source->granted && !target->granted && budget.used == 80);
  budget.release(source);
  assert(source->cancelled && target->granted && budget.used == 100);
  budget.release(held); budget.release(target);
  assert(budget.used == 0);
}

void full_or_stopped_queue_preserves_retirement() {
  PostOwner owner; owner.jobs.resize(256);
  GpuJob job; job.retirement = std::make_shared<Reservation>();
  auto retained = job.retirement;
  assert(!owner.post(std::move(job)));
  assert(owner.jobs.size() == 256 && job.retirement == retained && owner.notifications == 0);
  owner.jobs.clear(); owner.stopped = true;
  assert(!owner.post(std::move(job)));
  assert(owner.jobs.empty() && job.retirement == retained && owner.notifications == 0);
  owner.stopped = false;
  assert(owner.post(std::move(job)));
  assert(!job.retirement && owner.jobs.size() == 1 && owner.notifications == 1);
}

void stopped_copy_retains_ownership() {
  const auto bytes = allocation_bytes_factor(PresentationPath::gpu_copy) * 100;
  CopierProbe probe; probe.ledger->budget = std::make_shared<Budget>(bytes);
  auto first_wake = std::make_shared<GrantWake>(), second_wake = std::make_shared<GrantWake>();
  auto first = probe.ledger->budget->request(1, bytes, first_wake);
  auto second = probe.ledger->budget->request(2, bytes, second_wake);
  GpuJob frame; frame.allocation = 1; frame.event = std::make_unique<Event>();
  frame.event->destroyed = &probe.events_destroyed;
  probe.jobs.push_back(std::move(frame));
  GpuJob retirement; retirement.allocation = 1; retirement.retirement = first;
  probe.jobs.push_back(std::move(retirement));
  auto waiting = probe.waiting.get_future();
  std::thread copier([&] { probe.copy_loop(); });
  waiting.wait();
  assert(probe.events_destroyed == 0 && probe.textures_destroyed == 0);
  assert(probe.ledger->budget->used == bytes && !first->cancelled && !second->granted);
  assert(!second_wake->grants_pending && validation_clears == 0);
  {
    std::lock_guard<std::mutex> lock(probe.completion_mutex); probe.completed = true;
  }
  probe.completion_ready.notify_one(); copier.join();
  assert(probe.events_destroyed == 1 && probe.textures_destroyed == 1);
  assert(first->cancelled && second->granted && second_wake->grants_pending);
  assert(probe.relay_textures.empty() && !probe.relay_device && validation_clears == 1);
  probe.ledger->budget->release(first); assert(probe.ledger->budget->used == bytes);
  probe.ledger->budget->release(second); assert(probe.ledger->budget->used == 0);
}

void presentation_paths_charge_owned_textures() {
  assert(allocation_bytes_factor(PresentationPath::iosurface) == 1);
  assert(allocation_bytes_factor(PresentationPath::shared_texture) == 1);
  assert(allocation_bytes_factor(PresentationPath::gpu_copy) == 2);
  assert(allocation_bytes_factor(PresentationPath::cpu_relay) == 1);
  assert(source_byte_budget(PresentationPath::cpu_relay, 3, 256ULL * 1024 * 1024) == 96ULL * 1024 * 1024);
#if defined(_WIN32)
  assert(resolve_presentation_path("0:1", "0:1") == PresentationPath::gpu_copy);
  assert(resolve_presentation_path("0:1", "0:1", true) == PresentationPath::shared_texture);
  assert(resolve_presentation_path("0:1", "0:2", true) == PresentationPath::cpu_relay);
  assert(resolve_presentation_path("0:1", "0:2") == PresentationPath::cpu_relay);
#else
  assert(resolve_presentation_path("", "") == PresentationPath::iosurface);
#endif
}

struct GpuCopyProbe {
  ID3D11Device1 device;
  ID3D11DeviceContext4 context;
  ID3D11Texture2D source, target;
  ID3D11Fence fence;
  ID3D11Query query;
  IDXGIKeyedMutex mutex;
  std::atomic<bool> stopped{false};
  std::shared_ptr<RelayTexture> slot = std::make_shared<RelayTexture>();
  std::string diagnostic;
  GpuCopyProbe() {
    fence.calls = &context.calls; mutex.calls = &context.calls;
    slot->stage = RelayStage::waiting_target;
    slot->display = std::make_shared<RelayDevice>();
    slot->display->device.value = &device; slot->display->context.value = &context;
    slot->source.value = &source; slot->target.value = &target; slot->target_mutex.value = &mutex;
    slot->target_completion = std::make_unique<ReadbackSync>();
    slot->target_completion->fence.value = &fence;
    slot->target_completion->signaling.value = &context;
    slot->target_completion->query.value = &query;
  }
  int advance() { return relay_advance(slot, stopped, std::chrono::steady_clock::now() + std::chrono::seconds(60), diagnostic); }
  void finish() { fence.completed = slot->target_completion->value; }
};

void gpu_copy_waits_for_key_and_completion_without_cpu_pixels() {
  GpuCopyProbe probe;
  probe.mutex.acquire = WAIT_TIMEOUT;
  assert(probe.advance() == 0);
  assert(probe.context.copies == 0 && !probe.slot->target_completion->pending);
  assert(!probe.slot->target_locked && probe.slot->retry_pending);
  probe.context.calls.clear(); probe.mutex.acquire = S_OK;
  assert(probe.advance() == 0);
  assert((probe.context.calls == std::vector<std::string>{"Acquire", "Copy", "End", "Signal", "SetEvent", "Flush"}));
  assert(probe.slot->target_locked && probe.mutex.locked && probe.slot->target_completion->pending);
  assert(probe.advance() == 0 && probe.context.copies == 1);
  probe.finish(); assert(probe.advance() == 1);
  assert(probe.context.calls.back() == "Release" && !probe.slot->target_locked && !probe.mutex.locked);
  assert(probe.slot->stage == RelayStage::ready && !probe.slot->target_completion->pending);
  probe.slot->stage = RelayStage::waiting_target; probe.mutex.acquire = WAIT_TIMEOUT;
  assert(probe.advance() == 0 && probe.context.copies == 1);
  assert(probe.context.maps == 0 && probe.context.uploads == 0);
}

void failed_gpu_copy_keeps_target_locked_until_drained() {
  enum class Failure { cancelled, signal, event, removed };
  for (auto failure : {Failure::cancelled, Failure::signal, Failure::event, Failure::removed}) {
    GpuCopyProbe probe;
    if (failure == Failure::signal) probe.context.signal = E_FAIL;
    if (failure == Failure::event) probe.fence.armed = E_FAIL;
    assert(probe.advance() == (failure == Failure::signal || failure == Failure::event ? -1 : 0));
    assert(probe.context.copies == 1 && probe.slot->target_completion->pending);
    assert(probe.slot->target_locked && probe.mutex.locked);
    assert(!relay_gpu_idle(probe.slot, probe.diagnostic));
    probe.stopped = true; assert(probe.advance() == -1);
    assert(probe.slot->source.Get() == &probe.source && probe.slot->target.Get() == &probe.target);
    if (failure == Failure::removed) probe.device.removed = DXGI_ERROR_DEVICE_REMOVED;
    else if (failure == Failure::signal) probe.context.query = S_OK;
    else probe.finish();
    assert(relay_gpu_idle(probe.slot, probe.diagnostic));
    assert(probe.mutex.locked);
    probe.slot.reset(); assert(!probe.mutex.locked && probe.context.calls.back() == "Release");
    assert(probe.context.maps == 0 && probe.context.uploads == 0);
  }
}

void source_mutex_orders_copy_and_reports_failure() {
  for (auto acquired : {S_OK, WAIT_TIMEOUT, E_FAIL}) {
    GpuCopyProbe probe;
    IDXGIKeyedMutex source;
    source.source = true; source.calls = &probe.context.calls; source.acquire = acquired;
    probe.source.mutex = &source;
    assert(probe.advance() == (acquired == S_OK ? 0 : -1));
    assert(!source.locked);
    if (acquired == S_OK) {
      assert((probe.context.calls == std::vector<std::string>{"Acquire", "AcquireSource", "Copy", "End", "Signal", "SetEvent", "Flush", "ReleaseSource"}));
      assert(probe.slot->target_completion->pending && probe.mutex.locked);
      probe.finish(); assert(probe.advance() == 1);
    } else {
      assert(probe.context.copies == 0 && !probe.slot->target_completion->pending);
      assert(probe.diagnostic.find("Producer keyed mutex") != std::string::npos);
    }
  }
  GpuCopyProbe probe;
  IDXGIKeyedMutex source;
  source.source = true; source.calls = &probe.context.calls; probe.source.mutex = &source;
  probe.context.signal = E_FAIL;
  assert(probe.advance() == -1 && !source.locked);
  assert(probe.slot->target_completion->pending && probe.mutex.locked);
  probe.context.query = S_OK;
  assert(relay_gpu_idle(probe.slot, probe.diagnostic));
}

int main() {
  completion_signals(); budget_wakes_waiting_writer(); budget_groups_grant_live_members_atomically();
  full_or_stopped_queue_preserves_retirement(); stopped_copy_retains_ownership();
  presentation_paths_charge_owned_textures();
  gpu_copy_waits_for_key_and_completion_without_cpu_pixels(); failed_gpu_copy_keeps_target_locked_until_drained();
  source_mutex_orders_copy_and_reports_failure();
  std::cout << "submitted-copy retirement passed\n";
}
