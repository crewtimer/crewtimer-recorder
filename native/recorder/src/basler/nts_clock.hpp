#pragma once
#include <cstdint>
#include <stdexcept>

namespace nts {
using Tick = std::int64_t;
constexpr Tick second = 1'000'000'000;
struct Stamp {
    Tick utc100ns;
    bool locked;
    bool boundary;
    bool pending;
};

// All input times in ns. Use steady time for qualification, never the PC wall clock.
class Timeline {
    Tick anchor = 0, previous = 0, goodSince = -1, sampled = -1;
    const bool enablePTP;
    bool started = false, locked = false;
public:
    explicit Timeline(bool enabled = false) : enablePTP(enabled) {}
    void sample(Tick now, bool slave, Tick offset) {
        if (!enablePTP) return;
        if (!slave || offset < -50000 || offset > 50000) goodSince = -1;
        else if (goodSince < 0 || now - sampled > 2 * second) goodSince = now;
        sampled = now;
    }
    Stamp map(Tick raw, Tick received, Tick now, int taiSeconds) {
        if (raw < 0 || received <= 0 || taiSeconds < 0 || taiSeconds > 100)
            throw std::invalid_argument("Invalid timestamp or UTC offset");
        const Tick utc = enablePTP ? raw - taiSeconds * second : 0;
        constexpr Tick epoch = 1'500'000'000LL * second;
        // PC wall time and delivery jitter cannot qualify or disqualify PTP.
        // Preserve file boundaries for non-increasing camera time or an epoch
        // transition without resetting the camera's PTP qualification.
        const bool step = started && (raw - previous < 100 ||
            (raw >= epoch) != (previous >= epoch));
        if (now - sampled > 2 * second) goodSince = -1;
        const bool pending = enablePTP && goodSince >= 0;
        const bool qualified = pending && now - goodSince >= 60 * second;
        bool boundary = started && (step || qualified != locked);
        if (!started || boundary) anchor = received - raw;
        started = true;
        locked = qualified;
        previous = raw;
        return {(locked ? utc : anchor + raw) / 100, locked, boundary, pending && !locked};
    }
};
}
