# release/scripts/launcher-install/uninstall-finsight.ps1
# FinSight program uninstaller (preview by default; -Apply executes).
# Modes:
#   normal : remove program files + .venv, KEEP user data (data/, config/secrets/)
#   -Full  : remove program files + .venv + user data (data/, config/secrets/, logs/), needs double confirm
# Never touches system-level Node.js / Python / OpenCode CLI / global OpenCode credentials.
# Usage:
#   powershell -ExecutionPolicy Bypass -File Uninstall-FinSight.ps1                 # plan only
#   powershell -ExecutionPolicy Bypass -File Uninstall-FinSight.ps1 -Apply          # normal uninstall
#   powershell -ExecutionPolicy Bypass -File Uninstall-FinSight.ps1 -Full -Apply    # full uninstall (confirm)
#   powershell -ExecutionPolicy Bypass -File Uninstall-FinSight.ps1 -Apply -KeepVenv

param(
    [switch]$Plan,
    [switch]$Apply,
    [switch]$KeepVenv,
    [switch]$Full,
    [string]$Root = ""
)

$ErrorActionPreference = "Stop"
$script:logLines = New-Object System.Collections.Generic.List[string]
function Log($m) { $script:logLines.Add($m); Write-Host $m }
function Step($n, $m) { Write-Host "[$n] $m" -ForegroundColor Cyan; $script:logLines.Add("[$n] $m") }
function Ok($m) { Write-Host ("    OK  " + $m) -ForegroundColor Green; $script:logLines.Add("OK  $m") }
function Warn2($m) { Write-Host ("    !!  " + $m) -ForegroundColor Yellow; $script:logLines.Add("!!  $m") }
function Die($m) { Write-Host ("    XX  " + $m) -ForegroundColor Red; $script:logLines.Add("XX  $m"); exit 1 }

$launcherDir = $PSScriptRoot
$projectRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $launcherDir))
if ($Root) { $projectRoot = (Resolve-Path -LiteralPath $Root).Path }
if (-not $Apply) { $Plan = $true }
$modeLabel = if ($Plan) { 'PLAN (no changes)' } elseif ($Full) { 'APPLY FULL' } else { 'APPLY NORMAL' }
Write-Host ("== FinSight uninstaller (" + $modeLabel + ") ==") -ForegroundColor Cyan
Log ("mode=" + $modeLabel + " root=" + $projectRoot)

$manifestPath = Join-Path $projectRoot "MANIFEST.json"
if (-not (Test-Path -LiteralPath $manifestPath)) { Die ("Missing MANIFEST.json: " + $manifestPath) }
if (Test-Path -LiteralPath (Join-Path $projectRoot ".git")) { Die "Refusing to uninstall inside a git working tree (.git present)" }

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$list = @($manifest.fileList)
if (-not $list -or $list.Count -eq 0) { Die "MANIFEST.json has no fileList; cannot safely uninstall" }

$keepPrefixes = @('data/', 'config/secrets/')
function Test-KeepPath($rel) {
    foreach ($p in $keepPrefixes) { if ($rel.StartsWith($p)) { return $true } }
    return $false
}

# ---- collect targets -------------------------------------------------------
$targets = New-Object System.Collections.Generic.List[string]
$kept = 0
foreach ($relRaw in $list) {
    $rel = ([string]$relRaw).Replace('\', '/')
    $keep = (-not $Full) -and (Test-KeepPath $rel)
    if ($keep) { $kept++; continue }
    $targetPath = Join-Path $projectRoot ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $targetPath -PathType Leaf) { $targets.Add($targetPath) }
}
$targets.Add($manifestPath)

# extra trees: program dirs (+ user data dirs in Full mode)
$programDirs = @('driver', 'system', 'analysts', 'release', 'webui', '.opencode', 'logs', 'runtime')
$userDirs = @('data', 'config')
$cfgDir = Join-Path $projectRoot 'config'
$venvDir = Join-Path $projectRoot '.venv'
$removeVenv = (-not $KeepVenv) -and (Test-Path -LiteralPath $venvDir)

$dirPlan = New-Object System.Collections.Generic.List[string]
foreach ($d in $programDirs) {
    $p = Join-Path $projectRoot $d
    if ($d -eq 'logs' -and $Full) { $dirPlan.Add($p) }
    elseif (Test-Path -LiteralPath $p) { $dirPlan.Add($p) }
}
foreach ($d in $userDirs) {
    $p = Join-Path $projectRoot $d
    if (-not (Test-Path -LiteralPath $p)) { continue }
    if ($Full) { $dirPlan.Add($p) }
    elseif ($d -eq 'data') { $dirPlan.Add('KEEP:' + $p) }
    elseif ($d -eq 'config') { $dirPlan.Add('CFG:' + $p) }
}
if ($removeVenv) { $dirPlan.Add($venvDir) }

$dataFiles = @()
if (Test-Path -LiteralPath (Join-Path $projectRoot 'data')) {
    $dataFiles = @(Get-ChildItem -LiteralPath (Join-Path $projectRoot 'data') -Recurse -File -ErrorAction SilentlyContinue)
}
$secretsDir = Join-Path $projectRoot 'config\secrets'
$secretFiles = @()
if (Test-Path -LiteralPath $secretsDir) {
    $secretFiles = @(Get-ChildItem -LiteralPath $secretsDir -Recurse -File -ErrorAction SilentlyContinue)
}

Step "1/5" "Uninstall scope"
Write-Host ("    root          : " + $projectRoot)
Write-Host ("    mode          : " + $(if ($Full) { 'FULL (program + user data)' } else { 'NORMAL (keep user data)' }))
Write-Host ("    program files : " + $targets.Count + " (from MANIFEST.json)")
Write-Host ("    kept data/secret entries: " + $kept)
if ($Full) {
    Write-Host ("    user data dirs to delete : data (" + $dataFiles.Count + " files), config/secrets (" + $secretFiles.Count + " files), history, logs")
    Write-Host ("    user data paths          : " + (Join-Path $projectRoot 'data') + " ; " + $secretsDir + " ; " + (Join-Path $projectRoot 'history'))
} else {
    Write-Host ("    keep (user data)         : data/ (" + $dataFiles.Count + " files), config/secrets/ (" + $secretFiles.Count + " files), history/")
}
if ($removeVenv) { Write-Host "    .venv         : will be removed (use -KeepVenv to keep)" } else { Write-Host "    .venv         : kept (absent or -KeepVenv)" }
Write-Host "    not touched   : system Node.js / Python / OpenCode CLI / global OpenCode credentials"

if ($Plan) {
    Write-Host ""
    Write-Host "Plan only (no changes). Use -Apply for normal uninstall, or -Full -Apply for full uninstall." -ForegroundColor Cyan
    Write-Host "Uninstall complete (plan)."
    exit 0
}

if ($Full) {
    Write-Host ""
    Write-Host "FULL uninstall will permanently delete program files AND user data (research reports, archives, config/secrets, .venv)." -ForegroundColor Yellow
    $ans = Read-Host "Type DELETE ALL to confirm full uninstall"
    if ($ans -cne 'DELETE ALL') {
        Write-Host "Full uninstall cancelled (confirmation text did not match)." -ForegroundColor Yellow
        exit 1
    }
}

# ---- stop services ---------------------------------------------------------
Step "2/5" "Stop FinSight processes"
$stopScript = Join-Path $projectRoot 'system\runtime\launcher\stop.ps1'
if (Test-Path -LiteralPath $stopScript) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & powershell -NoProfile -ExecutionPolicy Bypass -File $stopScript -All 2>&1 | ForEach-Object { Write-Host ("    " + $_) }
    $ErrorActionPreference = $oldEap
    Ok "stop.ps1 -All invoked"
} else {
    Warn2 "stop.ps1 not present; skipped process stop"
}

# ---- remove program files --------------------------------------------------
Step "3/5" "Remove program files"
$removed = 0
$failedRemoves = 0
foreach ($f in $targets) {
    try { Remove-Item -LiteralPath $f -Force -ErrorAction Stop; $removed++ }
    catch { Warn2 ("cannot remove (maybe in use): " + $f + " :: " + $_.Exception.Message); $failedRemoves++ }
}
Ok ("removed manifest program files " + $removed + "/" + $targets.Count)
if ($failedRemoves -gt 0) { Warn2 ("failed removes: " + $failedRemoves) }

foreach ($name in $programDirs) {
    $p = Join-Path $projectRoot $name
    if (Test-Path -LiteralPath $p) {
        Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if ($Full) {
    foreach ($name in @('data', 'config', 'logs', 'history')) {
        $p = Join-Path $projectRoot $name
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }
    }
} else {
    # normal: remove config except config/secrets
    if (Test-Path -LiteralPath $cfgDir) {
        foreach ($item in @(Get-ChildItem -LiteralPath $cfgDir -Force -ErrorAction SilentlyContinue)) {
            if ($item.FullName -eq $secretsDir -or $item.FullName.StartsWith($secretsDir + '\')) { continue }
            Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
foreach ($f in @(Get-ChildItem -LiteralPath $projectRoot -File -Force -ErrorAction SilentlyContinue)) {
    Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue
}
if ($removeVenv) {
    if (Test-Path -LiteralPath $venvDir) {
        Remove-Item -LiteralPath $venvDir -Recurse -Force -ErrorAction SilentlyContinue
        if (-not (Test-Path -LiteralPath $venvDir)) { Ok "removed .venv" } else { Warn2 "could not fully remove .venv (delete manually)" }
    }
}

# ---- verify data protection / residuals -----------------------------------
Step "4/5" "Verify data protection and residuals"
$remaining = @(Get-ChildItem -LiteralPath $projectRoot -Recurse -Force -ErrorAction SilentlyContinue)
$remainingFiles = @($remaining | Where-Object { -not $_.PSIsContainer })
$unexpected = @()
foreach ($item in $remaining) {
    $rel = $item.FullName.Substring($projectRoot.Length).TrimStart('\').Replace('\', '/')
    if ($rel -eq '') { continue }
    if ($Full) {
        if ($KeepVenv -and ($rel -eq '.venv' -or $rel.StartsWith('.venv/'))) { continue }
        $unexpected += $rel; continue
    }
    $allowed = ($rel -eq 'data' -or $rel.StartsWith('data/') -or $rel -eq 'history' -or $rel.StartsWith('history/') -or $rel -eq 'config' -or $rel -eq 'config/secrets' -or $rel.StartsWith('config/secrets/'))
    if ($KeepVenv -and ($rel -eq '.venv' -or $rel.StartsWith('.venv/'))) { $allowed = $true }
    if (-not $allowed) { $unexpected += $rel }
}
$residualOk = ($unexpected.Count -eq 0)
if ($Full) {
    Ok ("remaining entries after full uninstall: " + $remainingFiles.Count + " files")
} else {
    $dataCount = 0; $secretCount = 0
    if (Test-Path -LiteralPath (Join-Path $projectRoot 'data')) { $dataCount = @(Get-ChildItem -LiteralPath (Join-Path $projectRoot 'data') -Recurse -File -ErrorAction SilentlyContinue).Count }
    if (Test-Path -LiteralPath $secretsDir) { $secretCount = @(Get-ChildItem -LiteralPath $secretsDir -Recurse -File -ErrorAction SilentlyContinue).Count }
    Ok ("kept user data: data/=" + $dataCount + " files, config/secrets/=" + $secretCount + " files")
}
if ($residualOk) { Ok "residual check: clean" } else { Warn2 ("residual check: " + $unexpected.Count + " unexpected entries: " + (($unexpected | Select-Object -First 5) -join ', ')) }

# ---- uninstall log ---------------------------------------------------------
Step "5/5" "Uninstall log"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logPath = Join-Path $env:TEMP ("finsight-uninstall-" + $stamp + ".log")
$script:logLines.Add("residual_ok=" + $residualOk)
$script:logLines.Add("unexpected=" + (($unexpected | Select-Object -First 20) -join ', '))
[System.IO.File]::WriteAllLines($logPath, $script:logLines, (New-Object System.Text.UTF8Encoding($false)))
Ok ("log written: " + $logPath)

Write-Host ""
if ($residualOk) {
    Write-Host ("Uninstall complete (" + $(if ($Full) { 'FULL' } else { 'NORMAL' }) + "). Residual check PASS.") -ForegroundColor Green
    exit 0
}
Write-Host "Uninstall finished with residual warnings; see log above." -ForegroundColor Yellow
exit 1
