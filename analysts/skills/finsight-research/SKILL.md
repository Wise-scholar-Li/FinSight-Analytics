---
name: finsight-research
description: FinSight 金融研究统一入口（个股/多股/行业/市场/主题/历史）。当用户提出金融研究或历史研究需求时使用，例如“分析宁德时代的盈利能力和现金流”“比较宁德时代和比亚迪”“分析动力电池行业”“分析当前A股市场”“研究AI算力产业链”“找出之前的研究/打开/比较/继续研究”。Triggers: 股票研究, 个股分析, 多股对比, 行业研究, 市场研究, 主题研究, 产业链, 历史研究, 续研.
license: MIT
compatibility: opencode
allowed-tools: Bash, Read, Glob, Grep
metadata:
  author: finsight
  version: "1.0.0"
  domain: finance
  role: entry
  scope: research
  output-format: report
---

# FinSight Research · 统一研究入口

## 何时使用

用户提出**任何金融研究或历史研究需求**时（不限措辞）：

- 个股：分析某公司/某代码的盈利、现金流、估值、财务
- 多股：比较两家及以上公司
- 行业：分析某行业
- 市场：分析 A 股/大盘/指数/涨跌停/市场宽度
- 主题：某产业链/主题/赛道
- 历史：找出之前的研究、打开某次报告、比较两次研究、继续上次研究

## 唯一执行方式

**不要自己总结、不要凭记忆回答**，直接运行（工作目录 = 仓库根）：

```bash
node driver/interfaces/entry.mjs --task "<用户原话，原样粘贴>"
```

- 先要确认路由时（不执行、不花钱）：`node driver/interfaces/entry.mjs --task "<原话>" --route-only`
- 输出是一段 JSON，字段契约见下。**必须依据 JSON 汇报，不得改写状态。**

## 结果契约（必须逐项转述）

| 字段 | 说明 |
| :-- | :-- |
| `route` | stock / multi / industry / market / theme / history |
| `subroute` | 历史操作：query / open / compare / continue |
| `status` | **PASS / PASS_WITH_WARNINGS / PARTIAL / BLOCKED / FAILED**（原样转述，禁止统一说“成功”） |
| `runId` | 本次研究的真实 runId（历史操作时可能是被操作/新生成的 run） |
| `delivery` / `research` / `dq` | 交付状态 / 研究状态 / 数据质量 |
| `subjects` | 研究对象（代码或主题/行业名） |
| `report` | 报告文件路径（必须给出可打开的路径） |
| `warnings` | 数据质量、材料缺失、综合判断失败等 |
| `summary` | 综合结论一句话 |
| `error` | 失败原因（`status=FAILED/BLOCKED` 时必须转述） |

## 汇报模板（会话中按此输出）

```text
研究类型：<route>/<subroute>
研究对象：<subjects>
运行状态：<status>（delivery=<delivery>，research=<research>，dq=<dq>）
runId：<runId>
报告：<report>
报告快捷链接：[研究报告](http://localhost:<当前WebUI端口>/files/<report 相对路径>)（中文别名「研究报告」；端口见 system/runtime/launcher/state/instances.json 的 webPort；不要用 file://，浏览器/OpenCode TUI 只允许 http/https）
要点：<summary>
警告：<warnings 逐条，无则写“无”>
```

## 硬规则

1. **不伪造**：没有 `runId` 或 `report` 就不能说“研究已完成”。
2. **不美化**：`PARTIAL` 不能说成“基本完成”；`BLOCKED/FAILED` 必须给出 `error`。
3. **不改写**：`warnings` 必须原样传达（proxy、unknown、缺失、单源待测等）。
4. **不重复造轮子**：不要自己去拼指标或写研究文字，一律走 `entry.mjs`。
5. **不覆盖历史**：续研会生成新 runId 与新报告，旧报告不得修改。
6. **失败回退**：命令失败时转述 `error`，并提示可加 `--route-only` 复核路由；不得编造结果。
