#!/usr/bin/env node
/**
 * @file aios-preflight.mjs
 * @brief 每轮开场自检（把 guard / 规则 / 漂移检查焊进开工流程）
 *
 * @details
 *   背景：宿主无工具钩子，`aios-guard` 若不触发就是摆设。本脚本把「开场必做检查」
 *   收敛成一条命令（AI 每轮进场先跑）：
 *     1) 编码体检：07-memory + 项目 memory + 02/03（U+FFFD / BOM）
 *     2) 硬规则摘要：解析 07-memory/standing.md 的 active 规则
 *     3) 台账一致性：working.md 的 MEM-* 是否都在 registry.md 里
 *   可选：`--with-consolidate` 追加跑一次蒸馏引擎摘要。
 *
 *   退出码：0 通过 ｜ 1 有问题（编码/一致性）｜ 2 路径缺失
 *
 * @author AI（opencode）
 * @version 0.2
 * @date 2026-11-06
 * 修改日志：
 *   2026-11-06 v0.1 首版（摘要展示）
 *   2026-11-06 v0.2 内置编码扫描 + 退出码 + 可选蒸馏
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY, PROFILE } from './lib/profile.mjs'

/** scripts/ 目录 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根 */
const ROOT = resolve(HERE, '..', '..', '..')
/** 默认项目 */
const PROJECT = process.env.AIOS_PROJECT || PROFILE.dir
/** 项目记忆目录（单一根：system/memory/store/） */
const MEM = MEMORY.store
/** 待体检路径（FinSight 既有台账） */
const SCAN_TARGETS = [
  join(ROOT, 'system', 'memory'),
  MEM,
  join(ROOT, 'data', 'evidence', '03-fin-evidence.md'),
  join(ROOT, 'analysts', 'governance', 'project-authority.md'),
]
/** 扫描扩展名 */
const SCAN_EXT = /\.(md|mjs|js|ts|json|ya?ml|txt)$/i

/**
 * @brief 读文本（BOM 安全；缺失返回空串）
 * @param {string} path 路径
 * @return {string} 内容
 */
function readText(path) {
  if (!existsSync(path)) return ''
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
}

/**
 * @brief 递归收集文件
 * @param {string} target 文件或目录
 * @param {string[]} out 结果
 * @return {string[]} 文件
 */
function collect(target, out = []) {
  if (!existsSync(target)) return out
  const st = statSync(target)
  if (st.isDirectory()) {
    if (/node_modules|\.git/.test(target)) return out
    for (const name of readdirSync(target)) collect(join(target, name), out)
  } else if (SCAN_EXT.test(target) && st.size <= 2 * 1024 * 1024) {
    out.push(target)
  }
  return out
}

/**
 * @brief 编码体检
 * @return {{ bad: string[], bom: string[], files: number }} 结果
 */
function scanEncoding() {
  const bad = []
  const bom = []
  let files = 0
  for (const t of SCAN_TARGETS) {
    for (const file of collect(t)) {
      files += 1
      const text = readFileSync(file, 'utf8')
      if (text.includes('\uFFFD')) bad.push(file)
      else if (text.charCodeAt(0) === 0xfeff) bom.push(file)
    }
  }
  return { bad, bom, files }
}

/**
 * @brief 解析 standing.md 规则
 * @return {{ total: number, active: number, ids: string[] }} 统计
 */
function standingSummary() {
  const text = readText(join(ROOT, 'system', 'aios', 'rules', 'standing.md'))
  const rows = text.split(/\r?\n/).filter((l) => /^\|\s*S-\d+/.test(l))
  const active = rows.filter((l) => /\|\s*active\s*\|?/.test(l))
  return { total: rows.length, active: active.length, ids: rows.map((l) => l.split('|')[1].trim()) }
}

/**
 * @brief 台账一致性
 * @return {{ missing: string[], working: string[] }} 结果
 */
function ledgerConsistency() {
  const working = readText(join(MEM, 'working.md'))
    .split(/\r?\n/)
    .filter((l) => /^-\s+MEM-/.test(l.trim()))
    .map((l) => l.replace(/^-\s+/, '').split(/\s+/)[0])
  const registry = readText(join(MEM, 'registry.md'))
  const missing = working.filter((id) => !registry.includes(id))
  return { missing, working }
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  const scripts = join(ROOT, 'system', 'memory', 'scripts')
  const rules = standingSummary()
  const cons = ledgerConsistency()
  const enc = scanEncoding()

  console.log('## 🛫 开场自检')
  console.log(`- 硬规则：${rules.active}/${rules.total} active（${rules.ids.join(' ')}）`)
  console.log(`- 台账一致性：working=${cons.working.length} ｜ 未入 registry=${cons.missing.length}${cons.missing.length ? ' → ' + cons.missing.join(',') : ''}`)
  console.log(`- 编码体检：扫 ${enc.files} 文件 ｜ 乱码=${enc.bad.length} ｜ BOM=${enc.bom.length}`)
  for (const f of enc.bad) console.log(`  ❌ 乱码：${f}`)
  for (const f of enc.bom) console.log(`  ⚠️ BOM：${f}`)

  if (process.argv.includes('--with-consolidate') && existsSync(join(scripts, 'memory-consolidate.mjs'))) {
    const out = spawnSync(process.execPath, [join(scripts, 'memory-consolidate.mjs')], { encoding: 'utf8', timeout: 60000 })
    const lines = String(out.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('- ') || l.startsWith('###')).slice(0, 6)
    console.log('\n## 🧪 蒸馏摘要')
    for (const l of lines) console.log(l)
  }

  const failed = enc.bad.length > 0 || cons.missing.length > 0
  console.log(`\n[preflight] ${failed ? 'FAIL' : 'PASS'}`)
  process.exit(failed ? 1 : 0)
}

main()
