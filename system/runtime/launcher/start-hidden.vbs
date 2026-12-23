' launcher/start-hidden.vbs — 双击隐藏窗口启动 opencode serve
' 用法：双击本文件（或创建快捷方式到桌面）
' 说明：用 WScript.Shell.Run(..., 0, ...) 隐藏 PowerShell 窗口，
'       参数 0 = 隐藏窗口，True = 等待脚本执行完毕。
'       脚本退出后（如服务启动完成）VBS 进程自动结束。

Set WshShell = CreateObject("WScript.Shell")
scriptDir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
startPs1 = scriptDir & "\start.ps1"

' 0 = 隐藏窗口, True = 等待完成
WshShell.Run "powershell -ExecutionPolicy Bypass -File """ & startPs1 & """", 0, True
