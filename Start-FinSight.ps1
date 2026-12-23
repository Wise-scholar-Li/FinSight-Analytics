<#
.SYNOPSIS
  FinSight launcher wrapper (starts WebUI + Bridge + OpenCode backend).

.DESCRIPTION
  Resolves the project root and forwards to system/runtime/launcher/start.ps1
  with -Ui webui. Extra arguments are passed through (e.g. -NoBrowser).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1
  powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1 -NoBrowser
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

$ErrorActionPreference = 'Stop'

function Resolve-ProjectRoot {
    $dir = $PSScriptRoot
    while ($dir) {
        if ((Test-Path -LiteralPath (Join-Path $dir 'pyproject.toml')) -and (Test-Path -LiteralPath (Join-Path $dir 'VERSION'))) { return $dir }
        $parent = Split-Path -Parent $dir
        if (-not $parent -or $parent -eq $dir) { break }
        $dir = $parent
    }
    throw "Cannot locate FinSight project root (need package.json and pyproject.toml)"
}

$root = Resolve-ProjectRoot
$launcher = Join-Path $root 'system\runtime\launcher\start.ps1'
if (-not (Test-Path -LiteralPath $launcher)) {
    Write-Host "[FAIL] launcher not found: $launcher" -ForegroundColor Red
    exit 1
}

$webuiBin = Join-Path $root 'release\deploy\webui\webui-app.bin'
if (-not (Test-Path -LiteralPath $webuiBin)) {
    Write-Host "[WARN] release/deploy/webui/webui-app.bin missing; WebUI archive mode may fail." -ForegroundColor Yellow
}

$forward = @()
if ($ExtraArgs) { $forward += $ExtraArgs }

& powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -Ui webui @forward
exit $LASTEXITCODE
