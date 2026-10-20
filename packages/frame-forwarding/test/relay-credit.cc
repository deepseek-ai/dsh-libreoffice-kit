// A private receiver build exercises the relay on one GPU with controllable completion observations.
#include "transport.h"
#include <node_api.h>
#include <atomic>
using namespace dsh_frame_forwarding;
static std::atomic<unsigned> controls{0}, copies{0}, source_ready{0}, uploads{0};
static bool credit_readback_begin(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride,
    std::shared_ptr<RelayReadback>& slot, std::shared_ptr<RelaySource>& imported,
    std::string& diagnostic, std::string& adapter, bool* keyed_mutex,
    std::chrono::steady_clock::time_point deadline) {
  const auto result = relay_readback_begin(resource, width, height, stride, slot, imported, diagnostic, adapter, keyed_mutex, deadline);
  if (result) ++copies;
  return result;
}
static int credit_readback_ready(const std::shared_ptr<RelayReadback>& slot, bool retiring, std::string& diagnostic) {
  const auto result = relay_readback_ready(slot, retiring, diagnostic);
  if (!retiring && result > 0) {
    if (controls.load() & 1) return 0;
    ++source_ready;
  }
  return result;
}
static int credit_upload(const std::shared_ptr<RelayReadback>& source, uint32_t width, uint32_t height,
    const std::string& adapter, std::shared_ptr<RelayDevice>& display, std::shared_ptr<RelayTexture>& target,
    std::chrono::steady_clock::time_point deadline, const std::atomic<bool>& stopped, std::string& diagnostic) {
  if (controls.load() & 2) return 0;
  const auto result = relay_upload(source, width, height, adapter, display, target, deadline, stopped, diagnostic);
  if (result > 0) ++uploads;
  return result;
}
#define relay_readback_begin credit_readback_begin
#define relay_readback_ready credit_readback_ready
#define relay_upload credit_upload
#undef NAPI_MODULE
#define NAPI_MODULE(name, entry)
#include "relay-credit-receiver.inc"
#undef relay_upload
#undef relay_readback_ready
#undef relay_readback_begin
#undef NAPI_MODULE

static napi_value control(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1]; uint32_t value;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 1 || napi_get_value_uint32(env, args[0], &value) != napi_ok) return nullptr;
  controls = value;
  return number(env, 0);
}
static napi_value stats(napi_env env, napi_callback_info) {
  napi_value result; napi_create_object(env, &result);
  property(env, result, "copies", number(env, copies.load()));
  property(env, result, "sourceReady", number(env, source_ready.load()));
  property(env, result, "uploads", number(env, uploads.load()));
  return result;
}
static napi_value budget_used(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1]; void* value = nullptr;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 1 || napi_get_value_external(env, args[0], &value) != napi_ok) return nullptr;
  auto budget = *static_cast<std::shared_ptr<Budget>*>(value);
  std::lock_guard<std::mutex> lock(budget->mutex);
  return number(env, static_cast<double>(budget->used));
}
NAPI_MODULE_INIT() {
  initialize(env, exports);
  const napi_property_descriptor methods[] = {
    {"control", nullptr, control, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stats", nullptr, stats, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"budgetUsed", nullptr, budget_used, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
