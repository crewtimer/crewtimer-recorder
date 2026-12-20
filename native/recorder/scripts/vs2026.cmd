@echo off
rem Call from cmd.exe. Keep vcvars64 changes in the caller's environment.
set "CT_VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "CT_VSROOT="
if not exist "%CT_VSWHERE%" goto missing
for /f "usebackq delims=" %%I in (`call "%CT_VSWHERE%" -latest -products * -version "[18.0,19.0)" -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "CT_VSROOT=%%I"
if not defined CT_VSROOT goto missing
call "%CT_VSROOT%\VC\Auxiliary\Build\vcvars64.bat"
if errorlevel 1 exit /b 1
if not "%VisualStudioVersion%"=="18.0" goto missing
set "CMAKE_GENERATOR=Visual Studio 18 2026"
set "npm_package_config_node_gyp_msvs_version=2026"
exit /b 0

:missing
echo Visual Studio 2026 with the x64 C++ tools and Windows SDK is required. 1>&2
exit /b 1
