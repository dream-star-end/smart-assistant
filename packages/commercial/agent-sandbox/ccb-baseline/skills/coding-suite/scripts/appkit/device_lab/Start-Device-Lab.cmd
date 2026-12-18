@echo off
setlocal DisableDelayedExpansion
title Clarvy Device Lab
cd /d "%SystemRoot%\System32" || exit /b 1
if exist "%~dp0runtime\python.exe" goto portable
where.exe py.exe >nul 2>&1
if not errorlevel 1 goto pylauncher
where.exe python.exe >nul 2>&1
if not errorlevel 1 goto python
echo Python 3.10+ required. Use the Windows x64 portable edition or install Python first.
pause
exit /b 1
:portable
echo Clarvy Device Lab - Windows x64 - for your own authorized test device only.
echo Please read NOTICE.txt and runtime\LICENSE.txt before using this distribution.
choice.exe /C YN /N /M "Do you agree to the included distribution terms? [Y/N] "
if not "%errorlevel%"=="1" exit /b 1
"%~dp0runtime\python.exe" -I -B -X utf8 "%~dp0__main__.py" desktop
goto finish
:pylauncher
py.exe -3 -I -B -X utf8 "%~dp0__main__.py" desktop
goto finish
:python
python.exe -I -B -X utf8 "%~dp0__main__.py" desktop
:finish
if errorlevel 1 pause
endlocal
