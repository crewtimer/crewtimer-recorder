#pragma once
#include <cstdint>
#include <deque>

namespace basler_clock {
// Difference from the reader's preview time base, in 100 ns ticks.
// Keep a monotone queue so each incoming sample enters and leaves once.
class ArrivalWindow {
    struct Sample { uint64_t timestamp; int64_t delta; };
    std::deque<Sample> samples;
public:
    int64_t observe(uint64_t camera, uint64_t received, bool locked) {
        if (locked || !received) {
            samples.clear();
            return INT64_MIN;
        }
        if (!samples.empty() && camera <= samples.back().timestamp) samples.clear();
        while (!samples.empty() && camera - samples.front().timestamp >= 10000000)
            samples.pop_front();
        const auto delta = int64_t(received) - int64_t(camera);
        while (!samples.empty() && samples.back().delta >= delta) samples.pop_back();
        samples.push_back({camera, delta});
        return samples.front().delta;
    }
};

class FileClock {
    int64_t offset = 0;
public:
    int64_t correction() const { return offset; }

    // A split can only affect new frames. Keep at least one MP4 tick
    // between frames even when the local clock has stepped backwards.
    void anchor(uint64_t camera, int64_t candidate, uint64_t previous) {
        offset = candidate;
        if (previous && int64_t(camera) + offset < int64_t(previous) + 10)
            offset = int64_t(previous) + 10 - int64_t(camera);
    }
};
}
