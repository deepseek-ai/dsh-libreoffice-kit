#ifndef DSH_RENDER_H
#define DSH_RENDER_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
#define DSH_RENDER_PROTOCOL_VERSION 1
#define DSH_RENDER_TEXT_CAPACITY 16384
/** Opaque connected producer; polling may run on a separate thread. */
typedef struct dsh_render_client dsh_render_client;
/** Pool-owned surface; never destroy or retain the borrowed native resource. */
typedef struct dsh_render_surface dsh_render_surface;
/** kind: 0 release/timeout, 1 incoming JSON, -1 closed/error. */
typedef struct dsh_render_event { int kind; char text[DSH_RENDER_TEXT_CAPACITY]; } dsh_render_event;
/** Connect to a private receiver. Blocks until the receiver binds this process. */
dsh_render_client* dsh_render_connect(const char* endpoint, char* error, size_t error_size);
/** Acquire BGRA8 premultiplied top-left pixels; NULL means allocation pending or no credit; poll reports terminal allocation errors. */
dsh_render_surface* dsh_render_acquire(dsh_render_client* client, uint32_t width, uint32_t height);
/** Return a borrowed IOSurfaceRef (macOS) or ID3D11Texture2D* (Windows). */
void* dsh_render_surface_native(dsh_render_surface* surface);
/** Return the borrowed ID3D11Device* used for textures, or NULL on macOS. */
void* dsh_render_device(dsh_render_client* client);
/** Copy CPU BGRA rows. Windows waits for GPU upload completion before returning. */
int dsh_render_write_bgra(dsh_render_surface* surface, const void* pixels, size_t stride);
/** Submit only after GPU writes complete. Surface is unavailable until receiver release. */
int dsh_render_submit(dsh_render_client* client, dsh_render_surface* surface, uint64_t frame_id, const char* metadata_json);
/** Return an acquired, unsubmitted surface to the pool. */
void dsh_render_discard(dsh_render_client* client, dsh_render_surface* surface);
/** Poll and apply release credits. Only one thread may poll at a time. */
int dsh_render_poll(dsh_render_client* client, uint32_t timeout_ms, dsh_render_event* event);
/** Send application JSON to the receiver; never sends pixel bytes. */
int dsh_render_send(dsh_render_client* client, const char* json);
/** Interrupt polling without freeing client. Join polling thread before close. */
void dsh_render_interrupt(dsh_render_client* client);
/** Destroy producer after all its API calls have returned. Receiver references stay valid. */
void dsh_render_close(dsh_render_client* client);
#ifdef __cplusplus
}
#endif
#endif
