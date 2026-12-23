<#
.SYNOPSIS
  FinSight project environment setup (layer 2: application environment).

.DESCRIPTION
  Checks base runtime, creates project data directories, builds .venv,
  installs locked Python dependencies from requirements.lock, initializes
  config/secrets/.env from the template (never overwrites existing secrets),
  verifies OpenCode project config and financial runtime entries, then runs
  a post-install self-check. Idempotent; never deletes user data.

.PARAMETER CheckOnly
  Only check, never create/modify anything.

.PARAMETER RebuildPythonEnv
  Delete and recreate .venv (asks for explicit confirmation).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1
  powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1 -CheckOnly
  powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1 -RebuildPythonEnv
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$RebuildPythonEnv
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

function Write-Ok($m) { Write-Host ("  [OK]   " + $m) -ForegroundColor Green }
function Write-Warn2($m) { Write-Host ("  [WARN] " + $m) -ForegroundColor Yellow }
function Write-Fail($m) { Write-Host ("  [FAIL] " + $m) -ForegroundColor Red }

function Get-PythonInfo {
    $candidates = New-Object System.Collections.Generic.List[object]
    if ($env:FINSIGHT_PY) { $candidates.Add([pscustomobject]@{ Exe = $env:FINSIGHT_PY; Prefix = @() }) }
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
            if ($LASTEXITCODE -ne 0 -or $out -notmatch 'Python\s+(\d+)\.(\d+)') { continue }
            if ([int]$Matches[1] -lt 3 -or ([int]$Matches[1] -eq 3 -and [int]$Matches[2] -lt 12)) { continue }
            return [pscustomobject]@{ Exe = $c.Exe; Prefix = $c.Prefix; Version = "$($Matches[1]).$($Matches[2])" }
        } catch { }
    }
    return $null
}

function Get-NodeInfo {
    try {
        $out = (& node -v 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or $out -notmatch 'v?(\d+)\.') { return $null }
        if ([int]$Matches[1] -lt 20) { return $null }
        return $out.TrimStart('v')
    } catch { return $null }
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
                if ([int]$Matches[1] -lt 2) { continue }
                return [pscustomobject]@{ Path = $p; Version = (($out -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 1).Trim() }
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

$root = Resolve-ProjectRoot
$failures = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

Write-Host "== FinSight Setup-Project (layer 2: application environment) =="
Write-Host ("Root: " + $root)
if ($CheckOnly) { Write-Host "Mode: CheckOnly (read-only)" } else { Write-Host "Mode: initialize / repair (idempotent)" }

# ---- 1. base environment ---------------------------------------------------
Write-Host ""
Write-Host "[1/8] Base environment"
$nodeVer = Get-NodeInfo
if ($nodeVer) { Write-Ok "Node.js v$nodeVer" } else { Write-Fail "Node.js >= 20 not found (run Install-Environment.ps1 first)"; $failures.Add('node') }
$pyBase = Get-PythonInfo
if ($pyBase) { Write-Ok "Python $($pyBase.Version)  $($pyBase.Exe)" } else { Write-Fail "Python >= 3.12 not found (run Install-Environment.ps1 first)"; $failures.Add('python') }
$oc = Get-OpenCodeInfo
if ($oc) { Write-Ok "OpenCode CLI $($oc.Version)" } else { Write-Warn2 "OpenCode CLI v2 not found (AI execution / WebUI backend unavailable; run Install-Environment.ps1)"; $warnings.Add('opencode') }

# ---- 2. directories --------------------------------------------------------
Write-Host ""
Write-Host "[2/8] Project directories"
$dirs = @(
    'data', 'data/reports', 'data/research', 'data/research/archive',
    'data/market', 'data/financial', 'data/cache', 'data/logs', 'data/evidence',
    'logs', 'history', 'config/secrets'
)
foreach ($rel in $dirs) {
    $full = Join-Path $root ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $full) {
        Write-Ok $rel
    } elseif ($CheckOnly) {
        Write-Warn2 "$rel (missing; will be created by Setup-Project)"
    } else {
        New-Item -ItemType Directory -Path $full -Force | Out-Null
        Write-Ok "$rel (created)"
    }
}
$archiveIndex = Join-Path $root 'data\research\archive\index.jsonl'
if (-not (Test-Path -LiteralPath $archiveIndex)) {
    if ($CheckOnly) { Write-Warn2 "data/research/archive/index.jsonl missing" }
    else {
        $parent = Split-Path -Parent $archiveIndex
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
        [System.IO.File]::WriteAllText($archiveIndex, '', (New-Object System.Text.UTF8Encoding($false)))
        Write-Ok "data/research/archive/index.jsonl (created empty)"
    }
}

# ---- 3. .venv / compiled Python runtime ------------------------------------
Write-Host ""
Write-Host "[3/8] Python runtime (.venv / compiled runtime)"
$venvDir = Join-Path $root '.venv'
$venvPy = Join-Path $venvDir 'Scripts\python.exe'
$compiledPyExe = Join-Path $root 'runtime\python\finsight-py.exe'
$hasCompiledPy = Test-Path -LiteralPath $compiledPyExe
$rebuild = $false
if ($RebuildPythonEnv) {
    if ($CheckOnly) {
        Write-Warn2 "-RebuildPythonEnv ignored in CheckOnly mode"
    } else {
        $ans = Read-Host "Rebuild .venv will DELETE existing .venv (user data is kept). Type YES to continue"
        if ($ans -ceq 'YES') { $rebuild = $true } else { Write-Warn2 "Rebuild cancelled by user" }
    }
}
if ($hasCompiledPy) {
    if ($rebuild) {
        Write-Ok "compiled Python runtime present; -RebuildPythonEnv skipped"
    } else {
        Write-Ok "compiled Python runtime present: runtime/python/finsight-py.exe"
    }
    if (Test-Path -LiteralPath $venvPy) { Write-Ok ".venv present (optional dev environment; kept)" }
} else {
if ($rebuild -and (Test-Path -LiteralPath $venvDir)) {
    Remove-Item -LiteralPath $venvDir -Recurse -Force
    Write-Ok ".venv removed (rebuild)"
}
if (Test-Path -LiteralPath $venvPy) {
    Write-Ok ".venv exists"
} elseif ($CheckOnly) {
    Write-Warn2 ".venv missing (run Setup-Project.ps1 to create)"
} else {
    if (-not $pyBase) {
        Write-Fail "Cannot create .venv: Python not found"
        $failures.Add('venv')
    } else {
        $venvArgs = @($pyBase.Prefix) + @('-m', 'venv', $venvDir)
        & $pyBase.Exe @venvArgs
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPy)) {
            Write-Fail "python -m venv failed (exit=$LASTEXITCODE)"
            $failures.Add('venv')
        } else {
            Write-Ok ".venv created"
        }
    }
}
}

# ---- 4. Python dependencies ------------------------------------------------
Write-Host ""
Write-Host "[4/8] Python dependencies (requirements.lock)"
$lockPath = Join-Path $root 'requirements.lock'
if (-not (Test-Path -LiteralPath $lockPath)) {
    Write-Fail "requirements.lock missing"
    $failures.Add('requirements.lock')
} else {
    Write-Ok "requirements.lock present"
}
$depsOk = $false
if ($hasCompiledPy) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $compiledPyExe driver/calculation/py/freshness.py 20261219 *> $null
    $probeCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    $depsOk = ($probeCode -eq 0)
    if ($depsOk) { Write-Ok "compiled runtime probe OK (pyarrow bundled)" }
    elseif ($CheckOnly) { Write-Warn2 "compiled runtime probe failed (exit=$probeCode)" }
    else { Write-Fail "compiled runtime probe failed (exit=$probeCode)"; $failures.Add('python-runtime') }
} elseif (Test-Path -LiteralPath $venvPy) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $probe = & $venvPy -c "import pyarrow, duckdb, tushare, six, pandas; print('deps-ok')" 2>&1
    $probeCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    $depsOk = ($probeCode -eq 0)
    if ($depsOk) { Write-Ok "Python packages import OK" }
    else { Write-Warn2 "Python packages incomplete" }
} else {
    Write-Warn2 "No .venv interpreter; dependency install skipped"
}
if (-not $CheckOnly -and -not $hasCompiledPy -and (Test-Path -LiteralPath $venvPy) -and (Test-Path -LiteralPath $lockPath)) {
    $hasPip = $false
    & $venvPy -m pip --version *> $null
    if ($LASTEXITCODE -eq 0) { $hasPip = $true }
    if (-not $hasPip) {
        & $venvPy -m ensurepip --upgrade *> $null
        & $venvPy -m pip --version *> $null
        if ($LASTEXITCODE -eq 0) { $hasPip = $true }
    }
    if ($hasPip) {
        Write-Host "  installing pinned dependencies (pip) ..."
        $oldEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $pipOut = & $venvPy -m pip install --disable-pip-version-check -r $lockPath 2>&1
        $pipCode = $LASTEXITCODE
        $ErrorActionPreference = $oldEap
        if ($pipCode -ne 0) {
            Write-Fail "pip install -r requirements.lock failed (exit=$pipCode)"
            ($pipOut | Select-Object -Last 8) | ForEach-Object { Write-Host ("     " + $_) }
            $failures.Add('python-deps')
        } else {
            Write-Ok "pip install -r requirements.lock OK"
        }
    } elseif (Get-Command uv -ErrorAction SilentlyContinue) {
        Write-Host "  pip unavailable, falling back to uv pip install ..."
        $oldEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & uv pip install --python $venvPy -r $lockPath 2>&1 | ForEach-Object { Write-Host ("     " + $_) }
        $uvCode = $LASTEXITCODE
        $ErrorActionPreference = $oldEap
        if ($uvCode -ne 0) { Write-Fail "uv pip install failed (exit=$uvCode)"; $failures.Add('python-deps') }
        else { Write-Ok "uv pip install -r requirements.lock OK" }
    } else {
        Write-Fail "Neither pip nor uv available inside .venv; cannot install requirements.lock"
        $failures.Add('python-deps')
    }
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $probe2 = & $venvPy -c "import pyarrow, duckdb, tushare, six, pandas; print('deps-ok')" 2>&1
    $probe2Code = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($probe2Code -eq 0) { $depsOk = $true } else { $failures.Add('python-deps'); Write-Fail "Python packages still missing after install" }
} elseif ($CheckOnly -and -not $depsOk -and (Test-Path -LiteralPath $venvPy)) {
    $warnings.Add('python-deps')
}

# ---- 5. config -------------------------------------------------------------
Write-Host ""
Write-Host "[5/8] Configuration"
$envExample = Join-Path $root 'config\examples\.env.example'
$envTarget = Join-Path $root 'config\secrets\.env'
if (Test-Path -LiteralPath $envTarget) {
    Write-Ok "config/secrets/.env exists (kept, not overwritten)"
} elseif (-not (Test-Path -LiteralPath $envExample)) {
    Write-Fail "config/examples/.env.example missing"
    $failures.Add('env-example')
} elseif ($CheckOnly) {
    Write-Warn2 "config/secrets/.env missing (run Setup-Project.ps1 to create from template)"
    $warnings.Add('config-env')
} else {
    $secDir = Split-Path -Parent $envTarget
    if (-not (Test-Path -LiteralPath $secDir)) { New-Item -ItemType Directory -Path $secDir -Force | Out-Null }
    Copy-Item -LiteralPath $envExample -Destination $envTarget
    Write-Ok "config/secrets/.env created from template (fill in your keys)"
    $warnings.Add('config-env')
}
if (Test-Path -LiteralPath $envTarget) {
    if (Test-EnvKey $envTarget 'DEEPSEEK_API_KEY') { Write-Ok "DEEPSEEK_API_KEY configured" }
    else { Write-Warn2 "DEEPSEEK_API_KEY not set in config/secrets/.env (AI steps limited)"; $warnings.Add('deepseek-key') }
    if (Test-EnvKey $envTarget 'TUSHARE_TOKEN') { Write-Ok "TUSHARE_TOKEN configured" }
    else { Write-Warn2 "TUSHARE_TOKEN not set in config/secrets/.env (Tushare sync limited)"; $warnings.Add('tushare-token') }
}

# ---- 6. OpenCode project config -------------------------------------------
Write-Host ""
Write-Host "[6/8] OpenCode project configuration"
$requiredFiles = @(
    'opencode.json', 'AGENTS.md',
    'analysts/skills/finsight-research/SKILL.md',
    'system/rules/fin-review-policy.md',
    '.opencode/plugins'
)
foreach ($rel in $requiredFiles) {
    $full = Join-Path $root ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $full) { Write-Ok $rel } else { Write-Fail "$rel missing"; $failures.Add($rel) }
}
$ocJson = Join-Path $root 'opencode.json'
if (Test-Path -LiteralPath $ocJson) {
    try {
        $null = [System.IO.File]::ReadAllText($ocJson, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        Write-Ok "opencode.json is valid JSON"
    } catch {
        Write-Fail "opencode.json parse error: $($_.Exception.Message)"
        $failures.Add('opencode.json')
    }
}

# ---- 7. financial runtime --------------------------------------------------
Write-Host ""
Write-Host "[7/8] Financial research runtime entries"
$runtimeFiles = @(
    'driver/interfaces/entry.mjs',
    'driver/interfaces/bridge/bridge-server.mjs',
    'release/deploy/webui/server.mjs',
    'release/deploy/webui/webui-app.bin',
    'webui/index.html',
    'webui/preset.js',
    'driver/pipeline/scripts/run-daily-chain.ps1',
    'driver/acquisition/scripts/run-collect.ps1'
)
foreach ($rel in $runtimeFiles) {
    $full = Join-Path $root ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $full) { Write-Ok $rel } else { Write-Fail "$rel missing"; $failures.Add($rel) }
}
$reportsTpl = Join-Path $root 'data\reports\TEMPLATE-finance.md'
if (Test-Path -LiteralPath $reportsTpl) { Write-Ok "data/reports/TEMPLATE-finance.md" }
else { Write-Warn2 "data/reports/TEMPLATE-finance.md missing"; $warnings.Add('reports-template') }

# ---- 8. post-install self-check -------------------------------------------
Write-Host ""
Write-Host "[8/8] Post-install self-check"
if ($hasCompiledPy) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $compiledPyExe --help *> $null
    $selfCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($selfCode -eq 0) { Write-Ok "compiled Python dispatcher --help OK" }
    else { Write-Fail "compiled Python dispatcher failed (exit=$selfCode)"; $failures.Add('python-runtime') }
} elseif (Test-Path -LiteralPath $venvPy) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $venvPy -c "import pyarrow, duckdb, tushare, six, pandas; print('deps-ok')" *> $null
    $selfCode = $LASTEXITCODE
    $ErrorActionPreference = $oldEap
    if ($selfCode -eq 0) { Write-Ok "Python import check: pyarrow/duckdb/tushare/six/pandas" }
    else { Write-Warn2 "Python import check failed (see step 4)" }
}
if ($nodeVer) {
    foreach ($rel in @('driver/interfaces/entry.mjs', 'driver/interfaces/bridge/bridge-server.mjs', 'release/deploy/webui/server.mjs')) {
        $full = Join-Path $root ($rel.Replace('/', '\'))
        if (Test-Path -LiteralPath $full) {
            $oldEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & node --check $full *> $null
            $nodeCheckCode = $LASTEXITCODE
            $ErrorActionPreference = $oldEap
            if ($nodeCheckCode -eq 0) { Write-Ok "node --check $rel" }
            else { Write-Fail "node --check failed: $rel"; $failures.Add($rel) }
        }
    }
}

# ---- summary ---------------------------------------------------------------
Write-Host ""
if ($failures.Count -gt 0) {
    Write-Host ("[RESULT] FAIL - required issues: " + (($failures | Select-Object -Unique) -join ', ')) -ForegroundColor Red
    if ($warnings.Count -gt 0) { Write-Host ("         warnings: " + (($warnings | Select-Object -Unique) -join ', ')) -ForegroundColor Yellow }
    exit 1
}
if ($warnings.Count -gt 0) {
    Write-Host ("[RESULT] PASS_WITH_WARNINGS - warnings: " + (($warnings | Select-Object -Unique) -join ', ')) -ForegroundColor Yellow
    Write-Host "         Fill config/secrets/.env (DEEPSEEK_API_KEY / TUSHARE_TOKEN) to unlock full AI + data features."
} else {
    Write-Host "[RESULT] PASS - project environment ready." -ForegroundColor Green
}
Write-Host "Next: powershell -ExecutionPolicy Bypass -File .\Check-Environment.ps1"
Write-Host "Start: powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1"
exit 0
