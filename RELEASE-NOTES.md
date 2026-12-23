# FinSight 2.1.0-preview.1 · Release Notes

> 状态：**PREVIEW**（未达到 Stable；BUILD PASS / INSTALL PASS（干净目录·本机）/ 跨电脑 FUNCTION PASS 待按 `CROSS-MACHINE-TEST.md` 验证）

## 本轮变更

1. **Python 金融驱动编译封装（WP2）**：统一 `FINSIGHT_ROOT` 路径契约；唯一调度入口 `driver/py_dispatcher.py`（`finsight-py.exe <script.py>` / `-m <module>`）；Nuitka 4.4.4 Standalone 编译为 `runtime/python/finsight-py.exe` + 依赖；Node 引擎/日链/阶段子进程统一走编译调度器。已删除 12 个生产链路无引用的 Python 脚本并重新编译/打包。
2. **最终发行包（WP3/WP4）**：发行包内 **0 个 `.py` 文件**；白名单 v3：ZIP 共 **914 个文件**（含 `MANIFEST.json` 自身与 `runtime/python` 732 个文件）、**109.40 MB**；`MANIFEST.json` 逐文件 SHA256（913 条全部一致）、禁入项 0。
3. **OpenCode WebUI 真实源码编译**：`webui-app.bin` 2,877 资源 / 24.52 MB，由 `opencode-webui-source` v2.2.0 快照 + bun 1.4.4 构建；运行时冒烟 `/health`、`/finsight/`、`/`、`/api/info` 全部 200。
4. **安装/卸载体系**：安装脚本会自动识别编译后的 Python 运行时（无需 `.venv`/pip）；卸载支持普通卸载（保留 `data/`、`history/`、`config/secrets/`）与完全卸载（`-Full -Apply`，二次确认 + 日志 + 残留检查）。
5. **跨电脑测试铺垫**：新增根级只读烟测脚本 `Test-FinSight.ps1`（校验 `MANIFEST.json` SHA256、`.py=0`、分层环境检查、编译运行时探针、路由矩阵；`-Task` 可做入口路由或 `-ExecuteResearch` 真实研究，并写出 `data/test-reports/finsight-smoke-*.json` 证据）与测试手册 `CROSS-MACHINE-TEST.md`（用例 CM-01~CM-08、回填模板、判定口径、排障表）；公开仓库/Release 同步包含。
6. **干净目录验收（本机）**：解压最终 ZIP → `Install-All.ps1` PASS（PASS=42 WARN=3 FAIL=0，WARN 仅为未填 Key/Token）；编译运行时 `--help` / freshness / stock_plan / `-m market.cli status` / `cli.py --help` / Node `entry.mjs --route-only` 均通过；包内 `.py=0`；`Test-FinSight.ps1` 在解压包上 PASS_WITH_WARNINGS（仅未填 Key 预期告警）。
7. **卸载残留修复**：普通卸载会一并清理 `runtime/` 目录树，修复卸载后 `runtime/python/*` 空目录导致的残留告警；卸载后 `residual check: clean`，用户数据 `data/`、`config/secrets/` 保留。
8. **发行目录统一**：发行包、`SHA256SUMS.txt`、文档副本与校验报告统一输出到 `release/` 根目录，打包暂存位于 `build/package/`；不再生成根级 `dist/` 目录。

## 已知限制（Preview 原因）

1. **体积**：Nuitka Standalone 含 CPython 运行时 + pandas/pyarrow/duckdb/numpy/tushare 等原生依赖，`runtime/python` 解压约 244 MB，ZIP 约 109 MB（上一轮源码包约 27 MB）。
2. **独立新机 / 真实金融研究 FUNCTION PASS 未执行**：干净目录安装在本机完成；无开发者缓存/凭据的新 Windows 机器上的真实个股研究闭环（采数→计算→AI→报告→归档）仍需人工验收；`Install-Environment` 的 winget/npm 安装分支未在空白机验证。请按 `CROSS-MACHINE-TEST.md` 执行并回填证据（CM-05 为核心门槛）。
3. **FinSight 自有代码许可证尚未确定**：`LICENSE` 仍为占位文本，发布前由作者确认；上游 OpenCode 为 MIT，第三方依赖许可见 `THIRD-PARTY-NOTICES.md`。
4. **OpenCode CLI 由安装脚本安装**：`npm install -g @opencode/cli`（v2），不随 ZIP 分发；Bun / Nuitka / MinGW64 仅为开发构建依赖，用户运行不需要。
5. **公开仓库与预发布**：公开仓库 `Wise-scholar-Li/FinSight-Analytics`（公开快照）与 GitHub Releases 预发布（标签 `v2.1.0-rc1`）承载发行包 ZIP、`SHA256SUMS.txt` 与文档；ZIP 不进 Git 历史。

## 资产

| 文件 | 说明 |
| :-- | :-- |
| `FinSight-2.1.0-Windows-x64.zip` | 用户发行包（约 109.40 MB，解压后含 `Test-FinSight.ps1` / `CROSS-MACHINE-TEST.md`） |
| `SHA256SUMS.txt` | 资产 SHA256 校验 |
| `CROSS-MACHINE-TEST.md` | 跨电脑 / 独立新机验收手册（用例、证据模板、判定口径） |
| `RELEASE-NOTES.md` | 本文件 |
| `INSTALL.md` | 安装说明（包内同名文档） |
