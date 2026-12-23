# 公开快照清单（PUBLIC SNAPSHOT）

> 本目录由 `release/scripts/export-public.mjs` 从**私有开发工程**按白名单导出，**不是**开发工作树。
> 私有开发工程（含 `opencode-webui-source/`、测试、构建缓存、运行数据、Git 历史）**不随本仓库公开**。

- **来源 commit**：`b92aee8d97088a5b66cc7d6adc973adcf80b0124`（分支 `master`）
- **导出时间**：2026-12-23T01:58:01.053Z
- **文件数**：140
- **总体积**：1.29 MB
- **发行包**：`FinSight-2.1.0-Windows-x64.zip` 作为 GitHub Release 附件分发，**不入 Git**（见 `SHA256SUMS.txt`）

## 公开内容

| 目录 / 文件 | 说明 |
| :-- | :-- |
| 根目录文档 | README / INSTALL / RELEASE-NOTES / CHANGELOG / LICENSE / SECURITY / THIRD-PARTY-NOTICES / CROSS-MACHINE-TEST |
| 安装与卸载脚本 | `Install-All.ps1` / `Install-Environment.ps1` / `Setup-Project.ps1` / `Check-Environment.ps1` / `Start-FinSight.ps1` / `Uninstall-FinSight.ps1` / `Test-FinSight.ps1` + `release/scripts/launcher-install/uninstall-finsight.ps1` |
| 根元数据 | `VERSION` / `pyproject.toml` / `package.json` / `requirements.lock` / `opencode.json` |
| `driver/` | 研究引擎与确定性运行时源码（Python 源码已编译为 `runtime/python/finsight-py.exe`） |
| `system/` | 规则、预算、记忆体脚本、启动器、AI 守卫 |
| `config/` | 默认配置、Schema、`.env.example` |
| `analysts/` | 技能、模板、工作流、P12 规则 |
| `webui/` | FinSight 面板源码（非 OpenCode WebUI 上游源码） |
| `.opencode/plugins/` | 继承插件（已默认关闭） |

## 文件清单

| 路径 | 大小 |
| :-- | :-- |
| `README.md` | 3730 B |
| `INSTALL.md` | 15605 B |
| `RELEASE-NOTES.md` | 4335 B |
| `CHANGELOG.md` | 1536 B |
| `LICENSE` | 373 B |
| `SECURITY.md` | 598 B |
| `THIRD-PARTY-NOTICES.md` | 886 B |
| `CROSS-MACHINE-TEST.md` | 10851 B |
| `SHA256SUMS.txt` | 741 B |
| `VERSION` | 6 B |
| `pyproject.toml` | 1015 B |
| `package.json` | 69 B |
| `requirements.lock` | 630 B |
| `opencode.json` | 1809 B |
| `Install-All.ps1` | 3838 B |
| `Install-Environment.ps1` | 10937 B |
| `Setup-Project.ps1` | 18581 B |
| `Check-Environment.ps1` | 15775 B |
| `Start-FinSight.ps1` | 1603 B |
| `Uninstall-FinSight.ps1` | 1639 B |
| `Test-FinSight.ps1` | 14632 B |
| `release/scripts/launcher-install/uninstall-finsight.ps1` | 11271 B |
| `driver/acquisition/data_fetchers/common-fetch.ps1` | 4192 B |
| `driver/acquisition/data_fetchers/fetch-index-history.ps1` | 6368 B |
| `driver/acquisition/data_fetchers/fetch-macro-p1.ps1` | 13093 B |
| `driver/acquisition/data_fetchers/fetch-market-breadth.ps1` | 11641 B |
| `driver/acquisition/data_fetchers/fetch-treasury.ps1` | 17440 B |
| `driver/acquisition/data_fetchers/raw-capture.ps1` | 7252 B |
| `driver/acquisition/market/README.md` | 5165 B |
| `driver/acquisition/scripts/run-collect.ps1` | 9624 B |
| `driver/archive/archive.mjs` | 13687 B |
| `driver/core/paths/index.mjs` | 2072 B |
| `driver/core/paths/__init__.py` | 4034 B |
| `driver/core/__init__.py` | 44 B |
| `driver/engines/history/history.mjs` | 15656 B |
| `driver/engines/industry/industry.mjs` | 40270 B |
| `driver/engines/market/market.mjs` | 18256 B |
| `driver/engines/multi/multi.mjs` | 34244 B |
| `driver/engines/stock/core.mjs` | 49223 B |
| `driver/engines/theme/theme.mjs` | 21067 B |
| `driver/interfaces/bridge/bridge-server.mjs` | 25609 B |
| `driver/interfaces/entry.mjs` | 16116 B |
| `driver/maintenance/backbone.mjs` | 21493 B |
| `driver/maintenance/cleanup-data.mjs` | 13459 B |
| `driver/pipeline/backend/README.md` | 4381 B |
| `driver/pipeline/p12/p12.mjs` | 6611 B |
| `driver/pipeline/scripts/common.ps1` | 2750 B |
| `driver/pipeline/scripts/run-daily-chain.ps1` | 12042 B |
| `driver/pipeline/scripts/run-task.ps1` | 3058 B |
| `driver/reporting/fs_report.mjs` | 21261 B |
| `driver/reporting/report-files.mjs` | 11055 B |
| `driver/verdict/quality.mjs` | 31708 B |
| `system/aios-core/route-intent.mjs` | 8190 B |
| `system/budget/cache-usage.config.json` | 1950 B |
| `system/budget/lib/cache-account-cli.mjs` | 13140 B |
| `system/budget/lib/deepseek-cache-summary.mjs` | 50363 B |
| `system/memory/adapter/memory-source.mjs` | 5791 B |
| `system/memory/profile.json` | 541 B |
| `system/memory/README.md` | 6034 B |
| `system/memory/scripts/aios-guard.mjs` | 5719 B |
| `system/memory/scripts/aios-memory-search.mjs` | 10465 B |
| `system/memory/scripts/aios-preflight.mjs` | 5312 B |
| `system/memory/scripts/brief-usage.mjs` | 5775 B |
| `system/memory/scripts/build-index.mjs` | 3986 B |
| `system/memory/scripts/check-inheritance.mjs` | 2982 B |
| `system/memory/scripts/context-budget.mjs` | 5700 B |
| `system/memory/scripts/context-loop.mjs` | 5577 B |
| `system/memory/scripts/context-packet.mjs` | 7489 B |
| `system/memory/scripts/context-proof.mjs` | 11696 B |
| `system/memory/scripts/cost-reconcile.mjs` | 20050 B |
| `system/memory/scripts/distill-check.mjs` | 9935 B |
| `system/memory/scripts/format-check.mjs` | 6239 B |
| `system/memory/scripts/framework/project-profile.mjs` | 4015 B |
| `system/memory/scripts/lib/profile.mjs` | 4495 B |
| `system/memory/scripts/memory-audit.mjs` | 9770 B |
| `system/memory/scripts/memory-brief.mjs` | 6463 B |
| `system/memory/scripts/memory-consolidate.mjs` | 16432 B |
| `system/memory/scripts/memory-db.mjs` | 26894 B |
| `system/memory/scripts/memory-search-check.mjs` | 6165 B |
| `system/memory/scripts/promote-check.mjs` | 17247 B |
| `system/memory/scripts/read-brief.mjs` | 12216 B |
| `system/memory/scripts/request-breakdown.mjs` | 9608 B |
| `system/memory/scripts/round-index.mjs` | 8775 B |
| `system/memory/scripts/round-status.mjs` | 9823 B |
| `system/memory/scripts/runtime-events.mjs` | 3318 B |
| `system/memory/scripts/shell-brief.mjs` | 11704 B |
| `system/memory/scripts/t024-check.mjs` | 4974 B |
| `system/memory/scripts/t025-check.mjs` | 11919 B |
| `system/memory/scripts/token-baseline.mjs` | 5721 B |
| `system/memory/scripts/user-lock.mjs` | 8899 B |
| `system/memory/scripts/verify-changes.mjs` | 6854 B |
| `system/memory/scripts/webfetch-brief.mjs` | 11863 B |
| `system/memory/seed/memory-seed.json` | 16116 B |
| `system/opencode/capabilities.mjs` | 8477 B |
| `system/opencode/plugins/aios-context-budget.js` | 8095 B |
| `system/opencode/plugins/aios-context-router.js` | 18948 B |
| `system/project/profile.json` | 880 B |
| `system/rules/fin-review-policy.md` | 14089 B |
| `system/runtime/launcher/lib/ports.ps1` | 1640 B |
| `system/runtime/launcher/lib/state.ps1` | 3484 B |
| `system/runtime/launcher/README.md` | 11115 B |
| `system/runtime/launcher/start-hidden.vbs` | 662 B |
| `system/runtime/launcher/start.ps1` | 40607 B |
| `system/runtime/launcher/stop.ps1` | 3478 B |
| `config/defaults/collection_policy.json` | 1750 B |
| `config/defaults/collection_target.json` | 4957 B |
| `config/defaults/context.json` | 1999 B |
| `config/defaults/criteria.json` | 7765 B |
| `config/defaults/data-retention.json` | 1841 B |
| `config/defaults/data_availability.json` | 2984 B |
| `config/defaults/data_sources.json` | 2523 B |
| `config/defaults/depth.json` | 1333 B |
| `config/defaults/macro-manual.json` | 2912 B |
| `config/defaults/model-picks.json` | 3192 B |
| `config/defaults/pharma_parse_rules.md` | 2797 B |
| `config/defaults/quality.json` | 1523 B |
| `config/defaults/sampling_roster.json` | 217 B |
| `config/defaults/settings.json` | 4670 B |
| `config/defaults/treasury-manual.json` | 1039 B |
| `config/schemas/evidence_row.schema.json` | 2027 B |
| `config/schemas/gap_row.schema.json` | 1426 B |
| `config/examples/.env.example` | 1523 B |
| `.opencode/plugins/aios-context-budget.js` | 263 B |
| `.opencode/plugins/aios-context-router.js` | 263 B |
| `analysts/skills/finsight-research/SKILL.md` | 3653 B |
| `analysts/skills/viewpoint-flow/SKILL.md` | 3894 B |
| `analysts/skills/viewpoint-macro/SKILL.md` | 3711 B |
| `analysts/skills/viewpoint-value/SKILL.md` | 3582 B |
| `analysts/templates/copper-tc.md` | 1455 B |
| `analysts/templates/criteria-check.md` | 1266 B |
| `analysts/templates/daily-status.md` | 1237 B |
| `analysts/templates/requirement.md` | 2085 B |
| `analysts/workflows/find-metric.md` | 4668 B |
| `analysts/workflows/RUNBOOK-finance-engine.md` | 11365 B |
| `analysts/workflows/task-link-contract-v2.md` | 2854 B |
| `analysts/p12/final-report.md` | 4731 B |
| `analysts/p12/viewpoints.md` | 10253 B |
| `webui/index.html` | 171329 B |
| `webui/preset.js` | 8617 B |
| `webui/NOTICE.md` | 920 B |
