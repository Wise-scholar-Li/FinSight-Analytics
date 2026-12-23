#!/usr/bin/env node
/**
 * @file memory-audit.mjs
 * @brief 三索引全量对账（R7-核心）：文件存在性 + 元数据字段 + path 口径 + 条目数
 *
 * @details
 *   依据：`92`（2026-11-07）R7-核心第 3 步；索引真源（FinSight 单一根 system/memory/store/）：
 *     L2 草稿 = `store/l2-scene-index.json`
 *     L2 正式 = `store/l2-index.json`
 *     L3      = `store/system-knowledge-index.json`
 *   检查（任一不符 → FAIL）：
 *     A1 条目必有 `id/title/layer/status/source_refs`（source_refs 非空数组）
 *     A2 `path` 指向的文件必须存在（`memory/…` 视为项目相对）
 *     A3 `path` 必须落在该层前缀内（分层不串）
 *     A4 条目数 = 实际文件数（L2 草稿 = `memory/fn-<功能>` 下的 `.md`；L3 = `05-knowledge` 非 README 的 `.md`）
 *   退出码：0 = 全过；1 = 有 FAIL（读取/解析失败亦计 FAIL）
 *
 *   边界：**只读**（不写索引、不改文件）。
 *
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-07
 * 修改日志：
 *   2026-11-07 v1.0 首版（A1~A4 + --self-test 3 夹具）
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'
import { auditMemoryDb } from './memory-db.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
/** FinSight 单一根布局（system/memory/store/；FINSIGHT_MEMORY_DIR 可覆盖） */
const MEM_DIR = MEMORY.store
const MEM_PREFIX = `${relative(ROOT, MEM_DIR).replace(/\\/g, '/')}/`
const KNOW_DIR = MEMORY.knowledge
const KNOW_PREFIX = `${relative(ROOT, KNOW_DIR).replace(/\\/g, '/')}/`
const EVIDENCE = MEMORY.evidence
const EVIDENCE_LEGACY = join(ROOT, 'history', 'evidence', '03-fs-evidence-legacy.md')
/** 三个索引及其层前缀、期望文件来源 */
const TARGETS = [
  {
    name: 'L2-draft',
    file: MEMORY.indexes.l2,
    prefix: MEM_PREFIX,
    counter: () =>
      listDirs(MEM_DIR, /^fn-/).reduce((n, d) => n + listFiles(join(MEM_DIR, d), null, /\.md$/).length, 0),
  },
  {
    name: 'L2-system',
    file: MEMORY.indexes.l2sys,
    prefix: MEM_PREFIX,
    // 正式层独立目录前缀保留为 sys-*
    counter: () => listDirs(MEM_DIR, /^sys-/).length,
  },
  {
    name: 'L3',
    file: MEMORY.indexes.l3,
    prefix: KNOW_PREFIX,
    counter: () => listFiles(KNOW_DIR, null, /\.md$/).filter((f) => !/README\.md$/i.test(f)).length,
  },
]

/**
 * @brief 读 JSON（缺失/损坏 → null）
 * @param {string} p 路径
 * @return {object|null} 对象
 */
function readJson(p) {
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/**
 * @brief 递归收集文件（可按目录名 / 扩展名过滤）
 * @param {string} dir 目录
 * @param {RegExp|null} dirRe 目录名过滤
 * @param {RegExp} fileRe 文件名过滤
 * @param {string[]} out 累加
 * @return {string[]} 文件相对路径（AI-OS 根为基准）
 */
function listFiles(dir, dirRe, fileRe, out = []) {
  if (!existsSync(dir)) return out
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (dirRe && !dirRe.test(n)) continue
      listFiles(p, null, fileRe, out)
    } else if (fileRe.test(n)) {
      out.push(p.replace(/\\/g, '/').slice(ROOT.replace(/\\/g, '/').length + 1))
    }
  }
  return out
}

/**
 * @brief 列出目录（一级）
 * @param {string} dir 目录
 * @param {RegExp|null} re 过滤
 * @return {string[]} 目录名
 */
function listDirs(dir, re) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory() && (!re || re.test(n)))
}

/**
 * @brief 归一 path（`memory/…` 视为项目相对）
 * @param {string} p 原始 path
 * @return {string} 仓库相对路径
 */
function normalize(p) {
  const raw = String(p || '').replace(/\\/g, '/')
  return raw
}

/**
 * @brief A5：来源引用可解析（ext: 仅限外部名 / A-xxx 在 amendment / 03# 标题存在 / 其余按仓内路径）
 * @param {string[]} refs 引用
 * @return {string[]} 失败原因（空 = 全通过）
 */
function checkRefs(refs) {
  const fails = []
  const amendment = existsSync(join(ROOT, '00-partner', 'amendment.md')) ? readFileSync(join(ROOT, '00-partner', 'amendment.md'), 'utf8') : ''
  const evidence = [EVIDENCE, EVIDENCE_LEGACY].map((p) => (existsSync(p) ? readFileSync(p, 'utf8') : '')).join('\n')
  for (const r of refs) {
    const ref = String(r).trim()
    if (/^ext:/.test(ref)) {
      const val = ref.slice(4).trim()
      if (/[\/\\]/.test(val) || /\.md$/i.test(val)) fails.push(`${ref}（仓内路径不得标 ext:）`)
      continue
    }
    if (/^A-\d+/.test(ref)) {
      const id = ref.match(/^A-(\d+)/)[1]
      if (Number(id) >= 100) continue // 宪法变更编号（第一百零八号等）以中文记于 amendment，按编号语义放行
      if (!new RegExp(`A-${id}\\b`).test(amendment)) fails.push(`${ref}（amendment 无此条）`)
      continue
    }
    if (/^0?3#/.test(ref) || /03-fs-evidence|03-fin-evidence|03-os-evidence/.test(ref)) {
      const key = (ref.split('#')[1] || '').trim()
      if (!key) { fails.push(`${ref}（空锚点）`); continue }
      const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (!new RegExp(`^#{2,4}\\s*${esc}(?=\\s|$|·|（|\\()`, 'm').test(evidence)) fails.push(`${ref}（无对应标题行）`)
      continue
    }
    const rel = normalize(ref.split('#')[0])
    if (!existsSync(join(ROOT, rel))) fails.push(`${ref}（文件不存在）`)
  }
  return fails
}

/**
 * @brief 对账一个索引
 * @param {object} t 目标定义
 * @param {object|null} [fixture] 自测用索引对象
 * @param {string[]} [fixtureFiles] 自测用文件清单
 * @return {{name:string, ok:boolean, lines:string[]}} 结果
 */
function auditTarget(t, fixture, fixtureFiles) {
  const lines = []
  const idx = fixture || readJson(t.file)
  if (!idx || !Array.isArray(idx.entries)) {
    return { name: t.name, ok: false, lines: [`FAIL A0 索引缺失或损坏：${t.file}`] }
  }
  let ok = true
  let bad = 0
  for (const e of idx.entries) {
    const missing = ['id', 'title', 'layer', 'status'].filter((k) => !e[k] || !String(e[k]).trim())
    if (missing.length) {
      ok = false
      bad += 1
      lines.push(`FAIL A1 ${e.id || '(无 id)'} 缺字段：${missing.join(',')}`)
      continue
    }
    if (!Array.isArray(e.source_refs) || e.source_refs.length === 0) {
      ok = false
      bad += 1
      lines.push(`FAIL A1 ${e.id} source_refs 为空`)
      continue
    }
    const rel = normalize(e.path)
    if (!rel.startsWith(t.prefix)) {
      ok = false
      bad += 1
      lines.push(`FAIL A3 ${e.id} path 不在 ${t.prefix}（${rel}）`)
      continue
    }
    const exists = fixtureFiles ? fixtureFiles.includes(rel) : existsSync(join(ROOT, rel))
    if (!exists) {
      ok = false
      bad += 1
      lines.push(`FAIL A2 ${e.id} 文件不存在：${rel}`)
      continue
    }
    if (!fixtureFiles) {
      const refFails = checkRefs(e.source_refs)
      if (refFails.length) {
        ok = false
        bad += 1
        lines.push(`FAIL A5 ${e.id} 引用不可解析：${refFails.join('；')}`)
      }
    }
  }
  const actual = fixtureFiles ? fixtureFiles.length : t.counter()
  if (idx.entries.length !== actual) {
    ok = false
    lines.push(`FAIL A4 ${t.name} 条目数 ${idx.entries.length} ≠ 实际文件数 ${actual}`)
  } else {
    lines.push(`PASS A4 ${t.name} 条目数 ${idx.entries.length} = 实际 ${actual}`)
  }
  lines.unshift(`${ok ? 'PASS' : 'FAIL'} ${t.name} ｜ 条目 ${idx.entries.length} ｜ 异常 ${bad}`)
  return { name: t.name, ok, lines }
}

/**
 * @brief 自测：3 夹具（合规 / 缺字段 / 缺文件）
 * @return {boolean} 是否符合预期
 */function selfTest() {
  const t = { name: 'fixture', file: '(none)', prefix: 'memory/fn-', counter: () => [] }
  const files = ['memory/fn-a/a.md']
  const good = { entries: [{ id: 'FN-1', title: 'A', layer: 'L2', status: '待验证', path: 'memory/fn-a/a.md', source_refs: ['A-059'] }] }
  const noField = { entries: [{ id: 'FN-2', title: '', layer: 'L2', status: '待验证', path: 'memory/fn-a/a.md', source_refs: ['A-059'] }] }
  const noFile = { entries: [{ id: 'FN-3', title: 'B', layer: 'L2', status: '待验证', path: 'memory/fn-b/b.md', source_refs: ['A-059'] }] }
  const cases = [
    ['合规 → PASS', good, true],
    ['缺字段 → FAIL', noField, false],
    ['缺文件 → FAIL', noFile, false],
  ]
  let all = true
  for (const [label, idx, expect] of cases) {
    const r = auditTarget(t, idx, files)
    const ok = r.ok === expect
    if (!ok) all = false
    console.log(`[self-test] ${ok ? 'PASS' : 'FAIL'} ${label}（实际 ${r.ok ? 'PASS' : 'FAIL'}）`)
  }
  return all
}

function main() {
  if (process.argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1)
  console.log('## 三索引对账（R7-核心）')
  let all = true
  for (const t of TARGETS) {
    const r = auditTarget(t)
    for (const l of r.lines) console.log(`- ${l}`)
    if (!r.ok) all = false
  }
  console.log('\n## 分层记忆数据库对账')
  try {
    const db = auditMemoryDb()
    for (const l of db.lines) console.log(`- ${l}`)
    if (!db.ok) all = false
  } catch (e) {
    console.log(`- FAIL A0 分层数据库审计异常：${String(e && e.message || e)}`)
    all = false
  }
  console.log(`\n[memory-audit] ${all ? 'PASS' : 'FAIL'}`)
  process.exit(all ? 0 : 1)
}

main()
