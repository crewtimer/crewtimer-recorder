#include <algorithm>
#include <cstdint>
#include <cmath>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <napi.h>
#include <node.h>
#include <sstream>
#include <streambuf>

#ifdef __APPLE__
extern "C" void triggerMacOSLocalNetworkPermission();
#endif

extern "C"
{
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/imgutils.h>
#include <libavutil/log.h>
#include <libswscale/swscale.h>
}

#include "Message.hpp"
#include "SystemEventQueue.hpp"
#include "VideoController.hpp"
#include "visca/IViscaTcpClient.hpp"
#include "event/NativeEvent.hpp"
#include "opencv/FocusScore.hpp"

using json = nlohmann::json;
std::shared_ptr<VideoController> videoController;
std::unique_ptr<IViscaTcpClient> viscaClient;

// Encode a raw video frame as a JPEG using FFmpeg's MJPEG encoder.
// Works directly on YUV420P or UYVY422 input — no intermediate BGR step.
static std::vector<uint8_t> encodeFrameAsJpeg(const FramePtr &videoFrame, int quality)
{
  std::vector<uint8_t> result;

  const AVCodec *codec = avcodec_find_encoder(AV_CODEC_ID_MJPEG);
  if (!codec)
    return result;

  AVCodecContext *ctx = avcodec_alloc_context3(codec);
  if (!ctx)
    return result;

  ctx->width = videoFrame->xres;
  ctx->height = videoFrame->yres;
  ctx->pix_fmt = AV_PIX_FMT_YUV420P;
  ctx->color_range = AVCOL_RANGE_JPEG;
  ctx->time_base = AVRational{1, 25};
  ctx->flags |= AV_CODEC_FLAG_QSCALE;
  // Map quality 0-100 → QP 31-2 (lower QP = better)
  ctx->global_quality = FF_QP2LAMBDA * std::max(2, (100 - quality) / 3);

  if (avcodec_open2(ctx, codec, nullptr) < 0)
  {
    avcodec_free_context(&ctx);
    return result;
  }

  AVFrame *frame = av_frame_alloc();
  frame->format = AV_PIX_FMT_YUV420P;
  frame->color_range = AVCOL_RANGE_JPEG;
  frame->width = videoFrame->xres;
  frame->height = videoFrame->yres;
  frame->pts = 0;
  av_frame_get_buffer(frame, 32);

  // Build source plane/stride arrays for swscale
  AVPixelFormat srcFmt;
  const uint8_t *srcPlanes[4] = {};
  int srcStrides[4] = {};

  if (videoFrame->pixelFormat == Frame::PixelFormat::YUV420P)
  {
    srcFmt = AV_PIX_FMT_YUV420P;
    srcPlanes[0] = videoFrame->data;
    srcPlanes[1] = videoFrame->data + videoFrame->xres * videoFrame->yres;
    srcPlanes[2] = videoFrame->data + videoFrame->xres * videoFrame->yres * 5 / 4;
    srcStrides[0] = videoFrame->xres;
    srcStrides[1] = videoFrame->xres / 2;
    srcStrides[2] = videoFrame->xres / 2;
  }
  else // UYVY422
  {
    srcFmt = AV_PIX_FMT_UYVY422;
    srcPlanes[0] = videoFrame->data;
    srcStrides[0] = videoFrame->stride;
  }

  SwsContext *sws = sws_getContext(
      videoFrame->xres, videoFrame->yres, srcFmt,
      videoFrame->xres, videoFrame->yres, AV_PIX_FMT_YUV420P,
      SWS_BILINEAR, nullptr, nullptr, nullptr);

  if (sws)
  {
    sws_scale(sws, srcPlanes, srcStrides, 0, videoFrame->yres, frame->data, frame->linesize);
    sws_freeContext(sws);
  }

  AVPacket *pkt = av_packet_alloc();
  if (avcodec_send_frame(ctx, frame) == 0 && avcodec_receive_packet(ctx, pkt) == 0)
    result.assign(pkt->data, pkt->data + pkt->size);

  av_packet_free(&pkt);
  av_frame_free(&frame);
  avcodec_free_context(&ctx);
  return result;
}

Napi::Value
convertEventsToJS(const Napi::Env &env,
                  const std::vector<std::shared_ptr<SystemEvent>> &eventList)
{
  Napi::Array jsArray = Napi::Array::New(env);

  for (size_t i = 0; i < eventList.size(); ++i)
  {
    Napi::Object jsEvent = Napi::Object::New(env);
    jsEvent.Set("tsMilli", Napi::Number::New(env, eventList[i]->tsMilli));
    jsEvent.Set("subsystem", Napi::String::New(env, eventList[i]->subsystem));
    jsEvent.Set("message", Napi::String::New(env, eventList[i]->message));

    jsArray[i] = jsEvent;
  }

  return jsArray;
}

// Define a destructor to free uint8_t buffers
void FinalizeBuffer(Napi::Env env, void *data)
{
  // Clean up memory if necessary
  delete[] static_cast<uint8_t *>(data);
}

auto viscaStatusLogger = [](const std::string &msg)
{
  std::cout << "[STATUS] " << msg << std::endl;
  json config = {{"msg", msg}};
  sendMessageToRenderer("visca-status", std::make_shared<json>(config));
};

auto viscaStateLogger = [](const std::string &msg)
{
  std::cout << "[VISCA STATE] " << msg << std::endl;
  json config = {{"state", msg}};
  sendMessageToRenderer("visca-state", std::make_shared<json>(config));
};

static std::string getNapiStringField(
    Napi::Object &obj,
    const std::string &fieldName,
    const std::string &defaultValue = "")
{
  if (obj.Has(fieldName.c_str()))
  {
    return obj.Get(fieldName.c_str()).As<Napi::String>().Utf8Value();
  }
  return defaultValue;
}

// global for focus processing
static auto cropRect = FrameProcessor::FRectangle{0, 0, 0, 0};
static FrameProcessor::Guide guide;

// Struct for focus area configuration (replaces individual static variables)
struct FocusAreaConfig
{
  double xPct = 0;
  double yPct = 0.5;
  double sizePct = 0.2;
  bool enabled = true;
  void setFromNapi(Napi::Object &focus)
  {
    if (focus.Has("enabled"))
    {
      enabled = focus.Get("enabled").As<Napi::Boolean>();
    }
    if (focus.Has("xPct"))
    {
      xPct = focus.Get("xPct").As<Napi::Number>();
    }
    if (focus.Has("yPct"))
    {
      yPct = focus.Get("yPct").As<Napi::Number>();
    }
    if (focus.Has("sizePct"))
    {
      sizePct = focus.Get("sizePct").As<Napi::Number>();
    }
  }
};
static FocusAreaConfig focusAreaConfig;

static BaslerControls readBasler(const Napi::Object &props, const std::string &protocol)
{
  BaslerControls controls;
  if (protocol != "BASLER" || !props.Has("basler") || props.Get("basler").IsUndefined())
    return controls;
  auto value = props.Get("basler").As<Napi::Object>();
  auto number = [&](const char *key, int low, int high) {
    double v = value.Get(key).As<Napi::Number>().DoubleValue();
    if (!(v >= low && v <= high) || int(v) != v)
      throw std::invalid_argument(std::string("Invalid Basler ") + key);
    return int(v);
  };
  controls.width = number("width", 8, 65536);
  controls.height = number("height", 8, 65536);
  if ((controls.width | controls.height) & 1)
    throw std::invalid_argument("Basler dimensions must be even");
  controls.gain = number("gain", -100, 100);
  if (value.Has("mono"))
    controls.mono = value.Get("mono").As<Napi::Boolean>().Value();
  if (value.Has("maxFps"))
    controls.maxFps = value.Get("maxFps").As<Napi::Boolean>().Value();
  if (value.Has("enablePTP"))
    controls.enablePTP = value.Get("enablePTP").As<Napi::Boolean>().Value();
  controls.autoExposure = value.Get("autoExposure").As<Napi::Boolean>().Value();
  controls.exposureUs = number("exposureUs", 200, 100000);
  return controls;
}

static Napi::Object baslerRanges(Napi::Env env, const BaslerLimits &limits)
{
  auto range = [&](BaslerRange r) {
    auto obj = Napi::Object::New(env);
    obj.Set("min", r.min);
    obj.Set("max", r.max);
    obj.Set("step", r.step);
    return obj;
  };
  auto out = Napi::Object::New(env);
  out.Set("width", range(limits.width));
  out.Set("height", range(limits.height));
  out.Set("gain", range({limits.gainMin, limits.gainMax, 1}));
  out.Set("exposureUs", range({limits.exposureMin, limits.exposureMax, 1}));
  return out;
}

// Waiting for a camera acknowledgement must not block Electron's event loop.
class ExposureWorker final : public Napi::AsyncWorker {
  Napi::Promise::Deferred deferred;
  std::shared_ptr<VideoController> controller;
  std::string name, error;
  BaslerControls controls;
public:
  ExposureWorker(Napi::Env env, std::string camera, BaslerControls value)
      : Napi::AsyncWorker(env), deferred(Napi::Promise::Deferred::New(env)),
        controller(videoController), name(std::move(camera)), controls(value) {}
  Napi::Promise promise() { return deferred.Promise(); }
  void Execute() override { error = controller->previewExposure(name, controls); }
  void OnOK() override {
    auto reply = Napi::Object::New(Env());
    reply.Set("status", error.empty() ? "OK" : "Fail");
    if (!error.empty()) reply.Set("error", error);
    deferred.Resolve(reply);
  }
  void OnError(const Napi::Error& err) override { deferred.Reject(err.Value()); }
};

Napi::Object
nativeVideoRecorder(const Napi::CallbackInfo &info)
{

  Napi::Env env = info.Env();
  Napi::Object ret = Napi::Object::New(env);
  std::string op;
  VideoController::StatusInfo lastStatusInfo;
  ret.Set("status", Napi::String::New(env, "OK"));
  if (info.Length() < 1)
  {
    Napi::TypeError::New(env, "Wrong number of argumentps")
        .ThrowAsJavaScriptException();
    return ret;
  }

  auto args = info[0].As<Napi::Object>();
  if (!args.Has("op"))
  {
    Napi::TypeError::New(env, "Missing op field").ThrowAsJavaScriptException();
    return ret;
  }

  try
  {
    op = args.Get("op").As<Napi::String>().Utf8Value();
    if (!videoController)
    {
      videoController = std::shared_ptr<VideoController>(new VideoController());
    }
    if (!viscaClient)
    {
      viscaClient = createViscaTcpClient(
          viscaStatusLogger,
          viscaStateLogger,
          5, // connect timeout
          2  // send timeout
      );
    }
    if (op == "settings")
    {
      if (!args.Has("props"))
      {
        Napi::TypeError::New(env, "Missing props field")
            .ThrowAsJavaScriptException();
        return ret;
      }
      auto props = args.Get("props").As<Napi::Object>();
      if (props.Has("waypoint"))
      {
        auto waypoint = props.Get("waypoint").As<Napi::String>().Utf8Value();
        videoController->setWaypoint(waypoint);
      }
      else if (props.Has("focusArea"))
      {
        auto focusArea = props.Get("focusArea").As<Napi::Object>();
        focusAreaConfig.setFromNapi(focusArea);
      }
      return ret;
    }
    else if (op == "start-recording")
    {
      if (!args.Has("props"))
      {
        Napi::TypeError::New(env, "Missing props field")
            .ThrowAsJavaScriptException();
        return ret;
      }

      auto props = args.Get("props").As<Napi::Object>();
      std::vector<std::string> prop_names = {
          "recordingFolder", "recordingPrefix", "recordingDuration",
          "networkCamera", "cropArea", "guide"};
      for (const auto &name : prop_names)
      {
        if (!props.Has(name.c_str()))
        {
          std::stringstream ss;
          ss << "Missing recordingProp: " << name;
          Napi::TypeError::New(env, ss.str()).ThrowAsJavaScriptException();
          return ret;
        }
      }
      auto protocol = getNapiStringField(props, "protocol", "SRT");
      const int rotation = props.Has("rotation")
                               ? props.Get("rotation").As<Napi::Number>().Int32Value()
                               : 0;
      if (rotation != -180 && rotation != -90 && rotation != 0 && rotation != 90)
      {
        Napi::TypeError::New(env, "rotation must be -180, -90, 0, or 90")
            .ThrowAsJavaScriptException();
        return ret;
      }
      int recordingQuality = 80;
      if (props.Has("recordingQuality"))
      {
        auto value = props.Get("recordingQuality");
        const double quality = value.IsNumber()
                                   ? value.As<Napi::Number>().DoubleValue()
                                   : 0;
        if (!std::isfinite(quality) || quality < 1 || quality > 100 ||
            std::floor(quality) != quality)
        {
          Napi::TypeError::New(env, "recordingQuality must be an integer from 1 to 100")
              .ThrowAsJavaScriptException();
          return ret;
        }
        recordingQuality = static_cast<int>(quality);
      }
      // On unless explicitly turned off.
      const bool overlapRecording = !(props.Has("overlapRecording") &&
                                      props.Get("overlapRecording").IsBoolean()) ||
                                    props.Get("overlapRecording").As<Napi::Boolean>().Value();
      // Added to each frame timestamp, in 100 ns units; none unless given.
      int64_t timestampCorrection100ns = 0;
      if (props.Has("timestampCorrection100ns"))
      {
        auto value = props.Get("timestampCorrection100ns");
        const double correction = value.IsNumber()
                                      ? value.As<Napi::Number>().DoubleValue()
                                      : NAN;
        // Up to one second either way.
        if (!std::isfinite(correction) || correction < -1e7 || correction > 1e7 ||
            std::floor(correction) != correction)
        {
          Napi::TypeError::New(env, "timestampCorrection100ns must be an integer from -10000000 to 10000000")
              .ThrowAsJavaScriptException();
          return ret;
        }
        timestampCorrection100ns = static_cast<int64_t>(correction);
      }
      // Frame times from the camera's timecode instead of its timestamp; off unless given.
      const bool useTimecode = props.Has("useTimecode") && props.Get("useTimecode").IsBoolean() &&
                               props.Get("useTimecode").As<Napi::Boolean>().Value();
      auto folder = props.Get("recordingFolder").As<Napi::String>().Utf8Value();
      auto prefix = getNapiStringField(props, "recordingPrefix", "CT_");
      auto networkCamera =
          props.Get("networkCamera").As<Napi::String>().Utf8Value();
      auto interval =
          props.Get("recordingDuration").As<Napi::Number>().Uint32Value();
      auto cropArea = props.Get("cropArea").As<Napi::Object>();

      if (cropArea.Has("x") && cropArea.Has("y") && cropArea.Has("width") &&
          cropArea.Has("height"))
      {
        cropRect = FrameProcessor::FRectangle{
            cropArea.Get("x").As<Napi::Number>().FloatValue(),
            cropArea.Get("y").As<Napi::Number>().FloatValue(),
            cropArea.Get("width").As<Napi::Number>().FloatValue(),
            cropArea.Get("height").As<Napi::Number>().FloatValue()};
      }
      auto guideObj = props.Get("guide").As<Napi::Object>();
      guide.pt1 = guideObj.Get("pt1").As<Napi::Number>().FloatValue();
      guide.pt2 = guideObj.Get("pt2").As<Napi::Number>().FloatValue();

      auto result = videoController->start(networkCamera, protocol, "ffmpeg", folder, prefix,
                                           interval, cropRect, guide, rotation, recordingQuality,
                                           overlapRecording, timestampCorrection100ns,
                                           useTimecode, readBasler(props, protocol));
      if (!result.empty())
      {
        std::cerr << "Error: " << result << std::endl;
        ret.Set("status", Napi::String::New(env, "Fail"));
        ret.Set("error", Napi::String::New(env, result));
      }
      else
      {
        std::cout << "recording started" << std::endl;
      }

      return ret;
    }
    else if (op == "split-video")
    {
      if (!args.Has("props"))
      {
        Napi::TypeError::New(env, "Missing props field")
            .ThrowAsJavaScriptException();
        return ret;
      }
      auto props = args.Get("props").As<Napi::Object>();
      if (!props.Has("tsMilli") || !props.Get("tsMilli").IsNumber())
      {
        Napi::TypeError::New(env, "tsMilli must be a number")
            .ThrowAsJavaScriptException();
        return ret;
      }
      const auto tsMilli = props.Get("tsMilli").As<Napi::Number>().Int64Value();
      ret.Set("status", Napi::String::New(env, videoController->splitAt(tsMilli)));
      return ret;
    }
    else if (op == "stop-recording")
    {
      if (videoController)
      {
        auto err = videoController->stop();
        std::cerr << "Recorder stopped with status: " << err << std::endl;
      }
      return ret;
    }
    else if (op == "basler-exposure")
    {
      auto props = args.Get("props").As<Napi::Object>();
      if (!props.Has("basler")) throw std::invalid_argument("Missing Basler controls");
      auto worker = new ExposureWorker(env, getNapiStringField(props, "networkCamera"), readBasler(props, "BASLER"));
      auto promise = worker->promise();
      worker->Queue();
      return promise;
    }
    else if (op == "start-preview")
    {
      if (!args.Has("props"))
      {
        Napi::TypeError::New(env, "Missing props field")
            .ThrowAsJavaScriptException();
        return ret;
      }

      auto props = args.Get("props").As<Napi::Object>();
      auto protocol = getNapiStringField(props, "protocol", "SRT");
      auto networkCamera = getNapiStringField(props, "networkCamera");
      const int rotation = props.Has("rotation")
                               ? props.Get("rotation").As<Napi::Number>().Int32Value()
                               : 0;
      if (rotation != -180 && rotation != -90 && rotation != 0 && rotation != 90)
      {
        Napi::TypeError::New(env, "rotation must be -180, -90, 0, or 90")
            .ThrowAsJavaScriptException();
        return ret;
      }
      auto result = videoController->startPreview(networkCamera, protocol, rotation, readBasler(props, protocol));
      if (result.empty() && protocol == "BASLER")
        ret.Set("baslerLimits", baslerRanges(env, videoController->baslerLimits()));
      if (!result.empty())
      {
        ret.Set("status", Napi::String::New(env, "Fail"));
        ret.Set("error", Napi::String::New(env, result));
      }
      return ret;
    }
    else if (op == "stop-preview")
    {
      if (videoController)
      {
        auto err = videoController->stopPreview();
        if (!err.empty())
        {
          ret.Set("status", Napi::String::New(env, "Fail"));
          ret.Set("error", Napi::String::New(env, err));
        }
      }
      return ret;
    }
    else if (op == "get-camera-list")
    {

      if (videoController)
      {
        videoController->searchCameras(args.Get("scanBasler").ToBoolean().Value(),
                                       args.Get("rescan").ToBoolean().Value());
        bool initialScanComplete = false;
        bool rescanInProgress = false;
        bool searching = false;
        std::string baslerIssue;
        auto cameras = videoController->getCameraList(initialScanComplete, rescanInProgress, searching, baslerIssue);
        ret.Set("searching", Napi::Boolean::New(env, searching));
        // Check the cached adapter independently of camera enumeration.
#ifdef HAVE_BASLER
        std::string loaderError;
        const char *baslerStatus = nts::adapterStatus(loaderError);
        if (!loaderError.empty()) baslerIssue = loaderError;
#else
        const char *baslerStatus = "not-built";
        baslerIssue = "This build does not include the Basler adapter.";
#endif
        ret.Set("baslerStatus", Napi::String::New(env, baslerStatus));
        if (!baslerIssue.empty()) ret.Set("baslerError", Napi::String::New(env, baslerIssue));
        ret.Set("initialScanComplete", Napi::Boolean::New(env, initialScanComplete));
        ret.Set("rescanInProgress", Napi::Boolean::New(env, rescanInProgress));

        Napi::Array arr = Napi::Array::New(env, cameras.size());
        size_t index = 0;
        for (auto &camera : cameras)
        {
          auto item = Napi::Object::New(env);
          item.Set("name", Napi::String::New(env, camera.name));
          item.Set("address", Napi::String::New(env, camera.address));
          if (camera.basler)
            item.Set("basler", Napi::Boolean::New(env, true));
          arr.Set(index++, item);
        }

        ret.Set("cameras", arr);
        ret.Set("status", Napi::String::New(env, "OK"));
      }
      else
      {
        ret.Set("status", Napi::String::New(env, "Fail"));
        ret.Set("error", Napi::String::New(env, "No recorder running"));
      }
      return ret;
    }
    else if (op == "recording-status")
    {
      if (videoController)
      {
        auto status = videoController->getStatus();
        lastStatusInfo = status;
        ret.Set("status", Napi::String::New(env, "OK"));
        ret.Set("error", Napi::String::New(env, status.error));
        ret.Set("recording", Napi::Boolean::New(env, status.recording));
        ret.Set("ptpStatus", Napi::String::New(env, status.ptpStatus));
        if (!status.healthSerial.empty())
        {
          ret.Set("healthSerial", status.healthSerial);
          auto samples = Napi::Array::New(env, status.captureSamples.size());
          uint32_t index = 0;
          for (const auto &s : status.captureSamples)
          {
            auto row = Napi::Object::New(env);
            row.Set("timeMs", Napi::Number::New(env, static_cast<double>(s.timeMs)));
            row.Set("monoMs", Napi::Number::New(env, static_cast<double>(s.monoMs)));
            row.Set("seconds", Napi::Number::New(env, static_cast<double>(s.seconds)));
            row.Set("targetFps", Napi::Number::New(env, static_cast<double>(s.targetFps)));
            row.Set("gapMs", Napi::Number::New(env, static_cast<double>(s.gapMs)));
            row.Set("frames", Napi::Number::New(env, static_cast<double>(s.frames)));
            row.Set("missing", Napi::Number::New(env, static_cast<double>(s.missing)));
            row.Set("incomplete", Napi::Number::New(env, static_cast<double>(s.incomplete)));
            row.Set("queueDrops", Napi::Number::New(env, static_cast<double>(s.queueDrops)));
            row.Set("disconnects", Napi::Number::New(env, static_cast<double>(s.disconnects)));
            row.Set("resends", Napi::Number::New(env, static_cast<double>(s.resends)));
            row.Set("underruns", Napi::Number::New(env, static_cast<double>(s.underruns)));
            samples.Set(index++, row);
          }
          ret.Set("captureSamples", samples);
        }
        if (!status.recording && status.readerRunning && status.previewWidth > 0)
        {
          auto preview = Napi::Object::New(env);
          preview.Set("width", status.previewWidth);
          preview.Set("height", status.previewHeight);
          preview.Set("fps", status.previewTarget);
          preview.Set("measuredFps", status.previewFps);
          ret.Set("preview", preview);
        }
        ret.Set("reconnecting", Napi::Boolean::New(env, status.reconnecting));
        ret.Set("readerRunning", Napi::Boolean::New(env, status.readerRunning));
        ret.Set("lastFrameArrivalMilli",
                Napi::Number::New(env, static_cast<double>(status.lastFrameArrivalMilli)));
        if (status.recording)
        {

          ret.Set("recordingDuration",
                  Napi::Number::New(env, status.recordingDuration));
          auto frameProcessor = Napi::Object::New(env);
          ret.Set("frameProcessor", frameProcessor);
          frameProcessor.Set(
              "recording",
              Napi::Boolean::New(env, status.frameProcessor.recording));
          frameProcessor.Set(
              "error", Napi::String::New(env, status.frameProcessor.error));
          frameProcessor.Set(
              "filename",
              Napi::String::New(env, status.frameProcessor.filename));
          frameProcessor.Set(
              "width", Napi::Number::New(env, status.frameProcessor.width));
          frameProcessor.Set(
              "height", Napi::Number::New(env, status.frameProcessor.height));
          frameProcessor.Set("fps",
                             Napi::Number::New(env, status.frameProcessor.fps));
          frameProcessor.Set("measuredFps",
                             Napi::Number::New(env, status.frameProcessor.measuredFps));
          frameProcessor.Set("clockOffsetMs",
                             Napi::Number::New(env, status.frameProcessor.clockOffsetMs));
          frameProcessor.Set("lowFrameRate",
                             Napi::Boolean::New(env, status.frameProcessor.lowFrameRate));
          frameProcessor.Set("frameBacklog", Napi::Number::New(env, status.frameProcessor.frameBacklog));
          frameProcessor.Set("lastTsMilli", Napi::Number::New(env, status.frameProcessor.lastTsMilli));
          frameProcessor.Set("sliceEndMilli", Napi::Number::New(env, status.frameProcessor.sliceEndMilli));
        }
      }
      else
      {
        ret.Set("status", Napi::String::New(env, "OK"));
      }
      return ret;
    }
    else if (op == "slate-samples")
    {
      if (!args.Get("points").IsArray())
        throw std::invalid_argument("Missing LED sampling points");
      auto input = args.Get("points").As<Napi::Array>();
      if (input.Length() != 0 && input.Length() != 16 && input.Length() != 48)
        throw std::invalid_argument("Expected 8 or 24 LEDs");
      std::vector<double> points;
      for (uint32_t i = 0; i < input.Length(); ++i)
      {
        const double v = input.Get(i).As<Napi::Number>().DoubleValue();
        if (!(v >= 0 && v <= 1)) throw std::invalid_argument("LED coordinate outside image");
        points.push_back(v);
      }
      auto batch = videoController->slate.drain(points);
      auto samples = Napi::Float64Array::New(env, batch.values.size());
      std::copy(batch.values.begin(), batch.values.end(), samples.Data());
      ret.Set("samples", samples);
      ret.Set("epoch", batch.epoch);
      ret.Set("missed", batch.missed);
      ret.Set("cameraUs", double(batch.cameraUs));
      ret.Set("pcUs", double(batch.pcUs));
      ret.Set("ptpLocked", batch.ptpLocked);
      return ret;
    }
    else if (op == "grab-frame")
    {
      // grab a JPEG-encoded frame from the input stream
      if (!videoController)
      {
        return ret;
      }

      auto videoFrame = videoController->getLastFrame();
      if (!videoFrame)
      {
        return ret;
      }

      auto jpegBuffer = encodeFrameAsJpeg(videoFrame, 75);
      if (jpegBuffer.empty())
        return ret;

      auto bufferData = Napi::Buffer<uint8_t>::New(env, jpegBuffer.size());
      std::copy(jpegBuffer.begin(), jpegBuffer.end(), bufferData.Data());

      double focusScore = 0.0;
      if (focusAreaConfig.enabled)
      {
        auto x = static_cast<int>(focusAreaConfig.xPct * videoFrame->xres) & ~1;
        auto y = static_cast<int>(focusAreaConfig.yPct * videoFrame->yres);
        cv::Point center(x, y);
        focus::Options opt;
        opt.roiSize = static_cast<int>(videoFrame->yres * focusAreaConfig.sizePct) & ~1;
        if (opt.roiSize < 32)
        {
          opt.roiSize = std::max(64, videoFrame->yres / 8);
          std::cerr << "pct: " << focusAreaConfig.sizePct << " roi=" << opt.roiSize << std::endl;
        }

        int roi_x = std::max(0, x - opt.roiSize / 2) & ~1;
        int roi_y = std::max(0, y - opt.roiSize / 2);
        int roi_w = std::min(opt.roiSize, videoFrame->xres - roi_x) & ~1;
        int roi_h = std::min(opt.roiSize, videoFrame->yres - roi_y);
        cv::Rect roiRect(roi_x, roi_y, roi_w, roi_h);

        cv::Mat gray;
        if (videoFrame->pixelFormat == Frame::PixelFormat::YUV420P)
        {
          // Y plane is already luma — extract ROI directly, no conversion needed
          cv::Mat yPlane(videoFrame->yres, videoFrame->xres, CV_8UC1,
                         videoFrame->data, videoFrame->xres);
          gray = yPlane(roiRect).clone();
        }
        else
        {
          cv::Mat fullUyvy(videoFrame->yres, videoFrame->xres, CV_8UC2,
                           videoFrame->data, videoFrame->stride);
          cv::cvtColor(fullUyvy(roiRect), gray, cv::COLOR_YUV2GRAY_UYVY);
        }

        focusScore = focus::scoreAt(gray, center, opt);
      }

      ret.Set("data", bufferData);
      ret.Set("width", Napi::Number::New(env, videoFrame->xres));
      ret.Set("height", Napi::Number::New(env, videoFrame->yres));
      ret.Set("totalBytes", Napi::Number::New(env, jpegBuffer.size()));
      ret.Set("tsMilli", Napi::Number::New(env, videoFrame->timestamp / 10000));
      ret.Set("focus", Napi::Number::New(env, focusScore));
      return ret;
    }
    else if (op == "send-visca-cmd")
    {
      if (!args.Has("props"))
      {
        Napi::TypeError::New(env, "Missing props field")
            .ThrowAsJavaScriptException();
        return ret;
      }

      auto props = args.Get("props").As<Napi::Object>();
      if (!props.Has("data"))
      {
        Napi::TypeError::New(env, "Missing data field for send-visca-cmd")
            .ThrowAsJavaScriptException();
        return ret;
      }
      if (!props.Has("id"))
      {
        Napi::TypeError::New(env, "Missing ip field for send-visca-cmd")
            .ThrowAsJavaScriptException();
        return ret;
      }
      if (!props.Has("ip"))
      {
        Napi::TypeError::New(env, "Missing ip field for send-visca-cmd")
            .ThrowAsJavaScriptException();
        return ret;
      }
      uint16_t port = 52381;
      if (props.Has("port"))
      {
        port = props.Get("port").As<Napi::Number>().Uint32Value();
      }
      auto id = props.Get("id").As<Napi::String>().Utf8Value();
      auto ip = props.Get("ip").As<Napi::String>().Utf8Value();
      auto payloadVal = props.Get("data");

      // Check if 'payload' exists and is a typed array
      if (payloadVal.IsUndefined() || !payloadVal.IsTypedArray())
      {
        Napi::TypeError::New(env, "'data' field must be a Uint8Array").ThrowAsJavaScriptException();
        return ret;
      }

      Napi::Buffer<uint8_t> buffer = payloadVal.As<Napi::Buffer<uint8_t>>();
      uint8_t *dataPtr = buffer.Data();
      size_t length = buffer.ElementLength();

      // Copy the data into a std::vector<uint8_t>
      std::vector<uint8_t> nativeVector(length);
      std::memcpy(nativeVector.data(), dataPtr, length);

      viscaClient->start(ip, port);
      viscaClient->sendCommand(nativeVector, [id](const ViscaResult &focusResult)
                               {
                                //  if (focusResult.status == ViscaResult::Status::OK)
                                //  {
                                //    std::cout << "Camera Command SUCCESS. Received "
                                //              << focusResult.response.size() << " bytes.\n  Hex: ";
                                //    for (auto b : focusResult.response)
                                //    {
                                //      std::cout << "0x" << std::hex << (int)b << " ";
                                //    }
                                //    std::cout << std::dec << std::endl;
                                //  }
                                 json result = {{"id", id}, {"status", focusResult.status}};
                                 if (focusResult.response.size() > 0)
                                 {
                                   result["data"] = focusResult.response;
                                 }

                                 sendMessageToRenderer("visca-result", std::make_shared<json>(result)); });

      ret.Set("status", Napi::String::New(env, "OK"));
      return ret;
    }

    std::cerr << "Unrecognized op: " << op << std::endl;
    Napi::TypeError::New(env, "Unrecognized op field")
        .ThrowAsJavaScriptException();
  }
  catch (const std::exception &e)
  {
    std::cerr << "Error while processing op=" << op << std::endl;
    std::cerr << "Last statusInfo=" << lastStatusInfo << std::endl;
    // Catch standard C++ exceptions and convert them to JavaScript errors
    Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  catch (...)
  {
    // Catch all other types of exceptions and throw a generic JavaScript
    // error
    std::cerr << "Error while processing op=" << op << std::endl;
    std::cerr << "Last statusInfo=" << lastStatusInfo << std::endl;
    Napi::Error::New(env, "An unknown error occurred")
        .ThrowAsJavaScriptException();
  }

  return ret;
}

std::ofstream logFile;

Napi::Value shutdownRecorder(const Napi::CallbackInfo &info)
{
  deInitThreadSafeFunction();
  Napi::Env env = info.Env();
  videoController = nullptr;
  std::cerr << "Recorder shutdown" << std::endl;
  if (viscaClient)
  {
    std::cerr << "Requesting VISCA client to stop" << std::endl;
    viscaClient->stop();
    viscaClient = nullptr;
  }
  std::cerr << "VISCA client stopped" << std::endl;
  logFile.close();
  return env.Undefined();
}

Napi::Value setLogFile(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  std::string logFilename = info[0].As<Napi::String>();
  logFile = std::ofstream(logFilename.c_str(), std::ios::app);
  // Redirect cout and cerr to the log file
  std::cout.rdbuf(logFile.rdbuf());
  std::cerr.rdbuf(logFile.rdbuf());
  return env.Undefined();
}

Napi::Value requestLocalNetworkPermission(const Napi::CallbackInfo &info)
{
#ifdef __APPLE__
  triggerMacOSLocalNetworkPermission();
#endif
  return info.Env().Undefined();
}

// Initialize the addon
Napi::Object Init(Napi::Env env, Napi::Object exports)
{
  exports.Set(Napi::String::New(env, "nativeVideoRecorder"),
              Napi::Function::New(env, nativeVideoRecorder));
  exports.Set("setNativeMessageCallback",
              Napi::Function::New(env, initThreadSafeFunction));
  exports.Set("setLogFile", Napi::Function::New(env, setLogFile));
  exports.Set("requestLocalNetworkPermission",
              Napi::Function::New(env, requestLocalNetworkPermission));
  exports.Set("shutdownRecorder", Napi::Function::New(env, shutdownRecorder));
  return exports;
}

NODE_API_MODULE(NODE_GYP_MODULE_NAME, Init)
