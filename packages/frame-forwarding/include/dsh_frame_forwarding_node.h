#ifndef DSH_FRAME_FORWARDING_NODE_H
#define DSH_FRAME_FORWARDING_NODE_H
#include <node_api.h>
#include "dsh_frame_forwarding_engine.h"
/** Shared type tag for engine objects produced by cooperating native addons. */
static const napi_type_tag dsh_frame_forwarding_engine_tag = {0xe1910c31bb654d4aULL, 0x9c30d42b2c88ee15ULL};
/** Export a native engine factory as an opaque JS object. The descriptor and its
 * configuration must remain alive until finalize runs. The producer retains the
 * object through native teardown. The addon supplying callbacks must remain
 * loaded for the object's lifetime. No graphics work runs in this helper.
 */
static inline napi_status dsh_frame_forwarding_export_engine(napi_env env, dsh_frame_forwarding_engine_v1* factory,
    napi_finalize finalize, void* hint, napi_value* result) {
  napi_status status = napi_create_object(env, result);
  if (status == napi_ok) status = napi_wrap(env, *result, factory, finalize, hint, NULL);
  if (status == napi_ok) {
    status = napi_type_tag_object(env, *result, &dsh_frame_forwarding_engine_tag);
    if (status != napi_ok) { void* removed = NULL; napi_remove_wrap(env, *result, &removed); }
  }
  return status;
}
/** Export v2 with the same descriptor, configuration, and addon lifetime as v1. */
static inline napi_status dsh_frame_forwarding_export_engine_v2(napi_env env, dsh_frame_forwarding_engine_v2* factory,
    napi_finalize finalize, void* hint, napi_value* result) {
  return dsh_frame_forwarding_export_engine(env, &factory->base, finalize, hint, result);
}
#endif
