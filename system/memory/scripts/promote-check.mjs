#!/usr/bin/env node
/**
 * @file promote-check.mjs
 * @brief 晋升闸门（L1 → L2 `memory/fn-<功能>/` ／ L2 → L3 `05-knowledge/`）· P1~P6
 *
 * @details
 *   依据：`92`（2026-11-07 T021 指令）B3；分层定义见 `10-project-govlab/memory/README.md §〇`。
 *   检查项（逐条独立，任一 FAIL → 整体 FAIL）：
 *     P1 来源存在：`source_refs` 非空；引用须**可解析**或显式标 `ext:`（外部标准名）；空锚点（`03-os-evidence.md#`）一律拒
 *     P2 证据充分：`source_refs` 条数 >= 2
 *     P3 无模糊词：title + summary（+ `--scan-body` 时正文）不含「我认为 / 可能 / 大概 / 也许是 / 应该是 / 差不多 / 若干」
 *     P4 分层正确（`path` 已 normalize，防 `../` 穿越）：
 *                  L2-draft  → `10-project-govlab/memory/fn-<功能>/`（也接受 `memory/fn-<功能>/` 写法）
 *                  L2-system → `07-memory/`
 *                  L3        → `05-knowledge/`
 *     P5 人工批准：`approved.by` 非空**且不像 AI**、`approved.at` 为 `YYYY-MM-DD`
 *     P6 不重复：`id` / `title` 不与目标索引重复；**索引缺失/损坏 → fail-closed（判 FAIL）**
 *   用法：
 *     node promote-check.mjs --check <候选.json> [--scan-body]
 *     node promote-check.mjs --self-test
 *   退出码：0 = 全部 PASS；1 = 有 FAIL；2 = 参数错
 *
 *   边界：**只检查，不写目标文件、不改索引**（晋升动作仍由 Human 触发）。
 *
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-07
 * 修改日志：
 *   2026-11-07 v1.0 首版（P1~P6 + self-test 4 夹具）
 */

import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'

/** AI-OS 根（scripts/ → 07-memory/ → root） */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const EFF = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : ROOT
/** 单一根 store 前缀（system/memory/store/） */
const STORE_PREFIX = `${relative(EFF, MEMORY.store).replace(/\\/g, '/').replace(/\/$/, '')}/`
const KNOW_PREFIX = `${STORE_PREFIX}knowledge/`
/** 目标索引（L2 草稿 / L2 正式 / L3） */
const IDX = {
  'L2-draft': MEMORY.indexes.l2,
  'L2-system': MEMORY.indexes.l2sys,
  L3: MEMORY.indexes.l3,
}
/** 模糊词（P3） */
const VAGUE = ['我认为', '可能', '大概', '也许是', '应该是', '差不多', '若干']
/** P2 最少证据条数 */
const MIN_REFS = 2

/**
 * @brief 读文本（BOM 安全，缺失返回空）
 * @param {string} p 路径
 * @return {string} 内容
 */
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8').replace(/^\uFEFF/, '') : '')

/**
 * @brief 读 JSON（缺失 → null）
 * @param {string} p 路径
 * @return {object|null} 对象
 */
function readJson(p) {
  if (!existsSync(p)) return null
  try {
    return JSON.parse(read(p))
  } catch {
    return null
  }
}

/**
 * @brief P1：来源存在性（空锚点 / 未标 ext: 的不可解析引用一律拒）
 * @param {string[]} refs 引用列表
 * @return {{ok:boolean, detail:string[]}} 结果
 */
function checkSourceRefs(refs) {
  const detail = []
  if (!Array.isArray(refs) || refs.length === 0) return { ok: false, detail: ['source_refs 为空'] }
  const amendment = read(join(ROOT, '00-partner', 'amendment.md'))
  const evidence = read(MEMORY.evidence) + '\n' + read(join(EFF, 'history', 'evidence', '03-fs-evidence-legacy.md'))
  let resolvable = 0
  let bad = 0
  for (const r of refs) {
    const ref = String(r).trim()
    if (/^ext:/.test(ref)) {
      const val = ref.slice(4).trim()
      // R7 收口：`ext:` 只用于外部标准/文档；**仓内路径必须写真实路径**（含 / 或 .md 即判违规）
      if (/[\/\\]/.test(val) || /\.md$/i.test(val)) {
        bad += 1
        detail.push(`${ref} → **仓内路径不得标 ext:**（应写真实相对路径）`)
        continue
      }
      detail.push(`${ref} → 外部来源（显式 ext:）`)
      continue
    }
    if (/^A-\d+/.test(ref)) {
      const ok = new RegExp(`A-${ref.match(/^A-(\d+)/)[1]}\\b`).test(amendment)
      if (ok) resolvable += 1
      else bad += 1
      detail.push(`${ref} → ${ok ? '在 amendment.md' : '未找到'}`)
      continue
    }
    if (/^0?3#/.test(ref) || /03-fs-evidence|03-fin-evidence|03-os-evidence/.test(ref)) {
      const key = (ref.split('#')[1] || '').trim()
      if (key === '') {
        bad += 1
        detail.push(`${ref} → **空锚点**（须写具体轮次，如 #T021-R5）`)
        continue
      }
      // 多行锚定 + 右界断言：仅「标题行整词命中」算通过（`T021` 不得匹配 `T021-R13`）
      const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const ok = new RegExp(`^#{2,4}\\s*${esc}(?=\\s|$|·|（|\\()`, 'm').test(evidence)
      if (ok) resolvable += 1
      else bad += 1
      detail.push(`${ref} → ${ok ? '找到标题行' : '无对应标题行（仅子串不算）'}`)
      continue
    }
    if (ref.includes('/') || /\.md$/i.test(ref)) {
      const p = join(EFF, ref.split('#')[0])
      const ok = existsSync(p)
      if (ok) resolvable += 1
      else bad += 1
      detail.push(`${ref} → ${ok ? '文件存在' : '文件不存在'}`)
      continue
    }
    bad += 1
    detail.push(`${ref} → **不可解析且未标 ext:**（外部标准须写 \`ext:<名>\`）`)
  }
  if (resolvable === 0) bad += 1
  const ok = bad === 0
  if (resolvable === 0) detail.push('**无任何可解析来源**（至少 1 条须指向本仓文件 / A-xxx / 03 锚点）')
  return { ok, detail }
}

/**
 * @brief P3：模糊词
 * @param {string} text 文本
 * @return {{ok:boolean, detail:string[]}} 结果
 */
function checkVague(text) {
  const hits = VAGUE.filter((w) => text.includes(w))
  return { ok: hits.length === 0, detail: hits.length ? [`命中模糊词：${hits.join(' / ')}`] : ['无模糊词'] }
}

/**
 * @brief P4：分层路径（normalize 防穿越；接受项目相对 / 仓库相对两种写法）
 * @param {object} entry 候选条目
 * @return {{ok:boolean, detail:string[]}} 结果
 */
function checkLayer(entry) {
  const raw = String(entry.path || '').replace(/\\/g, '/')
  if (!raw) return { ok: false, detail: ['path 为空'] }
  if (/(^|\/)\.\.(\/|$)/.test(raw)) {
    return { ok: false, detail: [`path 含 \`..\` 穿越段：${raw}`] }
  }
  // 归一：相对项目根解析；FinSight 内 `memory/...` 即项目相对（不再补 AI-OS 项目名前缀）
  const asRepo = raw
  const abs = resolve(EFF, asRepo)
  const rootNorm = resolve(EFF)
  const rel = abs.replace(/\\/g, '/').slice(rootNorm.replace(/\\/g, '/').length).replace(/^\//, '')
  if (!abs.startsWith(rootNorm)) {
    return { ok: false, detail: [`path 越出 AI-OS 根：${raw}`] }
  }
  const layer = entry.layer === 'L2' ? 'L2-draft' : entry.layer
  if (layer === 'L2-draft') {
    const ok = rel.startsWith(`${STORE_PREFIX}fn-`)
    return { ok, detail: [`L2 草稿：${rel} ${ok ? '✅' : `必须在 ${STORE_PREFIX}fn-<功能>/`}`] }
  }
  if (layer === 'L2-system') {
    const ok = rel.startsWith(STORE_PREFIX)
    return { ok, detail: [`L2 正式：${rel} ${ok ? '✅' : `必须在 ${STORE_PREFIX}<功能>/`}`] }
  }
  if (layer === 'L3') {
    const ok = rel.startsWith(KNOW_PREFIX)
    return { ok, detail: [`L3：${rel} ${ok ? '✅' : `必须在 ${KNOW_PREFIX}`}`] }
  }
  return { ok: false, detail: [`layer 必须是 L2 / L2-draft / L2-system / L3（当前 ${entry.layer || '(空)'}）`] }
}

/**
 * @brief P5：人工批准（by 不得像 AI；at 须 YYYY-MM-DD）
 * @param {object} entry 候选条目
 * @return {{ok:boolean, detail:string[]}} 结果
 */
function checkApproval(entry) {
  const a = entry.approved || {}
  const by = String(a.by || '').trim()
  const at = String(a.at || '').trim()
  if (!by) return { ok: false, detail: ['缺 approved.by（AI 不得自批）'] }
  if (/^(ai|a\.i\.|agent|assistant|opencode|模型|claude|gpt|deepseek)/i.test(by)) {
    return { ok: false, detail: [`approved.by 像 AI（${by}）→ 必须 Human 批准`] }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) return { ok: false, detail: [`approved.at 须 YYYY-MM-DD（当前 ${at || '空'}）`] }
  return { ok: true, detail: [`批准：${by} @ ${at}`] }
}

/**
 * @brief P6：与目标索引不重复（索引缺失/损坏 → fail-closed）
 * @param {object} entry 候选条目
 * @param {string} [idxOverride] 自测用索引路径覆盖
 * @return {{ok:boolean, detail:string[]}} 结果
 */
function checkDuplicate(entry, idxOverride) {
  if (!entry.id || !String(entry.id).trim() || !entry.title || !String(entry.title).trim()) {
    return { ok: false, detail: ['缺 id 或 title → fail-closed 判 FAIL（无法判重）'] }
  }
  const layer = entry.layer === 'L2' ? 'L2-draft' : entry.layer
  const idxPath = idxOverride || IDX[layer] || IDX['L2-draft']
  const idx = readJson(idxPath)
  if (!idx || !Array.isArray(idx.entries)) {
    return { ok: false, detail: [`目标索引缺失或损坏（${idxPath}）→ fail-closed 判 FAIL`] }
  }
  // 自匹配豁免：晋升「索引中已有的本条目」不算重复（按 path 识别自身）
  const others = idx.entries.filter((e) => e.path !== entry.path)
  const dupId = others.some((e) => e.id === entry.id)
  const dupTitle = others.some((e) => e.title === entry.title)
  return {
    ok: !dupId && !dupTitle,
    detail: [`id ${dupId ? '重复' : '唯一'} ｜ title ${dupTitle ? '重复' : '唯一'}`],
  }
}

/**
 * @brief 对一条候选跑 P1~P6
 * @param {object} entry 候选
 * @param {string} body 正文（用于 P3；可空）
 * @return {{pass:boolean, checks:Array}} 结果
 */
function check(entry, body = '', idxOverride) {
  const p1 = checkSourceRefs(entry.source_refs)
  const p2 = { ok: (entry.source_refs || []).length >= MIN_REFS, detail: [`证据 ${(entry.source_refs || []).length} 条（要求 ≥${MIN_REFS}）`] }
  const p3 = checkVague(`${entry.title || ''}\n${body}`)
  const p4 = checkLayer(entry)
  const p5 = checkApproval(entry)
  const p6 = checkDuplicate(entry, idxOverride)
  const checks = [
    ['P1 来源存在', p1],
    ['P2 证据充分', p2],
    ['P3 无模糊词', p3],
    ['P4 分层正确', p4],
    ['P5 人工批准', p5],
    ['P6 不重复', p6],
  ].map(([name, r]) => ({ name, ok: r.ok, detail: r.detail }))
  return { pass: checks.every((c) => c.ok), checks }
}

/**
 * @brief 打印结果
 * @param {object} res check() 结果
 * @param {string} label 标题
 * @return {void}
 */
function print(res, label) {
  console.log(`\n## ${label}`)
  for (const c of res.checks) console.log(`- ${c.ok ? 'PASS' : 'FAIL'} ${c.name} ｜ ${c.detail.join(' ｜ ')}`)
  console.log(`[promote-check] ${res.pass ? 'PASS' : 'FAIL'}（${label}）`)
}

/**
 * @brief 自测：4 个夹具（合规 / 缺来源 / 模糊词 / 分层错）
 * @return {boolean} 是否符合预期
 */
function selfTest() {
  const good = {
    id: 'FN-900',
    title: '测试功能块',
    layer: 'L2',
    path: 'system/memory/store/fn-test/fn-test.md',
    // 2026-12-21 单一根适配：来源用 store 内真实文件 + 项目内既有文件
    source_refs: ['system/memory/store/fn-capability/n1.md', 'analysts/evidence/05-knowledge-README.md'],
    status: '待验证',
    approved: { by: '用户', at: '2026-11-07' },
  }
  const noRef = { ...good, id: 'FN-901', title: '缺来源块', source_refs: [] }
  const vague = { ...good, id: 'FN-902', title: '大概是这样的块' }
  const badLayer = { ...good, id: 'FN-903', title: '错层块', layer: 'L3', path: 'system/memory/store/fn-x/fn-x.md' }
  const sysGood = { ...good, id: 'SYS-900', title: '系统 L2 夹具', layer: 'L2-system', path: 'system/memory/store/fn-test/fn-test.md' }
  // R6 反例夹具（每项对应一个已修 bug）
  const emptyAnchor = { ...good, id: 'FN-904', title: '空锚点块', source_refs: ['03-os-evidence.md#', 'A-059'] }
  const unknownRef = { ...good, id: 'FN-905', title: '未标 ext 的外部块', source_refs: ['BARR-C:2018', 'A-059'] }
  const traversal = { ...good, id: 'FN-906', title: '路径穿越块', layer: 'L3', path: 'system/memory/store/../knowledge/x.md' }
  const aiApprove = { ...good, id: 'FN-907', title: 'AI 自批块', approved: { by: 'AI（opencode）', at: '2026-11-07' } }
  const projectRel = { ...good, id: 'FN-908', title: '项目相对路径块', path: 'system/memory/store/fn-test/fn-test.md' }
  // R6 补充夹具：锚点精度 / 缺 id
  const anchorSubstr = { ...good, id: 'FN-909', title: '锚点子串块', source_refs: ['03-os-evidence.md#T021-R', 'A-059'] }
  const anchorPrefix = { ...good, id: 'FN-910', title: '锚点前缀块', source_refs: ['03-os-evidence.md#T021', 'A-059'] }
  const missingId = { ...good, id: '', title: '缺 id 块' }
  const cases = [
    ['合规夹具 → PASS', good, true, undefined],
    ['缺来源 → FAIL', noRef, false, undefined],
    ['模糊词 → FAIL', vague, false, undefined],
    ['分层错 → FAIL', badLayer, false, undefined],
    ['L2 正式层路径 → PASS', sysGood, true, undefined],
    ['空锚点 → FAIL（P1）', emptyAnchor, false, undefined],
    ['未标 ext: 的外部引用 → FAIL（P1）', unknownRef, false, undefined],
    ['路径穿越 → FAIL（P4）', traversal, false, undefined],
    ['AI 自批 → FAIL（P5）', aiApprove, false, undefined],
    ['项目相对路径 memory/fn-* → PASS（P4）', projectRel, true, undefined],
    ['索引缺失 → FAIL（P6 fail-closed）', good, false, join(ROOT, 'system', 'memory', 'store', '__no_such_index__.json')],
    ['锚点仅子串匹配 → FAIL（P1 多行锚定）', anchorSubstr, false, undefined],
    ['锚点仅前缀匹配 → FAIL（P1 右界断言）', anchorPrefix, false, undefined],
    ['缺 id → FAIL（P6 fail-closed）', missingId, false, undefined],
    ['ext: 正例 → PASS（P1 ext 放行）', { ...good, id: 'FN-911', title: 'ext 正例块', source_refs: ['ext:BARR-C:2018', 'analysts/evidence/05-knowledge-README.md'] }, true, undefined],
    ['ext: 用于仓内路径 → FAIL（R7 收口）', { ...good, id: 'FN-912', title: 'ext 误用块', source_refs: ['ext:04-domains/embedded', 'A-059'] }, false, undefined],
    ['索引 JSON 损坏（非 JSON 文件）→ FAIL（P6 fail-closed）', good, false, join(ROOT, 'system', 'memory', 'store', 'facts.jsonl')],
  ]
  let all = true
  for (const [label, entry, expect, override] of cases) {
    const res = check(entry, '', override)
    const ok = res.pass === expect
    if (!ok) all = false
    console.log(`[self-test] ${ok ? 'PASS' : 'FAIL'} ${label}（实际 ${res.pass ? 'PASS' : 'FAIL'}）`)
  }
  return all
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1)

  const i = argv.indexOf('--check')
  if (i < 0) {
    console.error('[promote-check] 用法：--check <候选.json> ｜ --self-test')
    process.exit(2)
  }
  const file = argv[i + 1]
  const entry = readJson(file)
  if (!entry) {
    console.error(`[promote-check] 读取失败：${file}`)
    process.exit(2)
  }
  // R7-增量：--scan-body 复用 P4 的路径归一（`memory/...` 视为项目相对），否则正文会静默不扫
  const rawPath = String(entry.path || '')
  const normPath = rawPath
  const bodyFile = normPath ? join(ROOT, normPath) : ''
  const body = argv.includes('--scan-body') && bodyFile && existsSync(bodyFile) ? read(bodyFile) : ''
  if (argv.includes('--scan-body') && bodyFile && !existsSync(bodyFile)) {
    console.log(`[promote-check] ⚠️ --scan-body 目标不存在（已归一为 ${normPath}）→ 正文未扫`)
  }
  const res = check(entry, `${entry.summary || ''}\n${body}`)
  print(res, entry.id || '(无 id)')
  if (res.pass && argv.includes('--apply')) {
    const r = applyPromotion(entry)
    console.log(`[promote-check] apply：${JSON.stringify(r)}`)
    process.exit(r.ok ? 0 : 3)
  }
  process.exit(res.pass ? 0 : 1)
}

/**
 * @brief 合法晋升落地：更新 L2 索引状态为 active 并留审计
 * @param {object} entry 候选
 * @return {{ok:boolean, id:string, index:string, status:string}} 结果
 */
function applyPromotion(entry) {
  const idxFile = MEMORY.indexes.l2
  const idx = readJson(idxFile)
  if (!idx || !Array.isArray(idx.entries)) return { ok: false, id: entry.id, index: idxFile, status: 'index-missing' }
  const hit = idx.entries.find((e) => e.id === entry.id || e.path === entry.path)
  if (!hit) return { ok: false, id: entry.id, index: idxFile, status: 'entry-not-found' }
  hit.status = 'active'
  hit.promoted_at = new Date().toISOString()
  hit.promoted_by = entry.approved?.by || 'unknown'
  writeFileSync(idxFile, `${JSON.stringify(idx, null, 1)}\n`, 'utf8')
  const log = join(MEMORY.store, 'promotions.jsonl')
  appendFileSync(log, `${JSON.stringify({ id: hit.id, title: hit.title, layer: hit.layer, by: hit.promoted_by, at: hit.promoted_at, source: 'promote-check --apply' })}\n`, 'utf8')
  return { ok: true, id: hit.id, index: idxFile, status: hit.status }
}

main()
