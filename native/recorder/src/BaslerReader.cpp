#include "VideoReader.hpp"
#include "SystemEventQueue.hpp"
#include <iomanip>
#include <atomic>
#include <sstream>
#include "basler/nts_capture.hpp"
extern "C" {
#include <libswscale/swscale.h>
}
#include <stdexcept>
#include <cstdlib>
#include <iostream>
#include <future>
#include <condition_variable>
#include <thread>
#include <cmath>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace nts {
static void logBasler(const std::string& message) {
    SystemEventQueue::push("Basler", message);
}

static void logStreamErrors(const Throughput& r) {
    // Recovered packet resends alone do not indicate lost frames.
    if (!r.failed && r.underruns <= 0) return;
    std::ostringstream out;
    out << "Warning: ";
    out << std::fixed << std::setprecision(1) << r.fps << " FPS";
    if (r.expectedFps > 0)
        out << " (" << std::setprecision(0) << 100*r.fps/r.expectedFps
            << "% of " << std::setprecision(1) << r.expectedFps << ")";
    out << " | " << r.payloadMbps << " Mbit/s received";
    if (r.cameraMbps) out << " | " << *r.cameraMbps << " Mbit/s camera";
    out << " | " << r.failed << " failed frames";
    if (r.resentPackets >= 0) out << " | " << r.resentPackets << " resent packets";
    if (r.underruns >= 0) out << " | " << r.underruns << " underruns";
    if (r.temperatureC) out << " | " << *r.temperatureC << " °C";
    logBasler(out.str());
}

class Reader final : public VideoReader {
    Settings settings;
    BaslerLimits limits;
    enum class Sync { None, Pending, Valid };
    std::atomic<Sync> sync{Sync::None};
    std::string error;
    std::shared_ptr<ExposureRequest> pending;
    std::jthread worker;
public:
    explicit Reader(Settings s) : settings(std::move(s)) {}
    std::string ptpStatus() const override {
        const auto state = sync.load();
        if (state == Sync::Pending) return "PTP Pending";
        if (state != Sync::Valid) return {};
        // Timeline maps the raw camera TAI timestamp to UTC with this adjustment.
        const auto ms = std::to_string(-1000 * settings.taiSeconds);
        return "PTP Valid [cam-to-PC adj " + ms + " ms; TAI-UTC=" + ms + "]";
    }
    BaslerLimits baslerLimits() const override { return limits; }
    std::string setExposure(const BaslerControls& controls) override {
        if (controls.exposureUs < limits.exposureMin || controls.exposureUs > limits.exposureMax ||
            controls.gain < limits.gainMin || controls.gain > limits.gainMax)
            return "Exposure or gain outside camera limits";
        auto request = std::make_shared<ExposureRequest>();
        request->controls = controls;
        auto result = request->result.get_future();
        std::atomic_store(&pending, request);
        if (result.wait_for(std::chrono::seconds(2)) != std::future_status::ready) {
            std::atomic_store(&pending, std::shared_ptr<ExposureRequest>{});
            return "Camera did not confirm exposure in time";
        }
        return result.get();
    }
    ~Reader() override { stop(); }

    std::vector<CameraInfo> getCameraList() override {
        std::vector<CameraInfo> result;
        for (auto& device : discover())
            if (device.emulator == settings.emulator)
                result.emplace_back("Basler " + device.model + " " + device.serial, device.serial, 0);
        return result;
    }
    std::string start(const CameraInfo& camera, AddFrameFunction add) override {
        if (worker.joinable()) return "Reader already started";
        if (!add || camera.address.empty()) return "Missing callback or serial";
        sync = Sync::None;
        error.clear();
        settings.health = health;
        settings.onThroughput = logStreamErrors;
        settings.takeExposure = [this]() {
            return std::atomic_exchange(&pending, std::shared_ptr<ExposureRequest>{});
        };
        // Published to the caller by the startup promise before start() returns.
        settings.reportLimits = [this](BaslerLimits value) { limits = value; };
        std::promise<std::string> startup;
        auto result = startup.get_future();
        worker = std::jthread([this, serial=camera.address, add=std::move(add),
                               startup=std::move(startup)](std::stop_token token) mutable {
            const char* stage = "starting";
            bool live = false, recovering = false;
            // Deterministic link interruption for the emulator integration test.
            const bool testOutage = settings.emulator && std::getenv("CREWTIMER_TEST_OUTAGE");
            unsigned testFrames = 0, failedOpens = 0;
            auto attempt = [&] {
                if (testOutage && recovering && failedOpens++ < 2)
                    throw std::runtime_error("Emulated camera unavailable");
#ifdef _WIN32
                // GrabLoop_ProvidedByUser runs RetrieveResult on this dedicated worker.
                // Keep capture usable even if Windows refuses the priority change.
                const auto thread = GetCurrentThread();
                if (!SetThreadPriority(thread, THREAD_PRIORITY_ABOVE_NORMAL)) {
                    const auto code = GetLastError();
                    logBasler("Warning: Cannot raise grab thread priority (Windows error " +
                              std::to_string(code) + ")");
                }
#endif
                std::unique_ptr<SwsContext, decltype(&sws_freeContext)> converter(nullptr, sws_freeContext);
                std::vector<uint8_t> pixels;
                bool first = true, locked = false;
                auto stats = capture(serial, settings, token, [&](const Image& image) {
                    if (testOutage && ++testFrames == 150)
                        throw std::runtime_error("Emulated camera disconnect");
                    if (first) {
                        std::ostringstream out;
                        out << "Connected " << serial << " | Sensor ROI " << image.width << " × " << image.height
                            << " | " << (settings.mono ? "Mono8" : "BayerRG8")
                            << " | " << settings.gain.value_or(0) << " dB | Exposure ";
                        if (settings.autoExposure) out << "auto";
                        else out << settings.exposureUs << " µs";
                        out << " | " << (settings.maxFps ? "Max" : std::to_string(int(settings.fps)) + " FPS")
                            << " requested | " << std::fixed << std::setprecision(1) << image.fps << " FPS configured";
                        out << " | PTP " << (settings.enablePTP ? "waiting for lock" : "off");
                        if (!settings.emulator && !settings.noChunks) out << " | Timestamp: ExposureStart";
#ifdef _WIN32
                        const int priority = GetThreadPriority(thread);
                        out << " | Grab thread priority: ";
                        if (priority == THREAD_PRIORITY_ABOVE_NORMAL) out << "Above Normal";
                        else if (priority == THREAD_PRIORITY_ERROR_RETURN) out << "unknown";
                        else out << priority;
#endif
                        logBasler(out.str());
                        first = false;
                    }
                    if (settings.enablePTP) {
                        const auto next = image.stamp.locked ? Sync::Valid :
                            image.stamp.pending ? Sync::Pending : Sync::None;
                        if (next != sync.load()) sync = next;
                    }
                    if (locked != image.stamp.locked) {
                        locked = image.stamp.locked;
                        logBasler(locked ? "PTP locked" : "Warning: PTP lock lost");
                    }
                    stage = "processing timestamp";
                    if (image.stamp.boundary) {
                        logBasler("Warning: Timestamp discontinuity or clock source change");
                        auto marker = std::make_shared<Frame>(1, 1, Frame::BGR);
                        marker->frameType = Frame::CLOCK_BOUNDARY;
                        marker->timestamp = image.stamp.utc100ns;
                        marker->frame_rate_N = 0;
                        marker->frame_rate_D = 1;
                        add(std::move(marker));
                    }
                    const int w = image.width, h = image.height;
                    if ((w | h) & 1) throw std::runtime_error("Basler preview requires even dimensions");
                    auto frame = std::make_shared<Frame>(w, h, Frame::YUV420P);
                    frame->timestamp = image.stamp.utc100ns;
                    frame->receivedTs100ns = image.received100ns;
                    frame->ptpLocked = image.stamp.locked;
                    frame->frame_rate_N = int(std::lround(image.fps*1000));
                    frame->frame_rate_D = 1000;
                    // CrewTimer's preview, rotation and encoder consume planar I420.
                    stage = "creating converter";
                    converter.reset(sws_getCachedContext(converter.release(), w, h, AV_PIX_FMT_BGR24,
                        w, h, AV_PIX_FMT_YUV420P, SWS_FAST_BILINEAR, nullptr, nullptr, nullptr));
                    if (!converter) throw std::runtime_error("Basler conversion setup failed");
                    pixels.resize(size_t(w) * h * 3 + 64);
                    stage = "copying pixels";
                    image.copyBgr(pixels.data());
                    const uint8_t* src[] = {pixels.data(), nullptr, nullptr, nullptr};
                    int inStride[] = {w * 3, 0, 0, 0};
                    uint8_t* dst[] = {frame->data, frame->data + w*h, frame->data + w*h*5/4, nullptr};
                    int outStride[] = {w, w/2, w/2, 0};
                    stage = "converting pixels";
                    if (sws_scale(converter.get(), src, inStride, 0, h, dst, outStride) != h)
                        throw std::runtime_error("Basler frame conversion failed");
                    stage = "delivering frame";
                    if (token.stop_requested()) return;
                    add(std::move(frame));
                    if (recovering) {
                        recovering = false;
                        logBasler("Stream restored " + serial);
                    }
                    stage = "grabbing";
                }, [&] {
                    if (!live) {
                        live = true;
                        startup.set_value("");
                    }
                });
                logBasler("Disconnected " + serial + " | " + std::to_string(stats.frames) +
                          " frames received | " + std::to_string(stats.failed) + " failed frames");
            };
            std::mutex waitMutex;
            std::condition_variable_any wake;
            while (!token.stop_requested()) {
                try {
                    attempt();
                    return;
                } catch (const std::exception& e) { error = e.what(); }
                  catch (...) { error = std::string("Basler capture error while ") + stage; }
                if (!live) {
                    logBasler("Error: Cannot start " + serial + " | " + error);
                    startup.set_value(error);
                    return;
                }
                if (token.stop_requested()) break;
                sync = Sync::None;
                if (!recovering) {
                    recovering = true;
                    logBasler("Error: Stream interrupted " + serial + " | " + error +
                              " | Reconnecting");
                    if (health) {
                        CaptureSample sample;
                        sample.disconnects = 1;
                        health->publish(sample);
                    }
                    // Close the old segment exactly once, before any new frames.
                    auto event = std::make_shared<Frame>(1, 1, Frame::BGR);
                    event->frameType = Frame::SOURCE_DISCONNECTED;
                    event->timestamp = event->receivedTs100ns = 0;
                    event->frame_rate_N = 0;
                    event->frame_rate_D = 1;
                    try { add(event); } catch (...) { logBasler("Error: Disconnect marker failed"); return; }
                    // Same serial and settings. Do not overwrite published limits.
                    settings.reportLimits = {};
                } else {
                    std::unique_lock lock(waitMutex);
                    wake.wait_for(lock, token, std::chrono::seconds(1), [] { return false; });
                }
                error.clear();
                stage = "reopening camera";
            }
        });
        auto message = result.get();
        if (!message.empty()) worker.join();
        return message;
    }
    std::string stop() override {
        if (worker.joinable()) {
            worker.request_stop();
            if (worker.get_id() == std::this_thread::get_id()) return "Join reader from control thread";
            worker.join();
        }
        return error;
    }
};

}
std::shared_ptr<VideoReader> createBaslerReader(BaslerControls controls) {
    nts::Settings s;
    s.mono = controls.mono;
    // Explicit emulator opt-in for integration tests, isolated from physical cameras.
    const auto* emulate = std::getenv("CREWTIMER_BASLER_EMULATOR");
    if (emulate && std::string(emulate) == "1") {
        s.enablePTP = controls.enablePTP;
        s.emulator = true;
        s.width = controls.width ? controls.width : 640;
        s.height = controls.height ? controls.height : 480;
        s.exposureUs = controls.exposureUs;
        s.fps = 115;
        s.maxFps = controls.maxFps;
        return std::make_shared<nts::Reader>(s);
    }
    s.width = controls.width ? controls.width : 1216;
    s.height = controls.height ? controls.height : 900;
    s.fps = 115;
    s.maxFps = controls.maxFps;
    s.enablePTP = controls.enablePTP;
    s.autoExposure = controls.autoExposure;
    s.exposureUs = controls.exposureUs;
    s.gain = controls.gain;
    s.delayTicks = 0;
    s.performanceReserve = true;
    s.packetBytes = 1500;
    s.inspectTransport = true;
    return std::make_shared<nts::Reader>(s);
}
