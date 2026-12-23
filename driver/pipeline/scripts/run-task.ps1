<#
.SYNOPSIS
  run-task.ps1 — 计划任务执行包装（带日志）
.DESCRIPTION
  由 Windows 计划任务调用：依次执行 -Scripts 指定的脚本，输出追加写入
  data/logs/<Name>-<yyyy-MM-dd>.log（data/logs/ 已被 .gitignore 忽略）。

  设计：
    - 单脚本失败**不中断**后续脚本（故障隔离，与 run-collect.ps1 一致）；
    - 退出码 = 失败脚本数（0 表示全部成功），便于计划任务历史查看；
    - 日志同时写文件与 stdout（计划任务可另存）。
.PARAMETER Name    任务名（用于日志文件名，建议与计划任务名一致）
.PARAMETER Scripts 待执行脚本路径列表（相对 <app> 或绝对路径，按序执行）
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-task.ps1 `
      -Name finance-treasury -Scripts data_fetchers\fetch-treasury.ps1
.NOTES
  版本 V0.01 ｜ 2026-10-15 ｜ 归属 31-finance
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][string[]]$Scripts
)

# 兼容 schtasks /TR 传参：逗号分隔列表会被当成**单个字符串**传入（PowerShell 不自动拆分），
# 此处统一归一化：把每个元素再按逗号切开（同时支持 -Scripts a,b 与 -Scripts a b 两种写法）。
$flatScripts = @()
foreach ($s in $Scripts) {
    foreach ($part in ($s -split ',')) {
        $t = $part.Trim()
        if ($t) { $flatScripts += $t }
    }
}
$Scripts = $flatScripts

$ErrorActionPreference = 'Continue'
$projectRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$app = $projectRoot
$logDir = Join-Path $projectRoot 'data\logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$logFile = Join-Path $logDir ("{0}-{1}.log" -f $Name, (Get-Date -Format 'yyyy-MM-dd'))

# 统一写日志：文件 + 控制台
function Write-Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    Write-Host $line
}

$failed = 0
Write-Log ("=== task {0} start ===" -f $Name)

foreach ($s in $Scripts) {
    $p = if ([IO.Path]::IsPathRooted($s)) { $s } else { Join-Path $app $s }
    if (-not (Test-Path -LiteralPath $p)) {
        $failed++
        Write-Log ("SKIP {0}（脚本不存在）" -f $p)
        continue
    }
    Write-Log ("run  {0}" -f $p)
    try {
        $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $p 2>&1
        $code = $LASTEXITCODE
        foreach ($l in @($out)) { Write-Log ("    " + [string]$l) }
        if ($code -ne 0) {
            $failed++
            Write-Log ("FAIL {0}（exit={1}）" -f (Split-Path $p -Leaf), $code)
        } else {
            Write-Log ("ok   {0}" -f (Split-Path $p -Leaf))
        }
    } catch {
        $failed++
        Write-Log ("FAIL {0}：{1}" -f (Split-Path $p -Leaf), $_.Exception.Message)
    }
}

Write-Log ("=== task {0} end（failed={1}）===" -f $Name, $failed)
exit $failed
