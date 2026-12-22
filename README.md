# FinSight Analytics · Releases

个人金融研究助手的 **Windows 发行仓库**：包含用户文档、公开的核心代码快照（`src/`，不含 OpenCode WebUI 上游源码）与正式发行资产。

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

## 状态说明

当前版本为 **Preview**。编译型发行包（Python 以 Nuitka Standalone 编译为 `runtime/python/finsight-py.exe`，发行包内 `.py` 数量为 0）、干净目录安装与包校验已通过；独立新机功能验收（真实研究闭环）仍待完成，详见 `RELEASE-NOTES.md`。

## 目录说明

| 路径 | 内容 |
| :-- | :-- |
| `README.md` / `INSTALL.md` / `RELEASE-NOTES.md` / `CHANGELOG.md` / `SECURITY.md` / `THIRD-PARTY-NOTICES.md` | 用户文档与发行说明 |
| `LICENSE` | 许可证（当前为占位，待作者最终确认） |
| `SHA256SUMS.txt` | 发行资产 SHA256 清单 |
| `src/` | 公开的核心代码快照（引擎 / 接口 / 技能规则 / 面板源码） |
| `PUBLIC-SNAPSHOT.md` | 本次公开快照的来源 commit、文件清单与体积 |

发行包 `FinSight-<version>-Windows-x64.zip` 通过 GitHub Release 附件分发，**不提交进 Git 仓库**。
