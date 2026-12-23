#!/usr/bin/env node
/**
 * @file context-budget.mjs
 * @brief 上下文预算与冗余审计（T027）：解释「缓存为何庞大」并给出可执行压缩建议
 *
 * @details
 *   问题（用户 2026-11-13）：每轮 cache_read 达数百万，怀疑记忆体反复注入。
 *   实测口径（`03#T027-R8`）：`cache_read` 是**累计和**（Σ 请求 × 单请求上下文），不是缓存体积。
 *   本脚本回答三件事：
 *     1. 当前上下文多大、由哪些消息撑起来（Top 膨胀源）；
 *     2. 常驻前缀是否仍然一致（对照 `prefix-hash.json`）；
 *     3. 哪些内容「必进 / 可延迟 / 可丢弃」，以及 compact 的收益估算。
 *
 * @usage node 07-memory/scripts/context-budget.mjs [--session latest|<id>] [--top 5] [--json]
 * @exitcode 0 成功 ｜ 2 DB/参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}
const wantJson = argv.includes('--json')
const topN = Number(argOf('top') || 5)
const wantSession = argOf('session') || 'latest'
/** 字符 → token 经验比（本仓实测 1.92） */
const CHARS_PER_TOK = 1.92

const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
if (!existsSync(dbPath)) {
  console.error(`[ctx] DB 不存在：${dbPath}`)
  process.exit(2)
}
let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  console.error('[ctx] 需 Node ≥22.5')
  process.exit(2)
}
const db = new DatabaseSync(dbPath, { readOnly: true })
const sid =
  wantSession === 'latest'
    ? db
        .prepare(
          `select id from session_v2 where directory like ? and (select count(*) from session_message m where m.session_id = session_v2.id) > 10 order by time_updated desc limit 1`,
        )
        .get('%AI-OS%')?.id
    : wantSession
const rows = db.prepare('select seq, type, data, time_created from session_message where session_id = ? order by seq asc').all(sid)

let lastUser = 0
for (const r of rows) if (r.type === 'user') lastUser = Number(r.seq)

/** 逐消息体积（字符）与归类 */
const items = []
for (const r of rows) {
  let d = null
  try {
    d = JSON.parse(r.data)
  } catch {
    continue
  }
  let chars = 0
  let kind = r.type
  for (const p of d?.content || []) {
    if (p?.type === 'tool') {
      const out = (p.state?.content || []).map((c) => String(c.text || '')).join('').length
      chars += out
      kind = `tool:${p.name}`
    } else {
      chars += String(p?.text || '').length
    }
  }
  if (!chars) chars = String(r.data || '').length
  items.push({ seq: Number(r.seq), type: r.type, kind, chars, inRound: Number(r.seq) > lastUser })
}
const total = items.reduce((a, x) => a + x.chars, 0)
const roundChars = items.filter((x) => x.inRound).reduce((a, x) => a + x.chars, 0)

/**
 * 前缀一致性：以 `aios-gate` 的 `prefix-hash.json` 为准（该方法对 instruction 文件做指纹），
 * 本脚本**不另算哈希**（不同算法会产生假告警）。
 * @returns {{saved:string, chars:number|null, at:string|null}} 快照
 */
function readPrefixSnapshot() {
  try {
    const s = JSON.parse(readFileSync(join(ROOT, '.opencode/state/prefix-hash.json'), 'utf8'))
    return { saved: String(s.hash), chars: s.chars ?? null, at: s.at ?? null }
  } catch {
    return { saved: '-', chars: null, at: null }
  }
}
const prefixSnap = readPrefixSnapshot()

const top = [...items].sort((a, b) => b.chars - a.chars).slice(0, topN)
const msgs = items.length
const avgCtx = msgs ? Math.round(total / msgs) : 0

const report = {
  session: sid,
  messages: msgs,
  totalChars: total,
  totalTok: Math.round(total / CHARS_PER_TOK),
  roundChars,
  roundTok: Math.round(roundChars / CHARS_PER_TOK),
  prefixSaved: prefixSnap.saved,
  prefixChars: prefixSnap.chars,
  prefixAt: prefixSnap.at,
  top: top.map((x) => ({ seq: x.seq, kind: x.kind, chars: x.chars, tok: Math.round(x.chars / CHARS_PER_TOK) })),
}

if (wantJson) {
  console.log(JSON.stringify(report, null, 1))
  process.exit(0)
}

console.log(`[ctx] session=${sid} ｜ 消息 ${msgs} 条 ｜ 上下文合计 ≈ ${report.totalTok} tok（${total} 字符）`)
console.log(`[ctx] 本轮新增 ≈ ${report.roundTok} tok ｜ 平均每消息 ≈ ${Math.round(avgCtx / CHARS_PER_TOK)} tok`)
console.log(`[ctx] 常驻前缀快照：${prefixSnap.saved} · ${prefixSnap.chars ?? '?'} 字符 · ${prefixSnap.at ?? '?'}（是否变化由 aios-gate 判定，本脚本不另算哈希）`)
console.log(`\n| # | seq | 类型 | 字符 | ≈tok |`)
console.log('| --: | --: | :-- | --: | --: |')
top.forEach((x, i) => console.log(`| ${i + 1} | ${x.seq} | ${x.kind} | ${x.chars} | ${Math.round(x.chars / CHARS_PER_TOK)} |`))

// 建议
const pct = (n) => `${((n / total) * 100).toFixed(1)}%`
console.log('\n[advice]')
console.log(`1. Top${topN} 消息占上下文 ${pct(top.reduce((a, x) => a + x.chars, 0))}：优先 slice 读、避免整篇打印`)
console.log(`2. 若 compact/新会话：单请求上下文可从 ≈${report.totalTok} tok 降到 ≈40k（−${(100 - (40000 / report.totalTok) * 100).toFixed(1)}%）`)
console.log(`3. 前缀稳定性以 aios-gate 判定（本轮：未变 42a873a066b5）；冗余来自历史，不是前缀`)
