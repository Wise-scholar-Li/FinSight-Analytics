#!/usr/bin/env node
/**
 * @file memory-consolidate.mjs
 * @brief 记忆巩固引擎（L0 流水 → L1/L2 候选 + 紧急触发）· 确定性版 v0.3
 *
 * @details
 *   归属：`AI-OS-T019`；用户裁定（2026-11-06）：
 *     「记忆只是原料，知识才是产品」；语义蒸馏由**主 Agent**完成（0 额外 API 成本）。
 *
 *   触发源：
 *     - `--trigger=manual`（默认）：按证据阈值（≥N）输出未覆盖候选
 *     - `--trigger=archive`：任务归档/冻结时**全量**输出所有未覆盖 L0 类型（不看阈值）
 *     - 任意模式下额外检测「紧急」：E0/E1 在 `--urgent-window` 小时内同类 ≥3 → 🚨 URGENT_TRIGGER
 *       紧急项写冷却文件（`--cooldown` 小时内不重复告警），避免刷屏。
 *
 *   输入（只读）：`memory/candidates.md`、`.opencode/state/error-debt-candidates.jsonl`、
 *                `.opencode/state/error-push.jsonl`
 *   输出：人类可读摘要（默认）/ `--json` 机器可读 / `--write` 追加到 consolidation-report.md
 *   **本引擎不写台账**（写台账走 memory-ledger.mjs 闸门）。
 *
 *   退出码：0 成功 ｜ 2 路径缺失
 *
 * @author AI（opencode）
 * @version 0.3
 * @date 2026-11-06
 * 修改日志：
 *   2026-11-06 v0.1 确定性聚合
 *   2026-11-06 v0.2 人类可读输出优先
 *   2026-11-06 v0.3 增 --trigger=archive / --urgent-window / --cooldown（归档触发 + 紧急告警 + 冷却）
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROFILE } from './lib/profile.mjs'

/** scripts/ 目录（07-memory/scripts） */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根（07-memory/scripts → 07-memory → 根） */
const AIOS_ROOT = resolve(HERE, '..', '..', '..')
/** 默认项目目录（可用 --project 或 AIOS_PROJECT 覆盖） */
const DEFAULT_PROJECT = process.env.AIOS_PROJECT || PROFILE.dir
/** 状态目录（全局） */
const STATE = join(AIOS_ROOT, '.opencode', 'state')
/** 冷却状态文件 */
const COOLDOWN_FILE = join(STATE, 'consolidate-cooldown.json')

/** 默认观察窗口（天） */
const DEFAULT_WINDOW_DAYS = 14
/** 默认证据阈值 */
const DEFAULT_MIN_EVIDENCE = 3
/** 默认紧急窗口（小时） */
const DEFAULT_URGENT_HOURS = 72
/** 默认冷却（小时） */
const DEFAULT_COOLDOWN_HOURS = 48
/** 紧急判定阈值（同类 E0/E1 次数） */
const URGENT_MIN_COUNT = 3

/**
 * @brief 解析 `--key value` / `--key=value`
 * @param {string[]} argv 参数
 * @return {Record<string, string | boolean>} 字典
 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    if (token.includes('=')) {
      const [k, v] = token.slice(2).split('=')
      out[k] = v
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) out[key] = true
    else {
      out[key] = next
      i += 1
    }
  }
  return out
}

/**
 * @brief 读文本（BOM 安全；缺失返回空串）
 * @param {string} path 绝对路径
 * @return {string} 内容
 */
function readText(path) {
  if (!existsSync(path)) return ''
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
}

/**
 * @brief 逐行解析 JSONL（坏行跳过）
 * @param {string} text JSONL 全文
 * @return {Array<Record<string, any>>} 行对象
 */
function parseJsonl(text) {
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line.replace(/^\uFEFF/, '')))
    } catch {
      // 坏行跳过
    }
  }
  return rows
}

/**
 * @brief 解析 candidates.md 的 MEM 行
 * @param {string} text 全文
 * @return {Array<{ entry_id: string, level: string, status: string, evidence: number, type: string, source: string }>} 条目
 */
function parseCandidates(text) {
  const lines = text.split(/\r?\n/)
  const header = lines.find((l) => /^\|\s*entry_id\s*\|/.test(l))
  if (!header) return []
  const cols = header
    .split('|')
    .slice(1, -1)
    .map((c) => c.trim())
  return lines
    .filter((l) => /^\|\s*MEM-/.test(l))
    .map((l) => {
      const cells = l.split('|').slice(1, -1).map((c) => c.trim())
      const row = {}
      cols.forEach((c, i) => {
        row[c] = cells[i] ?? ''
      })
      return {
        entry_id: row.entry_id || '',
        level: (row.inference_level || '').split(/\s+/)[0] || '',
        status: row.status || '',
        evidence: Number.parseInt(row.evidence_count || '0', 10) || 0,
        type: row['类型'] || '',
        source: row['来源 / input_ids'] || '',
      }
    })
}

/**
 * @brief 聚合错误债务候选（按 type 累计）
 * @param {Array<Record<string, any>>} rows JSONL 行
 * @param {number} sinceMs 起始时间
 * @return {Record<string, { count: number, lastAt: string, hint: string }>} 聚合
 */
function aggregateDebt(rows, sinceMs) {
  const map = {}
  for (const row of rows) {
    const at = Date.parse(row.at || '')
    if (!Number.isNaN(at) && at < sinceMs) continue
    const type = String(row.type || 'UNKNOWN')
    const item = map[type] || { count: 0, lastAt: '', hint: row.hint || '' }
    item.count += Number(row.count || 1)
    if (row.at && (!item.lastAt || row.at > item.lastAt)) item.lastAt = row.at
    map[type] = item
  }
  return map
}

/**
 * @brief 聚合紧急错误（E0/E1 在窗口内按 type 计数）
 * @param {Array<Record<string, any>>} rows error-push 行
 * @param {number} sinceMs 起始时间
 * @return {Record<string, { count: number, lastAt: string, sample: string }>} 聚合
 */
function aggregateUrgent(rows, sinceMs) {
  const map = {}
  for (const row of rows) {
    const level = String(row.level || '')
    if (level !== 'E0' && level !== 'E1') continue
    const at = Date.parse(row.at || '')
    if (!Number.isNaN(at) && at < sinceMs) continue
    const type = String(row.type || 'UNKNOWN')
    const item = map[type] || { count: 0, lastAt: '', sample: String(row.error_id || '') }
    item.count += 1
    if (row.at && (!item.lastAt || row.at > item.lastAt)) item.lastAt = row.at
    map[type] = item
  }
  return map
}

/**
 * @brief 读冷却状态
 * @return {Record<string, string>} 类型 → 上次告警 ISO 时间
 */
function readCooldown() {
  try {
    return JSON.parse(readText(COOLDOWN_FILE) || '{}')
  } catch {
    return {}
  }
}

/**
 * @brief 写冷却状态（原子写）
 * @param {Record<string, string>} state 状态
 * @return {void}
 */
function writeCooldown(state) {
  try {
    mkdirSync(STATE, { recursive: true })
    const tmp = `${COOLDOWN_FILE}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2))
    writeFileSync(COOLDOWN_FILE, readFileSync(tmp))
  } catch {
    // 冷却文件失败不阻断主流程
  }
}

/**
 * @brief 解析 failures.md 的 MANUAL 行（type / 状态 / 教训）
 * @param {string} text 全文
 * @return {Array<{ type: string, status: string, lesson: string }>} 条目
 */
function parseFailuresManual(text) {
  const lines = text.split(/\r?\n/)
  const rows = []
  for (const line of lines) {
    if (!/^\|\s*M-\d+/.test(line)) continue
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    rows.push({ type: cells[1] || '', lesson: cells[3] || '', status: cells[5] || '' })
  }
  return rows
}

/**
 * @brief 生成 failures.md 的 AUTO 区块内容
 * @param {Record<string, { count: number, lastAt: string }>} debt 聚合
 * @param {Array<{ type: string, status: string }>} manual 人工条目
 * @return {string} Markdown 表格
 */
function buildAutoBlock(debt, manual) {
  const types = new Set([...Object.keys(debt), ...manual.map((m) => m.type).filter(Boolean)])
  if (types.size === 0) return '_（暂无数据）_'
  const lines = ['| 类型 | 次数 | 最近 | 人工条目 | 证据来源 |', '| :-- | --: | :-- | :-- | :-- |']
  for (const type of types) {
    const info = debt[type] || { count: 0, lastAt: '' }
    const manualHit = manual.find((m) => m.type === type)
    lines.push(
      `| ${type} | ${info.count} | ${info.lastAt || '—'} | ${manualHit ? manualHit.status || 'open' : '—'} | error-push.jsonl${manualHit ? ' + MANUAL' : ''} |`
    )
  }
  return lines.join('\n')
}

/**
 * @brief 把 AUTO 区块写回 failures.md（幂等，仅替换 marker 之间）
 * @param {string} path failures.md 路径
 * @param {string} block 新内容
 * @return {boolean} 是否写入
 */
function syncFailures(path, block) {
  const text = readText(path)
  if (!text) return false
  const start = text.indexOf('<!-- AUTO:start -->')
  const end = text.indexOf('<!-- AUTO:end -->')
  if (start < 0 || end < 0 || end < start) return false
  const next = `${text.slice(0, start + '<!-- AUTO:start -->'.length)}\n${block}\n${text.slice(end)}`
  writeFileSync(path, next)
  return true
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  const args = parseArgs(process.argv.slice(2))
  const windowDays = Number(args['window-days'] ?? DEFAULT_WINDOW_DAYS)
  const minEvidence = Number(args['min-evidence'] ?? DEFAULT_MIN_EVIDENCE)
  const urgentHours = Number(args['urgent-window'] ?? DEFAULT_URGENT_HOURS)
  const cooldownHours = Number(args.cooldown ?? DEFAULT_COOLDOWN_HOURS)
  const trigger = String(args.trigger || 'manual')
  const sinceMs = Date.now() - windowDays * 24 * 60 * 60 * 1000
  const urgentSinceMs = Date.now() - urgentHours * 60 * 60 * 1000

  const MEM = MEMORY.store
  const candidatesPath = join(MEM, 'candidates.md')
  if (!existsSync(candidatesPath)) {
    // 未启用记忆层的项目：明确提示并正常退出（不当作错误，避免打断多项目自动化）
    console.log(`[consolidate] 该项目未启用记忆层（缺 ${candidatesPath}）→ 跳过，exit 0`)
    process.exit(0)
  }

  const entries = parseCandidates(readText(candidatesPath))
  const debtRows = parseJsonl(readText(join(STATE, 'error-debt-candidates.jsonl')))
  const pushRows = parseJsonl(readText(join(STATE, 'error-push.jsonl')))
  const debt = aggregateDebt(debtRows, sinceMs)
  const urgentMap = aggregateUrgent(pushRows, urgentSinceMs)
  const failuresPath = join(MEM, 'failures.md')
  const manualFailures = parseFailuresManual(readText(failuresPath))

  // 同步 failures.md 的 AUTO 区块（仅当显式 --sync-failures）
  if (args['sync-failures'] && syncFailures(failuresPath, buildAutoBlock(debt, manualFailures))) {
    console.log(`[consolidate] failures.md AUTO 区块已同步（人工条目 ${manualFailures.length} 条）`)
  }

  /** 已覆盖集合（L1/L2 且证据足够；按类型列 + 来源里的 ID 标记） */
  const covered = new Set(
    entries
      .filter((e) => (e.level === 'L1' || e.level === 'L2') && e.evidence >= minEvidence)
      .flatMap((e) => {
        const hits = []
        if (e.type) hits.push(e.type)
        const m = e.source.match(/[A-Z]+-[A-Z0-9-]+/g)
        if (m) hits.push(...m)
        return hits
      })
  )

  /** 冷却状态（按类型） */
  const cooldown = readCooldown()
  const nowMs = Date.now()

  /** 紧急项（超过阈值 + 冷却已过） */
  const urgent = []
  for (const [type, info] of Object.entries(urgentMap)) {
    if (info.count < URGENT_MIN_COUNT) continue
    const last = Date.parse(cooldown[type] || '')
    if (!Number.isNaN(last) && nowMs - last < cooldownHours * 60 * 60 * 1000) continue
    urgent.push({ type, count: info.count, last_seen: info.lastAt, sample_error_id: info.sample })
    cooldown[type] = new Date(nowMs).toISOString()
  }
  if (urgent.length) writeCooldown(cooldown)

  /** 常规候选（manual=按阈值；archive=全量未覆盖） */
  const proposals = []
  for (const [type, info] of Object.entries(debt)) {
    const meetsThreshold = info.count >= minEvidence
    const isCovered = covered.has(type)
    if (trigger !== 'archive' && (!meetsThreshold || isCovered)) continue
    if (trigger === 'archive' && isCovered) continue
    proposals.push({
      kind: 'error_pattern',
      type,
      evidence_count: info.count,
      last_seen: info.lastAt,
      suggested_level: info.count >= 10 ? 'L2 habit_candidate' : 'L1 behavior_pattern',
      covered: isCovered,
      action: isCovered ? '已存在同级条目 → 合并证据，不新增' : '可提炼为 L1/L2 候选（Human 确认后才可升 L2+）',
    })
  }

  /** 紧急复发项：即使已覆盖也要提示「评估升级」（覆盖 ≠ 已解决） */
  for (const u of urgent) {
    if (proposals.some((p) => p.type === u.type)) continue
    proposals.push({
      kind: 'urgent_recurrence',
      type: u.type,
      evidence_count: u.count,
      last_seen: u.last_seen,
      suggested_level: 'L2 habit_candidate（评估升级）',
      covered: true,
      action: '已覆盖但仍紧急复发 → 评估是否升级 L2 或补规则强度（Human 决定）',
    })
  }

  const report = {
    scan: {
      trigger,
      window_days: windowDays,
      min_evidence: minEvidence,
      urgent_window_hours: urgentHours,
      cooldown_hours: cooldownHours,
      since: new Date(sinceMs).toISOString(),
      candidates_file: candidatesPath,
    },
    inventory: {
      entries: entries.length,
      by_level: entries.reduce((acc, e) => {
        const k = e.level || '?'
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {}),
      debt_types: Object.keys(debt).length,
      error_push_rows: pushRows.length,
      urgent_types: Object.keys(urgentMap).length,
    },
    urgent,
    proposals,
    guidance: [
      '本引擎只做确定性聚合；语义蒸馏由主 Agent 完成（必须引用 evidence_id，禁止发散）。',
      'L2 及以上必须 Human 批准；写台账走 memory-ledger.mjs 闸门（--gate-result PASS）。',
      '归档触发（--trigger=archive）会全量输出未覆盖 L0，适合任务收尾时跑一次。',
    ],
  }

  const text = JSON.stringify(report, null, 2)
  if (args.write) {
    const outPath = join(MEM, 'consolidation-report.md')
    mkdirSync(HERE, { recursive: true })
    appendFileSync(outPath, `\n\n---\n\n## 巩固报告 ${new Date().toISOString()}\n\n\`\`\`json\n${text}\n\`\`\`\n`)
    console.log(`[consolidate] written → ${outPath}`)
  }

  // 人类可读摘要（默认；供主 Agent 直接接续写候选）
  console.log('')
  console.log(`## 📊 蒸馏引擎 · 扫描结果（trigger=${trigger}）`)
  console.log(
    `- 窗口：${windowDays} 天 ｜ 阈值：${minEvidence} ｜ 紧急窗口：${urgentHours}h ｜ 冷却：${cooldownHours}h`
  )
  console.log(
    `- 现有条目：${entries.length}（L0:${report.inventory.by_level.L0 || 0} / L1:${report.inventory.by_level.L1 || 0} / L2:${report.inventory.by_level.L2 || 0}）`
  )
  console.log(
    `- L0 池：债务类型 ${Object.keys(debt).length} ｜ 推送 ${pushRows.length} 条 ｜ 紧急类型 ${Object.keys(urgentMap).length}`
  )
  console.log('')
  if (urgent.length) {
    console.log(`### 🚨 URGENT_TRIGGER：${urgent.length} 个`)
    for (const u of urgent) {
      console.log(`- **${u.type}** 在 ${urgentHours}h 内 ${u.count} 次（sample=${u.sample_error_id}，最近 ${u.last_seen}）`)
    }
  } else {
    console.log('### 🚨 URGENT_TRIGGER：无')
  }
  console.log('')
  if (proposals.length === 0) {
    console.log('### ✅ 待提炼项：无（全部已覆盖或未达阈值）')
  } else {
    console.log(`### 🧪 待提炼项：${proposals.length} 个`)
    for (const p of proposals) {
      console.log(`- **${p.type}** ×${p.evidence_count}（最近 ${p.last_seen || '?'}）→ 建议 **${p.suggested_level}**`)
      console.log('  - 主 Agent：按「规则 ≤30 字 + 引用 evidence_id」写成候选 → distill-check 校验')
    }
  }
  const coveredOnes = proposals.filter((p) => p.covered)
  if (coveredOnes.length) {
    console.log('')
    console.log(`### ♻️ 已覆盖（合并证据，勿新增）：${coveredOnes.map((p) => `${p.type}×${p.evidence_count}`).join('、')}`)
  }
  console.log('')
  console.log('## 🚦 用法')
  console.log('- 手动：`node memory-consolidate.mjs` ｜ 归档：`--trigger=archive` ｜ 机器读：`--json`')
  console.log('- 写台账必须过闸门：`memory-ledger.mjs --gate-result PASS`')

  if (args.json) console.log(text)
}

main()
