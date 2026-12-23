<#
.SYNOPSIS
  run-daily-chain.ps1 - one-shot daily chain: collect -> analyze -> render.

.DESCRIPTION
  Why (REQ-FIN-003 / L5): the finance office needs ONE scheduled entry that keeps
  BOTH the raw JSONL and the rendered input package fresh. The legacy
  `dailybrief-*` layout (5 tasks, 30-project paths) split collection but never
  produced `market-state` / `finance-analysis-input.md`.

  Steps (each logs its exit code; a failure does not stop later steps):
    1. scripts\run-collect.ps1        (EastMoney: index-history -> breadth -> treasury -> macro)
    2. market.cli sync-*              (Tushare Parquet: daily / stk_limit / daily_basic / moneyflow / index_daily)
    3. python driver\interfaces\cli\cli.py analyze      --date <data day> --force
    4. python driver\interfaces\cli\cli.py render       --date <data day> --force
    5. (optional -WithReport) fs_report.mjs            --date <data day> --skip-script
    6. node driver\maintenance\backbone.mjs sync --quick (refresh memory snapshot + SHA256 baseline)

  Data day = `trade_date` of the newest `market_level` row in data\market\data-status.jsonl
  (so a run after midnight / on a weekend still targets the last real session).

  Log: data\logs\daily-chain-<yyyy-MM-dd>.log
  Exit code = number of failed steps (0 = all OK), same contract as run-task.ps1.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-daily-chain.ps1

.NOTES
  Version V0.01 | 2026-10-20 | 31-finance | ASCII-only on purpose (PS 5.1 ANSI decoding)
#>
[CmdletBinding()]
param(
    [string]$Date,          # optional override: YYYY-MM-DD
    [switch]$SkipCollect,
    # Optional AI report stage (reads analysts/skills/viewpoint-* + viewpoints.md).
    # Default off: scheduled task keeps collect/analyze/render; pass -WithReport for the full chain.
    [switch]$WithReport
)

$ErrorActionPreference = 'Continue'
$projectRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))  # V3 C1: ROOT
$driverRoot = Join-Path $projectRoot 'driver'
$dataRoot = Join-Path $projectRoot 'data'
$configRoot = Join-Path $projectRoot 'config'             # defaults/schemas/examples/secrets
$logDir = Join-Path $dataRoot 'logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$logFile = Join-Path $logDir ("daily-chain-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd'))

function Write-Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    # Keep OSC 8 hyperlinks on the TUI stream, but write plain text (no escape codes) to the log file.
    $plain = [regex]::Replace($line, '\x1b\]8;;.*?\x1b\\', '')
    Add-Content -LiteralPath $logFile -Value $plain -Encoding UTF8
    Write-Host $line
}

function Get-LastTradeDay {
    <# Newest trade_date in data-status.jsonl (market_level row); fallback = today. #>
    $p = Join-Path $dataRoot 'market\data-status.jsonl'
    if (-not (Test-Path -LiteralPath $p)) { return (Get-Date -Format 'yyyy-MM-dd') }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $last = $null
    foreach ($ln in [System.IO.File]::ReadAllLines($p, $utf8)) {
        if ([string]::IsNullOrWhiteSpace($ln)) { continue }
        try { $o = $ln | ConvertFrom-Json } catch { continue }
        if ($o.trade_date) { $last = [string]$o.trade_date }
    }
    if ($last -match '^\d{4}-\d{2}-\d{2}$') { return $last }
    return (Get-Date -Format 'yyyy-MM-dd')
}

$failed = 0
$prevSkipBaseline = $env:FINSIGHT_SKIP_BASELINE
$env:FINSIGHT_SKIP_BASELINE = '1'   # child collect/sync must not refresh baseline; step 6 refreshes once after all data steps
Write-Log "=== daily-chain start ==="

$venvRoot = $projectRoot
$venvPy = Join-Path $venvRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $venvPy)) { $venvPy = Join-Path $venvRoot '.venv/bin/python' }
$compiledPy = Join-Path $projectRoot 'runtime\python\finsight-py.exe'
$py = if ($env:FINSIGHT_PY) { $env:FINSIGHT_PY } elseif (Test-Path -LiteralPath $compiledPy) { $compiledPy } elseif (Test-Path -LiteralPath $venvPy) { $venvPy } else { 'python' }
if (-not $env:FINSIGHT_ROOT) { $env:FINSIGHT_ROOT = $projectRoot }
if (-not $env:FINSIGHT_PY) { $env:FINSIGHT_PY = $py }
$cli = Join-Path $driverRoot 'interfaces\cli\cli.py'
$env:PYTHONPATH = (@($projectRoot, (Join-Path $driverRoot 'calculation'), (Join-Path $driverRoot 'acquisition'), (Join-Path $driverRoot 'pipeline'), (Join-Path $driverRoot 'pipeline\backend'), (Join-Path $driverRoot 'interfaces\cli')) -join ';') + (';' + $env:PYTHONPATH)
Write-Log ("python: {0}" -f $py)

# ---- step 1: collect (EastMoney, PowerShell) -------------------------------
# NOTE: the data day must be resolved AFTER collect -- collect is what advances
# `trade_date` in data-status.jsonl. Resolving it earlier pins the whole chain to
# yesterday even though today's data was just written (observed 2026-10-20).
if ($SkipCollect) {
    Write-Log "step1 collect: SKIPPED (-SkipCollect)"
} else {
    $collect = Join-Path $driverRoot 'acquisition\scripts\run-collect.ps1'
    Write-Log ("step1 collect: {0}" -f $collect)
    $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $collect 2>&1
    $code = $LASTEXITCODE
    foreach ($l in @($out)) { Write-Log ("    " + [string]$l) }
    if ($code -ne 0) { $failed++; Write-Log ("step1 collect: FAIL exit={0}" -f $code) }
    else { Write-Log "step1 collect: OK" }
}

$day = if ($Date) { $Date } else { Get-LastTradeDay }
Write-Log ("data day: {0}" -f $day)

# ---- step 2: Tushare sync (Parquet layer) ----------------------------------
# Why (FIN-187): collect only refreshes the EastMoney layer (market-level /
# index-history / treasury / macro). Without this step the Tushare Parquet layer
# silently freezes at the last manual run, so breadth/industry/valuation/moneyflow
# stay one or more days stale -> "input data is stale" even when collect was green.
# Window = last 45 calendar days ending at the data day (long holidays / multi-week
# downtime included). A 7-day window lost the older gap after collect jumped ahead
# (FIN-R27: data 11-27 -> 12-14 with 12 missing sessions, only last 6 were in window).
# Already-synced dates are skipped by the sync layer, so the wider window costs nothing
# when current.
$endYmd = $day.Replace('-', '')
$startYmd = ([datetime]::ParseExact($day, 'yyyy-MM-dd', $null).AddDays(-45)).ToString('yyyyMMdd')
$syncCmds = @(
    @{ name = 'sync-daily';       args = @('--start', $startYmd, '--end', $endYmd) },
    @{ name = 'sync-stk-limit';   args = @('--start', $startYmd, '--end', $endYmd) },
    @{ name = 'sync-daily-basic'; args = @('--start', $startYmd, '--end', $endYmd) },
    @{ name = 'sync-moneyflow';   args = @('--start', $startYmd, '--end', $endYmd) },
    @{ name = 'sync-index-daily'; args = @('--codes', '000001.SH,399001.SZ,399006.SZ', '--start', $startYmd, '--end', $endYmd) }
)

# No token -> the whole Parquet layer is unavailable; that is a SKIP, not a failure
$envFile = Join-Path $configRoot 'secrets\.env'   # config/secrets/.env (local, protected, not packaged)
$hasToken = $false
if ($env:TUSHARE_TOKEN) { $hasToken = $true }
elseif (Test-Path -LiteralPath $envFile) {
    foreach ($ln in [System.IO.File]::ReadAllLines($envFile, (New-Object System.Text.UTF8Encoding($false)))) {
        if ($ln -match '^\s*TUSHARE_TOKEN\s*=\s*\S+') { $hasToken = $true; break }
    }
}
if (-not $hasToken) {
    Write-Log "step2 tushare-sync: SKIP (no TUSHARE_TOKEN in env or config/secrets/.env)"
} else {
    Push-Location $projectRoot
    try {
        foreach ($c in $syncCmds) {
            $out = & $py -m market.cli $c.name @($c.args) 2>&1
            $code = $LASTEXITCODE
            $tail = (@($out) | Select-Object -Last 1) -join ' '
            if ($code -ne 0) { $failed++; Write-Log ("step2 {0}: FAIL exit={1} :: {2}" -f $c.name, $code, $tail) }
            else { Write-Log ("step2 {0}: OK :: {1}" -f $c.name, $tail) }
        }
    } finally { Pop-Location }
}

# ---- step 2.5: terminal-state gate (FIN-226 / S7a) -------------------------
# Why: exit code alone cannot prove a sync finished (background wrappers may
# report 1 while `failed=[]`; or 0 while `aborted=true`). Read the persisted
# terminal summary written by `market.cli sync-*` and treat degraded as failure
# of the chain step (but do NOT abort analyse/render: data may still be usable).
foreach ($short in @('fina', 'cashflow')) {
    $tf = Join-Path $logDir ("sync-{0}-last.json" -f $short)
    if (-not (Test-Path -LiteralPath $tf)) {
        Write-Log ("step2.5 {0}: NO-TERMINAL (missing {1}) -> degraded" -f $short, $tf)
        $failed++
        continue
    }
    try {
        $sum = (Get-Content -LiteralPath $tf -Raw -Encoding UTF8) | ConvertFrom-Json
        $bad = ([int]$sum.failed -gt 0) -or ([bool]$sum.aborted)
        if ($bad) {
            $failed++
            Write-Log ("step2.5 {0}: DEGRADED (failed={1} aborted={2} at {3})" -f $short, $sum.failed, $sum.aborted, $sum.finished_at)
        } else {
            Write-Log ("step2.5 {0}: OK (success={1} no_data={2} skipped={3})" -f $short, $sum.success, $sum.no_data, $sum.skipped)
        }
    } catch {
        $failed++
        Write-Log ("step2.5 {0}: BAD-TERMINAL ({1}) -> degraded" -f $short, $_.Exception.Message)
    }
}

# ---- step 3/4: analyze -> render ------------------------------------------
foreach ($cmd in @('analyze', 'render')) {
    $out = & $py $cli $cmd --date $day --force 2>&1
    $code = $LASTEXITCODE
    foreach ($l in @($out)) { Write-Log ("    " + [string]$l) }
    if ($code -ne 0) { $failed++; Write-Log ("step {0}: FAIL exit={1}" -f $cmd, $code) }
    else { Write-Log ("step {0}: OK" -f $cmd) }
}

# ---- step 5 (optional): AI report stage (skills -> flow/macro/value/meta) ----
$prevOutEnc = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

if ($WithReport) {
    $reportScript = Join-Path $driverRoot 'reporting\fs_report.mjs'
    $nodeExe = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
    if (-not $nodeExe -or -not (Test-Path -LiteralPath $reportScript)) {
        $failed++
        Write-Log ("step report: FAIL (node or {0} missing)" -f $reportScript)
    } else {
        Write-Log ("step report: fs_report.mjs --date {0} --skip-script" -f $day)
        $out = & $nodeExe $reportScript --date $day --skip-script 2>&1
        $code = $LASTEXITCODE
        foreach ($l in @($out)) { Write-Log ("    " + [string]$l) }
        if ($code -ne 0) { $failed++; Write-Log ("step report: FAIL exit={0}" -f $code) }
        else { Write-Log "step report: OK" }
    }
}

# ---- step 6: refresh memory snapshot + integrity baseline after legitimate data update ----
$backboneScript = Join-Path $driverRoot 'maintenance\backbone.mjs'
$nodeBaseline = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if ($nodeBaseline -and (Test-Path -LiteralPath $backboneScript)) {
    Write-Log "step backbone: sync --quick (refresh memory snapshot + data-integrity after data update)"
    $out = & $nodeBaseline $backboneScript sync --quick 2>&1
    $code = $LASTEXITCODE
    foreach ($l in @($out)) { Write-Log ("    " + [string]$l) }
    if ($code -ne 0) { $failed++; Write-Log ("step backbone sync: FAIL exit={0}" -f $code) }
    else { Write-Log "step backbone sync: OK" }
} else {
    Write-Log "step backbone sync: SKIP (node or backbone.mjs missing)"
}

# ---- TUI: dated report inventory (Chinese alias + clickable local HTTP links) --
$tuiFiles = Join-Path $driverRoot 'reporting\report-files.mjs'
if (Test-Path -LiteralPath $tuiFiles) {
    & node $tuiFiles --date $day --log $logFile
}
try { [Console]::OutputEncoding = $prevOutEnc } catch { }

if ($null -eq $prevSkipBaseline) { Remove-Item Env:FINSIGHT_SKIP_BASELINE -ErrorAction SilentlyContinue }
else { $env:FINSIGHT_SKIP_BASELINE = $prevSkipBaseline }
Write-Log ("=== daily-chain end (failed={0}) ===" -f $failed)
exit $failed
