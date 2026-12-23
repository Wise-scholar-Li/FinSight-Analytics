<#
.SYNOPSIS
  fetch-macro-p1.ps1 — P1 宏观 / 分子端数据采集（PPI·CPI·业绩披露；铜 TC 走人工兜底）
.DESCRIPTION
  数据源（2026-10-15 实测，全部零依赖）：
    [PPI] 东财 datacenter RPT_ECONOMY_PPI  → BASE_SAME = PPI 同比（%），按 REPORT_DATE 月频
    [CPI] 东财 datacenter RPT_ECONOMY_CPI  → NATIONAL_SAME = CPI 同比（%），按 REPORT_DATE 月频
    [业绩] 东财 datacenter RPT_LICO_FN_CPD → YSTZ(营收同比) / SJLTZ(归母同比) / NOTICE_DATE(披露日)
           逐条按**披露日**入库 → 回放可精确还原「某日能看到多少家已披露」
    [铜TC] 无公开零依赖源（东财相关报表均不存在）→ 走 config/macro-manual.json 人工录入
  已排除：国家统计局 stats.gov.cn（403 禁止访问）。

  发布日对齐口径（关键，防未来函数）：
    - PPI / CPI：接口**只给数据所属期**（REPORT_DATE，如 2026-09-01），无发布日字段。
      国统局月度数据惯例于**次月 9 日**左右发布（用户给定：9 月数据 → 10-09）。
      故按规则取 `publish_date = 数据期次月第 <MacroPublishDay> 日`，并记
      `publish_date_basis = 'rule:next_month_dayN'` 明示「该发布日为规则推定，非接口提供」。
    - 业绩：直接使用接口 NOTICE_DATE 作为 publish_date（真实披露日，无需推定）。
.PARAMETER OutDir            输出目录（默认 <app>/data）
.PARAMETER ReportDates       业绩报告期（默认 2026-06-30 与 2026-09-30，覆盖 Q2/Q3 披露窗口）
.PARAMETER MacroMonths       PPI/CPI 取最近多少个月（默认 24）
.PARAMETER MacroPublishDay   月度数据发布日（次月第几日，默认 9，见上）
.PARAMETER ManualFile        人工录入文件（默认 <app>/config/macro-manual.json）
.PARAMETER PageSize          业绩分页大小（默认 500）
.PARAMETER MaxPages          单个报告期最大翻页数（默认 12）
.PARAMETER TimeoutSec        单请求超时秒数（默认 30）
.NOTES
  版本 V0.02 ｜ 2026-10-29 ｜ 归属 30-project-dailybrief（V0.02 = 从 31-finance 归并，manual 路径改为随 -OutDir）
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [string[]]$ReportDates = @('2026-06-30', '2026-09-30'),
    [int]$MacroMonths = 24,
    [int]$MacroPublishDay = 9,
    [string]$ManualFile,
    [int]$PageSize = 500,
    [int]$MaxPages = 12,
    [int]$TimeoutSec = 30
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common-fetch.ps1')

$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not $OutDir) { $OutDir = Join-Path $root 'data\market' }
if (-not $ManualFile) { $ManualFile = Join-Path $root 'config\defaults\macro-manual.json' }
$nowStr = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$today  = Get-Date -Format 'yyyy-MM-dd'

# 东财 datacenter JSON 取数（含分页）
function Get-EmDataCenter {
    param([string]$ReportName, [string]$Filter, [string]$SortColumns, [string]$SortTypes,
          [int]$PageSize, [int]$PageNumber = 1, [int]$TimeoutSec = 30)
    $u = "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=$ReportName&columns=ALL" +
         "&pageSize=$PageSize&pageNumber=$PageNumber"
    if ($Filter) { $u += "&filter=" + [uri]::EscapeDataString($Filter) }
    if ($SortColumns) { $u += "&sortColumns=$SortColumns" }
    if ($SortTypes) { $u += "&sortTypes=$SortTypes" }
    return Invoke-EmJson -Uri $u -TimeoutSec $TimeoutSec -Referer 'https://data.eastmoney.com/'
}

# 数据所属期（如 '2026-09-01'）→ 规则推定发布日（次月第 N 日）
function Get-RulePublishDate {
    param([string]$PeriodDate, [int]$Day)
    $d = [datetime]::ParseExact(($PeriodDate.Substring(0, 7) + '-01'), 'yyyy-MM-dd', $null)
    return $d.AddMonths(1).AddDays($Day - 1).ToString('yyyy-MM-dd')
}

$records = New-Object System.Collections.ArrayList
$notes = New-Object System.Collections.ArrayList

# ---------------------------------------------------------------------------
# 1. PPI / CPI（月频）
# ---------------------------------------------------------------------------
$macroSpecs = @(
    [ordered]@{ Metric = 'ppi_yoy'; Report = 'RPT_ECONOMY_PPI'; Field = 'BASE_SAME';       Label = 'PPI同比'; Source = 'eastmoney:datacenter/RPT_ECONOMY_PPI' },
    [ordered]@{ Metric = 'cpi_yoy'; Report = 'RPT_ECONOMY_CPI'; Field = 'NATIONAL_SAME';   Label = 'CPI同比'; Source = 'eastmoney:datacenter/RPT_ECONOMY_CPI' }
)
foreach ($spec in $macroSpecs) {
    try {
        $resp = Get-EmDataCenter -ReportName $spec.Report -SortColumns 'REPORT_DATE' -SortTypes '-1' `
                                 -PageSize $MacroMonths -TimeoutSec $TimeoutSec
        foreach ($row in @($resp.result.data)) {
            $v = $row.($spec.Field)
            if ($null -eq $v) { continue }
            $period = ([string]$row.REPORT_DATE).Substring(0, 7)          # yyyy-MM
            $pub = Get-RulePublishDate -PeriodDate ([string]$row.REPORT_DATE) -Day $MacroPublishDay
            [void]$records.Add([ordered]@{
                key                = "$($spec.Metric)|$period"
                metric             = $spec.Metric
                value              = [double]$v
                unit               = '%'
                data_period        = $period
                publish_date       = $pub
                publish_date_basis = "rule:next_month_day$MacroPublishDay"
                source             = $spec.Source
                evidence_level     = '已确认'
                proxy              = $false
                label              = $spec.Label
            })
        }
        [void]$notes.Add("$($spec.Label): $(@($resp.result.data).Count) 期")
    } catch {
        [void]$notes.Add("$($spec.Label) FAIL: $($_.Exception.Message)")
    }
}

# ---------------------------------------------------------------------------
# 2. 业绩披露（按报告期分页抓取，逐条以 NOTICE_DATE 为发布日）
# ---------------------------------------------------------------------------
$earnCount = 0
foreach ($rd in $ReportDates) {
    $page = 1; $total = 0
    while ($page -le $MaxPages) {
        try {
            $resp = Get-EmDataCenter -ReportName 'RPT_LICO_FN_CPD' -Filter "(REPORTDATE='$rd')" `
                                     -SortColumns 'NOTICE_DATE' -SortTypes '1' `
                                     -PageSize $PageSize -PageNumber $page -TimeoutSec $TimeoutSec
        } catch {
            [void]$notes.Add("业绩 $rd p$page FAIL: $($_.Exception.Message)")
            break
        }
        $data = @($resp.result.data)
        if ($data.Count -eq 0) { break }
        foreach ($row in $data) {
            # 披露日缺失的样本不用（无发布日 → 无法做发布日对齐）
            if (-not $row.NOTICE_DATE) { continue }
            $notice = ([string]$row.NOTICE_DATE).Substring(0, 10)
            $rev = $row.YSTZ      # 营收同比增速（%）
            $prf = $row.SJLTZ     # 归母净利润同比增速（%）
            if ($null -eq $rev -and $null -eq $prf) { continue }
            $total++
            [void]$records.Add([ordered]@{
                key            = "earnings|$($row.SECURITY_CODE)|$rd"
                metric         = 'earnings_disclosure'
                code           = [string]$row.SECURITY_CODE
                name           = [string]$row.SECURITY_NAME_ABBR
                reportdate     = $rd
                value          = if ($null -ne $prf) { [double]$prf } else { $null }   # 主值 = 归母增速
                revenue_yoy    = if ($null -ne $rev) { [double]$rev } else { $null }
                unit           = '%'
                data_period    = $rd
                publish_date   = $notice
                source         = 'eastmoney:datacenter/RPT_LICO_FN_CPD'
                evidence_level = '已确认'
                proxy          = $false
            })
        }
        $pages = if ($null -ne $resp.result.pages) { [int]$resp.result.pages } else { 1 }
        if ($page -ge $pages) { break }
        $page++
    }
    [void]$notes.Add("业绩 ${rd}: $total 家（含披露日）")
    $earnCount += $total
}

# ---------------------------------------------------------------------------
# 3. 人工兜底（铜 TC 等无公开源指标）：config/macro-manual.json
# ---------------------------------------------------------------------------
$manualApplied = 0
if (Test-Path -LiteralPath $ManualFile) {
    try {
        $man = Get-Content -LiteralPath $ManualFile -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($e in @($man.entries)) {
            if (-not $e.metric -or $null -eq $e.value -or -not $e.data_period -or -not $e.publish_date) { continue }
            [void]$records.Add([ordered]@{
                key            = "$($e.metric)|$($e.data_period)"
                metric         = [string]$e.metric
                value          = [double]$e.value
                unit           = if ($e.unit) { [string]$e.unit } else { '' }
                data_period    = [string]$e.data_period
                publish_date   = [string]$e.publish_date
                publish_date_basis = 'manual'
                source         = if ($e.source) { [string]$e.source } else { 'manual-entry' }
                evidence_level = if ($e.evidence_level) { [string]$e.evidence_level } else { '待测' }
                proxy          = [bool]($e.proxy)
                entered_by     = $e.entered_by
                entered_at     = $e.entered_at
                note           = $e.note
            })
            $manualApplied++
        }
    } catch {
        [void]$notes.Add("人工文件解析失败: $($_.Exception.Message)")
    }
}

# ---------------------------------------------------------------------------
# 3b. 补数据（data/market/manual.jsonl，人工补数落库真源）
#     与 config 人工值按 key(metric|data_period) 合并，**JSONL 优先**（后写覆盖）。
# ---------------------------------------------------------------------------
$uiManualFile = Join-Path $OutDir 'manual.jsonl'
if (Test-Path -LiteralPath $uiManualFile) {
    foreach ($line in @(Get-Content -LiteralPath $uiManualFile -Encoding UTF8)) {
        if (-not $line.Trim()) { continue }
        try {
            $u = $line | ConvertFrom-Json
            if (-not $u.metric -or $null -eq $u.value -or -not $u.data_period -or -not $u.publish_date) { continue }
            $ukey = "$($u.metric)|$($u.data_period)"
            $urec = [ordered]@{
                key                = $ukey
                metric             = [string]$u.metric
                value              = [double]$u.value
                unit               = if ($u.unit) { [string]$u.unit } else { '' }
                data_period        = [string]$u.data_period
                publish_date       = [string]$u.publish_date
                publish_date_basis = 'manual-ui'
                source             = if ($u.source) { [string]$u.source } else { 'ui-manual' }
                evidence_level     = if ($u.evidence_level) { [string]$u.evidence_level } else { '待测' }
                proxy              = $false
                entered_by         = if ($u.entered_by) { [string]$u.entered_by } else { 'ui' }
                entered_at         = $u.ts
                note               = $u.note
            }
            $hit = -1
            for ($i = 0; $i -lt $records.Count; $i++) { if ($records[$i].key -eq $ukey) { $hit = $i; break } }
            if ($hit -ge 0) { $records[$hit] = $urec } else { [void]$records.Add($urec) }
            $manualApplied++
        } catch {
            [void]$notes.Add("UI 补数据行解析失败: $($_.Exception.Message)")
        }
    }
}

# ---------------------------------------------------------------------------
# 4. 落库
# ---------------------------------------------------------------------------
$macroFile = Join-Path $OutDir 'macro.jsonl'
$rows = Upsert-JsonlByKey -Path $macroFile -KeyField 'key' -Records $records

$failed = if ($earnCount -eq 0) { 1 } else { 0 }
Update-CollectionStatus -OutDir $OutDir -Collector 'macro_p1' -Object ([ordered]@{
    file           = $macroFile
    macro_rows     = $rows
    earnings_rows  = $earnCount
    manual_rows    = $manualApplied
    report_dates   = ($ReportDates -join ',')
    notes          = @($notes)
    failed         = $failed
    collected_at   = $nowStr
})

Write-Host ("macro(P1) -> {0}  (rows={1}, earnings={2}, manual={3})" -f $macroFile, $rows, $earnCount, $manualApplied)
foreach ($n in @($notes)) { Write-Host ("  - {0}" -f $n) }

# 退出码语义（FIN-146 阶段1）：0 = OK，1 = 失败
#   供 run-collect.ps1 判定（它另以 data-status.jsonl 的自报状态为准，退出码为辅助证据）
if ($failed -gt 0) { exit 1 }
exit 0
