// Factory shared by the Node addon and test-only C ABI runner.
#ifndef DSH_DIRECT2D_ENGINE_H
#define DSH_DIRECT2D_ENGINE_H
#include "dsh_render_engine.h"
/** preference is high, low, or a hexadecimal high:low adapter LUID; retain it until engine creation. */
dsh_render_engine_v1 dsh_direct2d_factory(const char* preference, bool cube = false);
#endif
