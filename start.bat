@echo off
REM Cashflow Tracker - starts the local server and opens the browser
cd /d "%~dp0"
start "" /b cmd /c "timeout /t 1 >nul & start http://localhost:8384"
node server.js
pause