#pragma once
#include <stdint.h>
#include <memory>

/**
 * Class representing a single video frame.
 */
class Frame
{
public:
  enum FrameType
  {
    VIDEO = 0,
    SOURCE_DISCONNECTED = 1,
    CLOCK_BOUNDARY = 2
  };
  enum PixelFormat
  {
    UYVY422 = 0,
    BGR = 2,
    YUV420P = 3 // I420: planar YUV, stride = width (Y plane); U/V planes at stride/2
  };
  int xres;
  int yres;
  int stride;
  uint8_t *data;
  uint64_t timestamp;
  bool ptpLocked = false;
  uint64_t receivedTs100ns = 0; // PC UTC clock when the reader received the frame
  // The source's capture time on its own UTC clock (NDI timecode), or 0 if it gives none
  uint64_t timecode100ns = 0;
  int frame_rate_N;
  int frame_rate_D;
  PixelFormat pixelFormat;
  int sensorXres = 0;
  int sensorYres = 0;
  int rotation = 0;
  bool ownData;
  FrameType frameType = VIDEO;

  Frame() { ownData = false; }
  Frame(int width, int height, PixelFormat format)
      : xres(width), yres(height), pixelFormat(format), sensorXres(width),
        sensorYres(height)
  {
    if (format == YUV420P)
    {
      stride = width; // Y plane stride; U/V planes use stride/2
      data = new uint8_t[width * height * 3 / 2]; // I420 size
    }
    else
    {
      int bytesPerPixel = (format == UYVY422) ? 2 : 3;
      stride = width * bytesPerPixel;
      data = new uint8_t[stride * height];
    }
    ownData = true;
  }

  virtual ~Frame()
  {
    if (data && ownData)
    {
      delete[] data;
      data = nullptr;
    }
  }
};

typedef std::shared_ptr<Frame> FramePtr;

FramePtr cropFrame(const FramePtr &frame, int cropX, int cropY, int cropWidth,
                   int cropHeight);
FramePtr rotateFrame90(const FramePtr &frame, bool clockwise);
FramePtr rotateFrame180(const FramePtr &frame);
// Rotate a UYVY422 frame by 90, -90 or +/-180 degrees and convert it to
// YUV420P in a single pass. Returns nullptr for other formats or odd sizes.
FramePtr rotateUyvyToI420(const FramePtr &frame, int rotation);
