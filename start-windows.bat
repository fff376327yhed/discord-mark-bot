@echo off
chcp 65001 > nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 가 없어요. https://nodejs.org 에서 LTS 를 설치한 뒤 다시 켜 주세요. & pause & exit /b)
if not exist node_modules (echo 처음이라 설치하는 중... & call npm install --no-audit --no-fund)
if exist .env (node --env-file=.env index.js) else (node index.js)
pause
