// Direct2D scene shared by the native and Node producer examples.
#ifndef DSH_DIRECT2D_SCENE_H
#define DSH_DIRECT2D_SCENE_H
#define NOMINMAX
#include <d2d1_1.h>
#include <d3d11_4.h>
#include <wrl/client.h>
#include <cstdint>
#include <string>
#include "dsh_render_engine.h"
#ifdef DSH_D2D_DIAGNOSTIC
/** Bounded raw stage timings, available only in diagnostic builds. */
std::string dsh_direct2d_timings_json();
#endif

/** Owns one device context, used only by its producer's rendering thread. */
class Direct2DScene {
 public:
  bool initialize(ID3D11Device* device, std::string& error);
  /** Queue GPU writes and detach the target; the caller owns key 0 for this call. */
  bool render(ID3D11Texture2D* texture, uint32_t width, uint32_t height,
              uint64_t revision, uint64_t input_sequence, const dsh_render_target& cancellation, std::string& error, bool cube = false);

 private:
  Microsoft::WRL::ComPtr<ID2D1DeviceContext> context_;
  Microsoft::WRL::ComPtr<ID2D1Factory1> factory_;
  Microsoft::WRL::ComPtr<ID2D1SolidColorBrush> brush_;
};
#endif
