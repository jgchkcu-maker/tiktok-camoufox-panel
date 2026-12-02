@echo off
chcp 65001 >nul
call "%~dp0RUN.bat" %*
exit /b %errorlevel%
