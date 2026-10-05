#pragma once
#include "dsh_render.h"

/** Private polling variant: distinguish a received credit from a timeout without
 * changing the public event kinds. Only one thread may poll a client.
 */
extern "C" int dsh_render_poll_activity(dsh_render_client* client, uint32_t timeout_ms,
    dsh_render_event* event, bool* received_packet);
