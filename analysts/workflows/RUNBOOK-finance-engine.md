# RUNBOOK — FinSight 运行手册（调度 · 采集 · 入口）

> 归属：FinSight（V3 最终目录）｜ 版本：V0.02 ｜ 更新：2026-12-19
> 关联：`driver/interfaces/entry.mjs`（统一研究入口）、`driver/interfaces/cli/cli.py`（采集/计算/渲染）、`config/defaults/settings.json`（可配参数）、`data/reports/TEMPLATE-finance.md`（报告格式）。
> 定位：运行侧运维入口（怎么跑 / 数据在哪 / 入口是什么）。历史设计记录在 `history/` 与 `fin-office/`，不在此重复。

## 一、目录与路径契约

| 归属 | 路径 | 说明 |
| :--- | :--- | :--- |
| 金融业务源码 | `driver/` | 采集 / 计算 / 引擎 / 报告 / 统一入口（唯一归属） |
| 系统能力 | `system/aios-core/` | 路由、启动、能力开关等非金融实现 |
| 分析规则 | `analysts/` | 规则、模板、视角 skill、runbook |
| 配置层 | `config/` | `defaults/` 默认配置、`schemas/` 契约、`examples/.env.example`、`secrets/.env`（本地受保护，不入库/不入包） |
| 业务数据 | `data/` | `market/` 行情宏观、`financial/` 财务、`reports/` 报告、`research/` 研究、`market/history/` 聚合历史、`logs/` 日志、`memory/` 与 `evidence/` |
| 工程历史 | `history/` | 版本归档与架构历史（只读参考） |
| 发布工具 | `release/` | 构建、白名单打包、check-package、WebUI 部署、安装/卸载脚本 |

> 所有 Python/Node 路径统一走 `driver/core/paths/__init__.py` 与 `driver/core/paths/index.mjs`；不再使用旧 `finance_engine/` 目录。

## 二、运行入口

### 1. 手动研究（六类统一入口）

```powershell
node driver/interfaces/entry.mjs --task "分析宁德时代(300750.SZ)的营收、盈利能力与现金流"
node driver/interfaces/entry.mjs --task "对比宁德时代与比亚迪的盈利质量、现金流、财务风险和估值差异，统一口径并说明不可比项"
node driver/interfaces/entry.mjs --task "分析半导体行业最近表现"
node driver/interfaces/entry.mjs --task "观察最近三个月的A股市场表现"
node driver/interfaces/entry.mjs --task "研究AI算力主题"
node driver/interfaces/entry.mjs --task "比较 <旧runId> 与 <新runId> 两次研究"
```

输出：`route / status / runId / report / warnings`；报告落 `data/research/<runId>/report.md` 并自动归档到 `data/research/archive/`。

### 2. WebUI 面板

```powershell
powershell -ExecutionPolicy Bypass -File system\runtime\launcher\start.ps1 -Ui webui -NoBrowser
```

- 启动后浏览器打开官方 OpenCode WebUI（如 `http://localhost:<port>/`），FinSight 研究面板在 `/finsight/`。
- 停止：`powershell -ExecutionPolicy Bypass -File system\runtime\launcher\stop.ps1 -All`。

### 3. Python 三命令（采集 / 计算 / 渲染）

```powershell
python driver/interfaces/cli/cli.py collect --date 2026-12-18 --dry-run
python driver/interfaces/cli/cli.py analyze --date 2026-12-18
python driver/interfaces/cli/cli.py render  --date 2026-12-18
```

- 产物：`data/reports/<date>/market-state.md/.jsonl`、`finance-analysis-input.md`；输出/审计锁与状态落 `data/logs/`。
- 解释器解析顺序：`FINSIGHT_PY` → 项目 `.venv`（Windows `Scripts\python.exe` / POSIX `bin/python`）→ PATH `python`。
- 采集输出目录：`data/market/`（`driver/acquisition/scripts/run-collect.ps1` 默认）；财务数据落 `data/financial/`。

## 三、每日链（采集 → 同步 → 计算 → 渲染 → 可选报告）

一键脚本：`driver/pipeline/scripts/run-daily-chain.ps1`（默认跑前四步；加 `-WithReport` 追加 AI 段，退出码 = 失败步数）。

| 步 | 命令 / 动作 | 产物 |
| :--- | :--- | :--- |
| 1 | `driver/acquisition/scripts/run-collect.ps1` | 东财采集（指数历史 / 宽度 / 美债 / 宏观）→ `data/market/*.jsonl` |
| 2 | `python -m market.cli sync-{daily,stk-limit,daily-basic,moneyflow,index-daily}` | Tushare Parquet → `data/market/*`、`data/financial/*`（缺 Token 时 SKIP） |
| 3 | `python driver/interfaces/cli/cli.py analyze --date <date> --force` | 桥接 Parquet → JSONL + 五维评分 / 判据 → `data/reports/<date>/market-state.*` |
| 4 | `python driver/interfaces/cli/cli.py render --date <date> --force` | AI 段输入包 → `data/reports/<date>/finance-analysis-input.md`（同时同步 `data-status.jsonl` / `gaps.jsonl`，写 `resource-usage.jsonl`） |
| 5（`-WithReport`） | `node driver/reporting/fs_report.mjs --date <date> --skip-script` | 读取 `analysts/skills/viewpoint-{flow,macro,value}/SKILL.md` 与 `analysts/p12/viewpoints.md` → `data/reports/<date>/finance-analysis-output-{flow,macro,value,meta}.md` + `report-manifest.json` |

- 数据日 = `data/market/data-status.jsonl` 最新 `trade_date`；`-SkipCollect` 跳过第 1 步，`-Date YYYY-MM-DD` 可指定数据日。
- 日志：`data/logs/daily-chain-<yyyy-MM-dd>.log`；末尾输出日期目录清单（中文别名 + 可点击本地 HTTP 链接 `http://localhost:<webPort>/files/data/reports/<date>/<file>`）。
- 建议 17:30 后运行（Tushare 日线 / `daily_basic` / `moneyflow` 收盘后 1~2 小时才发布）。
- 计划任务：`powershell -File release/scripts/setup-schedule.ps1`（默认 dry-run，`-Register` 注册 `finance-daily-chain` 每日 17:30；`-Check` 只读体检）。

### 3.1 整链 AI 报告（读 skill → 四视角报告 → 日期目录）

```powershell
# 独立整链报告（面板「生成整链报告」标准入口；自动 analyze/render + 读 skill + flow/macro/value/meta）
node driver/reporting/fs_report.mjs --date 2026-12-15

# 仅重建 manifest / 打印 TUI 文件清单（不调用模型）
node driver/reporting/fs_report.mjs --date 2026-12-15 --manifest-only

# 日期目录 TUI 清单（中文别名 + 点击打开本地 HTTP 网关门牌；--no-link 可降级纯文本）
node driver/reporting/report-files.mjs --date 2026-12-15
```

- 全部生成物统一落 `data/reports/<YYYY-MM-DD>/`（与 `data/reports/2026-12-15/` 同构）：`market-state.md/.jsonl`、`finance-analysis-input.md`、`data-status.jsonl`、`gaps.jsonl`、`resource-usage.jsonl`、`finance-analysis-output-{flow,macro,value,meta}.md`、`report-manifest.json`；`data/reports/latest-report.json` 仅作指针。
- `report-manifest.json` 使用相对路径（`data/reports/<date>/<name>`）并记录 `skills[]`（路径 / bytes / SHA256）、`pipeline` 与 7 件核心校验；缺失/失败如实写 `ok:false`。
- TUI 输出由 `driver/reporting/report-files.mjs` 统一生成：中文别名（如「业务流程报告」「元分析报告」）+ OSC 8 本地 HTTP 超链接（`/files/` 只读网关；浏览器/OpenCode TUI 的 `openUrl` 不接受 `file://`）；无 WebUI 实例时才退化为 `file://` 或纯文本。
- Bridge 的 legacy `/run` 日链 AI 段同样改走 `fs_report.mjs`（不再调用已过时的 `opencode2 --auto` 提示词）。

## 四、分析深度（场景窗口）

配置真源：`config/defaults/depth.json`（改配置即生效，无需改代码）。

| 场景 `--scene` | 默认窗口 | 判定门槛 `min_days` | 桥接数据集 |
| :--- | ---: | ---: | :--- |
| `short` | 10 交易日 | 5 | `breadth` · `industry` · `moneyflow`（不刷新估值） |
| `swing`（默认） | 22 交易日 | 15 | 全部四类 |
| `macro` | 120 交易日 | 60 | 全部四类 |

- 判定（`driver/calculation/depth.py::verdict`）：`full` / `degraded` / `insufficient`；配置损坏时回退内置默认并留痕。
- `analyze --scene` 控制状态序列长度与桥接路由；`render --scene` 决定输入包里的深度判定与序列窗口。

## 五、费用与日志

- 模型/凭据单一真源：`driver/calculation/model_config.py`（读 `config/secrets/.env` + 进程环境 + OpenCode auth/models 缓存；不打印、不落盘、不进命令行）。
- 运行审计：`data/logs/runs.jsonl`（`run_id / date / cmd / status / elapsed_s / exit_code / input_hash / artifacts / pid`）；锁与状态在 `data/logs/locks/`、`data/logs/state/`。
- 输入包生成：`data/reports/<date>/finance-analysis-input.md`；渲染提示见 `analysts/p12/final-report.md` 与 `analysts/p12/viewpoints.md`。

## 六、指标口径与设计说明（防黑箱）

> 代码真源：`driver/calculation/`（`asof.py` / `indicators.py` / `criteria.py` / `replay.py`）；阈值：`config/defaults/criteria.json`。

### 1. 指标公式（`indicators.py`）

| 指标 | 公式 | 数据不足时行为 |
| :--- | :--- | :--- |
| MA(n) | 最近 n 根简单移动平均 | 少于 n 根 → `None` |
| VR20 | `V_t / MA20(V)`（MA20 含当日） | 少于 20 根 → `None` |
| Z20 | `(V_t − mean20) / pstdev20`（总体标准差） | 少于 20 根或 σ=0 → `None` |
| 上涨占比 | `100 × 上涨家数 / (上涨 + 下跌 + 平盘)`（含平盘） | 任一缺 → `None`；分母 ≤ 0 → `None` |
| 行业上涨占比（`adv_ratio`） | `100 × 行业内上涨家数 / 行业内家数`（含平盘） | 无数据 → `None` |
| 炸板率 | `100 × 炸板家数 / (涨停 + 炸板)` | 任一缺 → `None` |

> ⚠️ `advance_ratio`（全市场，`breadth-daily.jsonl`）与 `adv_ratio`（行业级，`industry-daily.jsonl`）同口径但作用域不同，引用必须写明作用域，禁止混用。

### 2. 五维状态评分（权重合计 100）

- 权重：盈利预期 25 ｜ 估值与贴现率 20 ｜ 趋势与宽度 25 ｜ 成交活跃度 20 ｜ 情绪与持仓 10。
- 缺失维度不记 0 分，按已用权重归一：`total = Σ(分数 × 权重) / Σ(已用权重)`；`coverage = Σ(已用权重) / 100`。
- 趋势分：收盘相对 MA20 偏离 `50 + (close/MA20 − 1) × 1000`（权 40）；MA20 相对 MA60 `50 + (MA20/MA60 − 1) × 1000`（权 20）；上涨占比直接取 0~100（权 40）。
- 估值分：`30 + (5.6 − 30Y美债) × 40`；成交活跃度：`50 + (VR20 − 1) × 100`；情绪分：`50 + 50 × (涨停 − 跌停) / (涨停 + 跌停) − 炸板率`。

### 3. 状态判定与迟滞

- 阈值（`criteria.json → state_rules`）：修复 ≥ 65 ｜ 磨底 ≥ 45 ｜ 走弱 < 45。
- 覆盖率闸门：`coverage < 40%` → 不下结论（低置信）；置信度：`≥ 80%` 【已确认】 / `≥ 60%` 【推演】 / 否则【待测】。
- 迟滞：状态切换需连续 2 个交易日确认；保留「原始信号」与「确认信号」双序列，不一致处标 ⚠️。

### 4. 报告强制闸门（`report_generator.py → apply_gates`）

1. 30Y 美债缺失 → 标「估值 / 分母端不可用」。
2. 30Y 美债连续缺失超阈值（`treasury.jsonl: alert=true`）→ 标「分母端锚失效」，禁止据此下修复结论。
3. 「修复」结论若核心维度（估值 / 盈利）缺失 → 降级为「低置信」并说明原因。

### 5. 数据可追溯字段

`data_period`（数据所属期）｜ `publish_date`（实际发布日）｜ `source`｜ `evidence_level`｜ `proxy`。

### 6. 已知限制

1. 涨跌家数 / 涨停池无历史接口 → 宽度历史自接入日（2026-10-14）起累积。
2. 30Y 美债发布日记 D+1（保守）；FRED 超时，改用美国财政部官方 XML。
3. 搜索补数无需 API Key，失败只返回空结果并留痕，不中断主链。
4. Tushare 深度接口与部分指数/涨跌停接口依赖账号权限，未开通时按缺失/跳过处理并披露。
