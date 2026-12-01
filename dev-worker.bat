@echo off
chcp 65001 >nul
cd /d "%~dp0"
title qq-bridge dev worker
rem 独立的编程子服务：消费 state/dev-tasks 队列，调用本机 opencode 改代码、
rem 重启桥接并做健康判定。桥接启动时会自动拉起它（devAgent.worker.autoStart），
rem 这个脚本用于手工前台运行（能看到实时输出）或桥接被关掉时的兜底。
rem 退出码 0 表示"已有实例在跑"或配置禁用，不重启；非 0 才自动重试。
:loop
node src\dev-worker.js
set code=%errorlevel%
if "%code%"=="0" (
    echo [%date% %time%] dev worker exited cleanly. Exiting.
    exit /b 0
)
echo [%date% %time%] dev worker exited (code %code%), restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
