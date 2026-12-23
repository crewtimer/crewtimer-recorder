#pragma once
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <iomanip>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef HAVE_BASLER
#include "basler/Adapter.hpp"
#endif
#include "basler/FileClock.hpp"
#include "FrameIntervalMonitor.hpp"
#include "FrameProcessor.hpp"
#include "Message.hpp"
#include "MulticastReceiver.hpp"
#include "SystemEventQueue.hpp"
#include "VideoReader.hpp"
#include "SlateSampler.hpp"
#include "VideoRecorder.hpp"

#include "mdns/ndi_mdns.hpp"

class VideoController
{
public:
  SlateSampler slate;
  struct StatusInfo
  {
    bool recording = false;
    std::string error;
    std::uint32_t recordingDuration = 0;
    // Whether a reader is running, and the PC time (UTC ms) its last video
    // frame arrived; 0 before the first frame.  Together they tell whether the
    // camera is actually delivering video, recording or not.
    bool readerRunning = false;
    bool reconnecting = false;
    double previewFps = 0, previewTarget = 0;
    int previewWidth = 0, previewHeight = 0;
    std::string ptpStatus, healthSerial;
    std::vector<CaptureSample> captureSamples;
    std::int64_t lastFrameArrivalMilli = 0;
    FrameProcessor::StatusInfo frameProcessor;

    friend std::ostream &operator<<(std::ostream &os, const StatusInfo &info)
    {
      os << "{recording=" << info.recording
         << ", error='" << info.error << "'"
         << ", duration=" << info.recordingDuration
         << ", frameProcessor=" << info.frameProcessor << "}";
      return os;
    }
  };

private:
  std::shared_ptr<CaptureHealth> health = std::make_shared<CaptureHealth>();
  std::string activeProtocol;
  std::string srcName;
  std::string encoder;
  std::string dir;
  std::string prefix;
  std::string waypoint;
  int interval;
  std::thread monitorThread;
  std::atomic<bool> monitorStopRequested;

  std::chrono::steady_clock::time_point startTime;
  std::string status;
  std::recursive_mutex
      controlMutex; ///< Mutex for synchronizing access to start/stop actions.
  std::shared_ptr<VideoRecorder> videoRecorder;
  std::shared_ptr<FrameProcessor> frameProcessor;
  std::shared_ptr<VideoReader> videoReader;
  BaslerControls activeBasler;
  std::shared_ptr<MulticastReceiver> mcastListener;
  StatusInfo statusInfo;
  bool previewRequested = false;
  bool readerRunning = false;
  std::atomic<std::int64_t> lastFrameArrivalMilli{0};
  std::atomic<bool> baslerDisconnected{false};
  std::string activeSourceName;
  FramePtr lastPreviewFrame;
  // Count delivered video frames before the UI samples the preview. Protected
  // by frameSinkMutex, independent of encoder throughput and wall-clock steps.
  struct PreviewMeter
  {
    using Clock = std::chrono::steady_clock;
    Clock::time_point start{}, last{};
    unsigned intervals = 0;
    double fps = 0;
    void observe()
    {
      const auto now = Clock::now();
      if (start == Clock::time_point{} || now - last >= std::chrono::seconds(3))
      {
        start = now;
        intervals = 0;
        fps = 0;
      }
      else
      {
        ++intervals;
        const auto elapsed = std::chrono::duration<double>(now - start).count();
        if (elapsed >= 1.0)
        {
          fps = intervals / elapsed;
          start = now;
          intervals = 0;
        }
      }
      last = now;
    }
  } previewMeter;
  std::mutex frameSinkMutex;
  std::atomic<int> frameRotation{0};
  FrameIntervalMonitor frameIntervalMonitor;

  // mdns
  std::condition_variable scanWake;
  bool scanRequested = false;
  bool scanBasler = false;
  // True from a searchCameras() request until a scan started after it completes.
  bool rescanPending = false;
  bool scanInProgress = false;
  bool initialScanComplete = false;
  int completedScans = 0;
  std::thread mdnsScanThread;
  std::vector<VideoReader::CameraInfo> camList;
  std::string baslerError;
  std::mutex scanMutex;
  std::atomic<bool> scanEnabled;
  std::atomic<bool> scanPaused{false};

  bool isRecording()
  {
    std::lock_guard<std::mutex> lock(frameSinkMutex);
    return frameProcessor != nullptr;
  }

  bool findCamera(const std::string &cameraName, VideoReader::CameraInfo &camera)
  {
    std::unique_lock<std::mutex> lock(scanMutex);
    for (auto &cam : camList)
    {
      if (cam.name == cameraName)
      {
        camera = cam;
        return true;
      }
    }
    return false;
  }

  std::string ensureVideoReader(const std::string &protocol)
  {
    if (activeProtocol == protocol && videoReader)
    {
      return "";
    }

    if (readerRunning && videoReader)
    {
      videoReader->stop();
      readerRunning = false;
    }

    activeProtocol = protocol;
    videoReader = nullptr;

    if (protocol == "BASLER")
    {
#ifdef HAVE_BASLER
      videoReader = createBaslerReader(activeBasler);
#endif
      if (!videoReader)
      {
        return "Basler support not compiled in.";
      }
    }
    else if (protocol == "SRT")
    {
      videoReader = createSrtReader();
    }
    else if (protocol == "NDI")
    {
      videoReader = createNdiReader();
    }
    else
    {
      videoReader = createSrtReader();
    }

    return "";
  }

  std::shared_ptr<CaptureHealth> healthFor(const std::string &serial)
  {
    if (health->serial != serial)
    {
      health = std::make_shared<CaptureHealth>();
      health->serial = serial;
    }
    return health;
  }

  std::string startReader(const VideoReader::CameraInfo &camera,
                          const std::string &protocol, BaslerControls controls)
  {
    if (camera.basler && !activeBasler.matches(controls))
    {
      if (videoReader && activeProtocol == "BASLER")
      {
        stopReader();
        videoReader.reset();
      }
      activeBasler = controls;
    }
    if (camera.basler != (protocol == "BASLER"))
      return "Selected camera and protocol do not match.";
    if (readerRunning && !baslerDisconnected && activeProtocol == protocol && activeSourceName == camera.name)
    {
      return "";
    }

    if (readerRunning && videoReader)
    {
      videoReader->stop();
      readerRunning = false;
    }

    auto err = ensureVideoReader(protocol);
    if (!err.empty())
    {
      return err;
    }
    if (!videoReader)
    {
      return "Error: Unable to create video reader.";
    }

    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      lastPreviewFrame = nullptr;
    }

    if (camera.basler)
    {
      videoReader->health = healthFor(camera.address);
    }
    baslerDisconnected = false;
    lastFrameArrivalMilli = 0;
    frameIntervalMonitor.reset();
    // Frame interval warnings are only for SRT sources.
    const bool checkFrameIntervals = protocol == "SRT";
    err = videoReader->start(camera, [this, checkFrameIntervals, basler = camera.basler, arrivals = basler_clock::ArrivalWindow{}](FramePtr frame) mutable
                             {
                               if (frame->frameType == Frame::SOURCE_DISCONNECTED && basler)
                               {
                                 std::lock_guard<std::mutex> lock(frameSinkMutex);
                                 baslerDisconnected = true;
                                 lastPreviewFrame = nullptr;
                               }
                               if (checkFrameIntervals)
                               {
                                 frameIntervalMonitor.addFrame(frame);
                               }
                               if (frame->frameType == Frame::FrameType::VIDEO)
                               {
                                 lastFrameArrivalMilli = std::chrono::duration_cast<std::chrono::milliseconds>(
                                                             std::chrono::system_clock::now().time_since_epoch())
                                                             .count();
                               }
                               if (frame->frameType == Frame::FrameType::VIDEO &&
                                   frameRotation.load() != 0)
                               {
                                 const int rotation = frameRotation.load();
                                 auto rotated = frame->pixelFormat == Frame::UYVY422
                                                    ? rotateUyvyToI420(frame, rotation)
                                                : rotation == -180
                                                    ? rotateFrame180(frame)
                                                    : rotateFrame90(frame, rotation == 90);
                                 if (rotated)
                                   frame = rotated;
                               }
                               // Collect during preview too. Attach the estimate at capture time,
                               // so encoder backlog cannot move a split's sampling window.
                               int64_t candidate = INT64_MIN;
                               if (basler)
                               {
                                 if (frame->frameType == Frame::VIDEO)
                                   candidate = arrivals.observe(frame->timestamp, frame->receivedTs100ns, frame->ptpLocked);
                                 else
                                   arrivals = {};
                               }
                               std::shared_ptr<FrameProcessor> processor;
                               {
                                 std::lock_guard<std::mutex> lock(frameSinkMutex);
                                 if (frame->frameType == Frame::FrameType::VIDEO)
                                 {
                                   if (!lastPreviewFrame || lastPreviewFrame->xres != frame->xres ||
                                       lastPreviewFrame->yres != frame->yres)
                                     previewMeter = {};
                                   previewMeter.observe();
                                   lastPreviewFrame = frame;
                                   if (basler && baslerDisconnected) baslerDisconnected = false;
                                 }
                                 processor = frameProcessor;
                               }
                               if (!basler || !processor || frame->frameType != Frame::VIDEO)
                                 slate.sample(*frame);
                               if (processor)
                               {
                                 processor->addFrame(frame, candidate);
                               } });
    if (!err.empty())
    {
      return err;
    }

    readerRunning = true;
    activeSourceName = camera.name;
    scanPaused = true;
    return "";
  }

  void stopReader()
  {
    if (readerRunning && videoReader)
    {
      videoReader->stop();
    }
    readerRunning = false;
    activeSourceName.clear();
    slate.reset();
    frameIntervalMonitor.reset();
    scanPaused = false;
    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      lastPreviewFrame = nullptr;
    }
  }

  void mdnsScanLoop()
  {
    std::cout << "mDns Scan loop started" << std::endl;
    while (scanEnabled)
    {
      bool requested, basler;
      {
        std::lock_guard<std::mutex> lock(scanMutex);
        basler = scanBasler;
        requested = scanRequested;
        scanRequested = false;
      }
      if (requested && isRecording())
      {
        // Never add mDNS traffic while recording; the periodic scan is paused too.
        std::lock_guard<std::mutex> lock(scanMutex);
        if (!scanRequested)
        {
          rescanPending = false;
        }
        requested = false;
      }
      const auto nextScan = std::chrono::steady_clock::now() + std::chrono::seconds(5);
      if (!scanPaused || requested)
      {
        // Notify the UI on actual discovery, including automatic scans.
        auto notifyScan = [basler](bool active) {
          sendMessageToRenderer("camera-discovery",
              std::make_shared<json>(json{{"basler", basler}, {"active", active}}));
        };
        {
          std::lock_guard<std::mutex> lock(scanMutex);
          if (basler != scanBasler) continue;
          scanInProgress = true;
        }
        notifyScan(true);
        std::vector<VideoReader::CameraInfo> list;
        std::string baslerIssue;
        if (!basler)
        {
          // Reopen sockets on every scan to recover after network/permission changes.
          // A fresh instance enumerates interfaces itself, so periodic
          // re-enumeration is not needed.
          ndi_mdns::DiscoverOptions opt;
          opt.timeout = std::chrono::seconds(2);
          opt.debug = false;
          opt.reenumerate_interval_ms = 0;
          ndi_mdns::NdiMdns mdns(opt);
          auto ndilist = mdns.discover();
          for (auto &s : ndilist)
          {
            if (!s.ipv4.empty())
            {
              list.push_back(
                  VideoReader::CameraInfo(s.instance_label, s.ipv4[0], s.port));
            }
            std::cout << s.instance << " -> " << s.host << ":" << s.port << "\n";
            std::cout << "NDI Source: " << s.instance_label << " [" << s.service << "." << s.domain << "] -> "
                      << s.host << ":" << s.port << std::endl;
            for (auto &ip : s.ipv4)
              std::cout << "  A    " << ip << "\n";
            for (auto &ip : s.ipv6)
              std::cout << "  AAAA " << ip << "\n";
            for (auto &kv : s.txt)
              std::cout << "  TXT  " << kv << "\n";
          }
        }
#ifdef HAVE_BASLER
        else
        {
          try
          {
            list = createBaslerReader()->getCameraList();
            for (auto &device : list)
              device.basler = true;
          }
          catch (const std::exception &ex)
          {
            baslerIssue = ex.what();
          }
        }
#endif
        {
          std::unique_lock<std::mutex> lock(scanMutex);
          scanInProgress = false;
          // A source switch can happen while discovery is blocking.
          if (basler != scanBasler)
            continue;
          baslerError = std::move(baslerIssue);
          camList = list;
          completedScans++;
          // The first scan on a fresh macOS launch can come back empty while the
          // Local Network permission prompt is showing, so allow a second pass.
          if (basler || !list.empty() || completedScans >= 2)
          {
            initialScanComplete = true;
          }
          if (requested && !scanRequested)
          {
            rescanPending = false;
          }
        }
        notifyScan(false);
      }
      std::unique_lock<std::mutex> lock(scanMutex);
      scanWake.wait_until(lock, nextScan,
                        [this] { return scanRequested || !scanEnabled; });
    }

    std::cout << "mDns Scan loop stopped" << std::endl;
  }

public:
  VideoController()
  {
    scanEnabled = true;

    monitorStopRequested = false;
    monitorThread = std::thread(&VideoController::monitorLoop, this);

    mcastListener = std::shared_ptr<MulticastReceiver>(
        new MulticastReceiver("239.215.23.42", 52342));
    mcastListener->setMessageCallback([this](const json &j)
                                      {
                                        // std::cerr << "Received JSON: " << j.dump() << std::endl;
                                        auto command = j.value<std::string>("cmd", "");
                                        auto waypoint = j.value<std::string>("wp","");
                                        // std::cerr << "cmd=" << command << " wp=" << waypoint << " this->wp='" << this->waypoint << "'" << std::endl;
                                        if (command == "split-video" && this->frameProcessor && (this->waypoint.empty() || this->waypoint == waypoint))
                                        {
                                          std::cerr << "Splitting Video" << std::endl;
                                          this->frameProcessor->splitFile();
                                        }
                                        // Allow renderer access to mcast messages
                                        sendMessageToRenderer("mcast", std::make_shared<json>(j)); });

    auto retval = mcastListener->start();
    if (!retval.empty())
    {
      SystemEventQueue::push("VID", "Error: Unable to create mcast listener.");
    }

    mdnsScanThread = std::thread(&VideoController::mdnsScanLoop, this);
  }
  ~VideoController()
  {
    SystemEventQueue::push("VID", "Stopping multicast listener...");
    mcastListener->stop();
    mcastListener = nullptr;

    monitorStopRequested = true;

    stop();
    stopPreview();
    {
      std::lock_guard<std::mutex> lock(scanMutex);
      scanEnabled = false;
    }
    scanWake.notify_all();
    scanPaused = true;

    videoReader = nullptr;
    if (monitorThread.joinable())
    {
      monitorThread.join();
    }

    if (mdnsScanThread.joinable())
    {
      mdnsScanThread.join();
    }
  }

  void setWaypoint(std::string &waypoint)
  {
    this->waypoint = waypoint;
  }

  /**
   * Make sure a file that closes soon owns a crossing at tsMilli (UTC). Returns "OK"
   * when that needs a split, "Ignored" when a closed or closing file already owns it,
   * or "Not recording".
   */
  std::string splitAt(int64_t tsMilli)
  {
    std::shared_ptr<FrameProcessor> processor;
    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      processor = frameProcessor;
    }
    if (!processor)
    {
      return "Not recording";
    }
    return processor->splitAt(uint64_t(tsMilli) * 10000ULL) ? "OK" : "Ignored";
  }

  void searchCameras(bool basler, bool force)
  {
    {
      std::lock_guard<std::mutex> lock(scanMutex);
      if (basler != scanBasler)
      {
        scanBasler = basler;
        scanInProgress = false;
        camList.clear();
        baslerError.clear();
        initialScanComplete = false;
        completedScans = 0;
      }
      else if (!force)
        return;
      scanRequested = true;
      rescanPending = true;
    }
    scanWake.notify_one();
  }

  std::vector<VideoReader::CameraInfo> getCameraList(bool &searchComplete,
                                                     bool &rescanInProgress, bool &searching,
                                                     std::string &baslerIssue)
  {
    // std::lock_guard<std::recursive_mutex> lock(controlMutex);
    // if (videoReader)
    // {
    //   return videoReader->getCameraList();
    // }
    std::unique_lock<std::mutex> lock(scanMutex);
    baslerIssue = baslerError;
    searchComplete = initialScanComplete;
    rescanInProgress = rescanPending;
    searching = scanInProgress;
    return camList;
  }

  StatusInfo getStatus()
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);

    // compute recording and recordingDuration status fields
    uint32_t elapsedSecondsUInt = 0;
    std::shared_ptr<FrameProcessor> processor;
    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      processor = frameProcessor;
      statusInfo.previewWidth = statusInfo.previewHeight = 0;
      statusInfo.previewFps = statusInfo.previewTarget = 0;
      if (!processor && lastPreviewFrame &&
          std::chrono::steady_clock::now() - previewMeter.last < std::chrono::seconds(3))
      {
        statusInfo.previewWidth = lastPreviewFrame->xres;
        statusInfo.previewHeight = lastPreviewFrame->yres;
        statusInfo.previewFps = previewMeter.fps;
        if (lastPreviewFrame->frame_rate_D > 0)
          statusInfo.previewTarget = double(lastPreviewFrame->frame_rate_N) / lastPreviewFrame->frame_rate_D;
      }
    }
    const auto recording = processor != nullptr && status == "";
    if (recording)
    {
      std::chrono::steady_clock::time_point endTime =
          std::chrono::steady_clock::now();
      std::chrono::duration<double> elapsed_seconds = endTime - startTime;
      elapsedSecondsUInt = static_cast<uint32_t>(elapsed_seconds.count());
    }
    statusInfo.recording = recording;
    statusInfo.recordingDuration = recording ? elapsedSecondsUInt : 0;
    statusInfo.captureSamples.clear();
    statusInfo.healthSerial.clear();
    if (activeProtocol == "BASLER")
    {
      statusInfo.healthSerial = health->serial;
      statusInfo.captureSamples = health->read();
    }
    statusInfo.reconnecting = readerRunning && baslerDisconnected;
    statusInfo.readerRunning = readerRunning && !statusInfo.reconnecting;
    statusInfo.lastFrameArrivalMilli = lastFrameArrivalMilli.load();
    const auto nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    statusInfo.ptpStatus = statusInfo.readerRunning && videoReader &&
        nowMs - statusInfo.lastFrameArrivalMilli <= 2000 ? videoReader->ptpStatus() : "";
    return statusInfo;
  }

  std::string start(const std::string srcName, const std::string protocol,
                    const std::string encoder,
                    const std::string dir, const std::string prefix,
                    const int interval,
                    const FrameProcessor::FRectangle cropArea,
                    const FrameProcessor::Guide guide,
                    const int rotation,
                    const int recordingQuality = 80,
                    const bool overlapRecording = true,
                    const int64_t timestampCorrection100ns = 0,
                    const bool useTimecode = false, BaslerControls controls = {})
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);
    this->srcName = srcName;
    this->encoder = encoder;
    this->dir = dir;
    this->prefix = prefix;
    this->interval = interval;
    frameRotation = rotation;
    statusInfo.error = "";
    statusInfo.frameProcessor.error = "";
    if (videoRecorder)
    {
      return "Video Controller already running";
    }

    VideoReader::CameraInfo camera;
    if (!findCamera(srcName, camera))
    {
      return "Camera source not found: " + srcName;
    }

    startTime = std::chrono::steady_clock::now();
    status = "";
    std::string retval = "";
#ifdef USE_APPLE
    if (encoder == "apple")
    {
      SystemEventQueue::push("VID", "Using Apple VideoToolbox encoder.");
      videoRecorder = createAppleRecorder();
    }
#endif

#ifdef USE_OPENCV
    if (encoder == "opencv")
    {
      SystemEventQueue::push("VID", "Using opencv encoder.");
      videoRecorder = createOpenCVRecorder();
      // default
    }
#endif

    if (encoder == "ffmpeg")
    {
      SystemEventQueue::push("VID", "Using ffmpeg encoder.");
      videoRecorder = createFfmpegRecorder(recordingQuality, false, overlapRecording);
      if (overlapRecording)
      {
        SystemEventQueue::push("VID", "Overlapped recording enabled.");
      }
    }

    if (encoder == "null")
    {
      SystemEventQueue::push("VID", "Using null encoder.");
      videoRecorder = createNullRecorder();
    }

    if (!videoRecorder)
    {
      auto msg = "Error: Unknown encoder type: " + encoder;
      SystemEventQueue::push("VID", msg);
      return msg;
    }

    // Only NDI carries a timecode; other readers already give the camera's capture time.
    const bool timecode = useTimecode && protocol == "NDI";
    auto processor = std::shared_ptr<FrameProcessor>(new FrameProcessor(
        dir, prefix, videoRecorder, interval, cropArea, guide, overlapRecording,
        timestampCorrection100ns, timecode, camera.basler ? &slate : nullptr));
    if (timecode)
    {
      SystemEventQueue::push("VID", "Frame times from the camera timecode.");
    }
    if (timestampCorrection100ns != 0)
    {
      std::ostringstream msg;
      msg << "Timestamp correction " << std::showpos << std::fixed << std::setprecision(1)
          << timestampCorrection100ns / 1e4 << " ms.";
      SystemEventQueue::push("VID", msg.str());
    }
    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      if (camera.basler) processor->health = healthFor(camera.address);
      slate.setRecording(camera.basler);
      frameProcessor = processor;
    }

    retval = startReader(camera, protocol, controls);
    if (!retval.empty())
    {
      {
        std::lock_guard<std::mutex> lock(frameSinkMutex);
        frameProcessor = nullptr;
        slate.setRecording(false);
      }
      processor->stop();
      videoRecorder->stop();
      videoRecorder = nullptr;
      return retval;
    }

    auto fpStatus = processor->getStatus();
    if (!fpStatus.recording)
    {
      {
        std::lock_guard<std::mutex> lock(frameSinkMutex);
        frameProcessor = nullptr;
        slate.setRecording(false);
      }
      processor->stop();
      videoRecorder->stop();
      videoRecorder = nullptr;
      if (!previewRequested)
      {
        stopReader();
      }
      return fpStatus.error;
    }

    return "";
  }

  std::string stop()
  {
    statusInfo.recording = false;
    std::shared_ptr<FrameProcessor> processor;
    {
      std::lock_guard<std::mutex> lock(frameSinkMutex);
      processor = frameProcessor;
      frameProcessor = nullptr;
      slate.setRecording(false);
    }
    if (!processor)
    {
      return "";
    }
    SystemEventQueue::push("VID", "Shutting down video controller...");

    SystemEventQueue::push("VID", "Stopping frame processor...");
    processor->stop();

    SystemEventQueue::push("VID", "Stopping recorder...");
    videoRecorder->stop();
    videoRecorder = nullptr;

    if (!previewRequested)
    {
      SystemEventQueue::push("VID", "Stopping video reader...");
      stopReader();
    }

    SystemEventQueue::push("VID", "VideoController stopped");
    return "";
  }

  std::string previewExposure(const std::string& name, const BaslerControls& controls)
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);
    if (videoRecorder) return "Stop recording before changing Basler settings.";
    if (!readerRunning || !videoReader || baslerDisconnected || activeProtocol != "BASLER" ||
        activeSourceName != name) return "Basler preview is no longer active";
    auto next = activeBasler;
    next.autoExposure = controls.autoExposure;
    next.exposureUs = controls.exposureUs;
    next.gain = controls.gain;
    auto error = videoReader->setExposure(next);
    if (error.empty()) activeBasler = next;
    return error;
  }

  BaslerLimits baslerLimits()
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);
    return videoReader ? videoReader->baslerLimits() : BaslerLimits{};
  }

  std::string startPreview(const std::string srcName, const std::string protocol,
                           const int rotation, BaslerControls controls = {})
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);
    if (videoRecorder && protocol == "BASLER") return "Stop recording before changing Basler settings.";
    frameRotation = rotation;
    VideoReader::CameraInfo camera;
    if (!findCamera(srcName, camera))
    {
      return "Camera source not found: " + srcName;
    }

    previewRequested = true;
    auto result = startReader(camera, protocol, controls);
    if (camera.basler && result.empty())
      SystemEventQueue::push("Basler", "Preview rotation " + std::to_string(rotation) + " degrees");
    return result;
  }

  std::string stopPreview()
  {
    std::lock_guard<std::recursive_mutex> lock(controlMutex);
    previewRequested = false;
    if (!videoRecorder)
    {
      stopReader();
    }
    return "";
  }

  FramePtr getLastFrame()
  {
    std::lock_guard<std::mutex> lock(frameSinkMutex);
    if (lastPreviewFrame)
    {
      return lastPreviewFrame;
    }
    return nullptr;
  }
  void monitorLoop()
  {
    while (!monitorStopRequested)
    {
      std::this_thread::sleep_for(std::chrono::milliseconds(1000));
      std::lock_guard<std::recursive_mutex> lock(controlMutex);
      std::shared_ptr<FrameProcessor> processor;
      {
        std::lock_guard<std::mutex> sinkLock(frameSinkMutex);
        processor = frameProcessor;
      }
      if (videoRecorder && processor)
      {
        statusInfo.frameProcessor = processor->getStatus();
        if (!statusInfo.frameProcessor.error.empty())
        {
          statusInfo.error = statusInfo.frameProcessor.error;
          SystemEventQueue::push("system", statusInfo.error);
          stop();
        }
      }
    }
  }
};
