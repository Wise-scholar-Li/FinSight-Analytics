#!/usr/bin/env node
/**
 * @file request-breakdown.mjs
 * @brief 请求级上下文拆解（T027 · `92 §六`）：把每次模型请求的真实 Token 拆到「系统指令 / 历史消息 / 工具输出 / 工具定义」
 *
 * @details
 *   方法（为什么这样算）：
 *   1. **总量取平台真值**：`session_message(type=assistant).data.tokens` 的 `input + cache.read`；
 *   2. **结构取真实装配**：复现本次请求携带的消息（最后一次 compaction 之后 → 该请求），按角色/工具名统计字符；
 *   3. **按请求校准**：`chars_per_tok = 实际总量 / 复现字符总数`，再用它把各类字符折算成 token —— **不使用固定 1.9 系数**；
 *   4. 结果为**占比 + 校准后 token**，标注 `ESTIMATED_FROM_CHARS`（分布可信，绝对值为换算）。
 *
 *   与 `context-budget.mjs` 分工：后者看「会话整体体积/膨胀源」，本脚本看「**单次请求**的钱花在哪」。
 *
 * @usage
 *   node 07-memory/scripts/request-breakdown.mjs [--session latest|<id>] [--n 20] [--json]
 *
 * @exitcode 0 成功 ｜ 2 DB/参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}
const wantJson = argv.includes('--json')
const N = Number(argOf('n') || 20)

const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
if (!existsSync(dbPath)) {
  console.error(`[req] DB 不存在：${dbPath}`)
  process.exit(2)
}
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(dbPath, { readOnly: true })

const sid =
  (argOf('session') || 'latest') === 'latest'
    ? db.prepare('select id from session_v2 order by time_updated desc limit 1').get()?.id
    : argOf('session')

/**
 * 统计消息字符：按角色 + 按工具名
 * @param {object} d 反序列化后的消息
 * @param {Record<string,number>} byTool 工具累计
 * @returns {number} 该消息字符数
 */
function msgChars(d, byTool) {
  let chars = 0
  for (const p of d?.content || []) {
    if (p?.type === 'tool') {
      const out = (p.state?.content || []).map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('').length
      const name = String(p.name || 'tool')
      byTool[name] = (byTool[name] || 0) + out
      chars += out
    } else {
      chars += typeof p?.text === 'string' ? p.text.length : JSON.stringify(p || {}).length
    }
  }
  return chars
}

/** 全部 assistant 请求（含 token） */
const reqs = []
for (const r of db.prepare("select seq, data, time_created from session_message where session_id=? and type='assistant' order by seq asc").all(sid)) {
  let d = null
  try {
    d = JSON.parse(r.data)
  } catch {
    continue
  }
  const t = d?.tokens
  if (!t) continue
  reqs.push({
    seq: Number(r.seq),
    at: new Date(Number(r.time_created) || Number(d?.time?.created) || 0),
    input: Number(t.input || 0),
    cacheRead: Number(t.cache?.read || 0),
    cacheWrite: Number(t.cache?.write || 0),
    output: Number(t.output || 0),
    cost: Number(d?.cost || 0),
  })
}

/** compaction 边界（seq + summary 字符） */
const comps = db
  .prepare("select seq, data from session_message where session_id=? and type='compaction' order by seq asc")
  .all(sid)
  .map((r) => {
    let d = null
    try {
      d = JSON.parse(r.data)
    } catch {}
    return { seq: Number(r.seq), summaryChars: String(d?.summary || '').length }
  })

/** 每会话指令正文体积（键→blob 长度） */
let systemChars = 0
try {
  const st = db.prepare('select current_values from instruction_state where session_id=? order by epoch_start desc limit 1').get(sid)
  const cur = JSON.parse(st.current_values || '{}')
  for (const h of Object.values(cur)) {
    const b = db.prepare('select length(value) n from instruction_blob where hash=?').get(h)
    systemChars += Number(b?.n || 0)
  }
} catch {
  systemChars = 0
}
/** 工具定义体积：由 `aios-context-budget` 插件实测（当前 12 个工具 ≈ 12k 字符），老请求沿用 */
const TOOLS_CHARS = 12046

const picked = reqs.slice(-N)
const rows = []
for (const r of picked) {
  const comp = [...comps].reverse().find((c) => c.seq < r.seq)
  const fromSeq = comp ? comp.seq : 0
  const msgs = db.prepare('select seq, type, data from session_message where session_id=? and seq>? and seq<? and type in (\'user\',\'assistant\',\'tool\') order by seq asc').all(sid, fromSeq, r.seq)
  const byRole = { user: 0, assistant: 0, tool: 0 }
  const byTool = {}
  for (const m of msgs) {
    let d = null
    try {
      d = JSON.parse(m.data)
    } catch {
      continue
    }
    const role = m.type === 'tool' ? 'tool' : String(d?.role || m.type)
    const c = msgChars(d, byTool)
    byRole[role] = (byRole[role] || 0) + c
  }
  const histChars = Object.values(byRole).reduce((a, b) => a + b, 0) + (comp?.summaryChars || 0)
  const toolOutChars = Object.values(byTool).reduce((a, b) => a + b, 0)
  const totalChars = systemChars + histChars + TOOLS_CHARS
  const actual = r.input + r.cacheRead
  const ratio = actual && totalChars ? totalChars / actual : 0
  rows.push({
    seq: r.seq,
    at: r.at.toISOString().slice(11, 19),
    actual,
    input: r.input,
    cacheRead: r.cacheRead,
    cost: r.cost,
    chars: totalChars,
    charsPerTok: ratio,
    system: Math.round(systemChars / (ratio || 1)),
    history: Math.round(histChars / (ratio || 1)),
    toolOut: Math.round(toolOutChars / (ratio || 1)),
    topTools: Object.entries(byTool)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${k}:${Math.round(v / (ratio || 1))}`)
      .join(' '),
  })
}

if (wantJson) {
  console.log(JSON.stringify({ session: sid, rows }, null, 1))
  process.exit(0)
}

if (!rows.length) {
  console.log('[req] 无可用请求（缺 tokens 字段）')
  process.exit(0)
}

console.log(`## 请求级拆解 · ${sid} · 最近 ${rows.length} 次请求`)
console.log(`> 方法：总量取平台真值（input+cache_read）；结构按 compaction 后消息复现；按请求校准 chars/tok。`)
console.log('')
console.log('| seq | 时间 | 实际 tok | input | cache_read | system | 历史 | 其中工具输出 | chars/tok | Top 工具 |')
console.log('| --: | :-- | --: | --: | --: | --: | --: | --: | --: | :-- |')
for (const r of rows) {
  console.log(`| ${r.seq} | ${r.at} | ${r.actual} | ${r.input} | ${r.cacheRead} | ${r.system} | ${r.history} | ${r.toolOut} | ${r.charsPerTok.toFixed(2)} | ${r.topTools} |`)
}

const avg = (k) => Math.round(rows.reduce((a, r) => a + r[k], 0) / rows.length)
const pct = (k) => ((rows.reduce((a, r) => a + r[k], 0) / rows.reduce((a, r) => a + r.actual, 0)) * 100).toFixed(1)
console.log('')
console.log(`[平均] 实际 ${avg('actual')} tok/请求 ｜ system ≈${avg('system')}（${pct('system')}%）｜ 历史 ≈${avg('history')}（${pct('history')}%）｜ 其中工具输出 ≈${avg('toolOut')}（${pct('toolOut')}%）`)
console.log(`[校准] chars/tok 均值 ${(rows.reduce((a, r) => a + r.charsPerTok, 0) / rows.length).toFixed(2)}（1.9 是旧经验值；真实值随中英文比例变化）`)
console.log(`[口径] 分布 = 复现结构 × 平台真值总量（ESTIMATED_FROM_CHARS）；绝对值不是 tokenizer 结果`)

// ---------- dry-run：旧工具输出截断能省多少（不改任何内容） ----------
/** 保留最近几次 assistant 请求的原文（避免影响当前推理） */
const KEEP_RECENT = 3
/** 单条工具输出保留的头部字符（其余以指针替代） */
const KEEP_HEAD = 1600
const latest = rows[rows.length - 1]
const cutoff = reqs.length > KEEP_RECENT ? reqs[reqs.length - KEEP_RECENT].seq : 0
const compLatest = [...comps].reverse().find((c) => c.seq < latest.seq)
const fromSeq = compLatest ? compLatest.seq : 0
let savingChars = 0
const offenders = []
for (const m of db.prepare("select seq, data from session_message where session_id=? and seq>? and seq<? and type='assistant' order by seq asc").all(sid, fromSeq, latest.seq)) {
  if (Number(m.seq) >= cutoff) continue
  let d = null
  try {
    d = JSON.parse(m.data)
  } catch {
    continue
  }
  for (const p of d?.content || []) {
    if (p?.type !== 'tool') continue
    const out = (p.state?.content || []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('').length
    if (out <= KEEP_HEAD * 3) continue
    savingChars += out - KEEP_HEAD
    offenders.push({ seq: Number(m.seq), name: String(p.name || 'tool'), out })
  }
}
const ratioLatest = latest.charsPerTok || 1.9
offenders.sort((a, b) => b.out - a.out)
console.log('')
console.log(`[dry-run] 保留最近 ${KEEP_RECENT} 次请求原文，对更早且 >${KEEP_HEAD * 3} 字符的工具输出做「头部 ${KEEP_HEAD} 字符 + 指针」：`)
if (!offenders.length) console.log('  无可裁剪项（窗口内没有超阈值旧工具输出）')
else {
  for (const o of offenders.slice(0, 6)) console.log(`  seq=${o.seq} ${o.name} ${o.out} 字符 → 可省 ${o.out - KEEP_HEAD}`)
  const savingTok = Math.round(savingChars / ratioLatest)
  console.log(`  合计可省 ${savingChars} 字符 ≈ ${savingTok} tok（单请求 ${latest.actual} → 约 ${latest.actual - savingTok}，−${((savingTok / latest.actual) * 100).toFixed(1)}%）`)
  console.log('  说明：本段为**试算**，未修改任何消息；去重/指针化实现需另行授权。')
}
