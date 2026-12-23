#!/usr/bin/env node
/**
 * @file round-index.mjs
 * @brief 轮次索引与任务检索（T027 · 任务驱动装配）：把 `03` 的历史轮次变成可检索索引，替代「加载整段会话」
 *
 * @details
 *   用户裁定（2026-11-13）：「不是固定几轮，而是**按当前任务去搜索**再添加；在 `03` 里有对应数据，
 *   所以会话历史可以只保留 1~3 轮甚至不加载。」
 *
 *   本脚本做两件事：
 *     1. `--build`  ：解析 `10-project-govlab/03-os-evidence.md` 的 `### T027-Rnn · 标题` 块，
 *                     抽取「标题 / 首句 / 涉及文件 / commit / 行号」，写 `.opencode/state/round-index.json`；
 *     2. `--query "<目标>"`：按关键词（CJK 二元组 + ASCII 标识符）给轮次打分，输出 **Top-N 摘要 + 锚点**
 *                     （默认 3 段、每段 ≤120 字），供主会话按需 `read`，**不进常驻上下文**。
 *
 *   为什么要它：会话历史每轮全量重发（实测单请求 35 万 tok），而 `03` 已按轮次记账；
 *   让模型「查台账」比「背聊天记录」便宜两个数量级。
 *
 * @usage
 *   node 07-memory/scripts/round-index.mjs --build
 *   node 07-memory/scripts/round-index.mjs --query "历史 装配 预算 折叠" [--n 3] [--json]
 *   node 07-memory/scripts/round-index.mjs --round R20        # 取单轮全文摘要
 *
 * @exitcode 0 正常 ｜2 参数/文件错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROFILE } from './lib/profile.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const EVIDENCE = join(PROFILE.dir, PROFILE.evidence)
const INDEX = join(ROOT, '.opencode/state/round-index.json')
const HISTORY = join(PROFILE.dir, PROFILE.history)

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}

/**
 * @brief 解析轮次块
 * @param {string} text 台账全文
 * @param {string} [file] 来源文件（相对仓根）；缺省 = 主台账
 * @returns {Array<object>} 轮次
 */
function parseRounds(text, file) {
  const lines = text.split(/\r?\n/)
  const out = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^###\s+([A-Z][A-Z0-9]*-R\d+)\s*·\s*(.+)$/)
    if (m) {
      if (cur) out.push(cur)
      cur = { id: m[1], title: m[2].trim(), line: i + 1, body: [] }
      continue
    }
    if (/^###\s/.test(lines[i]) && cur) {
      out.push(cur)
      cur = null
      continue
    }
    if (cur) cur.body.push(lines[i])
  }
  if (cur) out.push(cur)
  return out.map((r) => {
    const body = r.body.join('\n')
    const files = [...new Set(body.split(/[\s(),;]+/).filter((s) => /\.(md|mjs|js|json|ts)$/.test(s)))].slice(0, 8)
    const commits = [...new Set(body.match(/\b[0-9a-f]{7}\b/g) || [])].slice(0, 3)
    const first = (body.split('\n').find((l) => l.trim().length > 20) || '').replace(/^【\d+】\**/, '').slice(0, 160)
    // 补丁标记：`🩹 P-xx` —— 主线变更时对历史打的补丁（原记录保留，不删改）
    const patches = [...new Set((body.match(/🩹\s*(P-\d+)/g) || []).map((s) => s.replace(/[^P0-9-]/g, '')))]
    return { id: r.id, title: r.title, line: r.line, summary: first, files, commits, patches, chars: body.length, file }
  })
}


/**
 * @brief 解析 10-os-history.md 的 `## T027-ARCH-xx · 标题` 条目（含 🩹 补丁标记）
 * @param {string} text 历史全文
 * @returns {Array<object>} 条目
 */
function parseHistory(text) {
  const lines = text.split(/\r?\n/)
  const out = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+([A-Z][A-Z0-9]*-ARCH-\d+)\s*·\s*(.+)$/)
    if (m) {
      if (cur) out.push(cur)
      cur = { id: m[1], title: m[2].trim(), line: i + 1, body: [], file: PROFILE.rel(PROFILE.history) }
      continue
    }
    if (/^##\s/.test(lines[i]) && cur) {
      out.push(cur)
      cur = null
      continue
    }
    if (cur) cur.body.push(lines[i])
  }
  if (cur) out.push(cur)
  return out.map((r) => {
    const body = r.body.join('\n')
    const patches = [...new Set((body.match(/🩹\s*(P-\d+)/g) || []).map((s) => s.replace(/[^P0-9-]/g, '')))]
    const first = (body.split('\n').find((l) => l.trim().length > 20) || '').slice(0, 160)
    return { id: r.id, title: r.title, line: r.line, summary: first, files: [], commits: [], patches, chars: body.length, file: r.file }
  })
}

/**
 * @brief 关键词：ASCII 标识符 + CJK 二元组
 * @param {string} s 文本
 * @returns {Set<string>} 关键词
 */
function keysOf(s) {
  const out = new Set()
  const t = String(s || '').toLowerCase()
  for (const w of t.match(/[a-z_][a-z0-9_-]{2,}/g) || []) out.add(w)
  for (const seg of t.replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').split(' ')) {
    for (let i = 0; i + 2 <= seg.length; i++) {
      const bi = seg.slice(i, i + 2)
      if (/[\u4e00-\u9fa5]{2}/.test(bi)) out.add(bi)
    }
  }
  return out
}

if (argv.includes('--build') || !argv.length) {
  const text = readFileSync(EVIDENCE, 'utf8')
  const rounds = [
    ...parseRounds(text, PROFILE.rel(PROFILE.evidence)),
    ...parseHistory(readFileSync(HISTORY, 'utf8')),
  ]
  // 已归档轮次：`20-history/**` 里的台账副本也要可检索（归档 ≠ 失联）
  const archDir = join(ROOT, '20-history')
  if (existsSync(archDir)) {
    for (const name of readdirSync(archDir)) {
      if (!/\.md$/.test(name)) continue
      const abs = join(archDir, name)
      let t = ''
      try {
        t = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      if (!/^###\s+[A-Z][A-Z0-9]*-R\d+/m.test(t)) continue
      rounds.push(...parseRounds(t, `20-history/${name}`))
    }
  }
  // 确保状态目录存在（独立包首次运行时 `.opencode/state` 可能尚未创建）
  mkdirSync(join(ROOT, '.opencode/state'), { recursive: true })
  writeFileSync(INDEX, JSON.stringify({ at: new Date().toISOString(), source: PROFILE.rel(PROFILE.evidence), rounds }, null, 1), 'utf8')
  console.log(`[round-index] 已建索引：${rounds.length} 轮 → .opencode/state/round-index.json`)
  console.log(rounds.slice(-3).map((r) => `  - ${r.id} ${r.title.slice(0, 40)}（L${r.line}，${r.chars} 字符）`).join('\n'))
  process.exit(0)
}

if (argOf('round')) {
  const idx = JSON.parse(readFileSync(INDEX, 'utf8'))
  const r = idx.rounds.find((x) => x.id.toUpperCase() === String(argOf('round')).toUpperCase())
  if (!r) {
    console.error(`[round-index] 未找到 ${argOf('round')}`)
    process.exit(2)
  }
  const text = readFileSync(EVIDENCE, 'utf8').split(/\r?\n/)
  const start = r.line - 1
  const end = idx.rounds[idx.rounds.findIndex((x) => x.id === r.id) + 1]?.line ?? text.length + 1
  console.log(text.slice(start, end - 1).join('\n'))
  process.exit(0)
}

const goal = argOf('query') || argv.filter((a) => !a.startsWith('--')).join(' ')
if (!goal) {
  console.error('用法：--build | --query "<目标>" [--n 3] | --round R20')
  process.exit(2)
}
if (!existsSync(INDEX)) {
  console.error('[round-index] 索引不存在，请先 --build')
  process.exit(2)
}
const idx = JSON.parse(readFileSync(INDEX, 'utf8'))
const keys = keysOf(goal)
const ranked = idx.rounds
  .map((r) => {
    const low = `${r.title} ${r.summary} ${r.files.join(' ')}`.toLowerCase()
    let n = 0
    for (const k of keys) if (low.includes(k)) n++
    if (r.id.toLowerCase() === goal.toLowerCase()) n += 5
    return { ...r, score: n }
  })
  .filter((r) => r.score > 0)
  .sort((a, b) => b.score - a.score)
  .slice(0, Number(argOf('n') || 3))

if (argv.includes('--json')) {
  console.log(JSON.stringify({ goal, hits: ranked }, null, 1))
  process.exit(0)
}

console.log(`## 🔎 任务相关轮次 · 「${goal.slice(0, 48)}」`)
if (!ranked.length) {
  console.log('- 无相关轮次（索引 ${idx.rounds.length} 轮）；需要时用 `--build` 重建')
  process.exit(0)
}
console.log('')
console.log('| 轮次 | 标题 | 分数 | 补丁 | 锚点 | 涉及文件 |')
console.log('| :-- | :-- | --: | :-- | :-- | :-- |')
for (const r of ranked) {
  const anchor = `${r.file || PROFILE.rel(PROFILE.evidence)}#L${r.line}`
  console.log(`| ${r.id} | ${r.title.slice(0, 30)} | ${r.score} | ${(r.patches || []).join(',') || '—'} | ${anchor} | ${r.files.slice(0, 3).join(' ')} |`)
}
console.log('')
console.log(`> 需要细节：\`node 07-memory/scripts/round-index.mjs --round <ID>\` 或直接 read 锚点（单轮 ~1–2k 字符）。`)
