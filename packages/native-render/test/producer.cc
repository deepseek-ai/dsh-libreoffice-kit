#include "dsh_render.h"
#include <cstdio>
#include <cstring>
#include <vector>
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  char error[256] = {};
  auto client = dsh_render_connect(argv[1], error, sizeof(error));
  if (!client) { std::fprintf(stderr, "%s\n", error); return 3; }
  uint64_t frame = 1;
  bool requested = true;
  while (true) {
    if (requested) {
      auto surface = dsh_render_acquire(client, 64, 64);
      if (surface) {
        std::vector<uint32_t> pixels(64 * 64, 0xff3366cc);
        if (!dsh_render_write_bgra(surface, pixels.data(), 64 * 4) || !dsh_render_submit(client, surface, frame++, "{\"tile\":\"test\"}")) return 4;
        requested = false;
      }
    }
    dsh_render_event event{};
    if (dsh_render_poll(client, 100, &event) < 0) break;
    if (event.kind == 1) {
      if (std::strcmp(event.text, "exit") == 0) break;
      if (std::strcmp(event.text, "render") == 0) requested = true;
      if (std::strcmp(event.text, "ack") == 0) dsh_render_send(client, "{\"applied\":1}");
    }
  }
  dsh_render_close(client); return 0;
}
