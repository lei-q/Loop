@echo off
setlocal
cd /d "%~dp0.."
set "LOOP_OPEN_CONSOLE=1"
call bun agent/eval/console/server.ts
if errorlevel 1 pause
