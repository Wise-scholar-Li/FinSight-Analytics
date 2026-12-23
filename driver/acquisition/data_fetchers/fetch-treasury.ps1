<#
.SYNOPSIS
  fetch-treasury.ps1 — P0 分母端锚：美债收益率采集（官方主源 + 备用源 + 交叉校验 + 缺失告警）
.DESCRIPTION
  为什么需要本脚本：
    30Y 美债是「估值 / 分母端贴现率」维度的核心输入，缺失会导致五维评分覆盖率偏低。

  双源设计（2026-10-15 实测确定）：
    [主源 · 历史] 美国财政部官方 XML（status=200，可回溯整年）
        https://home.treasury.gov/.../xml?data=daily_treasury_yield_curve&field_tdr_date_value=<年>
        → 提供 <d:NEW_DATE> / <d:BC_30YEAR> / <d:BC_10YEAR>，作为历史序列与官方基准。
    [备用源 · 当日] CNBC 报价接口（status=200，含交易所源时间戳）
        https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US30Y|US10Y...
        → 提供当日（T 日）最新值与 previous_day_closing。
        作用一：**补齐官方 XML 的 1 日延迟**（实测 XML 最新 10-13，CNBC 已到 10-14）。
        作用二：**交叉校验**（CNBC.previous_day_closing 与官方最新值同源比对）。
  已排除（留档）：FRED（DNS/TCP 通但 HTTP 全超时 → 链路级拦截）；Yahoo ^TYX（超时）；
    东财 100.UST30Y/UST10Y/TYX/TNX（data 恒 null）；Nasdaq API（symbol 不存在）。

  交叉校验与告警规则（防准确性漂移）：
    1. 同一日期两源偏差 > 0.05pct → crosscheck.alert = true（需人工确认）；
    2. 无同日期时，用 CNBC.previous_day_closing 与官方最新值比对（同上阈值）；
    3. 最新数据距今 >= AlertDays(默认 2) 天 → alert = true
       → 报告须标「估值/分母端不可用」并**拒绝输出修复结论**。

  产出：
    data/treasury.jsonl  —— 今日快照（含 asof / crosscheck / missing_days / alert）
    data/macro.jsonl     —— 历史序列（metric = treasury_y30 / treasury_y10，按 metric|日期 幂等 upsert）

  发布日口径（保守，防未来函数）：
    记 publish_date = 数据日 + 1 天（美东收盘后 / 盘中值，北京时间次日才可用）。
.PARAMETER OutDir      输出目录（默认 <app>/data）
.PARAMETER ManualFile  人工录入文件（默认 <app>/config/treasury-manual.json）
.PARAMETER Years       官方源采集年数（默认 1）
.PARAMETER AlertDays   缺失告警阈值（默认 2 天）
.PARAMETER CrossTol    交叉校验容差（pct，默认 0.05）
.PARAMETER TimeoutSec  单请求超时秒数（默认 30）
.NOTES
  版本 V0.02 ｜ 2026-10-15 ｜ 归属 31-finance
  依据：用户裁定 2026-10-15（备用源 + 交叉校验 + 阈值降至 2 日 + 报告写明「数据截至」）
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [string]$ManualFile,
    [int]$Years = 1,
    [int]$AlertDays = 2,
    [double]$CrossTol = 0.05,
    [int]$TimeoutSec = 30
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common-fetch.ps1')

$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not $OutDir) { $OutDir = Join-Path $root 'data\market' }
if (-not $ManualFile) { $ManualFile = Join-Path $root 'config\defaults\treasury-manual.json' }
$histDir = Join-Path $OutDir 'history'
if (-not (Test-Path -LiteralPath $histDir)) { New-Item -ItemType Directory -Path $histDir -Force | Out-Null }

$nowStr = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$today  = Get-Date -Format 'yyyy-MM-dd'

# 记录：数据日 D 的记录，publish_date 一律记 D+1（保守，防未来函数）
function New-TreasuryRecord {
    param([string]$Metric, [double]$Value, [string]$Date, [string]$Source,
          [string]$EvidenceLevel = '已确认', [bool]$Proxy = $false,
          $EnteredBy = $null, $EnteredAt = $null, $Note = $null)
    $pub = ([datetime]::ParseExact($Date, 'yyyy-MM-dd', $null)).AddDays(1).ToString('yyyy-MM-dd')
    $rec = [ordered]@{
        key            = "$Metric|$Date"
        metric         = $Metric
        value          = $Value
        unit           = '%'
        data_period    = $Date
        publish_date   = $pub
        source         = $Source
        evidence_level = $EvidenceLevel
        proxy          = $Proxy
        entered_by     = $EnteredBy
        entered_at     = $EnteredAt
    }
    if ($Note) { $rec['note'] = $Note }
    return $rec
}

# ---------------------------------------------------------------------------
# 1. 主源：美国财政部官方 XML（整年历史）
# ---------------------------------------------------------------------------
function Get-TreasuryYear {
    param([int]$Year, [int]$TimeoutSec)
    $u = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml' +
         "?data=daily_treasury_yield_curve&field_tdr_date_value=$Year"
    $resp = Invoke-WebRequest -Uri $u -TimeoutSec $TimeoutSec -UseBasicParsing `
        -Headers @{ 'User-Agent' = 'Mozilla/5.0 dailybrief/0.1' }
    $out = New-Object System.Collections.ArrayList
    foreach ($e in ($resp.Content -split '<entry>')) {
        $md = [regex]::Match($e, '<d:NEW_DATE[^>]*>(\d{4}-\d{2}-\d{2})')
        if (-not $md.Success) { continue }
        # 必须带 \s，否则 BC_30YEAR 会误配 BC_30YEARDISPLAY
        $m30 = [regex]::Match($e, '<d:BC_30YEAR\s[^>]*>([0-9.]+)</d:BC_30YEAR>')
        $m10 = [regex]::Match($e, '<d:BC_10YEAR\s[^>]*>([0-9.]+)</d:BC_10YEAR>')
        [void]$out.Add([ordered]@{
            date = $md.Groups[1].Value
            y30  = if ($m30.Success) { [double]$m30.Groups[1].Value } else { $null }
            y10  = if ($m10.Success) { [double]$m10.Groups[1].Value } else { $null }
        })
    }
    return $out
}

$records = New-Object System.Collections.ArrayList
$sourceUsed = $null
$fetchError = $null
for ($i = 0; $i -lt $Years; $i++) {
    $y = (Get-Date).AddYears(-$i).Year
    try {
        $rows = Get-TreasuryYear -Year $y -TimeoutSec $TimeoutSec
        foreach ($r in $rows) {
            if ($null -ne $r.y30) { [void]$records.Add((New-TreasuryRecord -Metric 'treasury_y30' -Value $r.y30 -Date $r.date -Source 'US-Treasury:DailyTreasuryYieldCurve(xml)')) }
            if ($null -ne $r.y10) { [void]$records.Add((New-TreasuryRecord -Metric 'treasury_y10' -Value $r.y10 -Date $r.date -Source 'US-Treasury:DailyTreasuryYieldCurve(xml)')) }
        }
        if (@($rows).Count -gt 0) { $sourceUsed = 'US-Treasury:DailyTreasuryYieldCurve(xml)' }
    } catch {
        $fetchError = $_.Exception.Message
        Write-Host ("[treasury] 官方 XML {0} 年失败：{1}" -f $y, $fetchError)
    }
}

# 官方源最新数据日（用于对比 / 报告「数据截至」）
$officialLatestDate = $null; $officialLatestVal = $null
foreach ($r in $records) {
    if ($r.metric -ne 'treasury_y30') { continue }
    if ($null -eq $officialLatestDate -or [string]$r.data_period -gt $officialLatestDate) {
        $officialLatestDate = [string]$r.data_period; $officialLatestVal = $r.value
    }
}

# ---------------------------------------------------------------------------
# 2. 备用源：CNBC 报价（当日 T 值 + previous_day_closing，用于补齐与校验）
# ---------------------------------------------------------------------------
function Get-CnbcQuote {
    param([string]$Symbol, [int]$TimeoutSec)
    $u = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
         "?symbols=$Symbol&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1"
    $resp = Invoke-WebRequest -Uri $u -TimeoutSec $TimeoutSec -UseBasicParsing `
        -Headers @{ 'User-Agent' = 'Mozilla/5.0 dailybrief/0.1' }
    $j = $resp.Content | ConvertFrom-Json
    $q = $j.FormattedQuoteResult.FormattedQuote
    if ($q -is [array]) { $q = $q[0] }      # 单 symbol 时仍返回数组
    if (-not $q -or -not $q.last) { return $null }
    # 关键：用 DateTimeOffset 保留**交易所本地日期**（直接 Parse 会转成本机 +8 时区，日期会跳天）
    $date = $null
    if ($q.last_time) {
        try { $date = ([datetimeoffset]::Parse([string]$q.last_time)).Date.ToString('yyyy-MM-dd') } catch { }
    }
    return [ordered]@{
        symbol  = $Symbol
        last    = [double](([string]$q.last) -replace '%', '')
        prev    = if ($q.previous_day_closing) { [double](([string]$q.previous_day_closing) -replace '%', '') } else { $null }
        date    = $date
        updated = $q.last_time
        name    = $q.name
    }
}

$backup = $null
try {
    $backup = Get-CnbcQuote -Symbol 'US30Y' -TimeoutSec $TimeoutSec
    if ($backup) { Write-Host ("[treasury] 备用源 CNBC US30Y = {0}% @ {1}" -f $backup.last, $backup.date) }
} catch {
    Write-Host ("[treasury] 备用源 CNBC 失败：{0}" -f $_.Exception.Message)
}

# 交叉校验：优先同日比对；无同日则用 previous_day_closing 对官方最新值
$cc = [ordered]@{
    backup_source = if ($backup) { 'CNBC:US30Y' } else { $null }
    backup_date   = if ($backup) { $backup.date } else { $null }
    backup_value  = if ($backup) { $backup.last } else { $null }
    official_date = $officialLatestDate
    official_value = $officialLatestVal
    basis         = $null
    delta         = $null
    tolerance     = $CrossTol
    alert         = $false
}
if ($backup) {
    $officialSameDate = $null
    foreach ($r in $records) {
        if ($r.metric -eq 'treasury_y30' -and [string]$r.data_period -eq [string]$backup.date) { $officialSameDate = $r.value; break }
    }
    if ($null -ne $officialSameDate) {
        $cc.basis = 'same_date'
        $cc.delta = [math]::Round([math]::Abs($backup.last - [double]$officialSameDate), 4)
        $cc.official_value = [double]$officialSameDate
    } elseif ($null -ne $backup.prev -and $null -ne $officialLatestVal) {
        $cc.basis = 'backup_prev_vs_official_latest'
        $cc.delta = [math]::Round([math]::Abs([double]$backup.prev - [double]$officialLatestVal), 4)
    }
    if ($null -ne $cc.delta -and $cc.delta -gt $CrossTol) { $cc.alert = $true }
}

# 备用源补齐：若 CNBC 数据日比官方最新更新 → 追加为当日记录（消除 1 日延迟）
$backupInjected = $false
if ($backup -and $backup.date -and ($null -eq $officialLatestDate -or [string]$backup.date -gt [string]$officialLatestDate)) {
    $lvl = if ($cc.alert) { '待测' } else { '已确认' }
    [void]$records.Add((New-TreasuryRecord -Metric 'treasury_y30' -Value $backup.last -Date $backup.date `
        -Source 'CNBC:US30Y(backup)' -EvidenceLevel $lvl `
        -Note ("补齐官方 XML 延迟；交叉校验 basis={0} delta={1}" -f $cc.basis, $cc.delta)))
    $backupInjected = $true
    Write-Host ("[treasury] 已用备用源补齐 {0}（官方最新 {1}），evidence_level={2}" -f $backup.date, $officialLatestDate, $lvl)
}

# ---------------------------------------------------------------------------
# 3. 参考源：CNBC US10Y（仅用于 snapshot 参考，不覆盖官方 10Y 历史）
# ---------------------------------------------------------------------------
$backup10 = $null
try { $backup10 = Get-CnbcQuote -Symbol 'US10Y' -TimeoutSec $TimeoutSec } catch { }

# ---------------------------------------------------------------------------
# 4. 人工兜底：config/treasury-manual.json（enabled=true 生效；须记录录入人 / 时间）
# ---------------------------------------------------------------------------
$manualApplied = $false
if (Test-Path -LiteralPath $ManualFile) {
    try {
        $man = Get-Content -LiteralPath $ManualFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($man.enabled -and $man.date) {
            if ($null -ne $man.y30) {
                [void]$records.Add((New-TreasuryRecord -Metric 'treasury_y30' -Value ([double]$man.y30) -Date $man.date `
                    -Source $(if ($man.source) { $man.source } else { 'manual-entry' }) `
                    -EvidenceLevel $(if ($man.evidence_level) { $man.evidence_level } else { '待测' }) `
                    -EnteredBy $man.entered_by -EnteredAt $man.entered_at -Note $man.note))
            }
            if ($null -ne $man.y10) {
                [void]$records.Add((New-TreasuryRecord -Metric 'treasury_y10' -Value ([double]$man.y10) -Date $man.date `
                    -Source $(if ($man.source) { $man.source } else { 'manual-entry' }) `
                    -EvidenceLevel $(if ($man.evidence_level) { $man.evidence_level } else { '待测' }) `
                    -EnteredBy $man.entered_by -EnteredAt $man.entered_at -Note $man.note))
            }
            $manualApplied = $true
            Write-Host ("[treasury] 已叠加人工录入：date={0} y30={1} y10={2} by={3}" -f $man.date, $man.y30, $man.y10, $man.entered_by)
        }
    } catch {
        Write-Host ("[treasury] 人工文件解析失败：{0}" -f $_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# 5. 落库：macro.jsonl 幂等 upsert
# ---------------------------------------------------------------------------
$macroFile = Join-Path $OutDir 'macro.jsonl'
$macroRows = 0
if (@($records).Count -gt 0) {
    $macroRows = Upsert-JsonlByKey -Path $macroFile -KeyField 'key' -Records $records
}

# ---------------------------------------------------------------------------
# 6. 缺失诊断：各指标最新日期 → 距今 >= AlertDays 则告警
# ---------------------------------------------------------------------------
$best = @{}
foreach ($ln in (Get-Content -LiteralPath $macroFile -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    if ([string]::IsNullOrWhiteSpace($ln)) { continue }
    try { $o = $ln | ConvertFrom-Json } catch { continue }
    $m = [string]$o.metric
    if ($m -ne 'treasury_y30' -and $m -ne 'treasury_y10') { continue }
    $dp = [string]$o.data_period
    if (-not $best.ContainsKey($m) -or $dp -gt $best[$m].date) { $best[$m] = @{ date = $dp; value = $o.value } }
}
$latestY30 = if ($best.ContainsKey('treasury_y30')) { $best['treasury_y30'].value } else { $null }
$latestY10 = if ($best.ContainsKey('treasury_y10')) { $best['treasury_y10'].value } else { $null }
$latestPub = if ($best.ContainsKey('treasury_y30')) { $best['treasury_y30'].date } elseif ($best.ContainsKey('treasury_y10')) { $best['treasury_y10'].date } else { $null }
# 缺失口径（FIN-148 · 99 P0-3）：只数**工作日**（周一~周五）的中间天数。
# 原实现用日历天数 → 周五 10-16 到周一 10-19 = 3 天 ≥ 阈值 2 → **每个周末必假告警**；
# 美债是工作日序列，周末本就不发布，日历天口径不成立。
$missingDays = $null
if ($latestPub) {
    $d0 = [datetime]$latestPub
    $d1 = [datetime]$today
    $n = 0
    for ($d = $d0.AddDays(1); $d -lt $d1; $d = $d.AddDays(1)) {
        if ($d.DayOfWeek -ne [System.DayOfWeek]::Saturday -and $d.DayOfWeek -ne [System.DayOfWeek]::Sunday) { $n++ }
    }
    $missingDays = $n
}
$alert = (($null -eq $missingDays) -or ($missingDays -ge $AlertDays) -or $cc.alert)

$sourceFinal = if ($sourceUsed) { $sourceUsed } else { 'unavailable' }
$stamp = New-DataStamp -PublishDate $today -Source $sourceFinal `
                       -DataPeriod $latestPub -EvidenceLevel '已确认' -Proxy $false
$snap = @([ordered]@{
    kind           = 'treasury'
    asof           = $latestPub                      # 数据截至日（报告必须明示）
    asof_label     = "数据截至 $latestPub"
    y30            = $latestY30
    y10            = $latestY10
    missing_days   = $missingDays
    alert          = $alert
    official_date  = $officialLatestDate
    official_y30   = $officialLatestVal
    backup_source  = 'CNBC:US30Y'
    backup_injected = $backupInjected
    crosscheck     = $cc
    backup_y10     = if ($backup10) { $backup10.last } else { $null }
    manual_applied = $manualApplied
    fetch_error    = $fetchError
    alert_days     = $AlertDays
} + $stamp)
$snapFile = Join-Path $OutDir 'treasury.jsonl'
Write-JsonlNoBom -Path $snapFile -Lines $snap

$failed = if ($null -eq $latestY30) { 1 } else { 0 }
Update-CollectionStatus -OutDir $OutDir -Collector 'treasury' -Object ([ordered]@{
    file            = $snapFile
    macro_file      = $macroFile
    macro_rows      = $macroRows
    asof            = $latestPub
    y30             = $latestY30
    y10             = $latestY10
    source          = $sourceFinal
    official_date   = $officialLatestDate
    backup_injected = $backupInjected
    crosscheck_delta = $cc.delta
    crosscheck_alert = $cc.alert
    manual_applied  = $manualApplied
    missing_days    = $missingDays
    alert           = $alert
    failed          = $failed
    collected_at    = $nowStr
})

Write-Host ("treasury -> {0}" -f $snapFile)
Write-Host ("  数据截至={0}  30Y={1}  10Y={2}  主源={3}  备用补齐={4}  校验Δ={5}  缺失={6}日  alert={7}" -f `
    $latestPub, $latestY30, $latestY10, $sourceUsed, $backupInjected, $cc.delta, $missingDays, $alert)
if ($cc.alert) {
    Write-Host ("  [告警] 主源与备用源偏差 {0}pct > 容差 {1}pct → 需人工确认" -f $cc.delta, $CrossTol)
}
if ($missingDays -and $missingDays -ge $AlertDays) {
    Write-Host ("  [告警] 30Y 美债缺失 >= {0} 天 → 报告「估值/分母端」须标不可用，并拒绝输出修复结论" -f $AlertDays)
}

# 退出码语义（FIN-146 阶段1）：0 = OK，1 = 失败
#   供 run-collect.ps1 判定（它另以 data-status.jsonl 的自报状态为准，退出码为辅助证据）
if ($failed -gt 0) { exit 1 }
exit 0
