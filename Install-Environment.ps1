<#
.SYNOPSIS
  FinSight external runtime installer (Windows).

.DESCRIPTION
  Layer 1: system environment. Checks / installs Node.js (>= 20), npm,
  Python (>= 3.12) and OpenCode CLI v2. Bun is a build-only dependency and
  is NOT installed here. Idempotent: existing valid installations are kept.

.PARAMETER CheckOnly
  Only check, never install.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Install-Environment.ps1
  powershell -ExecutionPolicy Bypass -File .\Install-Environment.ps1 -CheckOnly
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

$NodeMinMajor = 20
$NodeRecommendedMajor = 22
$PythonMinMajor = 3
$PythonMinMinor = 12
$OpenCodeMinMajor = 2

function Write-Info($m) { Write-Host $m }
function Write-Ok($m) { Write-Host ("  [OK]      " + $m) -ForegroundColor Green }
function Write-Miss($m) { Write-Host ("  [MISSING] " + $m) -ForegroundColor Yellow }
function Write-Old($m) { Write-Host ("  [TOO OLD] " + $m) -ForegroundColor Yellow }
function Write-Fail($m) { Write-Host ("  [FAIL]    " + $m) -ForegroundColor Red }

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (($machine, $user) | Where-Object { $_ }) -join ';'
}

function Get-FirstLine($text) {
    if (-not $text) { return '' }
    return (($text -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 1).Trim()
}

function Get-NodeInfo {
    try {
        $out = (& node -v 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or $out -notmatch 'v?(\d+)\.(\d+)\.(\d+)') { return $null }
        return [pscustomobject]@{ Version = $out.TrimStart('v'); Major = [int]$Matches[1]; Minor = [int]$Matches[2]; Path = (Get-Command node -ErrorAction SilentlyContinue).Source }
    } catch { return $null }
}

function Get-NpmInfo {
    try {
        $out = (& npm --version 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { return $null }
        return [pscustomobject]@{ Version = $out; Path = (Get-Command npm -ErrorAction SilentlyContinue).Source }
    } catch { return $null }
}

function Get-PythonInfo {
    $candidates = New-Object System.Collections.Generic.List[object]
    if ($env:FINSIGHT_PY) {
        $candidates.Add([pscustomobject]@{ Exe = $env:FINSIGHT_PY; Prefix = @() })
    }
    $pyCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($pyCmd) { $candidates.Add([pscustomobject]@{ Exe = $pyCmd.Source; Prefix = @() }) }
    $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        $candidates.Add([pscustomobject]@{ Exe = $pyLauncher.Source; Prefix = @('-3.12') })
        $candidates.Add([pscustomobject]@{ Exe = $pyLauncher.Source; Prefix = @('-3') })
    }
    foreach ($c in $candidates) {
        try {
            $out = (& $c.Exe @($c.Prefix + @('--version')) 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or $out -notmatch 'Python\s+(\d+)\.(\d+)\.(\d+)') { continue }
            $major = [int]$Matches[1]; $minor = [int]$Matches[2]
            if ($major -lt 3 -or ($major -eq 3 -and $minor -lt 12)) { continue }
            return [pscustomobject]@{ Exe = $c.Exe; Prefix = $c.Prefix; Version = "$major.$minor.$($Matches[3])"; Major = $major; Minor = $minor }
        } catch { }
    }
    return $null
}

function Get-OpenCodeInfo {
    $list = New-Object System.Collections.Generic.List[string]
    if ($env:FINSIGHT_OPENCODE_BIN) { $list.Add($env:FINSIGHT_OPENCODE_BIN) }
    if ($env:APPDATA) {
        $npmDir = Join-Path $env:APPDATA 'npm\node_modules\@opencode\cli'
        $list.Add((Join-Path $npmDir 'node_modules\@opencode\cli-windows-x64\bin\opencode.exe'))
        $list.Add((Join-Path $npmDir 'node_modules\@opencode\cli-windows-x64-baseline\bin\opencode.exe'))
        $list.Add((Join-Path $env:APPDATA 'npm\bin\opencode.exe'))
    }
    foreach ($c in @(Get-Command opencode -All -ErrorAction SilentlyContinue)) {
        if ($c.Source -and $c.Source -match '\.exe$') { $list.Add($c.Source) }
    }
    $seen = @{}
    foreach ($p in $list) {
        if (-not $p -or $seen.ContainsKey($p)) { continue }
        $seen[$p] = $true
        if (-not (Test-Path -LiteralPath $p)) { continue }
        try {
            $out = (& $p --version 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) { continue }
            if ($out -match 'v?(\d+)\.') {
                return [pscustomobject]@{ Path = $p; Version = (Get-FirstLine $out); Major = [int]$Matches[1] }
            }
        } catch { }
    }
    return $null
}

function Invoke-WingetInstall($id, $label) {
    $wg = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $wg) {
        Write-Fail ("winget not found; install " + $label + " manually (id: " + $id + ")")
        return $false
    }
    Write-Info ("  -> winget install --id " + $id + " -e ...")
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $wg.Source install --id $id -e --accept-source-agreements --accept-package-agreements 2>&1 | ForEach-Object { Write-Host ("     " + $_) }
    $wgCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($wgCode -ne 0) {
        Write-Fail ("winget install failed for " + $label + " (exit=" + $LASTEXITCODE + ")")
        return $false
    }
    return $true
}

Write-Info "== FinSight Install-Environment (layer 1: external runtime) =="
if ($CheckOnly) { Write-Info "Mode: CheckOnly (no installation)" } else { Write-Info "Mode: install missing components" }

# ---- OS / arch -------------------------------------------------------------
$osOk = ([Environment]::OSVersion.Platform -eq 'Win32NT')
$arch = $env:PROCESSOR_ARCHITECTURE
Write-Info "System: $([Environment]::OSVersion.VersionString) / arch=$arch"
if (-not $osOk) { Write-Fail "This installer only supports Windows."; exit 1 }
if ($arch -notin @('AMD64', 'ARM64')) { Write-Fail "Unsupported CPU architecture: $arch"; exit 1 }

$needInstall = @()

# ---- Node.js + npm ---------------------------------------------------------
$node = Get-NodeInfo
$npm = Get-NpmInfo
if (-not $node) {
    Write-Miss "Node.js >= $NodeMinMajor (not found)"
    $needInstall += 'node'
} elseif ($node.Major -lt $NodeMinMajor) {
    Write-Old "Node.js v$($node.Version) (need >= $NodeMinMajor)  $($node.Path)"
    $needInstall += 'node'
} else {
    Write-Ok "Node.js v$($node.Version)  $($node.Path)"
    if ($node.Major -lt $NodeRecommendedMajor) { Write-Info "         note: Node >= $NodeRecommendedMajor recommended (billing CLI requires >= 22)" }
    if (-not $npm) {
        Write-Miss "npm not found though Node.js exists (reinstall Node.js)"
        $needInstall += 'node'
    } else {
        Write-Ok "npm $($npm.Version)"
    }
}

# ---- Python ----------------------------------------------------------------
$py = Get-PythonInfo
if (-not $py) {
    Write-Miss "Python >= $PythonMinMajor.$PythonMinMinor (compatible interpreter not found)"
    $needInstall += 'python'
} else {
    Write-Ok "Python $($py.Version)  $($py.Exe)"
}

# ---- OpenCode CLI ----------------------------------------------------------
$oc = Get-OpenCodeInfo
if (-not $oc) {
    Write-Miss "OpenCode CLI v$OpenCodeMinMajor (not found)"
    $needInstall += 'opencode'
} elseif ($oc.Major -lt $OpenCodeMinMajor) {
    Write-Old "OpenCode CLI $($oc.Version) (need v$OpenCodeMinMajor+)  $($oc.Path)"
    $needInstall += 'opencode'
} else {
    Write-Ok "OpenCode CLI $($oc.Version)  $($oc.Path)"
}

# ---- Build-only note -------------------------------------------------------
if (Get-Command bun -ErrorAction SilentlyContinue) {
    Write-Info "Bun: present (build-only; NOT required for FinSight runtime)"
} else {
    Write-Info "Bun: not present (build-only; NOT required for FinSight runtime)"
}

# ---- Install missing -------------------------------------------------------
if ($needInstall.Count -eq 0) {
    Write-Info ""
    Write-Info "[RESULT] PASS - all runtime prerequisites satisfied."
    exit 0
}

if ($CheckOnly) {
    Write-Info ""
    Write-Info ("[RESULT] FAIL - missing/outdated: " + ($needInstall -join ', '))
    Write-Info "Run without -CheckOnly to install: powershell -ExecutionPolicy Bypass -File .\Install-Environment.ps1"
    exit 1
}

$installFailed = $false
if ($needInstall -contains 'node') {
    Write-Info ""
    Write-Info "[1/3] Installing Node.js LTS via winget ..."
    if (-not (Invoke-WingetInstall 'OpenJS.NodeJS.LTS' 'Node.js')) { $installFailed = $true }
    Refresh-Path
}
if ($needInstall -contains 'python') {
    Write-Info ""
    Write-Info "[2/3] Installing Python 3.12 via winget ..."
    if (-not (Invoke-WingetInstall 'Python.Python.3.12' 'Python 3.12')) { $installFailed = $true }
    Refresh-Path
}
if ($needInstall -contains 'opencode') {
    Write-Info ""
    Write-Info "[3/3] Installing OpenCode CLI v2 via npm (@opencode/cli) ..."
    $npmNow = Get-NpmInfo
    if (-not $npmNow) {
        Write-Fail "npm is not available; install Node.js first, reopen terminal, then rerun this script."
        $installFailed = $true
    } else {
        $oldEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & npm install -g @opencode/cli 2>&1 | ForEach-Object { Write-Host ("     " + $_) }
        $npmCode = $LASTEXITCODE
        $ErrorActionPreference = $oldEap
        if ($npmCode -ne 0) {
            Write-Fail "npm install -g @opencode/cli failed (exit=$npmCode)"
            $installFailed = $true
        }
        Refresh-Path
    }
}

# ---- Re-check after install ------------------------------------------------
Refresh-Path
Write-Info ""
Write-Info "== Post-install verification =="
$node2 = Get-NodeInfo
$npm2 = Get-NpmInfo
$py2 = Get-PythonInfo
$oc2 = Get-OpenCodeInfo
$missing = @()
if (-not $node2 -or $node2.Major -lt $NodeMinMajor) { Write-Fail "Node.js still not satisfied"; $missing += 'node' } else { Write-Ok "Node.js v$($node2.Version)" }
if (-not $npm2) { Write-Fail "npm still not satisfied"; $missing += 'npm' } else { Write-Ok "npm $($npm2.Version)" }
if (-not $py2) { Write-Fail "Python still not satisfied (PATH may need a new terminal)"; $missing += 'python' } else { Write-Ok "Python $($py2.Version)" }
if (-not $oc2 -or $oc2.Major -lt $OpenCodeMinMajor) { Write-Fail "OpenCode CLI still not satisfied"; $missing += 'opencode' } else { Write-Ok "OpenCode CLI $($oc2.Version)" }

Write-Info ""
if ($missing.Count -gt 0 -or $installFailed) {
    if ($missing.Count -gt 0) { Write-Info ("[RESULT] FAIL - unresolved: " + ($missing -join ', ')) }
    else { Write-Info "[RESULT] FAIL - one or more installers failed; see errors above." }
    Write-Info "Tip: close and reopen the terminal after installing system tools, then rerun with -CheckOnly."
    exit 1
}
Write-Info "[RESULT] PASS - external runtime ready."
Write-Info "Next: powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1"
exit 0
