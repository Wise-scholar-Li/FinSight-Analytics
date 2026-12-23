#!/usr/bin/env node
/**
 * @file build-index.mjs
 * @brief 从 FinSight 项目内真实记忆文件重建索引（不伪造条目、不覆盖原始记忆）
 * @details
 *   单一根：system/memory/store/（由 system/memory/profile.json 解析，FINSIGHT_MEMORY_DIR 可覆盖）
 *   来源：
 *     L2-draft  = store/fn-*\/\*.md（场景经验，candidate）
 *     L2-system = store/sys-<域>/
 *     L3        = store/knowledge/**\/*.md（排除 README）
 *   输出：
 *     store/l2-scene-index.json
 *     store/l2-index.json
 *     store/system-knowledge-index.json
 * @usage node system/memory/scripts/build-index.mjs [--dry]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MEM_DIR = MEMORY.store
const KNOW = MEMORY.knowledge
const DRY = process.argv.includes('--dry')

/**
 * @brief 递归列 .md
 * @param {string} dir 根目录
 * @return {string[]} 相对 ROOT 的 posix 路径
 */
function walkMd(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) out.push(...walkMd(p))
    else if (/\.md$/i.test(n)) out.push(p)
  }
  return out
}

/**
 * @brief 取标题
 * @param {string} p 文件路径
 * @param {string} fallback 兜底标题
 * @return {string} 标题
 */
function titleOf(p, fallback) {
  try {
    const first = readFileSync(p, 'utf8').split(/\r?\n/).find((l) => /^#{1,3}\s+/.test(l))
    return first ? first.replace(/^#{1,3}\s+/, '').trim() : fallback
  } catch {
    return fallback
  }
}

const rel = (p) => p.replace(ROOT, '').replace(/\\/g, '/').replace(/^\//, '')

/** L2-draft：memory/fn-* 下的场景经验 */
const l2Files = existsSync(MEM_DIR)
  ? readdirSync(MEM_DIR)
      .filter((n) => /^fn-/.test(n) && statSync(join(MEM_DIR, n)).isDirectory())
      .flatMap((d) => walkMd(join(MEM_DIR, d)))
  : []
const l2 = {
  generated_at: new Date().toISOString(),
  layer: 'L2-draft',
  entries: l2Files.map((p, i) => {
    const r = rel(p)
    return { id: `L2-FS-${String(i + 1).padStart(3, '0')}`, title: titleOf(p, r), layer: 'L2-draft', status: 'candidate', path: r, source_refs: [r] }
  })
}

/** L3：store/knowledge 下的稳定知识（排除 README） */
const l3Files = walkMd(KNOW).filter((p) => !/README\.md$/i.test(p))
const l3 = {
  generated_at: new Date().toISOString(),
  layer: 'L3',
  entries: l3Files.map((p, i) => {
    const r = rel(p)
    return { id: `L3-FS-${String(i + 1).padStart(3, '0')}`, title: titleOf(p, r), layer: 'L3', status: 'active', path: r, source_refs: [r] }
  })
}

const out1 = MEMORY.indexes.l2
const out2 = MEMORY.indexes.l3
/** L2-system：store 下的 sys-* 目录（正式系统层） */
const sysDirs = existsSync(MEM_DIR)
  ? readdirSync(MEM_DIR).filter((n) => /^sys-/.test(n) && statSync(join(MEM_DIR, n)).isDirectory())
  : []
const l2sys = {
  generated_at: new Date().toISOString(),
  layer: 'L2-system',
  entries: sysDirs.map((d, i) => {
    const r = rel(join(MEM_DIR, d))
    return { id: `L2S-FS-${String(i + 1).padStart(3, '0')}`, title: d, layer: 'L2-system', status: 'active', path: r, source_refs: [r] }
  }),
}
const out0 = MEMORY.indexes.l2sys
if (!DRY) {
  mkdirSync(MEM_DIR, { recursive: true })
  mkdirSync(KNOW, { recursive: true })
  writeFileSync(out1, `${JSON.stringify(l2, null, 1)}\n`, 'utf8')
  writeFileSync(out2, `${JSON.stringify(l3, null, 1)}\n`, 'utf8')
  writeFileSync(out0, `${JSON.stringify(l2sys, null, 1)}\n`, 'utf8')
}
console.log(JSON.stringify({ dry: DRY, l2: { file: out1, entries: l2.entries.length }, l2sys: { file: out0, entries: l2sys.entries.length }, l3: { file: out2, entries: l3.entries.length } }))
