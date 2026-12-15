@echo off
setlocal
cd /d "%~dp0"
if not exist "%~dp0server.cjs" (
  echo [ERROR] server.cjs not found. Please EXTRACT the full ZIP archive to a folder first!
  pause
  exit /b 1
)
if "%~1"=="" (
  start "" /b wscript.exe //nologo "%~dp0launch.vbs"
  exit /b 0
)
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "D:\ruanjian\nodejs\node.exe" set "NODE_EXE=D:\ruanjian\nodejs\node.exe"
if not defined NODE_EXE (
  echo [ERROR] Node.js ^>= 22.5 not found. Download from https://nodejs.org/
  pause
  exit /b 1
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
