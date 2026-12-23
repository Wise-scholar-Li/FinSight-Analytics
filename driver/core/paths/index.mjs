/**
 * FinSight V3 · Node 统一路径契约（C3）
 * 与 Python `driver/core/paths/__init__.py` 使用同一套目录语义。
 * FINSIGHT_ROOT 可覆盖项目根（测试隔离用）。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROJECT_ROOT = process.env.FINSIGHT_ROOT
  ? resolve(process.env.FINSIGHT_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const DRIVER_ROOT = join(PROJECT_ROOT, 'driver')
export const SYSTEM_ROOT = join(PROJECT_ROOT, 'system')
export const ANALYSTS_ROOT = join(PROJECT_ROOT, 'analysts')

export const CONFIG_LAYER_ROOT = join(PROJECT_ROOT, 'config')
export const CONFIG_ROOT = join(CONFIG_LAYER_ROOT, 'defaults')
export const SCHEMAS_ROOT = join(CONFIG_LAYER_ROOT, 'schemas')
export const SECRETS_ROOT = join(CONFIG_LAYER_ROOT, 'secrets')
export const EXAMPLES_ROOT = join(CONFIG_LAYER_ROOT, 'examples')

export const DATA_ROOT = join(PROJECT_ROOT, 'data')
export const MARKET_DATA_ROOT = join(DATA_ROOT, 'market')
export const MARKET_HISTORY_ROOT = join(MARKET_DATA_ROOT, 'history')
export const FINANCIAL_DATA_ROOT = join(DATA_ROOT, 'financial')
export const CACHE_ROOT = join(DATA_ROOT, 'cache')
// 记忆体单一根：机制/配置/数据全部在 system/memory/（data/memory 已废弃，不再作为路径契约）
export const MEMORY_ROOT = join(SYSTEM_ROOT, 'memory')
export const MEMORY_STORE_ROOT = join(MEMORY_ROOT, 'store')
export const EVIDENCE_ROOT = join(DATA_ROOT, 'evidence')
export const RESEARCH_ROOT = join(DATA_ROOT, 'research')
export const RESEARCH_ARCHIVE_ROOT = join(RESEARCH_ROOT, 'archive')
export const RESEARCH_STATE_ROOT = join(RESEARCH_ROOT, 'state')
export const INGEST_ROOT = join(RESEARCH_ROOT, 'ingest')
export const REPORT_ROOT = join(DATA_ROOT, 'reports')
export const LOG_ROOT = join(DATA_ROOT, 'logs')
// 知识层并入记忆库单一根（data/knowledge 已废弃）
export const KNOWLEDGE_ROOT = join(MEMORY_STORE_ROOT, 'knowledge')

export const HISTORY_ROOT = join(PROJECT_ROOT, 'history')
