#pragma once

#include <functional>
#include <memory>
#include <string>
#include "VideoUtils.hpp"
#include "CaptureHealth.hpp"
#include "basler/Controls.hpp"

class VideoReader
{
public:
  std::shared_ptr<CaptureHealth> health;
  using AddFrameFunction = std::function<void(FramePtr)>;
  typedef struct CameraInfo
  {
    std::string name;
    std::string address;
    uint16_t port;
    std::string url;
    bool basler = false;
    CameraInfo() {}
    CameraInfo(std::string name, std::string address, uint16_t port)
        : name(name), address(address), port(port)
    {
      if (port == 0)
      {
        url = address;
      }
      else
      {
        url = address + ":" + std::to_string(port);
      }
    }
  } CameraInfo;

  virtual std::string start(const CameraInfo &camera,
                            AddFrameFunction addFrameFunction) = 0;
  virtual std::string stop() = 0;
  virtual std::vector<CameraInfo> getCameraList()
  {
    return std::vector<CameraInfo>();
  };
  virtual std::string ptpStatus() const { return {}; }
  virtual std::string setExposure(const BaslerControls&) { return "Live exposure unavailable"; }
  virtual BaslerLimits baslerLimits() const { return {}; }
  virtual ~VideoReader() {}
};

std::shared_ptr<VideoReader> createBaslerReader(BaslerControls controls = {});
std::shared_ptr<VideoReader> createNdiReader();
std::shared_ptr<VideoReader> createSrtReader();
