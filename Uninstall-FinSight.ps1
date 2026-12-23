<#
.SYNOPSIS
  FinSight program uninstaller wrapper (keeps data/ and config/secrets/).

.DESCRIPTION
  Forwards to release/scripts/launcher-install/uninstall-finsight.ps1.
  Default is plan-only; pass -Apply to remove program files.
  Never deletes data/ or config/secrets/.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1
  powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Apply
  powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Apply -KeepVenv
#>
[CmdletBinding()]
param(
    [switch]$Plan,
    [switch]$Apply,
    [switch]$KeepVenv,
    [switch]$Full,
    [string]$Root = ""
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
$target = Join-Path $root 'release\scripts\launcher-install\uninstall-finsight.ps1'
if (-not (Test-Path -LiteralPath $target)) {
    Write-Host "[FAIL] uninstaller not found: $target" -ForegroundColor Red
    exit 1
}

$fwd = @()
if ($Plan) { $fwd += '-Plan' }
if ($Apply) { $fwd += '-Apply' }
if ($KeepVenv) { $fwd += '-KeepVenv' }
if ($Full) { $fwd += '-Full' }
if ($Root) { $fwd += @('-Root', $Root) }

& powershell -NoProfile -ExecutionPolicy Bypass -File $target @fwd
exit $LASTEXITCODE
