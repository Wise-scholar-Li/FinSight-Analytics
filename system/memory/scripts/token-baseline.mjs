#!/usr/bin/env node
/**
 * @file token-baseline.mjs
 * @brief 从插件真实日志提取上下文/Token 基线（供 A/B 对照；不推算不可得指标）
 * @details
 *   数据源（只读）：
 *     .opencode/state/context-budget.jsonl   每次请求的 system/messages/tools 字符分解
 *     .opencode/state/context-router.jsonl   路由/裁剪事件（threshold/budget/registered）
 *   口径：
 *     字符为插件实测；token 仅在提供 --chars-per-token 时按比例**估算**并显式标注 est。
 *   用法：
 *     node 07-memory/scripts/token-baseline.mjs [--since ISO] [--session ses_x] [--json] [--chars-per-token 3.5]
 * @return {number} 0=有样本；2=无样本
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const STATE = join(ROOT, '.opencode', 'state')
const argv = process.argv.slice(2)
const arg = (k) => {
  const i = argv.indexOf(k)
  return i >= 0 ? argv[i + 1] : undefined
}
const SINCE = arg('--since') ? new Date(arg('--since')).getTime() : 0
const SESSION = arg('--session')
const CPT = Number(arg('--chars-per-token') || 0)

const readJsonl = (p) => {
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

const budget = readJsonl(join(STATE, 'context-budget.jsonl')).filter((r) => {
  if (SESSION && r.session_id !== SESSION) return false
  return !SINCE || new Date(r.at).getTime() >= SINCE
})
const router = readJsonl(join(STATE, 'context-router.jsonl')).filter((r) => {
  if (SESSION && r.session_id && r.session_id !== SESSION) return false
  return !SINCE || new Date(r.at).getTime() >= SINCE
})

if (!budget.length) {
  console.log(JSON.stringify({ ok: false, reason: '无 context-budget 样本', state: STATE }))
  process.exit(2)
}

const nums = (arr) => arr.slice().sort((a, b) => a - b)
const stat = (arr) => {
  if (!arr.length) return null
  const s = nums(arr)
  const sum = s.reduce((a, b) => a + b, 0)
  return { n: s.length, min: s[0], p50: s[Math.floor(s.length / 2)], max: s[s.length - 1], avg: Math.round(sum / s.length) }
}
const partAgg = {}
for (const r of budget) {
  for (const p of r.system_parts || []) {
    const k = p.key || 'unknown'
    partAgg[k] = partAgg[k] || []
    partAgg[k].push(p.chars || 0)
  }
}
const parts = Object.entries(partAgg)
  .map(([key, arr]) => ({ key, ...stat(arr) }))
  .sort((a, b) => b.avg - a.avg)

const report = {
  ok: true,
  root: ROOT,
  window: { since: SINCE ? new Date(SINCE).toISOString() : null, session: SESSION || null, samples: budget.length, sessions: new Set(budget.map((r) => r.session_id)).size },
  system_chars: stat(budget.map((r) => r.system_chars || 0)),
  tools_chars: stat(budget.map((r) => r.tools_chars || 0)),
  tool_output_chars: stat(budget.map((r) => r.tool_output_chars || 0)),
  total_chars: stat(budget.map((r) => r.total_chars || 0)),
  messages: stat(budget.map((r) => r.messages || 0)),
  system_parts_top: parts.slice(0, 6),
  router_events: {
    total: router.length,
    registered: router.filter((r) => r.event === 'registered').length,
    probe: router.filter((r) => r.event === 'probe-registered').length,
    thresholds: [...new Set(router.filter((r) => r.threshold != null).map((r) => `${r.hook}:${r.threshold}/${r.budget}`))]
  },
  est_tokens: CPT ? { chars_per_token: CPT, system: Math.round((stat(budget.map((r) => r.system_chars || 0))?.p50 || 0) / CPT), total: Math.round((stat(budget.map((r) => r.total_chars || 0))?.p50 || 0) / CPT), note: 'est：按固定比例估算，非供应商实数' } : null,
  data_source: 'plugin logs（实测字符；token 未提供则不估算）'
}

if (argv.includes('--sessions')) {
  const byS = {}
  for (const r of budget) {
    const k = r.session_id || '?'
    byS[k] = byS[k] || { session_id: k, samples: 0, first: r.at, last: r.at, system_max: 0, total_max: 0, tools_max: 0 }
    const s = byS[k]
    s.samples++
    if (r.at < s.first) s.first = r.at
    if (r.at > s.last) s.last = r.at
    s.system_max = Math.max(s.system_max, r.system_chars || 0)
    s.total_max = Math.max(s.total_max, r.total_chars || 0)
    s.tools_max = Math.max(s.tools_max, r.tools_chars || 0)
  }
  console.log(JSON.stringify({ root: ROOT, sessions: Object.values(byS).sort((a, b) => (a.last < b.last ? 1 : -1)) }, null, 1))
  process.exit(0)
}

if (argv.includes('--json')) console.log(JSON.stringify(report, null, 1))
else {
  console.log(`## Token/Context 基线（${report.window.samples} 样本 · ${report.window.sessions} 会话）`)
  console.log(`- system_chars p50=${report.system_chars.p50} (min ${report.system_chars.min} / max ${report.system_chars.max})`)
  console.log(`- tools_chars  p50=${report.tools_chars?.p50 ?? 0} ｜ tool_output p50=${report.tool_output_chars?.p50 ?? 0}`)
  console.log(`- total_chars  p50=${report.total_chars.p50} ｜ messages p50=${report.messages.p50}`)
  console.log('- system_parts 前 6：')
  for (const p of report.system_parts_top) console.log(`  · ${p.key}  avg=${p.avg}  max=${p.max}`)
  console.log(`- router：events=${report.router_events.total} ｜ register=${report.router_events.registered} ｜ 阈值 ${report.router_events.thresholds.join(', ') || '无'}`)
  if (report.est_tokens) console.log(`- est tokens（/${CPT} 字符每 token）：system≈${report.est_tokens.system} ｜ total≈${report.est_tokens.total}`)
}
process.exit(0)
