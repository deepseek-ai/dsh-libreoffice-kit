// Test-only synchronous readback of an IOSurface retained by the calling receiver.
#include <node_api.h>
#include <IOSurface/IOSurface.h>
#include <cstdint>
#include <cstring>

static napi_value fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

static napi_value inspect(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t argc = 3, length = 0;
  void* handle = nullptr;
  uint32_t width = 0, height = 0;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_buffer_info(env, args[0], &handle, &length) != napi_ok || length != sizeof(uintptr_t) ||
      napi_get_value_uint32(env, args[1], &width) != napi_ok ||
      napi_get_value_uint32(env, args[2], &height) != napi_ok ||
      !width || !height || width > 8192 || height > 8192)
    return fail(env, "Expected a retained IOSurface handle and valid dimensions");

  uintptr_t native = 0;
  std::memcpy(&native, handle, sizeof(native));
  auto surface = reinterpret_cast<IOSurfaceRef>(native);
  const size_t rowBytes = static_cast<size_t>(width) * 4;
  if (!surface || IOSurfaceGetWidth(surface) != width || IOSurfaceGetHeight(surface) != height ||
      IOSurfaceGetBytesPerElement(surface) != 4 || IOSurfaceGetBytesPerRow(surface) < rowBytes ||
      IOSurfaceGetPixelFormat(surface) != 0x42475241)
    return fail(env, "Retained IOSurface format or dimensions differ");

  void* pixels = nullptr;
  napi_value result;
  if (napi_create_buffer(env, rowBytes * height, &pixels, &result) != napi_ok)
    return fail(env, "Cannot allocate IOSurface readback buffer");
  if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess)
    return fail(env, "Cannot lock retained IOSurface");
  const auto* source = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface));
  if (source) {
    const size_t stride = IOSurfaceGetBytesPerRow(surface);
    for (uint32_t y = 0; y < height; ++y)
      std::memcpy(static_cast<uint8_t*>(pixels) + y * rowBytes, source + y * stride, rowBytes);
  }
  const auto unlocked = IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
  if (!source || unlocked != kIOReturnSuccess)
    return fail(env, "Cannot read or unlock retained IOSurface");
  return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value function;
  if (napi_create_function(env, "inspect", NAPI_AUTO_LENGTH, inspect, nullptr, &function) != napi_ok ||
      napi_set_named_property(env, exports, "inspect", function) != napi_ok)
    return fail(env, "Cannot initialize IOSurface observer");
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
