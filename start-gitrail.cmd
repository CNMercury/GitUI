@echo off
title Gitrail - local Git studio
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies for first run...
  call npm install
  if errorlevel 1 (
    echo Dependency install failed. Check that Node.js and npm are in PATH.
    pause
    exit /b 1
  )
)
if not exist dist\index.html (
  echo Building the interface...
  call npm run build
  if errorlevel 1 (
    echo Build failed. See the error output above.
    pause
    exit /b 1
  )
)
echo.
echo Starting Gitrail at http://127.0.0.1:4173
echo Keep this window open. Press Ctrl+C to stop the server.
echo.
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:4173'"
call npm start
if errorlevel 1 (
  echo.
  echo Startup failed. If port 4173 is busy, close the old Gitrail preview window first.
  pause
)
