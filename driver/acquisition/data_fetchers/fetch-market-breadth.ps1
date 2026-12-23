<#
.SYNOPSIS
  fetch-market-breadth.ps1 — P0 市场宽度采集（涨跌家数 / 涨停跌停 / 炸板）
.DESCRIPTION
  数据源（东方财富公开接口，免费无 Key，已 2026-10-15 探测确认可用）：
    1. 涨跌家数：push2/ulist.np/get 一次取 沪市 / 深市 / 创业板 的 f104(上涨)/f105(下跌)/f106(平盘)
       —— 实测 1 请求即可，避免 clist 全量分页（分页 pz 上限 100，全市场需 56 页）
    2. 涨停 / 跌停 / 炸板家数：push2ex getTopicZTPool / getTopicDTPool / getTopicZBPool 的 data.tc
  交易日锚点（关键修正，2026-10-15）：
    涨跌家数与涨停池接口对「当前未开盘 / 非交易日」**不会报错，而是默默返回上一交易日数据**，
    直接取当日日期会把 trade_date 标错（实测 00:40 采集时 2026-10-15 返回了 10-14 的数据）。
    因此本脚本先解析**最近交易日**（优先读 history/index-daily.jsonl 的最大 date；
    缺失则回退直查上证指数最后一根 K 线），再用该日期请求涨停 / 跌停 / 炸板池。
  产出：
    data/market-level.jsonl          —— 今日快照（kind = breadth / breadth_total / limit）
    data/history/breadth-daily.jsonl —— 历史库（key = 交易日，幂等 upsert）
  重要限制（据实测）：
    - 涨跌家数 / 涨停池 **无历史接口** → 本历史库只能自首次运行日起累积
      → 回放引擎在宽度维度上受「起始日」约束，报告中必须显式标注该日期
.PARAMETER OutDir      输出目录（默认 <app>/data）
.PARAMETER TimeoutSec  单请求超时秒数（默认 20）
.NOTES
  版本 V0.02 ｜ 2026-10-15 ｜ 归属 31-finance
  依据：00-startup §H（可追溯）/ 01-project-overview §一.1.2
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [int]$TimeoutSec = 20,
    [int]$LookbackDays = 5
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common-fetch.ps1')

# S6 (2026-10-20): raw capture is OFF by default.
#   Manual trigger : set env FIN_CAPTURE_RAW=1 before running collect.
#   Anomaly trigger: zero/missing counts -> captured regardless (see below).
$captureRaw = ($env:FIN_CAPTURE_RAW -eq '1')

$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not $OutDir) { $OutDir = Join-Path $root 'data\market' }
$histDir = Join-Path $OutDir 'history'
if (-not (Test-Path -LiteralPath $histDir)) { New-Item -ItemType Directory -Path $histDir -Force | Out-Null }

$nowStr = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$today  = Get-Date -Format 'yyyy-MM-dd'
$utf8   = New-Object System.Text.UTF8Encoding($false)

# ---------------------------------------------------------------------------
# 0. 解析「最近交易日」：优先历史库最大 date，其次直查上证指数最后一根 K 线
# ---------------------------------------------------------------------------
function Get-LastTradeDate {
    param([string]$HistFile, [int]$TimeoutSec)
    if (Test-Path -LiteralPath $HistFile) {
        $max = $null
        foreach ($ln in [System.IO.File]::ReadAllLines($HistFile, (New-Object System.Text.UTF8Encoding($false)))) {
            if ([string]::IsNullOrWhiteSpace($ln)) { continue }
            try { $o = $ln | ConvertFrom-Json } catch { continue }
            if ($o.date -and ($null -eq $max -or [string]$o.date -gt $max)) { $max = [string]$o.date }
        }
        if ($max) { return $max }
    }
    $u = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.000001&klt=101&fqt=1' +
         '&beg=20260101&end=20500101&fields1=f1,f2&fields2=f51'
    $r = Invoke-EmJson -Uri $u -TimeoutSec $TimeoutSec
    $k = @($r.data.klines)
    if ($k.Count -gt 0) { return (($k[$k.Count - 1] -split ',')[0]) }
    return $null
}

$tradeDate = Get-LastTradeDate -HistFile (Join-Path $histDir 'index-daily.jsonl') -TimeoutSec $TimeoutSec
if (-not $tradeDate) { $tradeDate = $today }
$tradeEm = $tradeDate -replace '-', ''

# ---------------------------------------------------------------------------
# 1. 涨跌家数：一次请求覆盖 沪市 / 深市 / 创业板（实时快照 = 最近交易日收盘）
# ---------------------------------------------------------------------------
$MARKETS = @(
    [ordered]@{ key = 'sh';  secid = '1.000001'; code = '000001'; label = '沪市' },
    [ordered]@{ key = 'sz';  secid = '0.399001'; code = '399001'; label = '深市' },
    [ordered]@{ key = 'cyb'; secid = '0.399006'; code = '399006'; label = '创业板' }
)
$breadthUri = 'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f12,f13,f14,f104,f105,f106&secids=' +
              (($MARKETS | ForEach-Object { $_.secid }) -join ',')
$breadthResp = Invoke-EmJson -Uri $breadthUri -TimeoutSec $TimeoutSec -CaptureRaw:$captureRaw -Source 'eastmoney:breadth'

$byCode = @{}
foreach ($d in @($breadthResp.data.diff)) { $byCode[[string]$d.f12] = $d }

$breadth = [ordered]@{}
$sumUp = 0; $sumDown = 0; $sumFlat = 0; $okMarkets = 0
foreach ($m in $MARKETS) {
    $row = $byCode[$m.code]
    if ($null -eq $row) {
        $breadth[$m.key] = [ordered]@{ up = $null; down = $null; flat = $null; label = $m.label }
        continue
    }
    $u = [int]$row.f104; $dn = [int]$row.f105; $fl = [int]$row.f106
    $breadth[$m.key] = [ordered]@{ up = $u; down = $dn; flat = $fl; label = $m.label }
    # 合计仅统计 沪 + 深（创业板属深市子集，不重复计入）
    if ($m.key -ne 'cyb') { $sumUp += $u; $sumDown += $dn; $sumFlat += $fl; $okMarkets++ }
}
$breadth['total'] = [ordered]@{
    up = $sumUp; down = $sumDown; flat = $sumFlat
    # S5 (2026-10-20, option A = include flat): contract = 100*up/(up+down+flat).
    #   Was (sumUp+sumDown) -> dropped flat, diverged from Tushare writer. Keep in sync with
    #   driver/calculation/indicators.py::advance_ratio_contract (single source in Python; asserted by cli.py).
    advance_ratio = if (($sumUp + $sumDown + $sumFlat) -gt 0) { [math]::Round(100.0 * $sumUp / ($sumUp + $sumDown + $sumFlat), 2) } else { $null }
    label = '沪深合计'
}

# S6 anomaly trigger: counts unusable -> keep the raw response (extraction may be wrong).
if (($null -eq $sumUp) -or ($null -eq $sumDown) -or (($sumUp + $sumDown + $sumFlat) -le 0)) {
    Save-RawResponse -Response $breadthResp -Source 'eastmoney:breadth' -Tag 'anomaly:zero_or_null_counts' -Uri $breadthUri | Out-Null
}

# ---------------------------------------------------------------------------
# 2. 涨停 / 跌停 / 炸板：以确认过的最近交易日为准（不再依赖接口默认行为）
# ---------------------------------------------------------------------------
$poolReferer = 'https://quote.eastmoney.com/center/boardlist.html'
function Get-PoolTc([string]$api, [string]$emDate, [int]$TimeoutSec) {
    $u = "https://push2ex.eastmoney.com/$api" +
         "?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=fbt%3Aasc&date=$emDate"
    return Invoke-EmJson -Uri $u -TimeoutSec $TimeoutSec -Referer $poolReferer -CaptureRaw:$captureRaw -Source 'eastmoney:pool'
}

# 以锚定交易日请求；若意外为空，再向前回溯若干交易日（容错，不改变锚定优先）
$limitUp = $null; $limitDown = $null; $broke = $null; $brokeRate = $null
$candidates = @($tradeEm)
foreach ($i in 1..$LookbackDays) {
    $d = ([datetime]::ParseExact($tradeEm, 'yyyyMMdd', $null)).AddDays(-$i)
    if ($d.DayOfWeek -ne [System.DayOfWeek]::Saturday -and $d.DayOfWeek -ne [System.DayOfWeek]::Sunday) {
        $candidates += $d.ToString('yyyyMMdd')
    }
}
foreach ($em in $candidates) {
    try {
        $zp = Get-PoolTc 'getTopicZTPool' $em $TimeoutSec
        $tc = if ($zp -and $zp.data) { $zp.data.tc } else { $null }
        if ($null -eq $tc) { continue }
        $limitUp = [int]$tc
        $dp = Get-PoolTc 'getTopicDTPool' $em $TimeoutSec
        $limitDown = if ($dp -and $dp.data -and $null -ne $dp.data.tc) { [int]$dp.data.tc } else { $null }
        $zb = Get-PoolTc 'getTopicZBPool' $em $TimeoutSec
        $broke = if ($zb -and $zb.data -and $null -ne $zb.data.tc) { [int]$zb.data.tc } else { $null }
        # 炸板率 = 炸板 /（涨停 + 炸板）
        $brokeRate = if (($null -ne $broke) -and (($limitUp + $broke) -gt 0)) {
            [math]::Round(100.0 * $broke / ($limitUp + $broke), 2)
        } else { $null }
        $tradeEm = $em
        break
    } catch {
        Write-Host ("[breadth] pool {0} 失败：{1}" -f $em, $_.Exception.Message)
    }
}
$tradeDateDash = "$($tradeEm.Substring(0,4))-$($tradeEm.Substring(4,2))-$($tradeEm.Substring(6,2))"

# ---------------------------------------------------------------------------
# 3. 产出：今日快照 + 历史库（key = 交易日）
# ---------------------------------------------------------------------------
$stamp = New-DataStamp -PublishDate $today -Source 'eastmoney:push2/ulist.np+push2ex' `
                       -DataPeriod $tradeDateDash -EvidenceLevel '已确认' -Proxy $false

$snap = New-Object System.Collections.ArrayList
foreach ($m in $MARKETS) {
    $b = $breadth[$m.key]
    [void]$snap.Add([ordered]@{ kind = 'breadth'; market = $m.key; label = $m.label
        up = $b.up; down = $b.down; flat = $b.flat; trade_date = $tradeDateDash } + $stamp)
}
[void]$snap.Add([ordered]@{ kind = 'breadth_total'; market = 'total'; label = $breadth['total'].label
    up = $breadth['total'].up; down = $breadth['total'].down; flat = $breadth['total'].flat
    advance_ratio = $breadth['total'].advance_ratio; trade_date = $tradeDateDash } + $stamp)
[void]$snap.Add([ordered]@{ kind = 'limit'; trade_date = $tradeDateDash
    limit_up = $limitUp; limit_down = $limitDown; broke_count = $broke; broke_rate = $brokeRate } + $stamp)

$snapFile = Join-Path $OutDir 'market-level.jsonl'
Write-JsonlNoBom -Path $snapFile -Lines $snap

$histRec = [pscustomobject]([ordered]@{
    key = $tradeDateDash
    date = $tradeDateDash
    trade_date = $tradeDateDash
    sh  = $breadth['sh'];  sz = $breadth['sz'];  cyb = $breadth['cyb']
    total = $breadth['total']
    limit_up = $limitUp; limit_down = $limitDown
    broke_count = $broke; broke_rate = $brokeRate
} + $stamp)
$histFile = Join-Path $histDir 'breadth-daily.jsonl'
$histCount = Upsert-JsonlByKey -Path $histFile -KeyField 'key' -Records @($histRec)

# ---------------------------------------------------------------------------
# 4. 状态登记（供 data-status.json 汇总）
# ---------------------------------------------------------------------------
$failed = 0
if ($okMarkets -lt 2) { $failed = 1 }
if ($null -eq $limitUp) { $failed = 1 }
Update-CollectionStatus -OutDir $OutDir -Collector 'market_level' -Object ([ordered]@{
    file          = $snapFile
    history_file  = $histFile
    history_days  = $histCount
    trade_date    = $tradeDateDash
    markets_ok    = $okMarkets
    limit_up      = $limitUp
    limit_down    = $limitDown
    broke_count   = $broke
    failed        = $failed
    collected_at  = $nowStr
})

Write-Host ("market-level -> {0}" -f $snapFile)
Write-Host ("  trade_date={0} | sh {1}up/{2}down | sz {3}up/{4}down | cyb {5}up/{6}down | limit_up={7} limit_down={8} broke={9}" -f `
    $tradeDateDash, $breadth['sh'].up, $breadth['sh'].down, $breadth['sz'].up, $breadth['sz'].down, `
    $breadth['cyb'].up, $breadth['cyb'].down, $limitUp, $limitDown, $broke)
Write-Host ("breadth history -> {0}  (rows={1})" -f $histFile, $histCount)

# 退出码语义（FIN-146 阶段1）：0 = OK，1 = 失败
#   供 run-collect.ps1 判定（它另以 data-status.jsonl 的自报状态为准，退出码为辅助证据）
if ($failed -gt 0) { exit 1 }
exit 0
