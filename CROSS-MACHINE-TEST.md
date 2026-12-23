# 🧪 FinSight 跨电脑测试手册（独立新机验收）

> 适用版本：**2.1.0-preview.1**（Window 10/11 x64 发行包）
> 目标：在没有开发工程、`.venv`、缓存与 Git 的**干净 Windows 机器**上，验证「下载 → 安装 → 环境检查 → 真实研究 → WebUI → 卸载/重装」全链路，并产出可回传的证据。
> 判定口径沿用项目审核策略：普通数据缺失 / 低置信度 / 未填 Key 属于已披露 WARN，不阻断；**真实研究闭环（CM-05）未完成前，FUNCTION PASS 不成立**。

---

## 1. 测试前准备

| 项 | 要求 |
| :-- | :-- |
| 系统 | Windows 10 / 11 x64，建议空白新机或新建本地用户；有管理员权限更便于 `winget` 安装 |
| 磁盘 | 解压后 ≥ 1.5 GB 可用（运行时约 244 MB + `.venv` + 运行数据） |
| 网络 | 首次安装（Node.js / Python / OpenCode CLI / Python 依赖）与真实研究需要联网 |
| 账号 | DeepSeek API Key、Tushare Token（CM-05 真实研究必需；仅做烟测可先不填） |
| 已有软件 | 记录机器上是否预装 Node.js / Python / OpenCode CLI；空白机用于验证自动安装分支 |
| 不携带 | 不要复制开发机的 `data/`、`config/secrets/`、`.venv/`、`opencode-webui-source/`、`history/` |

建议在测试前为虚拟机拍快照（或使用纯新机），以便重复验证「全新安装」和「卸载」用例。

---

## 2. 资产获取与完整性校验

从 GitHub Releases 下载：

1. `FinSight-2.1.0-Windows-x64.zip`
2. `SHA256SUMS.txt`
3. `CROSS-MACHINE-TEST.md`（本文档）
4. `RELEASE-NOTES.md` / `INSTALL.md`（阅读用）

```powershell
# 1) 计算 ZIP 哈希
Get-FileHash .\FinSight-2.1.0-Windows-x64.zip -Algorithm SHA256
# 2) 与 SHA256SUMS.txt 中对应行逐字符比对（应为 64 位十六进制，忽略大小写）
Get-Content .\SHA256SUMS.txt
```

哈希不一致则**停止测试**，记录文件名 / 期望值 / 实际值并回传。

---

## 3. 测试用例

> 状态只用四态：`PASS` / `PASS_WITH_WARNINGS` / `FAIL` / `BLOCKED`。每个用例都必须留下证据路径或粘贴内容。

### CM-01 包完整性与结构（解压后、安装前）

```powershell
# 解压到不含中文的路径，例如 D:\FinSight-Test\app
Expand-Archive -LiteralPath .\FinSight-2.1.0-Windows-x64.zip -DestinationPath D:\FinSight-Test\app
cd D:\FinSight-Test\app
# 只读烟测（不修改业务数据；写入 data\test-reports\finsight-smoke-*.json）
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1
```

- 预期：`manifest-sha256` 通过（`mismatch=0 missing=0`）；`package-no-py` 通过（`.py=0`）；脚本全部 SKIP 之外无 FAIL。
- 若未伪装的包出现 `.py`、禁入目录或哈希不符 → 直接记 `FAIL`，停止后续用例。
- 保留 `data\test-reports\finsight-smoke-*.json`。

### CM-02 一键安装（干净目录）

```powershell
powershell -ExecutionPolicy Bypass -File .\Install-All.ps1
```

- 在**空白机**验证 `Install-Environment.ps1` 的 `winget` / `npm` 安装分支（记录耗时与是否需管理员）。
- 预期：最后输出 `[RESULT] PASS`；`Check-Environment.ps1` 为 `PASS`（未填 Key 时为 `PASS_WITH_WARNINGS`，WARN 只应是 Key/Token/数据目录类）。
- 失败时保留 `Check-Environment.ps1 -Json` 输出与报错原文，标 `FAIL` 或 `BLOCKED`（缺人工/网络）。

### CM-03 编译运行时与路由烟测（无需 Key）

```powershell
# 已有 Test-FinSight.ps1 覆盖：--help / freshness / market.cli status / route matrix
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1 -SkipManifest
# 额外单测：真实入口只路由、不执行研究
node .\driver\interfaces\entry.mjs --task "分析宁德时代(300750.SZ)最近一年的营收与盈利能力" --route-only
```

- 预期：
  - `py-dispatcher-help` / `py-freshness` / `py-market-status` / `route-intent-matrix` 均为 `PASS`；
  - route-only 输出 JSON 中 `ok=true`、`route="stock"`、`codes=["300750.SZ"]`；
  - 无 Key 时 `Check-Environment` 中的 `DEEPSEEK_API_KEY` / `TUSHARE_TOKEN` WARN 属预期，不判失败。

### CM-04 配置密钥

```powershell
# 复制模板（若不存在），再编辑 config\secrets\.env
Copy-Item .\config\examples\.env.example .\config\secrets\.env
notepad .\config\secrets\.env
```

填入 `DEEPSEEK_API_KEY=...` 与 `TUSHARE_TOKEN=...` 后重跑：

```powershell
powershell -ExecutionPolicy Bypass -File .\Check-Environment.ps1 -Json
```

- 预期：`fail=0`，Key / Token 项变为 `PASS`；`verdict=PASS`。
- **禁止**把真实 `.env` 内容或密钥粘贴进证据文件 / 截图；只记录「已配置」与检查状态。

### CM-05 真实个股研究闭环（FUNCTION PASS 核心）

```powershell
node .\driver\interfaces\entry.mjs --task "分析宁德时代(300750.SZ)最近一年的营收与盈利能力"
```

- 记录输出 JSON 中的：`route` / `status` / `delivery` / `runId` / `report` / `warnings` / `dq` / `research`。
- 检查 `report` 指向的文件存在且可打开（UTF-8 中文正常）；
- 归档追溯：

```powershell
node .\driver\archive\archive.mjs --list --subject 300750.SZ
node .\driver\archive\archive.mjs --open <runId>
```

- 也可用脚本收口（需要联网 + 密钥，执行完整研究并落证据日志）：

```powershell
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1 -Task "分析宁德时代(300750.SZ)最近一年的营收与盈利能力" -ExecuteResearch
```

- 通过条件（同时满足）：
  1. `runId` 非空，`report` 文件存在并包含对应标的与数据期间；
  2. 数据来源真实（采集/缓存状态、`dq`、报告披露可追溯）；
  3. `status` 为 `PASS` 或 `PASS_WITH_WARNINGS`（带已披露 WARN 可接受；不得伪造 PASS）；
  4. 归档列表可查到本次 `runId`；
  5. `data\test-reports\finsight-smoke-*.json` 中 `research-run` 非 `FAIL`。
- 任一条件不满足：按现象标 `FAIL`（逻辑错误）或 `BLOCKED`（缺 Key/网络等外部条件），并在报告中写明。

### CM-06 WebUI 启动与面板

```powershell
powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1
```

- 根据终端打印的地址访问 `http://localhost:<webPort>/`（官方 WebUI）与 `/finsight/`（FinSight 面板）。
- 预期：`/`、`/finsight/`、`/api/info` 均有响应（HTTP 200）；面板可提交任务并查询状态；任务完成后报告路径可读。
- 停止：

```powershell
powershell -ExecutionPolicy Bypass -File .\system\runtime\launcher\stop.ps1 -All
```

### CM-07 普通卸载与重装（保留用户数据）

```powershell
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1            # 预览：核对待删文件与保留范围
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Apply     # 普通卸载：保留 data\ 与 config\secrets\
```

- 预期：命令结束无残留进程；卸载日志路径 `%TEMP%\finsight-uninstall-*.log` 存在；`data\research\` 与 `config\secrets\.env` 保留。
- 重新解压同一 ZIP 到原目录/新目录 → `Install-All.ps1` → 启动后查询历史研究（`archive.mjs --list --subject 300750.SZ`），原 `runId` 可追溯。

### CM-08 完全卸载（可选，用专门的空白测试机/快照）

```powershell
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Full -Apply
```

- 预期：按提示输入 `DELETE ALL` 后，`data\`、`config\secrets\`、`.venv\`、`logs\` 一并删除；系统级 Node.js / Python / OpenCode CLI 与全局凭据不受影响；完成后残留检查通过。
- 记录控制台输出并确认无程序文件残留。

---

## 4. 证据回填模板

将下列字段随同 `data\test-reports\*.json`、`%TEMP%\finsight-uninstall-*.log` 与被测 ZIP 的 SHA256 一起回传（**不要回传含密钥的 `.env`**）。

```text
测试日期：
测试人 / 机器标识：
系统版本（winver / OS build）：
架构（x64）：
PowerShell 版本：
预装软件：Node.js ____ / npm ____ / Python ____ / OpenCode CLI ____（版本）
是否空白机（是/否，说明）：
ZIP SHA256（本地实算）：
SHA256SUMS.txt 期望值：
测试目录（路径）：
网络情况（可访问 GitHub / DeepSeek / Tushare：是/否）：

| 用例 | 结果（PASS / PASS_WITH_WARNINGS / FAIL / BLOCKED） | 实际现象 / 关键输出 | 证据路径或附件 |
| :-- | :-- | :-- | :-- |
| CM-01 包完整性 |  |  |  |
| CM-02 一键安装 |  |  |  |
| CM-03 烟测与路由 |  |  |  |
| CM-04 配置密钥 |  |  |  |
| CM-05 真实研究闭环 |  | runId= ; status= ; delivery= ; report= |  |
| CM-06 WebUI |  |  |  |
| CM-07 普通卸载 + 重装 |  |  |  |
| CM-08 完全卸载（可选） |  |  |  |

阻塞 / 失败项说明（含完整报错原文、发生步骤、是否可复现）：
```

---

## 5. 判定标准与预期告警

| 现象 | 判定 |
| :-- | :-- |
| 未填 `DEEPSEEK_API_KEY` / `TUSHARE_TOKEN` 导致 `WARN` | 预期告警，**不阻断** CM-01~CM-03；CM-05 前必须补齐 |
| `Check-Environment.ps1` 显示 `.venv` 为 optional / 缺失 | 发行包用编译运行时，属正常 |
| 首次运行缺行情缓存 / 数据检查 WARN | 允许，需在报告中注明；真实研究前可按 `INSTALL.md` 采集/同步 |
| 研究 `status=PARTIAL` 或 `delivery=PASS_WITH_WARNINGS` | 允许带警告，但必须披露原因；不得把未完成说成 PASS |
| 哈希不符 / 包内出现 `.py` / 安装脚本失效 / 报告文件缺失 | `FAIL`，阻塞交付 |
| 缺 Key、网络不可达、无管理员权限导致 `winget` 无法执行 | `BLOCKED`（记录缺什么、需谁解锁） |

**总体通过门槛**：CM-01~CM-07 均非 `FAIL`，且 CM-05 满足闭环条件 → 可由作者签署 **FUNCTION PASS**。此前版本只能维持 **PREVIEW / PASS_WITH_WARNINGS**。

---

## 6. 常见问题定位

| 现象 | 排查 |
| :-- | :-- |
| `Install-Environment.ps1` 找不到 `winget` | Windows 旧版本或应用安装程序缺失；安装 App Installer 后重试，或预装 Node ≥20 / Python ≥3.12 / OpenCode CLI v2 再执行 `Install-All.ps1` |
| `Python dependencies FAIL` | 确认 `runtime\python\finsight-py.exe` 存在；仍失败时重解压 ZIP，勿用开发机 `.venv` 覆盖 |
| `Check-Environment` 中 L2 `config/secrets/.env` WARN | 运行 `Setup-Project.ps1` 或手动从 `config\examples\.env.example` 复制 |
| WebUI 打不开 | 先看终端端口与 `/api/info`；跑 `Check-Environment.ps1` 查 L1/L3/L4；确认先启动后端再访问 |
| 研究输出 `缺少模型凭证` | 检查 `config\secrets\.env` 的 `DEEPSEEK_API_KEY` 与 `~/.local/share/opencode/auth.json` |
| 卸载拒绝执行 | 确认目录不是含 `.git` 的开发工作树；发行包解压目录不应有 `.git` |
| 需要完整环境检查 | `powershell -ExecutionPolicy Bypass -File .\Check-Environment.ps1 -Json` |
