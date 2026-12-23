#!/usr/bin/env node
/**
 * @file aios-memory-search.mjs
 * @brief 跨层检索：操作记忆（memory/）→ 历史记忆（10-os-history / 20-history）→ 知识库（05-knowledge）
 *
 * @details
 *   归属：`AI-OS-T019`；用户需求（2026-11-06）：「输出操作记忆库、历史记忆与知识库之间的链路，
 *   以及可参考的联动方案，彻底实现智能记忆库」。本工具 = 联动方案的第 1 步（可检索）。
 *
 *   检索范围（只读）：
 *     1. memory/           项目操作记忆（registry/working/candidates/decision/patterns-draft/proposals）
 *     2. 10-os-history.md  项目历史（轮次归档）
 *     3. 20-history/**     跨项目历史（仅 .md，跳过大文件）
 *     4. 05-knowledge/**   公共知识库（patterns/embedded-kb/designs）
 *
 *   用法：
 *     node aios-memory-search.mjs "关键词" [--layer memory|history|knowledge|all] [--limit 8]
 *   输出：按层分组，`路径:行号  [层级]  原文片段`
 *
 *   退出码：0 有命中或无命中（空态正常） ｜ 2 参数缺失
 *
 * @author AI（opencode）
 * @version 0.1
 * @date 2026-11-06
 * 修改日志：
 *   2026-11-06 v0.1 首版（三层检索 + 层级标注 + 片段截断）
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROFILE, MEMORY } from './lib/profile.mjs'

/** scripts/ 目录（07-memory/scripts） */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const ROOT = resolve(HERE, '..', '..', '..')
/** 默认项目目录（可用 --project 或 AIOS_PROJECT 覆盖） */
const DEFAULT_PROJECT = process.env.AIOS_PROJECT || PROFILE.dir
/** 项目目录 */
const PROJECT = (() => {
  const argv = process.argv.slice(2)
  const i = argv.indexOf('--project')
  return i >= 0 && argv[i + 1] ? resolve(argv[i + 1]) : DEFAULT_PROJECT
})()
/** 项目记忆目录（单一根 system/memory/store/，可用 FINSIGHT_MEMORY_DIR 覆盖） */
const MEM = MEMORY.store
/** 单文件跳过阈值（字节）：超过视为日志/归档大件，不参与文本检索 */
const MAX_FILE_BYTES = 1.5 * 1024 * 1024

/**
 * @brief 拍平 `--key value` 参数
 * @param {string[]} argv 参数
 * @return {{ query: string, layer: string, limit: number, includeLedger: boolean, all: boolean }} 解析结果
 */
function parseArgs(argv) {
  const positional = []
  let layer = 'default'
  let limit = 8
  let includeLedger = false
  let all = false
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i]
    if (t === '--layer') {
      layer = argv[i + 1] || 'default'
      i += 1
    } else if (t === '--limit') {
      limit = Number(argv[i + 1] || 8)
      i += 1
    } else if (t === '--include-ledger') {
      includeLedger = true
    } else if (t === '--all') {
      all = true
    } else if (!t.startsWith('--')) {
      positional.push(t)
    }
  }
  return { query: positional.join(' ').trim(), layer, limit, includeLedger, all }
}

/**
 * @brief 递归收集候选文件（限定扩展名与大小）
 * @param {string} dir 目录
 * @param {RegExp} pattern 文件名正则
 * @return {string[]} 文件路径
 */
function collectFiles(dir, pattern) {
  if (!existsSync(dir)) return []
  const out = []
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name)
      const st = statSync(full)
      if (st.isDirectory()) {
        if (/node_modules|\.git/.test(full)) continue
        walk(full)
      } else if (pattern.test(name) && st.size <= MAX_FILE_BYTES) {
        out.push(full)
      }
    }
  }
  walk(dir)
  return out
}

/**
 * @brief 把查询切成 token（空格/标点分隔，丢弃 1 字符噪声）
 * @param {string} query 原始查询
 * @return {string[]} token 数组（去重、小写）
 */
function tokenize(query) {
  return [...new Set(
    query
      .toLowerCase()
      .split(/[\s,，、;；:：|/\\()（）\[\]【】"'`]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2),
  )]
}

/**
 * @brief 在文件中检索关键词（多 token：命中任一即算，行内取最多命中）
 * @param {string} file 绝对路径
 * @param {string[]} tokens 关键词 token（空数组时按整串匹配）
 * @param {string} query 原始查询（tokens 为空时使用）
 * @param {string} layer 层级标签
 * @param {number} limit 每文件最多命中数
 * @return {Array<{ layer: string, file: string, line: number, text: string }>} 命中
 */
function searchFile(file, tokens, query, layer, limit) {
  const hits = []
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lowerQuery = query.toLowerCase()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].toLowerCase()
    // 相关度 = 命中 token 数（多命中优先），供排序用（T024-B）
    const score = tokens.length ? tokens.filter((t) => line.includes(t)).length : line.includes(lowerQuery) ? 1 : 0
    if (score > 0) {
      hits.push({
        layer,
        file: relative(ROOT, file).replace(/\\/g, '/'),
        line: i + 1,
        score,
        text: lines[i].trim().slice(0, 140),
      })
    }
  }
  // 同文件内按相关度降序；同分按行号升序（稳定）
  hits.sort((a, b) => b.score - a.score || a.line - b.line)
  return hits.slice(0, limit)
}

/**
 * @brief 按「记忆用途」分层定义检索范围（`92` 2026-11-13：不再用扩展名驱动扫描）
 * @return {Record<string, string[]>} 层 → 文件清单
 */
function buildLayers() {
  const mem = (name) => {
    const f = join(MEM, name)
    return existsSync(f) ? [f] : []
  }
  return {
    // 核心记忆（小而硬，默认加载）
    core: [...mem('memory-facts.md'), ...mem('facts.jsonl'), ...mem('failures.md'), ...mem('working.md')],
    // 条件记忆（按任务类型加载）
    conditional: [...mem('candidates.md'), ...collectFiles(join(MEM, 'fn-patterns'), /\.md$/)],
    // 规范文档（按需读取）
    docs: [
      ...mem('README.md'),
      ...mem('menxia-contract.md'),
      ...collectFiles(join(MEM, 'fn-distillation'), /\.md$/),
      ...collectFiles(join(MEM, 'fn-knowledge-linkage'), /\.md$/),
      ...collectFiles(join(MEM, 'proposals'), /\.md$/),
      ...mem('rv1-20261106-01.md'),
      ...mem('manifest.json'),
      ...mem('registry.md'),
      ...mem('l2-scene-index.json'),
      ...mem('framework-freeze.json'),
    ],
    // 机器账本（默认排除，需 --include-ledger）
    ledger: [...collectFiles(MEM, /\.jsonl$/), ...collectFiles(join(MEM, 'auth'), /\.json$/)],
    // 当前任务控制面（证据/需求来自 profile.json 指向的既有台账）
    project: [MEMORY.evidence, join(PROJECT, PROFILE.requirements)].filter((f) => existsSync(f)),
    // 历史记忆：默认 = 索引 + 归档原文（保持召回）；`history-index` 仅索引（省扫描面，可选）
    history: [join(PROJECT, PROFILE.history), ...collectFiles(join(ROOT, '20-history'), /\.md$/)].filter((f) =>
      existsSync(f),
    ),
    'history-index': [join(PROJECT, PROFILE.history)].filter((f) => existsSync(f)),
    'history-archives': collectFiles(join(ROOT, '20-history'), /\.md$/),
    // 知识库（L3：system/memory/store/knowledge）
    knowledge: collectFiles(MEMORY.knowledge, /\.md$/),
  }
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  const { query, layer, limit, includeLedger, all } = parseArgs(process.argv.slice(2))
  if (!query) {
    console.error(
      '[memory-search] 用法：node aios-memory-search.mjs "关键词" [--layer core|conditional|docs|ledger|memory|history|knowledge|default|all] [--include-ledger] [--all] [--limit 8]',
    )
    process.exit(2)
  }

  const groups = buildLayers()
  /** 层级说明（供输出阅读） */
  const labels = {
    core: '核心记忆',
    conditional: '条件记忆',
    docs: '规范文档',
    ledger: '机器账本',
    project: '当前任务控制面',
    history: '历史记忆',
    'history-index': '历史索引（省扫描面）',
    'history-archives': '历史归档原文',
    knowledge: '知识库',
  }

  // 默认 = 核心 + 当前任务 + 历史索引 + 知识（**不含** 条件记忆 / 规范文档 / 机器账本 / 历史归档原文）
  const DEFAULT_LAYERS = ['core', 'project', 'history', 'knowledge']
  let layers
  if (all) layers = Object.keys(groups)
  else if (layer === 'default') layers = includeLedger ? [...DEFAULT_LAYERS, 'ledger'] : DEFAULT_LAYERS
  else if (layer === 'memory') layers = ['core', 'conditional', 'project']
  else if (layer === 'history-all') layers = ['history', 'history-archives']
  else if (layer === 'history-index') layers = ['history-index']
  else if (groups[layer]) layers = includeLedger ? [layer, 'ledger'] : [layer]
  else {
    console.error(`[memory-search] 未知 layer：${layer}`)
    process.exit(2)
  }

  const tokens = tokenize(query)
  let total = 0
  let scanned = 0
  const wantDedupeReport = process.argv.includes('--dedupe-report')
  /** 跨层去重：同一段文本只保留首条（防止重复内容挤占 Top-K）；`--dedupe-report` 输出被合并来源 */
  const seenText = new Map()
  const merged = []
  for (const key of layers) {
    const files = groups[key] || []
    const hits = []
    for (const file of files) {
      hits.push(...searchFile(file, tokens, query, key, limit))
    }
    scanned += files.length
    const uniq = hits.filter((h) => {
      const norm = String(h.text || '')
        .replace(/\s+/g, ' ')
        .slice(0, 160)
      if (seenText.has(norm)) {
        merged.push(`${h.file}:${h.line}`)
        return false
      }
      seenText.set(norm, `${h.file}:${h.line}`)
      return true
    })
    console.log(`\n## ${labels[key] || key} · 命中 ${uniq.length}（扫描 ${files.length} 文件）`)
    for (const h of uniq) {
      console.log(`- \`${h.file}:${h.line}\` ${h.text}`)
      total += 1
    }
    if (uniq.length === 0) console.log('- （无）')
  }
  if (wantDedupeReport) {
    console.log(`\n[dedupe] 规则=归一文本前160字符 ｜ 合并 ${merged.length} 条`)
    merged.slice(0, 20).forEach((m) => console.log(`- merged: \`${m}\``))
  }
  console.log(`\n[memory-search] query="${query}" layers=${layers.join('+')} scanned=${scanned} total=${total}`)
  process.exit(0)
}

main()
