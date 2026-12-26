@echo off
setlocal

title ZenithGUI - Dev

for %%I in ("%~dp0..") do set "REPO_ROOT=%%~fI"
cd /d "%REPO_ROOT%"

call npm run tauri dev

endlocal
