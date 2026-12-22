@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Download the LTS version from https://nodejs.org & pause & exit /b 1)
echo Starting Prestige Operations Hub on http://localhost:3000
start "" http://localhost:3000
node server.js
pause
