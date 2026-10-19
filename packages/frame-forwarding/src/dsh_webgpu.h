#ifndef DSH_WEBGPU_H
#define DSH_WEBGPU_H
/* Internal Graphite texture adapter; not part of the public frame-forwarding SDK. */
#include "dsh_frame_forwarding.h"
#include <webgpu/webgpu.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct DshWebGPUContext DshWebGPUContext;
typedef struct DshWebGPUFrame DshWebGPUFrame;
/** Borrowed native Dawn objects. Release producer-owned references before destroying
 * the context; the SDK owns these references. No object crosses a process boundary. */
typedef struct DshWebGPUObjects {
  WGPUInstance instance;
  WGPUAdapter adapter;
  WGPUDevice device;
  WGPUQueue queue;
} DshWebGPUObjects;
/** Create a hardware Metal/D3D12 context independently of a display connection.
 * descriptor may be NULL. Required shared-memory features are added by the SDK.
 * Caller callbacks retain their ordinary WebGPU semantics. Returns NULL on error. */
DshWebGPUContext* dsh_webgpu_create_context(const WGPUDeviceDescriptor* descriptor,
  DshWebGPUObjects* objects, char* error, size_t error_size);
/** Borrow an exclusive BGRA8 premultiplied display texture. Returns 1 when ready,
 * 0 while credits are pending, -1 on error. Poll client through dsh_frame_forwarding_poll;
 * this adapter never consumes application control messages. Serialize context calls.
 * client must outlive every frame acquired from it. */
int dsh_webgpu_acquire(DshWebGPUContext* context, dsh_frame_forwarding_client* client,
  uint32_t width, uint32_t height, DshWebGPUFrame** frame, char* error, size_t error_size);
/** Borrow the current texture; NULL after publish/discard. Supports RenderAttachment,
 * TextureBinding, CopySrc and CopyDst. Retained texture/views expire at handoff. */
WGPUTexture dsh_webgpu_texture(DshWebGPUFrame* frame);
/** Publish submitted GPU writes, consuming texture access even on failure.
 * Windows uses Dawn's keyed-mutex submission and closes shared access without an
 * explicit completion wait. macOS waits for GPU completion. Submit all recordings
 * and release renderer wrappers before calling. Dawn queue submission may block
 * while acquiring a texture still used by another device.
 * Returns 1 on success, 0 on failure; release_frame remains required. */
int dsh_webgpu_publish(DshWebGPUFrame* frame, uint64_t frame_id,
  const char* metadata_json, char* error, size_t error_size);
/** Publish like dsh_webgpu_publish through dsh_frame_forwarding_submit_latest: the frame is
 * sent or queued without waiting for receiver credit. */
int dsh_webgpu_publish_latest(DshWebGPUFrame* frame, uint64_t frame_id,
  const char* metadata_json, char* error, size_t error_size);
/** Cancel shared access using the same synchronization as publish.
 * Returns 1 on success, 0 on failure. Failed handoff or device loss quarantines the
 * allocation until the client is closed. */
int dsh_webgpu_discard(DshWebGPUFrame* frame, char* error, size_t error_size);
/** Dispose the lease; an active lease is cancelled. No context/client call may race. */
void dsh_webgpu_release_frame(DshWebGPUFrame* frame);
/** Release SDK context ownership. Outstanding frames retain the device; consumers'
 * imported images are owned by the existing DSH release protocol. */
void dsh_webgpu_destroy_context(DshWebGPUContext* context);
#ifdef __cplusplus
}
#endif
#endif
