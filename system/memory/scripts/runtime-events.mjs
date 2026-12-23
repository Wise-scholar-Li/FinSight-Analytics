#!/usr/bin/env node
/**
 * @file runtime-events.mjs
 * @brief 统一运行时事件视图（T024-D）：把 4 本账合成**一条时间线**（只读，不新建账本）
 *
 * @details
 *   来源（均为既有文件，只读）：
 *     - `.opencode/state/agent-calls.jsonl`      agent 路由选择（含 basis）
 *     - `.opencode/state/skill-router.jsonl`     skill 建议 / 调用（event=call）
 *     - `.opencode/state/injection-events.jsonl` 上下文包注入
 *     - `system/memory/store/review-runs.jsonl`   审核记录（verdict / 费用）
 *   输出：按时间倒序的 N 行 `时间 ｜ 类型 ｜ 摘要`，用于「从产物反查执行事件」（92 §D）。
 *
 * @usage node 07-memory/scripts/runtime-events.mjs [--project 10-project-govlab] [--limit 12]
 * @exitcode 0 成功 ｜ 2 参数/路径错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'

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
const projectDir = resolve(ROOT, argOf(argv, 'project') || '10-project-govlab')
const limit = Number(argOf(argv, 'limit') || 12)

/** 读 JSONL（坏行跳过） */
function readJsonl(p) {
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

const events = []

// 1) agent 选择
for (const r of readJsonl(join(ROOT, '.opencode/state/agent-calls.jsonl'))) {
  events.push({ at: r.ts, type: 'agent', text: `${r.agent}（${r.basis || '?'} · ${r.score} 分）` })
}

// 2) skill 建议 / 调用（只收 call，避免建议噪声）
for (const r of readJsonl(join(ROOT, '.opencode/state/skill-router.jsonl'))) {
  if (r.event !== 'call') continue
  events.push({ at: r.at, type: 'skill', text: `${r.skill}（${r.result || '?'} · ${r.basis || '?'}）` })
}

// 3) 上下文包注入
for (const r of readJsonl(join(ROOT, '.opencode/state/injection-events.jsonl'))) {
  events.push({ at: r.at, type: 'inject', text: `${r.tok} tok${r.truncated ? '(截断)' : ''} · ${(r.packet || '').split(/[\\/]/).pop()}` })
}

// 4) 审核记录（单一根：system/memory/store/review-runs.jsonl）
for (const r of readJsonl(join(MEMORY.store, 'review-runs.jsonl'))) {
  events.push({ at: r.at, type: 'review', text: `${r.task || '?'} ${r.verdict || '?'} · ¥${Number(r.cny || 0).toFixed(4)}` })
}

events.sort((a, b) => String(b.at).localeCompare(String(a.at)))
for (const e of events.slice(0, limit)) {
  console.log(`${String(e.at).slice(0, 19).replace('T', ' ')} ｜ ${e.type.padEnd(6)} ｜ ${e.text}`)
}
console.log(`[runtime-events] 共 ${events.length} 条（显示 ${Math.min(limit, events.length)}）｜ 来源 4 本账只读合并`)
