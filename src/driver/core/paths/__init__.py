"""FinSight V3 · Driver 统一路径契约（C3）。

所有 Python 代码统一从本模块解析项目根 / 驱动根 / 系统根 / 分析师根 / 数据根 / 历史根；
不再各自用 `Path(__file__).parents[n]` 猜测层级，也不再指向已迁移的旧数据目录。

V3 C3 数据布局（Node 端镜像见 `driver/core/paths/index.mjs`）::

    data/
      market/     行情 / 宏观 / 市场级数据（含 history 聚合 JSONL）
      financial/  财务源数据（fina_indicator/cashflow/balancesheet/income）与财务聚合
      cache/      采集 / 计算缓存
      evidence/   运行证据账本
      research/   研究所 run 产物 + archive 索引 + ingest/replay/state
      reports/    日报 / 分析输入输出产物
      logs/       业务日志（market/ 子目录为 Tushare 同步日志）

`system/memory/` 为记忆体单一根（profile.json + scripts/ + seed/ + store/，
含 facts / L2 / knowledge / memory.db）；`data/memory/` 与 `data/knowledge/` 已废弃。

`config/` 负责配置（defaults / schemas / examples / secrets 本地受保护边界）。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

# WP2-A 路径契约：FINSIGHT_ROOT 优先（由启动器/Node 调度层/编译调度器注入）；
# 未设置时仅在开发环境回退到源码位置推导。
_env_root = (os.environ.get("FINSIGHT_ROOT") or "").strip()
if _env_root:
    _proj = Path(_env_root).expanduser()
    if not _proj.is_dir():
        raise RuntimeError("FINSIGHT_ROOT 指向的目录不存在：" + str(_proj))
    PROJECT_ROOT = _proj.resolve()
else:
    PROJECT_ROOT = Path(__file__).resolve().parents[3]
if not PROJECT_ROOT.is_dir():
    raise RuntimeError("FinSight 项目根目录不存在：" + str(PROJECT_ROOT))
DRIVER_ROOT = PROJECT_ROOT / "driver"
SYSTEM_ROOT = PROJECT_ROOT / "system"
ANALYSTS_ROOT = PROJECT_ROOT / "analysts"

# 配置层（defaults / schemas / examples / secrets 本地受保护；不承载运行数据）
CONFIG_LAYER_ROOT = PROJECT_ROOT / "config"
CONFIG_ROOT = CONFIG_LAYER_ROOT / "defaults"
SCHEMAS_ROOT = CONFIG_LAYER_ROOT / "schemas"
SECRETS_ROOT = CONFIG_LAYER_ROOT / "secrets"
EXAMPLES_ROOT = CONFIG_LAYER_ROOT / "examples"

# 业务数据根（C3 唯一真源）
DATA_ROOT = PROJECT_ROOT / "data"
MARKET_DATA_ROOT = DATA_ROOT / "market"
MARKET_HISTORY_ROOT = MARKET_DATA_ROOT / "history"
FINANCIAL_DATA_ROOT = DATA_ROOT / "financial"
CACHE_ROOT = DATA_ROOT / "cache"
# 记忆体单一根：机制/配置/数据全部在 system/memory/（data/memory 已废弃）
MEMORY_ROOT = SYSTEM_ROOT / "memory"
MEMORY_STORE_ROOT = MEMORY_ROOT / "store"
EVIDENCE_ROOT = DATA_ROOT / "evidence"
RESEARCH_ROOT = DATA_ROOT / "research"
RESEARCH_ARCHIVE_ROOT = RESEARCH_ROOT / "archive"
RESEARCH_STATE_ROOT = RESEARCH_ROOT / "state"
INGEST_ROOT = RESEARCH_ROOT / "ingest"
REPORT_ROOT = DATA_ROOT / "reports"
LOG_ROOT = DATA_ROOT / "logs"
# 知识层并入记忆库单一根（data/knowledge 已废弃）
KNOWLEDGE_ROOT = MEMORY_STORE_ROOT / "knowledge"

# 工程历史档案根（不参与当前业务执行）
HISTORY_ROOT = PROJECT_ROOT / "history"

# C1 兼容扁平模块导入的集中声明（仅此一处；不在各业务模块散落 sys.path 补丁）
_DRIVER_PY_DIRS = [
    DRIVER_ROOT / "calculation",
    DRIVER_ROOT / "acquisition",
    DRIVER_ROOT / "pipeline",
    DRIVER_ROOT / "pipeline" / "backend",
    DRIVER_ROOT / "interfaces" / "cli",
    DRIVER_ROOT / "interfaces" / "bridge",
    DRIVER_ROOT / "core",
]


def ensure_driver_paths() -> None:
    """把项目根与 driver 模块目录加入 sys.path + PYTHONPATH（子进程继承）。"""
    for p in [PROJECT_ROOT, *_DRIVER_PY_DIRS]:
        s = str(p)
        if s not in sys.path:
            sys.path.insert(0, s)
    dirs = os.pathsep.join(str(p) for p in [PROJECT_ROOT, *_DRIVER_PY_DIRS])
    cur = os.environ.get("PYTHONPATH", "")
    if dirs not in cur:
        os.environ["PYTHONPATH"] = dirs + (os.pathsep + cur if cur else "")


ensure_driver_paths()
