#ifndef DSH_FRAME_FORWARDING_ENGINE_H
#define DSH_FRAME_FORWARDING_ENGINE_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/** A borrowed GPU target valid only during render(). Native objects never enter JS. */
typedef struct dsh_frame_forwarding_target {
  void* texture; /* IOSurfaceRef on macOS; ID3D11Texture2D* on Windows. */
  void* shared_handle; /* Borrowed Windows NT handle; NULL on macOS. */
  void* device; /* Borrowed ID3D11Device*; NULL on macOS. */
  uint32_t width, height;
  uint64_t frame_id, input_sequence;
  double time_seconds; /* Monotonic time since this producer was created. */
  void* cancellation_context;
  int (*cancelled)(void*); /* Close or operation deadline; callable from this worker. */
} dsh_frame_forwarding_target;
/** Native engine adapter ABI v1. The factory and its configuration outlive the
 * producer. Every callback runs serially on that producer's native worker.
 * create/destroy own one engine instance; device returns its borrowed D3D11
 * device (or NULL for default/macOS). update receives bounded application JSON.
 * On Windows the SDK owns key 0 around render: queue commands on target.device's
 * immediate context without acquiring the mutex again. Release imported views
 * before returning 1; no completion wait is required. On macOS GPU writes must
 * be complete on return. External devices/import APIs that acquire their own lock
 * use the C surface API instead of this callback. Return 0 with diagnostic text on failure; the producer closes
 * instead of reusing a target whose completion is uncertain. Long-running work
 * must observe target.cancelled. No callback may throw across this C ABI.
 */
typedef struct dsh_frame_forwarding_engine_v1 {
  uint32_t version, size;
  void* configuration;
  void* (*create)(void* configuration, char* error, size_t error_size);
  void (*destroy)(void* engine);
  void* (*device)(void* engine);
  int (*update)(void* engine, const char* json, char* error, size_t error_size);
  int (*render)(void* engine, const dsh_frame_forwarding_target* target, char* error, size_t error_size);
} dsh_frame_forwarding_engine_v1;
/** Surface-free frame information borrowed during prepare(). */
typedef struct dsh_frame_forwarding_frame_info {
  uint32_t width, height;
  uint64_t input_sequence;
  double time_seconds;
  void* cancellation_context;
  int (*cancelled)(void*);
} dsh_frame_forwarding_frame_info;
/** Engine ABI v2: base.version is 2 and base.size is sizeof(dsh_frame_forwarding_engine_v2).
 * The v1 callbacks and ownership rules are unchanged. prepare runs on the same
 * worker before acquiring a surface: 1 declares a changed frame, 0 declares no
 * change, and -1 reports failure with diagnostic text. It must honor cancelled
 * and must not acquire or access a transport surface. A declared change remains
 * pending across credit waits; update may replace that pending application state
 * before render. prepare continues at the stream cadence while credit is held.
 * A successful render consumes the prepared state. Starting or
 * resizing a stream forces one render even when prepare reports no change.
 * Manual surface.render() invokes base.render directly, without prepare.
 */
typedef struct dsh_frame_forwarding_engine_v2 {
  dsh_frame_forwarding_engine_v1 base;
  int (*prepare)(void* engine, const dsh_frame_forwarding_frame_info* frame, char* error, size_t error_size);
} dsh_frame_forwarding_engine_v2;
#ifdef __cplusplus
}
#endif
#endif
