# 模板：判据检查（criteria-check）

> 触发关键词：判据 / 检查 / 核验
> 用途：逐条核对 `config/defaults/criteria.json` 的 10 条判据当前处于哪种状态。

## 数据来源（只读本地，不臆造）

1. `config/defaults/criteria.json`（判据定义真源：metric / 阈值 / 状态规则）。
2. 最新 `data/reports/<date>/market-state.jsonl` 的 `criterion` 记录（判据态与证据级别）。
3. 人工数据：`config/defaults/macro-manual.json` 与 `data/market/manual.jsonl`（后者优先，均记【待测】）。

## 输出格式（固定）

| 判据 | 指标 | 当前值 | 阈值 | 状态 | 证据级别 |
| :--- | :--- | :--- | :--- | :--- | :--- |

- 表格后补一节「**待测项**」：列出 `manual_required` / `not_connected` 的判据与**解锁条件**（需要哪条数据、从哪来）。
- 最后给「**今日变化**」：相对最近一条历史，哪些判据状态发生切换。

## 证据级别要求

- 证据级别按数据源：官方接口 = 【已确认】；人工录入 = 【待测】；缺失 = 【未知】。
- **引用人工数据的判据不得标【已确认】** —— 系统会自动降级，输出须与之一致。
- 结尾必须写：本输出不构成投资建议。
