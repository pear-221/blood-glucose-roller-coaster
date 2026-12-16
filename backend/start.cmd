@echo off
chcp 936 >nul
setlocal
cd /d "%~dp0"
title 你的血糖过山车 · 后端服务

echo.
echo   你的血糖过山车 · 后端服务
echo   ==========================================
echo   零依赖：只用 Node 自带的 http 与 node:sqlite
echo   不需要 npm install，也不需要联网。
echo   ------------------------------------------

where node >nul 2>nul
if errorlevel 1 (
  echo   [X] 没找到 Node.js。
  echo       请先安装 Node 22 或更高版本：https://nodejs.org
  echo       安装后重新双击本文件即可。
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set "NV=%%v"
for /f "tokens=1 delims=." %%a in ("%NV:v=%") do set "NM=%%a"
echo   Node 版本   %NV%
if %NM% LSS 22 (
  echo   [X] 需要 Node 22 或更高版本（当前 %NV%）。
  echo       原因：本后端用的是 Node 22 内置的 node:sqlite，不装任何第三方包。
  echo.
  pause
  exit /b 1
)

node -e "require('node:sqlite')" >nul 2>nul
if errorlevel 1 (
  echo   [X] 当前 Node %NV% 里没有 node:sqlite 模块
  echo       node:sqlite 从 Node 22.5 起才提供，请升级到 Node 22.5 或更高版本
  echo.
  pause
  exit /b 1
)

if not exist "schema.sql" (
  echo   [X] 当前目录下找不到 schema.sql，请确认本文件与 server.js 在同一目录。
  echo.
  pause
  exit /b 1
)

echo   数据文件   %~dp0tangheng.db  (首次运行自动创建)
echo   服务地址   http://127.0.0.1:8787/
echo   接口清单   http://127.0.0.1:8787/api/openapi
echo   ------------------------------------------
echo   浏览器将在 2 秒后自动打开；停止服务请按 Ctrl + C
echo.

start "" /min cmd /c "timeout /t 2 /nobreak >nul & start "" http://127.0.0.1:8787/"

node --no-warnings server.js

echo.
echo   服务已停止。
pause
