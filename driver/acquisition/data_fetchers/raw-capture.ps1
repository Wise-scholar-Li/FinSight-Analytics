<#
.SYNOPSIS
  raw-capture.ps1 - archive raw JSON responses from east-money collectors.

.DESCRIPTION
  Purpose (FIN-171 / 92-user-review 2026-10-20): the PS collectors only persist
  EXTRACTED fields (e.g. breadth up/down/flat). Without the response body we cannot
  prove the extraction was correct, and per-stock payloads (limit-up pool) are lost.

  Scope is deliberately minimal:
    - triggered ONLY on anomaly or explicit -CaptureRaw (normal path writes nothing);
    - never throws: a capture failure must not break collection or overwrite data;
    - writes: data/market/raw/<source>/<yyyyMMdd>/<HHmmss>-<sha8>.json  (+ _index.jsonl);
    - redaction: query-parameter whitelist + sensitive-key deny list + pre-write assert.

  Known limitation (recorded, not hidden): Invoke-RestMethod already parsed the body,
  so this stores a RE-SERIALIZED payload (capture_mode=reserialized). HTTP status
  headers are NOT available. Do not describe it as the original wire bytes.

.NOTES
  Version V0.01 | 2026-10-20 | 31-finance | ASCII-only on purpose (PS 5.1 ANSI decoding)
#>

# ---------------------------------------------------------------------------
# URI redaction: keep whitelisted query params, mask everything else.
#   'ut' is a fixed public-looking constant but has NO protocol documentation ->
#   masked by default (92-user-review: do not assume it is harmless).
# ---------------------------------------------------------------------------
$script:RawUriWhitelist = @(
    'secid', 'secids', 'fields', 'fields1', 'fields2', 'klt', 'fqt', 'beg', 'end',
    'reportName', 'columns', 'filter', 'dpt', 'Pageindex', 'pagesize', 'sort', 'date', 'pageNumber'
)
$script:RawSensitiveKeys = @(
    'token', 'authorization', 'cookie', 'set-cookie', 'access_token', 'api_key',
    'apikey', 'password', 'secret', 'session', 'sessionid', 'ut'
)

# Resolve paths ONCE at dot-source time: a function body must not rely on its own $PSScriptRoot.
$script:RawDataRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\data\cache\raw'))
$script:FinRepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))

function ConvertTo-RedactedUri {
    param([string]$Uri)
    if ([string]::IsNullOrWhiteSpace($Uri)) { return '' }
    try {
        $q = [Uri]$Uri
        $pairs = @()
        if ($q.Query) {
            foreach ($seg in $q.Query.TrimStart('?').Split('&')) {
                if ([string]::IsNullOrWhiteSpace($seg)) { continue }
                $kv = $seg.Split('=', 2)
                $k = [Uri]::UnescapeDataString($kv[0])
                if ($script:RawUriWhitelist -contains $k) {
                    $pairs += $seg
                } else {
                    $pairs += ($k + '=***')
                }
            }
        }
        $base = $q.GetLeftPart([UriPartial]::Path)
        if ($pairs.Count -gt 0) { return ($base + '?' + ($pairs -join '&')) }
        return $base
    } catch {
        return 'REDACT_FAILED'
    }
}

function Test-SensitivePayload {
    param([string]$Json)
    # Deny list on the BODY: an explicit field name is the primary gate (not a hex heuristic).
    foreach ($k in $script:RawSensitiveKeys) {
        if ($Json -match ('(?i)"' + [regex]::Escape($k) + '"\s*:')) {
            return @{ Safe = $false; Reason = ('sensitive_key:' + $k) }
        }
    }
    if ($Json -match '(?i)(bearer\s+[a-z0-9\._\-]{12,}|api[_-]?key\s*[=:]\s*[a-z0-9]{12,})') {
        return @{ Safe = $false; Reason = 'sensitive_pattern' }
    }
    # Secondary heuristic only (never the sole gate): long hex blob.
    if ($Json -match '[0-9a-fA-F]{40,}') {
        return @{ Safe = $true; Reason = 'warn:long_hex' }
    }
    return @{ Safe = $true; Reason = 'ok' }
}

function Get-FinCodeVersion {
    <# Git describe for provenance; returns 'UNKNOWN' (never a fake value). #>
    try {
        $v = & git -C $script:FinRepoRoot describe --always --dirty 2>$null
        if ($LASTEXITCODE -eq 0 -and $v) { return [string]$v.Trim() }
    } catch { }
    return 'UNKNOWN'
}

function Save-RawResponse {
    <#
      Persist one raw response. Returns the file path, or $null on any failure.
      NEVER throws (collection must not be affected).
    #>
    param(
        [Parameter(Mandatory)] $Response,
        [string]$Source = 'unknown',
        [string]$Tag = 'manual',
        [string]$Uri = ''
    )
    try {
        $json = $Response | ConvertTo-Json -Depth 20 -Compress
        $check = Test-SensitivePayload -Json $json
        if (-not $check.Safe) {
            Write-Host ('[raw] SKIP (' + $check.Reason + ') source=' + $Source)
            return $null
        }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $sha = [System.Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
        $sha8 = (($sha | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 8)

        # Path.Combine: avoids provider "drive not found" errors (failure surfaces via File API and is caught)
        $root = [System.IO.Path]::Combine($script:RawDataRoot, 'raw')
        $day = Get-Date -Format 'yyyyMMdd'
        $dir = [System.IO.Path]::Combine($root, ($Source -replace '[:/\\]', '_'), $day)
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force -ErrorAction Stop | Out-Null }

        $name = ((Get-Date -Format 'HHmmss') + '-' + $sha8 + '.json')
        $file = [System.IO.Path]::Combine($dir, $name)
        if (Test-Path -LiteralPath $file) { return $file }   # never overwrite
        [System.IO.File]::WriteAllBytes($file, $bytes)
        # post-write assert: read back and compare sha256 (length alone is not proof of integrity)
        $back = [System.IO.File]::ReadAllBytes($file)
        $backSha = (([System.Security.Cryptography.SHA256]::Create().ComputeHash($back)) | ForEach-Object { $_.ToString('x2') }) -join ''
        $wantSha = (($sha | ForEach-Object { $_.ToString('x2') }) -join '')
        if ($back.Length -ne $bytes.Length -or $backSha -ne $wantSha) {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            Write-Host ('[raw] FAILED (readback mismatch, removed): ' + $file)
            return $null
        }

        $idx = [ordered]@{
            ts           = (Get-Date).ToString('s')
            source       = $Source
            tag          = $Tag
            uri          = (ConvertTo-RedactedUri -Uri $Uri)
            bytes        = $bytes.Length
            sha256       = ((($sha | ForEach-Object { $_.ToString('x2') }) -join ''))
            capture_mode = 'reserialized'
            code_version = (Get-FinCodeVersion)
            code_version_scope = 'describe_only'   # no +p patch hash here (PS bytes cannot match Python exactly) -> labelled honestly
            note         = $check.Reason
            file         = $name
        }
        $idxFile = [System.IO.Path]::Combine($dir, '_index.jsonl')
        $line = ($idx | ConvertTo-Json -Compress)
        [System.IO.File]::AppendAllText($idxFile, ($line + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Host ('[raw] saved ' + $file)
        return $file
    } catch {
        Write-Host ('[raw] FAILED (ignored): ' + $_.Exception.Message)
        return $null
    }
}
