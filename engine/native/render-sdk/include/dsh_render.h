#ifndef DSH_RENDER_H
#define DSH_RENDER_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
#define DSH_RENDER_PROTOCOL_VERSION 1
#define DSH_RENDER_TEXT_CAPACITY 16384
/** Opaque connected producer. One thread may poll while another acquires, writes,
 * submits or discards. Callers must serialize use of the same graphics context.
 */
typedef struct dsh_render_client dsh_render_client;
/** Pool-owned surface. Borrowed resources and imported objects are usable only
 * during the acquisition; never destroy the SDK-owned resource.
 */
typedef struct dsh_render_surface dsh_render_surface;
/** kind: 0 credit/timeout, 1 incoming JSON, -1 closed/error.
 * Terminal events carry diagnostic text when available.
 */
typedef struct dsh_render_event { int kind; char text[DSH_RENDER_TEXT_CAPACITY]; } dsh_render_event;
/** Connect to a private receiver. Blocks until the receiver binds this process. */
dsh_render_client* dsh_render_connect(const char* endpoint, char* error, size_t error_size);
/** Acquire BGRA8 premultiplied top-left pixels; NULL means allocation pending or no credit; poll reports terminal allocation errors. */
dsh_render_surface* dsh_render_acquire(dsh_render_client* client, uint32_t width, uint32_t height);
/** Borrow an IOSurfaceRef (macOS) or ID3D11Texture2D* (Windows) while acquired.
 * Complete GPU writes and release imported objects/views before submit or discard.
 */
void* dsh_render_surface_native(dsh_render_surface* surface);
/** Borrow the Windows shared NT handle while this surface is acquired; NULL on macOS.
 * Do not close the borrowed handle. Imported GPU objects must finish writes and be
 * released before submitting or discarding the acquisition.
 */
void* dsh_render_surface_shared_handle(dsh_render_surface* surface);
/** Return the ID3D11Device* borrowed until client close, or NULL on macOS.
 * External GPU imports must use the same adapter as this device.
 */
void* dsh_render_device(dsh_render_client* client);
/** Copy CPU BGRA rows; return 1 on success, 0 on failure.
 * Windows confirms GPU upload completion before returning success.
 */
int dsh_render_write_bgra(dsh_render_surface* surface, const void* pixels, size_t stride);
/** Submit only after GPU writes complete and imported objects/views are released.
 * frame_id must be 1..9007199254740991 and unique among outstanding submissions.
 * Return 1 on submission; the surface cannot be reused until it is reacquired.
 * Return 0 on failure; a valid acquisition stays with the caller for retry or discard.
 */
int dsh_render_submit(dsh_render_client* client, dsh_render_surface* surface, uint64_t frame_id, const char* metadata_json);
/** Return an acquired, unsubmitted surface after GPU writes complete and imported
 * objects/views are released. If completion is unknown, terminate the connection
 * instead of discarding; discard makes the surface immediately reusable.
 */
void dsh_render_discard(dsh_render_client* client, dsh_render_surface* surface);
/** Poll and apply credits; return event->kind. Only one thread may poll at a time.
 * A negative result ends processing; preserve any diagnostic text before closing.
 */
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
