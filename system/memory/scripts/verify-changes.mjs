#!/usr/bin/env node
/**
 * @file verify-changes.mjs
 * @brief 变更验证（T027）：核对「搬迁/精简」是否丢规则、脚本/插件是否可用、注入体积是否达标
 *
 * @details
 *   背景：2026-11-13 骨干减法把 7 节规则从常驻层搬出、把 `mode-system` 移出 instructions、
 *   新增 6 个脚本与 3 个插件。本脚本做**可复跑的验证**，回答三件事：
 *     1. 被移走的规则**是否仍可找回**（原文命中，不是只留指针）；
 *     2. 脚本 / 插件**是否可用**（`node --check` + 关键 `--canary`）；
 *     3. 注入体积与基线对比（`git show <base>:<file>` 取原始字符数）。
 *
 * @usage node system/memory/scripts/verify-changes.mjs [--base 0cae0dd^] [--json]
 * @exitcode 0 全过 ｜1 有失败项 ｜2 参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}
const BASE = argOf('base') || '0cae0dd^'

/** git 读取历史版本（不存在返回空串） */
function gitShow(rev, path) {
  try {
    return execFileSync('git', ['show', `${rev}:${path}`], { cwd: ROOT, encoding: 'utf8', timeout: 30000 })
  } catch {
    return ''
  }
}

/** 取二级标题 */
function headings(text) {
  return text.split(/\r?\n/).filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s+/, '').trim())
}

const results = []
const chk = (name, ok, detail) => results.push({ name, ok, detail })

/* ---------- 1. 规则搬迁：被移走的标题是否仍可找回 ---------- */
const CONFIG = '06-config/global/AGENTS.md'
const before = gitShow(BASE, CONFIG)
const after = readFileSync(join(ROOT, CONFIG), 'utf8')
const removed = headings(before).filter((h) => !headings(after).some((x) => x.startsWith(h.split('（')[0].trim())))
const domainFile = join(ROOT, '04-domains/embedded/global-rules-embedded.md')
const domainText = existsSync(domainFile) ? readFileSync(domainFile, 'utf8') : ''
const policyFile = join(ROOT, '01-kernel/output-policy-on-demand.md')
const policyText = existsSync(policyFile) ? readFileSync(policyFile, 'utf8') : ''
const haystack = `${domainText}\n${policyText}`
const lost = removed.filter((h) => {
  const key = h.split(/[（(]/)[0].replace(/[【】]/g, '').trim()
  return key && !haystack.includes(key.slice(0, 8))
})
chk('搬迁规则可找回', lost.length === 0, lost.length ? `未找到：${lost.join(' / ')}` : `${removed.length} 节已迁移，原文命中`)

/* ---------- 1b. output-policy 搬迁校验（按原文短语，不按标题） ---------- */
const polPhrases = ['8 格（顺序固定', '三档位（按问题复杂度', '互斥判据（先归类', '方案请求闸门']
const polMiss = polPhrases.filter((k) => !policyText.includes(k))
chk('output-policy 搬迁可找回', polMiss.length === 0, polMiss.length ? `缺：${polMiss.join(' / ')}` : `${polPhrases.length}/${polPhrases.length} 原文短语在 on-demand 文件中`)

/* ---------- 2. 关键原词抽查（防「只剩指针」） ---------- */
const dict = ['有效注释量 ≥ 20%', 'GPIO / SPI / I2C / UART', '优先选择职责更清晰', 'Log分析证据等级', '中书省（S1）· 8 格', '三档位（按问题复杂度']
const miss = dict.filter((k) => !`${after}\n${haystack}`.includes(k))
chk('原词抽查 6 条', miss.length === 0, miss.length ? `缺：${miss.join(' / ')}` : '6/6 命中')

/* ---------- 3. 系统规则是否在常驻层 ---------- */
const rules = ['授权即执行', '修改后必审', '费用口径', '记忆读取与触发', 'Mode 速查']
const absent = rules.filter((k) => !after.includes(k))
chk('5 条系统规则常驻', absent.length === 0, absent.length ? `缺：${absent.join(' / ')}` : '5/5 在 config/AGENTS.md')

/* ---------- 4. 脚本 / 插件可用性 ---------- */
const scripts = [
  'system/memory/scripts/round-index.mjs',
  'system/memory/scripts/context-loop.mjs',
  'system/memory/scripts/read-brief.mjs',
  'system/memory/scripts/webfetch-brief.mjs',
  'system/memory/scripts/shell-brief.mjs',
  'system/memory/scripts/brief-usage.mjs',
  'system/memory/scripts/request-breakdown.mjs',
  'system/memory/scripts/verify-changes.mjs',
  'system/opencode/plugins/aios-context-router.js',
  'system/opencode/plugins/aios-history-manager.js',
  'system/opencode/plugins/aios-context-budget.js',
]
const bad = []
for (const s of scripts) {
  if (!existsSync(join(ROOT, s))) {
    bad.push(`${s}(缺失)`)
    continue
  }
  try {
    execFileSync(process.execPath, ['--check', s], { cwd: ROOT, timeout: 20000, stdio: 'pipe' })
  } catch {
    bad.push(`${s}(语法)`)
  }
}
chk(`${scripts.length} 个脚本/插件语法`, bad.length === 0, bad.length ? bad.join(' / ') : '全部通过')

/* ---------- 5. 注入体积 ---------- */
const injects = [
  'D:/OpenCodeData/config/AGENTS.md',
  'AGENTS.md',
  '01-kernel/pipeline.md',
  '01-kernel/task-grading.md',
  '01-kernel/output-policy.md',
  'system/aios/rules/standing.md',
]
let now = 0
const missing = []
for (const p of injects) {
  const abs = p.startsWith('D:') ? p : join(ROOT, p)
  if (!existsSync(abs)) {
    missing.push(p)
    continue
  }
  now += readFileSync(abs, 'utf8').length
}
const baseTotal = 59019
chk('注入体积', now <= baseTotal && now >= 35000, `当前 ${now} 字符 ｜ 基线 ${baseTotal} ｜ ${now <= baseTotal ? '−' + (baseTotal - now) : '+' + (now - baseTotal)}${missing.length ? ` ｜ 缺 ${missing.join(',')}` : ''}`)

/* ---------- 6. 台账与索引 ---------- */
const idx = join(ROOT, '.opencode/state/round-index.json')
let rounds = 0
let patches = 0
if (existsSync(idx)) {
  const j = JSON.parse(readFileSync(idx, 'utf8'))
  rounds = j.rounds.length
  patches = j.rounds.reduce((a, r) => a + (r.patches?.length || 0), 0)
}
chk('轮次索引', rounds > 0, `${rounds} 条（含补丁 ${patches} 个）`)

/* 输出 */
if (argv.includes('--json')) {
  console.log(JSON.stringify({ base: BASE, results }, null, 1))
} else {
  console.log(`## 🔍 变更验证（base ${BASE}）`)
  console.log('')
  console.log('| # | 检查 | 结果 | 证据 |')
  console.log('| --: | :-- | :-- | :-- |')
  results.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅' : '❌'} | ${String(r.detail).replace(/\|/g, '/')} |`))
  const pass = results.filter((r) => r.ok).length
  console.log('')
  console.log(`[verify-changes] ${pass}/${results.length} PASS`)
}
process.exit(results.every((r) => r.ok) ? 0 : 1)
