{
  "variables": {
    "enable_basler%": 1,
    "pylon_root%": "<!(node -p \"require('fs').existsSync('C:/Program Files/Basler/pylon/Development/include') ? 'C:/Program Files/Basler/pylon' : 'C:/Program Files/Basler/pylon 8'\")"
  },
  "target_defaults": {
    "cflags_cc!": ["-std=c++11", "-std=gnu++11", "-std=c++14", "-std=gnu++14", "-std=c++17", "-std=gnu++17"],
    "cflags_cc": ["-std=c++20"],
    "msvs_settings": {
      "VCCLCompilerTool": {
        "LanguageStandard": "stdcpp20",
        "AdditionalOptions!": [
          # Node headers may inject a standard flag after LanguageStandard.
          "/std:c++17", "-std:c++17", "/std:c++20", "-std:c++20",
          # The Node executable's profile data does not apply to these targets.
          "-fprofile-use=$(SolutionDir)node.profdata"
        ]
      },
      "VCLinkerTool": {
        "AdditionalOptions!": ["-fprofile-use=$(SolutionDir)node.profdata"]
      }
    },
    # Node's common.gypi sets CLANG_CXX_LANGUAGE_STANDARD inside an OS=="mac"
    # condition, which beats a plain value here (Node 22 headers give gnu++17).
    # A trailing -std flag wins regardless of the header version.
    "conditions": [['OS=="mac"', {
      "xcode_settings": {"OTHER_CPLUSPLUSFLAGS": ["-std=gnu++20"]}
    }]]
  },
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
            "VCCLCompilerTool": {
              "AdditionalOptions": ["/utf-8"]
            }
          }
        }],
        ['OS=="mac"', {
          "sources": ["src/macos/MacOSLocalNetworkPermission.mm"],
          "include_dirs": [
              "./lib-build/ffmpeg-static-mac-n9.1/include",
              "/Library/NDI\\ SDK\\ for\\ Apple/include/",
              "./lib-build/opencv-static-mac/include/opencv4",
            ],
          "link_settings": {
            "libraries": [
              "../lib-build/ffmpeg-static-mac-n9.1/lib/libavcodec.a",
              "../lib-build/ffmpeg-static-mac-n9.1/lib/libavformat.a",
              "../lib-build/ffmpeg-static-mac-n9.1/lib/libavutil.a",
              "../lib-build/ffmpeg-static-mac-n9.1/lib/libswscale.a",
              "../lib-build/ffmpeg-static-mac-n9.1/lib/libsrt.a",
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
            'library_dirs': ['../lib-build/ffmpeg-static-mac-n9.1/lib','../lib']
          },
          'xcode_settings': {
            'GCC_ENABLE_CPP_EXCEPTIONS': 'YES',
            'CLANG_CXX_LIBRARY': 'libc++'
          }
      }],

      ['OS=="win"', {
        "include_dirs": [
          "./lib-build/ffmpeg-static-win-n9.1/include",
          "C:/Program Files/NDI/NDI 6 SDK/Include",
          "C:/Program Files (x86)/NDI/NDI 6 SDK/Include",
          "./lib-build/opencv-static-win/include",
        ],
        "link_settings": {
            "libraries": [
              "../lib-build/ffmpeg-static-win-n9.1/lib/avcodec.lib",
              "../lib-build/ffmpeg-static-win-n9.1/lib/avformat.lib",
              "../lib-build/ffmpeg-static-win-n9.1/lib/avutil.lib",
              "../lib-build/ffmpeg-static-win-n9.1/lib/swscale.lib",
              "../lib-build/ffmpeg-static-win-n9.1/lib/srt_static.lib",
              "../lib-build/opencv-static-win/staticlib/opencv_core490.lib",
              "../lib-build/opencv-static-win/staticlib/opencv_imgproc490.lib",
              "../lib/Processing.NDI.Lib.x64.lib",
              "Bcrypt.lib", "Mfuuid.lib", "Strmiids.lib", "ws2_32.lib",
              "Secur32.lib", "Crypt32.lib", "Ncrypt.lib"
            ],
          'library_dirs': ["../lib-build/ffmpeg-static-win-n9.1/lib",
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
                "AdditionalOptions": ["/utf-8"],
                "RuntimeTypeInfo": "true",
                "ExceptionHandling": 1,
                "WholeProgramOptimization": "false"
              },
              "VCLinkerTool": {"AdditionalLibraryDirectories": ["<(pylon_root)/Development/lib/x64"]}
            }
          }],
          ['OS=="mac"', {
            # node-gyp's Make generator needs explicit -F flags; the SDK also
            # includes GenICam headers directly as <Base/...> and <GenApi/...>.
            "include_dirs": ["/Library/Frameworks/pylon.framework/Headers/GenICam"],
            "xcode_settings": {
              "GCC_ENABLE_CPP_RTTI": "YES",
              "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
              "OTHER_CPLUSPLUSFLAGS": ["-F/Library/Frameworks"],
              "FRAMEWORK_SEARCH_PATHS": ["/Library/Frameworks"],
              "LD_RUNPATH_SEARCH_PATHS": ["/Library/Frameworks"]
            },
            "libraries": ["-F/Library/Frameworks", "-framework pylon"]
          }]
        ]
      }]
    }]
  ]
}
