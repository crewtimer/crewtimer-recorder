@echo off
rem Call from cmd.exe. Keep vcvars64 changes in the caller's environment.
set "CT_VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "CT_VSROOT="
if not exist "%CT_VSWHERE%" goto missing
for /f "usebackq delims=" %%I in (`call "%CT_VSWHERE%" -latest -products * -version "[18.0,19.0)" -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "CT_VSROOT=%%I"
if not defined CT_VSROOT goto missing
rem A Visual Studio 2022 prompt leaves VCToolsVersion set, and vcvars64 would then
rem look for that older toolset in 2026, fail, and leave the 2022 cl.exe on PATH.
set "VCToolsVersion="
set "VCToolsInstallDir="
call "%CT_VSROOT%\VC\Auxiliary\Build\vcvars64.bat"
if errorlevel 1 goto failed
if not "%VisualStudioVersion%"=="18.0" goto failed
if not defined VCToolsInstallDir goto failed
rem Prefer the CMake bundled with 2026: its generator needs CMake 4.2 or newer.
set "CT_CMAKE=%CT_VSROOT%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
if exist "%CT_CMAKE%\cmake.exe" set "PATH=%CT_CMAKE%;%PATH%"
set "CMAKE_GENERATOR=Visual Studio 18 2026"
set "npm_package_config_node_gyp_msvs_version=2026"
exit /b 0

:failed
echo Visual Studio 2026 was found but its C++ environment did not load. 1>&2
echo Open a new, plain Command Prompt and try again. 1>&2
exit /b 1

:missing
echo Visual Studio 2026 with the x64 C++ tools and Windows SDK is required. 1>&2
exit /b 1
