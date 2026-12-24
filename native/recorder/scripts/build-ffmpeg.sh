#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Set the base build directory
BASE_BUILD_DIR="$PWD/lib-build"
if [[ "$OSTYPE" == "cygwin" || "$OSTYPE" == "msys" ]]; then
  BASE_BUILD_DIR=`cygpath -m "${BASE_BUILD_DIR}"`
  echo BASE_BUILD_DIR=${BASE_BUILD_DIR}
fi

# Determine the platform (macOS or Windows via WSL or others)
if [[ "$OSTYPE" == "darwin"* ]]; then
  PLATFORM="mac"
  TARGET="darwin"
  ARCH_FLAGS="x86_64 arm64"
  # Oldest supported macOS; matches the target node-gyp links the recorder with
  export MACOSX_DEPLOYMENT_TARGET="13.5"
elif [[ "$OSTYPE" == "cygwin" || "$OSTYPE" == "msys" || "$OSTYPE" == "win32" || "$OS" == "Windows"* ]]; then
  PLATFORM="win"
  TARGET="win64"
  ARCH_FLAGS="x86_64"
  #PLATFORM_FLAGS="--toolchain=msvc --disable-x86asm "
  PLATFORM_FLAGS="--toolchain=msvc"
else
  PLATFORM="linux"
fi

if [[ "$PLATFORM" == "win" ]] && ! command -v cl.exe > /dev/null; then
  # CMake locates Visual Studio by itself, so without this check SRT builds and
  # FFmpeg's configure then fails with a misleading error.
  echo "ERROR: cl.exe not found on PATH. Start this shell from a Command Prompt where" >&2
  echo "scripts\\vs2026.cmd was called, or use scripts\\Cygwin-vstudio.bat. See README.md (Windows Toolchain)." >&2
  exit 1
fi

if [[ "$PLATFORM" == "win" && -n "${CMAKE_GENERATOR:-}" ]]; then
  # CMake silently falls back to another Visual Studio if it doesn't know the generator.
  CMAKE_HELP=$(cmake --help)
  if [[ "$CMAKE_HELP" != *"$CMAKE_GENERATOR"* ]]; then
    echo "ERROR: $(command -v cmake) ($(cmake --version | head -1)) does not support" >&2
    echo "\"$CMAKE_GENERATOR\". Visual Studio 2026 needs CMake 4.2 or newer." >&2
    exit 1
  fi
fi

if [[ "$OSTYPE" == "msys" ]]; then
  # FFmpeg's configure finds libsrt with pkg-config; under Git Bash it needs a native
  # pkg-config.exe (Strawberry Perl's pkg-config script is not accepted).
  PKG_CONFIG_EXE=$(command -v pkg-config.exe || true)
  if [ -z "$PKG_CONFIG_EXE" ]; then
    echo "ERROR: pkg-config.exe not found on PATH. See README.md (Windows Toolchain)."
    exit 1
  fi
fi

# Variables
FFMPEG_VERSION="n9.1"
DOWNLOAD_DIR="${BASE_BUILD_DIR}/FFmpeg-${FFMPEG_VERSION}"
INSTALL_DIR="${BASE_BUILD_DIR}/ffmpeg-static-${PLATFORM}-${FFMPEG_VERSION}"
BUILD_DIR="${DOWNLOAD_DIR}/build-${PLATFORM}"
FFMPEG_URL="https://github.com/FFmpeg/FFmpeg/archive/refs/tags/${FFMPEG_VERSION}.zip"
# libsrt
LIBSRT_VERSION="1.5.1"
SRT_URL="https://github.com/Haivision/srt/archive/refs/tags/v${LIBSRT_VERSION}.zip"
SRT_SRC_DIR="${BASE_BUILD_DIR}/srt-${LIBSRT_VERSION}"
# NVIDIA codec headers (Windows): header-only; FFmpeg loads the driver's NVENC/NVDEC DLLs
# at run time, so builds still run on PCs without NVIDIA. 11.1 needs driver 471.41+.
NVCODEC_VERSION="n11.1.5.3"
# tar.gz, not zip: Git Bash has tar but no unzip
NVCODEC_URL="https://github.com/FFmpeg/nv-codec-headers/archive/refs/tags/${NVCODEC_VERSION}.tar.gz"
NVCODEC_SRC_DIR="${BASE_BUILD_DIR}/nv-codec-headers-${NVCODEC_VERSION}"

if [[ "$OSTYPE" == "cygwin" ]]; then
  # INSTALL_DIR=`cygdrive "${INSTALL_DIR}"`
  echo INSTALL_DIR=${INSTALL_DIR}
fi

# Check the complete versioned install. FFmpeg 9 uses .lib archives with MSVC.
needs_build() {
  local dir="$1" name
  grep -Fq "#define FFMPEG_VERSION \"${FFMPEG_VERSION#n}\"" "$dir/include/libavutil/ffversion.h" 2>/dev/null || return 0
  for name in avcodec avformat avutil swscale; do
    if [[ "$PLATFORM" == "win" ]]; then
      [ -s "$dir/lib/$name.lib" ] || return 0
    else
      [ -s "$dir/lib/lib$name.a" ] || return 0
    fi
  done
  if [[ "$PLATFORM" == "win" ]]; then
    [ -s "$dir/lib/srt_static.lib" ] || return 0
    LC_ALL=C grep -aq ff_h264_nvenc_encoder "$dir/lib/avcodec.lib" || return 0
  else
    [ -s "$dir/lib/libsrt.a" ] || return 0
  fi
  return 1
}
if [[ "${1:-}" != "--force" ]] && ! needs_build "$INSTALL_DIR"; then
  echo "FFMPEG static library already built (${INSTALL_DIR}). Skipping build."
  exit 0
fi

# Create the base build directory if it doesn't exist
mkdir -p "$BASE_BUILD_DIR"

# Download FFMPEG if not already downloaded
if [ ! -f "${BASE_BUILD_DIR}/ffmpeg-${FFMPEG_VERSION}.zip" ]; then
  echo "Downloading FFMPEG version ${FFMPEG_VERSION}..."
  # wget -O "${BASE_BUILD_DIR}/${FFMPEG_VERSION}.zip" "${FFMPEG_URL}"
  curl -fL "${FFMPEG_URL}" -o "${BASE_BUILD_DIR}/ffmpeg-${FFMPEG_VERSION}.zip"
fi

# Download SRT if not present
if [ ! -f "${BASE_BUILD_DIR}/srt-${LIBSRT_VERSION}.zip" ]; then
  echo "Downloading SRT ${LIBSRT_VERSION}..."
  curl -L "${SRT_URL}" -o "${BASE_BUILD_DIR}/srt-${LIBSRT_VERSION}.zip"
fi

if [[ "$PLATFORM" == "win" ]]; then
  NVCODEC_ARCHIVE="${BASE_BUILD_DIR}/nv-codec-headers-${NVCODEC_VERSION}.tar.gz"
  if [ ! -f "$NVCODEC_ARCHIVE" ]; then
    echo "Downloading nv-codec-headers ${NVCODEC_VERSION}..."
    curl -fL "${NVCODEC_URL}" -o "$NVCODEC_ARCHIVE"
  fi
  if [ ! -d "$NVCODEC_SRC_DIR" ]; then
    # Relative paths: GNU tar reads "C:" in a path as a remote host
    (cd "$BASE_BUILD_DIR" && tar -xzf "nv-codec-headers-${NVCODEC_VERSION}.tar.gz")
  fi
fi

# Extract FFMPEG
if [ ! -d "$DOWNLOAD_DIR" ]; then
  echo "Extracting FFMPEG..."
  (cd "$BASE_BUILD_DIR" && cmake -E tar xf "ffmpeg-${FFMPEG_VERSION}.zip")
fi

# Extract SRT
if [ ! -d "$SRT_SRC_DIR" ]; then
  echo "Extracting SRT..."
  (cd "$BASE_BUILD_DIR" && cmake -E tar xf "srt-${LIBSRT_VERSION}.zip")
fi

# Create build directory
# mkdir -p "$BUILD_DIR"
# cd "$BUILD_DIR"
# echo "Building in ${BUILD_DIR}"

# Configure FFMPEG build
cd "$DOWNLOAD_DIR"
# Prevent version.sh from picking up the parent recorder repository tag.
cp RELEASE FF_VERSION
pwd
for ARCH in $ARCH_FLAGS; do
    if [[ "${1:-}" != "--force" ]] && ! needs_build "${INSTALL_DIR}-${ARCH}"; then
      continue;
    fi
    if [[ "$PLATFORM" == "mac" ]]; then
      CONFIGURE_OPTIONS=(
        --enable-cross-compile
        --arch="$ARCH"
        --extra-cflags="-arch $ARCH"
        --extra-ldflags="-arch $ARCH"
        # static libsrt is C++ and needs -lc++ from its Libs.private
        --pkg-config-flags=--static
      )
    fi

    # Build and install SRT for this arch if needed
    SRT_LIB=libsrt.a
    if [[ "$PLATFORM" == "win" ]]; then SRT_LIB=srt_static.lib; fi
    if [[ "${1:-}" == "--force" ]] || [ ! -f "${INSTALL_DIR}-${ARCH}/lib/$SRT_LIB" ]; then
      echo "Building SRT for $ARCH..."
      mkdir -p "${BASE_BUILD_DIR}/srt-build-${PLATFORM}-${FFMPEG_VERSION}-${ARCH}"
      pushd "${BASE_BUILD_DIR}/srt-build-${PLATFORM}-${FFMPEG_VERSION}-${ARCH}" > /dev/null
      cmake_args=(
        -DCMAKE_INSTALL_PREFIX=${INSTALL_DIR}-${ARCH}
        -DCMAKE_POLICY_VERSION_MINIMUM=3.5
        -DBUILD_SHARED_LIBS=OFF
        -DENABLE_STATIC_LIB=ON
        -DENABLE_APPS=OFF
        -DENABLE_SHARED=OFF
        -DENABLE_STATIC=ON
        -DCMAKE_BUILD_TYPE=Release
      )
      # Discard any cached CMake configuration (needs CMake 3.24+)
      if [[ "${1:-}" == "--force" ]]; then cmake_args+=(--fresh); fi
      if [[ "$PLATFORM" == "win" ]]; then
        # SRT's CMake ignores CMAKE_MSVC_RUNTIME_LIBRARY (pre-CMP0091 project), so force the
        # static runtime via flags. Dash form: Git Bash would rewrite /MT into a path.
        cmake_args+=(
          -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded
          -DCMAKE_C_FLAGS_RELEASE="-MT -O2 -Ob2 -DNDEBUG"
          -DCMAKE_CXX_FLAGS_RELEASE="-MT -O2 -Ob2 -DNDEBUG"
        )
      fi
      # allow platform-specific flags
      if [[ "$PLATFORM" == "mac" ]]; then
        cmake "${SRT_SRC_DIR}" -DENABLE_ENCRYPTION=OFF -DCMAKE_OSX_ARCHITECTURES=${ARCH} \
          -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" "${cmake_args[@]}"
      elif [[ "$PLATFORM" == "win" ]]; then
        cmake "${SRT_SRC_DIR}" -A x64 -DENABLE_ENCRYPTION=OFF "${cmake_args[@]}"
      else
        cmake "${SRT_SRC_DIR}" -DENABLE_ENCRYPTION=OFF "${cmake_args[@]}"
      fi

      cmake --build . --parallel --config Release
      echo "SRT Built. Installing SRT for $ARCH..."
      cmake --install . --config Release
      echo "SRT Installed for $ARCH."
      if [[ "$PLATFORM" == "win" ]]; then
        # srt.pc says -lsrt, but MSVC builds srt_static.lib (the name binding.gyp links)
        cp -f "${INSTALL_DIR}-${ARCH}/lib/srt_static.lib" "${INSTALL_DIR}-${ARCH}/lib/srt.lib"
      fi
      popd > /dev/null
    fi

    if [[ "$PLATFORM" == "win" ]]; then
      # Installs include/ffnvcodec and lib/pkgconfig/ffnvcodec.pc, found by configure
      echo "Installing nv-codec-headers for $ARCH..."
      make -C "${NVCODEC_SRC_DIR}" install PREFIX="${INSTALL_DIR}-${ARCH}"
      # Fail at configure rather than ship a build without NVENC. --static: static
      # libsrt needs its Libs.private (ws2_32) under Cygwin as well as Git Bash.
      CONFIGURE_OPTIONS+=(--enable-ffnvcodec --enable-nvenc --pkg-config-flags=--static)
    fi

    PKG_CONFIG_PATH="${INSTALL_DIR}-${ARCH}/lib/pkgconfig"
    if [[ "$OSTYPE" == "cygwin" ]]; then
      # if pkg-config is a cygwin binary, convert path to unix style
      PKG_CONFIG_PATH=`cygpath -u "${PKG_CONFIG_PATH}"`
    fi
    export PKG_CONFIG_PATH
    echo PKG_CONFIG_PATH="${PKG_CONFIG_PATH}"

    EXTRA_CFLAGS="-I${INSTALL_DIR}-${ARCH}/include"
    EXTRA_LDFLAGS="-L${INSTALL_DIR}-${ARCH}/lib"
    if [[ "$PLATFORM" == "win" ]]; then
      # --extra-ldflags is passed to link.exe untranslated, so use its own option.
      # FFmpeg 9 fails configure if link.exe warns about an unknown one such as -L.
      EXTRA_LDFLAGS="-libpath:${INSTALL_DIR}-${ARCH}/lib"
    fi
    if [[ "$OSTYPE" == "msys" ]]; then
      CONFIGURE_OPTIONS+=(
        --pkg-config="$PKG_CONFIG_EXE"
        --disable-programs
      )
      # Stop Git Bash from rewriting MSVC-style arguments as paths. Only for FFmpeg:
      # these break CMake (used for SRT above).
      export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
    fi

    echo "Configuring FFMPEG for static linking and $ARCH..."
    ./configure --prefix=${INSTALL_DIR}-${ARCH} \
        ${PLATFORM_FLAGS} \
        "${CONFIGURE_OPTIONS[@]}" \
        --enable-static --enable-gpl --enable-libsrt --disable-doc \
        --disable-avdevice --disable-swresample --disable-avfilter \
        --disable-doc \
        --extra-cflags="${EXTRA_CFLAGS}" \
        --extra-ldflags="${EXTRA_LDFLAGS}"

# --disable-network
                # --disable-programs \

    # Compile and install FFMPEG
    echo "Building FFMPEG..."
    echo "PKG_CONFIG_PATH=${PKG_CONFIG_PATH}"
    if [[ "$OSTYPE" == "msys" ]]; then
      # Git Bash mangles a backslash in FFmpeg's inline dependency awk. Windows paths:
      # MSYS_NO_PATHCONV stops the automatic conversion node would otherwise get.
      node "$(cygpath -w "$SCRIPT_DIR/patch-config-mak.js")" "$(cygpath -w "$PWD")"
    fi
    make -j"${FFMPEG_JOBS:-4}"

    echo "Installing FFMPEG..."
    # V=1 omits the per-header printf loop that exceeds Git Bash's command limit.
    make V=1 install

    make clean && make distclean
done

echo "Final copy to ${INSTALL_DIR}..."
mkdir -p "$INSTALL_DIR"

cp -a "${INSTALL_DIR}-x86_64/include" "${INSTALL_DIR}"
cp -a "${INSTALL_DIR}-x86_64/lib" "${INSTALL_DIR}"
cp -a "${INSTALL_DIR}-x86_64/share" "${INSTALL_DIR}"
# rm "${INSTALL_DIR}/lib/"*.a
for file in "${INSTALL_DIR}/lib/"*.a; do
    file=`basename "$file"`
    if [[ "$PLATFORM" == "mac" ]]; then
        lipo -create -arch arm64 "${INSTALL_DIR}-arm64/lib/$file" -arch x86_64 "${INSTALL_DIR}-x86_64/lib/$file" -output "${INSTALL_DIR}/lib/$file"
    fi
done

# Environment setup for Electron module
export FFMPEG_DIR="${INSTALL_DIR}"

if needs_build "$INSTALL_DIR"; then
  echo "Incomplete FFmpeg $FFMPEG_VERSION installation in $INSTALL_DIR" >&2
  exit 1
fi
echo "FFMPEG static library installed at ${INSTALL_DIR}"
