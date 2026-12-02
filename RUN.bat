@echo off
chcp 65001 >nul
setlocal EnableExtensions
title TikTok Camoufox Panel — Установка и запуск

set "INSTALL_ONLY=0"
set "NO_PAUSE=0"
for %%A in (%*) do (
  if /I "%%~A"=="--install-only" set "INSTALL_ONLY=1"
  if /I "%%~A"=="--no-pause" set "NO_PAUSE=1"
)

set "REPO_ZIP_URL=https://github.com/jgchkcu-maker/tiktok-camoufox-panel/archive/refs/heads/main.zip"
set "NODE_FALLBACK_VER=v22.23.5"
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
if "%PORT%"=="" set "PORT=3847"

echo ============================================================
echo   TikTok Camoufox Panel — Автоустановка и запуск
echo ============================================================
echo.

rem ------------------------------------------------------------
rem 0. Если батник запущен отдельно (без файлов проекта рядом) —
rem    автоматически скачиваем проект с GitHub без Git
rem ------------------------------------------------------------
set "PROJ_DIR=%SCRIPT_DIR%"
if exist "%PROJ_DIR%\package.json" if exist "%PROJ_DIR%\src\server.js" goto :project_ready

if exist "%SCRIPT_DIR%\tiktok-camoufox-panel\package.json" if exist "%SCRIPT_DIR%\tiktok-camoufox-panel\src\server.js" (
  set "PROJ_DIR=%SCRIPT_DIR%\tiktok-camoufox-panel"
  goto :project_ready
)

echo [0/4] Файлы проекта не найдены рядом — скачиваю репозиторий с GitHub...
set "TT_ZIP=%SCRIPT_DIR%\tiktok-camoufox-panel-main.zip"
set "TT_TMP=%SCRIPT_DIR%\_tt_extract_tmp"
set "TT_DST=%SCRIPT_DIR%\tiktok-camoufox-panel"

call :download_file "%REPO_ZIP_URL%" "%TT_ZIP%"
if errorlevel 1 (
  echo [ОШИБКА] Не удалось скачать проект с GitHub. Проверьте интернет-соединение.
  goto :fail
)

if exist "%TT_TMP%" rmdir /s /q "%TT_TMP%"
mkdir "%TT_TMP%" >nul 2>&1

call :extract_zip "%TT_ZIP%" "%TT_TMP%"
if errorlevel 1 (
  echo [ОШИБКА] Не удалось распаковать архив проекта.
  del /f /q "%TT_ZIP%" >nul 2>&1
  goto :fail
)
del /f /q "%TT_ZIP%" >nul 2>&1

if exist "%TT_TMP%\tiktok-camoufox-panel-main\package.json" (
  if exist "%TT_DST%" rmdir /s /q "%TT_DST%"
  move "%TT_TMP%\tiktok-camoufox-panel-main" "%TT_DST%" >nul
) else (
  echo [ОШИБКА] Неожиданная структура архива GitHub.
  rmdir /s /q "%TT_TMP%" >nul 2>&1
  goto :fail
)
rmdir /s /q "%TT_TMP%" >nul 2>&1

set "PROJ_DIR=%TT_DST%"
echo [OK] Проект скачан в: %PROJ_DIR%
echo.

:project_ready
cd /d "%PROJ_DIR%"

rem ------------------------------------------------------------
rem 1. Проверка Node.js >= 22 (системный или портативный .runtime\node)
rem ------------------------------------------------------------
echo [1/4] Проверка Node.js...
set "RUNTIME_NODE=%PROJ_DIR%\.runtime\node"
set "NODE_OK=0"

if exist "%RUNTIME_NODE%\node.exe" (
  set "PATH=%RUNTIME_NODE%;%PATH%"
)

call :check_node_version
if "%NODE_OK%"=="1" goto :node_ready

if exist "%ProgramFiles%\nodejs\node.exe" (
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  call :check_node_version
  if "%NODE_OK%"=="1" goto :node_ready
)

echo [INFO] Node.js 22+ не найден. Автоматически скачиваю портативный Node.js ^(права админа не нужны^)...
if not exist "%PROJ_DIR%\.runtime" mkdir "%PROJ_DIR%\.runtime" >nul 2>&1

set "NODE_ARCH=win-x64"
if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "NODE_ARCH=win-arm64"

set "NODE_VER=%NODE_FALLBACK_VER%"
for /f "delims=" %%v in ('powershell -NoProfile -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $j = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 10; foreach ($x in $j) { if ($x.version -like 'v22.*' -and $x.lts) { Write-Output $x.version; break } } } catch {}" 2^>nul') do (
  if not "%%v"=="" set "NODE_VER=%%v"
)

set "NODE_ZIP_NAME=node-%NODE_VER%-%NODE_ARCH%.zip"
set "NODE_ZIP_URL=https://nodejs.org/dist/%NODE_VER%/%NODE_ZIP_NAME%"
set "NODE_ZIP_PATH=%PROJ_DIR%\.runtime\%NODE_ZIP_NAME%"
set "NODE_TMP=%PROJ_DIR%\.runtime\_node_tmp"

echo [INFO] Загрузка %NODE_ZIP_URL% ...
call :download_file "%NODE_ZIP_URL%" "%NODE_ZIP_PATH%"
if errorlevel 1 (
  echo [ОШИБКА] Не удалось скачать портативный Node.js.
  echo Установите вручную Node.js 22 LTS с https://nodejs.org/ и запустите скрипт снова.
  goto :fail
)

if exist "%NODE_TMP%" rmdir /s /q "%NODE_TMP%"
mkdir "%NODE_TMP%" >nul 2>&1
echo [INFO] Распаковка портативного Node.js...
call :extract_zip "%NODE_ZIP_PATH%" "%NODE_TMP%"
if errorlevel 1 (
  echo [ОШИБКА] Не удалось распаковать архив Node.js.
  del /f /q "%NODE_ZIP_PATH%" >nul 2>&1
  goto :fail
)
del /f /q "%NODE_ZIP_PATH%" >nul 2>&1

if exist "%RUNTIME_NODE%" rmdir /s /q "%RUNTIME_NODE%"
move "%NODE_TMP%\node-%NODE_VER%-%NODE_ARCH%" "%RUNTIME_NODE%" >nul
rmdir /s /q "%NODE_TMP%" >nul 2>&1

set "PATH=%RUNTIME_NODE%;%PATH%"
call :check_node_version
if not "%NODE_OK%"=="1" (
  echo [ОШИБКА] Портативный Node.js не запустился.
  goto :fail
)

:node_ready
for /f "delims=" %%v in ('node -v') do echo [OK] Node.js %%v готов.
echo.

rem ------------------------------------------------------------
rem 2. Установка npm-зависимостей
rem ------------------------------------------------------------
echo [2/4] Проверка зависимостей ^(node_modules^)...
set "NEED_NPM=0"
if not exist "%PROJ_DIR%\node_modules\camoufox\package.json" set "NEED_NPM=1"
if not exist "%PROJ_DIR%\node_modules\playwright-core\package.json" set "NEED_NPM=1"

if "%NEED_NPM%"=="1" (
  echo [INFO] Устанавливаю npm-пакеты ^(первый запуск займёт ~30–60 секунд^)...
  call npm.cmd install --no-audit --no-fund
  if errorlevel 1 (
    echo [ОШИБКА] npm install завершился с ошибкой. Проверьте интернет и повторите запуск.
    goto :fail
  )
  echo [OK] Зависимости установлены.
) else (
  echo [OK] Зависимости уже установлены.
)
echo.

rem ------------------------------------------------------------
rem 3. Проверка и загрузка браузера Camoufox
rem ------------------------------------------------------------
echo [3/4] Проверка браузера Camoufox...
node -e "import('camoufox').then(m => { const list = m.listInstalled?.() || []; process.exit(list.length > 0 ? 0 : 1); }).catch(() => process.exit(1));" >nul 2>&1
if errorlevel 1 (
  echo [INFO] Браузер Camoufox ещё не скачан. Начинаю загрузку ^(займёт 1–5 минут^)...
  call npx.cmd camoufox fetch
  if errorlevel 1 (
    echo [ПРЕДУПРЕЖДЕНИЕ] Не удалось скачать Camoufox. Можно попробовать позже или выбрать Chrome ^(Patchright^) в панели.
  ) else (
    echo [OK] Браузер Camoufox успешно установлен.
  )
) else (
  echo [OK] Браузер Camoufox уже установлен.
)

if not exist "%PROJ_DIR%\data" mkdir "%PROJ_DIR%\data" >nul 2>&1
node --check "%PROJ_DIR%\src\server.js" >nul 2>&1
if errorlevel 1 (
  echo [ОШИБКА] Проверка синтаксиса src/server.js не пройдена.
  goto :fail
)
echo.

if "%INSTALL_ONLY%"=="1" (
  echo ============================================================
  echo   Установка полностью завершена!
  echo   Для запуска панели откройте RUN.bat или start.bat
  echo ============================================================
  echo.
  if "%NO_PAUSE%"=="0" pause
  exit /b 0
)

rem ------------------------------------------------------------
rem 4. Запуск панели и авто-открытие в браузере
rem ------------------------------------------------------------
set "APP_URL=http://127.0.0.1:%PORT%"
echo [4/4] Запуск панели на %APP_URL% ...

powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', [int]$env:PORT); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
  echo [OK] Панель уже запущена на %APP_URL% — открываю в браузере...
  start "" "%APP_URL%"
  if "%NO_PAUSE%"=="0" timeout /t 2 >nul
  exit /b 0
)

echo.
echo ============================================================
echo   Панель запускается: %APP_URL%
echo   Браузер откроется автоматически сразу после старта сервера.
echo   Не закрывайте это окно, пока панель работает ^(Ctrl+C — стоп^).
echo ============================================================
echo.

start "" /b powershell -NoProfile -Command "for ($i = 0; $i -lt 60; $i++) { try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', [int]$env:PORT); $c.Close(); Start-Process $env:APP_URL; break } catch { Start-Sleep -Milliseconds 350 } }"
node "%PROJ_DIR%\src\server.js"

if errorlevel 1 (
  echo.
  echo [ОШИБКА] Сервер завершился с кодом %errorlevel%.
  goto :fail
)
exit /b 0

rem ==================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ====================

:check_node_version
set "NODE_OK=0"
where node >nul 2>&1
if errorlevel 1 exit /b 1
set "NODE_MAJ=0"
for /f "delims=" %%m in ('node -p "process.versions.node.split('.')[0]" 2^>nul') do set "NODE_MAJ=%%m"
if %NODE_MAJ% GEQ 22 set "NODE_OK=1"
exit /b 0

:download_file
set "DL_URL=%~1"
set "DL_OUT=%~2"
where curl.exe >nul 2>&1
if not errorlevel 1 (
  curl.exe -fL --retry 2 --progress-bar -o "%DL_OUT%" "%DL_URL%"
  if not errorlevel 1 if exist "%DL_OUT%" exit /b 0
)
powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri $env:DL_URL -OutFile $env:DL_OUT"
if errorlevel 1 exit /b 1
if not exist "%DL_OUT%" exit /b 1
exit /b 0

:extract_zip
set "EX_ZIP=%~1"
set "EX_DST=%~2"
where tar.exe >nul 2>&1
if not errorlevel 1 (
  tar.exe -xf "%EX_ZIP%" -C "%EX_DST%" >nul 2>&1
  if not errorlevel 1 exit /b 0
)
powershell -NoProfile -Command "Expand-Archive -LiteralPath $env:EX_ZIP -DestinationPath $env:EX_DST -Force"
exit /b %errorlevel%

:fail
echo.
if "%NO_PAUSE%"=="0" pause
exit /b 1
