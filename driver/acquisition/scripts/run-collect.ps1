<#
.SYNOPSIS
  run-collect.ps1 — 市场数据采集编排（31-finance · 采集全部数据源，无 AI 参与）
.DESCRIPTION
  依次运行 data_fetchers\ 下的 **4 个金融数据采集器**（各自独立成功 / 失败，互不阻塞）：
    fetch-market-breadth.ps1（涨跌家数 / 涨停跌停 / 炸板）
    fetch-index-history.ps1（指数日线历史 → 均线 / 成交额序列）
    fetch-treasury.ps1（30Y / 10Y 美债：官方财政部 XML + CNBC 交叉校验 + 人工兜底）
    fetch-macro-p1.ps1（PPI / CPI 月频 · 发布日对齐 + 三季报逐条披露日 + 铜 TC 人工兜底）
  产出：data\market\ 下 JSONL + history\ + data-status.jsonl（V3 C3：行情/宏观数据归 data/market）。
.PARAMETER OutDir  输出数据目录（默认 <app>\data）
.PARAMETER Days    兼容旧调用方的占位参数（历史遗留：天气天数，金融侧不使用，传了也忽略）
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-collect.ps1
.NOTES
  版本 V0.02 ｜ 2026-10-17 ｜ 归属 31-finance
  来源：自 30-project-dailybrief 拆出（**仅保留金融分析侧采集**；天气 / 行情快照 / 新闻 / 日历留在 30）
  V0.02 变更：补 `-Days` 占位参数 —— 兼容旧调度调用，
              而本脚本只声明 `$OutDir` 会导致 PowerShell 参数绑定报错（采集必然失败，D1）。
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [int]$Days = 0,
    # 2026-10-29 归并（方案 D）：fetcher 脚本归一到 30-project-dailybrief。
    #   默认自动解析：优先 30 的 data_fetchers，找不到再回退本地。
    [string]$FetcherDir,
    # 断点续跑（FIN-151 · 99 阶段1 第2点）：当日该源已 OK 且无告警 → 跳过；
    # 用于「部分失败后恢复重跑只补缺失源」。默认关，保持原有「全量重采」语义。
    [switch]$Resume
)

$projectRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$driverRoot = Join-Path $projectRoot 'driver'
$dataRoot = Join-Path $projectRoot 'data'
if (-not $OutDir) { $OutDir = Join-Path $dataRoot 'market' }
# 路径归一（FIN-151）：相对路径在 .NET API 与 PowerShell cwd 下解析不一致
#   （历史实测相对 `-OutDir` 会被解析到上层目录 → 采集全失败）→ 统一转绝对路径
if (-not [System.IO.Path]::IsPathRooted($OutDir)) {
    $OutDir = Join-Path (Get-Location).Path $OutDir
}
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

$fetchDir = Join-Path $driverRoot 'acquisition\data_fetchers'
# --- 2026-11-15 独立运行（T032-P3）：**优先项目内 fetcher**；母系统路径仅作只读兜底 ---
if (-not $FetcherDir) {
    # FIN-V1-P1：去除硬编码的母系统绝对路径；仅当显式设置环境变量 FINSIGHT_SHARED_FETCHER 时才允许只读兜底
    $sharedFetcher = $env:FINSIGHT_SHARED_FETCHER
    if (Test-Path (Join-Path $fetchDir 'fetch-macro-p1.ps1')) {
        $FetcherDir = $fetchDir
    } elseif ($sharedFetcher -and (Test-Path (Join-Path $sharedFetcher 'fetch-macro-p1.ps1'))) {
        Write-Warning "[独立运行告警] 项目内无 fetcher，临时使用 FINSIGHT_SHARED_FETCHER 兜底：$sharedFetcher（请尽快装配到项目内）"
        $FetcherDir = $sharedFetcher
    } else {
        $FetcherDir = $fetchDir
    }
}
$fetchDir = $FetcherDir
if (-not (Test-Path $fetchDir)) { throw "fetcher 目录不存在：$fetchDir" }

# 复用状态写入函数（Update-CollectionStatus / Write-JsonlNoBom）
. (Join-Path $driverRoot 'pipeline\scripts\common.ps1')

# 金融侧采集器清单（顺序即执行顺序）
$fetchers = @(
    # 顺序敏感：index-history 必须先跑——market-breadth 的 trade_date 锚点取自 index-daily 最大日期
    # status = 该采集器写入 data-status.jsonl 的 source 标识（用于回读「自报状态」）
    @{ name = 'index-history'; script = 'fetch-index-history.ps1'; status = 'index_history' },
    @{ name = 'market-breadth'; script = 'fetch-market-breadth.ps1'; status = 'market_level' },
    @{ name = 'treasury'; script = 'fetch-treasury.ps1'; status = 'treasury' },
    @{ name = 'macro-p1'; script = 'fetch-macro-p1.ps1'; status = 'macro_p1' }
)

$statusFile = Join-Path $OutDir 'data-status.jsonl'

# 回读某采集器自报状态（data-status.jsonl：一行 = 一个采集器，按 source 匹配）
# 判定**不依赖退出码**：采集器多以「写状态行」表达失败，而非 throw（FIN-146 阶段1 根因）
# 返回 @{ found; failed; alert }
function Get-FetchStatus {
    param([string]$Path, [string]$Source)
    $result = @{ found = $false; failed = 0; alert = $false; row = $null }
    if (-not (Test-Path -LiteralPath $Path)) { return $result }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    foreach ($ln in [System.IO.File]::ReadAllLines($Path, $utf8)) {
        if ([string]::IsNullOrWhiteSpace($ln)) { continue }
        try { $o = $ln | ConvertFrom-Json } catch { continue }
        if ($o.source -ne $Source) { continue }
        $result.found = $true
        $result.row = $o
        if ($null -ne $o.failed) { $result.failed = [int]$o.failed }
        if ($null -ne $o.alert) { $result.alert = [bool]$o.alert }
    }
    return $result
}

$summary = @()
$failed = 0
$partial = 0
foreach ($f in $fetchers) {
    Write-Host ("=== collect: {0} ===" -f $f.name)
    $p = Join-Path $fetchDir $f.script
    $state = 'FAIL'
    # 断点续跑：当日已成功且无告警 → 跳过（只补缺失源）
    if ($Resume) {
        $pre = Get-FetchStatus -Path $statusFile -Source $f.status
        if ($pre.found -and $pre.failed -eq 0 -and -not $pre.alert) {
            $summary += ("{0}:SKIP" -f $f.name)
            Write-Host ("[{0}] 已成功且无告警 → 跳过（-Resume）" -f $f.name)
            continue
        }
    }
    if (-not (Test-Path -LiteralPath $p)) {
        Write-Host ("[{0}] FAIL: 脚本不存在 {1}" -f $f.name, $p)
    } else {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try {
            # 显式下传 -OutDir：四个采集器均声明该参数；不下传时它们各自回落到默认 data\market,
            # 会让调用方以为「指定了目录」实则未生效（D2 · 2026-10-18 修复）。
            & $p -OutDir $OutDir
        } catch {
            # 兜底：采集器多数不抛异常；真正的判定看下面的「状态回读」
            Write-Host ("[{0}] 异常: {1}" -f $f.name, $_.Exception.Message)
        }
        $sw.Stop()
        $elapsed = [math]::Round($sw.Elapsed.TotalSeconds, 1)
        $st = Get-FetchStatus -Path $statusFile -Source $f.status
        if (-not $st.found) {
            $state = 'FAIL'
            Write-Host ("[{0}] 未写状态行 → 视为失败" -f $f.name)
        } elseif ($st.failed -gt 0) {
            $state = 'FAIL'
        } elseif ($st.alert) {
            $state = 'PARTIAL'          # 采到了但数据有瑕疵（如美债源缺失超阈值）→ 交 gaps
        } else {
            $state = 'OK'
        }
        # 把耗时并入该源状态行（FIN-151 · 99 阶段1 第3点：source/rows/elapsed/status/error 可观测）
        if ($st.found) {
            $ordered = [ordered]@{}
            foreach ($pp in $st.row.PSObject.Properties) {
                if ($pp.Name -ne 'generated_at' -and $pp.Name -ne 'source') { $ordered[$pp.Name] = $pp.Value }
            }
            $ordered['elapsed_s'] = $elapsed
            Update-CollectionStatus -OutDir $OutDir -Collector $f.status -Object $ordered
        }
        Write-Host ("[{0}] {1}  {2}s" -f $f.name, $state, $elapsed)
    }
    if ($state -eq 'FAIL') { $failed++ }
    elseif ($state -eq 'PARTIAL') { $partial++ }
    $summary += ("{0}:{1}" -f $f.name, $state)
}

Write-Host ''
Write-Host ("collect done -> " + ($summary -join ' | '))

# Refresh financial-core integrity baseline after legitimate market data collection
$defaultMarketDir = [System.IO.Path]::GetFullPath((Join-Path $dataRoot 'market'))
$skipBaseline = ($env:FINSIGHT_SKIP_BASELINE -eq '1') -or ($OutDir -ine $defaultMarketDir)
$backboneScript = Join-Path $driverRoot 'maintenance\backbone.mjs'
$nodeBaseline = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $skipBaseline -and $nodeBaseline -and (Test-Path -LiteralPath $backboneScript)) {
    try {
        $bbOut = & $nodeBaseline $backboneScript sync --quick --json 2>&1
        $bbCode = $LASTEXITCODE
        if ($bbCode -ne 0) { Write-Host ("[integrity] backbone sync --quick FAIL exit={0}" -f $bbCode) }
        else { Write-Host '[integrity] backbone sync --quick refreshed (memory snapshot + SHA256 baseline)' }
    } catch {
        Write-Host ("[integrity] backbone sync --quick error: " + $_.Exception.Message)
    }
} else {
    Write-Host '[integrity] backbone sync --quick skipped (daily-chain/custom OutDir or missing deps)'
}

# 退出码语义（FIN-146 阶段1）：
#   0 = 全部 OK
#   2 = **PARTIAL**：部分源失败，或采到但数据有瑕疵（alert）—— 上游可继续，但必须读 data/gaps.jsonl
#   1 = FAIL：全部源失败（无可用数据）
$total = @($fetchers).Count
if ($failed -ge $total) {
    Write-Host ("collect FAILED: {0}/{1} 个源失败" -f $failed, $total)
    exit 1
}
if ($failed -gt 0 -or $partial -gt 0) {
    Write-Host ("collect PARTIAL: {0} 个失败 / {1} 个有瑕疵（触发条件见 data/gaps.jsonl）" -f $failed, $partial)
    exit 2
}
exit 0
