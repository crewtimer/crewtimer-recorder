#ifdef _WIN32
// pylon includes Windows headers; keep their min/max macros out of C++ calls.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#endif

#include "nts_capture.hpp"
#include <algorithm>
#include <cstdio>
#include <vector>
#include <pylon/PylonIncludes.h>
#include <pylon/BaslerUniversalInstantCamera.h>
#include <chrono>
#include <cmath>
#include <limits>
#include <iostream>

namespace nts {
using namespace Pylon;
using namespace Basler_UniversalCameraParams;
using namespace std::chrono;
using Camera = CBaslerUniversalInstantCamera;

// Scoped overrides for GigE benchmarks only. No camera user set is saved.
class TransportTrial {
    Camera& c;
    int64_t packet, delay, reserve, accumulation;
    BandwidthReserveModeEnums mode;
    bool armed = false;
public:
    explicit TransportTrial(Camera& camera) : c(camera),
        packet(c.GevSCPSPacketSize.GetValue()), delay(c.GevSCPD.GetValue()),
        reserve(c.GevSCBWR.GetValue()), accumulation(c.GevSCBWRA.GetValue()),
        mode(c.BandwidthReserveMode.GetValue()) {}

    void report(const char* phase) {
        auto& stream = c.GetStreamGrabberParams();
        std::cerr << phase << " packet=" << c.GevSCPSPacketSize.GetValue()
                  << " delay=" << c.GevSCPD.GetValue() << " reserve=" << c.GevSCBWR.GetValue()
                  << " accumulation=" << c.GevSCBWRA.GetValue()
                  << " assigned=" << (c.GevSCBWA.IsReadable() ? c.GevSCBWA.GetValue() * 8e-6 : -1);
        if (stream.EnableResend.IsReadable()) std::cerr << " resend=" << stream.EnableResend.GetValue();
        if (stream.AutoPacketSize.IsReadable()) std::cerr << " auto_packet=" << stream.AutoPacketSize.GetValue();
        std::cerr << "\n";
    }
    void apply(const Settings& s) {
        auto& stream = c.GetStreamGrabberParams();
        // Stream parameters are scoped to this camera handle.
        if (!s.driver.empty()) {
            auto selected = s.driver == "filter" ? Basler_UniversalStreamParams::Type_WindowsFilterDriver
                                                   : Basler_UniversalStreamParams::Type_SocketDriver;
            if (stream.Type.GetValue() != selected) stream.Type.SetValue(selected);
            if (stream.Type.GetValue() != selected) throw std::runtime_error("Driver not selected");
        }
        if (s.socketKB) stream.SocketBufferSize.SetValue(*s.socketKB);
        report("original");
        armed = true;
        if (s.packetBytes) c.GevSCPSPacketSize.SetValue(*s.packetBytes);
        if (s.delayTicks) c.GevSCPD.SetValue(*s.delayTicks);
        if (s.performanceReserve) c.BandwidthReserveMode.SetValue(
            *s.performanceReserve ? BandwidthReserveMode_Performance : BandwidthReserveMode_Standard);
    }
    void restore() {
        if (!armed) return;
        if (c.IsGrabbing()) c.StopGrabbing();
        if (c.GevSCPSPacketSize.GetValue() != packet) c.GevSCPSPacketSize.SetValue(packet);
        if (c.GevSCPD.GetValue() != delay) c.GevSCPD.SetValue(delay);
        if (c.BandwidthReserveMode.GetValue() != mode) c.BandwidthReserveMode.SetValue(mode);
        if (mode == BandwidthReserveMode_Manual) {
            if (c.GevSCBWR.GetValue() != reserve) c.GevSCBWR.SetValue(reserve);
            if (c.GevSCBWRA.GetValue() != accumulation) c.GevSCBWRA.SetValue(accumulation);
        }
        report("restored");
        if (c.GevSCPSPacketSize.GetValue() != packet || c.GevSCPD.GetValue() != delay ||
            c.BandwidthReserveMode.GetValue() != mode || c.GevSCBWR.GetValue() != reserve ||
            c.GevSCBWRA.GetValue() != accumulation)
            throw std::runtime_error("Transport settings did not restore");
        armed = false;
    }
    ~TransportTrial() {
        try { restore(); } catch (...) { std::cerr << "Transport restoration failed\n"; }
    }
};

static bool simulated(const CDeviceInfo& info) {
    return info.GetDeviceClass() == "BaslerCamEmu";
}

// Translate errors before returning to a potentially different C runtime.
template<class F>
static void guard(Result* out, F fn) noexcept {
    try { fn(); }
    catch (const GenericException& e) { std::snprintf(out->error, sizeof out->error, "%s", e.GetDescription()); }
    catch (const std::exception& e) { std::snprintf(out->error, sizeof out->error, "%s", e.what()); }
    catch (...) { std::snprintf(out->error, sizeof out->error, "Unknown pylon error"); }
}

static void discover(void* ctx, Found found, Result* result) noexcept {
    guard(result, [&] {
        PylonAutoInitTerm runtime;
        DeviceInfoList_t devices;
        CTlFactory::GetInstance().EnumerateDevices(devices);
        for (const auto& d : devices)
            found(ctx, d.GetSerialNumber().c_str(), d.GetModelName().c_str(), simulated(d));
    });
}

static void readBandwidth(Camera& camera, Throughput& rate) {
    rate.cameraMbps = -1;
    rate.source = "";
    try {
        auto read = [&](auto& node, const char* source) {
            if (!node.IsReadable()) return false;
            rate.cameraMbps = megabitsPerSecond(node.GetValue(), 1);
            rate.source = source;
            return true;
        };
        if (read(camera.GevSCDCT, "GevSCDCT")) return;
        if (read(camera.BslDeviceLinkCurrentThroughput, "BslDeviceLinkCurrentThroughput")) return;
        read(camera.DeviceLinkCurrentThroughput, "DeviceLinkCurrentThroughput");
    } catch (const GenericException&) {
        // Optional telemetry must not interrupt capture.
    }
}

static double configureExposure(Camera& c, const Settings& s) {
    if (s.autoExposure) {
        // A previous long exposure can constrain AcquisitionFrameRate.GetMax()
        // until the first automatic adjustment. Seed within this frame period.
        if (c.ExposureTime.IsWritable()) {
            double us = s.maxFps ? c.ExposureTime.GetMin() : 1e6 / s.fps * 0.9;
            if (us > c.ExposureTime.GetMax()) us = c.ExposureTime.GetMax();
            if (us < c.ExposureTime.GetMin()) us = c.ExposureTime.GetMin();
            if (c.ExposureTime.GetValue() > us) c.ExposureTime.SetValue(us);
        }
        if (c.AutoFunctionROISelector.TrySetValue(AutoFunctionROISelector_ROI1))
            c.AutoFunctionROIUseBrightness.TrySetValue(true);
        if (!s.maxFps && c.AutoExposureTimeUpperLimit.IsWritable()) {
            auto& limit = c.AutoExposureTimeUpperLimit;
            double us = 1e6 / s.fps;
            if (us > limit.GetMax()) us = limit.GetMax();
            if (us < limit.GetMin()) us = limit.GetMin();
            limit.SetValue(us);
        }
        // Enable auto exposure after the frame period has been established.
    } else if (c.ExposureTime.IsWritable()) c.ExposureTime.SetValue(s.exposureUs);
    else if (!s.emulator) throw std::runtime_error("ExposureTime unavailable");
    c.AcquisitionFrameRateEnable.TrySetValue(true);
    if (c.AcquisitionFrameRate.IsWritable()) {
        auto limit = c.AcquisitionFrameRate.GetMax();
        c.AcquisitionFrameRate.SetValue(s.maxFps || s.fps > limit ? limit : s.fps);
    } else if (!s.emulator) throw std::runtime_error("Frame rate unavailable");
    if (s.autoExposure) {
        if (s.maxFps && c.AutoExposureTimeUpperLimit.IsWritable()) {
            auto& upper = c.AutoExposureTimeUpperLimit;
            const double rate = c.BslResultingAcquisitionFrameRate.IsReadable()
                ? c.BslResultingAcquisitionFrameRate.GetValue() : c.AcquisitionFrameRate.GetValue();
            if (rate > 0) upper.SetValue(std::clamp(1e6 / rate, upper.GetMin(), upper.GetMax()));
        }
        c.ExposureAuto.SetValue(ExposureAuto_Continuous);
    }
    if (c.BslResultingAcquisitionFrameRate.IsReadable())
        return c.BslResultingAcquisitionFrameRate.GetValue();
    return c.AcquisitionFrameRate.IsReadable() ? c.AcquisitionFrameRate.GetValue() : 0;
}

static void applyExposure(Camera& camera, Settings& s, Stats& stats, const BaslerControls& next, const CaptureHooks& hooks) {
    // Only the grab thread touches pylon. A rejected setting must not end capture.
    try {
        if (!s.emulator && s.gain != next.gain) {
            camera.Gain.SetValue(next.gain);
            s.gain = next.gain;
        }
        if (s.autoExposure != next.autoExposure || (!next.autoExposure && s.exposureUs != next.exposureUs)) {
            Settings updated = s;
            updated.autoExposure = next.autoExposure;
            updated.exposureUs = next.exposureUs;
            if (!s.emulator) camera.ExposureAuto.SetValue(ExposureAuto_Off);
            camera.AcquisitionFrameRateEnable.TrySetValue(false);
            stats.resultingFps = configureExposure(camera, updated);
            s.autoExposure = updated.autoExposure;
            s.exposureUs = updated.exposureUs;
        }
        hooks.exposureResult(hooks.ctx, "");
    } catch (const GenericException& ex) {
        hooks.exposureResult(hooks.ctx, ex.GetDescription());
    } catch (const std::exception& ex) {
        hooks.exposureResult(hooks.ctx, ex.what());
    }
}

static double configure(Camera& c, const Settings& s, Stats& stats, const CaptureHooks& hooks) {
    c.AcquisitionMode.SetValue(AcquisitionMode_Continuous);
    c.TriggerMode.TrySetValue(TriggerMode_Off);
    c.PixelFormat.SetValue(s.mono ? PixelFormat_Mono8 : PixelFormat_BayerRG8);
    if (c.OffsetX.IsWritable()) c.OffsetX.SetValue(c.OffsetX.GetMin());
    if (c.OffsetY.IsWritable()) c.OffsetY.SetValue(c.OffsetY.GetMin());
    BaslerLimits limits;
    auto range = [](auto& node, int minimum) {
        int low = int(node.GetMin()), high = int(node.GetMax()), step = int(node.GetInc());
        if (step <= 0 || (!(step & 1) && (low & 1))) throw std::runtime_error("Unsupported ROI increment");
        while (low < minimum || (low & 1)) low += step;
        if (step & 1) step *= 2;
        if (high < low) throw std::runtime_error("Sensor region too small");
        return BaslerRange{low, high - (high-low)%step, step};
    };
    limits.width = range(c.Width, 8);
    limits.height = range(c.Height, 8);
    c.Width.SetValue(s.fullFrame ? c.Width.GetMax() : s.width);
    c.Height.SetValue(s.fullFrame ? c.Height.GetMax() : s.height);
    auto center = [](auto& node) {
        if (node.IsWritable()) {
            auto inc = node.GetInc();
            node.SetValue(node.GetMin() + (node.GetMax()-node.GetMin())/2/inc*inc);
        }
    };
    center(c.OffsetX);
    center(c.OffsetY);
    // Release the previous rate before querying the new ROI and exposure limits.
    c.AcquisitionFrameRateEnable.TrySetValue(false);
    c.ExposureAuto.TrySetValue(ExposureAuto_Off);
    if (!s.emulator) {
        c.GainAuto.TrySetValue(GainAuto_Off);
        limits.gainMin = int(std::ceil(c.Gain.GetMin()));
        limits.gainMax = int(std::floor(c.Gain.GetMax()));
        limits.exposureMin = std::max(200, int(std::ceil(c.ExposureTime.GetMin())));
        limits.exposureMax = int(std::min(100000.0, std::floor(c.ExposureTime.GetMax())));
    }
    hooks.limits(hooks.ctx, &limits);
    if (s.gain || s.autoExposure) {
        c.GainAuto.TrySetValue(GainAuto_Off);
        if (c.GainAuto.IsReadable() && c.GainAuto.GetValue() != GainAuto_Off)
            throw std::runtime_error("Cannot disable automatic gain");
        c.Gain.SetValue(s.gain.value_or(0.0));
    }
    if (!s.emulator) {
        if (c.GevTimestampTickFrequency.IsReadable() && c.GevTimestampTickFrequency.GetValue() != second)
            throw std::runtime_error("Expected a camera clock of 1 GHz");
        if (c.PtpEnable.IsWritable()) c.PtpEnable.SetValue(s.enablePTP);
        else if (s.enablePTP) throw std::runtime_error("PTP unavailable");
        c.ChunkModeActive.SetValue(true);
        if (c.ChunkSelector.TrySetValue(ChunkSelector_PayloadCRC16)) {
            stats.crcBefore = c.ChunkEnable.GetValue();
            c.ChunkEnable.TrySetValue(false);
            stats.crcAfter = c.ChunkEnable.GetValue();
        }
        if (s.noChunks) c.ChunkModeActive.SetValue(false);
        else {
            c.ChunkSelector.SetValue(ChunkSelector_Timestamp);
            c.ChunkEnable.SetValue(true);
        }
    }
    return configureExposure(c, s);
}

static Stats runCapture(const std::string& serial, Settings& s, const CaptureHooks& hooks) {
    if ((!s.emulator && serial.empty()) || s.width < 8 || s.height < 8 ||
        !std::isfinite(s.fps) || s.fps <= 0 || s.fps > (s.mono ? 1500 : 115) ||
        !std::isfinite(s.exposureUs) || s.exposureUs <= 0 || (s.emulator && s.enablePTP) ||
        (s.gain && !std::isfinite(*s.gain)) || s.taiSeconds < 0 || s.taiSeconds > 100)
        throw std::invalid_argument("Invalid camera settings");
    PylonAutoInitTerm runtime;
    auto& factory = CTlFactory::GetInstance();
    DeviceInfoList_t devices;
    factory.EnumerateDevices(devices);
    Camera camera;
    for (const auto& d : devices) {
        if (simulated(d) == s.emulator && (serial.empty() || serial == d.GetSerialNumber().c_str())) {
            camera.Attach(factory.CreateDevice(d));
            break;
        }
    }
    if (!camera.IsPylonDeviceAttached()) throw std::runtime_error("Camera not found");
    camera.Open();
    std::optional<TransportTrial> trial;
    if (s.inspectTransport || s.packetBytes || s.delayTicks || s.performanceReserve) {
        trial.emplace(camera);
        trial->apply(s);
    }
    Stats stats;
    stats.resultingFps = configure(camera, s, stats, hooks);
    const bool latest = s.grabProfile != GrabProfile::OneByOne;
    const bool reference = s.grabProfile == GrabProfile::Reference;
    if (latest) {
        if (!reference) camera.MaxNumBuffer.SetValue(200);
        camera.MaxNumQueuedBuffer.SetValue(reference ? 1 : 10);
        camera.OutputQueueSize.SetValue(reference ? 1 : 20);
        if (reference) camera.MaxNumBuffer.SetValue(2);
    } else camera.MaxNumBuffer.SetValue(32);
    CImageFormatConverter converter;
    converter.OutputPixelFormat = PixelType_BGR8packed;
    Timeline timeline(s.enablePTP);
    uint64_t previous = 0;
    camera.StartGrabbing(latest ? GrabStrategy_LatestImages : GrabStrategy_OneByOne,
                         GrabLoop_ProvidedByUser);
    if (trial) {
        trial->report("active");
        auto& stream = camera.GetStreamGrabberParams();
        std::cerr << "driver=" << stream.Type.ToString()
                  << " socket_kb=" << stream.SocketBufferSize.GetValueOrDefault(-1)
                  << " packet_timeout=" << stream.PacketTimeout.GetValueOrDefault(-1)
                  << " frame_retention=" << stream.FrameRetention.GetValueOrDefault(-1)
                  << " priority=" << stream.ReceiveThreadPriority.GetValueOrDefault(-1)
                  << " filter_available=" << stream.TypeIsWindowsFilterDriverAvailable.GetValueOrDefault(-1)
                  << " socket_available=" << stream.TypeIsSocketDriverAvailable.GetValueOrDefault(-1) << "\n";
    }
    stats.buffers = camera.MaxNumBuffer.GetValue();
    stats.queued = camera.MaxNumQueuedBuffer.GetValue();
    stats.outputQueue = camera.OutputQueueSize.GetValue();
    hooks.ready(hooks.ctx);
    int64_t firstUs = 0, worstUs = 0, totalUs = 0, slow = 0, firstError = 0;
    auto poll = steady_clock::now();
    auto last = poll;
    auto nextTemperature = poll;
    int64_t lastResent = 0, lastUnderruns = 0;
    auto delta = [](auto& node, int64_t& previous) -> int64_t {
        try {
            if (node.IsReadable()) {
                const int64_t value = node.GetValue();
                const auto change = value >= previous ? value - previous : value;
                previous = value;
                return change;
            }
        } catch (const GenericException&) {}
        return -1;
    };
    auto firstFrame = poll, window = poll;
    uint64_t totalBytes = 0, windowBytes = 0, windowFrames = 0, priorErrors = 0;
    const auto started = poll;
    auto rates = [&](Throughput& rate, uint64_t count, uint64_t errors, uint64_t bytes,
                     double elapsed, double pixels) {
        if (elapsed <= 0) return;
        rate.fps = count / elapsed;
        rate.errorsPerSec = errors / elapsed;
        rate.pixelsPerSec = rate.fps * pixels;
        rate.elapsedSec = duration<double>(last-started).count();
        rate.payloadMbps = megabitsPerSecond(bytes, elapsed);
        rate.expectedFps = stats.resultingFps;
        if (!s.emulator) readBandwidth(camera, rate);
    };
    CaptureSample sampleHealth;
    auto sampleStart = poll;
    int64_t healthResent = 0, healthUnderruns = 0;
    Tick previousRaw = 0;
    auto reportHealth = [&](steady_clock::time_point at) {
        if (at - sampleStart < seconds(1)) return;
        sampleHealth.seconds = duration<double>(at - sampleStart).count();
        sampleHealth.targetFps = stats.resultingFps;
        if (!s.emulator) {
            auto& stream = camera.GetStreamGrabberParams();
            sampleHealth.resends = delta(stream.Statistic_Resend_Packet_Count, healthResent);
            sampleHealth.underruns = delta(stream.Statistic_Buffer_Underrun_Count, healthUnderruns);
        }
        hooks.health(hooks.ctx, &sampleHealth);
        sampleHealth = {};
        sampleStart = at;
    };
    double pixels = 0;
    std::vector<uint8_t> bgr;
    while (!hooks.stopped(hooks.ctx)) {
        BaslerControls next;
        if (hooks.takeExposure(hooks.ctx, &next)) applyExposure(camera, s, stats, next, hooks);
        CBaslerUniversalGrabResultPtr frame;
        if (!camera.RetrieveResult(200, frame, TimeoutHandling_Return)) {
            if (hooks.stopped(hooks.ctx)) break;
            reportHealth(steady_clock::now());
            if (camera.IsCameraDeviceRemoved())
                throw std::runtime_error("pylon reported camera removal. Check power and Ethernet.");
            if (steady_clock::now()-last > seconds(5))
                throw std::runtime_error("Stream timed out after 5 seconds without a usable frame.");
            continue;
        }
        const auto now = steady_clock::now();
        const auto received = duration_cast<nanoseconds>(system_clock::now().time_since_epoch()).count();
        const auto steady = duration_cast<nanoseconds>(now.time_since_epoch()).count();
        reportHealth(now);
        stats.skipped += frame->GetNumberOfSkippedImages();
        if (!frame->GrabSucceeded()) {
            ++sampleHealth.incomplete;
            if (trial && !stats.failed) {
                firstError = frame->GetErrorCode();
                std::cerr << "first_error=" << firstError << " " << frame->GetErrorDescription() << "\n";
            }
            ++stats.failed;
            if (now-last > seconds(5)) throw std::runtime_error(frame->GetErrorDescription().c_str());
            continue;
        }
        FrameTimes times;
        Tick raw = steady;
        if (!s.emulator) {
            times.grab = static_cast<Tick>(frame->GetTimeStamp());
            if (!s.noChunks) {
                auto read = [](auto& node) -> Tick {
                    try { if (node.IsReadable()) return node.GetValue(); }
                    catch (const GenericException&) {}
                    return -1;
                };
                // The grab result has its own selector, independent of the camera node.
                // Legacy ChunkTimestamp refers to FrameStart, about 69 us earlier on the IMX547.
                auto& selector = frame->BslChunkTimestampSelector;
                constexpr auto exposureStart = Basler_UniversalChunkDataParams::BslChunkTimestampSelector_ExposureStart;
                if (!selector.TrySetValue(exposureStart) || selector.GetValue() != exposureStart)
                    throw std::runtime_error("Cannot select ExposureStart on Basler grab result");
                times.bsl = read(frame->BslChunkTimestampValue);
                if (s.compareTimestamps)
                    times.chunk = read(frame->ChunkTimestamp);
            }
            auto selected = times.select(s.noChunks);
            if (!selected) {
                ++stats.missingTime;
                ++stats.failed;
                if (now-last > seconds(5)) throw std::runtime_error("No usable camera timestamps");
                continue;
            }
            raw = *selected;
        }
        last = now;
        // Measure complete inter-frame intervals, excluding startup and the first payload.
        if (!stats.frames) {
            firstFrame = window = now;
            pixels = double(frame->GetWidth()) * frame->GetHeight();
        }
        else {
            const auto bytes = frame->GetPayloadSize();
            totalBytes += bytes;
            windowBytes += bytes;
            ++windowFrames;
            if (now-window >= seconds(5)) {
                Throughput sample;
                rates(sample, windowFrames, stats.failed-priorErrors, windowBytes,
                      duration<double>(now-window).count(), pixels);
                windowFrames = 0;
                sample.failed = stats.failed - priorErrors;
                if (!s.emulator) {
                    auto& stream = camera.GetStreamGrabberParams();
                    sample.resentPackets = delta(stream.Statistic_Resend_Packet_Count, lastResent);
                    sample.underruns = delta(stream.Statistic_Buffer_Underrun_Count, lastUnderruns);
                    if (now >= nextTemperature) {
                        nextTemperature = now + seconds(15);
                        try {
                            if (camera.DeviceTemperature.IsReadable())
                                sample.temperatureC = camera.DeviceTemperature.GetValue();
                        } catch (const GenericException&) {}
                    }
                }
                priorErrors = stats.failed;
                hooks.throughput(hooks.ctx, &sample);
                windowBytes = 0;
                window = now;
            }
        }
        const auto beforeGaps = stats.blockGaps;
        const auto id = frame->GetBlockID();
        if (previous && id && id != (std::numeric_limits<uint64_t>::max)()) {
            if (id > previous) stats.blockGaps += id - previous - 1;
            else if (previous > 65000 && previous <= 65535 && id < 500)
                stats.blockGaps += 65535 - previous + id - 1;
        }
        previous = id;
        ++sampleHealth.frames;
        sampleHealth.missing += stats.blockGaps - beforeGaps;
        if (s.enablePTP && now >= poll) {
            camera.PtpDataSetLatch.Execute();
            bool slave = camera.PtpStatus.GetValue() == PtpStatus_Slave;
            ++stats.ptpSamples;
            stats.slaveSamples += slave;
            timeline.sample(steady, slave, slave ? camera.PtpOffsetFromMaster.GetValue() : 0);
            poll = now + seconds(1);
        }
        auto stamp = timeline.map(raw, received, steady, s.taiSeconds);
        // Avoid reporting a PTP time step as a missing-frame interval.
        if (previousRaw && raw > previousRaw && !stamp.boundary)
            sampleHealth.gapMs = (std::max)(sampleHealth.gapMs, (raw - previousRaw) / 1e6);
        previousRaw = raw;
        stats.locked = stamp.locked;
        stats.boundaries += stamp.boundary;
        const int w = int(frame->GetWidth()), h = int(frame->GetHeight());
        const size_t bytes = size_t(w) * h * 3;
        bgr.resize(bytes + 64); // SIMD padding for swscale in the recorder.
        converter.Convert(bgr.data(), bytes, frame->GetBuffer(), frame->GetImageSize(),
                          frame->GetPixelType(), w, h, frame->GetPaddingX(), ImageOrientation_TopDown);
        const FrameView view{w, h, received/100, stamp,
                             stats.resultingFps > 0 ? stats.resultingFps : s.fps, bgr.data()};
        if (!hooks.frame(hooks.ctx, &view)) break;
        if (trial) {
            auto elapsed = duration_cast<microseconds>(steady_clock::now()-now).count();
            if (!stats.frames) firstUs = elapsed;
            else {
                totalUs += elapsed;
                if (elapsed > worstUs) worstUs = elapsed;
                if (elapsed * stats.resultingFps > 1e6) ++slow;
            }
        }
        ++stats.frames;
    }
    if (stats.frames > 1)
        rates(stats.throughput, stats.frames-1, stats.failed, totalBytes,
              duration<double>(last-firstFrame).count(), pixels);
    if (s.autoExposure && stats.frames) {
        stats.continuous = camera.ExposureAuto.GetValue() == ExposureAuto_Continuous;
        stats.gainAutoOff = camera.GainAuto.IsReadable() && camera.GainAuto.GetValue() == GainAuto_Off;
        stats.exposureUs = camera.ExposureTime.GetValue();
        stats.gainDb = camera.Gain.GetValue();
        if (camera.AutoExposureTimeUpperLimit.IsReadable())
            stats.exposureLimitUs = camera.AutoExposureTimeUpperLimit.GetValue();
    }
    if (!s.emulator) {
        auto& stream = camera.GetStreamGrabberParams();
        auto counter = [](auto& node) -> int64_t {
            try { if (node.IsReadable()) return node.GetValue(); }
            catch (const GenericException&) {}
            return -1;
        };
        if (trial) {
            std::cerr << "first_us=" << firstUs << " mean_us=" << (stats.frames>1 ? totalUs/(stats.frames-1) : 0)
                      << " worst_us=" << worstUs << " slow=" << slow
                      << " packets=" << counter(stream.Statistic_Total_Packet_Count)
                      << " resend_packets=" << counter(stream.Statistic_Resend_Packet_Count) << "\n";
        }
        stats.underruns = counter(stream.Statistic_Buffer_Underrun_Count);
        stats.failedPackets = counter(stream.Statistic_Failed_Packet_Count);
        stats.resends = counter(stream.Statistic_Resend_Request_Count);
    }
    camera.StopGrabbing();
    if (trial) trial->restore();
    camera.Close();
    return stats;
}

static void capture(const char* serial, const BaslerControls* controls, bool emulator,
                    const CaptureHooks* hooks, Result* result) noexcept {
    guard(result, [&] {
        Settings s;
        s.width = controls->width;
        s.height = controls->height;
        s.fps = 115;
        s.mono = controls->mono;
        s.maxFps = controls->maxFps;
        s.exposureUs = controls->exposureUs;
        s.enablePTP = controls->enablePTP;
        s.emulator = emulator;
        if (!emulator) {
            s.autoExposure = controls->autoExposure;
            s.gain = controls->gain;
            s.delayTicks = 0;
            s.performanceReserve = true;
            s.packetBytes = 1500;
            s.inspectTransport = true;
        }
        auto stats = runCapture(serial, s, *hooks);
        result->frames = stats.frames;
        result->failed = stats.failed;
    });
}
}

#ifdef _WIN32
#define CT_EXPORT __declspec(dllexport)
#else
#define CT_EXPORT __attribute__((visibility("default")))
#endif
extern "C" CT_EXPORT const nts::Adapter* crewTimerBaslerV1() noexcept {
    static const nts::Adapter api{nts::discover, nts::capture};
    return &api;
}
