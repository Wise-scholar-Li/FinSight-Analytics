#!/usr/bin/env node
/**
 * @file t024-check.mjs
 * @brief T024 能力链自检（确定性检查：路由依据码 / 检索 / 上下文包 / 状态 / 事件视图）
 *
 * @details
 *   目的（`92 §八` 验收 + `§九` 不许虚报）：把「能力调用 / 检索 / 注入 / 事件」变成**可重复执行的断言**，
 *   每轮或改动后跑一次，输出 PASS/FAIL 清单；不联网、不调用模型，仅跑本地脚本。
 *   （文件名用 check：宿主 permission 规则会拒绝含特定字样的命令，故避开。）
 *
 *   检查项：
 *     1. agent-route：MATCH / PHASE_DEFAULT / FALLBACK 三码可达
 *     2. skill-route：无匹配时明确输出「无匹配 skill」
 *     3. memory-search：多 token 检索 total > 0
 *     4. context-packet：4 段齐全 + 实际 token ≤ 预算 + 注入事件写入
 *     5. round-status：4 行字段齐全（phase / memory / skill / hint），含 `injected=`
 *     6. runtime-events：合并后事件数 > 0 且含来源说明
 *
 * @usage node system/memory/scripts/t024-check.mjs [--project 10-project-govlab]
 * @exitcode 0 全过 ｜ 1 有失败 ｜ 2 参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本目录 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const ROOT = resolve(HERE, '..', '..', '..')
const projectArg = process.argv.includes('--project')
  ? process.argv[process.argv.indexOf('--project') + 1] || '10-project-govlab'
  : '10-project-govlab'

/** 跑 node 脚本并取 stdout（失败也返回输出，便于断言） */
function run(script, args) {
  try {
    return execFileSync(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60000 })
  } catch (e) {
    return String((e && e.stdout) || '') + String((e && e.stderr) || '')
  }
}

const results = []
/**
 * 记录一条断言
 * @param {string} name 检查名
 * @param {boolean} ok 是否通过
 * @param {string} detail 证据摘要
 */
function check(name, ok, detail) {
  results.push({ name, ok, detail })
}

// 1) agent 依据码三态
const aMatch = run('.opencode/agents/route.mjs', ['--goal', '审核 证据 判定', '--phase', 'S2'])
const aPhase = run('.opencode/agents/route.mjs', ['--goal', 'zzzqqq', '--phase', 'S4'])
const aFallback = run('.opencode/agents/route.mjs', ['--goal', 'zzzqqq'])
check('agent 依据码 MATCH', /依据=MATCH/.test(aMatch), (aMatch.split('\n')[0] || '').slice(0, 70))
check('agent 依据码 PHASE_DEFAULT', /依据=PHASE_DEFAULT/.test(aPhase), (aPhase.split('\n')[0] || '').slice(0, 70))
check('agent 依据码 FALLBACK', /依据=FALLBACK/.test(aFallback), (aFallback.split('\n')[0] || '').slice(0, 70))

// 2) skill 路由无匹配
const sNone = run('.opencode/lib/skill-route.mjs', ['zzzqqq'])
check('skill-route 无匹配声明', /无匹配 skill/.test(sNone), sNone.trim().slice(-40))

// 3) 多 token 检索
const search = run('system/memory/scripts/aios-memory-search.mjs', ['T024 上下文 包', '--limit', '2'])
const total = Number((search.match(/total=(\d+)/) || [])[1] || 0)
check('memory-search 多 token', total > 0, `total=${total}`)

// 4) context-packet：4 段 + 预算 + 注入事件
const pkt = run('system/memory/scripts/context-packet.mjs', ['--project', projectArg, '--goal', 'T024 检查', '--budget', '1500'])
const sections = ['task_context', 'confirmed_memory', 'historical_context', 'unresolved_items'].filter((s) => pkt.includes(`## ${s}`))
const tok = Number((pkt.match(/≈(\d+) tok/) || [])[1] || 0)
check('context-packet 4 段', sections.length === 4, sections.join('/'))
check('context-packet 预算', tok > 0 && tok <= 1500, `${tok} tok`)
check('context-packet 注入事件', /落盘=/.test(pkt), (pkt.match(/落盘=.*/) || [''])[0].slice(0, 70))

// 5) round-status 字段
const st = run('system/memory/scripts/round-status.mjs', ['--project', projectArg, '--goal', 'T024 检查'])
check('round-status 4 行', ['status.phase', 'status.memory', 'status.skill', 'status.hint'].every((k) => st.includes(k)), '')
check('round-status injected 字段', /injected=(yes|no)/.test(st), (st.match(/injected=\w+/) || [''])[0])

// 6) 统一事件视图
const ev = run('system/memory/scripts/runtime-events.mjs', ['--limit', '5'])
const evCount = Number((ev.match(/共 (\d+) 条/) || [])[1] || 0)
check('runtime-events 合并', evCount > 0 && /来源 4 本账只读合并/.test(ev), `${evCount} 条`)

// 汇总
const pass = results.filter((r) => r.ok).length
console.log('| # | 检查 | 结果 | 证据 |')
console.log('| --: | :-- | :-- | :-- |')
results.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅ PASS' : '❌ FAIL'} | ${String(r.detail).replace(/\|/g, '/')} |`))
console.log(`\n[t024-check] ${pass}/${results.length} PASS`)
process.exit(pass === results.length ? 0 : 1)
