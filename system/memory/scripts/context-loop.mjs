#!/usr/bin/env node
/**
 * @file context-loop.mjs
 * @brief L6 消费与反馈闭环（T027 · `99 §三 L6`）：测量 → 判定 → 写回「下一轮动作」
 *
 * @details
 *   缺的是闭环最后一环（`99 §三` L6 / `§四` 知识生命周期）：能测单次缩减，但没有
 *   「本轮省了多少 → 是否在改善 → 下一轮改什么」的自动判定与回写。
 *
 *   本脚本把三处实测合成一个闭环记录：
 *     1. **节省**：`context-router.jsonl` 的 `routed` 事件（in/out/savings/sha）
 *     2. **趋势**：最近 N 次请求的实际上下文（`input + cache_read`）对比前 N 次
 *     3. **目标**：`.opencode/state/context-goal.json`（最后一条用户消息关键词）
 *   输出：状态（LOOP_ACTIVE / LOOP_IDLE / LOOP_STALLED）+ **next_action**，并写
 *   `.opencode/state/context-loop.json` 供下一轮直接读取（真正闭环，不靠记忆）。
 *
 * @usage node 07-memory/scripts/context-loop.mjs [--n 10] [--json]
 * @exitcode 0 正常 ｜2 DB 错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) || argv[i + 1] : null
}
const N = Number(argOf('n') || 10)
const ROOT = process.cwd()
const STATE = join(ROOT, '.opencode/state')

/** 读 jsonl（坏行跳过） */
function readJsonl(p) {
  try {
    return readFileSync(p, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

// ---------- 1) 路由节省 ----------
const routed = readJsonl(join(STATE, 'context-router.jsonl')).filter((e) => e.event === 'routed')
const savedChars = routed.reduce((a, b) => a + (b.in - b.out), 0)
const savedTok = Math.round(savedChars / 1.78)
const lastRoutedAt = routed.length ? new Date(routed[routed.length - 1].at) : null
const minsSinceRoute = lastRoutedAt ? Math.round((Date.now() - lastRoutedAt.getTime()) / 60000) : null

// ---------- 2) 请求趋势 ----------
const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
let trend = { recent: 0, prev: 0, deltaPct: 0, n: 0, session: '?' }
if (existsSync(dbPath)) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const sid = db.prepare('select id from session_v2 order by time_updated desc limit 1').get()?.id
  const rows = db
    .prepare("select data from session_message where session_id=? and type='assistant' order by seq asc")
    .all(sid)
  const vals = []
  for (const r of rows) {
    try {
      const d = JSON.parse(r.data)
      if (!d?.tokens) continue
      vals.push(Number(d.tokens.input || 0) + Number(d.tokens.cache?.read || 0))
    } catch {}
  }
  const recent = vals.slice(-N)
  const prev = vals.slice(-2 * N, -N)
  const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0)
  trend = {
    recent: avg(recent),
    prev: avg(prev),
    deltaPct: avg(prev) ? Number((((avg(recent) - avg(prev)) / avg(prev)) * 100).toFixed(1)) : 0,
    n: vals.length,
    session: sid,
  }
}

// ---------- 3) 目标 ----------
let goal = { keys: [], sample: '' }
try {
  goal = JSON.parse(readFileSync(join(STATE, 'context-goal.json'), 'utf8'))
} catch {}

// ---------- 4) 判定 + 下一轮动作 ----------
let state = 'LOOP_IDLE'
let next = ''
if (routed.length && minsSinceRoute != null && minsSinceRoute <= 120 && savedChars > 0) {
  state = 'LOOP_ACTIVE'
  next = trend.deltaPct <= 0 ? '保持路由阈值；观察下一窗口 trend 是否继续下降' : 'trend 仍上升 → 检查是否「历史旧输出」未治理（指针化）'
} else if (!routed.length) {
  state = 'LOOP_IDLE'
  next = '路由器未产生事件：确认插件已装载（context-router.jsonl 有 registered）'
} else {
  state = 'LOOP_STALLED'
  next = '近 2 小时无路由事件：检查阈值 6,000 是否过高或工具调用都很小'
}

const rec = {
  at: new Date().toISOString(),
  state,
  routed: routed.length,
  saved_chars: savedChars,
  saved_tok_est: savedTok,
  last_route_min_ago: minsSinceRoute,
  trend,
  goal_keys: Array.isArray(goal.keys) ? goal.keys.length : 0,
  goal_sample: String(goal.sample || '').slice(-60),
  next_action: next,
}
try {
  writeFileSync(join(STATE, 'context-loop.json'), JSON.stringify(rec, null, 1), 'utf8')
} catch {}

if (argv.includes('--json')) {
  console.log(JSON.stringify(rec, null, 1))
  process.exit(0)
}

console.log(`## 🔁 Context Loop · ${state}`)
console.log('')
console.log('| 环节 | 实测 |')
console.log('| :-- | :-- |')
console.log(`| 路由事件 | ${routed.length} 次（最近 ${minsSinceRoute ?? '—'} 分钟前） |`)
console.log(`| 累计节省 | ${savedChars} 字符 ≈ **${savedTok} tok** |`)
console.log(`| 请求趋势（${N} 次） | 本窗 ${trend.recent} tok ｜ 前窗 ${trend.prev} tok ｜ **${trend.deltaPct >= 0 ? '+' : ''}${trend.deltaPct}%** |`)
console.log(`| 当前目标关键词 | ${rec.goal_keys} 个（${rec.goal_sample || '未采集'}） |`)
console.log('')
console.log(`**下一轮动作**：${next}`)
console.log(`> 已写回 \`.opencode/state/context-loop.json\`（下一轮直接读，不靠记忆）。`)
