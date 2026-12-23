# FinSight Analytics · Releases

个人金融研究助手的 **Windows 发行仓库**：包含用户文档、安装/卸载/环境搭建脚本、发行包运行时源码（不含 OpenCode WebUI 上游源码）与正式发行资产。

## 下载

从 Releases 页面下载最新版本：

- `FinSight-<version>-Windows-x64.zip`
- `SHA256SUMS.txt`
- `RELEASE-NOTES.md`

## 安装（Windows 10/11 x64）

```powershell
# 1) 解压 ZIP 到任意目录（路径不要含中文更稳妥）
# 2) 一键安装（外部运行环境 → 项目环境 → 分层检查）
powershell -ExecutionPolicy Bypass -File .\Install-All.ps1
# 3) 编辑 config\secrets\.env 填入 DEEPSEEK_API_KEY / TUSHARE_TOKEN
# 4) 启动
powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1
```

详细说明见包内 `INSTALL.md`。

## 卸载

```powershell
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1            # 预览
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Apply     # 普通卸载（保留 user data）
powershell -ExecutionPolicy Bypass -File .\Uninstall-FinSight.ps1 -Full -Apply  # 完全卸载（二次确认）
```

## 校验

```powershell
Get-FileHash .\FinSight-<version>-Windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

已解压发行包后，可一键做只读烟测并生成证据 JSON（`data\test-reports\finsight-smoke-*.json`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1
```

跨电脑 / 独立新机验收步骤、用例与回填模板见 `CROSS-MACHINE-TEST.md`。

## 状态说明

当前版本为 **Preview**。编译型发行包（Python 以 Nuitka Standalone 编译为 `runtime/python/finsight-py.exe`，发行包内 `.py` 数量为 0）、干净目录安装与包校验已通过；独立新机功能验收（真实研究闭环）仍待完成，详见 `RELEASE-NOTES.md`。

## 目录说明

| 路径 | 内容 |
| :-- | :-- |
| `README.md` / `INSTALL.md` / `RELEASE-NOTES.md` / `CHANGELOG.md` / `SECURITY.md` / `THIRD-PARTY-NOTICES.md` | 用户文档与发行说明 |
| `LICENSE` | 许可证（当前为占位，待作者最终确认） |
| `SHA256SUMS.txt` | 发行资产 SHA256 清单 |
| `Install-All.ps1` / `Install-Environment.ps1` / `Setup-Project.ps1` / `Check-Environment.ps1` | 安装 → 环境搭建 → 项目初始化 → 分层自检脚本 |
| `Start-FinSight.ps1` / `Uninstall-FinSight.ps1` + `release/scripts/launcher-install/uninstall-finsight.ps1` | 启动脚本、卸载脚本与卸载引擎 |
| `Test-FinSight.ps1` / `CROSS-MACHINE-TEST.md` | 干净机烟测/证据收集脚本与跨电脑测试手册（含用例、回填模板、判定口径） |
| `VERSION` / `pyproject.toml` / `package.json` / `requirements.lock` / `opencode.json` | 项目元数据与配置（脚本定位项目根所需） |
| `driver/` | 六类研究引擎与确定性运行时源码（Python 源码已编译为 `runtime/python/finsight-py.exe`，不公开 `.py`） |
| `system/` | 规则、预算、记忆体脚本、启动器 |
| `config/` | 默认配置、Schema、`.env.example`（不含密钥与本机模型配置） |
| `analysts/` | 技能、模板、工作流、P12 规则 |
| `webui/` | FinSight 面板源码（非 OpenCode WebUI 上游源码） |
| `.opencode/plugins/` | 继承插件（默认关闭） |
| `PUBLIC-SNAPSHOT.md` | 本次公开快照的来源 commit、文件清单与体积 |

发行包 `FinSight-<version>-Windows-x64.zip` 通过 GitHub Release 附件分发，**不提交进 Git 仓库**（>100 MB 且为二进制产物）。

> 本仓库是**公开快照**：安装时请下载 Release 里的 ZIP 后按 `INSTALL.md` 操作；仓库内脚本与源码与发行包保持同一结构，便于审计。
