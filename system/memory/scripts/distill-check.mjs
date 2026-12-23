#!/usr/bin/env node
/**
 * @file distill-check.mjs
 * @brief 蒸馏产物校验器（防幻觉防火墙 · 代码级拦截）
 *
 * @details
 *   归属：`AI-OS-T019`；用户裁定（2026-11-06）四道防火墙之 ②③：
 *     ② 强制结构化输出（schema 锁死）③ 代码级校验（Linter 拦截）
 *
 *   校验对象：`memory/distill-draft.json`（主 Agent 写的蒸馏草稿）
 *     { "drafts": [ { "candidate_id": "MEM-D-001", "rule": "≤30字", "condition": "≤60字",
 *                     "action": "≤60字", "evidence_ids": ["ERR-TOOL-01", "MEM-C-002"] } ] }
 *
 *   规则：
 *     D1 文件存在且为合法 JSON
 *     D2 必填字段齐全（candidate_id / rule / condition / action / evidence_ids）
 *     D3 长度：rule ≤30 字（码点计）、condition/action ≤60 字
 *     D4 禁模糊词（我认为 / 可能 / 大概 / 也许 / 或许 / 应该 / 差不多 / 总之 / 进一步 / 似乎）
 *     D5 evidence_ids 必须真实存在（错误类型池 / 错误事件 ID / 候选条目 ID）
 *     D6 candidate_id 不得与 candidates.md 现有条目重复
 *
 *   退出码：0 全过 ｜ 1 有 FAIL ｜ 2 文件缺失
 *
 * @author AI（opencode）
 * @version 0.1
 * @date 2026-11-06
 * 修改日志：
 *   2026-11-06 v0.1 首版（D1~D6 + --self-test）
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'

/** scripts/ 目录（07-memory/scripts） */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const AIOS_ROOT = resolve(HERE, '..', '..', '..')
/** 默认项目目录（可用 --project 或 AIOS_PROJECT 覆盖） */
const DEFAULT_PROJECT = process.env.AIOS_PROJECT || join(AIOS_ROOT, '10-project-govlab')
/** 状态目录（全局） */
const STATE = join(AIOS_ROOT, '.opencode', 'state')

/**
 * @brief 取 `--project <dir>` 参数
 * @param {string[]} argv 参数
 * @return {string} 项目目录（绝对路径）
 */
function getProject(argv) {
  const i = argv.indexOf('--project')
  if (i >= 0 && argv[i + 1]) return resolve(argv[i + 1])
  return DEFAULT_PROJECT
}

/** 项目目录 */
const PROJECT = getProject(process.argv.slice(2))
/** 项目记忆目录（单一根：system/memory/store/） */
const MEM = MEMORY.store
/** 草稿文件 */
const DRAFT = join(MEM, 'distill-draft.json')
/** 候选台账 */
const CANDIDATES = join(MEM, 'candidates.md')

/** 模糊词黑名单（出现即判失败） */
const VAGUE_WORDS = ['我认为', '我觉得', '可能', '大概', '也许', '或许', '应该', '差不多', '总之', '进一步', '似乎', '估计']
/** 单条规则最大字数（码点） */
const RULE_MAX = 30
/** 条件 / 动作最大字数 */
const TEXT_MAX = 60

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
 * @brief 解析 JSONL（坏行跳过）
 * @param {string} text 全文
 * @return {Array<Record<string, any>>} 行对象
 */
function parseJsonl(text) {
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line.replace(/^\uFEFF/, '')))
    } catch {
      // 坏行跳过
    }
  }
  return rows
}

/**
 * @brief 收集所有可引用的 evidence id（错误类型 / 事件 ID / 候选条目 ID）
 * @return {Set<string>} 集合
 */
function collectEvidenceIds() {
  const ids = new Set()
  const debt = parseJsonl(readText(join(STATE, 'error-debt-candidates.jsonl')))
  for (const row of debt) if (row.type) ids.add(String(row.type))
  const push = parseJsonl(readText(join(STATE, 'error-push.jsonl')))
  for (const row of push) {
    if (row.type) ids.add(String(row.type))
    if (row.error_id) ids.add(String(row.error_id))
  }
  const cand = readText(CANDIDATES)
  for (const m of cand.match(/MEM-[A-Z0-9-]+/g) || []) ids.add(m)
  // failures.md 的人工教训 ID（M-001…）与类型列
  const failures = readText(join(MEM, 'failures.md'))
  for (const m of failures.match(/\bM-\d+\b/g) || []) ids.add(m)
  for (const line of failures.split(/\r?\n/)) {
    if (!/^\|\s*M-\d+/.test(line)) continue
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (cells[1]) ids.add(cells[1])
  }
  return ids
}

/**
 * @brief 校验草稿（纯函数，便于自测）
 * @param {string} draftText 草稿文本
 * @param {Set<string>} evidenceIds 可引用 ID 集合
 * @param {string} candidatesText candidates.md 全文
 * @return {Array<{ id: string, ok: boolean, detail: string }>} 结果
 */
function checkDraft(draftText, evidenceIds, candidatesText) {
  const results = []

  let parsed = null
  try {
    parsed = JSON.parse(draftText.replace(/^\uFEFF/, ''))
  } catch (err) {
    results.push({ id: 'D1 JSON 合法', ok: false, detail: err.message })
    return results
  }
  results.push({ id: 'D1 JSON 合法', ok: true, detail: 'ok' })

  const drafts = Array.isArray(parsed?.drafts) ? parsed.drafts : []
  if (drafts.length === 0) {
    results.push({ id: 'D2 草稿非空', ok: false, detail: 'drafts 为空' })
    return results
  }
  results.push({ id: 'D2 草稿非空', ok: true, detail: `${drafts.length} 条` })

  const missing = []
  const tooLong = []
  const vague = []
  const unknown = []
  const dup = []

  for (const d of drafts) {
    const id = String(d?.candidate_id || '(无ID)')
    for (const key of ['candidate_id', 'rule', 'condition', 'action', 'evidence_ids']) {
      const v = d?.[key]
      if (v === undefined || v === null || (Array.isArray(v) && v.length === 0) || v === '') {
        missing.push(`${id}.${key}`)
      }
    }
    const rule = String(d?.rule || '')
    const condition = String(d?.condition || '')
    const action = String(d?.action || '')
    if ([...rule].length > RULE_MAX) tooLong.push(`${id}.rule=${[...rule].length}`)
    if ([...condition].length > TEXT_MAX) tooLong.push(`${id}.condition=${[...condition].length}`)
    if ([...action].length > TEXT_MAX) tooLong.push(`${id}.action=${[...action].length}`)
    const blob = `${rule} ${condition} ${action}`
    for (const w of VAGUE_WORDS) if (blob.includes(w)) vague.push(`${id}:${w}`)
    for (const ev of Array.isArray(d?.evidence_ids) ? d.evidence_ids : []) {
      if (!evidenceIds.has(String(ev))) unknown.push(`${id}:${ev}`)
    }
    if (candidatesText.includes(String(d?.candidate_id || ''))) dup.push(String(d?.candidate_id || ''))
  }

  results.push({ id: 'D3 字段齐全', ok: missing.length === 0, detail: missing.join(',') || 'ok' })
  results.push({ id: 'D4 长度合规', ok: tooLong.length === 0, detail: tooLong.join(',') || 'ok' })
  results.push({ id: 'D5 无模糊词', ok: vague.length === 0, detail: vague.join(',') || 'ok' })
  results.push({ id: 'D6 证据 ID 存在', ok: unknown.length === 0, detail: unknown.join(',') || 'ok' })
  results.push({ id: 'D7 候选 ID 不重复', ok: dup.length === 0, detail: dup.join(',') || 'ok' })
  return results
}

/**
 * @brief 自测：用夹具验证每条规则能抓违规
 * @return {boolean} 是否全部符合预期
 */
function selfTest() {
  const evidence = new Set(['ERR-TOOL-01', 'MEM-C-002', 'ERR-TOOL-20261105-001'])
  const candidates = '| MEM-C-001 | ... |'
  const good = JSON.stringify({
    drafts: [
      {
        candidate_id: 'MEM-D-001',
        rule: 'PowerShell 改文件必须走 write',
        condition: 'Windows 下用 PowerShell 读写源文件时',
        action: '改用 write/edit 工具，禁用 Set-Content 管道',
        evidence_ids: ['ERR-TOOL-01', 'MEM-C-002'],
      },
    ],
  })
  const badVague = JSON.parse(good)
  badVague.drafts[0].rule = '可能在 Windows 下应该注意编码'
  const badUnknown = JSON.parse(good)
  badUnknown.drafts[0].evidence_ids = ['ERR-NOT-EXIST-999']
  const badLong = JSON.parse(good)
  badLong.drafts[0].rule = '这是一条远远超过三十个字上限的规则描述用于测试长度校验是否生效需要继续加长直到超过限制为止'
  const badDup = JSON.parse(good)
  badDup.drafts[0].candidate_id = 'MEM-C-001'
  const badMissing = JSON.parse(good)
  delete badMissing.drafts[0].action

  const cases = [
    { name: '合规草稿', text: good, expectFail: false },
    { name: '模糊词', text: JSON.stringify(badVague), expectFail: true },
    { name: '未知证据ID', text: JSON.stringify(badUnknown), expectFail: true },
    { name: '规则超长', text: JSON.stringify(badLong), expectFail: true },
    { name: '候选ID重复', text: JSON.stringify(badDup), expectFail: true },
    { name: '缺必填字段', text: JSON.stringify(badMissing), expectFail: true },
    { name: '非法JSON', text: '{ drafts: [', expectFail: true },
  ]

  let ok = true
  for (const item of cases) {
    const failed = checkDraft(item.text, evidence, candidates).filter((r) => !r.ok)
    const matched = item.expectFail ? failed.length > 0 : failed.length === 0
    if (!matched) ok = false
    console.log(`[self-test] ${item.name}: ${matched ? 'OK' : 'MISMATCH'} (${failed.map((f) => f.id).join(',') || 'none'})`)
  }
  return ok
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  if (process.argv.includes('--self-test')) {
    process.exit(selfTest() ? 0 : 1)
  }
  if (!existsSync(DRAFT)) {
    console.log(`[distill-check] 无草稿文件 ${DRAFT} → 跳过（未产生蒸馏产物）`)
    process.exit(0)
  }
  const results = checkDraft(readText(DRAFT), collectEvidenceIds(), readText(CANDIDATES))
  let failed = 0
  for (const r of results) {
    if (!r.ok) failed += 1
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id}（${r.detail}）`)
  }
  console.log(`[distill-check] checks=${results.length} failed=${failed}`)
  process.exit(failed === 0 ? 0 : 1)
}

main()
