@echo off
REM Cashflow Tracker - starts the local server and opens the browser
cd /d "%~dp0"

REM If the tracker is already running on port 8384, just open the browser
REM instead of crashing with EADDRINUSE.
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://localhost:8384/api/meta' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel% equ 0 (
  echo Cashflow Tracker is already running at http://localhost:8384
  start "" "http://localhost:8384"
  pause
  exit /b 0
)

start "" /b cmd /c "timeout /t 1 >nul & start http://localhost:8384"
node server.js
pause