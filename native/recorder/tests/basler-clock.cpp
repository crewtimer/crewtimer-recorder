#include "nts_capture.hpp"
#include "FileClock.hpp"
using namespace nts;
int main() {
    if (legacyEstimate(2) != 10 || legacyEstimate(20) != 20 ||
        legacyEstimate(1063.83) != 1070) return 13;
    if (megabitsPerSecond(125000000, 1) != 1000 ||
        megabitsPerSecond(500000, 0.5) != 8 ||
        megabitsPerSecond(1, 0) != 0) return 12;
    constexpr Tick base = 1'800'000'000LL * second;
    // All recording offsets use 100 ns ticks, relative to preview.
    basler_clock::ArrivalWindow arrivals;
    basler_clock::FileClock file;
    const auto t0 = base / 100;
    if (arrivals.observe(t0, t0 + 300, false) != 300) return 24;
    if (arrivals.observe(t0+1, t0+101, false) != 100) return 25;
    auto startOffset = arrivals.observe(t0+2, t0+902, false);
    if (startOffset != 100) return 26;
    file.anchor(t0+2, startOffset, 0);
    auto later = arrivals.observe(t0+10000001, t0+10000201, false);
    if (later != 200 || file.correction() != 100) return 27;
    file.anchor(t0+10000001, later, t0+9900000);
    if (file.correction() != 200) return 28;
    // A PC step must not create a duplicate or decreasing microsecond PTS.
    file.anchor(t0+20000000, -300000, t0+19990000);
    if (file.correction() != -9990) return 29;
    if (arrivals.observe(t0+20000000, t0, true) != INT64_MIN) return 30;
    if (arrivals.observe(t0+20000001, t0+20000701, false) != 700) return 31;
    if (arrivals.observe(t0, t0+900, false) != 900) return 32;
    // An unreadable chunk must not send zero into the time mapper or
    // lose the gap before the next valid frame.
    Timeline interrupted;
    FrameTimes samples[] = {{0, 10000, 10000}, {11000, -1, 11000}, {0, 30000, 25000}};
    Tick resumed = 0;
    for (auto sample : samples) {
        if (auto ns = sample.select(false))
            resumed = interrupted.map(*ns, base, *ns, 37).utc100ns;
    }
    if (samples[1].select(false) || resumed != base/100 + 200) return 14;
    if (FrameTimes{0, 42, 42}.select(true) || FrameTimes{77,-1,-1}.select(true) != 77 ||
        FrameTimes{77,-1,-1}.select(false) || FrameTimes{77,120,77}.select(false) != 120) return 15;
    Timeline off;
    if (Settings{}.enablePTP) return 16;
    for (int i=0; i<=65; ++i) {
        Tick t = i*second;
        off.sample(t, true, 0);
        auto value = off.map(base+t+37*second, base+t+1000000, t, 37);
        if (value.pending || value.locked || value.boundary || value.utc100ns != (base+t+1000000)/100) return 17;
    }
    Timeline clock(true);
    if (clock.map(20, base, 0, 37).utc100ns != base/100) return 1;
    if (clock.map(2'000'020, base+second, 1, 37).utc100ns != base/100+20000) return 2;
    if (!clock.map(10, base, 2, 37).boundary) return 3;
    if (!clock.map(base+37*second, base, 3, 37).boundary) return 4;
    for (int i=1; i<=61; ++i) {
        Tick t = i*second;
        clock.sample(t, true, -50000);
        auto stamp = clock.map(base+t+37*second, base+t+1000000, t, 37);
        if (stamp.pending != (i < 61) || stamp.locked != (i==61) || stamp.boundary != stamp.locked) return 5;
        if (stamp.utc100ns != (base+t)/100) return 6;
    }
    clock.sample(62*second, true, 50001);
    auto lost = clock.map(base+99*second, base+62*second, 62*second, 37);
    if (lost.pending || lost.locked || !lost.boundary) return 7;
    auto step = clock.map(base+100*second, base+62*second+1000, 62*second+1000, 37);
    if (step.boundary || step.utc100ns != (base+63*second)/100) return 8;
    auto gap = clock.map(base+102*second, base+64*second+1000, 64*second+1000, 37);
    if (gap.boundary || gap.utc100ns-step.utc100ns != 2*second/100) return 9;
    Timeline stale(true);
    for (int i=0; i<60; ++i) stale.sample(i*second, true, 0);
    if (stale.map(base+37*second, base, 62*second, 37).locked) return 10;
    // Neither a late batch nor a PC clock correction invalidates camera time.
    Timeline synced(true);
    for (int i=0; i<=60; ++i) {
        const Tick t = i*second;
        synced.sample(t, true, 50000);
        auto v = synced.map(base+37*second+t, base+t+3*second, t, 37);
        if (v.locked != (i==60)) return 11;
    }
    const Tick t = 60*second;
    const Tick raw = base+37*second+t;
    const Tick ms = second/1000;
    auto delayed = synced.map(raw+ms, base+t+740*ms, t+740*ms, 37);
    if (!delayed.locked || delayed.boundary || delayed.utc100ns != (base+t+ms)/100) return 18;
    auto burst = synced.map(raw+740*ms, base+t-second, t+741*ms, 37);
    if (!burst.locked || burst.boundary || burst.utc100ns != (base+t+740*ms)/100) return 19;
    auto slaveLost = synced, expired = synced, negativeOffset = synced;
    slaveLost.sample(t+second, false, 0);
    negativeOffset.sample(t+second, true, -50001);
    for (auto* test : {&slaveLost, &negativeOffset}) {
        auto v = test->map(raw+second, base+t+second, t+second, 37);
        if (v.locked || !v.boundary || v.pending) return 20;
    }
    auto limit = expired.map(raw+2*second, base+t+2*second, t+2*second, 37);
    if (!limit.locked || limit.boundary) return 21;
    auto timeout = expired.map(raw+2*second+ms, base+t+2*second+ms, t+2*second+ms, 37);
    if (timeout.locked || !timeout.boundary || timeout.pending) return 22;
    auto backwards = synced.map(raw, base+t+second, t+second, 37);
    if (!backwards.locked || !backwards.boundary) return 23;
}
