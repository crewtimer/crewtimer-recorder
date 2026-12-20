{
  "variables": { "enable_basler%": 0, "pylon_root%": "C:/Program Files/Basler/pylon 8" },
  "targets": [
    {
      "target_name": "crewtimer_video_recorder",
      "sources": [ "src/RecorderAPI.cpp",
                  "src/FFRecorder.cpp",
                  "src/FrameProcessor.cpp",
                  "src/MulticastReceiver.cpp",
                  "src/NdiReader.cpp",
                  "src/SrtReader.cpp",
                  "src/NullRecorder.cpp",
                  "src/VideoUtils.cpp",
                  "src/util.cpp",
                  "src/event/NativeEvent.cpp",
                  "src/visca/ViscaTcpClient.cpp",
                  "src/mdns/ndi_mdns.cpp",
                  "src/opencv/FocusScore.cpp"],
      "defines": [ "USE_FFMPEG" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "./src"
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ],
      "conditions": [
        ['enable_basler==1', {
          "defines": ["HAVE_BASLER"],
          "defines!": ["_HAS_EXCEPTIONS=0"],
          "sources": ["src/BaslerReader.cpp", "src/basler/Loader.cpp"],
          # Only MSBuild needs an explicit build order. Linking the dylib on macOS
          # would make it a required dependency at startup.
          "conditions": [['OS=="win"', {"dependencies": ["crewtimer_basler"]}]],
          "msvs_settings": {
            "VCCLCompilerTool": {"AdditionalOptions": ["/std:c++20", "/utf-8"]}
          },
          "xcode_settings": {"CLANG_CXX_LANGUAGE_STANDARD": "c++20"}
        }],
        ['OS=="mac"', {
          "sources": ["src/macos/MacOSLocalNetworkPermission.mm"],
          "include_dirs": [
              "./lib-build/ffmpeg-static-mac/include",
              "/Library/NDI\ SDK\ for\ Apple/include/",
              "./lib-build/opencv-static-mac/include/opencv4",
            ],
          "link_settings": {
            "libraries": [
              "../lib-build/ffmpeg-static-mac/lib/libavcodec.a",
              "../lib-build/ffmpeg-static-mac/lib/libavformat.a",
              "../lib-build/ffmpeg-static-mac/lib/libavutil.a",
              "../lib-build/ffmpeg-static-mac/lib/libswscale.a",
              "../lib-build/ffmpeg-static-mac/lib/libsrt.a",
              "../lib-build/opencv-static-mac/lib/libopencv_core.a",
              "../lib-build/opencv-static-mac/lib/libopencv_imgproc.a",
              "../lib/libndi.dylib",
              "-framework Foundation",
              "-framework Network",
              "-framework VideoToolbox",
              "-framework AudioToolbox",
              "-framework CoreMedia",
              "-framework CoreVideo",
              "-framework CoreServices",
              "-framework CoreFoundation"],
            'library_dirs': ['../lib-build/ffmpeg-static-mac/lib','../lib']
          },
          'xcode_settings': {
            'GCC_ENABLE_CPP_EXCEPTIONS': 'YES',
            'CLANG_CXX_LIBRARY': 'libc++'
          }
      }],

      ['OS=="win"', {
        "include_dirs": [
          "./lib-build/ffmpeg-static-win/include",
          "C:/Program Files/NDI/NDI 6 SDK/Include",
          "C:/Program Files (x86)/NDI/NDI 6 SDK/Include",
          "./lib-build/opencv-static-win/include",
        ],
        "link_settings": {
            "libraries": [
              "../lib-build/ffmpeg-static-win/lib/libavcodec.a",
              "../lib-build/ffmpeg-static-win/lib/libavformat.a",
              "../lib-build/ffmpeg-static-win/lib/libavutil.a",
              "../lib-build/ffmpeg-static-win/lib/libswscale.a",
              "../lib-build/ffmpeg-static-win/lib/srt_static.lib",
              "../lib-build/opencv-static-win/staticlib/opencv_core490.lib",
              "../lib-build/opencv-static-win/staticlib/opencv_imgproc490.lib",
              "../lib/Processing.NDI.Lib.x64.lib",
              "Bcrypt.lib", "Mfuuid.lib", "Strmiids.lib", "ws2_32.lib",
              "Secur32.lib", "Crypt32.lib"
            ],
          'library_dirs': ["../lib-build/ffmpeg-static-win/staticlib",
                           "../lib",
                           "../lib-build/opencv-static-win/staticlib"]
          }
        }],
      ],
      'msvs_settings': {
            'VCCLCompilerTool': {
              'ExceptionHandling': 1
            }
          },
      "defines": [ "NAPI_CPP_EXCEPTIONS",
                  "NAPI_VERSION=<(napi_build_version)", ],
      "cflags!": [ "-fexceptions"],
      "cflags_cc!": [ "-fexceptions" ]
    }
  ],
  "conditions": [
    ["enable_basler==1", {
      "targets": [{
        "target_name": "crewtimer_basler",
        "type": "shared_library",
        "product_prefix": "",
        "sources": ["src/basler/capture.cpp"],
        "defines!": ["_HAS_EXCEPTIONS=0"],
        "conditions": [
          ['OS=="win"', {
            "configurations": {"Release": {"msvs_settings": {"VCCLCompilerTool": {"RuntimeTypeInfo": "true"}}}},
            "include_dirs": ["<(pylon_root)/Development/include"],
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": ["/std:c++20", "/utf-8"],
                "RuntimeTypeInfo": "true",
                "ExceptionHandling": 1,
                "WholeProgramOptimization": "false"
              },
              "VCLinkerTool": {"AdditionalLibraryDirectories": ["<(pylon_root)/Development/lib/x64"]}
            }
          }],
          ['OS=="mac"', {
            "xcode_settings": {
              "GCC_ENABLE_CPP_RTTI": "YES",
              "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
              "CLANG_CXX_LANGUAGE_STANDARD": "c++20",
              "FRAMEWORK_SEARCH_PATHS": ["/Library/Frameworks"],
              "LD_RUNPATH_SEARCH_PATHS": ["/Library/Frameworks"]
            },
            "libraries": ["-framework pylon"]
          }]
        ]
      }]
    }]
  ]
}
