#!/usr/bin/env node
/**
 * @file context-packet.mjs
 * @brief 上下文包（Context Packet · T024-C）：把「当前任务 + 已确认记忆 + 历史命中 + 未决债务」压成一个有预算的包
 *
 * @details
 *   目的（`92 §三.4`）：不要让每个 Agent 重复检索全部历史；先构建**一次**基础包，再按角色取子集。
 *   本实现为**单 Agent 串行**版本（92 建议先串行验证）：
 *     - task_context      ：`02 §1.1` 的需求/裁决（截断）
 *     - confirmed_memory  ：`memory/memory-facts.md` 的 F-* / P-*
 *     - historical_context：`aios-memory-search` top 命中（**只留锚点 + 90 字摘要**，不塞原文）
 *     - unresolved_items  ：`04` 债务前 3 条
 *   预算：`--budget`（默认 1500 tok ≈ 2400 字符），超预算按块截断并标记 `TRUNCATED`。
 *   证据：每次构建写 `.opencode/state/context-packets/<ts>-<marker>.md` + `injection-events.jsonl`。
 *   **注入标记（v1.1 · 2026-11-13）**：包内嵌 `PKT-<ts>` 标记并写入事件账；「已注入」须由
 *   `context-proof.mjs --marker` 在真实会话消息里反查到，**落盘本身不算注入**（`92 §四.4`）。
 *
 * @usage node 07-memory/scripts/context-packet.mjs --project 10-project-govlab --goal "T024 上下文" [--budget 1500] [--marker PKT-xxx]
 * @exitcode 0 成功 ｜ 2 参数/路径错误
 * @author AI（opencode）
 * @version 1.1
 * @date 2026-11-13
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本目录 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const ROOT = resolve(HERE, '..', '..', '..')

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
const projectArg = argOf(argv, 'project') || '10-project-govlab'
const projectDir = resolve(ROOT, projectArg)
const goal = argOf(argv, 'goal') || ''
const budgetTok = Number(argOf(argv, 'budget') || 1500)
const budgetChars = Math.round(budgetTok * 1.6)

/**
 * 注入标记（`92 §四.4`：落盘 ≠ 注入）
 * 时间戳自动生成，保证「包 → 会话消息」可反查；`--marker` 可指定（复验时复用旧标记）。
 */
const nowTs = new Date()
const marker =
  argOf(argv, 'marker') ||
  `PKT-${nowTs.getFullYear()}${String(nowTs.getMonth() + 1).padStart(2, '0')}${String(nowTs.getDate()).padStart(2, '0')}${String(nowTs.getHours()).padStart(2, '0')}${String(nowTs.getMinutes()).padStart(2, '0')}${String(nowTs.getSeconds()).padStart(2, '0')}`

if (!existsSync(projectDir)) {
  console.error(`[context-packet] 项目不存在：${projectDir}`)
  process.exit(2)
}

/** 安全读 */
function read(p) {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/** 子进程跑 node，取 stdout */
function runNode(script, args) {
  try {
    return execFileSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 })
  } catch (e) {
    return String((e && e.stdout) || '')
  }
}

/** 截断到 n 字符 */
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)

// ---------- 1) task_context：02 §1.1 需求/裁决 ----------
const reqMd = read(join(projectDir, '02-os-requirements.md'))
function section(title, nextTitles) {
  const i = reqMd.indexOf(title)
  if (i < 0) return ''
  const rest = reqMd.slice(i + title.length)
  let end = rest.length
  for (const t of nextTitles) {
    const j = rest.indexOf(t)
    if (j >= 0 && j < end) end = j
  }
  return rest.slice(0, end).replace(/\r?\n+/g, ' ').trim()
}
const need = cut(section('### 需求：', ['### 约束', '---']), 220)
const verdict = cut(section('### 裁决：', ['### 补充', '---']), 120)

// ---------- 2) confirmed_memory：facts / prefs ----------
const factsMd = read(join(projectDir, 'memory', 'memory-facts.md'))
const facts = []
for (const line of factsMd.split(/\r?\n/)) {
  const m = line.match(/^\|\s*([FP]-\d+)\s*\|\s*([^|]+?)\s*\|/)
  if (m) facts.push(`${m[1]} ${m[2].trim()}`)
}

// ---------- 3) historical_context：检索 top 命中（只留摘要） ----------
let hist = []
if (goal) {
  const out = runNode(join(HERE, 'aios-memory-search.mjs'), [goal, '--limit', '2'])
  hist = out
    .split(/\r?\n/)
    .filter((l) => l.startsWith('- `'))
    .slice(0, 5)
    .map((l) => cut(l.replace(/^-\s*/, '').replace(/`/g, ''), 110))
}

// ---------- 4) unresolved_items：04 债务 ----------
const pending = read(join(projectDir, '04-os-pending.md'))
const open = pending
  .split(/\r?\n/)
  .filter((l) => /^\|\s*AI-OS-\d+\s*\|/.test(l) && /待办|进行中/.test(l) && !/已结清|作废/.test(l))
  .slice(0, 3)
  .map((l) => {
    const c = l.split('|')
    return `${c[1].trim()} ${cut(c[3].trim(), 60)}`
  })

// ---------- 组装（按优先级 + 预算） ----------
const parts = []
let used = 0
let truncated = false
function push(title, lines) {
  if (!lines.length) return
  const block = `${title}\n` + lines.map((l) => '- ' + l).join('\n')
  if (used + block.length > budgetChars) {
    const room = budgetChars - used
    if (room > 80) {
      parts.push(block.slice(0, room))
      used += room
    }
    truncated = true
    return
  }
  parts.push(block)
  used += block.length
}

push('## task_context', [need && `需求：${need}`, verdict && `裁决：${verdict}`].filter(Boolean))
push('## confirmed_memory', facts.slice(0, 6))
push('## historical_context', hist)
push('## unresolved_items', open)

const now = nowTs
const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
/** 落盘文件名（与头部 `[OUT]` 指针一致，避免「指的文件不存在」） */
const pktName = `${now.toISOString().replace(/[:.]/g, '-')}-${marker}.md`
const header = `[OUT] F=.opencode/state/context-packets/${pktName} | L≈${Math.round(used / 1.6)}tok | 级=${used > 1200 ? '中' : '短'} | 待确认=${truncated ? '有（预算截断）' : '无'}`
const text = [
  `<!-- ${marker} -->`,
  header,
  '',
  `# Context Packet · ${projectArg}`,
  `> goal：${goal || '（未给）'} ｜ 预算 ${budgetTok} tok ｜ 实际 ≈${Math.round(used / 1.6)} tok ｜ 标记 ${marker}`,
  '',
  ...parts,
].join('\n')

// ---------- 落盘：包 + 注入事件（TUI 的 INJECTED 依据） ----------
const stateDir = join(ROOT, '.opencode/state')
const pktDir = join(stateDir, 'context-packets')
try {
  if (!existsSync(pktDir)) mkdirSync(pktDir, { recursive: true })
  const pktPath = join(pktDir, pktName)
  writeFileSync(pktPath, text + '\n', 'utf8')
  appendFileSync(
    join(stateDir, 'injection-events.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), project: projectArg, goal, packet: pktPath, tok: Math.round(used / 1.6), truncated, marker }) + '\n',
    'utf8',
  )
  console.log(text)
  console.log(`[packet] 落盘=${pktPath} ｜ ≈${Math.round(used / 1.6)} tok ｜ 截断=${truncated} ｜ 标记=${marker}`)
  console.log(`[packet.proof] 下一步：node 07-memory/scripts/context-proof.mjs --marker ${marker}`)
} catch (e) {
  console.error(`[packet] 落盘失败：${String(e && e.message)}`)
  process.exit(2)
}
