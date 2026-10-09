// Instrument production stream operations without adding runtime counters to the SDK.
#include "dsh_frame_forwarding.h"
#include "dsh_frame_forwarding_node.h"
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <thread>

namespace stream_fixture {
struct Engine {
  dsh_frame_forwarding_engine_v2 descriptor{};
  std::atomic<uint32_t> acquire{0}, submit{0}, prepare{0}, render{0}, destroy{0}, cancelled{0}, rendered_prepare{0};
  std::atomic<uint64_t> input{0};
  bool dirty = false;
  int mode = 0;
};
static std::atomic<Engine*> active{nullptr};
static dsh_frame_forwarding_surface* acquire(dsh_frame_forwarding_client* client, uint32_t width, uint32_t height) {
  ++active.load()->acquire;
  return dsh_frame_forwarding_acquire(client, width, height);
}
static int submit(dsh_frame_forwarding_client* client, dsh_frame_forwarding_surface* surface, uint64_t id, const char* metadata) {
  ++active.load()->submit;
  return dsh_frame_forwarding_submit(client, surface, id, metadata);
}
}
#define dsh_frame_forwarding_acquire stream_fixture::acquire
#define dsh_frame_forwarding_submit stream_fixture::submit
#define register_node_producer register_stream_producer
#include "../src/node-producer.cc"
#undef register_node_producer
#undef dsh_frame_forwarding_submit
#undef dsh_frame_forwarding_acquire

namespace stream_fixture {
static void* create(void* configuration, char* error, size_t size) {
  auto engine = static_cast<Engine*>(configuration);
  Engine* empty = nullptr;
  if (!active.compare_exchange_strong(empty, engine)) {
    std::snprintf(error, size, "Stream fixtures must run serially");
    return nullptr;
  }
  return engine;
}
static void destroy(void* value) {
  auto engine = static_cast<Engine*>(value);
  ++engine->destroy;
  active = nullptr;
}
static void* device(void*) { return nullptr; }
static int update(void* value, const char* json, char*, size_t) {
  auto engine = static_cast<Engine*>(value);
  engine->dirty = std::strcmp(json, "\"dirty\"") == 0;
  engine->mode = std::strcmp(json, "\"error\"") == 0 ? 1 :
    std::strcmp(json, "\"invalid\"") == 0 ? 2 : std::strcmp(json, "\"block\"") == 0 ? 3 :
    std::strcmp(json, "\"animation\"") == 0 ? 4 : 0;
  return 1;
}
static int prepare(void* value, const dsh_frame_forwarding_frame_info* frame, char* error, size_t size) {
  auto engine = static_cast<Engine*>(value);
  ++engine->prepare;
  if (engine->mode == 1) { std::snprintf(error, size, "Fixture preparation failed"); return -1; }
  if (engine->mode == 2) return 2;
  if (engine->mode == 3) {
    while (!frame->cancelled(frame->cancellation_context)) std::this_thread::sleep_for(std::chrono::milliseconds(1));
    ++engine->cancelled;
    return 0;
  }
  const bool dirty = engine->dirty;
  engine->dirty = false;
  return dirty || engine->mode == 4 ? 1 : 0;
}
static int render(void* value, const dsh_frame_forwarding_target* target, char*, size_t) {
  auto engine = static_cast<Engine*>(value);
  ++engine->render;
  engine->rendered_prepare = engine->prepare.load();
  engine->input = target->input_sequence;
  // No drawing is needed to exercise stream ownership and scheduling.
  return 1;
}
static napi_value factory(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1]; uint32_t version = 0;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 1 || napi_get_value_uint32(env, args[0], &version) != napi_ok) return nullptr;
  auto engine = new Engine;
  engine->descriptor.base = {version, static_cast<uint32_t>(version == 1 ? sizeof(dsh_frame_forwarding_engine_v1) : sizeof(dsh_frame_forwarding_engine_v2)),
    engine, create, destroy, device, update, render};
  engine->descriptor.prepare = version == 3 ? nullptr : prepare;
  if (version == 3) engine->descriptor.base.version = 2;
  napi_value result;
  if (dsh_frame_forwarding_export_engine_v2(env, &engine->descriptor, [](napi_env, void*, void* hint) {
      delete static_cast<Engine*>(hint);
    }, engine, &result) != napi_ok) {
    delete engine;
    return nullptr;
  }
  return result;
}
static napi_value stats(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1]; void* value = nullptr;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 1 || napi_unwrap(env, args[0], &value) != napi_ok) return nullptr;
  auto engine = static_cast<Engine*>(static_cast<dsh_frame_forwarding_engine_v2*>(value)->base.configuration);
  napi_value result; napi_create_object(env, &result);
  const char* names[] = {"acquire", "submit", "prepare", "render", "destroy", "cancelled", "input", "renderedPrepare"};
  const uint64_t values[] = {engine->acquire.load(), engine->submit.load(), engine->prepare.load(),
    engine->render.load(), engine->destroy.load(), engine->cancelled.load(), engine->input.load(), engine->rendered_prepare.load()};
  for (size_t i = 0; i < sizeof(values) / sizeof(values[0]); ++i) {
    napi_value number; napi_create_double(env, static_cast<double>(values[i]), &number);
    napi_set_named_property(env, result, names[i], number);
  }
  return result;
}
}

void register_node_producer(napi_env env, napi_value exports) {
  register_stream_producer(env, exports);
  const napi_property_descriptor methods[] = {
    {"engine", nullptr, stream_fixture::factory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stats", nullptr, stream_fixture::stats, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
}
