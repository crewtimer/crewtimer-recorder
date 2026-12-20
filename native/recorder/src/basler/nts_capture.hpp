#pragma once
#include "Adapter.hpp"
#include <cmath>
#include <optional>
#include <string>

namespace nts {
inline double legacyEstimate(double fps) {
    return std::ceil(fps / 10.0) * 10.0;
}
inline double megabitsPerSecond(uint64_t bytes, double seconds) {
    return seconds > 0 ? bytes * 8.0 / (1000000.0 * seconds) : 0;
}
enum class GrabProfile { OneByOne, Reference, CSharp };
struct Settings {
    bool inspectTransport = false;
    std::string driver;
    std::optional<int64_t> socketKB;
    std::optional<int64_t> packetBytes, delayTicks;
    std::optional<bool> performanceReserve;
    GrabProfile grabProfile = GrabProfile::OneByOne;
    int width = 1200, height = 16;
    bool noChunks = false, compareTimestamps = false;
    bool autoExposure = false, fullFrame = false, mono = true, emulator = false;
    bool enablePTP = false, maxFps = false;
    double fps = 1500, exposureUs = 200;
    std::optional<double> gain;
    int taiSeconds = nts::taiSeconds;
};
struct FrameTimes {
    Tick grab = 0, bsl = -1, chunk = -1;
    // Never substitute FrameStart for an unreadable ExposureStart.
    std::optional<Tick> select(bool noChunks) const {
        if (noChunks) return grab > 0 ? std::optional<Tick>(grab) : std::nullopt;
        if (bsl >= 0) return bsl;
        return std::nullopt;
    }
};
struct Stats {
    int64_t buffers = 0, queued = 0, outputQueue = 0;
    int64_t underruns = -1, failedPackets = -1, resends = -1;
    int crcBefore = -1, crcAfter = -1;
    uint64_t missingTime = 0, ptpSamples = 0, slaveSamples = 0;
    Throughput throughput;
    uint64_t frames = 0, failed = 0, skipped = 0, blockGaps = 0, boundaries = 0;
    double resultingFps = 0;
    double exposureUs = -1, gainDb = -1, exposureLimitUs = -1;
    bool continuous = false, gainAutoOff = false;
    bool locked = false;
};
}
