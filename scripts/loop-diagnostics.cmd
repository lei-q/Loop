@echo off
setlocal
cd /d "%~dp0.."
set "LOOP_OPEN_DIAGNOSTICS=1"
echo LOOP Diagnostics  http://127.0.0.1:17321/#devices
echo Keep this window open. Press Ctrl+C to stop.
call bun agent/eval/console/server.ts
if errorlevel 1 pause
