// Process-local Graphite rendering for native document and slideshow output.
#pragma once
#include <SkImage.h>
#include <SkSurface.h>
#include <webgpu/webgpu.h>
class VirtualDevice;
class SkiaSalGraphicsImpl;
namespace office_graphite {
void initialize(WGPUInstance instance, WGPUDevice device, WGPUQueue queue, size_t cacheBytes);
void shutdown();
bool enabled();
bool isGraphite(const sk_sp<SkImage>& image);
sk_sp<SkSurface> createSurface(const SkImageInfo& info, const SkSurfaceProps* properties);
sk_sp<SkSurface> wrapTexture(WGPUTexture texture);
bool flush(bool wait);
bool healthy();
void deviceLost();
// Called only on the VCL thread; detaches pending canvases from a failed recorder.
void retireLostDevice();
sk_sp<SkImage> rasterImage(sk_sp<SkImage> image);
bool readSurface(sk_sp<SkSurface> surface, SkBitmap& bitmap);
void observeSnapshot(const SkSurface* surface);
void report();
// A binding changes only this device; intermediate document devices keep their own targets.
class Target {
    SkiaSalGraphicsImpl* implementation = nullptr;
public:
    Target(VirtualDevice& device, WGPUTexture texture);
    ~Target();
    Target(const Target&) = delete;
    Target& operator=(const Target&) = delete;
    void finish();
};
}
