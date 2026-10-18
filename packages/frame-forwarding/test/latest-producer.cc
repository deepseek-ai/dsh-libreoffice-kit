// A continuous producer: its state advances every tick and each frame uses submit_latest, never waiting for credit.
#include "dsh_frame_forwarding.h"
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <vector>
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  char error[256] = {};
  auto client = dsh_frame_forwarding_connect(argv[1], error, sizeof(error));
  if (!client) { std::fprintf(stderr, "%s\n", error); return 3; }
  unsigned long long state = 0, renders = 0, unavailable = 0, frame = 0;
  double slowest = 0;
  std::vector<uint32_t> pixels(64 * 64);
  for (;;) {
    dsh_frame_forwarding_event event{};
    if (dsh_frame_forwarding_poll(client, 1, &event) < 0) break;
    if (event.kind == 1) {
      if (std::strcmp(event.text, "exit") == 0) break;
      if (std::strcmp(event.text, "report") == 0) {
        char report[256];
        std::snprintf(report, sizeof(report), "{\"state\":%llu,\"renders\":%llu,\"unavailable\":%llu,\"slowestSubmitMs\":%.3f}",
          state, renders, unavailable, slowest);
        if (!dsh_frame_forwarding_send(client, report)) return 5;
      }
    }
    ++state;
    auto surface = dsh_frame_forwarding_acquire(client, 64, 64);
    if (!surface) { ++unavailable; continue; }
    std::fill(pixels.begin(), pixels.end(), 0xff000000u | static_cast<uint32_t>(state & 0xffffff));
    char metadata[64];
    std::snprintf(metadata, sizeof(metadata), "{\"state\":%llu}", state);
    if (!dsh_frame_forwarding_write_bgra(surface, pixels.data(), 64 * 4)) return 4;
    const auto started = std::chrono::steady_clock::now();
    if (!dsh_frame_forwarding_submit_latest(client, surface, ++frame, metadata)) return 4;
    slowest = std::max(slowest, std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count());
    ++renders;
  }
  dsh_frame_forwarding_close(client); return 0;
}
