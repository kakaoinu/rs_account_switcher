@echo off
chcp 65001 > nul
cd /d "%~dp0"
echo RED STONE アカウント切替: パスワード暗号化の補助プログラムを登録します
where py > nul 2>&1
if %errorlevel%==0 (
  py -3 install.py %*
) else (
  python install.py %*
)
pause
