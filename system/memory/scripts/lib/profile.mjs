/**
 * @file profile.mjs
 * @brief 办事处画像（把「项目名 / 文件前缀」从代码里抽出来，供主仓与独立包共用同一份脚本）
 *
 * @details
 *   背景：`round-index` / `round-status` / `promote-check` 等脚本原先硬编码 `10-project-govlab` 与 `-os-` 前缀，
 *   导致无法移植到独立项目（如 `31-FinSight-Analytics` 的轻量包）。
 *
 *   本模块读 `07-memory/profile.json`（缺失则用主仓默认值 → **主仓行为完全不变**）：
 *
 *   ```json
 *   { "office": "10-project-govlab", "abbrev": "os" }
 *   ```
 *
 *   派生规则：`02-<abbrev>-requirements.md` / `03-<abbrev>-evidence.md` / `04-<abbrev>-pending.md` /
 *   `10-<abbrev>-history.md` / `11-<abbrev>-debug-info.log`；可用同名字段覆盖单个文件名。
 *
 * @usage import { PROFILE } from './lib/profile.mjs'
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根（`system/memory/scripts/lib` → 上四级）；支持 FINSIGHT_ROOT 注入 */
export const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(HERE, '..', '..', '..', '..')

function load() {
  const p = join(ROOT, 'system/project/profile.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return {}
  }
}

function loadMemory() {
  const p = join(ROOT, 'system/memory/profile.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return {}
  }
}

const raw = load()
const memRaw = loadMemory()
const office = raw.office || '10-project-govlab'
const abbrev = raw.abbrev || 'os'
const dir = join(ROOT, office)

/** 记忆体本地布局（system/memory/profile.json；全部相对仓库根，FINSIGHT_MEMORY_DIR 可覆盖 store） */
const store = process.env.FINSIGHT_MEMORY_DIR
  ? resolve(process.env.FINSIGHT_MEMORY_DIR)
  : resolve(ROOT, memRaw.store || 'system/memory/store')
export const MEMORY = {
  root: ROOT,
  store,
  knowledge: join(store, 'knowledge'),
  evidence: resolve(ROOT, memRaw.evidence || 'data/evidence/03-fin-evidence.md'),
  pending: resolve(ROOT, memRaw.pending || 'analysts/governance/pending-debt.md'),
  facts: join(store, 'facts.jsonl'),
  db: process.env.FINSIGHT_MEMORY_DIR ? join(store, 'memory.db') : resolve(ROOT, memRaw.db || 'system/memory/store/memory.db'),
  seed: resolve(ROOT, memRaw.seed || 'system/memory/seed/memory-seed.json'),
  summary: join(store, 'memory-summary.json'),
  indexes: {
    l2: join(store, 'l2-scene-index.json'),
    l2sys: join(store, 'l2-index.json'),
    l3: join(store, 'system-knowledge-index.json'),
  },
}

export const PROFILE = {
  root: ROOT,
  office,
  abbrev,
  dir,
  requirements: raw.requirements || `02-${abbrev}-requirements.md`,
  evidence: raw.evidence || `03-${abbrev}-evidence.md`,
  pending: raw.pending || `04-${abbrev}-pending.md`,
  history: raw.history || `10-${abbrev}-history.md`,
  debugLog: raw.debugLog || `11-${abbrev}-debug-info.log`,
  /** 用户台账四件套（90 目标 / 91 补充 / 92 审核 / 99 草稿板） */
  userGoal: raw.userGoal || `90-${abbrev}-user-goal.md`,
  userSupplement: raw.userSupplement || `91-${abbrev}-user-supplement.md`,
  userReview: raw.userReview || `92-${abbrev}-user-review.md`,
  pasteboard: raw.pasteboard || `99-${abbrev}-pasteboard.md`,
  /** 用户区锁定状态文件（`user-lock.mjs --seal` 写入） */
  userLock: raw.userLock || '.opencode/state/user-lock.json',
  /**
   * 原始输入收件箱：用户原样投放 → AGI 翻译/筛选汇总 → 才写入上面四个正式文件。
   * FinSight 通过 profile.json 覆写为 inbox-goal / inbox-supplement / inbox-review；
   * 通用默认仍保留 T* 命名以兼容其他项目模板。
   */
  tempGoal: raw.tempGoal || `T0-${abbrev}-user-goal.md`,
  tempSupplement: raw.tempSupplement || `T1-${abbrev}-user-supplement.md`,
  tempReview: raw.tempReview || `T2-${abbrev}-user-review.md`,
  tempPasteboard: raw.tempPasteboard || `T9-${abbrev}-pasteboard.md`,
  /** 相对仓根的路径（用于台账锚点 / 日志展示，统一正斜杠；支持 ../analysts/... 覆写字段归一） */
  rel(file) {
    return relative(ROOT, resolve(dir, file)).replace(/\\/g, '/')
  },
}

export default PROFILE