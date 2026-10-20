// Separate-process producer for transport tests: connects with the TX credential in argv[1], optionally within the
// timeout in argv[2] milliseconds, submits a 64x64 frame per "render", answers "ack", and returns its idle surfaces on
// "trim" before answering. It writes "connected" to stdout once ready and the connection error to stderr.
#include "dsh_frame_forwarding.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
int main(int argc, char** argv) {
  if (argc != 2 && argc != 3) return 2;
  char error[256] = {};
  dsh_frame_forwarding_client* client;
  if (argc == 3) {
    dsh_frame_forwarding_connect_options options{};
    options.timeout_ms = static_cast<uint32_t>(std::strtoul(argv[2], nullptr, 10));
    client = dsh_frame_forwarding_connect_with_options(argv[1], &options, error, sizeof(error));
  } else client = dsh_frame_forwarding_connect(argv[1], error, sizeof(error));
  if (!client) { std::fprintf(stderr, "%s\n", error); return 3; }
  std::printf("connected\n"); std::fflush(stdout);
  uint64_t frame = 1;
  bool requested = true;
  while (true) {
    if (requested) {
      auto surface = dsh_frame_forwarding_acquire(client, 64, 64);
      if (surface) {
        std::vector<uint32_t> pixels(64 * 64, 0xff3366cc);
        if (!dsh_frame_forwarding_write_bgra(surface, pixels.data(), 64 * 4) || !dsh_frame_forwarding_submit(client, surface, frame++, "{\"tile\":\"test\"}")) return 4;
        requested = false;
      }
    }
    dsh_frame_forwarding_event event{};
    if (dsh_frame_forwarding_poll(client, 100, &event) < 0) break;
    if (event.kind == 1) {
      if (std::strcmp(event.text, "exit") == 0) break;
      if (std::strcmp(event.text, "render") == 0) requested = true;
      if (std::strcmp(event.text, "ack") == 0) dsh_frame_forwarding_send(client, "{\"applied\":1}");
      if (std::strcmp(event.text, "trim") == 0 && dsh_frame_forwarding_trim(client)) dsh_frame_forwarding_send(client, "{\"trimmed\":1}");
    }
  }
  dsh_frame_forwarding_close(client); return 0;
}
