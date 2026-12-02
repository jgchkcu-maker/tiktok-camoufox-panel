@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title TikTok Playwright Panel

if "%PORT%"=="" set "PORT=3847"
set "APP_URL=http://127.0.0.1:%PORT%"

where node >nul 2>&1
if errorlevel 1 (
  echo [ОШИБКА] Node.js не найден. Сначала установите Node.js и запустите install.bat
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [INFO] Зависимости ещё не установлены. Запускаю install.bat...
  call "%~dp0install.bat"
  if errorlevel 1 exit /b 1
)

powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', %PORT%); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
  echo [INFO] Панель уже запущена на %APP_URL%
  start "" "%APP_URL%"
  timeout /t 2 >nul
  exit /b 0
)

echo ==================================================
echo   Запуск TikTok Playwright Panel
echo   Адрес: %APP_URL%
echo   Закройте это окно или нажмите Ctrl+C для остановки
echo ==================================================
echo.

start "" /b cmd /c "timeout /t 2 /nobreak >nul && start "" "%APP_URL%""
node src/server.js

if errorlevel 1 (
  echo.
  echo [ОШИБКА] Сервер завершился с кодом %errorlevel%.
  pause
)
exit /b 0
