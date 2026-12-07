@echo off
setlocal
cd /d "%~dp0"
start "Atlas Reader Preview" http://localhost:8000/
python -m http.server 8000
