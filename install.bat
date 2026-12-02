@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title Установка — TikTok Playwright Panel

echo ==================================================
echo   Установка TikTok Playwright Panel
echo ==================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ОШИБКА] Node.js не найден в PATH.
  echo Скачайте и установите Node.js LTS ^(рекомендуется v22+^): https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%v"
for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo [OK] Найден Node.js %NODE_VER%

if !NODE_MAJOR! LSS 20 (
  echo [ОШИБКА] Требуется Node.js 20 или выше ^(рекомендуется v22+^).
  echo Текущая версия: %NODE_VER%
  echo.
  pause
  exit /b 1
)

if !NODE_MAJOR! LSS 22 (
  echo [ПРЕДУПРЕЖДЕНИЕ] Camoufox рекомендует Node.js 22.15+. Установка продолжится, но при ошибках обновите Node.js.
)

echo.
echo [1/4] Установка npm-зависимостей...
call npm.cmd install
if errorlevel 1 (
  echo.
  echo [ОШИБКА] Не удалось выполнить npm install. Проверьте интернет-соединение и права доступа.
  pause
  exit /b 1
)

echo.
echo [2/4] Загрузка браузера Camoufox...
call npx.cmd camoufox fetch
if errorlevel 1 (
  echo [ПРЕДУПРЕЖДЕНИЕ] camoufox fetch завершился с ошибкой. Попробуйте позже или используйте Chrome ^(Patchright^).
)

echo.
echo [3/4] Подготовка рабочей папки data и проверка синтаксиса...
if not exist "data" mkdir "data"
node --check src/server.js
if errorlevel 1 (
  echo [ОШИБКА] Ошибка проверки src/server.js
  pause
  exit /b 1
)

echo.
echo [4/4] Готово!
echo ==================================================
echo   Установка успешно завершена.
echo   Для запуска панели откройте start.bat
echo ==================================================
echo.
pause
exit /b 0
