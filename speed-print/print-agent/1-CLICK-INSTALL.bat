@echo off
title RMSoftSpeed Print Agent - 1-Click Setup
setlocal
set "AGENT_DIR=%~dp0"
if "%AGENT_DIR:~-1%"=="\" set "AGENT_DIR=%AGENT_DIR:~0,-1%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%AGENT_DIR%\installer\install-print-agent.ps1" -LocalSourceDir "%AGENT_DIR%"
echo.
pause

