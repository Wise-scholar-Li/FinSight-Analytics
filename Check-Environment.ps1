<#
.SYNOPSIS
  FinSight environment and readiness check (layered L1-L5).

.DESCRIPTION
  L1 system runtime : Node.js, npm, Python, OpenCode CLI
  L2 project env    : .venv, locked Python deps, config, OpenCode project config
  L3 program runtime: entry scripts, WebUI archive, data directories
  L4 AI execution   : OpenCode CLI, model credentials
  L5 financial      : driver entries, data source token, report/archive dirs

  Missing API keys / data tokens are reported as WARN (limited features),
  not FAIL. Exit code is 1 only when a required check FAILs.

.PARAMETER Json
  Print the full result as JSON.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Check-Environment.ps1
#>
[CmdletBinding()]
param(
    [switch]$Json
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

$results = New-Object System.Collections.Generic.List[object]
function Add-Result($layer, $name, $status, $detail) {
    $results.Add([pscustomobject]@{ layer = $layer; name = $name; status = $status; detail = $detail })
}

function Get-NodeVersion {
    try {
        $out = (& node -v 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or $out -notmatch 'v?(\d+)\.') { return $null }
        return [pscustomobject]@{ Raw = $out.TrimStart('v'); Major = [int]$Matches[1] }
    } catch { return $null }
}

function Get-PythonInfo {
    $candidates = New-Object System.Collections.Generic.List[object]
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
            if ([int]$Matches[1] -lt 3 -or ([int]$Matches[1] -eq 3 -and [int]$Matches[2] -lt 12)) { continue }
            return [pscustomobject]@{ Exe = $c.Exe; Prefix = $c.Prefix; Version = "$($Matches[1]).$($Matches[2]).$($Matches[3])" }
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
                return [pscustomobject]@{ Path = $p; Major = [int]$Matches[1]; Version = (($out -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 1).Trim() }
            }
        } catch { }
    }
    return $null
}

function Test-EnvKey($envPath, $keyName) {
    if (-not (Test-Path -LiteralPath $envPath)) { return $false }
    $pattern = '^\s*' + [regex]::Escape($keyName) + '\s*=\s*\S+'
    foreach ($line in [System.IO.File]::ReadAllLines($envPath, [System.Text.Encoding]::UTF8)) {
        if ($line -match $pattern) { return $true }
    }
    return $false
}

function Test-Exists($root, $rel) { Test-Path -LiteralPath (Join-Path $root ($rel.Replace('/', '\'))) }

$root = Resolve-ProjectRoot
$envTarget = Join-Path $root 'config\secrets\.env'

# ---- L1 system runtime -----------------------------------------------------
$isWin = ([Environment]::OSVersion.Platform -eq 'Win32NT')
Add-Result 'L1' 'Windows' $(if ($isWin) { 'PASS' } else { 'FAIL' }) ("$([Environment]::OSVersion.VersionString) / $($env:PROCESSOR_ARCHITECTURE)")

$node = Get-NodeVersion
if ($node -and $node.Major -ge 20) { Add-Result 'L1' 'Node.js' 'PASS' ("v" + $node.Raw) }
elseif ($node) { Add-Result 'L1' 'Node.js' 'FAIL' ("v$($node.Raw) < 20") }
else { Add-Result 'L1' 'Node.js' 'FAIL' 'not found' }

try {
    $npmOut = (& npm --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -eq 0) { Add-Result 'L1' 'npm' 'PASS' $npmOut } else { Add-Result 'L1' 'npm' 'WARN' 'not available' }
} catch { Add-Result 'L1' 'npm' 'WARN' 'not available' }

$py = Get-PythonInfo
if ($py) { Add-Result 'L1' 'Python' 'PASS' ("$($py.Version)  $($py.Exe)") } else { Add-Result 'L1' 'Python' 'FAIL' '>= 3.12 not found' }

$oc = Get-OpenCodeInfo
if ($oc -and $oc.Major -ge 2) { Add-Result 'L1' 'OpenCode CLI' 'PASS' ("$($oc.Version)  $($oc.Path)") }
elseif ($oc) { Add-Result 'L1' 'OpenCode CLI' 'FAIL' ("$($oc.Version) < v2") }
else { Add-Result 'L1' 'OpenCode CLI' 'FAIL' 'v2 not found' }

# ---- L2 project environment ------------------------------------------------
$venvPy = Join-Path $root '.venv\Scripts\python.exe'
$compiledPyExe = Join-Path $root 'runtime\python\finsight-py.exe'
if (Test-Path -LiteralPath $compiledPyExe) {
    Add-Result 'L2' 'compiled python runtime' 'PASS' 'runtime/python/finsight-py.exe'
    if (Test-Path -LiteralPath $venvPy) { Add-Result 'L2' '.venv' 'PASS' 'present (optional dev env)' }
    else { Add-Result 'L2' '.venv' 'PASS' 'not required (compiled runtime)' }
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $compiledPyExe driver/calculation/py/freshness.py 20261219 2>&1 | Out-Null
    $probeCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($probeCode -eq 0) { Add-Result 'L2' 'Python dependencies' 'PASS' 'compiled runtime probe OK (pyarrow bundled)' }
    else { Add-Result 'L2' 'Python dependencies' 'FAIL' ("compiled runtime probe failed (exit=$probeCode)") }
} elseif (Test-Path -LiteralPath $venvPy) {
    Add-Result 'L2' '.venv' 'PASS' '.venv/Scripts/python.exe'
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $probe = & $venvPy -c "import pyarrow, duckdb, tushare, six, pandas; print('ok')" 2>&1
    $probeCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($probeCode -eq 0) { Add-Result 'L2' 'Python dependencies' 'PASS' 'pyarrow/duckdb/tushare/six/pandas' }
    else { Add-Result 'L2' 'Python dependencies' 'FAIL' 'missing packages; run Setup-Project.ps1' }
} else {
    Add-Result 'L2' '.venv' 'FAIL' 'missing; run Setup-Project.ps1'
    Add-Result 'L2' 'Python dependencies' 'FAIL' 'no .venv interpreter and no compiled runtime'
}

$lock = Test-Exists $root 'requirements.lock'
Add-Result 'L2' 'requirements.lock' $(if ($lock) { 'PASS' } else { 'FAIL' }) $(if ($lock) { 'present' } else { 'missing' })

if (Test-Path -LiteralPath $envTarget) {
    Add-Result 'L2' 'config/secrets/.env' 'PASS' 'present'
    if (Test-EnvKey $envTarget 'DEEPSEEK_API_KEY') { Add-Result 'L2' 'DEEPSEEK_API_KEY' 'PASS' 'configured in .env' }
    else { Add-Result 'L2' 'DEEPSEEK_API_KEY' 'WARN' 'not set in .env (AI steps limited)' }
    if (Test-EnvKey $envTarget 'TUSHARE_TOKEN') { Add-Result 'L2' 'TUSHARE_TOKEN' 'PASS' 'configured in .env' }
    else { Add-Result 'L2' 'TUSHARE_TOKEN' 'WARN' 'not set in .env (Tushare sync limited)' }
} else {
    Add-Result 'L2' 'config/secrets/.env' 'WARN' 'missing; run Setup-Project.ps1'
    Add-Result 'L2' 'DEEPSEEK_API_KEY' 'WARN' 'no .env and no key configured'
    Add-Result 'L2' 'TUSHARE_TOKEN' 'WARN' 'no .env and no token configured'
}

$ocJsonPath = Join-Path $root 'opencode.json'
if (Test-Path -LiteralPath $ocJsonPath) {
    try {
        $null = [System.IO.File]::ReadAllText($ocJsonPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        Add-Result 'L2' 'opencode.json' 'PASS' 'valid JSON'
    } catch { Add-Result 'L2' 'opencode.json' 'FAIL' $_.Exception.Message }
} else { Add-Result 'L2' 'opencode.json' 'FAIL' 'missing' }

foreach ($rel in @('AGENTS.md', 'analysts/skills/finsight-research/SKILL.md', 'system/rules/fin-review-policy.md', '.opencode/plugins')) {
    if (Test-Exists $root $rel) { Add-Result 'L2' $rel 'PASS' 'present' } else { Add-Result 'L2' $rel 'FAIL' 'missing' }
}

# ---- L3 program runtime ----------------------------------------------------
$entries = @('driver/interfaces/entry.mjs', 'driver/interfaces/bridge/bridge-server.mjs', 'release/deploy/webui/server.mjs')
foreach ($rel in $entries) {
    if (Test-Exists $root $rel) {
        Add-Result 'L3' $rel 'PASS' 'present'
        if ($node) {
            $oldEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & node --check (Join-Path $root ($rel.Replace('/', '\'))) *> $null
            $checkCode = $LASTEXITCODE
            $ErrorActionPreference = $oldEap
            if ($checkCode -eq 0) { Add-Result 'L3' ("node --check " + $rel) 'PASS' 'syntax OK' }
            else { Add-Result 'L3' ("node --check " + $rel) 'FAIL' 'syntax error' }
        }
    } else { Add-Result 'L3' $rel 'FAIL' 'missing' }
}
$webuiBin = Join-Path $root 'release\deploy\webui\webui-app.bin'
if (Test-Path -LiteralPath $webuiBin) {
    $sizeMB = [math]::Round((Get-Item -LiteralPath $webuiBin).Length / 1MB, 2)
    Add-Result 'L3' 'webui-app.bin' 'PASS' ("$sizeMB MB")
} else { Add-Result 'L3' 'webui-app.bin' 'FAIL' 'missing' }
$webuiJson = Join-Path $root 'release\deploy\webui\webui-build.json'
if (Test-Path -LiteralPath $webuiJson) {
    try {
        $wj = [System.IO.File]::ReadAllText($webuiJson, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        Add-Result 'L3' 'webui-build.json' 'PASS' ("upstream=$($wj.version) commit=$($wj.commit)")
    } catch { Add-Result 'L3' 'webui-build.json' 'FAIL' $_.Exception.Message }
} else { Add-Result 'L3' 'webui-build.json' 'FAIL' 'missing' }

foreach ($rel in @('data/reports', 'data/research/archive', 'data/market', 'data/financial', 'config/secrets')) {
    if (Test-Exists $root $rel) { Add-Result 'L3' $rel 'PASS' 'present' } else { Add-Result 'L3' $rel 'WARN' 'missing; run Setup-Project.ps1' }
}

# ---- L4 AI execution -------------------------------------------------------
if ($oc -and $oc.Major -ge 2) { Add-Result 'L4' 'OpenCode service' 'PASS' ("CLI " + $oc.Version) }
else { Add-Result 'L4' 'OpenCode service' 'FAIL' 'OpenCode CLI v2 not available' }
$credOk = $false
if ($env:DEEPSEEK_API_KEY -or $env:FINSIGHT_API_KEY) { $credOk = $true }
if (-not $credOk) { $credOk = Test-EnvKey $envTarget 'DEEPSEEK_API_KEY' }
if (-not $credOk) {
    try {
        $authPath = Join-Path $env:USERPROFILE '.local\share\opencode\auth.json'
        if (Test-Path -LiteralPath $authPath) {
            $auth = [System.IO.File]::ReadAllText($authPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
            if ($auth.PSObject.Properties.Name -contains 'deepseek') { $credOk = $true }
        }
    } catch { }
}
if ($credOk) { Add-Result 'L4' 'Model credentials (DeepSeek)' 'PASS' 'available via env/.env/auth.json' }
else { Add-Result 'L4' 'Model credentials (DeepSeek)' 'WARN' 'missing; set DEEPSEEK_API_KEY in config/secrets/.env' }

if (Test-Path -LiteralPath $ocJsonPath) {
    try {
        $cfg = [System.IO.File]::ReadAllText($ocJsonPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($cfg.model) { Add-Result 'L4' 'Project model' 'PASS' ([string]$cfg.model) }
        else { Add-Result 'L4' 'Project model' 'WARN' 'model not set in opencode.json' }
    } catch { }
}

# ---- L5 financial readiness ------------------------------------------------
foreach ($rel in @('driver/engines/stock/core.mjs', 'driver/engines/multi/multi.mjs', 'driver/engines/industry/industry.mjs', 'driver/engines/market/market.mjs', 'driver/engines/theme/theme.mjs', 'driver/engines/history/history.mjs', 'driver/pipeline/scripts/run-daily-chain.ps1', 'driver/acquisition/scripts/run-collect.ps1')) {
    if (Test-Exists $root $rel) { Add-Result 'L5' $rel 'PASS' 'present' } else { Add-Result 'L5' $rel 'FAIL' 'missing' }
}
if (Test-Exists $root 'runtime/python/finsight-py.exe') { Add-Result 'L5' 'Python financial runtime' 'PASS' 'runtime/python/finsight-py.exe' }
else { Add-Result 'L5' 'Python financial runtime' 'FAIL' 'runtime/python/finsight-py.exe missing' }
if (Test-Exists $root 'data/reports/TEMPLATE-finance.md') { Add-Result 'L5' 'report template' 'PASS' 'data/reports/TEMPLATE-finance.md' }
else { Add-Result 'L5' 'report template' 'WARN' 'missing' }
if (Test-Exists $root 'data/research/archive/schema.json') { Add-Result 'L5' 'archive schema' 'PASS' 'data/research/archive/schema.json' }
else { Add-Result 'L5' 'archive schema' 'WARN' 'missing' }
$hasToken = (Test-EnvKey $envTarget 'TUSHARE_TOKEN') -or [bool]$env:TUSHARE_TOKEN
if ($hasToken) { Add-Result 'L5' 'Tushare data source' 'PASS' 'token configured' }
else { Add-Result 'L5' 'Tushare data source' 'WARN' 'TUSHARE_TOKEN missing (local cached data rules still work)' }

# ---- output ----------------------------------------------------------------
$pass = @($results | Where-Object { $_.status -eq 'PASS' }).Count
$warn = @($results | Where-Object { $_.status -eq 'WARN' }).Count
$fail = @($results | Where-Object { $_.status -eq 'FAIL' }).Count
$verdict = if ($fail -gt 0) { 'FAIL' } elseif ($warn -gt 0) { 'PASS_WITH_WARNINGS' } else { 'PASS' }

if ($Json) {
    [pscustomobject]@{ root = $root; verdict = $verdict; pass = $pass; warn = $warn; fail = $fail; checks = $results } | ConvertTo-Json -Depth 5
} else {
    Write-Host "== FinSight Check-Environment =="
    Write-Host ("Root: " + $root)
    Write-Host ""
    foreach ($layer in @('L1', 'L2', 'L3', 'L4', 'L5')) {
        $titles = @{ L1 = 'L1 system runtime'; L2 = 'L2 project environment'; L3 = 'L3 program runtime'; L4 = 'L4 AI execution'; L5 = 'L5 financial readiness' }
        Write-Host ("[" + $titles[$layer] + "]")
        foreach ($r in @($results | Where-Object { $_.layer -eq $layer })) {
            $line = "  [$($r.status)] $($r.name)"
            if ($r.detail) { $line += "  |  $($r.detail)" }
            if ($r.status -eq 'PASS') { Write-Host $line -ForegroundColor Green }
            elseif ($r.status -eq 'WARN') { Write-Host $line -ForegroundColor Yellow }
            else { Write-Host $line -ForegroundColor Red }
        }
        Write-Host ""
    }
    $vColor = if ($verdict -eq 'PASS') { 'Green' } elseif ($verdict -eq 'PASS_WITH_WARNINGS') { 'Yellow' } else { 'Red' }
    Write-Host ("[RESULT] $verdict  (PASS=$pass WARN=$warn FAIL=$fail)") -ForegroundColor $vColor
    if ($fail -gt 0) { Write-Host "Fix FAIL items, then rerun. Setup: powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1" }
    elseif ($warn -gt 0) { Write-Host "Core runtime ready; fill config/secrets/.env to unlock AI / data features." }
    Write-Host "Start: powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1"
}
if ($fail -gt 0) { exit 1 }
exit 0
