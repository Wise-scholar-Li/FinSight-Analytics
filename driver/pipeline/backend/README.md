# backend/README.md — Python 服务层（阶段适配）· 设计单

> 版本：V0.02 ｜ 日期：2026-10-17 ｜ 归属 31-finance ｜ 状态：**已落地，AI 段待真机验收**
> 方向真源：`<office>/99-pasteboard.md`（2026-10-17 17:57 冻结版）——**opencode 做外层编排，Python 只暴露确定性命令**。
> 本包定位：**服务层**（阶段怎样被调用），**不是**编排层。对外命令入口 = `driver/interfaces/cli/cli.py`。

## 1. 文件

| 文件 | 职责 |
| :--- | :--- |
| `stages.py` | 三段**薄适配器**：`collect` / `analyze` / `ai` + 提示词解析 + 环境隔离 |
| `__init__.py` | 包说明（边界：只做编排治理，不重写业务） |
| `driver/interfaces/cli/cli.py` | **对外三命令**（`collect` / `analyze` / `render`）+ 锁 / 幂等 / 审计 / 原子写 |

> 历史：`backend/runner.py`（Python 内编排 opencode）**已删除** —— 与冻结方向相反；
> 其「锁 / 幂等 / 审计 / 状态快照」能力已迁入 `driver/interfaces/cli/cli.py`（批 F）。

## 2. 阶段契约

| 命令 | 调用 | 产物 | 成功判据 |
| :--- | :--- | :--- | :--- |
| `collect` | `powershell -File driver/acquisition/scripts/run-collect.ps1 -OutDir data/market` | `data/market/*.jsonl` + `data-status.jsonl` | 退出码 0 |
| `analyze` | `python driver/calculation/report_generator.py --date D --quiet` | `data/reports/<D>/market-state.md/.jsonl` | 退出码 0 且 md 存在 |
| `render` | 纯本地组装（**无 AI**） | `data/reports/<D>/finance-analysis-input.md` | 文件写入成功 |
| `render --with-ai` | 额外 `opencode run`（**临时兼容** UI） | `+ reports/<D>-finance-analysis-output.md` | 退出码 0 且 md mtime ≥ 起点 |

## 3. 目标形态（opencode 外层）

```text
opencode（外层编排）
  ├─ python driver/interfaces/cli/cli.py collect --date D
  ├─ python driver/interfaces/cli/cli.py analyze --date D
  ├─ python driver/interfaces/cli/cli.py render  --date D  # 输入包：数据清单 + market-state + 补数据 + 模板
  └─ 读 data/reports/<D>/finance-analysis-input.md + analysts/p12/final-report.md
     → 生成 data/reports/<D>/finance-analysis-output.md
```

- **Python 不再编排 AI**（`--with-ai` 为过渡分支，方向落地后删除）。
- 两个入口（Web UI / opencode 文本）**共用** Python 三命令，不各自拼命令。
- AI 提示词 = `analysts/p12/final-report.md`，**不再回 `00-fin-startup.md`**（回环消失）。

## 4. 治理与可靠性

1. **锁**：`reports/.locks/<date>-<cmd>.lock`（`O_CREAT|O_EXCL`，stale 超时回收）；冲突退出码 **2**。
2. **幂等**：`input_hash = date + cmd + 输入指纹`；审计账有 `OK` 同指纹 → 跳过（`--force` 穿透）。
3. **审计**：`data/logs/runs.jsonl`（`run_id / date / cmd / status / elapsed_s / exit_code / input_hash / artifacts / pid`）。
4. **原子写**：输入包与状态快照走「临时文件 + `os.replace`」。
5. **治理隔离**：子进程注入 `OPENCODE_DISABLE_PROJECT_CONFIG=true`（§M 项目内禁 `.opencode`）。

## 5. 验收（调试即验收 · `00-startup §N`）

```powershell
python driver/interfaces/cli/cli.py collect  --date 2026-10-17 --dry-run    # 只打印命令
python driver/interfaces/cli/cli.py analyze  --date 2026-10-17              # 产 market-state
python driver/interfaces/cli/cli.py render   --date 2026-10-17              # 产 analysis-input.md（无 AI）
python driver/interfaces/cli/cli.py render   --date 2026-10-17 --with-ai    # 过渡：产 finance-analysis-output.md
python driver/interfaces/cli/cli.py analyze  --date 2026-10-17              # 第二次应「幂等命中 → 跳过」
```

UI 侧：`powershell -File system/runtime/launcher/start.ps1 -Ui webui -NoBrowser` 启动官方 WebUI（密码见启动横幅）→ 浏览器打开 `/finsight/` 面板；研究统一入口为 `node driver/interfaces/entry.mjs --task "..."`。旧 `ui/start.bat` 已随 `ui/` 删除。

## 6. 未做（明确边界）

- 补数据**即时生效**（`data/manual.jsonl` 直读）：批 E，改 `report_generator.py`（必决）。
- 报告目录已统一为 `data/reports/<date>/`（`report_paths.py` 为唯一真源）。
- 旧 `run_briefing.py` 已删除；统一研究入口 = `driver/interfaces/entry.mjs`，日报链 = `driver/pipeline/scripts/run-daily-chain.ps1`。
