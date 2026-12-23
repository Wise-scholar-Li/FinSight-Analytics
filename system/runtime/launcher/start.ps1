# launcher/start.ps1 — 后台启动 opencode serve（随机高位端口 · 多实例安全）
# 版本：V1.7（2026-11-09 · 92：空 instances.json 崩溃修复（state.ps1 源头归一 + start 防御）；
#       复用后端改用 opencode service get password（消除 /api 401 → 连接屏）；stop.ps1 复用后端不误杀。
#       OPENCODE_APP_DIST 经实测在 v2.2.6 不生效（serve bundle hash ≠ dist）已弃用；vite preview 端口即唯一入口。
#       V1.6 单入口提示 · V1.5 webui 复用后端仍起前端 · V1.4 单例探测）
# 用法：
#   powershell -ExecutionPolicy Bypass -File start.ps1                          # 默认 builtin（内嵌 UI）
#   ... start.ps1 -Ui webui                                                     # 官方 OpenCode WebUI（默认随包归档 webui-app.bin + FinSight 面板 + Bridge）
#   ... start.ps1 -Ui webui -Source                                             # 官方 WebUI 源码开发模式（opencode-webui-source + vite preview + /api 代理）
#   ... start.ps1 -Ui webui -Source -WebUiRoot "E:\...\opencode-webui-source"
#   ... start.ps1 -CorsOrigin "http://localhost:3000"                           # 直连场景才需要（代理模式不需要）
#   ... start.ps1 -NoBrowser  /  -Status  /  -ProbeOnly
# 说明：两种 UI 形态
#   builtin = opencode serve 自带内嵌 WebUI（同源，零 CORS，零构建）
#   webui   = 独立 WebUI：默认优先随包生产归档（webui-app.bin + webui/ 面板 + server.mjs + /api 同源代理 + Basic 注入）；
#             加 -Source 时改为源码开发模式（opencode-webui-source/packages/app/dist 由 vite preview 提供，代理配置在 release/deploy/webui/preview.config.mjs）

param(
    [string]$ProjectDir = "",
    [ValidateSet("builtin", "webui")]
    [string]$Ui = "builtin",
    [int]$PortMin = 49152,
    [int]$PortMax = 65535,
    [int]$WebUiPortMin = 45000,
    [int]$WebUiPortMax = 49000,
    [string]$WebUiRoot = "",
    [switch]$Source,
    [string[]]$CorsOrigin = @(),
    [switch]$NoBrowser,
    [switch]$Status,
    [switch]$ProbeOnly,
    [switch]$SelfTest
)

$ErrorActionPreference = "Stop"
# 层级约定（V3 C2）：脚本位于 <project>\system\runtime\launcher\ 下
#   $scriptDir  = <project>\system\runtime\launcher  （本脚本 / lib / state 所在）
#   $projectRoot = <project>                         （上溯 3 级，运行根）
$scriptDir = $PSScriptRoot
$projectRoot = Split-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -Parent
$libDir = Join-Path $scriptDir "lib"

. (Join-Path $libDir "ports.ps1")
. (Join-Path $libDir "state.ps1")

# FIN-V1-P2：OpenCode v2 CLI 解析（独立 WebUI 2.x 使用 v2 API：/api/info + serve/service 子命令）
# 不再只信 PATH 第一个 opencode —— 损坏的 npm shim 或旧 winget 1.x 会导致脚本崩溃或 UI 连不上。
function Get-OpencodeCandidates {
    $list = @()
    if ($env:FINSIGHT_OPENCODE_BIN) { $list += $env:FINSIGHT_OPENCODE_BIN }
    if ($env:APPDATA) {
        $npmDir = Join-Path $env:APPDATA "npm\node_modules\@opencode\cli"
        $list += (Join-Path $npmDir "node_modules\@opencode\cli-windows-x64\bin\opencode.exe")
        $list += (Join-Path $npmDir "node_modules\@opencode\cli-windows-x64-baseline\bin\opencode.exe")
        $list += (Join-Path $npmDir "bin\opencode.exe")
    }
    foreach ($c in @(Get-Command opencode -All -ErrorAction SilentlyContinue)) {
        if ($c.Source -and $c.Source -match '\.exe$') { $list += $c.Source }
    }
    return @($list | Where-Object { $_ } | Select-Object -Unique)
}

function Test-OpencodeV2([string]$Path) {
    if (-not $Path -or $Path -notmatch '\.exe$' -or -not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $ver = (& $Path --version 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { return $null }
        if ($ver -match 'v?(\d+)\.' -and [int]$Matches[1] -ge 2) { return $ver }
    } catch { }
    return $null
}

function Resolve-OpencodeV2 {
    foreach ($c in @(Get-OpencodeCandidates)) {
        $v = Test-OpencodeV2 $c
        if ($v) { return [pscustomobject]@{ Exe = $c; Version = $v } }
    }
    return $null
}

# v2 API 闸门：/api/info 必须是 JSON 且带 version（旧 1.x/SPA 回退 HTML 200 不算通过）
function Test-V2Info([string]$BaseUrl, [string]$AuthHeader = "") {
    try {
        $h = @{}
        if ($AuthHeader) { $h["authorization"] = $AuthHeader }
        $r = Invoke-WebRequest -Uri ($BaseUrl.TrimEnd('/') + "/api/info") -Headers $h -TimeoutSec 4 -UseBasicParsing
        if ($r.StatusCode -ne 200) { return $false }
        if ([string]$r.Headers["Content-Type"] -notmatch 'application/json') { return $false }
        $j = $r.Content | ConvertFrom-Json
        return [bool]($j -and $j.version)
    } catch { return $false }
}

function Step($n, $m) { Write-Host "[$n] $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "    OK  $m" -ForegroundColor Green }
function Warn2($m) { Write-Host "    !!  $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "    XX  $m" -ForegroundColor Red; exit 1 }

# ---------- 0. 自检（-SelfTest · 零副作用） ----------
if ($SelfTest) {
    Step "0/6" "自检（不启动进程、不写状态）"
    $fails = 0
    function Chk($name, $ok, $detail) {
        if ($ok) { Ok ("{0} ｜ {1}" -f $name, $detail) } else { Warn2 ("{0} ｜ {1}" -f $name, $detail); $script:fails += 1 }
    }
    Chk "PowerShell" ($PSVersionTable.PSVersion.Major -ge 5) ("v" + $PSVersionTable.PSVersion.ToString())
    Chk "scriptDir" (Test-Path $scriptDir) $scriptDir
    Chk "projectRoot" (Test-Path $projectRoot) $projectRoot
    Chk "stateDir" (Test-Path (Get-StateDir)) (Get-StateDir)
    Chk "stateFile" $true (Get-StateFile)
    # 孤儿检测（92 文件要求）：PID 或端口任一已登记 → 不算孤儿（实例由 shell+child 两级进程组成）
    $regInst = @(Get-Instances)
    $regPids2 = @(ConvertTo-IntList ($regInst | ForEach-Object { $_.pid }))
    $regPorts2 = @(ConvertTo-IntList ($regInst | ForEach-Object { $_.port }))
    $orphanCount = 0
    Get-Process -Name "opencode" -ErrorAction SilentlyContinue | ForEach-Object {
        $procId = $_.Id
        try {
            $conns = Get-NetTCPConnection -State Listen -OwningProcess $procId -ErrorAction Stop
            foreach ($c in $conns) {
                if ($c.LocalPort -ge 49152 -and $c.LocalPort -le 65535 `
                    -and $regPids2 -notcontains $procId -and $regPorts2 -notcontains $c.LocalPort) {
                    $script:orphanCount += 1
                }
            }
        } catch { }
    }
    Chk "孤儿进程" ($orphanCount -eq 0) ("$orphanCount 个（高位端口段内未登记）")
    $ocInfo = Resolve-OpencodeV2
    Chk "opencode (v2 CLI)" ($null -ne $ocInfo) ($(if ($ocInfo) { "$($ocInfo.Exe) ($($ocInfo.Version))" } else { "未找到可用 OpenCode v2 CLI（webui 需要 v2 API；请修复 npm 全局安装或设 FINSIGHT_OPENCODE_BIN）" }))
    $p1 = Get-RandomHighPort -Min $PortMin -Max $PortMax -ExcludePorts @()
    Chk "随机端口(后端段)" ($p1 -ge $PortMin -and $p1 -le $PortMax) "$p1"
    if ($Ui -eq "webui") {
        $selfServer = Join-Path $projectRoot "release\deploy\webui\server.mjs"
        $selfPanel = Join-Path $projectRoot "webui\index.html"
        $selfArchive = Join-Path $projectRoot "release\deploy\webui\webui-app.bin"
        $selfNode = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
        $usePackagedSelf = (-not $Source) -and (Test-Path -LiteralPath $selfServer) -and (Test-Path -LiteralPath $selfPanel) -and (Test-Path -LiteralPath $selfArchive) -and $selfNode
        if ($usePackagedSelf) {
            Chk "webui server (packaged)" (Test-Path -LiteralPath $selfServer) "release\deploy\webui\server.mjs"
            Chk "webui panel (packaged)" (Test-Path -LiteralPath $selfPanel) "webui\index.html"
            Chk "webui archive (production build)" (Test-Path -LiteralPath $selfArchive) "release\deploy\webui\webui-app.bin"
            Chk "node" ($null -ne $selfNode) $selfNode
        } else {
            $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
            $bunPath = if ($bunCmd) { $bunCmd.Source } else { Join-Path $env:USERPROFILE ".bun\bin\bun.exe" }
            Chk "bun" (Test-Path $bunPath) $bunPath
            $root = if ($WebUiRoot) { $WebUiRoot } else { Join-Path $projectRoot "opencode-webui-source" }
            Chk "WebUI source" (Test-Path (Join-Path $root "packages\app\package.json")) $root
            Chk "WebUI dist" (Test-Path (Join-Path $root "packages\app\dist\index.html")) $root
            $viteOk = (Test-Path (Join-Path $root "node_modules\vite")) -or (Test-Path (Join-Path $root "packages\app\node_modules\vite"))
            Chk "vite" $viteOk $root
            Chk "preview.config.mjs" (Test-Path (Join-Path $projectRoot "release\deploy\webui\preview.config.mjs")) "release\deploy\webui\preview.config.mjs"
        }
        $p2 = Get-RandomHighPort -Min $WebUiPortMin -Max $WebUiPortMax -ExcludePorts @($p1)
        Chk "随机端口(UI 段)" ($p2 -ge $WebUiPortMin -and $p2 -le $WebUiPortMax) "$p2"
    }
    Write-Host ""
    if ($fails -eq 0) { Write-Host "SELFTEST: PASS（0 失败）" -ForegroundColor Green; exit 0 }
    Write-Host "SELFTEST: FAIL（$fails 项失败）" -ForegroundColor Red; exit 1
}

# ---------- -Status ----------
if ($Status) {
    $items = Get-Instances
    if (-not $items -or $items.Count -eq 0) { Write-Host "无运行实例（state/instances.json 为空）"; exit 0 }
    Write-Host "已登记实例：" -ForegroundColor Cyan
    $items | ForEach-Object {
        $alive = (Get-Process -Id $_.pid -ErrorAction SilentlyContinue) -ne $null
        $label = if ($alive) { '运行中' } else { '已退出' }
        $web = if ($_.webPort) { "｜UI $($_.webPort)" } else { "" }
        "  {0} | {1} | 后端 {2}{3} | PID {4} | {5}" -f $_.id, $_.mode, $_.port, $web, $_.pid, $label
    }
    exit 0
}

# ---------- 0a. 复用已有健康 FinSight WebUI（避免每次启动重复拉起 opencode 服务/前端） ----------
if ($Ui -eq "webui") {
    $projDir = if ($ProjectDir) { $ProjectDir } else { $projectRoot }
    $projFull = [System.IO.Path]::GetFullPath($projDir).TrimEnd('\')
    $healthy = $null
    foreach ($t in @(Get-Instances)) {
        if (-not $t -or $t.mode -ne "webui" -or -not $t.webPort) { continue }
        $tp = if ($t.projectDir) { [System.IO.Path]::GetFullPath([string]$t.projectDir).TrimEnd('\') } else { $projFull }
        if ($tp -ine $projFull) { continue }
        $wp = @(ConvertTo-IntList $t.webPort) | Select-Object -First 1
        if (-not $wp) { continue }
        $ok = $false
        if (Test-V2Info "http://localhost:$wp" "") {
            try {
                $lr = Invoke-WebRequest -Uri "http://localhost:$wp/api/location" -TimeoutSec 4 -UseBasicParsing
                $lj = $lr.Content | ConvertFrom-Json
                if ($lj.directory -and ([System.IO.Path]::GetFullPath([string]$lj.directory).TrimEnd('\') -ieq $projFull)) { $ok = $true }
            } catch { }
        }
        if ($ok -and -not $healthy) { $healthy = $t; continue }
        # 失效/冗余的本项目实例：停掉前端与（本项目自启的）后端，避免 opencode 服务累积
        $fp = @(ConvertTo-IntList $t.frontendPid) | Select-Object -First 1
        try { $c = Get-NetTCPConnection -State Listen -LocalPort $wp -ErrorAction Stop | Select-Object -First 1; if ($c) { Stop-Process -Id ([int]$c.OwningProcess) -Force -ErrorAction SilentlyContinue } } catch { }
        if ($fp) { Stop-Process -Id $fp -Force -ErrorAction SilentlyContinue }
        if ($t.role -ne "Reused-Backend") {
            $bp = @(ConvertTo-IntList $t.port) | Select-Object -First 1
            $rp = @(ConvertTo-IntList $t.pid) | Select-Object -First 1
            if ($bp -and $rp) {
                try {
                    $cb = Get-NetTCPConnection -State Listen -LocalPort $bp -ErrorAction Stop | Select-Object -First 1
                    if ($cb -and [int]$cb.OwningProcess -eq $rp) { Stop-Process -Id $rp -Force -ErrorAction SilentlyContinue }
                } catch { }
                Stop-Process -Id $rp -Force -ErrorAction SilentlyContinue
            }
        }
        Remove-Instance -Id $t.id
        Warn2 "已清理本项目失效/冗余实例 $($t.id)（释放前端/后端进程）"
    }
    if ($healthy) {
        $url = "http://localhost:$($healthy.webPort)"
        if (-not $NoBrowser) { Start-Process $url }
        Write-Host ""
        Write-Host "==================================================" -ForegroundColor Green
        Write-Host "  FinSight WebUI 已运行（复用既有实例，未启动新的 opencode 服务）" -ForegroundColor Green
        Write-Host "  打开: $url" -ForegroundColor Gray
        Write-Host "  实例: $($healthy.id) ｜ 停止: powershell -File `"$PSScriptRoot\stop.ps1`" -Id $($healthy.id)" -ForegroundColor Gray
        Write-Host "==================================================" -ForegroundColor Green
        exit 0
    }
}

# ---------- 0b. 孤儿清理（92 文件要求：自动清理不在 instances.json 登记中的高位端口 opencode 进程） ----------
Step "0b/6" "清理历史孤儿进程"
$registered = @(Get-Instances)
# 统一压平（防「数组套数组」pid/port → [int] 强转异常）；null / 空串自动丢弃
$regPids = @(ConvertTo-IntList ($registered | ForEach-Object { $_.pid }))
$regPorts = @(ConvertTo-IntList ($registered | ForEach-Object { $_.port }))

# 查找所有 opencode 进程监听的高位端口（49152–65535，即我们的后端段）
$orphans = @()
Get-Process -Name "opencode" -ErrorAction SilentlyContinue | ForEach-Object {
    $proc = $_
    try {
        $conns = Get-NetTCPConnection -State Listen -OwningProcess $proc.Id -ErrorAction Stop
        foreach ($c in $conns) {
            # 安全边界：只动高位端口段（49152–65535），绝对不动 28894 等服务端口
            # 双重保护（2026-11-07 第 2 轮修复）：① PID 已登记 ② 端口已登记 → 一律不算孤儿
            #   （实例常由 shell/child 两级进程组成，登记的 PID 往往不是监听者 → 只看 PID 会误杀活实例）
            if ($c.LocalPort -ge 49152 -and $c.LocalPort -le 65535 `
                -and $regPids -notcontains $proc.Id -and $regPorts -notcontains $c.LocalPort) {
                $orphans += [pscustomobject]@{ PID = $proc.Id; Port = $c.LocalPort }
            }
        }
    } catch { }
}

if ($orphans.Count -gt 0) {
    Write-Host "  [Cleanup] 发现 $($orphans.Count) 个历史孤儿进程，正在清理..." -ForegroundColor Yellow
    foreach ($o in $orphans) {
        try {
            Stop-Process -Id $o.PID -Force -ErrorAction Stop
            Warn2 "已停止孤儿 PID=$($o.PID) 端口=$($o.Port)"
        } catch {
            Warn2 "无法停止 PID=$($o.PID)（$($_.Exception.Message)）"
        }
    }
    Write-Host "  [Cleanup] 清理完毕" -ForegroundColor Green
} else {
    Ok "无孤儿进程"
}

# 清理已死登记（instances.json 中 PID 已不存在的条目）
# 防御（92 实测）：空数组 / null 项 / 缺 pid 的条目 → 视为死登记，直接丢弃（不再对 null 调 Get-Process）
$deadCount = 0
$alive = @($registered | Where-Object {
    if ($null -eq $_ -or -not $_.pid) { $script:deadCount++; return $false }
    $p = Get-Process -Id $_.pid -ErrorAction SilentlyContinue
    if (-not $p) { $script:deadCount++; $false } else { $true }
})
if ($deadCount -gt 0) {
    Save-Instances -Items $alive
    Warn2 "已清理 $deadCount 条已死登记"
}

# ---------- 1. 探测 ----------
Step "1/6" "探测 opencode / 项目 / UI 依赖（模式 = $Ui）"

$ocInfo = Resolve-OpencodeV2
if (-not $ocInfo) {
    $seen = @(Get-OpencodeCandidates) -join "；"
    Die "未找到可用的 OpenCode v2 CLI（webui 需要 v2 API /api/info）。请修复 npm 全局 @opencode/cli（bin/opencode.exe 不能是 postinstall 占位脚本）、安装 v2 CLI，或设置 FINSIGHT_OPENCODE_BIN。已检查：$seen"
}
$ocExe = $ocInfo.Exe
$ocVer = $ocInfo.Version
$ocRunFile = $ocExe
$ocRunPrefix = @()
Ok "opencode: $ocExe ($ocVer) ｜ 启动入口: $ocRunFile"

if (-not $ProjectDir) { $ProjectDir = $projectRoot }
if (-not (Test-Path $ProjectDir)) { Die "项目目录不存在：$ProjectDir" }
Ok "ProjectDir = $ProjectDir"

# 治理隔离（01-kernel/tool-adapter.md §12）· 方案 B（2026-11-07）：
# 项目有 opencode.json（引用 AI-OS 规则/插件），需要项目配置生效 → 不设 DISABLE
# 但项目内 .opencode/ 目录仍禁（脚本/状态/插件走 AI-OS 根）
if (Test-Path (Join-Path $ProjectDir ".opencode")) {
    Ok "检测到项目内 .opencode（FinSight 自有 skills/lib/plugins，保留）"
}
# OPENCODE_DISABLE_PROJECT_CONFIG 不设 —— 让 FinSight 的 opencode.json 生效

$bunExe = ""
$nodeExe = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
# 系统骨干巡检（P0：非阻断告警；用户数据/记忆库未初始化时跳过）
if ($nodeExe) {
    $backboneScript = Join-Path $ProjectDir "driver\maintenance\backbone.mjs"
    $memoryDbFile = Join-Path $ProjectDir "system\memory\store\memory.db"
    if ((Test-Path -LiteralPath $backboneScript) -and (Test-Path -LiteralPath $memoryDbFile)) {
        try {
            $bbRaw = (& $nodeExe $backboneScript check --json 2>$null | Out-String)
            $bb = $bbRaw | ConvertFrom-Json
            if ($bb -and $bb.ok -eq $true) {
                Ok ("骨干一致性检查通过（{0} 项）" -f @($bb.checks).Count)
            } else {
                Warn2 "骨干一致性检查未通过（不阻断启动；运行 node driver/maintenance/backbone.mjs sync 修复）"
            }
        } catch {
            Warn2 "骨干一致性检查执行失败（不阻断启动）"
        }
    }
}
$pkgWebUiServer = Join-Path $ProjectDir "release\deploy\webui\server.mjs"
$pkgWebUiPanel = Join-Path $ProjectDir "webui\index.html"
$pkgWebUiArchive = Join-Path $ProjectDir "release\deploy\webui\webui-app.bin"
$packagedWebUi = $false
if ($Ui -eq "webui") {
    if ((-not $Source) -and (Test-Path -LiteralPath $pkgWebUiServer) -and (Test-Path -LiteralPath $pkgWebUiPanel) -and (Test-Path -LiteralPath $pkgWebUiArchive) -and $nodeExe) {
        $packagedWebUi = $true
        Ok "WebUI 随包模式：官方 OpenCode WebUI 生产归档 + FinSight 面板 + Node 同源宿主（无需 bun/opencode-webui-source）"
        Ok "panel: $pkgWebUiPanel"
        Ok "archive: $pkgWebUiArchive"
    } else {
        $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
        $bunExe = if ($bunCmd) { $bunCmd.Source } else { Join-Path $env:USERPROFILE ".bun\bin\bun.exe" }
        if (-not (Test-Path $bunExe)) { Die "未找到 bun.exe（源码 WebUI 预览需要 Bun 1.4.4）" }
        Ok "bun: $bunExe"

        if (-not $WebUiRoot) { $WebUiRoot = Join-Path $ProjectDir "opencode-webui-source" }
        if (-not (Test-Path (Join-Path $WebUiRoot "packages\app\package.json"))) { Die "缺少 opencode-webui-source 源码：$WebUiRoot" }
        $hasVite = (Test-Path (Join-Path $WebUiRoot "node_modules\vite")) -or (Test-Path (Join-Path $WebUiRoot "packages\app\node_modules\vite"))
        if (-not $hasVite) { Die "缺少 vite 依赖（先 cd $WebUiRoot 并 bun install --frozen-lockfile）" }
        $distIndex = Join-Path $WebUiRoot "packages\app\dist\index.html"
        if (-not (Test-Path $distIndex)) {
            Warn2 "WebUI dist 不存在 → 构建 packages/app（首次约 30-60s）"
            Push-Location (Join-Path $WebUiRoot "packages\app")
            & $bunExe run build
            $buildExit = $LASTEXITCODE
            Pop-Location
            if ($buildExit -ne 0 -or -not (Test-Path $distIndex)) { Die "WebUI 源码构建失败（bun run build），请查看上方输出" }
        }
        if (-not (Test-Path (Join-Path $ProjectDir "release\deploy\webui\preview.config.mjs"))) { Die "缺少同源代理配置：release\deploy\webui\preview.config.mjs" }
        Ok "WebUI 源码开发模式：$WebUiRoot（vite preview + /api 代理，官方 OpenCode WebUI；不包含生产归档与 Bridge 自动启动）"
        Ok "WebUI dist: $distIndex"
    }
}

# ---------- 1b. 单例探测（99 文件：opencode service status → 健康则复用，跳过启动） ----------
Step "1b/6" "单例探测（opencode service status）"
$existingService = $null
try {
    $svcOut = & $ocExe service status 2>&1
    if ($LASTEXITCODE -eq 0 -and $svcOut -match "http://127\.0\.0\.1:(\d+)") {
        $svcPort = [int]$Matches[1]
        # 验证端口真的活着（防止 stale 注册）
        $svcAlive = $false
        try {
            $r = Invoke-WebRequest -Uri "http://127.0.0.1:$svcPort/" -TimeoutSec 3 -UseBasicParsing
            if ($r.StatusCode -eq 200) { $svcAlive = $true }
        } catch { }
        if ($svcAlive) {
            $existingService = [pscustomobject]@{ Port = $svcPort; Url = "http://127.0.0.1:$svcPort" }
            Ok "已有 opencode 服务运行于 $svcPort → 复用（跳过启动）"
        } else {
            Warn2 "service status 返回端口 $svcPort 但端口无响应 → 走新启动流程"
        }
    } else {
        Ok "无已注册服务 → 走新启动流程"
    }
} catch {
    Ok "service status 不可用 → 走新启动流程"
}

if ($existingService) {
    if ($Ui -eq "builtin") {
        # builtin：serve 自带 UI = 服务本身 → 直接打开即可（V1.4 行为）
        $reuseUrl = $existingService.Url
        if (-not $NoBrowser) { Start-Process $reuseUrl }
        Write-Host ""
        Write-Host "==================================================" -ForegroundColor Green
        Write-Host "  opencode 已运行（复用现有服务）" -ForegroundColor Green
        Write-Host "  打开: $reuseUrl" -ForegroundColor Gray
        Write-Host "  （无需重新启动，如需重启请先 stop.ps1）" -ForegroundColor Yellow
        Write-Host "==================================================" -ForegroundColor Green
        exit 0
    }
    # webui（V1.5 修复）：复用后端，但【仍启动独立前端】——
    # V1.4 在 webui 模式也直接 exit，导致 vite preview 永不启动、用户始终看到内置 UI（28894），
    # FinSight 定制（面板/设置页）全部不可见。
    $port = $existingService.Port
    $script:reuseBackend = $true
    # 反查后端真实监听 PID（登记 / ProbeOnly 回收用）
    $script:reusedPid = 0
    try {
        $c = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop | Select-Object -First 1
        if ($c -and $c.OwningProcess) { $script:reusedPid = [int]$c.OwningProcess }
    } catch { }
    # 复用服务的真实密码（V1.7）：前端代理注入 Basic 必须用它，否则 /api 401 → UI 弹「URL+密码」连接屏
    $script:reusedPassword = ""
    try {
        $svcPw = (& $ocExe service get password 2>$null | Out-String).Trim()
        if ($svcPw) { $script:reusedPassword = $svcPw }
    } catch { }
    if ($script:reusedPassword) {
        $reuseAuth = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$($script:reusedPassword)"))
        if (-not (Test-V2Info "http://127.0.0.1:$port" $reuseAuth)) {
            Die "已有 opencode 服务（端口 $port）不是可用的 v2 API（/api/info 非 JSON/401）。请先停止旧服务（如旧版 opencode 1.x）后重试。"
        }
        # 单 opencode 服务：复用全局 opencode service 时其默认目录可能是用户主目录；
        # 前端桥接 server.mjs 会默认补 location[directory]=项目目录，因此不再为此另起第二个 opencode 后端。
        # 这里仅验证该服务支持按目录定位到当前项目（v2 API 能力闸门）。
        $locOk = $false
        try {
            $dirParam = ([string]$ProjectDir).Replace('\', '/')
            $locUrl = "http://127.0.0.1:$port/api/location?location[directory]=" + [uri]::EscapeDataString($dirParam)
            $lr = Invoke-WebRequest -Uri $locUrl -Headers @{ authorization = $reuseAuth } -TimeoutSec 4 -UseBasicParsing
            $lj = $lr.Content | ConvertFrom-Json
            if ($lj.directory -and ([System.IO.Path]::GetFullPath([string]$lj.directory).TrimEnd('\') -ieq [System.IO.Path]::GetFullPath($ProjectDir).TrimEnd('\'))) { $locOk = $true }
        } catch { }
        if ($locOk) {
            Warn2 "webui 模式：复用唯一 opencode 服务 http://127.0.0.1:$port（不重启 serve；桥接按项目目录绑定）"
        } else {
            Warn2 "已有 opencode 服务不支持项目目录定位 → 不复用，改为启动本项目独立后端"
            $script:reuseBackend = $false
            $script:reusedPassword = ""
        }
    } else {
        # 读不到复用服务密码时不能生成新随机密码（否则代理 /api 401 → WebUI 连接屏）
        Warn2 "webui 模式：未读到复用服务密码 → 不复用，改为启动本项目独立后端"
        $script:reuseBackend = $false
        $script:reusedPassword = ""
    }
}

# ---------- 2. 选端口 ----------
Step "2/6" "选取随机高位端口（后端 $PortMin–$PortMax）"

if ($script:reuseBackend) {
    Ok "后端端口(复用): $port"
} else {
    $existing = @(Get-Instances) | ForEach-Object { $_.port }
    $used = @($existing | Where-Object { $_ })
    $port = Get-RandomHighPort -Min $PortMin -Max $PortMax -ExcludePorts $used
    Ok "后端端口: $port"
}

$webPort = 0
if ($Ui -eq "webui") {
    $webPort = Get-RandomHighPort -Min $WebUiPortMin -Max $WebUiPortMax -ExcludePorts (@($used) + @($port))
    Ok "UI 端口: $webPort"
}

$instanceId = New-InstanceId
Ok "instanceId = $instanceId"

$stateDir = Get-StateDir   # 单一真源 = lib/state.ps1（与 stop.ps1 / -Status 同源，防双账本）
$logDir = Join-Path $stateDir "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force $logDir | Out-Null }

# ---------- 3. 凭据 ----------
Step "3/6" "准备认证"

$password = ""
if ($Ui -eq "webui") {
    if ($script:reuseBackend -and $script:reusedPassword) {
        # 复用后端：密码必须是服务现有密码（新随机串会导致代理 /api 401 → 连接屏）
        $password = $script:reusedPassword
        Ok "使用复用服务的密码（opencode service get password · 不落盘）"
    } else {
        # 代理需要注入 Basic → 必须由脚本掌握密码
        $bytes = New-Object byte[] 32
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $password = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').Replace('=', '')
        $env:OPENCODE_PASSWORD = $password
        Ok "已生成实例密码（$($password.Length) 字符 · 仅本次进程 · 不落盘）"
    }
} else {
    Ok "内嵌 UI 模式：密码由 serve 自行生成（见日志/横幅）"
}

# HTTP 就绪探测（builtin/webui · 新启动/复用 后端 共用）
function Test-Http([string]$Url, [string]$Auth, [int]$Seconds = 60) {
    for ($i = 0; $i -lt $Seconds; $i++) {
        Start-Sleep -Milliseconds 1000
        try {
            $h = @{}
            if ($Auth) { $h["authorization"] = $Auth }
            $r = Invoke-WebRequest -Uri $Url -Headers $h -TimeoutSec 3 -UseBasicParsing
            if ($r.StatusCode -eq 200) { return $true }
        } catch { }
    }
    return $false
}

# ---------- 4. 启动后端 ----------
Step "4/6" "启动 opencode serve（后台 · cwd = 项目目录）"

if ($script:reuseBackend) {
    # 复用已有服务：不启动新 serve，用哑对象兼容后续 $be.Id 引用（登记 / 清理）
    $be = [pscustomobject]@{ Id = $script:reusedPid }
    $bePid = $script:reusedPid
    Ok "后端已运行（复用 http://127.0.0.1:$port ｜ PID $bePid），跳过启动"
} else {
$serveArgs = @("serve", "--port", "$port", "--hostname", "127.0.0.1")
foreach ($o in $CorsOrigin) { if ($o) { $serveArgs += @("--cors", $o) } }
if ($CorsOrigin.Count -gt 0) { Ok "CORS 允许源: $($CorsOrigin -join ', ')" } else { Ok "CORS: 未开启（同源/代理模式不需要）" }

$logFile = Join-Path $logDir "$instanceId-backend.log"
$errFile = Join-Path $logDir "$instanceId-backend.err"

# 启动方式（V1.2 设计要点）：
#   .cmd/.bat shim 会 spawn node 子进程并继承句柄 → 用 PS 的 -RedirectStandardOutput 会让父进程等待管道关闭（挂死）；
#   故对 shim 走 `cmd /c "... > log 2> err"`（重定向在子壳内完成，父进程立即返回）。
if ($ocRunFile -like "*.cmd" -or $ocRunFile -like "*.bat") {
    $cmdLine = '""{0}" {1} > "{2}" 2> "{3}""' -f $ocRunFile, (($ocRunPrefix + $serveArgs) -join " "), $logFile, $errFile
    $be = Start-Process -FilePath $env:ComSpec -ArgumentList @("/c", $cmdLine) -WorkingDirectory $ProjectDir `
        -WindowStyle Hidden -PassThru
} else {
    $be = Start-Process -FilePath $ocRunFile -ArgumentList ($ocRunPrefix + $serveArgs) -WorkingDirectory $ProjectDir `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $logFile -RedirectStandardError $errFile
}
Ok "后端 PID=$($be.Id)（shell）日志=$logFile"

if (-not (Test-Http "http://127.0.0.1:$port/" "" 60)) {
    try { Stop-Process -Id $bePid -Force -ErrorAction SilentlyContinue } catch { }
    $tail = if (Test-Path $errFile) { Get-Content $errFile -Tail 10 -ErrorAction SilentlyContinue } else { "（无）" }
    Die "后端 60s 未就绪（端口 $port）。错误日志末 10 行：`n$tail"
}
Ok "后端就绪 http://127.0.0.1:$port"

# 真实监听者 PID（shim 场景下 $be.Id 只是 shell）→ 按端口反查，后续 stop/登记都用它
$bePid = $be.Id
try {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop | Select-Object -First 1
    if ($conn -and $conn.OwningProcess) { $bePid = [int]$conn.OwningProcess }
} catch { }
if ($bePid -ne $be.Id) { Ok "后端监听者 PID=$bePid（shell=$($be.Id)）" }
} # else（新启动后端）闭合 —— API 闸门 / ProbeOnly / 前端启动对复用模式同样生效

# API 健康闸门：证明"能连上 v2 API"，不只是页面 200（旧版/SPA 回退 HTML 200 不算通过）
$authHeader = if ($password) { "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$password")) } else { "" }
$apiOk = (Test-V2Info "http://127.0.0.1:$port" $authHeader) -or (Test-V2Info "http://127.0.0.1:$port" "")
if (-not $apiOk -and $logFile -and (Test-Path -LiteralPath $logFile)) {
    try {
        $pwLine = @(Get-Content -LiteralPath $logFile -Encoding UTF8 -ErrorAction SilentlyContinue | Where-Object { $_ -match 'server password\s+(\S+)' } | Select-Object -Last 1)
        if ($pwLine -and ($pwLine -match 'server password\s+(\S+)')) {
            $servePw = $Matches[1]
            $serveAuth = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$servePw"))
            if (Test-V2Info "http://127.0.0.1:$port" $serveAuth) { $apiOk = $true }
        }
    } catch { }
}
if ($apiOk) { Ok "API 闸门通过：GET /api/info → 200 JSON (v2)" }
else {
    $api401 = $false
    try {
        $probe = Invoke-WebRequest -Uri ("http://127.0.0.1:$port/api/info") -TimeoutSec 4 -UseBasicParsing -ErrorAction Stop
    } catch {
        try { if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $api401 = $true } } catch { }
    }
    if ($api401) {
        Ok "API 鉴权生效（GET /api/info → 401；未提供密码的探针不视为故障，页面可访问）"
    } else {
        Warn2 "API 闸门未通过（/api/info 非 v2 JSON 或不可达）—— 独立 UI 会显示连不上"
    }
}

if ($ProbeOnly) {
    if ($script:reuseBackend) {
        # 复用模式：服务不属于本脚本 → 绝不杀进程（防误杀用户正在用的 28894 服务）
        Ok "-ProbeOnly：后端为复用服务（PID $bePid），不回收、不退出进程"
        Write-Host "后端地址: http://127.0.0.1:$port（复用，保持运行）"
        exit 0
    }
    Ok "-ProbeOnly：后端已验证，回收进程后退出（不留孤儿）"
    try { Stop-Process -Id $bePid -Force -ErrorAction SilentlyContinue } catch { }
    Write-Host "后端地址: http://127.0.0.1:$port（已停止）"
    if ($password) { Write-Host "密码: $password" }
    exit 0
}

# ---------- 5. 启动独立 UI（仅 webui 模式） ----------
$fe = $null
if ($Ui -eq "webui") {
    $env:FIN_PW = $password
    $env:FIN_API_TARGET = "http://127.0.0.1:$port"
    $env:FIN_WEB_PORT = "$webPort"
    $env:FIN_BRIDGE_URL = "http://127.0.0.1:47107"
    $feLog = Join-Path $logDir "$instanceId-frontend.log"
    $feErr = Join-Path $logDir "$instanceId-frontend.err"
    if ($packagedWebUi) {
        Step "5/6" "启动定制 WebUI（随包面板 + Node 同源代理）"
        $fe = Start-Process -FilePath $nodeExe -ArgumentList @("`"$pkgWebUiServer`"") `
            -WorkingDirectory $ProjectDir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $feLog -RedirectStandardError $feErr
        Ok "前端 PID=$($fe.Id) 日志=$feLog"
    } else {
        Step "5/6" "启动独立 WebUI（vite preview + /api 同源代理 + Basic 注入）"
        $env:FIN_SRC_ROOT = $WebUiRoot
        $previewCfg = Join-Path $ProjectDir "release\deploy\webui\preview.config.mjs"
        if (-not (Test-Path $previewCfg)) { Die "缺少代理配置：$previewCfg（同源 + 认证注入的唯一真源）" }
        $fe = Start-Process -FilePath $bunExe -ArgumentList @("x", "vite", "preview", "--config", $previewCfg) `
            -WorkingDirectory (Join-Path $WebUiRoot "packages\app") -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $feLog -RedirectStandardError $feErr
        Ok "前端 PID=$($fe.Id) 日志=$feLog"
    }

    $fePid = $fe.Id
    if (-not (Test-Http "http://localhost:$webPort/" "" 60)) {
        # 复用模式下 $be.Id 是用户既有服务 → 只回收本次启动的前端（防误杀）
        if ($script:reuseBackend) {
            try { Stop-Process -Id $fe.Id -Force -ErrorAction SilentlyContinue } catch { }
        } else {
            try { Stop-Process -Id @($be.Id, $fe.Id) -Force -ErrorAction SilentlyContinue } catch { }
        }
        $tail = if (Test-Path $feErr) { Get-Content $feErr -Tail 10 -ErrorAction SilentlyContinue } else { "（无）" }
        Die "独立 UI 60s 未就绪（端口 $webPort）。错误日志末 10 行：`n$tail"
    }
    Ok "独立 UI 就绪 http://localhost:$webPort"
    Warn2 "唯一入口 = http://localhost:$webPort（定制 UI + 代理）。不要打开内置 UI 端口（见下方横幅）"

    # 关键闸门：经代理打后端 API —— 这是"UI 真能连上"的唯一证据（同源 + 认证注入）
    $viaProxy = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-V2Info "http://localhost:$webPort" "") { $viaProxy = $true; break }
    }
    if ($viaProxy) {
        Ok "代理链路闸门通过：GET /api/info（经 $webPort）→ 200 JSON (v2)"
    } else {
        Warn2 "代理链路未通过：独立 UI 会报 'isn't responding'（检查 server/preview.config.mjs / FIN_PW / 后端 v2 API）"
    }

    try {
        $conn = Get-NetTCPConnection -State Listen -LocalPort $webPort -ErrorAction Stop | Select-Object -First 1
        if ($conn -and $conn.OwningProcess) { $fePid = [int]$conn.OwningProcess }
    } catch { }
    if ($fePid -ne $fe.Id) { Ok "前端监听者 PID=$fePid（wrapper=$($fe.Id)）" }
} else {
    Step "5/6" "内嵌 UI 模式：跳过独立前端（serve 自带 UI）"
}

# ---------- 6. 登记 + 打开 ----------
Step "6/6" "登记实例"

# ---------- 5.5 FinSight bridge (panel "start analysis" trigger) ----------
# ASCII-only block: avoid encoding drift in this script.
$bridgePort = 47107
$bridgePid = 0
try {
    $bridgeUp = Get-NetTCPConnection -State Listen -LocalPort $bridgePort -ErrorAction Stop | Select-Object -First 1
} catch { $bridgeUp = $null }
if ($bridgeUp) {
    Ok "FinSight bridge already running: http://127.0.0.1:$bridgePort"
} elseif ($packagedWebUi -and $Ui -eq "webui") {
    # 随包 WebUI 模式下由服务端启动 Bridge（服务端显式 FIN_ALLOW_RUN=1；请求参数不能开启）
    $env:FIN_ALLOW_RUN = "1"
    $brLog = Join-Path $logDir "$instanceId-bridge.log"
    $bridgeProc = Start-Process -FilePath $nodeExe -ArgumentList @("`"$(Join-Path $ProjectDir 'driver\interfaces\bridge\bridge-server.mjs')`"", "--port", "$bridgePort") `
        -WorkingDirectory $ProjectDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $brLog -RedirectStandardError "$brLog.err"
    Remove-Item Env:FIN_ALLOW_RUN -ErrorAction SilentlyContinue
    $bridgePid = $bridgeProc.Id
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 250
        try { $br = Invoke-WebRequest -Uri "http://127.0.0.1:$bridgePort/status" -TimeoutSec 2 -UseBasicParsing; if ($br.StatusCode -eq 200) { break } } catch { }
    }
    Ok "FinSight bridge started for packaged WebUI (PID=$bridgePid; FIN_ALLOW_RUN=1 server-side)"
} else {
    # A1 (2026-11-16): manual-only for legacy/builtin modes.
    Warn2 "FinSight bridge NOT auto-started (manual-only). Start manually: node driver\interfaces\bridge\bridge-server.mjs --port $bridgePort"
}

Add-Instance -Item ([pscustomobject]@{
    id         = $instanceId
    mode       = $Ui
    role       = if ($script:reuseBackend) { "Reused-Backend" } else { "Main-Backend" }
    port       = $port
    webPort    = $webPort
    pid        = $be.Id
    frontendPid = if ($fe) { $fe.Id } else { 0 }
    bridgePid  = $bridgePid
    projectDir = $ProjectDir
    startedAt  = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
}) | Out-Null
Ok "已写入 state/instances.json"

$openUrl = if ($Ui -eq "webui") { "http://localhost:$webPort" } else { "http://127.0.0.1:$port" }
# 本地傻瓜登录：给官方 WebUI 带一次性 auth_token（base64(opencode:<密码>)，entry 启动后会自动从 URL 清除）；
# 同时代理层也注入 Basic，所以裸入口/书签仍可直接打开，不出现“连接服务器/输入密码”连接屏。
$launchUrl = $openUrl
if ($Ui -eq "webui" -and $password) {
    $tok = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$password"))
    $launchUrl = "$openUrl/?auth_token=" + [uri]::EscapeDataString($tok)
}
if (-not $NoBrowser) { Start-Process $launchUrl }

Write-Host ""
Write-Host "==================================================" -ForegroundColor Green
Write-Host "  FinSight 已启动：$instanceId（$Ui）" -ForegroundColor Green
Write-Host "  打开: $openUrl（本地直连自动登录；无需输入 URL/密码）" -ForegroundColor Gray
if ($Ui -eq "webui") {
    if ($packagedWebUi) {
        Write-Host "  唯一入口: http://localhost:$webPort（官方 OpenCode WebUI；标题栏「金融分析台」打开 FinSight 面板，或 /finsight/ 直接打开）" -ForegroundColor Gray
    } else {
        Write-Host "  唯一入口: http://localhost:$webPort（FinSight 定制 UI；无需访问内部后端端口）" -ForegroundColor Gray
    }
    Write-Host "  认证: 由代理注入 + 启动时自动登录（密码不打印、不落盘）" -ForegroundColor Yellow
} else {
    Write-Host "  后端: http://127.0.0.1:$port（PID $($be.Id)$(if ($script:reuseBackend) { '，复用既有服务' })）" -ForegroundColor Gray
    Write-Host "  认证: 见日志 $logFile" -ForegroundColor Yellow
}
Write-Host "  停止: powershell -File `"$PSScriptRoot\stop.ps1`" -Id $instanceId" -ForegroundColor Gray
Write-Host "==================================================" -ForegroundColor Green
