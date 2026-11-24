// Linux native engines are raster-only: the frame-forwarding SDK has transports only for
// macOS (IOSurface) and Windows (D3D11). The editor still advertises its protocol versions
// and returns raster pixels over stdio; a request for shared output fails at connection,
// so no other entry point can be reached with a client.
#include "dsh_frame_forwarding.h"

#include <cstdio>

namespace {
dsh_frame_forwarding_client* unavailable(char* error, size_t error_size)
{
    if (error && error_size)
        std::snprintf(error, error_size, "%s", "frame-forwarding-unavailable: this engine platform has no shared-texture transport");
    return nullptr;
}
}

extern "C" {
dsh_frame_forwarding_client* dsh_frame_forwarding_connect(const char*, char* error, size_t error_size)
{ return unavailable(error, error_size); }
dsh_frame_forwarding_client* dsh_frame_forwarding_connect_with_device(const char*, void*, char* error, size_t error_size)
{ return unavailable(error, error_size); }
dsh_frame_forwarding_client* dsh_frame_forwarding_connect_with_options(const char*, const dsh_frame_forwarding_connect_options*,
    char* error, size_t error_size)
{ return unavailable(error, error_size); }
dsh_frame_forwarding_surface* dsh_frame_forwarding_acquire(dsh_frame_forwarding_client*, uint32_t, uint32_t) { return nullptr; }
void* dsh_frame_forwarding_surface_native(dsh_frame_forwarding_surface*) { return nullptr; }
void* dsh_frame_forwarding_surface_shared_handle(dsh_frame_forwarding_surface*) { return nullptr; }
void* dsh_frame_forwarding_device(dsh_frame_forwarding_client*) { return nullptr; }
void* dsh_frame_forwarding_surface_keyed_mutex(dsh_frame_forwarding_surface*) { return nullptr; }
int dsh_frame_forwarding_write_bgra(dsh_frame_forwarding_surface*, const void*, size_t) { return 0; }
int dsh_frame_forwarding_write_bgra_with_timeout(dsh_frame_forwarding_surface*, const void*, size_t, uint32_t) { return 0; }
int dsh_frame_forwarding_submit(dsh_frame_forwarding_client*, dsh_frame_forwarding_surface*, uint64_t, const char*) { return 0; }
int dsh_frame_forwarding_submit_latest(dsh_frame_forwarding_client*, dsh_frame_forwarding_surface*, uint64_t, const char*) { return 0; }
int dsh_frame_forwarding_trim(dsh_frame_forwarding_client*) { return 0; }
void dsh_frame_forwarding_discard(dsh_frame_forwarding_client*, dsh_frame_forwarding_surface*) {}
int dsh_frame_forwarding_poll(dsh_frame_forwarding_client*, uint32_t, dsh_frame_forwarding_event* event)
{
    if (event) { event->kind = -1; event->text[0] = '\0'; }
    return -1;
}
int dsh_frame_forwarding_send(dsh_frame_forwarding_client*, const char*) { return 0; }
void dsh_frame_forwarding_interrupt(dsh_frame_forwarding_client*) {}
void dsh_frame_forwarding_close(dsh_frame_forwarding_client*) {}
}
