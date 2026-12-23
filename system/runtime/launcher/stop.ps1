# launcher/stop.ps1 — 停止 start.ps1 创建的实例（后端 + 前端，PID + 端口双校验）
# 用法：
#   powershell -File stop.ps1 -Id 20261107-143000-ab12
#   powershell -File stop.ps1 -All
# 说明：webui 模式会同时停前端（vite preview 会 spawn 子进程，按端口反查真实监听者）。

param(
    [string]$Id = "",
    [switch]$All
)

$ErrorActionPreference = "Stop"
$libDir = Join-Path $PSScriptRoot "lib"
. (Join-Path $libDir "state.ps1")

$items = @(Get-Instances)
if ($items.Count -eq 0) { Write-Host "无登记实例"; exit 0 }

if (-not $All -and -not $Id) {
    Write-Host "需要 -Id <实例ID> 或 -All"
    Write-Host ""
    Write-Host "已登记实例："
    $items | ForEach-Object {
        $p = @(ConvertTo-IntList $_.port) | Select-Object -First 1
        $q = @(ConvertTo-IntList $_.pid) | Select-Object -First 1
        "  {0} | {1} | 后端 {2} | PID {3}" -f $_.id, $_.mode, $p, $q
    }
    exit 2
}

$targets = if ($All) { $items } else { $items | Where-Object { $_.id -eq $Id } }
if (-not $targets) { Write-Host "未找到实例：$Id"; exit 2 }

# 停一个「端口 + 登记 PID」对：先按端口反查真实监听者（vite wrapper 会 spawn 子进程）
function Stop-PortOwner {
    param([int]$Port, [int]$RegisteredPid, [string]$Label)

    if (-not $Port) { return }

    $owner = 0
    try {
        $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
        if ($conn -and $conn.OwningProcess) { $owner = [int]$conn.OwningProcess }
    } catch { }

    $pids = @($owner, $RegisteredPid) | Where-Object { $_ -and $_ -gt 0 } | Select-Object -Unique
    $killed = $false
    foreach ($p in $pids) {
        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
        Write-Host "  已停止 $Label pid=$p（端口 $Port）" -ForegroundColor Green
        $killed = $true
    }
    if (-not $killed) { Write-Host "  跳过 $Label（端口 $Port 无监听 / PID 已退出）" -ForegroundColor Yellow }
}

foreach ($t in $targets) {
    $wp = @(ConvertTo-IntList $t.webPort) | Select-Object -First 1
    $fp = @(ConvertTo-IntList $t.frontendPid) | Select-Object -First 1
    $bp = @(ConvertTo-IntList $t.port) | Select-Object -First 1
    $rp = @(ConvertTo-IntList $t.pid) | Select-Object -First 1
    Stop-PortOwner -Port $wp -RegisteredPid $fp -Label "前端"
    # 复用后端（role=Reused-Backend）不属于本脚本创建 → 只停前端，绝不杀后端
    # （否则 stop 会杀掉用户正在使用的 opencode service，并中断正在运行的会话）
    if ($t.role -eq "Reused-Backend") {
        Write-Host "  跳过后端（复用既有服务，pid=$rp）" -ForegroundColor Yellow
    } else {
        Stop-PortOwner -Port $bp -RegisteredPid $rp -Label "后端"
    }
    $brp = @(ConvertTo-IntList $t.bridgePid) | Select-Object -First 1
    if ($brp -and $brp -gt 0) {
        $brProc = Get-Process -Id $brp -ErrorAction SilentlyContinue
        if ($brProc) {
            & taskkill /PID $brp /T /F 2>$null | Out-Null
            Write-Host "  已停止 Bridge pid=$brp" -ForegroundColor Green
        } else {
            Write-Host "  跳过 Bridge（pid=$brp 已退出）" -ForegroundColor Yellow
        }
    }
    Remove-Instance -Id $t.id
    Write-Host "  已从 instances.json 移除 $($t.id)" -ForegroundColor Gray
}
