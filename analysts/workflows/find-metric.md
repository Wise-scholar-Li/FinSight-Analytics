# find-metric.md（联网补数 · AI 外层 runbook）

> 版本：V0.01 ｜ 归属 31-finance ｜ 定位：**AI 段指令模板**（`opencode run --auto -f analysts/workflows/find-metric.md "<指标名>"`）
> 用途：对 `market-state.md`「数据缺口与补齐动作」中列出的指标，**联网搜索 + 严格提取**，产出**候选值**供人工确认。
> 依据：`02 §当前问题`（Human 2026-10-18）「实现联网搜索功能，修复数据来源缺失的原因」；`99-fin-pasteboard.md`（参考方案）。

## 0. 铁律（违反即失败）

1. **只从检索结果文本中提取**，**绝不使用模型内部知识**；文本中找不到确切数字 → `value` 返回 `null`。
2. **不写 `data/market/manual.jsonl`**（那是人工确认后的正式库）—— 只写**候选文件**，等人工确认。
3. 必须给出 `source`（机构名）+ `url` + `publish_date`（YYYY-MM-DD）；缺一不可，否则视为无效。
4. 证据级别：联网转载的付费数据一律 **【待测】**（不是【已确认】）；由累计值推算的**必须标注 `derived: true`**。
5. 不做单位换算以外的主观加工；单位按指标定义（见第 2 步）。

## 1. 执行步骤（按序，失败即停）

1. **确认指标契约**：读 `config/defaults/macro-manual.json`，取出目标指标的 `unit` / 中文名 / 关联判据与阈值。
   - 例：`dram_contract_qoq`（unit `pct_qoq`，季环比 %，判据 `storage_price_up` ≥ +10）
   - 例：`pharma_license_usd`（unit `usd_million`，单月出海授权额，判据 `pharma_overseas` ≥ 1000）
2. **联网搜索**：用「机构名 + 指标 + 期间」组合查询（如 `TrendForce 4Q26 DRAM contract price QoQ`、`2026 <月份> 创新药出海授权 金额`）。
   - 优先**一手机构**（TrendForce / NMPA / 医药魔方转载）；媒体转载可接受，但须记 `url`。
3. **提取**：从**检索文本**中定位数字 → 记录区间时取**中值**并注明 `range`。
4. **落候选**：追加一行到 `data/market/manual-candidates.jsonl`（UTF-8，一行一 JSON）：

```json
{"metric": "dram_contract_qoq", "value": 12.5, "unit": "pct_qoq", "range": "10~15", "period": "4Q26", "source": "TrendForce", "url": "https://...", "publish_date": "2026-09-30", "derived": false, "evidence_level": "待测", "found_at": "YYYY-MM-DD HH:MM:SS"}
```

5. **回报**：向用户输出「指标 / 候选值 / 区间 / 来源 / 日期 / 建议（确认入库 或 需人工）」；**不得**自行入库。

## 2. 输出格式（回报用 · 面向人）

```
指标：<metric>｜候选值：<value> <unit>（区间 <range>）
来源：<source> <url>（<publish_date>）
级别：【待测】<derived ? "（由累计值推算，非单月直接披露）" : "">
影响判据：<判据名>（阈值 ≥ <x>）→ 预判：命中 / 未命中
下一步：确认入库（写 manual.jsonl）｜ 或 需人工提供
```

## 3. 人工确认后（两步走）

- 确认 → 追加 `data/market/manual.jsonl`（同 `metric` 后写覆盖先写；证据级别**仍为【待测】**）。
- 然后无需重新采集：`python driver/interfaces/cli/cli.py analyze --date <D> --force` 即生效（`FIN-120` 批 E）。

## 4. 禁止

- 用内部知识编造数值 / 把区间均值说成「官方值」/ 跳过 `url` / 直接写 `manual.jsonl` / 标【已确认】。

## 5. 方案选择（多方案框架 · 可插拔）

> 本模板 = **提取层 + 落库层**（方案无关）；「去哪取数」由下表方案决定。换 / 加方案**只改本节**。
> 落实框架真源 = `pending-debt.md` `FIN-139`。

| 方案 | 类型 | 依赖 / Key | 状态 | 触发方式 |
| :--- | :--- | :--- | :--- | :--- |
| **A `websearch-opencode`**（默认） | opencode 会话 `websearch` | 无 / 无 | ✅ 已实现 | 本模板（`-f analysts/workflows/find-metric.md`） |
| **B `websearch`（纯抓取）** | 标准库 `urllib` + 正则解析 Bing HTML | 无 / **零 Key · 零模型** | ✅ **已接入**（`FIN-225`） | `driver/acquisition/auto_search.py --task <id>`（秒级启动） |
| C `manual`（基线） | 人工 | 无 / 无 | ✅ 已通 | UI「＋补数据」/ `config/defaults/macro-manual.json` |

- **默认走 A**（零依赖 / 零 Key）：即调用本模板时由 opencode 自行 `websearch`。
- **B `websearch`**：纯网页抓取（Bing HTML → 需要时抓正文）。
  注意：Bing 结果只有标题 + 摘要；正文由 `auto_search._fetch_raw(url)` 抓取（失败只留痕，不中断），口径校验基于「标题 + 摘要 + 正文」。
- 加新方案：在本表加一行即可，**不要改 §0 铁律 / §1 第 3~5 步 / §3**。
