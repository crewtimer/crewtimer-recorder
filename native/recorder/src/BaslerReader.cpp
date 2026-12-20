#include "VideoReader.hpp"
#include "SystemEventQueue.hpp"
#include <iomanip>
#include <atomic>
#include <sstream>
#include "basler/Adapter.hpp"
#include <functional>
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
    if (r.cameraMbps >= 0) out << " | " << r.cameraMbps << " Mbit/s camera";
    out << " | " << r.failed << " failed frames";
    if (r.resentPackets >= 0) out << " | " << r.resentPackets << " resent packets";
    if (r.underruns >= 0) out << " | " << r.underruns << " underruns";
    if (r.temperatureC > -1000) out << " | " << r.temperatureC << " °C";
    logBasler(out.str());
}

struct ExposureRequest {
    BaslerControls controls;
    std::promise<std::string> result;
};

class Reader final : public VideoReader {
    BaslerControls settings;
    const bool emulator;
    BaslerLimits limits;
    bool limitsPublished = false;
    enum class Sync { None, Pending, Valid };
    std::atomic<Sync> sync{Sync::None};
    std::string error;
    std::shared_ptr<ExposureRequest> pending;
    std::jthread worker;
public:
    Reader(BaslerControls s, bool simulated) : settings(s), emulator(simulated) {}
    std::string ptpStatus() const override {
        const auto state = sync.load();
        if (state == Sync::Pending) return "PTP Pending";
        if (state != Sync::Valid) return {};
        // Timeline maps the raw camera TAI timestamp to UTC with this adjustment.
        const auto ms = std::to_string(-1000 * taiSeconds);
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
    // Callbacks execute synchronously on our worker. Keep promises, exceptions
    // and frame allocation inside the recorder's own C++ runtime.
    Result run(const std::string& serial, std::stop_token token,
               std::function<void(const FrameView&)> consume, std::function<void()> ready) {
        struct Session {
            Reader& owner;
            std::stop_token stop;
            std::function<void(const FrameView&)>& consume;
            std::function<void()>& ready;
            std::shared_ptr<ExposureRequest> exposure;
            std::exception_ptr failure;
        } session{*this, token, consume, ready, {}, {}};
        using S = Session;
        CaptureHooks hooks{
            &session,
            [](void* p) noexcept {
                auto& s = *static_cast<S*>(p);
                return s.stop.stop_requested() || bool(s.failure);
            },
            [](void* p, BaslerControls* next) noexcept {
                auto& s = *static_cast<S*>(p);
                s.exposure = std::atomic_exchange(&s.owner.pending, std::shared_ptr<ExposureRequest>{});
                if (!s.exposure) return false;
                *next = s.exposure->controls;
                return true;
            },
            [](void* p, const char* message) noexcept {
                auto& s = *static_cast<S*>(p);
                try {
                    if (!*message) {
                        auto& current = s.owner.settings;
                        current.gain = s.exposure->controls.gain;
                        current.autoExposure = s.exposure->controls.autoExposure;
                        current.exposureUs = s.exposure->controls.exposureUs;
                    }
                    s.exposure->result.set_value(message);
                    s.exposure.reset();
                } catch (...) { s.failure = std::current_exception(); }
            },
            [](void* p, const BaslerLimits* limits) noexcept {
                auto& reader = static_cast<S*>(p)->owner;
                if (!reader.limitsPublished) reader.limits = *limits;
            },
            [](void* p, const CaptureSample* sample) noexcept {
                auto& s = *static_cast<S*>(p);
                try { if (s.owner.health) s.owner.health->publish(*sample); }
                catch (...) { s.failure = std::current_exception(); }
            },
            [](void* p, const Throughput* rate) noexcept {
                try { logStreamErrors(*rate); }
                catch (...) { static_cast<S*>(p)->failure = std::current_exception(); }
            },
            [](void* p) noexcept {
                auto& s = *static_cast<S*>(p);
                try { s.ready(); } catch (...) { s.failure = std::current_exception(); }
            },
            [](void* p, const FrameView* image) noexcept {
                auto& s = *static_cast<S*>(p);
                try { s.consume(*image); return true; }
                catch (...) { s.failure = std::current_exception(); return false; }
            }
        };
        Result result;
        adapter()->capture(serial.c_str(), &settings, emulator, &hooks, &result);
        if (session.failure) std::rethrow_exception(session.failure);
        if (*result.error) throw std::runtime_error(result.error);
        return result;
    }

    ~Reader() override { stop(); }

    std::vector<CameraInfo> getCameraList() override {
        struct Discovery {
            bool emulator;
            std::vector<CameraInfo> cameras;
            std::exception_ptr failure;
        } scan{emulator, {}, {}};
        Result result;
        adapter()->discover(&scan, [](void* ctx, const char* serial, const char* model, bool simulated) noexcept {
            auto& state = *static_cast<Discovery*>(ctx);
            if (state.emulator != simulated || state.failure) return;
            try {
                state.cameras.emplace_back(std::string("Basler ") + model + " " + serial, serial, 0);
            } catch (...) { state.failure = std::current_exception(); }
        }, &result);
        if (scan.failure) std::rethrow_exception(scan.failure);
        if (*result.error) throw std::runtime_error(result.error);
        return std::move(scan.cameras);
    }
    std::string start(const CameraInfo& camera, AddFrameFunction add) override {
        if (worker.joinable()) return "Reader already started";
        if (!add || camera.address.empty()) return "Missing callback or serial";
        sync = Sync::None;
        limitsPublished = false;
        error.clear();
        std::promise<std::string> startup;
        auto result = startup.get_future();
        worker = std::jthread([this, serial=camera.address, add=std::move(add),
                               startup=std::move(startup)](std::stop_token token) mutable {
            const char* stage = "starting";
            bool live = false, recovering = false;
            // Deterministic link interruption for the emulator integration test.
            const bool testOutage = emulator && std::getenv("CREWTIMER_TEST_OUTAGE");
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
                bool first = true, locked = false;
                auto consume = [&](const FrameView& image) {
                    if (testOutage && ++testFrames == 150)
                        throw std::runtime_error("Emulated camera disconnect");
                    if (first) {
                        std::ostringstream out;
                        out << "Connected " << serial << " | Sensor ROI " << image.width << " × " << image.height
                            << " | " << (settings.mono ? "Mono8" : "BayerRG8")
                            << " | " << settings.gain << " dB | Exposure ";
                        if (settings.autoExposure) out << "auto";
                        else out << settings.exposureUs << " µs";
                        out << " | " << (settings.maxFps ? "Max" : "115 FPS")
                            << " requested | " << std::fixed << std::setprecision(1) << image.fps << " FPS configured";
                        out << " | PTP " << (settings.enablePTP ? "waiting for lock" : "off");
                        if (!emulator) out << " | Timestamp: ExposureStart";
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
                    const uint8_t* src[] = {image.bgr, nullptr, nullptr, nullptr};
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
                };
                auto ready = [&] {
                    if (!live) {
                        live = true;
                        startup.set_value("");
                    }
                };
                auto stats = run(serial, token, consume, ready);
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
                    limitsPublished = true;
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
    const auto* emulate = std::getenv("CREWTIMER_BASLER_EMULATOR");
    const bool emulator = emulate && std::string(emulate) == "1";
    if (!controls.width) controls.width = emulator ? 640 : 1216;
    if (!controls.height) controls.height = emulator ? 480 : 900;
    if (emulator) controls.autoExposure = false;
    return std::make_shared<nts::Reader>(controls, emulator);
}
