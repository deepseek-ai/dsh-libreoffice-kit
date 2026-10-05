// Private receiver build fails one handle Buffer allocation after delivering an owned frame.
#include <node_api.h>
static napi_status fault_create_buffer_copy(napi_env env, size_t size, const void* data, void** copied, napi_value* result) {
  static unsigned calls = 0;
  if (++calls == 2) return napi_generic_failure;
  return napi_create_buffer_copy(env, size, data, copied, result);
}
#define napi_create_buffer_copy fault_create_buffer_copy
#include "../src/receiver.cc"
