#include <cassert>
#include <memory>
#include <mutex>
#include <string>
namespace skgpu::graphite {
enum class InsertStatus { kSuccess, kFailure };
enum class SyncToCpu { kYes, kNo };
struct InsertRecordingInfo { int* fRecording; };
}
bool failed = false;
bool shuttingDown = false;
enum WGPUDeviceLostReason { WGPUDeviceLostReason_Unknown, WGPUDeviceLostReason_Destroyed };
const char* deviceLostReasonName(WGPUDeviceLostReason reason) {
 return reason == WGPUDeviceLostReason_Destroyed ? "destroyed" : "unknown";
}
std::string error;
int inserts = 0, submits = 0, submissions = 0;
bool snapFails = false, insertFails = false, submitFails = false, deviceFails = false;
void recordFailure(std::string value) { if (!failed) error = value; failed = true; }
bool isFailed() { return failed; }
void reportResources(const char*) {}
std::mutex failureMutex;
std::string lastDeviceError;
// DEVICE_ERROR_FUNCTION
// DEVICE_LOST_FUNCTION
struct Recorder {
 std::unique_ptr<int> snap() { return snapFails ? nullptr : std::make_unique<int>(1); }
};
struct Context {
 skgpu::graphite::InsertStatus insertRecording(const skgpu::graphite::InsertRecordingInfo&) {
  ++inserts;
  return insertFails ? skgpu::graphite::InsertStatus::kFailure : skgpu::graphite::InsertStatus::kSuccess;
 }
 bool submit(skgpu::graphite::SyncToCpu) {
  ++submits;
  if (deviceFails) deviceError("device allocation failed");
  return !submitFails;
 }
};
auto recorder = std::make_unique<Recorder>();
auto context = std::make_unique<Context>();
// SHUTDOWN_FUNCTION
// FLUSH_FUNCTION
void reset() { recorder = std::make_unique<Recorder>(); context = std::make_unique<Context>(); shuttingDown = false; failed = snapFails = insertFails = submitFails = deviceFails = false; error.clear(); inserts = submits = submissions = 0; }
int main() {
 reset(); shutdown(); deviceLost(WGPUDeviceLostReason_Destroyed, "Device was destroyed."); assert(!failed);
 reset(); deviceLost(WGPUDeviceLostReason_Destroyed, "Unexpected destruction"); assert(failed);
 reset(); shutdown(); deviceLost(WGPUDeviceLostReason_Unknown, "Device removed"); assert(failed);
 reset(); assert(flush(false)); assert(inserts == 1 && submits == 1);
 reset(); snapFails = true; assert(!flush(false)); assert(failed && inserts == 0 && submits == 0);
 reset(); insertFails = true; assert(!flush(false)); assert(failed && submits == 0);
 reset(); submitFails = true; assert(!flush(true)); assert(failed);
 reset(); deviceFails = true; assert(!flush(false)); assert(error == "WebGPU device error: device allocation failed");
 reset(); recordFailure("prior failure"); deviceError("later error"); assert(error == "prior failure"); assert(!flush(false)); assert(inserts == 0 && submits == 0);
}
