@echo off
setlocal

cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\wechat2codex-service.ps1" -ServiceAction Start -OpenBrowser
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo [Wechat2Codex] Start failed with code %EXIT_CODE%.
  pause
)

exit /b %EXIT_CODE%
