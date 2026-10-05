#pragma once
#if defined(_WIN32)
#include "transport.h"
namespace dsh_render {
struct WindowRect { int32_t x = 0, y = 0, width = 0, height = 0; };
struct WindowGeometry { WindowRect rect, clip; bool visible = false; };
struct WindowState { uintptr_t handle = 0; bool visible = false; std::string adapter; uint64_t revision = 0; };
struct NativeWindow;
struct WindowSwapchain;
/** Created, positioned and destroyed only on the parent window's UI thread. */
std::shared_ptr<NativeWindow> window_create(uintptr_t parent, std::function<void()> wake, std::function<void()> stop);
void window_geometry(const std::shared_ptr<NativeWindow>& window, const WindowGeometry& geometry);
WindowState window_state(const std::shared_ptr<NativeWindow>& window);
/** GPU helpers run serially on the receiver worker and never wait for the UI thread to join it. */
bool window_swapchain(uintptr_t window, const std::shared_ptr<RelayTexture>& image,
    uint32_t width, uint32_t height, std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic);
uintptr_t window_latency_event(const std::shared_ptr<WindowSwapchain>& swapchain);
uintptr_t window_occlusion_event(const std::shared_ptr<WindowSwapchain>& swapchain);
int window_occlusion_test(const std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic);
bool window_factory_current(const std::shared_ptr<WindowSwapchain>& swapchain);
bool window_flip_complete(const std::shared_ptr<WindowSwapchain>& swapchain);
bool window_copy(const std::shared_ptr<WindowSwapchain>& swapchain, const std::shared_ptr<RelayTexture>& image, std::string& diagnostic);
/** Returns 1 after Present accepts the image, 0 for occlusion, -1 on failure. */
int window_present(const std::shared_ptr<WindowSwapchain>& swapchain, std::string& diagnostic);
/** PNG encoding maps an already completed, receiver-owned staging image. */
int window_png(const std::shared_ptr<RelayReadback>& staging, uint32_t width, uint32_t height,
    std::vector<uint8_t>& png, std::string& diagnostic);
}
#endif
