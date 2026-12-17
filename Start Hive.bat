@echo off
title Hive
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Hive needs Node.js, a free program. Opening the download page...
  echo Install the LTS version, then double-click "Start Hive" again.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)
if not exist node_modules\node-pty (
  echo First start: setting up Hive, this takes a minute...
  call npm install --omit=dev --no-fund --no-audit
)
node bin\hive.js
pause
