# market/ — Tushare 采集子系统（REQ-FIN-002 / REQ-FIN-003）

> 归属：`31-finance` ｜ 版本 V0.02 ｜ 2026-10-17 ｜ 前版 V0.01（`REQ-FIN-002`）
> 定位：为既有「市场宽度 / 指数历史」链路提供**第二条采集路径**（现用东财 push2 / push2his）。
> 变更（V0.02）：新增涨跌停价 `sync-stk-limit` / 指数日线 `sync-index-daily`（白名单扩 5 接口，`FIN-112 B`）；
> 重试默认改 **0**（`--max-retries` 可显式放开，`FIN-109 A`）。

## 边界（硬约束）

1. **隔离**：本子系统位于 `driver/acquisition/market/`，依赖第三方库（tushare / pyarrow / duckdb），与 `driver/calculation` 的纯 stdlib 模块**互不影响**。
2. **统一出口**：所有线上调用**必须**经 `client.TushareClient.call()`（白名单接口 + 限速 + 错误分类 + 有限重试）。
3. **Token 安全**：只从环境变量或 `config/secrets/.env` 读取；不进日志、不进 Git。

## 安装

```powershell
# 在 31-finance/ 目录
uv sync
```

## 配置

复制 `config/examples/.env.example` → `config/secrets/.env`（或设进程环境变量），填入真实 Token：

```
TUSHARE_TOKEN=xxxxx
TUSHARE_PER_MIN=60
```

## 使用（工作目录 = 项目根，设置 `PYTHONPATH=driver/acquisition` 或由 `ensure_driver_paths()` 注入）

```powershell
uv run python -m market.cli sync-cal         --start 20240101 --end 20241231   # 补齐交易日历
uv run python -m market.cli sync-basic                                        # 股票基础信息
uv run python -m market.cli sync-daily       --start 20240101 --end 20240131   # 日线（按交易日全市场，断点续传）
uv run python -m market.cli sync-stk-limit   --start 20240101 --end 20240131   # 涨跌停价（按交易日全市场）
uv run python -m market.cli sync-index-daily --codes 000001.SH,399001.SZ --start 20240101 --end 20240131  # 指数日线（按指数）
uv run python -m market.cli sync-daily       --start 20240101 --end 20240131 --dry-run   # 只看计划，不联网
uv run python -m market.cli sync-index-daily --codes 000001.SH --start 20240101 --end 20240131 --dry-run
uv run python -m market.cli status                                        # 同步状态
uv run python -m market.cli check                                         # 本地完整性
uv run python -m market.cli query  --date 20240102                        # DuckDB 本地查询
```

> `--max-retries N`（可加到任一 `sync-*`）：默认 **0 = 不重试**（`FIN-109 A`）；显式给 N 才放开退避重试。
> `sync-index-daily` 的 `--codes` **必填**（逗号分隔；`index_daily` 的 `ts_code` 为必填参数，无法按交易日取全市场）。

## 数据布局

```
data/market/
  reference/{stock_basic,trade_cal}.parquet        # 基础信息 / 交易日历
  daily/YYYY/YYYYMMDD.parquet                      # 按交易日：全市场日线
  stk_limit/YYYY/YYYYMMDD.parquet                  # 按交易日：全市场涨跌停价
  index_daily/TS_CODE.parquet                      # 按指数：整段区间日线（主键 ts_code+trade_date）
  state/sync_state.sqlite                          # 任务状态（断点续传依据）
data/financial/fina_indicator/ 等                  # 财务指标 / 现金流 / 利润表 / 资产负债表
data/logs/market/calls.jsonl                       # 调用日志（无 Token）
```

## 关键设计

| 关注点 | 做法 |
| :--- | :--- |
| 缓存有效性 | **不**以「文件存在」判定 —— 需 (状态=success) + 文件可读 + 行数匹配 |
| 原子写 | 临时文件 → 回读校验 → `os.replace`；失败不破坏原有有效文件 |
| 交易日历 | **按范围补齐**并合并去重，不因旧缓存跳过新日期 |
| 断点续传 | 按交易日独立状态；跳过 `success`，只补缺失 / 失败 / 待核实 |
| 空结果 | 交易日却无数据 → 记 `verify`（待核实），**不**判成功 |
| 错误分类 | 限流 / 网络 / 服务端 → 有限重试；参数 / 权限 / 数据 → **不重试** |
| 重试 | 默认 **0 次**（不重试，`FIN-109 A`）；`--max-retries N` 显式放开（上限由 `RetryConfig` 约束） |
| 接口白名单 | 仅 `stock_basic` / `trade_cal` / `daily` / `index_daily` / `stk_limit` |
| 幂等 | 日线主键 `ts_code + trade_date`，重复同步不产生重复记录 |
| 指数区间合并 | `index_daily` 按 `(ts_code,trade_date)` 与旧文件合并去重（重复区间可安全重跑） |

## 未验证 / 边界（诚实标注）

- 本地限速为**单进程**计数，**无法**约束同账号其他程序产生的调用。
- Tushare 2100 分下各接口的实际门槛与独立开通状态 = **【未知】**，须以官方说明 + 一次实测核实。
- `index_daily` / `stk_limit` 官方门槛 **2000 分**（本机 2100 分**文档层面**达标），但**账号实际开通状态 =【未知】**，须实测。
- `index_daily` 的 `ts_code` **必填** → 无法按 `trade_date` 取全市场；`daily` / `stk_limit` 可按 `trade_date` 取全市场。
- 本子系统产出的 Parquet **消费方**（接入 `report_generator` 的具体口径）尚未定义。
