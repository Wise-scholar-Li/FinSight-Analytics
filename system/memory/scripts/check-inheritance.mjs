#!/usr/bin/env node
/**
 * @file check-inheritance.mjs
 * @brief 校验 .aios/capabilities.lock.json 与项目内实际副本是否一致（区分「意外漂移」与「项目化本地改动」）
 * @details
 *   - exists：锁定组件是否存在于项目内
 *   - drift ：sha256 与 lock 不一致，且未在 local_changes 中登记 → 判为意外漂移
 *   - local：sha256 不一致但已登记 local_changes → 视为有意适配
 * @usage node 07-memory/scripts/check-inheritance.mjs [--json]
 * @return {number} 0=全部可解释；1=存在缺失或意外漂移
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const LOCK = join(ROOT, 'system', 'aios', 'capabilities.lock.json')
/** 组件 id → 项目内路径（与 lock 的 source 对应） */
const PATH = {
  'aios-global-agents': 'system/aios/rules/aios-global-agents.md',
  pipeline: 'system/aios/rules/pipeline.md',
  'task-grading': 'system/aios/rules/task-grading.md',
  'output-policy': 'system/aios/rules/output-policy.md',
  standing: 'system/aios/rules/standing.md',
  'aios-context-budget': 'system/opencode/plugins/aios-context-budget.js',
  'aios-context-router': 'system/opencode/plugins/aios-context-router.js'
}

const lock = JSON.parse(readFileSync(LOCK, 'utf8'))
const rows = lock.capabilities.map((c) => {
  const rel = PATH[c.id]
  const abs = rel ? join(ROOT, rel) : null
  const exists = !!(abs && existsSync(abs))
  const hash = exists ? createHash('sha256').update(readFileSync(abs)).digest('hex') : null
  const changed = exists && hash !== c.sha256
  const declared = changed && Array.isArray(c.local_changes) && c.local_changes.length > 0
  return { id: c.id, kind: c.kind, exists, changed, status: !exists ? 'missing' : !changed ? 'ok' : declared ? 'local' : 'drift', path: rel }
})
const bad = rows.filter((r) => r.status === 'missing' || r.status === 'drift')
const summary = { checked: rows.length, ok: rows.filter((r) => r.status === 'ok').length, local: rows.filter((r) => r.status === 'local').length, missing: rows.filter((r) => r.status === 'missing').length, drift: rows.filter((r) => r.status === 'drift').length, non_active_copies: (lock.non_active_copies || []).map((x) => x.path) }
if (process.argv.includes('--json')) console.log(JSON.stringify({ summary, rows }, null, 1))
else {
  for (const r of rows) console.log(`${r.status === 'ok' ? 'PASS' : r.status === 'local' ? 'LOCAL' : 'FAIL'} ${r.id} ｜ ${r.path || '(无路径)'}`)
  console.log(`[check-inheritance] ${bad.length === 0 ? 'PASS' : 'FAIL'} ｜ 检查 ${summary.checked} ｜ ok ${summary.ok} ｜ local ${summary.local} ｜ missing ${summary.missing} ｜ drift ${summary.drift}`)
}
process.exit(bad.length === 0 ? 0 : 1)
