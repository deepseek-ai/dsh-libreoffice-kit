#include <cstdio>
#include <cstring>
#include <memory>
#include <string>

// HANDOFF_PLATFORM
namespace wgpu {
enum class Status { Success, Error };
struct SharedTextureMemoryEndAccessState {};
}
struct Context {
  bool failed = false;
  bool lost = false;
  bool completion = true;
  int waits = 0;
  std::string events;
  struct Device {
    Context* owner;
    Context* Get() { return owner; }
  } device{this};
};
namespace dawn::native { bool IsDeviceLost(Context* context) { return context->lost; } }
bool completed(Context& context) { ++context.waits; context.events += "wait;"; return context.completion; }
void errorText(char* output, size_t size, const char* message) {
  if (output && size) std::snprintf(output, size, "%s", message);
}
struct Texture {
  Context* context;
  void Destroy() { context->events += "destroy;"; }
  void operator=(std::nullptr_t) { context->events += "texture-release;"; }
};
struct Memory {
  Context* context;
  bool ended = true;
  wgpu::Status EndAccess(Texture&, wgpu::SharedTextureMemoryEndAccessState*) {
    context->events += "end;";
    return ended ? wgpu::Status::Success : wgpu::Status::Error;
  }
  void operator=(std::nullptr_t) { context->events += "memory-release;"; }
};
struct DshWebGPUFrame {
  std::shared_ptr<Context> context = std::make_shared<Context>();
  bool active = true;
  int allocation = 1;
  int* surface = &allocation;
  Texture texture{context.get()};
  Memory memory{context.get()};
};
// HANDOFF_FUNCTION
int main() {
#if defined(_WIN32)
  constexpr int waits = 0;
  const char* expected = "end;destroy;texture-release;memory-release;";
#else
  constexpr int waits = 1;
  const char* expected = "end;wait;destroy;texture-release;memory-release;";
#endif
  for (int scenario = 0; scenario < 4; ++scenario) {
    DshWebGPUFrame frame;
    frame.memory.ended = scenario != 1;
    frame.context->lost = scenario == 2;
    frame.context->completion = scenario != 3;
    const bool success = scenario == 0 || (scenario == 3 && waits == 0);
    char error[128]{};
    if (finish(&frame, error, sizeof(error)) != success) return 10 + scenario;
    if (frame.active || frame.context->waits != waits || frame.context->events != expected) return 20 + scenario;
    if (frame.context->failed == success || (frame.surface != nullptr) != success) return 30 + scenario;
    if ((std::strlen(error) == 0) != success) return 40 + scenario;
    // Consuming a handoff twice must not wait, release access, or return its allocation again.
    if (finish(&frame, error, sizeof(error)) || frame.context->events != expected) return 50 + scenario;
  }
}
