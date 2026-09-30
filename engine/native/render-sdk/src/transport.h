#pragma once
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include "dsh_render.h"
namespace dsh_render {
constexpr uint32_t magic = 0x44535231;
enum Kind : uint32_t { hello = 1, ready, frame, release, message, goodbye, allocate, allocated, deallocate };
struct Packet {
  uint32_t marker = magic, version = DSH_RENDER_PROTOCOL_VERSION, kind = 0;
  uint32_t width = 0, height = 0, stride = 0, max_frames = 0;
  uint64_t frame_id = 0, allocation_id = 0, max_bytes = 0, resource = 0;
  char token[65] = {};
  char text[DSH_RENDER_TEXT_CAPACITY] = {};
};
struct Received { Packet packet; uint32_t pid = 0; uintptr_t resource = 0; };
/** A private single-peer channel. receive returns 1 data, 0 timeout, -1 closed/error. */
class Channel {
 public:
  virtual ~Channel() = default;
  virtual int receive(Received&, uint32_t timeout_ms) = 0;
  virtual bool send(const Packet&, uintptr_t resource = 0) = 0;
  virtual void interrupt() = 0;
  virtual uint32_t peer_pid() const = 0;
};
struct Endpoint { uint32_t pid; std::string token, name; };
Endpoint parse_endpoint(const std::string& value);
std::unique_ptr<Channel> listen_channel(Endpoint& endpoint);
std::unique_ptr<Channel> connect_channel(const Endpoint& endpoint);
uint32_t process_id();
uintptr_t receive_resource(Received& received);
void release_resource(uintptr_t resource);
void clear_validation_device();
uint64_t resource_bytes(uintptr_t resource);
bool resource_dimensions(uintptr_t resource, uint32_t width, uint32_t height, uint32_t stride, std::string& diagnostic, std::string& adapter);
}
