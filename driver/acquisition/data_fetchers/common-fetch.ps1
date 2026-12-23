<#
.SYNOPSIS
  common-fetch.ps1 — 31-finance 采集层公共函数（data_fetchers 专用，被各 fetch-*.ps1 dot-source）
.DESCRIPTION
  在 scripts/common.ps1 之上，为 P0 数据采集补齐两件事：
    1. Invoke-EmJson     —— 东财接口 GET（统一 UA/Referer + 重试 + TLS1.2），失败上抛由调用方隔离
    2. Upsert-JsonlByKey —— 历史库按唯一键**幂等 upsert**（同日重跑覆盖、跨日追加、按键排序）
  设计约束（据 2026-10-15 接口探测）：
    - 涨跌家数 / 涨停跌停池 **无历史接口** → 历史库只能自接入日起累积
    - 历史库文件永不删除旧行，仅在键命中时替换 → 保证「逐日回放」数据单调可用
.NOTES
  版本 V0.01 ｜ 2026-10-15 ｜ 归属 31-finance
#>

# 复用 scripts/common.ps1 的 Write-JsonlNoBom / Update-CollectionStatus
. (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'pipeline\scripts\common.ps1')
# 原始响应归档（S6 · 2026-10-20）：**默认不触发**，仅 -CaptureRaw 或异常路径调用
. (Join-Path $PSScriptRoot 'raw-capture.ps1')

# 东财接口 GET（JSON）：统一请求头 + 线性退避重试；耗尽后抛出最后一次异常
#   -CaptureRaw : 仅在显式要求时把响应用重新序列化方式归档（S6）；默认行为与返回类型不变
#   -Source     : 归档时的来源标签（如 'eastmoney:breadth'），仅用于目录与索引
function Invoke-EmJson {
    param(
        [Parameter(Mandatory)][string]$Uri,
        [int]$TimeoutSec = 20,
        [int]$Retry = 2,
        [string]$Referer = 'https://quote.eastmoney.com/',
        [switch]$CaptureRaw,
        [string]$Source = 'eastmoney'
    )
    $headers = @{
        'User-Agent' = 'Mozilla/5.0 dailybrief/0.1'
        'Referer'    = $Referer
    }
    $last = $null
    for ($i = 0; $i -le $Retry; $i++) {
        try {
            $obj = Invoke-RestMethod -Uri $Uri -TimeoutSec $TimeoutSec -Headers $headers
            if ($CaptureRaw) {
                # 归档失败**不得**影响采集（Save-RawResponse 内部吞异常并返回 $null）
                Save-RawResponse -Response $obj -Source $Source -Tag 'manual' -Uri $Uri | Out-Null
            }
            return $obj
        } catch {
            $last = $_
            if ($i -lt $Retry) { Start-Sleep -Milliseconds (300 * ($i + 1)) }
        }
    }
    throw $last
}

# 历史库幂等写入：以 $KeyField 为唯一键
#   - 已存在同键行 → 用新记录替换（同日重跑幂等）
#   - 新键 → 追加
#   - 最终按 $KeyField 字典序排序，保证文件稳定可比对
function Upsert-JsonlByKey {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$KeyField,
        [Parameter(Mandatory)][AllowEmptyCollection()]$Records
    )
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $newKeys = @{}
    foreach ($r in @($Records)) { $newKeys[[string]$r.$KeyField] = $true }

    $keep = New-Object System.Collections.ArrayList
    if (Test-Path -LiteralPath $Path) {
        foreach ($ln in [System.IO.File]::ReadAllLines($Path, $utf8)) {
            if ([string]::IsNullOrWhiteSpace($ln)) { continue }
            try { $o = $ln | ConvertFrom-Json } catch { continue }
            if (-not $newKeys.ContainsKey([string]$o.$KeyField)) { [void]$keep.Add($o) }
        }
    }
    foreach ($r in @($Records)) { [void]$keep.Add($r) }

    $sorted = @($keep | Sort-Object { [string]$_."$KeyField" })
    Write-JsonlNoBom -Path $Path -Lines $sorted
    return $sorted.Count
}

# 生成统一元数据块（可追溯三要素 + 证据分级）
#   EvidenceLevel 取值与报告标签对应：已确认 / 推演 / 待测 / 未知
function New-DataStamp {
    param(
        [Parameter(Mandatory)][string]$PublishDate,
        [Parameter(Mandatory)][string]$Source,
        [string]$DataPeriod = '',
        [string]$EvidenceLevel = '已确认',
        [bool]$Proxy = $false
    )
    return [ordered]@{
        data_period    = $DataPeriod
        publish_date   = $PublishDate
        source         = $Source
        evidence_level = $EvidenceLevel
        proxy          = $Proxy
    }
}
