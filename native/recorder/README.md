# CrewTimer Video Recorder

An electron native module for recording video for use with CrewTimer.  The package uses 'prebuild' to build native versions and store them in github releases so projects which use this module do not have to build the module.

## Toolchains

Use Node 24.24.0, pinned in the repository's `.nvmrc`; Node 22.9.0 is the minimum
for this module. The full Electron app requires Node 22.12.0 or newer. From the repository root, run `nvm install` and `nvm use`.
With nvm-windows, run `nvm install 24.24.0` and `nvm use 24.24.0` explicitly.
After updating this checkout, run `yarn install --ignore-scripts` here to install
node-gyp 12, which supports Visual Studio 2026.

All native targets use C++20. The prebuild scripts pin Node headers to 24.24.0
through `config.node_headers` in `package.json`, independently of their Node-API
6 binary format. Keep that header pin and `.nvmrc` aligned when updating Node.
Direct node-gyp builds use the running Node version's headers unless overridden.

Building this native module on windows requires building both opencv and ffmpeg from source to allow static linking to the C++ code.  This requires build tools and a few custom scripts.

### MacOS Toolchain

On MacOS, the following brew modules are required to be installed.

Install brew from [brew.sh](https://brew.sh)

```bash
brew install nvm
brew install nasm
brew install yasm
brew install pkg-config
brew install cmake
```

### Windows Toolchain

Install Visual Studio 2026 Community or Build Tools with the Desktop development
with C++ workload (x64 MSVC v145 and Windows SDK). Install
[CMake 4.2 or newer](https://cmake.org/cmake/help/latest/generator/Visual%20Studio%2018%202026.html),
Git for Windows, Python, Node.js 24 LTS, Yarn Classic and the
[NDI 6 SDK](https://downloads.ndi.tv/SDK/NDI_SDK/NDI%206%20SDK.exe) in its default location.

For static libraries, put CMake, GNU make, NASM, Yasm, Perl and a native Windows
`pkg-config.exe` on PATH. The MSYS2 binary downloaded by vcpkg under
`lib-build/vcpkg/downloads/tools/msys2/*/mingw64/bin` works. The Strawberry Perl
pkg-config script does not. Git Bash is sufficient. Cygwin users can still use
`scripts/Cygwin-vstudio.bat`.

From the repository root in **Command Prompt**, run each step in the same window.
The setup script finds the 2026 C++ installation with vswhere, initializes the x64
tools and selects the CMake generator. Check that the first linker is MSVC's.

```bat
cd native\recorder
call scripts\vs2026.cmd
where link
cmake --version
"%ProgramFiles%\Git\bin\bash.exe" ./scripts/build-opencv.sh
"%ProgramFiles%\Git\bin\bash.exe" ./scripts/build-ffmpeg.sh
yarn install --frozen-lockfile --ignore-scripts
npm run build:win:vs2026
```

The scripts reuse static OpenCV 4.9.0 in `lib-build/opencv-static-win` and
FFmpeg 9.1 with SRT and NVENC in `lib-build/ffmpeg-static-win-n9.1`.
NVENC requires NVIDIA driver 471.41 or later. Other systems can use the fallback encoders.
Earlier FFmpeg builds can stay in place. Use `--force` to rerun a library build.

When sharing a checkout with a Mac, run the Yarn install step only on the Mac.
The default build includes the [Basler adapter](BASLER.md) and requires the pylon C++ SDK.
To build without it, run `set GYP_DEFINES=enable_basler=0` before the build.
Pylon remains optional on the recording PC unless using a Basler camera.

To use the local build, close the app and copy `build/Release/crewtimer_video_recorder.node`
and, for Basler, `build/Release/crewtimer_basler.dll` into
`release/app/node_modules/crewtimer_video_recorder/build/Release/` under the
repository root. Package from the root with `npm run build` followed by
`node_modules\.bin\electron-builder --win --x64 --config.npmRebuild=false`.

When the Mac and Windows machines share this checkout, the Windows module can be built
on Windows and packaged from the Mac without going through GitHub:

```bash
# Windows, in native/recorder: build the prebuild tarball but never upload it,
# using the node_modules installed on the Mac
yarn build:win:local   # -> prebuilds/crewtimer_video_recorder-v<version>-napi-v6-win32-x64.tar.gz

# Mac, at the repo root: package Windows (also run by yarn build:release)
yarn build:win
```

`yarn build:win` uses the tarball in `native/recorder/prebuilds` when one matches the
module version and otherwise downloads the GitHub prebuild; its log says which (`found
local prebuild`). Delete the tarball when you want the published prebuild again.

## Building the prebuilt binary

Set up nvm/node:

```bash
nvm install 24.24.0
nvm use 24.24.0
npm i -g yarn
```

Build ffmpeg and opencv:

```bash
cd crewtimer-recorder/native/recorder
./scripts/build-opencv.sh
./scripts/build-ffmpeg.sh
```

Build the module and upload to github:

```bash
yarn install   # on the Mac; Windows sharing the repo uses the Mac's install
yarn build:mac # if mac
yarn build:win # if windows
```

The result is placed into a file such as prebuilds/crewtimer_video_recorder-v1.0.24-module-napi-v6-win32-x64.tar.gz.

The command will also upload the binary module to github if a ~/.prebuildrc file with a github token is present such as 

```txt
upload=ghp_kQ04DpisXo2hTiLt2syssyssysysysysysy
token=ghp_kQ04DpisXo2hTiLt2syssyssysysysysysy
```

Optionally manually upload the tar.gz file to [github releases](https://github.com/crewtimer/crewtimer-recorder/releases).


## Building standalone console recorder

On mac: ```mkdir build && cd build && cmake .. && make```

On windows first build ffmpeg:

```bash
./configure --extra-cflags="-O2 /GS-" --extra-cxxflags="-O2 /GS-" \
    --prefix=../src/ffmpeg-built-win --enable-static --enable-gpl --disable-network \
    --disable-doc --disable-postproc --toolchain=msvc && make && make install
```

Then build the local executable:

```bash
mkdir build && cd build
cmake -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=cl -DCMAKE_CXX_COMPILER=cl ..
make
```

## Macos tweaks

Increase kernel udp buffer size: ```sudo sysctl -w net.inet.udp.maxdgram=4000000```

## NDI Cameras

The following NDI capable cameras are good candidates for use with CrewTimer Video Recorder.  The ones marked as *Verified* are known to stream continuously without issue.  The others are untested by CrewTimer.  If you find an NDI camera that works well for you please let me know so I can add it to the list.

| Price | Zoom    | PTZ | FPS | Weather | Verified | Model                                                                                                                         |
| ----- | ------- | --- | --- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| $1450 | 20X     | Yes | 120 |         | **Yes**  | [AIDA PTZ-NDI3-X20](https://usbroadcast.co/product/aida-imaging-ptz-ndi3-x20b-full-hd-ndihx2-ptz-camera-20x-zoom-black/)      |
| $1075 | 30X     |     | 60  |         | **Yes**  | [AIDA UHD-NDI3-X30](https://usbroadcast.co/product/aida-imaging-uhd-ndihx3-ip-srt-hdmi-poe-30x-zoom-pov-camera/)              |
| $799  | 30X     | Yes | 60  |         | **Yes**  | [AVKANS NDI PTZ Camera](https://a.co/d/1FIcJW9)                                                                               |
| $719  | 30X     | Yes | 60  |         | **Yes**  | [SMTAV BX30N](https://www.smtav.com/collections/ndi/products/smtav-ai-tracking-ndi-ptz-camera-30x-optics-zoom)                |
| $775  | 1X C/CS |     | 120 | IP67    |          | [AIDA HD-NDI3-IP67](https://usbroadcast.co/product/aida-imaging-ndihx3-ip67-weatherproof-pov-camera/)                         |
| $669  | 20X     | Yes | 60  |         |          | [SMTAV BX20N](https://www.smtav.com/collections/ndi/products/smtav-20x-optics-zoom-ai-tracking-ndi-ptz-camera-bx20n-w)        |
| $1295 | 20X     |     | 60  |         |          | [Birddog Maki Ultra 4K](https://www.bhphotovideo.com/c/product/1820220-REG/birddog_bdpmku20xw_birddog_maki_ultra_white.html/) |
| $1295 | 30x     | Yes | 60  |         |          | [BirdDog Eyes P200](https://www.bhphotovideo.com/c/product/1434646-REG/birddog_bdp200b_eyes_p200_1080p_full.html)             |

 **Note**:Cameras often needed software upgrades to operate properly.  Be sure to update software as soon as you purchase one.  The SMTAV BA series had unreliable NDI timestamps and are not recommended.
