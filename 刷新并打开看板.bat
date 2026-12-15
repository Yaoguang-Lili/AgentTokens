@echo off
chcp 65001 >nul
if "%~1"=="" (
  start "" /b wscript.exe //nologo "%~dp0刷新并打开看板.vbs"
  exit /b 0
)

setlocal
cd /d "%~dp0"

set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "NODE_EXE=C:\Program Files\nodejs\node.exe"
  ) else if exist "D:\ruanjian\nodejs\node.exe" (
    set "NODE_EXE=D:\ruanjian\nodejs\node.exe"
  )
)

echo Syncing AI usage archive...
"%NODE_EXE%" "%~dp0sync.cjs" %*
if errorlevel 1 (
  echo [ERROR] Sync failed. Press any key to close.
  pause
  exit /b 1
)

echo Opening dashboard...
start "" "%~dp0dashboard.html"
endlocal
