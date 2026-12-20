#pragma once
#include <atomic>
#include <chrono>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <vector>

struct CaptureSample {
    int64_t timeMs = 0, monoMs = 0;
    double seconds = 0, targetFps = 0, gapMs = 0;
    uint64_t frames = 0, missing = 0, incomplete = 0, queueDrops = 0, disconnects = 0;
    int64_t resends = -1, underruns = -1;
};

// Bridge the independent grab, recorder and status threads. Keep enough samples
// for late UI polls without sending an hour of data through IPC each second.
class CaptureHealth {
    std::mutex mutex;
    std::deque<CaptureSample> recent;
public:
    std::atomic<uint64_t> discarded{0};
    std::string serial;
    void publish(CaptureSample s) {
        using namespace std::chrono;
        s.timeMs = duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
        s.monoMs = duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
        s.queueDrops = discarded.exchange(0);
        std::lock_guard<std::mutex> lock(mutex);
        recent.push_back(s);
        if (recent.size() > 15) recent.pop_front();
    }
    std::vector<CaptureSample> read() {
        std::lock_guard<std::mutex> lock(mutex);
        return {recent.begin(), recent.end()};
    }
};
