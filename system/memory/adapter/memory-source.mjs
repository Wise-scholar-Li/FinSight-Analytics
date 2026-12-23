#!/usr/bin/env node
/**
 * @file memory-source.mjs
 * @brief FinSight 项目级统一记忆入口（事实 / L2 / L2-system / L3），不依赖 AI-OS 仓库布局
 * @details
 *   布局解析优先级：env(FINSIGHT_MEMORY_DIR) → system/memory/profile.json 的 store → system/memory/store
 *   事实来源：facts.jsonl（唯一结构化事实存储，逐行解析 + schema 校验）
 *   索引来源：store/l2-scene-index.json · store/l2-index.json · store/system-knowledge-index.json
 *   单一根：机制/配置/数据均在 system/memory/ 内；data/memory、data/knowledge 已废弃
 * @usage import { LAYOUT, readFacts, readIndexes, search } from '../adapter/memory-source.mjs'
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(HERE, '..', '..', '..')

/**
 * @brief 读取记忆体本地布局配置（system/memory/profile.json）
 * @return {object} 配置对象（缺失/损坏返回空对象）
 */
function loadMemoryProfile() {
  const p = join(ROOT, 'system', 'memory', 'profile.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

/**
 * @brief 解析记忆目录（单一根：system/memory/store/）
 * @param {string} [projectDir] 项目目录（保留参数兼容；不再使用 data/memory）
 * @return {{memDir:string, knowledgeDir:string, evidence:string, indexes:{l2:string,l2sys:string,l3:string}, facts:string}}
 */
export function layout(projectDir = null) {
  const cfg = loadMemoryProfile()
  const memDir = process.env.FINSIGHT_MEMORY_DIR
    ? resolve(process.env.FINSIGHT_MEMORY_DIR)
    : resolve(ROOT, cfg.store || 'system/memory/store')
  const knowledgeDir = join(memDir, 'knowledge')
  return {
    memDir,
    knowledgeDir,
    evidence: resolve(ROOT, cfg.evidence || 'data/evidence/03-fin-evidence.md'),
    facts: join(memDir, 'facts.jsonl'),
    db: process.env.FINSIGHT_MEMORY_DIR ? join(memDir, 'memory.db') : resolve(ROOT, cfg.db || 'system/memory/store/memory.db'),
    seed: resolve(ROOT, cfg.seed || 'system/memory/seed/memory-seed.json'),
    summary: join(memDir, 'memory-summary.json'),
    indexes: {
      l2: join(memDir, 'l2-scene-index.json'),
      l2sys: join(memDir, 'l2-index.json'),
      l3: join(memDir, 'system-knowledge-index.json')
    }
  }
}

const REQUIRED = ['entry_id', 'project', 'source', 'status', 'inference_level']

/**
 * @brief 读取并校验结构化事实（facts.jsonl）
 * @param {string} [file] 事实文件
 * @return {{facts:object[], invalid:object[], total:number}} 结果
 */
export function readFacts(file = layout().facts) {
  const facts = []
  const invalid = []
  if (!existsSync(file)) return { facts, invalid, total: 0 }
  const lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
  const seen = new Set()
  lines.forEach((line, i) => {
    let o
    try {
      o = JSON.parse(line)
    } catch {
      invalid.push({ line: i + 1, reason: 'JSON 解析失败' })
      return
    }
    const miss = REQUIRED.filter((k) => !o[k] || !String(o[k]).trim())
    if (miss.length) {
      invalid.push({ line: i + 1, reason: `缺字段 ${miss.join(',')}` })
      return
    }
    if (seen.has(o.entry_id)) {
      invalid.push({ line: i + 1, reason: `entry_id 重复 ${o.entry_id}` })
      return
    }
    seen.add(o.entry_id)
    facts.push({
      id: o.entry_id,
      title: String(o.fact || o.title || o.entry_id).slice(0, 120),
      text: String(o.fact || o.title || ''),
      layer: 'L1',
      kind: o.kind || 'fact',
      project: o.project || '',
      source: o.source || '',
      status: o.status,
      path: file.replace(ROOT, '').replace(/\\/g, '/').replace(/^\//, ''),
      source_refs: Array.isArray(o.evidence) ? o.evidence : [String(o.source)]
    })
  })
  return { facts, invalid, total: lines.length }
}

/**
 * @brief 读取三类索引条目
 * @param {object} [lay] 布局
 * @return {{l2:object[], l2sys:object[], l3:object[]}} 条目
 */
export function readIndexes(lay = layout()) {
  const one = (p, layer) => {
    if (!existsSync(p)) return []
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      return (j.entries || []).map((e) => ({ ...e, layer: e.layer || layer }))
    } catch {
      return []
    }
  }
  return { l2: one(lay.indexes.l2, 'L2-draft'), l2sys: one(lay.indexes.l2sys, 'L2-system'), l3: one(lay.indexes.l3, 'L3') }
}

/**
 * @brief 统一检索（关键词；返回带来源的证据）
 * @param {string} q 查询
 * @param {{limit?:number, layers?:string[], lay?:object}} [opt] 选项
 * @return {{hits:object[], scanned:number, sources:object}} 结果
 */
export function search(q, opt = {}) {
  const lay = opt.lay || layout()
  const limit = opt.limit || 8
  const want = opt.layers || null
  const words = String(q || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2)
  const { facts } = readFacts(lay.facts)
  const idx = readIndexes(lay)
  let pool = [...facts, ...idx.l2, ...idx.l2sys, ...idx.l3].filter((e) => !want || want.includes(e.layer))
  const scanned = pool.length
  const scored = pool
    .map((e) => {
      const hay = `${e.title || ''} ${e.text || ''} ${e.tags || ''} ${e.id || ''}`.toLowerCase()
      const score = words.reduce((s, w) => s + (hay.includes(w) ? 1 : 0), 0)
      return { ...e, score }
    })
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
  return { hits: scored, scanned, sources: { facts: lay.facts, ...lay.indexes } }
}
