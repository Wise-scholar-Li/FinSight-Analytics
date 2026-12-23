# lib/state.ps1 — 实例状态管理（system/runtime/launcher/state/instances.json）
# 用法：. "$PSScriptRoot\state.ps1" → Get-Instances / Add-Instance / Remove-Instance / New-InstanceId / ConvertTo-IntList

<#
说明：ConvertTo-IntList 把「单个值 / 字符串 / 数字 / 数组 / 嵌套数组 / null」统一压平成 int 列表。
契约（V2 · 2026-11-07 方案 D）：
  - **保序**：递归按入参顺序追加（旧 Stack 实现会把顺序反转，导致 stop.ps1 的 `First 1` 取错值）
  - **去重**：`Select-Object -Unique`（PS 5.1 保首次出现顺序）
  - **数组语义**：`@()` 包裹 → 空/单元素仍是数组
  - **异常不崩**：null / 布尔 / 字典 / 普通对象一律忽略（不产生值）
#>
function ConvertTo-IntList {
    param($Values)

    $result = [System.Collections.Generic.List[int]]::new()

    # 递归压平（保序）；内部函数复用同作用域 $result
    function Add-Value($v) {
        if ($null -eq $v) { return }
        if ($v -is [bool]) { return }
        if ($v -is [string]) {
            $i = 0
            if ([int]::TryParse($v, [ref]$i)) { $result.Add($i) }
            return
        }
        if ($v -is [System.Collections.IDictionary]) { return }
        if ($v -is [System.Collections.IEnumerable]) {
            foreach ($item in $v) { Add-Value $item }
            return
        }
        if ($v -is [int] -or $v -is [long] -or $v -is [double] -or $v -is [decimal]) {
            $result.Add([int]$v)
            return
        }
        # 其他对象：忽略，不崩
    }

    Add-Value $Values
    return @($result | Select-Object -Unique)
}

function Get-StateDir {
    # 归一化：system/runtime/launcher/lib/../state → system/runtime/launcher/state
    return [System.IO.Path]::GetFullPath((Join-Path (Join-Path $PSScriptRoot "..") "state"))
}

function Get-StateFile {
    return (Join-Path (Get-StateDir) "instances.json")
}

function Get-Instances {
    $f = Get-StateFile
    if (-not (Test-Path $f)) { return @() }
    try {
        $parsed = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
        # PS 5.1 陷阱：ConvertFrom-Json "[]" 返回 $null → @($null) 是「含一个 null 元素」的数组，
        # 调用方遍历时 $_.pid 为空 → Get-Process -Id $null 参数绑定错误（92 实测崩溃）。
        # 契约：只返回带 id 的真实登记项；空 / 非法一律 @()。
        return @($parsed | Where-Object { $null -ne $_ -and $_.id })
    } catch { return @() }
}

function Save-Instances {
    param($Items)
    $f = Get-StateFile
    $dir = Split-Path $f
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
    $list = @($Items | Where-Object { $null -ne $_ })
    $json = if ($list.Count -eq 0) { '[]' } else { $list | ConvertTo-Json -Depth 6 }
    # 用 .NET 写 UTF-8 无 BOM（PS 5.1 无 UTF8NoBOM 枚举；Set-Content 会回退 ANSI）
    [System.IO.File]::WriteAllText($f, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Add-Instance {
    param($Item)
    $all = @(Get-Instances) + @($Item)
    Save-Instances -Items $all
}

function Remove-Instance {
    param([string]$Id)
    $all = @(Get-Instances) | Where-Object { $_.id -ne $Id }
    Save-Instances -Items $all
}

function New-InstanceId {
    $suffix = -join ((48..57) + (97..122) | Get-Random -Count 4 | ForEach-Object { [char]$_ })
    return (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $suffix
}
