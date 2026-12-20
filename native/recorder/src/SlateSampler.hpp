#pragma once
#include "VideoUtils.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <mutex>
#include <utility>
#include <vector>

// Sample the original luma planes after rotation, using the timestamp of the selected stream.
// Collect only the LED averages. A slow or closed UI must never stall acquisition.
class SlateSampler {
public:
  struct Batch {
    std::vector<double> values;
    unsigned epoch = 0, missed = 0;
    uint64_t cameraUs = 0, pcUs = 0;
    bool ptpLocked = false;
  };
private:
  using Clock = std::chrono::steady_clock;
  std::mutex mutex;
  std::atomic<bool> active{false};
  std::atomic<unsigned> missed{0};
  Clock::time_point expires;
  std::vector<double> points, values;
  unsigned epoch = 0;
  int width = 0, height = 0;
  uint64_t camera = 0, pc = 0;
  bool locked = false, recording = false;
  static constexpr size_t capacity = 4096;
public:
  Batch drain(const std::vector<double>& next) {
    std::vector<double> replacement;
    if (!next.empty()) replacement.reserve(capacity * (1 + next.size()/2));
    std::lock_guard<std::mutex> guard(mutex);
    if (next != points || Clock::now() >= expires) {
      points = next;
      values.clear();
      missed = 0;
      ++epoch;
    }
    values.swap(replacement);
    expires = Clock::now() + std::chrono::seconds(3);
    active = !points.empty();
    Batch result{std::move(replacement), epoch, missed.exchange(0)};
    if (!result.values.empty()) {
      result.cameraUs = camera / 10;
      result.pcUs = pc / 10;
      result.ptpLocked = locked;
    }
    return result;
  }

  void reset() {
    std::lock_guard<std::mutex> guard(mutex);
    values.clear();
    ++epoch;
  }

  // Reject late callbacks from the previous producer at start and stop.
  void setRecording(bool next) {
    std::lock_guard<std::mutex> guard(mutex);
    if (recording == next) return;
    recording = next;
    values.clear();
    missed = 0;
    ++epoch;
  }

  void sample(const Frame& f, uint64_t recordedUs = 0) {
    if (!active) return;
    if (f.frameType != Frame::VIDEO) {
      reset();
      return;
    }
    std::unique_lock<std::mutex> guard(mutex, std::try_to_lock);
    if (!guard) { ++missed; return; }
    if (recording != (recordedUs != 0)) return;
    const auto timestamp = recordedUs ? recordedUs * 10 : f.timestamp;
    if (points.empty() || Clock::now() >= expires) { active = false; return; }
    if (width != f.xres || height != f.yres || locked != f.ptpLocked) {
      locked = f.ptpLocked;
      width = f.xres;
      height = f.yres;
      values.clear();
      ++epoch;
    }
    if (!timestamp || !f.data || width <= 0 || height <= 0 ||
        values.size() >= capacity * (1 + points.size()/2)) {
      ++missed;
      return;
    }
    // The epoch fits exactly at microsecond resolution, unlike 100 ns in JS.
    // Pick a matched pair with the least delivery delay in each batch.
    if (values.empty() || (f.receivedTs100ns && (!pc ||
        int64_t(f.receivedTs100ns) - int64_t(timestamp) < int64_t(pc) - int64_t(camera)))) {
      camera = timestamp;
      pc = f.receivedTs100ns;
    }
    values.push_back(double(timestamp / 10));
    const double dx = (points[2]-points[0])*width, dy = (points[3]-points[1])*height;
    const double pitch = std::hypot(dx, dy) * (points.size()==48 ? 4.0/7 : 1.0);
    const int radius = std::clamp(int(pitch * 0.26), 1, 12);
    for (size_t i = 0; i < points.size(); i += 2) {
      int x = std::min(width-1, int(points[i]*width));
      int y = std::min(height-1, int(points[i+1]*height));
      int left = std::max(0,x-radius), right = std::min(width-1,x+radius);
      int top = std::max(0,y-radius), bottom = std::min(height-1,y+radius);
      int sum = 0;
      for (int j=top; j<=bottom; ++j) {
        const auto* row = f.data + j*f.stride;
        for (int k=left; k<=right; ++k) {
          if (f.pixelFormat == Frame::YUV420P) sum += row[k];
          else if (f.pixelFormat == Frame::UYVY422) sum += row[2*k+1];
          else sum += (29*row[3*k] + 150*row[3*k+1] + 77*row[3*k+2]) >> 8;
        }
      }
      values.push_back(double(sum)/((right-left+1)*(bottom-top+1)));
    }
  }
};
