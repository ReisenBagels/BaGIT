@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0BaGIT.exe" "%~dp0resources\app\bagit.mjs" %*
exit /b %errorlevel%
