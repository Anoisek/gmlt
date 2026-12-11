@echo off
setlocal
title GMLT - local tracker page
cd /d "%~dp0"

set "PORT=5173"
set "URL=http://localhost:%PORT%"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install it from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies ^(first run^)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

set "NEED_SETUP="
if not exist "public\maps\index.json" set "NEED_SETUP=1"
if not exist "public\vendor\opencv.js" set "NEED_SETUP=1"
for %%M in (teyvat enkanomiya chasm bygone-eras sacred-mountain temple-of-space frost-moon) do (
  if not exist "public\maps\%%M\meta.json" set "NEED_SETUP=1"
)
if defined NEED_SETUP (
  echo Preparing map data ^(missing maps^)...
  call npm run setup -- --missing
  if errorlevel 1 (
    echo [ERROR] Preparing the maps failed.
    pause
    exit /b 1
  )
)

rem Server already running? Then just open the page.
netstat -ano | findstr /r /c:"127\.0\.0\.1:%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo Server already running - opening %URL%
  start "" "%URL%"
  timeout /t 2 >nul
  exit /b 0
)

echo Starting server: %URL%
echo Close this window ^(or press Ctrl+C^) to stop the page.
echo.
start "" /b cmd /c "timeout /t 2 >nul & start "" %URL%"
node server.mjs

echo.
echo Server stopped.
pause
