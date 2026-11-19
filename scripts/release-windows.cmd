@echo off
rem Windows 上发版：构建安装包并发布到 GitHub 和 Gitee。参数同 release-windows.ps1，例如：
rem   scripts\release-windows.cmd -Tag v0.1.11
rem 用 cmd 包一层，是为了绕开 PowerShell 默认禁止运行脚本的执行策略。
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0release-windows.ps1" %*
exit /b %ERRORLEVEL%
