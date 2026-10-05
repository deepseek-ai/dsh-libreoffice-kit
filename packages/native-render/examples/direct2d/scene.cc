// A continuously animated native vector scene; no per-frame JavaScript pixels.
#include "scene.h"
#include <dxgi.h>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <algorithm>
#ifdef DSH_D2D_DIAGNOSTIC
#include <array>
#include <mutex>
#include <vector>
namespace {
std::mutex timings_mutex;
std::vector<std::array<double, 4>> timings;
using Clock = std::chrono::steady_clock;
double ms(Clock::duration elapsed) { return std::chrono::duration<double, std::milli>(elapsed).count(); }
}
std::string dsh_direct2d_timings_json() {
  std::lock_guard<std::mutex> lock(timings_mutex);
  std::string json = "{\"fields\":[\"revision\",\"startMs\",\"importMs\",\"drawCpuMs\"],\"samples\":[";
  char buffer[256];
  for (size_t index = 0; index < timings.size(); ++index) {
    const auto& row = timings[index];
    std::snprintf(buffer, sizeof(buffer), "%s[%.0f,%.4f,%.4f,%.4f]", index ? "," : "", row[0], row[1], row[2], row[3]);
    json += buffer;
  }
  return json + "]}";
}
#endif
using Microsoft::WRL::ComPtr;

static bool checked(HRESULT result, const char* operation, std::string& error) {
  if (SUCCEEDED(result)) return true;
  char message[128];
  std::snprintf(message, sizeof(message), "%s failed (0x%08lx)", operation, static_cast<unsigned long>(result));
  error = message;
  return false;
}

bool Direct2DScene::initialize(ID3D11Device* device, std::string& error) {
  ComPtr<IDXGIDevice> dxgi;
  if (!checked(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Query IDXGIDevice", error)) return false;
  D2D1_FACTORY_OPTIONS options{};
  if (!checked(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, options, factory_.GetAddressOf()), "D2D1CreateFactory", error)) return false;
  ComPtr<ID2D1Device> d2d;
  if (!checked(factory_->CreateDevice(dxgi.Get(), &d2d), "CreateDevice", error)
      || !checked(d2d->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &context_), "CreateDeviceContext", error)) return false;
  return checked(context_->CreateSolidColorBrush(D2D1::ColorF(1.f, 1.f, 1.f), &brush_), "CreateSolidColorBrush", error);
}

bool Direct2DScene::render(ID3D11Texture2D* texture, uint32_t width, uint32_t height,
                          uint64_t revision, uint64_t input_sequence, const dsh_render_target& cancellation, std::string& error, bool cube) {
#ifdef DSH_D2D_TIMINGS
  const auto started = Clock::now();
#endif
  ComPtr<IDXGISurface> surface;
  if (!checked(texture->QueryInterface(IID_PPV_ARGS(&surface)), "Query IDXGISurface", error)) return false;
  const auto properties = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
      D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED));
  ComPtr<ID2D1Bitmap1> target;
  if (!checked(context_->CreateBitmapFromDxgiSurface(surface.Get(), properties, &target), "CreateBitmapFromDxgiSurface", error)) return false;
  context_->SetTarget(target.Get());
#ifdef DSH_D2D_TIMINGS
  const auto imported = Clock::now();
#endif
  context_->BeginDraw();
  context_->Clear(D2D1::ColorF(0.025f, 0.04f, 0.075f, 1.f));
  const float unit = static_cast<float>(height) / 1080.f;
  const float angle = static_cast<float>(revision % 720) * 0.00872664626f;
  if (cube) {
    // Native perspective projection and depth ordering; Direct2D rasterizes the faces on the GPU.
    struct Point { float x, y, z; } points[8];
    const float phase = angle;
    const float cy = std::cos(phase), sy = std::sin(phase), cx = std::cos(phase * 0.7f), sx = std::sin(phase * 0.7f);
    for (unsigned vertex = 0; vertex < 8; ++vertex) {
      const float x = vertex & 1 ? 1.f : -1.f, y = vertex & 2 ? 1.f : -1.f, z = vertex & 4 ? 1.f : -1.f;
      const float rotated_x = x * cy + z * sy, rotated_z = z * cy - x * sy;
      points[vertex] = {rotated_x, y * cx - rotated_z * sx, y * sx + rotated_z * cx};
    }
    constexpr unsigned faces[6][4] = {{0,1,3,2},{4,6,7,5},{0,4,5,1},{2,3,7,6},{0,2,6,4},{1,5,7,3}};
    unsigned order[6]{0,1,2,3,4,5};
    const auto depth = [&](unsigned face) { float value = 0; for (unsigned vertex : faces[face]) value += points[vertex].z; return value; };
    std::sort(order, order + 6, [&](unsigned a, unsigned b) { return depth(a) > depth(b); });
    for (unsigned face : order) {
      ComPtr<ID2D1PathGeometry> geometry; ComPtr<ID2D1GeometrySink> sink;
      if (!checked(factory_->CreatePathGeometry(&geometry), "Create cube geometry", error) || !checked(geometry->Open(&sink), "Open cube geometry", error)) { context_->EndDraw(); context_->SetTarget(nullptr); return false; }
      const auto project = [&](unsigned vertex) { const auto& point = points[vertex]; const float scale = static_cast<float>(height) * 0.9f / (point.z + 4.f); return D2D1::Point2F(width * 0.5f + point.x * scale, height * 0.5f + point.y * scale); };
      sink->BeginFigure(project(faces[face][0]), D2D1_FIGURE_BEGIN_FILLED);
      for (unsigned corner = 1; corner < 4; ++corner) sink->AddLine(project(faces[face][corner]));
      sink->EndFigure(D2D1_FIGURE_END_CLOSED);
      if (!checked(sink->Close(), "Close cube geometry", error)) { context_->EndDraw(); context_->SetTarget(nullptr); return false; }
      brush_->SetColor(D2D1::ColorF(0.15f + face * 0.11f, 0.65f - face * 0.07f, 0.95f - face * 0.05f));
      context_->FillGeometry(geometry.Get(), brush_.Get());
      brush_->SetColor(D2D1::ColorF(0.85f, 0.92f, 1.f)); context_->DrawGeometry(geometry.Get(), brush_.Get(), 2.f * unit);
    }
  } else for (unsigned index = 0; index < 96; ++index) {
    const float phase = angle + static_cast<float>(index) * 0.39996323f;
    const float radius = (40.f + static_cast<float>(index % 24) * 17.f) * unit;
    const float x = static_cast<float>(width) / 2.f + std::cos(phase) * radius;
    const float y = static_cast<float>(height) / 2.f + std::sin(phase) * radius;
    brush_->SetColor(D2D1::ColorF(0.15f + (index % 5) * 0.16f, 0.3f + (index % 3) * 0.2f, 0.95f, 0.8f));
    context_->FillEllipse(D2D1::Ellipse(D2D1::Point2F(x, y), (8.f + index % 11) * unit, (8.f + index % 11) * unit), brush_.Get());
  }
  brush_->SetColor(input_sequence % 2 ? D2D1::ColorF(0.f, 1.f, 0.f) : D2D1::ColorF(1.f, 0.f, 0.f));
  context_->FillRectangle(D2D1::RectF(0, 0, 32, 32), brush_.Get());
  const HRESULT draw = context_->EndDraw();
  context_->SetTarget(nullptr);
  target.Reset(); surface.Reset();
  if (!checked(draw, "EndDraw", error)) return false;
#ifdef DSH_D2D_TIMINGS
  const auto drawn = Clock::now();
#endif
  if (cancellation.cancelled && cancellation.cancelled(cancellation.cancellation_context)) { error = "Direct2D render cancelled"; return false; }
#ifdef DSH_D2D_TIMINGS
  std::lock_guard<std::mutex> lock(timings_mutex);
  if (timings.size() < 4096) timings.push_back({static_cast<double>(revision), ms(started.time_since_epoch()), ms(imported - started), ms(drawn - imported)});
#endif
  return true;
}
