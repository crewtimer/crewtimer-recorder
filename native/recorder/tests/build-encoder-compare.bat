@echo off
:: Build encoder-compare.exe from the recorder's FFRecorder and static Windows FFmpeg (lib-build\ffmpeg-static-win-n9.1).
:: The exe links the C runtime and FFmpeg statically, so it can be copied to other Windows PCs.
setlocal enableextensions
cd /d "%~dp0"

call "%~dp0..\scripts\vs2026.cmd"
if errorlevel 1 exit /b 1
set FFMPEG=..\lib-build\ffmpeg-static-win-n9.1
cl /nologo /EHsc /O2 /MT /W1 /DSTANDALONE /I ..\src /I "%FFMPEG%\include" encoder-compare.cpp ..\src\FFRecorder.cpp ^
  /Fe:encoder-compare.exe ^
  /link /LIBPATH:"%FFMPEG%\lib" avformat.lib avcodec.lib swscale.lib avutil.lib srt_static.lib ^
  mfplat.lib mfuuid.lib ole32.lib strmiids.lib user32.lib bcrypt.lib secur32.lib ws2_32.lib crypt32.lib ncrypt.lib advapi32.lib
if errorlevel 1 goto failed
del encoder-compare.obj FFRecorder.obj 2>nul
echo.
echo Built %~dp0encoder-compare.exe
exit /b 0

:failed
echo Build failed.
exit /b 1
