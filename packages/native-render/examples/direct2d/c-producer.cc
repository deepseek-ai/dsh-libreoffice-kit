// Test-only C ABI reference: identical engine and pacing to the Node producer.
#define NOMINMAX
#include "dsh_render.h"
#include "engine.h"
#include "scene.h"
#include <Windows.h>
#include <psapi.h>
#include <chrono>
#include <cstdio>
#include <stdexcept>
#include <string>
#include <thread>
#include <atomic>
#include <array>
#include <vector>

static std::string field(const std::string& json, const char* key) {
  const std::string token = std::string("\"") + key + "\":";
  auto start = std::string(key) == "type" ? json.rfind(token) : json.find(token);
  if (start == std::string::npos) throw std::runtime_error("Missing diagnostic protocol field");
  start += token.size();
  if (json.at(start) == '"') { start++; return json.substr(start, json.find('"', start) - start); }
  return json.substr(start, json.find_first_of(",}", start) - start);
}
int main(int argc, char** argv) {
  if (argc < 3 || argc > 5) return 2;
  auto factory = dsh_direct2d_factory(argv[2], argc > 3 && std::string(argv[3]) == "cube");
  const auto period = std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double, std::milli>(argc > 4 ? std::stod(argv[4]) : 1000.0 / 60));
  char error[256]{};
  void* engine = factory.create(factory.configuration, error, sizeof(error));
  if (!engine) { std::fprintf(stderr, "%s\n", error); return 3; }
  auto client = dsh_render_connect_with_device(argv[1], factory.device(engine), error, sizeof(error));
  if (!client) { std::fprintf(stderr, "%s\n", error); factory.destroy(engine); return 4; }
  const auto origin = std::chrono::steady_clock::now();
  auto next = origin;
  uint64_t frame = 0, sequence = 0;
  uint32_t width = 0, height = 0, generation = 0;
  bool visible = false;
  int result = 0;
  std::atomic<bool> stopped{false};
  std::vector<std::array<double, 4>> loop_samples;
  auto ms = [](auto duration) { return std::chrono::duration<double, std::milli>(duration).count(); };
  std::thread shutdown([&] { std::getchar(); stopped = true; dsh_render_interrupt(client); });
  try {
    for (;;) {
      const auto loop_started = std::chrono::steady_clock::now();
      double acquire_ms = 0, submit_ms = 0;
      if (visible && width && height && loop_started >= next) {
#ifdef DSH_D2D_TIMINGS
        const auto acquiring = std::chrono::steady_clock::now();
#endif
        auto surface = dsh_render_acquire(client, width, height);
#ifdef DSH_D2D_TIMINGS
        acquire_ms = ms(std::chrono::steady_clock::now() - acquiring);
#endif
        if (surface) {
          ++frame;
          const dsh_render_target target{ dsh_render_surface_native(surface), dsh_render_surface_shared_handle(surface), dsh_render_device(client), width, height, frame, sequence, std::chrono::duration<double>(std::chrono::steady_clock::now() - origin).count(), &stopped, [](void* value) { return static_cast<std::atomic<bool>*>(value)->load() ? 1 : 0; } };
          auto mutex = static_cast<IDXGIKeyedMutex*>(dsh_render_surface_keyed_mutex(surface));
          if (!mutex || mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("C producer keyed mutex acquisition failed");
          const auto rendered = factory.render(engine, &target, error, sizeof(error));
          if (mutex->ReleaseSync(0) != S_OK) throw std::runtime_error("C producer keyed mutex release failed");
          if (!rendered) { if (stopped) break; throw std::runtime_error(error); }
          char metadata[256];
          std::snprintf(metadata, sizeof(metadata), "{\"requestId\":\"stream-%llu\",\"generation\":%u,\"revision\":%llu,\"inputSequence\":%llu}", frame, generation, frame, sequence);
#ifdef DSH_D2D_TIMINGS
          const auto submitting = std::chrono::steady_clock::now();
#endif
          if (!dsh_render_submit(client, surface, frame, metadata)) { if (stopped) break; throw std::runtime_error("C producer submit failed"); }
#ifdef DSH_D2D_TIMINGS
          submit_ms = ms(std::chrono::steady_clock::now() - submitting);
#endif
          const auto completed = std::chrono::steady_clock::now();
          do { next += period; } while (next <= completed);
        }
      }
      dsh_render_event event{};
#ifdef DSH_D2D_TIMINGS
      const auto polling = std::chrono::steady_clock::now();
#endif
      if (dsh_render_poll(client, 1, &event) < 0) break;
#ifdef DSH_D2D_TIMINGS
      if (loop_samples.size() < 65536) loop_samples.push_back({ms(loop_started - origin), acquire_ms, submit_ms, ms(std::chrono::steady_clock::now() - polling)});
#endif
      if (event.kind != 1) continue;
      const std::string json(event.text), type = field(json, "type");
      if (type == "viewport") {
        width = static_cast<uint32_t>(std::stoul(field(json, "width"))); height = static_cast<uint32_t>(std::stoul(field(json, "height"))); generation = static_cast<uint32_t>(std::stoul(field(json, "version")));
        visible = field(json, "visible") == "true";
        next = std::chrono::steady_clock::now();
        if (!dsh_render_send(client, ("{\"type\":\"viewport-applied\",\"requestId\":\"" + field(json, "requestId") + "\"}").c_str())) throw std::runtime_error("C viewport acknowledgement failed");
      } else if (type == "input" || type == "cancel-input") {
        sequence = std::stoull(field(json, "sequence"));
        if (!factory.update(engine, "{\"speed\":1}", error, sizeof(error))) throw std::runtime_error(error);
        next = std::chrono::steady_clock::now();
        if (!dsh_render_send(client, ("{\"type\":\"input-applied\",\"sequence\":" + std::to_string(sequence) + "}").c_str())) throw std::runtime_error("C input acknowledgement failed");
      }
    }
  } catch (const std::exception& failure) { std::fprintf(stderr, "%s\n", failure.what()); result = 5; }
  PROCESS_MEMORY_COUNTERS memory{};
  if (GetProcessMemoryInfo(GetCurrentProcess(), &memory, sizeof(memory))) {
    std::printf("{\"rssBytes\":%llu,\"peakRssBytes\":%llu,\"frames\":%llu,\"stages\":%s,\"loop\":{\"fields\":[\"ms\",\"acquireMs\",\"submitMs\",\"pollMs\"],\"samples\":[", static_cast<unsigned long long>(memory.WorkingSetSize), static_cast<unsigned long long>(memory.PeakWorkingSetSize), frame, dsh_direct2d_timings_json().c_str());
    for (size_t index = 0; index < loop_samples.size(); ++index) { const auto& row = loop_samples[index]; std::printf("%s[%.4f,%.4f,%.4f,%.4f]", index ? "," : "", row[0], row[1], row[2], row[3]); }
    std::printf("]}}\n");
  }
  shutdown.join(); dsh_render_close(client); factory.destroy(engine); return result;
}
