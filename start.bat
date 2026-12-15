@echo off
rem DamSight を起動してブラウザで開く
cd /d %~dp0web
start "" http://127.0.0.1:18765/
python -m http.server 18765 --bind 127.0.0.1
