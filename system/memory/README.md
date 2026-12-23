# 🧠 FinSight 记忆体（system/memory · 单一根目录）

> 归属：`system/memory/` ｜ 继承来源：AI-OS `07-memory/`（见 `system/aios/capabilities.lock.json`）
> 定位：记忆体的**机制 + 配置 + 数据 + 文档**全部收在本目录，其他目录不新增记忆体文件/目录。

---

## 📁 目录结构

| 路径 | 职责 |
| :-- | :-- |
| `profile.json` | 本地布局配置（`store` / `db` / `seed` / `evidence` / `pending`，相对仓库根） |
| `adapter/memory-source.mjs` | 统一读取入口（facts / l2 / l2sys / l3 / search） |
| `scripts/memory-db.mjs` | 分层记忆数据库同步/审计/检索：用户规则 / 功能需求 / 规则需求桥接 / 财经数据保留 |
| `scripts/` | 继承自 AI-OS `07-memory/scripts/` 的工具脚本（已做本地布局适配） |
| `seed/memory-seed.json` | 分层记忆种子定义（规则 ID / 需求 ID / 桥接关系 / 财经资产保留策略） |
| `store/memory.db` | SQLite 分层记忆库（由 `memory-db.mjs sync` 物化；见下表） |
| `store/facts.jsonl` | L1 结构化**项目事实**（不再混放用户规则/偏好；规则在 `user_rules`） |
| `store/fn-<功能>/*.md` | L2-draft 场景经验（候选） |
| `store/sys-*/` | L2-system 正式层（预留） |
| `store/knowledge/*.md` | L3 稳定知识 |
| `store/*.json` | 由 `build-index.mjs` / `memory-db.mjs sync` / `backbone.mjs baseline` 生成的索引、摘要与完整性基线（可重建；local-only，已 `.gitignore`） |

> 生成物边界（2026-12-22）：`store/memory.db`、`store/memory-summary.json`、`store/data-integrity.json` 是本地运行时产物，不入库、不随发布包分发（`package.mjs` 排除 `system/memory/store`）；真源 = `seed/memory-seed.json` + `config/defaults/data-retention.json` + `store/facts.jsonl`。新环境按 `memory-db.mjs sync` → `backbone.mjs baseline` 重建。

### 🗄️ 分层记忆数据库表（`store/memory.db`）

| 表 | 职责 | 边界 |
| :-- | :-- | :-- |
| `user_rules` | 用户规则索引（来源路径、锚点、权威、状态、源文件哈希） | 原文权威仍在 `source_path`，AI 不代写用户规则 |
| `feature_requirements` | 功能需求数据库（feature_key / 需求 / 验收 / 优先级 / 状态 / owner_area） | 需求不是事实，不写入 `facts.jsonl` |
| `rule_requirement_bridge` | 规则 ↔ 需求桥接数据表（relation / evidence / note） | 每条桥接必须同时引用有效规则与有效需求 |
| `requirement_data_bridge` | 功能需求 ↔ 财经数据资产桥接表（reads / writes / protects） | 每条桥接必须同时引用有效需求与有效资产；永久财经资产必须被覆盖 |
| `financial_data_assets` | 财经数据资产与保留策略登记（路径 / 类别 / retention_class / delete_policy） | 核心财经数据只登记与保护，不搬移 |
| `financial_retention_checks` | 每次 sync 的资产存在性/文件数/字节数/状态快照 | 仅审计快照，不替代真实数据 |

---

## 🧩 分层与事实 schema

- **用户规则层** `user_rules`：来源 `analysts/governance/*.md` / `AGENTS.md` / `system/rules/*` 等；规则类型 `goal/constraint/decision/review/preference`，与功能需求通过桥接表关联。
- **功能需求层** `feature_requirements`：按功能登记需求、验收标准、状态与所属区域；需求不是事实，不写入 `facts.jsonl`。
- **桥接层** `rule_requirement_bridge` + `requirement_data_bridge`：前者表达规则如何约束/验证/治理功能需求，后者表达功能需求如何读取/写入/保护财经数据资产；迁移/删除被引用对象前须先处理桥接条目。
- **财经数据保持层** `financial_data_assets` + `financial_retention_checks`：`data/market`、`data/financial`、`data/evidence`、正式研究 run/归档/ingest 等按保留策略登记并由审计核对；保护策略机读唯一真源为 `config/defaults/data-retention.json`（人类说明 `data/CLEANUP-RULES.md`），`driver/maintenance/cleanup-data.mjs`、`driver/maintenance/backbone.mjs` 与 `memory-db.mjs audit` 共用并校验一致。
- **L1 事实层** `store/facts.jsonl`：每行一条 JSON，必需字段 `entry_id` / `project` / `source` / `status` / `inference_level`；只放项目事实，不混放用户规则/偏好（规则已入 `user_rules`）。
- **L2-draft** `store/fn-<功能>/*.md`：场景经验，状态 `candidate`。
- **L2-system** `store/sys-*/`：正式系统层（预留）。
- **L3** `store/knowledge/*.md`：稳定知识（排除 `README.md`）。

---

## 🚀 常用命令

```bash
# 同步分层记忆数据库（种子 → SQLite + 扫描财经资产保留快照）
node system/memory/scripts/memory-db.mjs sync

# 分层审计（表结构 / 规则源哈希 / 需求 / 桥接 / 财经数据保留 / 清理器保护接线）
node system/memory/scripts/memory-db.mjs audit

# 跨层检索（用户规则 / 功能需求 / 桥接表 / 财经资产）
node system/memory/scripts/memory-db.mjs query "<关键词>"

# 每轮开工：记忆体简报（事实 / 分层摘要 / 场景 / 最近轮次 / 债务）
node system/memory/scripts/memory-brief.mjs --goal "<本轮目标>"

# 重建索引（L2-draft / L2-system / L3）
node system/memory/scripts/build-index.mjs [--dry]

# 三索引 + 分层数据库对账（只读）
node system/memory/scripts/memory-audit.mjs

# 跨层检索
node system/memory/scripts/aios-memory-search.mjs "<关键词>" [--layer core|knowledge|all]

# 继承一致性检查
node system/memory/scripts/check-inheritance.mjs
```

---

## 🔗 外部只读引用

- 证据：`data/evidence/03-fin-evidence.md`
- 债务：`analysts/governance/pending-debt.md`
- 硬规则：`system/aios/rules/standing.md`（经 `opencode.json` instructions 注入）

> 边界：`data/memory/` 与 `data/knowledge/` 已废弃，不再创建；记忆体数据统一放 `system/memory/store/`。
> 发布包（`release/scripts/package.mjs`）排除 `system/memory/store/`，用户记忆不随包分发。
