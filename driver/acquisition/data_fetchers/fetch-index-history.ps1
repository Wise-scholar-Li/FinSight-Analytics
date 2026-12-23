<#
.SYNOPSIS
  fetch-index-history.ps1 — P0 指数日线历史采集（点位 / 成交额序列，供均线与回放）
.DESCRIPTION
  数据源：东方财富 push2his/stock/kline/get（免费无 Key，已 2026-10-15 探测确认）
    实测可回溯 671 根日线（2024-01-02 ~ 2026-10-14），字段顺序：
      date, open, close, high, low, volume, amount
    自校验：末根 上证 3767.23 / 成交额 6624.9 亿，与 fetch-finance.ps1 快照一致
  采集范围：settings.finance.indices（3 只主要指数）+ settings.finance.turnover.secids（两市成交额口径）
  产出：data/history/index-daily.jsonl（按 "日期|代码" 幂等 upsert，逐日一行）
  设计说明：
    - 本脚本只负责**取数与落库**，不计算均线 / 量比（计算统一放 `driver/calculation/indicators.py`，避免逻辑双写）
    - 全量重取并 upsert：历史库对旧日期做替换，保证缺口自动补齐、幂等可重跑
.PARAMETER OutDir      输出目录（默认 <app>/data）
.PARAMETER ConfigPath  总配置（默认 <app>/config/settings.json）
.PARAMETER Beg         起始日期 yyyyMMdd（默认 20240101，覆盖 MA60 与季度回放的回看窗口）
.PARAMETER TimeoutSec  单请求超时秒数（默认 20）
.NOTES
  版本 V0.01 ｜ 2026-10-15 ｜ 归属 31-finance
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [string]$ConfigPath,
    [string]$Beg = '20240101',
    [int]$TimeoutSec = 20
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common-fetch.ps1')

$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not $OutDir) { $OutDir = Join-Path $root 'data\market' }
if (-not $ConfigPath) { $ConfigPath = Join-Path $root 'config\defaults\settings.json' }
$histDir = Join-Path $OutDir 'history'
if (-not (Test-Path -LiteralPath $histDir)) { New-Item -ItemType Directory -Path $histDir -Force | Out-Null }

$nowStr = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$today  = Get-Date -Format 'yyyy-MM-dd'

# ---------------------------------------------------------------------------
# 1. 采集清单：主要指数 + 两市成交额口径指数（按 secid 去重）
# ---------------------------------------------------------------------------
$targets = @(
    [ordered]@{ secid = '1.000001'; code = '000001' },   # 上证指数
    [ordered]@{ secid = '0.399001'; code = '399001' },   # 深证成指
    [ordered]@{ secid = '0.399006'; code = '399006' },   # 创业板指
    [ordered]@{ secid = '0.399106'; code = '399106' }    # 深证综指（两市成交额口径）
)
if (Test-Path -LiteralPath $ConfigPath) {
    $cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $extra = @()
    if ($cfg.finance -and $cfg.finance.indices) { $extra += @($cfg.finance.indices) }
    if ($cfg.finance -and $cfg.finance.turnover) { $extra += @($cfg.finance.turnover.secids | ForEach-Object { [ordered]@{ secid = $_ } }) }
    foreach ($e in $extra) {
        if (-not $e.secid) { continue }
        $code = ($e.secid -split '\.')[1]
        if (-not ($targets | Where-Object { $_.secid -eq $e.secid })) {
            $targets += [ordered]@{ secid = $e.secid; code = $code }
        }
    }
}

# ---------------------------------------------------------------------------
# 2. 逐指数取日线并展开为逐日记录
# ---------------------------------------------------------------------------
$records   = New-Object System.Collections.ArrayList
$summary   = New-Object System.Collections.ArrayList
$failed    = 0

foreach ($t in $targets) {
    $uri = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=$($t.secid)&klt=101&fqt=1" +
           "&beg=$Beg&end=20500101&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57"
    try {
        $resp = Invoke-EmJson -Uri $uri -TimeoutSec $TimeoutSec -Referer 'https://quote.eastmoney.com/'
        $name = $resp.data.name
        $bars = @($resp.data.klines)
        if ($bars.Count -eq 0) { throw '返回 0 根 K 线' }

        $prevClose = $null
        foreach ($k in $bars) {
            $f = $k -split ','
            if ($f.Count -lt 7) { continue }
            $close = [double]$f[2]
            # 涨跌幅由前一根收盘价推算（接口 f51~f57 不含涨跌幅字段），首根留空
            $chg = if ($null -ne $prevClose -and $prevClose -ne 0) { [math]::Round(100.0 * ($close - $prevClose) / $prevClose, 4) } else { $null }
            [void]$records.Add([ordered]@{
                key          = "$($f[0])|$($t.code)"
                date         = $f[0]
                code         = $t.code
                secid        = $t.secid
                name         = $name
                open         = [double]$f[1]
                close        = $close
                high         = [double]$f[3]
                low          = [double]$f[4]
                volume       = [double]$f[5]
                amount       = [double]$f[6]
                chg_pct      = $chg
                data_period  = $f[0]
                publish_date = $f[0]
                source       = 'eastmoney:push2his/stock/kline'
                evidence_level = '已确认'
                proxy        = $false
            })
            $prevClose = $close
        }
        [void]$summary.Add([ordered]@{ code = $t.code; name = $name; bars = $bars.Count; first = $bars[0].Split(',')[0]; last = $bars[$bars.Count - 1].Split(',')[0] })
    } catch {
        $failed++
        Write-Host ("[index-history] {0} 失败：{1}" -f $t.secid, $_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# 3. 落库：历史库幂等 upsert
# ---------------------------------------------------------------------------
$histFile = Join-Path $histDir 'index-daily.jsonl'
$rows = Upsert-JsonlByKey -Path $histFile -KeyField 'key' -Records $records

Update-CollectionStatus -OutDir $OutDir -Collector 'index_history' -Object ([ordered]@{
    file         = $histFile
    history_rows = $rows
    indices      = @($summary).Count
    failed       = $failed
    collected_at = $nowStr
})

Write-Host ("index-history -> {0}  (indices={1}, rows={2})" -f $histFile, @($summary).Count, $rows)
foreach ($s in @($summary)) { Write-Host ("  {0,-10} {1,-8} bars={2,-4} {3} ~ {4}" -f $s.code, $s.name, $s.bars, $s.first, $s.last) }
