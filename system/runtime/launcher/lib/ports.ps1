# lib/ports.ps1 — 随机高位端口探测（IANA 动态/私有段 49152–65535）
# 用法：. "$PSScriptRoot\ports.ps1" → Get-RandomHighPort [-ExcludePorts 4096,4444]

function Get-RandomHighPort {
    param(
        [int]$Min = 49152,
        [int]$Max = 65535,
        [int[]]$ExcludePorts = @(),
        [int]$MaxAttempts = 20
    )

    # 常用端口黑名单（避免与已有服务冲突）
    $blacklist = @(4096, 4097, 4098, 4444, 28894, 8765, 8080, 3000, 5000, 5173) + $ExcludePorts

    for ($attempt = 0; $attempt -lt $MaxAttempts; $attempt++) {
        # 随机取点 + 偏移（避免每次都从同一个小段开始）
        $offset = Get-Random -Minimum 0 -Maximum ($Max - $Min + 1)
        $port = $Min + (($offset + $attempt * 137) % ($Max - $Min + 1))

        if ($blacklist -contains $port) { continue }

        try {
            $listener = New-Object System.Net.Sockets.TcpListener(
                [System.Net.IPAddress]::Loopback, $port
            )
            $listener.Start()
            $listener.Stop()
            return $port
        } catch {
            # 端口被占用，继续尝试
        }
    }

    # 随机失败后顺序回退
    for ($p = $Min; $p -le $Max; $p++) {
        if ($blacklist -contains $p) { continue }
        try {
            $listener = New-Object System.Net.Sockets.TcpListener(
                [System.Net.IPAddress]::Loopback, $p
            )
            $listener.Start()
            $listener.Stop()
            return $p
        } catch { }
    }

    throw "在 $Min..$Max 未找到空闲端口（已尝试 $MaxAttempts 次随机 + 顺序回退）"
}
