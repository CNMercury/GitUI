@echo off
title Gitrail - local Git studio
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies for first run...
  call npm install || (
    echo Dependency install failed. Check that Node.js and npm are in PATH.
    pause
    exit /b 1
  )
)
echo.
echo Starting Gitrail from this project...
echo Keep this window open. Press Ctrl+C to stop the server.
echo.
call npm start -- --open %* || (
  echo.
  echo Startup failed. See the error output above.
  pause
  exit /b 1
)
