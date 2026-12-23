# 📐 医药授权解析规则（环1 · 688266 已验证）

> 版本：V1 ｜ 归属：31-finance ｜ 依据：`FIN-240/250` + 688266 公告实证
> 用途：把「公告原文 → 金额 + 金额类型 + 公司」的判定规则固化，避免每次重写。
> 代码真源：`driver/acquisition/auto_search.py::validate_pharma_upfront`；测试：`driver/tests/research/test_pharma_rules.py`。

---

## 1. 证据优先级

1. `announcement_original`：东财公告 **内容 API**（`np-cnotice-stock.eastmoney.com/api/content/ann`）—— 688266 正样本来源。
2. `web_search`：仅作线索；正文必须可读，且公司名邻近金额。
3. 搜索摘要 / 标题：**不得**直接作为金额证据。

## 2. 必过条件（全部满足）

| # | 条件 | 判定 |
| :--- | :--- | :--- |
| 1 | 公司名 / 股票代码在金额 **±200 字**内 | 否则 `company_mismatch` |
| 2 | 出现「首付款 / upfront」 | 否则 `no_upfront_found` |
| 3 | 金额与「首付款」在 **±40 字**内（支持两种语序） | 否则 `amount_missing` |
| 4 | 金额单位可归一（亿美元 / 百万美元 / million / billion） | 否则 `unit_ambiguous` |
| 5 | 金额类型 = 首付款（不是总额 / 里程碑） | 否则 `total_matched` / `milestone_matched` |

## 3. 拒收规则

1. 只有「总额 / 交易总额 / 里程碑」→ 拒收，**禁止**用总额替代首付款。
2. 同一段同时有首付款与总额 → **取首付款**，不得取总额。
3. 人民币金额（亿元 / 万元）→ 无汇率不得换算成 USD，标 `fx_missing`。
4. 公司名不在金额附近 → 拒收（防止把别家交易算到本公司）。

## 4. 证据字段映射

| 字段 | 取值 |
| :--- | :--- |
| `metric` | `pharma_license_usd` |
| `value` | 归一后的百万美元数（如 100.0） |
| `unit` | `million_usd` |
| `source_url` | 公告内容 API（不是详情页 HTML，也不是搜狗跳转） |
| `period` | 公告日 `ann_date[:7]`（如 `2026-10`） |
| `verification_status` | `unverified`（公告单源） |
| `confidence` | `medium`（公告单源；转载 / 搜索为 low） |
| `fallback_path` | `announcement_original` |

## 5. 688266 正样本（golden case）

- 公司：泽璟制药（`688266.SH`）
- 值：**100.0 M USD**（首付款）
- 来源：`https://np-cnotice-stock.eastmoney.com/api/content/ann?art_code=AN202610201830723161&client_source=web&page_index=1`
- 证据行：`audit_runs/2026-10-22T02-30/runs/pharma_688266/2026.10.22-stock-research-688266_SH.jsonl`
- 结论：`ok`，类型 = 首付款，不是总额。

## 6. 已知限制

- 公告正文为 HTML，需去标签后匹配；表格 / 图片中的金额可能漏检。
- 人民币金额不做汇率换算（避免猜汇率）。
- 单票金额不可加总为行业月度值。
