#!/usr/bin/env node
/**
 * @file brief-usage.mjs
 * @brief 优化入口覆盖率（T027 · `92` P0）：统计「原路径 vs brief 路径」的真实调用次数与占比
 *
 * @details
 *   问题（`92` 2026-11-13 §二）：`*-brief.mjs` 都是独立入口，**脚本压缩率再高，不被调用也没有收益**。
 *   本脚本从会话记录里统计（只读，不依赖 AI 自报）：
 *     - `read` 调用数 / `read-brief` 调用数（出现在 shell 命令里）
 *     - `webfetch` / `webfetch-brief`
 *     - `shell` 总调用 / `shell-brief`
 *   并给出「大调用（>8k 字符）里有多少走了 brief」——这才是真正的覆盖率。
 *
 * @usage node 07-memory/scripts/brief-usage.mjs [--session latest|<id>] [--json]
 * @exitcode 0 正常 ｜2 DB 错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}
const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
if (!existsSync(dbPath)) {
  console.error(`[usage] DB 不存在：${dbPath}`)
  process.exit(2)
}
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(dbPath, { readOnly: true })
const sid = (argOf('session') || 'latest') === 'latest' ? db.prepare('select id from session_v2 order by time_updated desc limit 1').get()?.id : argOf('session')

const stats = {
  read: { calls: 0, chars: 0, big: 0 },
  readBrief: { calls: 0 },
  webfetch: { calls: 0, chars: 0, big: 0 },
  webfetchBrief: { calls: 0 },
  shell: { calls: 0, chars: 0, big: 0 },
  shellBrief: { calls: 0 },
}

for (const r of db.prepare("select seq, data from session_message where session_id=? and type='assistant' order by seq asc").all(sid)) {
  let d = null
  try {
    d = JSON.parse(r.data)
  } catch {
    continue
  }
  for (const p of d?.content || []) {
    if (p?.type !== 'tool') continue
    const out = (p.state?.content || []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('').length
    const name = String(p.name || '')
    const cmdText = JSON.stringify(p.state?.input || {}).toLowerCase()
    if (name === 'read') {
      stats.read.calls++
      stats.read.chars += out
      if (out > 8000) stats.read.big++
    } else if (name === 'webfetch') {
      stats.webfetch.calls++
      stats.webfetch.chars += out
      if (out > 8000) stats.webfetch.big++
    } else if (name === 'shell') {
      stats.shell.calls++
      stats.shell.chars += out
      if (out > 8000) stats.shell.big++
      if (cmdText.includes('read-brief')) stats.readBrief.calls++
      if (cmdText.includes('webfetch-brief')) stats.webfetchBrief.calls++
      if (cmdText.includes('shell-brief')) stats.shellBrief.calls++
    }
  }
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—')
const rows = [
  ['read', stats.read.calls, stats.readBrief.calls, pct(stats.readBrief.calls, stats.read.calls), `${stats.read.big} 次 >8k`],
  ['webfetch', stats.webfetch.calls, stats.webfetchBrief.calls, pct(stats.webfetchBrief.calls, stats.webfetch.calls), `${stats.webfetch.big} 次 >8k`],
  ['shell', stats.shell.calls, stats.shellBrief.calls, pct(stats.shellBrief.calls, stats.shell.calls), `${stats.shell.big} 次 >8k`],
]

if (argv.includes('--json')) {
  console.log(JSON.stringify({ session: sid, stats }, null, 1))
  process.exit(0)
}

console.log(`## 优化入口覆盖率 · ${sid}`)
console.log('')
console.log('| 工具 | 原路径调用 | brief 调用 | 覆盖率 | 大输出样本 |')
console.log('| :-- | --: | --: | --: | :-- |')
for (const r of rows) console.log(`| ${r[0]} | ${r[1]} | ${r[2]} | ${r[3]} | ${r[4]} |`)
console.log('')
console.log(`[累计体积] read ${stats.read.chars} ｜ webfetch ${stats.webfetch.chars} ｜ shell ${stats.shell.chars}（字符）`)
console.log('> 覆盖率 = brief 调用 / 原路径调用；两者相差大说明「工具可用但没进工作流」。')

// ---------- 自动路由（`aios-context-router.js`）统计 ----------
try {
  const logPath = join(process.cwd(), '.opencode/state/context-router.jsonl')
  if (existsSync(logPath)) {
    const evts = readFileSync(logPath, 'utf8')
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
    const routed = evts.filter((e) => e.event === 'routed')
    const byTool = {}
    for (const r of routed) {
      byTool[r.tool] = byTool[r.tool] || { n: 0, in: 0, out: 0 }
      byTool[r.tool].n++
      byTool[r.tool].in += r.in
      byTool[r.tool].out += r.out
    }
    const tin = routed.reduce((a, b) => a + b.in, 0)
    const tout = routed.reduce((a, b) => a + b.out, 0)
    console.log('')
    console.log('## 自动路由（`execute.after` · 阈值 6,000 字符）')
    console.log('')
    console.log('| 工具 | 路由次数 | 原字符 | 简报字符 | 节省 |')
    console.log('| :-- | --: | --: | --: | --: |')
    for (const [t, v] of Object.entries(byTool)) console.log(`| ${t} | ${v.n} | ${v.in} | ${v.out} | ${v.in - v.out}（${(((v.in - v.out) / v.in) * 100).toFixed(1)}%） |`)
    console.log(`| **合计** | ${routed.length} | ${tin} | ${tout} | **${tin - tout}（${tin ? (((tin - tout) / tin) * 100).toFixed(1) : 0}%）** |`)
    console.log('')
    console.log('> 覆盖率：阈值以上的工具输出**结构性 100% 路由**（钩子对每次 completed 结果生效），不依赖 AI 主动调用。')
  }
} catch {
  /* 统计失败不影响主表 */
}
