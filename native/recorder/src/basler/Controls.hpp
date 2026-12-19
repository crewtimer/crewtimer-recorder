#pragma once

// Dimensions stay in sensor coordinates. Rotation happens after acquisition.
struct BaslerControls {
    int width = 0, height = 0, gain = 0, exposureUs = 1000;
    bool autoExposure = true, enablePTP = false, maxFps = false, mono = false;
    bool matches(const BaslerControls& other) const {
        return width == other.width && height == other.height && gain == other.gain &&
               exposureUs == other.exposureUs && autoExposure == other.autoExposure && enablePTP == other.enablePTP &&
               maxFps == other.maxFps && mono == other.mono;
    }
};

struct BaslerRange { int min = 0, max = 0, step = 1; };
struct BaslerLimits {
    BaslerRange width, height;
    int gainMin = 0, gainMax = 0, exposureMin = 200, exposureMax = 100000;
};
