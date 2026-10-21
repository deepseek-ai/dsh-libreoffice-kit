// Peers of other builds, for mixed-build refusal tests.
// "legacy-producer <tx>": sends a protocol 1 hello without the transferable capability and prints the receiver's answer.
// "transferable-producer <tx>": sends a transferable hello without producer-local handles, as 0.2.2 producers do, and
// prints the receiver's answer.
// "future-producer <tx>": sends a current hello at protocol version 2 and prints the receiver's answer.
// "legacy-receiver": publishes a channel, prints its TX credential, and answers the first candidate with a ready that
// carries no connection identifier, as receivers that authorize by PID do.
// "unechoing-receiver": the same with a connection identifier and no capability echo, as 0.2.2 receivers answer.
// On Windows:
// "forged-producer <tx> <handle>": connects as a current producer and sends a frame naming <handle>, a value that is not
// a handle of its own process, then prints whether the receiver closed the connection.
// "sentinel-receiver": opens many events so its sentinel event has a value no small producer uses, prints its TX
// credential and that value, accepts one producer, and prints whether its first packet was refused as a foreign handle
// and whether the sentinel survived.
#include "transport.h"
#include <chrono>
#include <cstdio>
#include <cstring>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>
#if defined(_WIN32)
#define NOMINMAX
#include <windows.h>
#endif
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
Endpoint published() {
  Endpoint endpoint{process_id(), hex(32), ""};
#if defined(__APPLE__)
  endpoint.name = "ai.deepseek.render." + hex(32);
#else
  endpoint.name = "\\\\.\\pipe\\dsh-render-" + hex(32);
#endif
  return endpoint;
}
int legacy_receiver(bool connection) {
  auto endpoint = published();
  auto listener = listen(endpoint, 10000);
  std::printf("1|%u|%s|%s\n", endpoint.pid, endpoint.token.c_str(), endpoint.name.c_str()); std::fflush(stdout);
  Candidate candidate;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
  while (listener->accept(candidate, 100) == 0) if (std::chrono::steady_clock::now() >= deadline) return 5;
  Packet response; response.kind = ready; response.max_frames = 1; response.max_bytes = 16384;
  if (connection) std::strcpy(response.token, "1");
  if (!candidate.channel->send(response)) return 6;
  Received ignored;
  while (std::chrono::steady_clock::now() < deadline && candidate.channel->receive(ignored, 100) >= 0) {}
  return 0;
}
#if defined(_WIN32)
int forged_producer(const char* tx, const char* handle) {
  const auto value = static_cast<uintptr_t>(std::stoull(handle, nullptr, 0));
  DWORD flags = 0;
  if (GetHandleInformation(reinterpret_cast<HANDLE>(value), &flags)) { std::printf("own-handle\n"); return 7; }
  auto endpoint = parse_endpoint(tx);
  auto channel = connect_channel(endpoint);
  Packet greeting; greeting.kind = hello; std::strcpy(greeting.token, endpoint.token.c_str());
  greeting.max_frames = hello_keyed_mutex | hello_transferable | hello_producer_local_handles;
  if (!channel->send(greeting)) throw std::runtime_error("hello failed");
  Received answer;
  int result = 0;
  for (int attempt = 0; attempt < 100 && (result = channel->receive(answer, 100)) == 0; ++attempt) {}
  if (result != 1 || answer.packet.kind != ready || !parse_connection(answer.packet.token)) throw std::runtime_error("handshake failed");
  channel->bind_connection(parse_connection(answer.packet.token));
  Packet forged; forged.kind = frame; forged.frame_id = 1; forged.allocation_id = 1; forged.width = 16; forged.height = 16; forged.stride = 64;
  std::strcpy(forged.text, "{}");
  if (!channel->send(forged, value)) throw std::runtime_error("frame failed");
  for (int attempt = 0; attempt < 100; ++attempt) {
    result = channel->receive(answer, 100);
    if (result < 0) { std::printf("closed\n"); return 0; }
  }
  std::printf("open\n"); return 0;
}
int sentinel_receiver() {
  std::vector<HANDLE> padding;
  for (int index = 0; index < 4096; ++index) padding.push_back(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  HANDLE sentinel = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!sentinel) return 5;
  auto endpoint = published();
  auto listener = listen(endpoint, 10000);
  std::printf("1|%u|%s|%s 0x%llx\n", endpoint.pid, endpoint.token.c_str(), endpoint.name.c_str(),
    static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(sentinel)));
  std::fflush(stdout);
  Candidate candidate;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
  while (listener->accept(candidate, 100) == 0) if (std::chrono::steady_clock::now() >= deadline) return 6;
  Packet response; response.kind = ready; response.max_frames = 1; response.max_bytes = 16384;
  response.stride = candidate.hello.packet.max_frames & hello_capabilities;
  std::strcpy(response.token, "1");
  if (!candidate.channel->send(response)) return 7;
  candidate.channel->bind_connection(1);
  Received packet;
  int result = 0;
  while ((result = candidate.channel->receive(packet, 100)) == 0) if (std::chrono::steady_clock::now() >= deadline) return 8;
  release_resource(packet.resource);
  DWORD flags = 0;
  const bool valid = GetHandleInformation(sentinel, &flags) && WaitForSingleObject(sentinel, 0) == WAIT_TIMEOUT;
  std::printf("%s %s\n", result < 0 && candidate.channel->invalid_resource() ? "refused" : "accepted", valid ? "sentinel-valid" : "sentinel-lost");
  CloseHandle(sentinel);
  for (auto event : padding) if (event) CloseHandle(event);
  return 0;
}
#endif
}
int main(int argc, char** argv) {
  try {
    constexpr uint32_t current = hello_transferable | hello_producer_local_handles;
    if (argc == 3 && std::strcmp(argv[1], "legacy-producer") == 0) return other_producer(argv[2], DSH_FRAME_FORWARDING_PROTOCOL_VERSION, 0);
    if (argc == 3 && std::strcmp(argv[1], "transferable-producer") == 0)
      return other_producer(argv[2], DSH_FRAME_FORWARDING_PROTOCOL_VERSION, hello_transferable);
    if (argc == 3 && std::strcmp(argv[1], "future-producer") == 0) return other_producer(argv[2], DSH_FRAME_FORWARDING_PROTOCOL_VERSION + 1, current);
    if (argc == 2 && std::strcmp(argv[1], "legacy-receiver") == 0) return legacy_receiver(false);
    if (argc == 2 && std::strcmp(argv[1], "unechoing-receiver") == 0) return legacy_receiver(true);
#if defined(_WIN32)
    if (argc == 4 && std::strcmp(argv[1], "forged-producer") == 0) return forged_producer(argv[2], argv[3]);
    if (argc == 2 && std::strcmp(argv[1], "sentinel-receiver") == 0) return sentinel_receiver();
#endif
    return 2;
  } catch (const std::exception& exception) { std::fprintf(stderr, "%s\n", exception.what()); return 4; }
}
