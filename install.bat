@echo off
chcp 65001 >nul
call "%~dp0RUN.bat" --install-only %*
exit /b %errorlevel%
