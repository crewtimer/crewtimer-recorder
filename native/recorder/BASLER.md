# Basler live preview

The Electron recorder uses node-gyp. Basler support is built by default and requires the
pylon C++ SDK on the build machine. The native sources in
src/basler come from nts_basler_recorder. BaslerReader.cpp adapts the camera timestamps and
converts BGR to planar I420 for the existing CrewTimer preview pipeline.

## Windows development build

Use a checkout with the [VS 2026 toolchain and static libraries](README.md#windows-toolchain) already installed, the pylon C++ SDK
and its installed x64 runtime. Run from the repository root in PowerShell.

The build checks `C:\Program Files\Basler\pylon\Development\include` first,
then falls back to the `pylon 8` installation. Headers and libraries use the same
installation root. For a custom SDK location, pass `--pylon_root="C:/path/to/pylon"`
to node-gyp.

~~~powershell
Push-Location native/recorder
npm run build:win:vs2026
Pop-Location
$env:PATH = "$PWD\native\recorder\lib;$env:PATH"
node native/recorder/tests/basler-preview.cjs
~~~

The test uses a pylon emulator by default. Pass a serial number as the first argument only
to test a physical camera that is free. Both tests request preview, check JPEG data and
advancing timestamps, stop, and restart with 90-degree rotation. Neither records video.

After a successful test, close the development app before updating its installed addon.

~~~powershell
Copy-Item native/recorder/build/Release/crewtimer_video_recorder.node,native/recorder/build/Release/crewtimer_basler.dll release/app/node_modules/crewtimer_video_recorder/build/Release/
~~~

## Deployment

An adapter-enabled build works for NDI and SRT users without pylon. Basler users install the matching Basler runtime and camera transport separately. The SDK is only needed on the build machine. This branch was tested with pylon 8 on Windows x64 (PylonBase_v12 and PylonUtility_v12). Include GigE support for network cameras.

Ship the recorder module and the CrewTimer adapter from the same build together in build/Release. The Windows adapter is crewtimer_basler.dll. On macOS it is crewtimer_basler.dylib and uses the installed pylon framework in /Library/Frameworks. Do not copy Basler runtime libraries or drivers into the application. The native prebuild file filter includes both CrewTimer binaries and Electron unpacks them side by side.

On Windows the adapter loader checks %ProgramFiles%\Basler\pylon\Runtime\x64 first, then %ProgramFiles%\Basler\pylon 8\Runtime\x64. For a custom installation set CREWTIMER_PYLON_RUNTIME to the absolute runtime directory before starting CrewTimer. Restart after installing or changing the runtime. A missing adapter or runtime is cached until restart. Discovery still returns other cameras and reports baslerError for a selected Basler source.

With the SDK installed, run node native/recorder/tests/basler-runtime.cjs after the Windows build to check missing adapter, unavailable runtime and emulator discovery in separate processes. The test does not change the installed runtime.

Run the app normally and select the Basler model and serial in the camera picker. The
protocol follows the selected camera. A normal install can replace the local addon.
To build without Basler or the pylon SDK, set `GYP_DEFINES=enable_basler=0` before
running node-gyp or prebuild. For CMake, configure with `-DENABLE_BASLER=OFF`.

## Windows NVENC strip test

Build the static FFmpeg libraries as described in README.md before linking the addon.
Check the event log for "Using codec h264_nvenc". Narrow H.264 inputs are padded to
at least 160 x 64 internally and the SPS crop preserves the visible dimensions.
The nominal encoder rate may be 120 FPS even when the source timestamps exceed 1000 FPS.

With the app closed, run from the repository root with the recorder DLLs on PATH.
Replace the serial with a free physical Basler camera. This records short overlapping
MP4s under native/recorder/build, with PTP off, and checks decoding, dimensions and
increasing PTS in each file. Omit TEST_INSTALLED_RECORDER to test the local build.

~~~powershell
$env:TEST_INSTALLED_RECORDER = '1'
$env:STRIP_TEST_MONO = '1'
$env:STRIP_TEST_SIZE = '1216x16'  # sensor coordinates before the 90-degree rotation
node native/recorder/tests/basler-strip.cjs 'YOUR_CAMERA_SERIAL'
~~~

## Scope

The initial physical profile targets the a2A2448-23gcPRO with a centered 1216 x 900
BayerRG8 region at 115 FPS, auto exposure, zero gain, PTP off, 1500-byte packets,
zero inter-packet delay and Performance bandwidth reserve. The reader uses
OneByOne with 32 buffers. Transport overrides are restored on clean stop.
The Source tab also offers Max, which requests the camera's highest available rate for the configured region, exposure and link. The SDK may be unable to restore them after a disconnect.

Validate recording timestamps and clock-boundary splitting independently before relying
on this build for event recording. The preview test does not cover either behavior.
## Recording time without PTP lock

At recording start and each actual file split, the recorder chooses the lowest
PC arrival time minus preview timestamp from the preceding second of Basler
frames, including the current frame. If preview just started, it uses the
available samples. This reduces jitter but includes the minimum delivery delay
and any PC clock error. Camera exposure timestamps determine elapsed time
until the next split. A reconnect or clock boundary starts a fresh window.

Only newly recorded frames receive the correction. Shared overlap packets
keep their original UTC times. A backward adjustment is limited to keep the
first new timestamp at least one microsecond after the previous frame. Any
remaining offset is reconsidered at the next split. Forward corrections can
create a timestamp gap. The event log reports each change and any limit.

PTP-locked timestamps bypass this adjustment. During Basler recording, Nerd mode
and its CSV use the corrected frame times, with the same UTC origin and relative
PTS rounding as the MP4. Preview uses the incoming reader times. Switching
between the two starts a fresh validation segment.

## Validation mode in Nerd mode

Enable Nerd mode in the menu and toggle Validation mode in the camera sidebar.
Use a fixed shutter. Validation reads the Basler manual exposure or the connected
VISCA camera’s nominal shutter in manual and shutter-priority modes. Otherwise
enter the exposure in microseconds. Automatic shutter changes invalidate the fit.
The panel looks for an NTS slate and remembers the board choice per camera
during the session. Select the correct hardware manually if needed.

Use Align LEDs and click the centres of the two end LEDs on the thumbnail.
For NTS start with the alignment LED beside VALID, then the opposite end.
For the PPS bar click QA then QH. The amber marker is the first LED. A vertical
image is displayed sideways with the top at left. Reverse order swaps the ends.
Geometry is in the rotated, uncropped image. The NTS default corresponds to the
1216 × 16 test setup. Recheck the overlay after moving the camera or changing ROI.

- NTS uses the 24-LED board, its VALID indicator, binary seconds and 100 µs
  Gray counts. Minutes come from the timestamp, so the clock must be within
  30 seconds. Use 1–2000 µs exposure. At 60 FPS, try 1/1000 s
  (1000 µs) and keep all three steady markers and the far end visible. The
  offset compares incoming video timestamps with the optical exposure estimate.
  At 60 FPS, each frame is about 16.7 ms apart but contains its own time code.
  The measured spread does not establish absolute clock accuracy.
- The 8-LED PPS bar uses either the 16-state 1 ms sequence or the 80-state
  250 µs Gray sequence in scripts/pps-led-offset.py. This live estimator fits
  brightness over the exposure, reporting the phase nearest a whole second.
  It cannot detect whole-second errors or confirm GNSS lock. Use 1–5000 µs.
  This is a live estimate, without the Python script's multi-minute smoothing.

Positive offsets mean the measured timestamp is late relative to exposure start.
The median and standard deviation cover up to 10 seconds of valid frame fits.
The chart shows the last 60 seconds. Export full CSV includes all interval
summaries in memory plus the current partial interval. Clock jumps, stream
restarts and gaps start new segments with fresh counters. Export before Reset,
changing geometry, alignment, board or exposure, disabling validation or closing
the panel. The 95% spread is the 95th percentile of absolute distances from the
10-second median (at least 20 accepted frames). It measures repeatability,
including camera jitter. It cannot detect fixed bias. The LED count reports
timing channels with brightness variation of at least 10 levels over four seconds.
PTP state is independent of the optical measurement. During Basler recording, the sampler
uses frames accepted by the encoder and reads LED levels from the rotated image
before cropping. Overlapping frames are sampled once. Sampler misses are distinct
from camera drops. Use the offline decoder to verify the saved video separately.

The desktop and native recorder must be built together. The sampler uses a
bounded buffer of LED brightness values, ignores the preview refresh rate and
expires after three seconds without a poll. Run the decoder tests with
`npx jest --runInBand src/renderer/recorder/SlateDecoder.test.ts`.
