@echo off
title KashCab Ride Launcher
echo Checking KashCab Server status...

powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue) -ne $null" | findstr /i "true" >nul
if %errorlevel% neq 0 (
    echo Starting KashCab background server...
    schtasks /run /tn "KashCabServer" >nul 2>&1
    timeout /t 2 /nobreak >nul
)

echo KashCab is ready! Opening in your browser...
start http://localhost:3000
exit
