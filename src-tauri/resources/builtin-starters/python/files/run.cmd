@echo off
setlocal
if not exist "%~dp0.venv\Scripts\python.exe" (
    python.exe -I -m venv "%~dp0.venv"
    if errorlevel 1 exit /b 1
)
"%~dp0.venv\Scripts\python.exe" -E -X utf8 "%~dp0main.py"
exit /b %errorlevel%
