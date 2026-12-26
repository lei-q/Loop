@echo off
setlocal
cd /d "%~dp0.."
set "LOOP_OPEN_DIAGNOSTICS=1"
call bun agent/eval/console/server.ts
if errorlevel 1 pause
