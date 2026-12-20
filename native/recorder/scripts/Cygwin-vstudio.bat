@echo off
setlocal enableextensions
set TERM=
call "%~dp0vs2026.cmd"
if errorlevel 1 exit /b 1

:: Get the directory of the batch file
set BATCH_DIR=%~dp0

:: Move to the parent directory of the batch file
cd "%BATCH_DIR%.."

:: Start Bash
"c:\Cygwin64\bin\bash" --login -i