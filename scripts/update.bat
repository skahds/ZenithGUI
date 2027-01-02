@echo off
setlocal enabledelayedexpansion

title ZenithGUI - Update

:: Resolve repo root relative to this script (scripts\update.bat -> repo root)
for %%I in ("%~dp0..") do set "REPO_ROOT=%%~fI"
cd /d "%REPO_ROOT%"

set "RELAUNCH=0"
set "SKIP_BUILD=0"
set "FAST_SWAP=0"
for %%A in (%*) do (
    if /i "%%~A"=="--relaunch" set "RELAUNCH=1"
    if /i "%%~A"=="--skip-build" set "SKIP_BUILD=1"
    if /i "%%~A"=="--fast" set "FAST_SWAP=1"
)

if "%FAST_SWAP%"=="1" (
    if "%SKIP_BUILD%"=="0" (
        echo.
        echo [1/3] Fast-building ZenithGUI ^(fast-release, no NSIS bundle^) in %REPO_ROOT% ...
        call npm run tauri build -- --no-bundle -- --profile fast-release
        if errorlevel 1 (
            echo.
            echo [ERROR] Build failed. Press any key to close.
            pause >nul
            exit /b 1
        )
    ) else (
        echo.
        echo [1/3] Skipping build ^(--skip-build^).
    )
    set "RELEASE_EXE=%REPO_ROOT%\src-tauri\target\fast-release\local-gui-harness.exe"
    if not exist "!RELEASE_EXE!" (
        echo.
        echo [ERROR] Could not find !RELEASE_EXE!
        pause >nul
        exit /b 1
    )
    echo.
    echo [2/3] Closing running ZenithGUI ^(if open^)...
    call :kill_and_wait

    set "INSTALL_DIR="
    if exist "%LOCALAPPDATA%\ZenithGUI\local-gui-harness.exe" set "INSTALL_DIR=%LOCALAPPDATA%\ZenithGUI"
    if not defined INSTALL_DIR if exist "%ProgramFiles%\ZenithGUI\local-gui-harness.exe" set "INSTALL_DIR=%ProgramFiles%\ZenithGUI"
    if not defined INSTALL_DIR if exist "%LOCALAPPDATA%\Local GUI Harness\local-gui-harness.exe" set "INSTALL_DIR=%LOCALAPPDATA%\Local GUI Harness"
    if not defined INSTALL_DIR if exist "%ProgramFiles%\Local GUI Harness\local-gui-harness.exe" set "INSTALL_DIR=%ProgramFiles%\Local GUI Harness"

    if not defined INSTALL_DIR (
        echo [WARN] No existing install found; falling back to full NSIS installer.
        set "FAST_SWAP=0"
    ) else (
        echo.
        echo [3/3] Swapping executable into !INSTALL_DIR! ...
        if not exist "!INSTALL_DIR!\resources\whisper" mkdir "!INSTALL_DIR!\resources\whisper"
        for %%M in (ggml-base.en.bin ggml-small.en-q5_1.bin) do (
            copy /Y "%REPO_ROOT%\src-tauri\resources\whisper\%%M" "!INSTALL_DIR!\resources\whisper\%%M" >nul
            if errorlevel 1 exit /b 1
        )
        copy /Y "!RELEASE_EXE!" "!INSTALL_DIR!\local-gui-harness.exe" >nul
        if errorlevel 1 (
            echo [ERROR] Failed to copy executable to !INSTALL_DIR!.
            pause >nul
            exit /b 1
        )
        goto install_ok
    )
)

if "%SKIP_BUILD%"=="0" (
    echo.
    echo [1/3] Building ZenithGUI in %REPO_ROOT% ...
    call npm run tauri build -- --bundles nsis
    if errorlevel 1 (
        echo.
        echo [ERROR] Build failed. Press any key to close.
        pause >nul
        exit /b 1
    )
) else (
    echo.
    echo [1/3] Skipping build ^(--skip-build^).
)

:: Find the newest NSIS setup installer
set "INSTALLER="
for /f "delims=" %%F in ('dir /b /o-d "%REPO_ROOT%\src-tauri\target\release\bundle\nsis\*-setup.exe" 2^>nul') do (
    if not defined INSTALLER set "INSTALLER=%REPO_ROOT%\src-tauri\target\release\bundle\nsis\%%F"
)

if not defined INSTALLER (
    echo.
    echo [ERROR] Could not find NSIS setup installer in src-tauri\target\release\bundle\nsis\
    pause >nul
    exit /b 1
)

set "ATTEMPT=0"

:close_and_install
set /a ATTEMPT+=1

echo.
echo [2/3] Closing running ZenithGUI (if open)...
call :kill_and_wait

echo.
echo [3/3] Installing %INSTALLER% ...
"%INSTALLER%" /S
set "INST_ERR=!errorlevel!"
if "!INST_ERR!"=="0" goto install_ok

echo.
echo [WARN] Installer returned exit code !INST_ERR!.
if "!INST_ERR!"=="2" (
    if !ATTEMPT! LSS 3 (
        echo Waiting for Windows to release the app executable and retrying ^(!ATTEMPT!/3^)...
        timeout /t 3 /nobreak >nul
        goto close_and_install
    )
    echo.
    echo [ERROR] ZenithGUI appears to still be open or elevated.
    echo Please close ZenithGUI manually ^(or run update.bat as Administrator^), then press any key to retry.
    pause >nul
    set "ATTEMPT=0"
    goto close_and_install
)

echo.
echo [ERROR] Installer returned exit code !INST_ERR!.
pause >nul
exit /b !INST_ERR!

:install_ok
echo.
echo [OK] Update complete!

if "%RELAUNCH%"=="1" (
    if exist "%LOCALAPPDATA%\ZenithGUI\local-gui-harness.exe" (
        start "" "%LOCALAPPDATA%\ZenithGUI\local-gui-harness.exe"
    ) else if exist "%ProgramFiles%\ZenithGUI\local-gui-harness.exe" (
        start "" "%ProgramFiles%\ZenithGUI\local-gui-harness.exe"
    ) else if exist "%LOCALAPPDATA%\Local GUI Harness\local-gui-harness.exe" (
        start "" "%LOCALAPPDATA%\Local GUI Harness\local-gui-harness.exe"
    ) else if exist "%ProgramFiles%\Local GUI Harness\local-gui-harness.exe" (
        start "" "%ProgramFiles%\Local GUI Harness\local-gui-harness.exe"
    )
) else (
    timeout /t 3 >nul
)

if "%RELAUNCH%"=="1" (
    endlocal
    exit 0
)
endlocal
exit /b 0

:kill_and_wait
set /a TRIES=0
:kill_loop
tasklist /FI "IMAGENAME eq local-gui-harness.exe" 2>nul | find /I "local-gui-harness.exe" >nul
if errorlevel 1 (
    :: Give Windows Restart Manager a moment to release file handles.
    timeout /t 2 /nobreak >nul
    goto :eof
)
set /a TRIES+=1
if !TRIES! EQU 1 (
    taskkill /IM "local-gui-harness.exe" /T /F >nul 2>&1
) else (
    taskkill /IM "local-gui-harness.exe" /T /F
)
if !TRIES! GEQ 10 (
    echo [WARN] local-gui-harness.exe is still running after 10 attempts.
    goto :eof
)
timeout /t 1 /nobreak >nul
goto kill_loop
