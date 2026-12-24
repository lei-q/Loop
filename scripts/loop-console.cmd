@echo off
setlocal
cd /d "%~dp0.."
echo LOOP Console  http://127.0.0.1:17321/
echo Keep this window open. Press Ctrl+C to stop.
call bun agent/eval/console/server.ts
if errorlevel 1 pause
