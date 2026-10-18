// Peers of other builds, for mixed-build refusal tests.
// "legacy-producer <tx>": sends a protocol 1 hello without the transferable capability and prints the receiver's answer.
// "future-producer <tx>": sends a transferable hello at protocol version 2 and prints the receiver's answer.
// "legacy-receiver": publishes a channel, prints its TX credential, and answers the first candidate with a ready that
// carries no connection identifier, as receivers that authorize by PID do.
#include "transport.h"
#include <chrono>
#include <cstdio>
#include <cstring>
#include <random>
#include <stdexcept>
#include <string>
using namespace dsh_frame_forwarding;
namespace {
std::string hex(size_t bytes) {
  std::random_device random; std::string text; const char* digits = "0123456789abcdef";
  for (size_t index = 0; index < bytes; ++index) { const auto value = random() & 255; text += digits[value >> 4]; text += digits[value & 15]; }
  return text;
}
int other_producer(const char* tx, uint32_t version, uint32_t capabilities) {
  auto endpoint = parse_endpoint(tx);
  auto channel = connect_channel(endpoint);
  Packet greeting; greeting.kind = hello; greeting.version = version; std::strcpy(greeting.token, endpoint.token.c_str());
  greeting.max_frames = capabilities;
#if defined(_WIN32)
  greeting.max_frames |= hello_keyed_mutex;
#endif
  if (!channel->send(greeting)) throw std::runtime_error("legacy hello failed");
  Received answer;
  for (int attempt = 0; attempt < 100; ++attempt) {
    const auto result = channel->receive(answer, 100);
    if (result < 0) { std::printf("closed\n"); return 0; }
    if (result == 0) continue;
    std::printf("%s %s\n", answer.packet.kind == goodbye ? "goodbye" : answer.packet.kind == ready ? "ready" : "other", answer.packet.text);
    return 0;
  }
  std::printf("timeout\n"); return 0;
}
int legacy_receiver() {
  Endpoint endpoint{process_id(), hex(32), ""};
#if defined(__APPLE__)
  endpoint.name = "ai.deepseek.render." + hex(32);
#else
  endpoint.name = "\\\\.\\pipe\\dsh-render-" + hex(32);
#endif
  auto listener = listen(endpoint, 10000);
  std::printf("1|%u|%s|%s\n", endpoint.pid, endpoint.token.c_str(), endpoint.name.c_str()); std::fflush(stdout);
  Candidate candidate;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
  while (listener->accept(candidate, 100) == 0) if (std::chrono::steady_clock::now() >= deadline) return 5;
  Packet response; response.kind = ready; response.max_frames = 1; response.max_bytes = 16384;
  if (!candidate.channel->send(response)) return 6;
  Received ignored;
  while (std::chrono::steady_clock::now() < deadline && candidate.channel->receive(ignored, 100) >= 0) {}
  return 0;
}
}
int main(int argc, char** argv) {
  try {
    if (argc == 3 && std::strcmp(argv[1], "legacy-producer") == 0) return other_producer(argv[2], DSH_FRAME_FORWARDING_PROTOCOL_VERSION, 0);
    if (argc == 3 && std::strcmp(argv[1], "future-producer") == 0) return other_producer(argv[2], DSH_FRAME_FORWARDING_PROTOCOL_VERSION + 1, hello_transferable);
    if (argc == 2 && std::strcmp(argv[1], "legacy-receiver") == 0) return legacy_receiver();
    return 2;
  } catch (const std::exception& exception) { std::fprintf(stderr, "%s\n", exception.what()); return 4; }
}
