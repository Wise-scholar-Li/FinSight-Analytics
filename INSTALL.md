# FinSight · 安装与运行说明（独立部署版）

> 定位：个人工作室的轻量 AI 金融研究助手。PowerShell 下按顺序执行即可。

## 1. 依赖

| 项 | 要求 | 说明 |
| :-- | :-- | :-- |
| Node.js | ≥ 20（计费 CLI 建议 ≥ 22） | 运行研究流水线、WebUI 宿主与档案（无第三方 npm 依赖，全部 `node:` 内置） |
| npm | 随 Node.js 安装 | 用于安装 OpenCode CLI |
| Python | ≥ 3.12 | 数据读取与指标计算（`FINSIGHT_PY` 可指定解释器） |
| Python 运行组件 | 发行包自带编译产物 `runtime/python/finsight-py.exe`（Nuitka Standalone，含 `pyarrow` `duckdb` `tushare` `pandas` 等） | 运行金融驱动不需要 `.venv`；开发者可选 `pip install -r requirements.lock`（见 `requirements.lock`） |
| OpenCode CLI | v2（`@opencode/cli`） | AI 执行引擎 / WebUI 后端（由 `Install-Environment.ps1` 安装） |
| 模型 | DeepSeek API Key | `config/secrets/.env` 的 `DEEPSEEK_API_KEY`，或环境变量，或 OpenCode `auth.json` |
| 数据源 | Tushare Token | `config/secrets/.env` 的 `TUSHARE_TOKEN`（缺省时本地已有数据仍可使用） |
| Bun | 仅开发构建机需要（1.4.4） | **接收方运行不需要安装 Bun**；WebUI 运行由 `release/deploy/webui/webui-app.bin` 提供 |

## 2. 安装（对外发行包 · 分两层）

发行包根目录提供 7 个脚本（真源在 `release/scripts/`，打包时复制到根目录）：

| 脚本 | 职责 |
| :-- | :-- |
| `Install-Environment.ps1` | 第一层：外部运行环境（Node.js / npm / Python / OpenCode CLI v2）；`-CheckOnly` 只检查不安装 |
| `Setup-Project.ps1` | 第二层：项目环境（目录、`.venv`、`requirements.lock` 依赖、配置模板、自检）；支持 `-CheckOnly` / `-RebuildPythonEnv` |
| `Check-Environment.ps1` | 分层检查 L1 系统环境 → L2 项目环境 → L3 程序运行 → L4 AI 执行 → L5 金融功能 |
| `Start-FinSight.ps1` | 启动 FinSight WebUI + Bridge（转调 `system/runtime/launcher/start.ps1 -Ui webui`） |
| `Uninstall-FinSight.ps1` | 卸载程序（默认预览；`-Apply` 执行；始终保留 `data/` 与 `config/secrets/`） |
| `Install-All.ps1` | 一键串联：环境安装 → 项目搭建 → 环境检查；支持 `-CheckOnly` |
| `Test-FinSight.ps1` | 只读烟测与证据收集（MANIFEST SHA256、分层检查、编译运行时、路由/可选真实研究），输出 `data\test-reports\finsight-smoke-*.json`；支持 `-Task` / `-ExecuteResearch` / `-SkipManifest` |

```powershell
cd <解压目录>
powershell -ExecutionPolicy Bypass -File .\Install-Environment.ps1   # 1) 外部运行环境
powershell -ExecutionPolicy Bypass -File .\Setup-Project.ps1         # 2) FinSight 项目环境
powershell -ExecutionPolicy Bypass -File .\Check-Environment.ps1     # 3) 环境与功能检查
powershell -ExecutionPolicy Bypass -File .\Start-FinSight.ps1        # 4) 启动
# 或一键串联：
powershell -ExecutionPolicy Bypass -File .\Install-All.ps1
```

安装后请编辑 `config/secrets/.env` 填入 `DEEPSEEK_API_KEY` / `TUSHARE_TOKEN`（已有配置不会被覆盖）。
安装/初始化脚本均为幂等：重复执行不会删除用户数据，已有的 `.venv`、`.env`、`data/`、`history/` 不会被覆盖。

安装后做一次只读烟测（也可用于后续跨电脑测试的证据收集）：

```powershell
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1
# 可选：带自然语言任务做入口路由/真实研究验证
powershell -ExecutionPolicy Bypass -File .\Test-FinSight.ps1 -Task "分析宁德时代(300750.SZ)最近一年的营收与盈利能力" -ExecuteResearch
```

跨电脑测试用例、环境要求、结果回填模板与判定口径见 `CROSS-MACHINE-TEST.md`。

### 2.1 启动定制 WebUI 与任务接口

```powershell
powershell -ExecutionPolicy Bypass -File system\runtime\launcher\start.ps1 -Ui webui
# 官方 OpenCode WebUI 源码开发模式（修改 opencode-webui-source 时；需 Bun 1.4.4）
powershell -ExecutionPolicy Bypass -File system\runtime\launcher\start.ps1 -Ui webui -Source
# 兼容包装（等价于第一条，内部转调 system launcher）
powershell -ExecutionPolicy Bypass -File release\deploy\webui\start.ps1 -NoBrowser
```

- 访问终端打印的 `http://localhost:<webPort>`：`/` 为官方 OpenCode WebUI（生产编译归档 `release/deploy/webui/webui-app.bin`，标题栏「金融分析台」打开 FinSight 面板）；`/finsight/` 为 FinSight 独立面板（Bridge 任务模式）。固定上游版本/构建信息见 `release/deploy/webui/webui-build.json` 与 `webui/NOTICE.md`。
- 随包 WebUI 模式由启动器在服务端起 Bridge（`FIN_ALLOW_RUN=1`，仅本机 127.0.0.1；请求参数不能开启），面板提交任务后返回 `taskId` 并轮询状态。
- Bridge 任务接口：`POST /run`（JSON `{task}` → 研究任务；空 body → 日链整链）、`GET /status`、`GET /task/<taskId>`、`GET /tasks`、`GET /report`；任务状态 `accepted → running → driver_completed → ai_processing → completed / failed`，研究任务完成后关联 `runId`、报告路径与 Archive 状态。
- 停止：`powershell -ExecutionPolicy Bypass -File system\runtime\launcher\stop.ps1 -All`。

### 2.2 卸载与重装

- 卸载入口：`Uninstall-FinSight.ps1`（转调 `release/scripts/launcher-install/uninstall-finsight.ps1`）：
  - 默认只预览（显示根路径、待删文件数、保留的数据范围）；`-Apply` 执行**普通卸载**：先停止 FinSight 进程，再按 `MANIFEST.json#fileList` 删除程序文件与 `.venv`（`-KeepVenv` 可保留），**保留** `data/` 与 `config/secrets/`（研究报告/归档/记忆/本地凭据）。
  - `-Full -Apply` 执行**完全卸载**：额外删除 `data/`、`config/secrets/`、`.venv`、`logs/`，需手动输入 `DELETE ALL` 二次确认。
  - 两种模式都不删除系统级 Node.js / Python / OpenCode CLI 与全局 OpenCode 凭据；卸载日志写到 `%TEMP%\finsight-uninstall-<时间>.log`；完成后做残留检查。
  - 拒绝在含 `.git` 的开发工作树中执行。
- 重装：解压同一 Release ZIP 到新目录（或原目录，若普通卸载保留了 `data/` 与 `config/secrets/`）→ 执行 `Install-All.ps1` → 启动并查询历史研究。

> **Python 解释器解析顺序**（统一约定）：
> 1. 环境变量 `FINSIGHT_PY`（显式指定，优先）
> 2. 项目 `.venv/Scripts/python.exe`（Windows）或 `.venv/bin/python`（POSIX）
> 3. PATH 上的 `python` / `python3`
>
> 缺 `.venv` 时：`pipeline`/`stages` 的 Tushare 同步阶段会 SKIP 并给出提示（不崩溃）；不影响东财采集与本地计算。可通过 `uv sync` 或上面的 venv 命令初始化。其它环境变量：`FINSIGHT_ROOT`（项目根，默认按脚本位置推导）。

## 3. 启动研究（自然语言入口）

```powershell
node driver/interfaces/entry.mjs --task "分析宁德时代(300750.SZ)最近一年的营收与盈利能力"
node driver/interfaces/entry.mjs --task "对比宁德时代、比亚迪和亿纬锂能"
node driver/interfaces/entry.mjs --task "观察最近三个月的A股市场表现"
```

输出包含：`route / status / runId / delivery / report / warnings`；报告落在 `data/research/<runId>/report.md` 并自动归档。

## 4. 研究档案

```powershell
node driver/archive/archive.mjs --list --subject 300750.SZ   # 历史查询
node driver/archive/archive.mjs --open <runId>               # 打开报告
node driver/archive/archive.mjs --compare --a <id1> --b <id2># 历史比较（自动拦截单位/期间不一致）
node driver/interfaces/entry.mjs --task "基于宁德时代上次研究继续分析现金流变化"  # 续研（新 runId + parent）
node driver/archive/archive.mjs --rebuild                    # 索引重建
```

## 5. 目录说明

| 目录 | 内容 | 说明 |
| :-- | :-- | :-- |
| `driver/` | 金融业务源码：六引擎（`engines/`）、统一入口与 Bridge/CLI（`interfaces/`）、P11/P12 与后端（`pipeline/`）、采集（`acquisition/`）、计算（`calculation/`）、报告（`reporting/`）、归档（`archive/`）、质检（`verdict/`） | C1 起统一归位 |
| `system/`（aios / rules / opencode / budget / memory / project / runtime） | AI-OS 系统能力：路由（`system/aios-core/route-intent.mjs`）、规则副本、能力开关、计费、记忆体单一根（`system/memory/`：规则/需求/桥接/财经保留 + `store/memory.db`）、启动器运行时（`system/runtime/launcher/`） | |
| `analysts/` | 研究规则唯一真源：governance / skills（`finsight-research`）/ p12 / workflows / templates / evidence | P11/P12 真实读取来源 |
| `webui/` | FinSight 面板源码唯一真源：`index.html` / `preset.js`（标准输入文本目录 `FSPreset.catalog()` 与生成 / 当前会话自动注入提交 / Bridge 回退）/ `NOTICE.md`；标准文本清单见 `proj-design/standard-inputs.md`，空输入默认第一版日报（`fs_report.mjs`，目标/规则/补充数据见 `proj-design/first-version-analysis.md`） | 独立 UI/面板目录，不嵌套在 release 下 |
| `release/` | 发布/构建工具与发行产物：`scripts/{build,build-webui,build-node,package,check-env,check-package}.mjs/.ps1`、`scripts/launcher-install/`、`deploy/webui/`（含 `overlay/`、`server.mjs`、`webui-app.bin`）、`scripts/setup.*`、`scripts/setup-schedule.ps1`；根目录输出 ZIP、`SHA256SUMS.txt`、发行文档与校验报告 | 统一构建与白名单打包（发行产物与工具同目录，不再使用 `dist/`） |
| `config/` | 配置层唯一归属：`defaults/`（规则/默认配置）、`schemas/`（契约）、`examples/.env.example`、`secrets/`（本地受保护，不入包） | 原 `finance_engine/` 已删除；密钥/本地 models.json 不入包 |
| `data/evidence/` | 金融证据台账 `03-fin-evidence.md` 与 `research/2026-12-18-cycle1-battery.md` | 原 `fin-office/` 已移除；工程阶段报告归并至 `history/`（`architecture/finsight-v3-architecture.md`、`changes/v3-migration-and-cleanup.md`、`versions/finsight-2.x-releases.md`）；治理规则见 `analysts/governance/` |
| `.opencode/`（薄入口） | 项目插件入口 / 能力开关 / 计费（`system/memory/` 为记忆与知识唯一根，不随包分发用户数据） | |
| `data/` | 运行与业务数据：`research/`（运行报告+归档+ingest/state）、`market/`、`financial/`、`reports/`、`logs/`、`cache/`、`evidence/` | 打包只带 `reports/TEMPLATE-finance.md` 与空壳 `research/archive/{schema.json,index.jsonl}`；记忆/知识在 `system/memory/` |
| `proj-design/` | 项目设计与分析结果记录：架构/组件/基础设施说明、ADR、验收清单、UI 评审、V1 基线与截图 | 历史分析档案，保留在项目根供查阅；截图不入库/不入包 |
| `history/` | 工程历史：`architecture/finsight-v3-architecture.md`、`changes/v3-migration-and-cleanup.md`、`versions/finsight-2.x-releases.md`、`evidence/`、`archive/` | 与 `data/research/`、`data/evidence/` 职责分离 |
| `.venv/` | Python 虚拟环境（自行创建，不随包分发） | 可删重装 |
| `build/` | 本地构建工作区：Node Bundle（`build/node/`）、Python Nuitka 产物（`build/python/`）、打包暂存（`build/package/finsight-<ver>/`） | ignored，不随包 |

> 外部可选：`opencode` CLI（WebUI/会话/整链 AI 段需要）与重新编译官方 WebUI 时的上游源码（锁定 commit 见 `release/deploy/webui/webui-build.json`）；Release 运行只需要 `webui-app.bin`，不依赖 `opencode-webui-source/`。

## 6. 常见问题

| 现象 | 处理 |
| :-- | :-- |
| `缺少模型凭证` | 设 `DEEPSEEK_API_KEY`，或检查 `~/.local/share/opencode/auth.json` |
| `Python 依赖 pyarrow/duckdb` FAIL | 在 `.venv` 里 `pip install pyarrow duckdb`，或设 `FINSIGHT_PY` 指向已有解释器 |
| 同步阶段 SKIP（无 .venv） | 执行 `uv sync` 建 `.venv`，或设 `FINSIGHT_PY`；不影响东财采集与本地计算 |
| 数据检查 FAIL | 首次运行会缺行���缓存：用 `driver/acquisition/market` / `driver/acquisition/scripts/run-collect.ps1` 采集后重试（缓存不随包分发） |
| 研究结果 `research=PARTIAL` | 正常：存在未核验 claim 或数据缺口，报告会写明 |
| 报告中文乱码 | 确认运行环境为 UTF-8（脚本已内置 `PYTHONUTF8=1`） |
| WebUI 打不开 / `can't reach this server` | 后端须先起：检查 `/api/info` 是否 200、代理密码/端口是否正确；先跑 `Check-Environment.ps1` 定位 L1/L3/L4 失败项 |

## 7. 打包（开发者）

```powershell
node release/scripts/build.mjs --webui-src opencode-webui-source # 完整：WebUI 源码编译 + Node Bundle + Python（Nuitka）+ 白名单 ZIP
node release/scripts/build.mjs --skip-webui  # 复用现有 webui-app.bin：Node Bundle + Python（Nuitka）+ 白名单 ZIP
node release/scripts/build-python.mjs        # 单独编译 Python 调度入口（Nuitka Standalone → build/python/dist/）
node release/scripts/package.mjs             # 仅白名单打包（需已编译 Node/Python 入口与 WebUI 归档）
node release/scripts/check-package.ps1       # 解压到临时目录校验（哈希 / 必含 / 禁入 / 无 .py 源码）
node release/scripts/make-release-assets.mjs # 生成 release/ 对外发行资产（文档副本）与 SHA256SUMS.txt；ZIP 已在 release/FinSight-<ver>-Windows-x64.zip
```

发行产物统一落在 `release/` 根目录：`FinSight-<ver>-Windows-x64.zip`、`SHA256SUMS.txt`、`FinSight-<ver>-Windows-x64.verify.json` 及发行文档副本；打包暂存位于 `build/package/finsight-<ver>/`，不再产生根级 `dist/` 目录。

Python 调度与路径契约（WP2）：所有 Node/Python 子进程统一调用 `runtime/python/finsight-py.exe <driver/.../script.py> [args]` 或 `-m <module>`；项目根由 `FINSIGHT_ROOT` 传入并校验存在且可写。

WebUI 基线校验：源码快照 `package.json` version(`2.2.0`) + `bun.lock` SHA256 + bun 1.4.4（源码以快照形式纳入主仓库，无独立 `.git` 时不再比对上游 commit）。

发行资产：`requirements.lock`、`VERSION` 与 7 个根级脚本（6 个安装/启动/卸载脚本 + `Test-FinSight.ps1`，从 `release/scripts/` 复制到发布包根目录）以及 `CROSS-MACHINE-TEST.md` 已纳入白名单；`MANIFEST.json` 记录逐文件 SHA256（`fileHashes`），`check-package.ps1` 解压后会校验。

白名单 INCLUDE（v3）：业务运行代码（`driver` 仅非 `.py` 资源与 Node 产物；Python 由 `runtime/python/` 编译产物提供）、配置层（`config` defaults/schemas/examples）、系统层（`system` `.opencode` `analysts` `release/deploy/webui` 运行产物 + `launcher-install/uninstall-finsight.ps1`）、`webui` 面板与 NOTICE、根配置与文档。

**硬排除**：`.venv`、`node_modules`、`.git`、`build`、`release/` 根级发行资产（ZIP/校验/文档副本）、`release/packages`、用户数据 `data/*`（仅留 `data/reports/TEMPLATE-finance.md` 与空壳 `data/research/archive/{schema.json,index.jsonl}`）、`config/secrets/`（含 `.env`）与 `config/defaults/models.json`；构建/安装开发脚本（`release/scripts/*` 除卸载引擎）、`release/deploy/webui/overlay` 源码叠加层与 `preview.config.mjs`、`driver/tests`、`driver/diagnostics`、测试模块 `driver/acquisition/market/selftest.py`、`history/`、`opencode-webui-source/`、`system/opencode/skills`、旧顶层目录均不得入包。打包后脚本会断言禁入项未进入 STAGE。
