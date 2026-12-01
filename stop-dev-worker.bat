@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo Stopping dev-worker guard windows...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | Where-Object { $_.CommandLine -like '*dev-worker.bat*' -and $_.CommandLine -notlike '*stop-dev-worker*' } | ForEach-Object { Write-Host ('  kill guard PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

echo Stopping dev-worker processes...
powershell -NoProfile -Command "$lock = Join-Path '%~dp0' 'state\dev-worker.lock'; $pids = @(); $nodes = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\"); if (Test-Path $lock) { try { $obj = Get-Content $lock -Raw | ConvertFrom-Json; $lp = [int]$obj.pid; if ($lp -gt 0 -and ($nodes | Where-Object { $_.ProcessId -eq $lp })) { $pids += $lp } } catch {} }; $nodes | Where-Object { $_.CommandLine -like '*dev-worker.js*' -and $_.CommandLine -notlike '*node_modules*' } | ForEach-Object { $pids += $_.ProcessId }; $pids | Where-Object { $_ -gt 0 } | Sort-Object -Unique | ForEach-Object { Write-Host ('  kill PID ' + $_); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }"

powershell -NoProfile -Command "Start-Sleep -Seconds 2"
powershell -NoProfile -Command "$live = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*dev-worker.js*' -and $_.CommandLine -notlike '*node_modules*' }; if ($live) { Write-Host '仍有 dev-worker 进程存活：'; $live | ForEach-Object { Write-Host ('  PID ' + $_.ProcessId + '  ' + $_.CommandLine) }; exit 1 } else { exit 0 }"
if errorlevel 1 (
    echo.
    echo 停止失败，请手动结束上面列出的 PID。
    if not defined QQ_BRIDGE_NONINTERACTIVE pause
    exit /b 1
)

del state\dev-worker.lock 2>nul
echo dev-worker stopped.
