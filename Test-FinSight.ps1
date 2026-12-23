<#
.SYNOPSIS
  FinSight smoke test and evidence collector (cross-machine / clean-machine verification).

.DESCRIPTION
  Non-destructive checks on an extracted release package:
    1. package integrity   MANIFEST.json fileHashes (SHA256) + 0 leaked .py in manifest
    2. layered readiness   Check-Environment.ps1 -Json (L1-L5)
    3. compiled runtime    runtime/python/finsight-py.exe --help / freshness / market.cli status
    4. Node routing        route-intent.mjs --matrix
    5. entry route         entry.mjs --task "<Task>" --route-only (when -Task is supplied)
    6. optional research   entry.mjs --task "<Task>" (when -Task + -ExecuteResearch; needs API keys)

  Writes a JSON evidence report (default: data/test-reports/finsight-smoke-<timestamp>.json).
  Exit code: 0 = PASS or PASS_WITH_WARNINGS, 1 = FAIL.

.PARAMETER OutFile
  Evidence JSON path. Default: data/test-reports/finsight-smoke-<yyyyMMdd-HHmmss>.json

.PARAMETER Task
  Natural-language research task used for entry.mjs route check (or full research with -ExecuteResearch).

.PARAMETER ExecuteResearch
  With -Task: run the full research pipeline instead of --route-only. Requires network + API keys.

.PARAMETER SkipManifest
  Skip the MANIFEST.json SHA256 check (e.g. when testing after research data was written).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1 -Task "<research task>" -ExecuteResearch

.NOTES
  ASCII-only on purpose (Windows PowerShell 5.1 ANSI decoding).
#>
[CmdletBinding()]
param(
    [string]$OutFile,
    [string]$Task,
    [switch]$ExecuteResearch,
    [switch]$SkipManifest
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
    throw "Cannot locate FinSight project root (need pyproject.toml + VERSION)"
}

$root = Resolve-ProjectRoot
$script:checks = New-Object System.Collections.Generic.List[object]

function Add-Check {
    param([string]$Id, [string]$Status, [string]$Detail, [string]$Evidence = '')
    if ($Evidence.Length -gt 2000) { $Evidence = $Evidence.Substring(0, 2000) + '...' }
    $script:checks.Add([pscustomobject]@{ id = $Id; status = $Status; detail = $Detail; evidence = $Evidence })
}

function Invoke-Native {
    param([string]$Exe, [string[]]$Arguments = @())
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $out = @()
    $code = 1
    try {
        $out = & $Exe @Arguments 2>&1
        $code = $LASTEXITCODE
    } catch {
        $out = @($_.Exception.Message)
        $code = 1
    } finally {
        $ErrorActionPreference = $oldEap
    }
    $text = (($out | ForEach-Object { "$_" }) -join "`n").Trim()
    return [pscustomobject]@{ ExitCode = $code; Output = $text }
}

function Get-FirstLine {
    param([string]$Text)
    if (-not $Text) { return '' }
    return (($Text -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 1).Trim()
}

function Get-Tail {
    param([string]$Text, [int]$Max = 400)
    if (-not $Text) { return '' }
    $one = ($Text -replace "`r?`n", ' | ').Trim()
    if ($one.Length -gt $Max) { return $one.Substring(0, $Max) + '...' }
    return $one
}

function Parse-JsonLoose {
    param([string]$Text)
    if (-not $Text) { return $null }
    $start = $Text.IndexOf('{')
    $end = $Text.LastIndexOf('}')
    if ($start -lt 0 -or $end -le $start) { return $null }
    try { return ($Text.Substring($start, $end - $start + 1) | ConvertFrom-Json) } catch { return $null }
}

# ---- environment snapshot ---------------------------------------------------
$osText = ''
try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    $osText = "$($os.Caption) build $($os.BuildNumber)"
} catch { $osText = [Environment]::OSVersion.VersionString }

$envInfo = [ordered]@{
    timestamp     = (Get-Date).ToString('o')
    computer      = $env:COMPUTERNAME
    os            = $osText
    architecture  = $env:PROCESSOR_ARCHITECTURE
    powershell    = $PSVersionTable.PSVersion.ToString()
    node          = Get-FirstLine (Invoke-Native 'node' @('--version')).Output
    npm           = Get-FirstLine (Invoke-Native 'npm' @('--version')).Output
    python        = Get-FirstLine (Invoke-Native 'python' @('--version')).Output
    opencode      = Get-FirstLine (Invoke-Native 'opencode' @('--version')).Output
    root          = $root
    task          = $Task
    execute_research = [bool]$ExecuteResearch
}

# ---- 1. MANIFEST integrity + package hygiene --------------------------------
if ($SkipManifest) {
    Add-Check 'manifest-sha256' 'SKIP' 'skipped by -SkipManifest'
} else {
    $manifestPath = Join-Path $root 'MANIFEST.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        Add-Check 'manifest-sha256' 'FAIL' 'MANIFEST.json missing'
    } else {
        try {
            $manifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
            if (-not $manifest.fileHashes) {
                Add-Check 'manifest-sha256' 'FAIL' 'MANIFEST.json has no fileHashes'
            } else {
                $checked = 0
                $mismatch = 0
                $missing = 0
                $mutableSkipped = 0
                $bad = New-Object System.Collections.Generic.List[string]
                foreach ($prop in $manifest.fileHashes.PSObject.Properties) {
                    $rel = [string]$prop.Name
                    $expected = ([string]$prop.Value).ToLowerInvariant()
                    if ($rel -eq 'data/research/archive/index.jsonl') { $mutableSkipped++; continue }
                    $full = Join-Path $root ($rel -replace '/', '\')
                    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
                        $missing++
                        if ($bad.Count -lt 8) { $bad.Add("missing:$rel") }
                        continue
                    }
                    $actual = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant()
                    $checked++
                    if ($actual -ne $expected) {
                        $mismatch++
                        if ($bad.Count -lt 8) { $bad.Add("mismatch:$rel") }
                    }
                }
                $detail = "checked=$checked skipped_mutable=$mutableSkipped mismatch=$mismatch missing=$missing"
                if ($mismatch -eq 0 -and $missing -eq 0) {
                    Add-Check 'manifest-sha256' 'PASS' $detail
                } else {
                    Add-Check 'manifest-sha256' 'FAIL' $detail ($bad -join '; ')
                }
            }
            $fileList = @($manifest.fileList)
            $pyCount = @($fileList | Where-Object { $_ -like '*.py' }).Count
            if ($pyCount -eq 0) {
                Add-Check 'package-no-py' 'PASS' ("manifest files=$($fileList.Count); .py=0")
            } else {
                Add-Check 'package-no-py' 'FAIL' ("manifest contains $pyCount .py file(s)")
            }
        } catch {
            Add-Check 'manifest-sha256' 'FAIL' ("MANIFEST.json error: " + $_.Exception.Message)
        }
    }
}

# ---- 2. layered environment check -------------------------------------------
$checkScript = Join-Path $root 'Check-Environment.ps1'
if (-not (Test-Path -LiteralPath $checkScript -PathType Leaf)) {
    Add-Check 'check-environment' 'FAIL' 'Check-Environment.ps1 missing'
} else {
    $r = Invoke-Native 'powershell' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $checkScript, '-Json')
    $parsed = Parse-JsonLoose $r.Output
    if (-not $parsed) {
        Add-Check 'check-environment' 'FAIL' ("exit=$($r.ExitCode) json parse failed") (Get-Tail $r.Output)
    } else {
        $nonPass = @($parsed.checks | Where-Object { $_.status -ne 'PASS' } | ForEach-Object { "$($_.layer):$($_.name)=$($_.status)" })
        $detail = "verdict=$($parsed.verdict) pass=$($parsed.pass) warn=$($parsed.warn) fail=$($parsed.fail)"
        $status = if ($r.ExitCode -ne 0 -or $parsed.fail -gt 0) { 'FAIL' } elseif ($parsed.warn -gt 0) { 'WARN' } else { 'PASS' }
        Add-Check 'check-environment' $status $detail (($nonPass | Select-Object -First 12) -join '; ')
    }
}

# ---- 3. compiled Python runtime probes --------------------------------------
$pyExe = Join-Path $root 'runtime\python\finsight-py.exe'
if (-not (Test-Path -LiteralPath $pyExe -PathType Leaf)) {
    Add-Check 'python-runtime' 'FAIL' 'runtime/python/finsight-py.exe missing'
} else {
    $oldRoot = $env:FINSIGHT_ROOT
    $env:FINSIGHT_ROOT = $root
    try {
        $r = Invoke-Native $pyExe @('--help')
        $status = if ($r.ExitCode -eq 0) { 'PASS' } else { 'FAIL' }
        Add-Check 'py-dispatcher-help' $status ("exit=$($r.ExitCode)") (Get-Tail $r.Output)

        $today = Get-Date -Format 'yyyyMMdd'
        $r = Invoke-Native $pyExe @('driver/calculation/py/freshness.py', $today)
        $status = if ($r.ExitCode -eq 0) { 'PASS' } else { 'FAIL' }
        Add-Check 'py-freshness' $status ("exit=$($r.ExitCode)") (Get-Tail $r.Output)

        $r = Invoke-Native $pyExe @('-m', 'market.cli', 'status')
        $status = if ($r.ExitCode -eq 0) { 'PASS' } else { 'FAIL' }
        Add-Check 'py-market-status' $status ("exit=$($r.ExitCode)") (Get-Tail $r.Output)
    } finally {
        if ($null -eq $oldRoot) { Remove-Item Env:FINSIGHT_ROOT -ErrorAction SilentlyContinue }
        else { $env:FINSIGHT_ROOT = $oldRoot }
    }
}

# ---- 4. Node route intent matrix --------------------------------------------
$routeScript = Join-Path $root 'system\aios-core\route-intent.mjs'
if (-not (Test-Path -LiteralPath $routeScript -PathType Leaf)) {
    Add-Check 'route-intent-matrix' 'FAIL' 'system/aios-core/route-intent.mjs missing'
} else {
    $r = Invoke-Native 'node' @($routeScript, '--matrix')
    $ok = ($r.ExitCode -eq 0) -and ($r.Output -match 'PASS')
    $status = if ($ok) { 'PASS' } else { 'FAIL' }
    Add-Check 'route-intent-matrix' $status ("exit=$($r.ExitCode)") ((($r.Output -split "`r?`n") | Select-Object -Last 2) -join ' | ')
}

# ---- 5/6. entry route-only or full research ---------------------------------
$entryScript = Join-Path $root 'driver\interfaces\entry.mjs'
$entryArgs = @()
if (-not $Task) {
    Add-Check 'entry-route-only' 'SKIP' 'no -Task supplied (see CROSS-MACHINE-TEST.md)'
} elseif (-not (Test-Path -LiteralPath $entryScript -PathType Leaf)) {
    Add-Check 'entry-route-only' 'FAIL' 'driver/interfaces/entry.mjs missing'
} elseif (-not $ExecuteResearch) {
    $r = Invoke-Native 'node' (@($entryScript, '--task', $Task, '--route-only'))
    $j = Parse-JsonLoose $r.Output
    if ($r.ExitCode -eq 0 -and $j -and $j.ok -eq $true) {
        Add-Check 'entry-route-only' 'PASS' ("route=$($j.route) route_exit=0") (Get-Tail $r.Output)
    } else {
        Add-Check 'entry-route-only' 'FAIL' ("exit=$($r.ExitCode)") (Get-Tail $r.Output)
    }
} else {
    $testDir = Join-Path $root 'data\test-reports'
    if (-not (Test-Path -LiteralPath $testDir)) { New-Item -ItemType Directory -Path $testDir -Force | Out-Null }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $researchLog = Join-Path $testDir ("research-$stamp.log")
    $r = Invoke-Native 'node' (@($entryScript, '--task', $Task))
    [System.IO.File]::WriteAllText($researchLog, $r.Output, (New-Object System.Text.UTF8Encoding($false)))
    $j = Parse-JsonLoose $r.Output
    if (-not $j) {
        Add-Check 'research-run' 'FAIL' ("exit=$($r.ExitCode) json parse failed; log=$researchLog") (Get-Tail $r.Output)
    } else {
        $statusName = [string]$j.status
        $detail = "exit=$($r.ExitCode) status=$statusName route=$($j.route) runId=$($j.runId) report=$($j.report)"
        $status = if ($r.ExitCode -ne 0 -or $statusName -eq 'BLOCKED' -or $statusName -eq 'FAILED') { 'FAIL' } elseif ($statusName -eq 'PASS') { 'PASS' } elseif ($statusName) { 'WARN' } else { 'PASS' }
        Add-Check 'research-run' $status $detail ("log=$researchLog; warnings=" + (($j.warnings | ForEach-Object { "$_" }) -join '; '))
    }
}

# ---- report -----------------------------------------------------------------
$passCount = @($script:checks | Where-Object { $_.status -eq 'PASS' }).Count
$warnCount = @($script:checks | Where-Object { $_.status -eq 'WARN' }).Count
$failCount = @($script:checks | Where-Object { $_.status -eq 'FAIL' }).Count
$skipCount = @($script:checks | Where-Object { $_.status -eq 'SKIP' }).Count
$verdict = if ($failCount -gt 0) { 'FAIL' } elseif ($warnCount -gt 0) { 'PASS_WITH_WARNINGS' } else { 'PASS' }

if (-not $OutFile) {
    $dir = Join-Path $root 'data\test-reports'
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $OutFile = Join-Path $dir ("finsight-smoke-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
} else {
    $fullOut = $OutFile
    if (-not [System.IO.Path]::IsPathRooted($fullOut)) { $fullOut = Join-Path $root $fullOut }
    $outDir = Split-Path -Parent $fullOut
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
    $OutFile = $fullOut
}

$report = [ordered]@{
    tool        = 'Test-FinSight.ps1'
    version     = '1.0'
    generated_at = (Get-Date).ToString('o')
    verdict     = $verdict
    counts      = [ordered]@{ pass = $passCount; warn = $warnCount; fail = $failCount; skip = $skipCount }
    environment = $envInfo
    checks      = $script:checks
}
[System.IO.File]::WriteAllText($OutFile, ($report | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))

Write-Host '== FinSight smoke test =='
Write-Host ("Root: " + $root)
foreach ($c in $script:checks) {
    $line = "  [$($c.status)] $($c.id) - $($c.detail)"
    if ($c.status -eq 'PASS') { Write-Host $line -ForegroundColor Green }
    elseif ($c.status -eq 'WARN' -or $c.status -eq 'SKIP') { Write-Host $line -ForegroundColor Yellow }
    else { Write-Host $line -ForegroundColor Red }
}
Write-Host ''
$color = if ($verdict -eq 'PASS') { 'Green' } elseif ($verdict -eq 'PASS_WITH_WARNINGS') { 'Yellow' } else { 'Red' }
Write-Host ("[RESULT] $verdict  (PASS=$passCount WARN=$warnCount FAIL=$failCount SKIP=$skipCount)") -ForegroundColor $color
Write-Host ("Evidence: " + $OutFile)
if ($failCount -gt 0) { exit 1 }
exit 0
