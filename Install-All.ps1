<#
.SYNOPSIS
  FinSight one-command installer: environment -> project setup -> check.

.DESCRIPTION
  Chains:
    1) Install-Environment.ps1  (external runtime: Node.js / Python / OpenCode CLI)
    2) Setup-Project.ps1        (.venv, locked Python deps, dirs, config)
    3) Check-Environment.ps1    (layered verification L1-L5)

.PARAMETER CheckOnly
  Run all three steps in read-only check mode.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Install-All.ps1
  powershell -ExecutionPolicy Bypass -File .\Install-All.ps1 -CheckOnly
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly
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

function Resolve-Script($root, $name) {
    $candidates = @(
        (Join-Path $root $name),
        (Join-Path $root ('release\scripts\' + $name))
    )
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { return $c } }
    throw "Required script not found: $name (checked project root and release/scripts)"
}

$root = Resolve-ProjectRoot
Write-Host "== FinSight Install-All =="
Write-Host ("Root: " + $root)
if ($CheckOnly) { Write-Host "Mode: CheckOnly (no installation, no changes)" }
Write-Host ""

$status = [ordered]@{ environment = 'SKIP'; setup = 'SKIP'; check = 'SKIP' }

# ---- 1. external runtime ---------------------------------------------------
Write-Host "---- Step 1/3: Install-Environment ----"
$envScript = Resolve-Script $root 'Install-Environment.ps1'
$envArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $envScript)
if ($CheckOnly) { $envArgs += '-CheckOnly' }
& powershell @envArgs
$c1 = $LASTEXITCODE
$status.environment = if ($c1 -eq 0) { 'PASS' } else { 'FAIL' }
Write-Host ""

# ---- 2. project setup ------------------------------------------------------
Write-Host "---- Step 2/3: Setup-Project ----"
if ($status.environment -eq 'FAIL' -and -not $CheckOnly) {
    Write-Host "[STOP] Environment install failed; fix step 1 before project setup." -ForegroundColor Red
    $status.setup = 'SKIPPED'
} else {
    $setupScript = Resolve-Script $root 'Setup-Project.ps1'
    $setupArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setupScript)
    if ($CheckOnly) { $setupArgs += '-CheckOnly' }
    & powershell @setupArgs
    $c2 = $LASTEXITCODE
    $status.setup = if ($c2 -eq 0) { 'PASS' } else { 'FAIL' }
}
Write-Host ""

# ---- 3. check --------------------------------------------------------------
Write-Host "---- Step 3/3: Check-Environment ----"
$checkScript = Resolve-Script $root 'Check-Environment.ps1'
& powershell -NoProfile -ExecutionPolicy Bypass -File $checkScript
$c3 = $LASTEXITCODE
$status.check = if ($c3 -eq 0) { 'PASS' } else { 'FAIL' }
Write-Host ""

# ---- summary ---------------------------------------------------------------
Write-Host "== Install-All summary =="
Write-Host ("  system environment : " + $status.environment)
Write-Host ("  project setup      : " + $status.setup)
Write-Host ("  environment check  : " + $status.check)
if ($status.environment -eq 'PASS' -and $status.setup -eq 'PASS' -and $status.check -eq 'PASS') {
    Write-Host ""
    Write-Host "[RESULT] PASS - next step: powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1" -ForegroundColor Green
    Write-Host "Reminder: fill config/secrets/.env (DEEPSEEK_API_KEY / TUSHARE_TOKEN) if not done yet."
    exit 0
}
Write-Host ""
Write-Host "[RESULT] FAIL - see failed step output above."
exit 1
