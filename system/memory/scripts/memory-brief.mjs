#!/usr/bin/env node
/**
 * @file memory-brief.mjs
 * @brief 记忆体简报（每轮 / 任务切换时注入的最小上下文，替代「背着整段历史」）
 *
 * @details
 *   单一根布局（FinSight 本地适配）：数据源全部来自 system/memory/ 与既有只读台账
 *   - L1：`system/memory/store/facts.jsonl`（经 adapter/memory-source.mjs 统一读取）
 *   - L2：`system/memory/store/l2-scene-index.json`（按 --goal 关键词过滤排序）
 *   - 最近轮次：`data/evidence/03-fin-evidence.md`（profile.json 的 evidence）
 *   - 债务：`analysts/governance/pending-debt.md`（profile.json 的 pending）
 *
 * @usage
 *   node system/memory/scripts/memory-brief.mjs [--goal "记忆体"] [--recent 3]
 *
 * @exitcode 0 成功 ｜ 2 参数/路径错误
 * @author AI（opencode）
 * @version 1.1
 * @date 2026-12-21
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MEMORY, PROFILE } from './lib/profile.mjs'
import { readFacts } from '../adapter/memory-source.mjs'

/**
 * 解析 `--key value`
 * @param {string[]} argv 参数
 * @param {string} key 键
 * @returns {string|null} 值
 */
function argOf(argv, key) {
  const i = argv.indexOf(`--${key}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}

const argv = process.argv.slice(2)
const goal = (argOf(argv, 'goal') || '').toLowerCase()
const recentN = Number(argOf(argv, 'recent') || 3)

if (!existsSync(MEMORY.store)) {
  console.error(`[memory-brief] 记忆体 store 不存在：${MEMORY.store}`)
  process.exit(2)
}

/**
 * 安全读文本
 * @param {string} p 路径
 * @returns {string} 内容（不存在返回空串）
 */
function read(p) {
  try {
    return readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return ''
  }
}

const { facts: allFacts, invalid } = readFacts(MEMORY.facts)
const facts = allFacts.filter((f) => f.kind !== 'preference')
const prefs = allFacts.filter((f) => f.kind === 'preference')

/** L2 场景索引（数组或 {entries:[]} / {scenes:[]}） */
function parseScenes() {
  if (!existsSync(MEMORY.indexes.l2)) return []
  try {
    const j = JSON.parse(read(MEMORY.indexes.l2))
    const arr = Array.isArray(j) ? j : j.entries || j.scenes || j.items || []
    return arr.map((x) => ({
      id: x.id || x.scene || '?',
      title: x.title || x.name || x.summary || x.desc || '',
      tags: []
        .concat(x.tags || x.keywords || x.triggers || x.triggers_any || [])
        .join(' '),
    }))
  } catch {
    return []
  }
}

const scenes = parseScenes()
const scenePick =
  goal.length > 0
    ? scenes
        .map((s) => {
          const hay = (s.id + ' ' + s.title + ' ' + s.tags).toLowerCase()
          let score = 0
          for (const w of goal.split(/[\s,，、]+/).filter(Boolean)) if (w.length >= 2 && hay.includes(w)) score++
          return { ...s, score }
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
    : scenes.slice(0, 5)

/** 最近轮次（取最后 N 个轮次标题 + 首个实义行；FinSight 标题形如 `### FIN-R1 · …`） */
function recentRounds() {
  const ev = read(MEMORY.evidence)
  const lines = ev.split(/\r?\n/)
  const heads = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^###\s+([A-Z]+-R\d+)[^\n]*?[·｜|]\s*([^\n（(]+)/)
    if (m) heads.push({ i, id: m[1], title: m[2].trim().slice(0, 26) })
  }
  const pick = heads.slice(-recentN)
  return pick.map((h) => {
    let point = ''
    for (let j = h.i + 1; j < Math.min(h.i + 12, lines.length); j++) {
      const t = lines[j].trim()
      if (!t || t.startsWith('>') || t.startsWith('|') || t.startsWith('#') || t.startsWith('---')) continue
      point = t
        .replace(/\*\*/g, '')
        .replace(/^[-*\d.、]+\s*/, '')
        .slice(0, 34)
      break
    }
    return `${h.id} ${h.title}${point ? ' — ' + point : ''}`
  })
}

/** 债务：只数「open / 待办 / 进行中」，并给前 3 条 id */
function debts() {
  const md = read(MEMORY.pending)
  const rows = md.split(/\r?\n/).filter((l) => /^\|\s*D-\d+\s*\|/.test(l))
  const open = rows.filter((l) => /\|\s*(open|待办|进行中)\s*\|\s*$/.test(l) && !/已结清|作废/.test(l))
  return { count: open.length, head: open.slice(0, 3).map((l) => l.split('|')[1].trim()) }
}

/** 分层记忆数据库摘要（用户规则 / 功能需求 / 桥接表 / 财经数据保留；不直接打开 SQLite） */
function layeredMemorySummary() {
  try {
    const s = JSON.parse(read(MEMORY.summary || join(MEMORY.store, 'memory-summary.json')))
    if (!s || !s.counts) return ''
    const c = s.counts
    const checks = (s.finance && Array.isArray(s.finance.checks)) ? s.finance.checks : []
    const bad = checks.filter((x) => x && x.status !== 'OK').length
    const finance = bad ? `异常 ${bad}` : `OK ${checks.length}`
    return `分层记忆：用户规则 ${c.user_rules} · 功能需求 ${c.feature_requirements} · 规则需求桥接 ${c.rule_requirement_bridge} · 需求数据桥接 ${c.requirement_data_bridge || 0} · 财经资产 ${c.financial_data_assets}（保留 ${finance}）`
  } catch { return '' }
}

const recent = recentRounds()
const debt = debts()
const layered = layeredMemorySummary()

const out = []
out.push(`[MEM] project=${PROFILE.office} ｜ facts=${facts.length} prefs=${prefs.length} scenes=${scenes.length} debts=${debt.count}${goal ? ' ｜ goal=' + goal : ''}`)
if (layered) out.push(layered)
if (facts.length) out.push('事实：' + facts.map((f) => `${f.id} ${f.text}`).join(' ｜ '))
if (prefs.length) out.push('偏好：' + prefs.map((p) => `${p.id} ${p.text}`).join(' ｜ '))
if (scenePick.length) out.push('场景（按相关度）：' + scenePick.map((s) => `${s.id}${s.score ? '·命中' + s.score : ''} ${String(s.title).slice(0, 18)}`).join(' ｜ '))
if (recent.length) out.push('最近轮次：')
for (const r of recent) out.push('  - ' + r)
if (debt.count) out.push(`债务：${debt.count} 条 → 前 3：${debt.head.join(' / ')}`)
if (invalid.length) out.push(`⚠️ facts.jsonl 无效行 ${invalid.length} 条（运行 memory-audit 查看）`)
out.push('用法：本 brief + `02 §1.1` 即可开工；不要在新会话里重读历史全文（历史在 `03` / `20-history`，按锚点查）。')

const text = out.join('\n')
console.log(text)
console.log(`[MEM] 简报 ${text.length} 字符 ≈ ${Math.round(text.length / 1.6)} tok（对比：整段历史 ≈ 38 万 tok）`)
