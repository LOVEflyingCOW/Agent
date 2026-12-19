@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [start-tandem] Node.js 24 or newer was not found on PATH.
  echo [start-tandem] Install Node.js manually, reopen this terminal, and retry.
  if not defined TANDEM_NO_PAUSE pause
  exit /b 1
)

node "%~dp0scripts\start-tandem.mjs" %*
set "EXIT_CODE=%ERRORLEVEL%"

if "%EXIT_CODE%"=="130" exit /b %EXIT_CODE%
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [start-tandem] Startup did not complete. Review the message above.
  if not defined TANDEM_NO_PAUSE pause
)
exit /b %EXIT_CODE%
