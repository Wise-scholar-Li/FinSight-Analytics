<#
.SYNOPSIS
  common.ps1 — 31-finance 采集脚本公共函数（被各 fetch-*.ps1 dot-source）
.NOTES
  版本 V0.01 ｜ 2026-10-13 ｜ 归属 31-finance
#>

# 写 JSONL 文件（UTF-8 无 BOM）：每行一个 JSON 对象（-Compress 单行）
# 【规则】本项目运行侧**只生成 JSONL，不生成中间 .json**（配置类 .json 为人工编写，不在此列）。
#         读取方一律按行 json.loads（不要 json.load）；记录类型用 kind / source 判别。
function Write-JsonlNoBom {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][AllowEmptyCollection()]$Lines
    )
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $sb = New-Object System.Text.StringBuilder
    foreach ($ln in @($Lines)) {
        if ($null -eq $ln) { continue }
        [void]$sb.AppendLine(($ln | ConvertTo-Json -Depth 8 -Compress))
    }
    [IO.File]::WriteAllText($Path, $sb.ToString(), $utf8)
}

# 更新（合并）data-status.jsonl 中某采集器的状态**行**；保留其它采集器行（按 source 去重）
# 每行一个采集器：{ generated_at, source, ...该采集器状态字段 }
function Update-CollectionStatus {
    param(
        [Parameter(Mandatory)][string]$OutDir,
        [Parameter(Mandatory)][string]$Collector,
        [Parameter(Mandatory)]$Object
    )
    $f = Join-Path $OutDir 'data-status.jsonl'
    $now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'

    # 读回其它采集器已有行（丢弃本次要替换的那一行）
    $kept = @()
    if (Test-Path -LiteralPath $f) {
        foreach ($ln in (Get-Content -LiteralPath $f -Encoding UTF8)) {
            if (-not $ln -or -not $ln.Trim()) { continue }
            try {
                $o = $ln | ConvertFrom-Json
                if ($o.source -ne $Collector) { $kept += $o }
            } catch { }
        }
    }

    # 组装本次采集器状态行（generated_at / source 置前）
    # 注意 1：必须按 .Keys 枚举字典条目——若用 $Object.PSObject.Properties，
    #         OrderedDictionary 会把适配器成员 Count/IsReadOnly/Keys/Values 一并暴露，污染输出。
    # 注意 2：直接把 [ordered] 字典交给 ConvertTo-Json（原生支持 IDictionary）。
    $rec = [ordered]@{ generated_at = $now; source = $Collector }
    if ($Object -is [System.Collections.IDictionary]) {
        foreach ($k in $Object.Keys) {
            if ($k -ne 'generated_at' -and $k -ne 'source') { $rec[$k] = $Object[$k] }
        }
    } else {
        foreach ($p in $Object.PSObject.Properties) {
            if ($p.Name -ne 'generated_at' -and $p.Name -ne 'source') { $rec[$p.Name] = $p.Value }
        }
    }
    $kept += $rec

    Write-JsonlNoBom -Path $f -Lines $kept
}
