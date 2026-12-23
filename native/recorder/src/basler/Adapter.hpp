#pragma once
#include "Controls.hpp"
#include "nts_clock.hpp"
#include "../CaptureHealth.hpp"
#include <string>
#include <type_traits>

namespace nts {
inline constexpr int taiSeconds = 37;
struct Throughput {
    double payloadMbps = 0, fps = 0, expectedFps = 0, errorsPerSec = 0;
    double pixelsPerSec = 0, elapsedSec = 0;
    double cameraMbps = -1, temperatureC = -1000;
    uint64_t failed = 0;
    int64_t resentPackets = -1, underruns = -1;
    const char* source = "";
};

// Private ABI, built together with the recorder. Only borrowed data crosses
// this boundary. Never pass STL containers, exceptions or heap ownership.
struct FrameView {
    int width, height;
    Tick received100ns;
    Stamp stamp;
    double fps;
    const uint8_t* bgr; // Valid until the frame callback returns.
};
struct CaptureHooks {
    void* ctx;
    bool (*stopped)(void*) noexcept;
    bool (*takeExposure)(void*, BaslerControls*) noexcept;
    void (*exposureResult)(void*, const char*) noexcept;
    void (*limits)(void*, const BaslerLimits*) noexcept;
    void (*health)(void*, const CaptureSample*) noexcept;
    void (*throughput)(void*, const Throughput*) noexcept;
    void (*ready)(void*) noexcept;
    bool (*frame)(void*, const FrameView*) noexcept;
};
struct Result {
    uint64_t frames = 0, failed = 0;
    char error[512]{};
};
using Found = void (*)(void*, const char*, const char*, bool) noexcept;
struct Adapter {
    void (*discover)(void*, Found, Result*) noexcept;
    void (*capture)(const char*, const BaslerControls*, bool, const CaptureHooks*, Result*) noexcept;
};
static_assert(std::is_trivially_copyable_v<FrameView> &&
              std::is_trivially_copyable_v<CaptureSample> &&
              std::is_trivially_copyable_v<Throughput> &&
              std::is_trivially_copyable_v<BaslerControls> &&
              std::is_trivially_copyable_v<BaslerLimits>);
using LoadAdapter = const Adapter* (*)() noexcept;
inline constexpr const char* adapterEntry = "crewTimerBaslerV1";
const Adapter* adapter();
const char* adapterStatus(std::string& error);
}
