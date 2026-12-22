#!/usr/bin/env node
/**
 * @file history.mjs
 * @brief 历史研究（FIN-R14）：查询 / 打开 / 比较 / 续研 / 版本关系。全部复用 archive + 真实研究入口。
 * @usage
 *   node aios-core/history.mjs query --subject 宁德时代 [--type stock] [--since 2026-11-01] [--delivery PASS] [--run <id>]
 *   node aios-core/history.mjs open --run <id>
 *   node aios-core/history.mjs compare --runs a,b
 *   node aios-core/history.mjs continue --run <id> --focus "盈利能力和现金流"
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compare, openRun, query, runMetrics } from '../../archive/archive.mjs'
import { RESEARCH_ROOT, RESEARCH_STATE_ROOT } from '../../core/paths/index.mjs'
import { unitOf } from '../../verdict/quality.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const OUT = RESEARCH_ROOT
const STATE = RESEARCH_STATE_ROOT
const CORE = join(ROOT, 'driver', 'engines', 'stock', 'core.mjs')
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (k) => process.argv.includes(k)
const cmd = process.argv[2]
const stamp = () => new Date().toISOString()

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const num = (v) => typeof v === 'number' && Number.isFinite(v)

let ALL_CACHE = null
const allRows = () => (ALL_CACHE ||= query({ limit: 5000 }))

function relations(rec) {
  // 兼容旧记录：索引里没有 reused_*/children 时，从 verdict 与子记录的 parent 读取（只读，不改历史）
  const v = readJson(join(OUT, rec.run_id, 'verdict.json')) || {}
  const reusedChildren = (rec.reused_children && rec.reused_children.length)
    ? rec.reused_children : (v.reused_from || [])
  const knownChildren = (rec.children && rec.children.length)
    ? rec.children
    : allRows().filter((r) => r.parent_run_id === rec.run_id).map((r) => r.run_id)
  const created = knownChildren.filter((k) => !reusedChildren.includes(k))
  let reusedFrom = rec.reused_from || null
  if (!reusedFrom && reusedChildren.length) {
    const parents = [...new Set(reusedChildren.map((k) => (readJson(join(OUT, k, 'verdict.json')) || {}).parent_run_id).filter(Boolean))]
    reusedFrom = parents.length === 1 ? parents[0] : null
  }
  return {
    runId: rec.run_id, type: rec.research_type, subjects: rec.subjects || [], title: rec.title,
    at: rec.created_at, research: rec.research, delivery: rec.delivery, dq: rec.dq,
    parent: rec.parent_run_id || null,
    children: knownChildren,
    children_created: created,
    reused_from: reusedFrom,
    reused_children: reusedChildren,
    report: rec.report_path, verified: rec.verified, unverified: rec.unverified,
  }
}

function cmdQuery() {
  const subject = arg('--subject') || arg('--code') || arg('--name') || arg('--theme')
  const type = arg('--type')
  const run = arg('--run')
  const delivery = arg('--delivery')
  const dq = arg('--dq')
  const since = arg('--since')
  const until = arg('--until')
  const limit = Number(arg('--limit') || 20)
  let rows = query({ limit: 5000 })
  if (run) rows = rows.filter((r) => r.run_id === run)
  if (subject) rows = rows.filter((r) => (r.subjects || []).some((s) => String(s).includes(subject)) || String(r.title || '').includes(subject))
  if (type) rows = rows.filter((r) => r.research_type === type)
  if (delivery) rows = rows.filter((r) => r.delivery === delivery)
  if (dq) rows = rows.filter((r) => r.dq === dq)
  if (since) rows = rows.filter((r) => String(r.created_at).slice(0, 10) >= since)
  if (until) rows = rows.filter((r) => String(r.created_at).slice(0, 10) <= until)
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  const out = rows.slice(0, limit).map(relations)
  console.log(JSON.stringify({ ok: true, cmd: 'query', filters: { subject, type, run, delivery, dq, since, until, limit }, count: out.length, rows: out }, null, 2))
}

function cmdOpen() {
  const run = arg('--run')
  if (!run) { console.log(JSON.stringify({ ok: false, reason: '需要 --run <runId>' })); process.exit(2) }
  const rec = query({ limit: 5000 }).find((r) => r.run_id === run)
  if (!rec) { console.log(JSON.stringify({ ok: false, reason: 'run 不在归档索引中', run })); process.exit(4) }
  const v = readJson(join(OUT, run, 'verdict.json'))
  const rep = openRun(run)
  const claimsPath = join(STATE, run, 'claims.json')
  const claims = readJson(claimsPath)
  const stateFiles = existsSync(join(STATE, run)) ? readdirSync(join(STATE, run)) : []
  const materials = {
    report: rep.ok ? { available: true, path: rep.path, bytes: rep.bytes } : { available: false, reason: rep.reason },
    verdict: v ? { available: true, path: join(OUT, run, 'verdict.json') } : { available: false, reason: 'verdict.json 缺失' },
    plan: existsSync(join(OUT, run, 'plan.json')) ? { available: true, path: join(OUT, run, 'plan.json') } : { available: false, reason: 'plan.json 未归档' },
    gate: existsSync(join(OUT, run, 'gate.json')) ? { available: true, path: join(OUT, run, 'gate.json') } : { available: false, reason: 'gate.json 未归档' },
    claims: claims ? { available: true, count: claims.length, path: claimsPath } : { available: false, reason: 'state/claims.json 缺失（可能已清理）' },
    p11_facts: stateFiles.filter((f) => f.endsWith('.out.md')).length
      ? { available: true, files: stateFiles.filter((f) => f.endsWith('.out.md')), dir: join(STATE, run) }
      : { available: false, reason: 'state 中间产物缺失（P11 事实无法恢复，仅报告可用）', dir: join(STATE, run) },
    factcheck: v && v.factcheck ? { available: true, tally: v.factcheck.tally } : { available: false, reason: 'verdict 内无 factcheck' },
    children: v
      ? { available: true, runs: (v.children || []).map((c) => c.runId),
        note: (v.children || []).length ? null : '本 run 无子研究（单标的/市场级研究正常）',
        reports: (v.children || []).map((c) => ({ runId: c.runId, report: c.report, exists: c.report ? existsSync(c.report) : false })) }
      : { available: false, reason: 'verdict 缺失，无法判断子研究' },
  }
  const missing = Object.entries(materials).filter(([, m]) => !m.available).map(([k, m]) => `${k}: ${m.reason}`)
  console.log(JSON.stringify({
    ok: true, cmd: 'open', relations: relations(rec),
    original_task: (v || {}).task || rec.title,
    report_preview: rep.ok ? readFileSync(rep.path, 'utf8').split('\n').slice(0, 6).join('\n') : null,
    materials, unavailable: missing,
    note: '只恢复归档中真实存在的材料；缺失项如实标注，不推断内容',
  }, null, 2))
}

/** claim 差异：先精确配对（对象+类型+指标集合），再按指标重叠度模糊配对，最后才判新增/失效 */
function claimDiff(a, b) {
  const load = (rid) => {
    const claims = readJson(join(STATE, rid, 'claims.json')) || []
    const v = readJson(join(OUT, rid, 'verdict.json')) || {}
    const st = new Map((((v.factcheck || {}).results) || []).map((r) => [r.id, r.status]))
    return claims.map((c) => ({
      id: c.id, type: c.type, subject: c.subject || '',
      refs: new Set((c.metric_refs || []).map(String)),
      key: `${c.subject || ''}|${c.type}|${(c.metric_refs || []).slice().sort().join(',')}`,
      text: String(c.claim || ''),
      claim: c.claim, value: num(c.value) ? c.value : null, unit: c.unit || null,
      status: st.get(c.id) || 'unknown',
    }))
  }
  const A = load(a)
  const B = load(b)
  const used = new Set()
  const sim = (x, y) => {
    if (x.subject !== y.subject || x.type !== y.type) return 0
    const inter = [...x.refs].filter((r) => y.refs.has(r)).length
    const union = new Set([...x.refs, ...y.refs]).size || 1
    const jac = inter / union
    const t = x.text.slice(0, 12) === y.text.slice(0, 12) ? 0.3 : 0
    return jac + t
  }
  const out = []
  for (const x of A) {
    let y = B.find((c) => !used.has(c.id) && c.key === x.key)
    if (!y) {
      const cands = B.filter((c) => !used.has(c.id)).map((c) => ({ c, s: sim(x, c) })).filter((z) => z.s >= 0.5).sort((p, q) => q.s - p.s)
      if (cands.length) y = cands[0].c
    }
    if (!y) { out.push({ kind: 'invalidated', id: x.id, claim: x.claim, reason: '新研究未再给出该结论（无可配对结论）' }); continue }
    used.add(y.id)
    const sameVal = (x.value == null && y.value == null) ? true
      : (num(x.value) && num(y.value) && Math.abs(x.value - y.value) <= Math.max(0.01, Math.abs(x.value) * 0.001))
    const good = (s) => s === 'verified'
    let kind = 'unchanged'
    let reason = '状态与数值一致'
    if (x.status !== y.status) {
      if (good(y.status) && !good(x.status)) { kind = 'strengthened'; reason = `证据等级提升：${x.status} → ${y.status}` }
      else if (!good(y.status) && good(x.status)) { kind = 'weakened'; reason = `证据等级下降：${x.status} → ${y.status}` }
      else { kind = 'changed'; reason = `核验状态变化：${x.status} → ${y.status}` }
    }
    if (!sameVal && kind === 'unchanged') { kind = 'changed'; reason = `数值变化：${x.value} → ${y.value}` }
    if (num(x.value) && num(y.value) && Math.sign(x.value) !== Math.sign(y.value) && Math.abs(x.value) > 0.01 && Math.abs(y.value) > 0.01) {
      kind = 'reversed'; reason = `方向反转：${x.value} → ${y.value}`
    }
    out.push({ kind, id: x.id, new_id: y.id, claim: y.claim || x.claim, from: x.value, to: y.value, unit: x.unit || y.unit, reason })
  }
  for (const y of B.filter((c) => !used.has(c.id))) out.push({ kind: 'newly_added', id: y.id, claim: y.claim, to: y.value, unit: y.unit, reason: '新研究新增的结论（无历史对应）' })
  return out
}

function cmdCompare() {
  const runs = (arg('--runs') || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (runs.length < 2) { console.log(JSON.stringify({ ok: false, reason: '需要 --runs a,b' })); process.exit(2) }
  const [a, b] = runs
  const ra = query({ limit: 5000 }).find((r) => r.run_id === a)
  const rb = query({ limit: 5000 }).find((r) => r.run_id === b)
  if (!ra || !rb) { console.log(JSON.stringify({ ok: false, reason: 'run 不在归档中', missing: [!ra ? a : null, !rb ? b : null].filter(Boolean) })); process.exit(4) }
  const sameSubject = JSON.stringify(ra.subjects) === JSON.stringify(rb.subjects)
  const sameType = ra.research_type === rb.research_type
  const cmp = compare(a, b, { limit: 60 })
  const claims = claimDiff(a, b)
  const tally = claims.reduce((m, x) => { m[x.kind] = (m[x.kind] || 0) + 1; return m }, {})
  const dirId = createHash('sha256').update(`${a}|${b}|${Date.now()}`).digest('hex').slice(0, 10)
  const dir = join(OUT, 'history', `compare-${dirId}`)
  mkdirSync(dir, { recursive: true })
  const L = []
  L.push(`# FinSight 历史研究比较：${a} → ${b}`, '')
  L.push(`- 生成时间：${stamp()}`)
  L.push(`- 研究对象一致：${sameSubject ? '是' : '**否**'}（${(ra.subjects || []).join(',')} vs ${(rb.subjects || []).join(',')}）`)
  L.push(`- 研究类型一致：${sameType ? '是' : '**否**'}（${ra.research_type} vs ${rb.research_type}）`)
  L.push(`- 交付：${ra.delivery || '-'} → ${rb.delivery || '-'} ｜ DQ：${ra.dq || '-'} → ${rb.dq || '-'} ｜ 研究：${ra.research || '-'} → ${rb.research || '-'}`)
  L.push('')
  L.push('## 一、指标变化（结构化，非文本拼接）')
  L.push('| 指标 | 旧值 | 新值 | 变化 | 期间 | 判定 |')
  L.push('| :-- | :-- | :-- | :-- | :-- | :-- |')
  for (const c of (cmp.changes || []).slice(0, 40)) {
    L.push(`| ${c.subject}:${c.metric} | ${c.from}${c.unit || ''} | ${c.to}${c.unit || ''} | ${c.rel_pct == null ? '-' : c.rel_pct + '%'} | ${c.period || '-'} | changed |`)
  }
  for (const u of (cmp.unchanged || []).slice(0, 20)) L.push(`| ${u.subject}:${u.metric} | ${u.value} | ${u.value} | 0 | ${u.period || '-'} | unchanged |`)
  for (const x of (cmp.not_comparable || []).slice(0, 20)) {
    L.push(`| ${x.subject}:${x.metric} | ${x.from ?? '-'} | ${x.to ?? '-'} | - | - | not_comparable（${x.reason}） |`)
  }
  L.push('')
  L.push('## 二、结论（Claims）变化')
  L.push(`- 汇总：${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join(' ｜ ') || '无'}`)
  for (const c of claims.filter((x) => x.kind !== 'unchanged').slice(0, 25)) {
    L.push(`- **${c.kind}** ${c.id}${c.new_id && c.new_id !== c.id ? `→${c.new_id}` : ''}：${String(c.claim || '').slice(0, 110)}（${c.reason}${c.from != null || c.to != null ? `；${c.from ?? '-'} → ${c.to ?? '-'}${c.unit || ''}` : ''}）`)
  }
  L.push('')
  L.push('## 三、可比性与限制')
  L.push(`- 指标可比 ${cmp.compared_metrics} 项；不可比 ${(cmp.not_comparable || []).length} 项（单位/期间/缺失）`)
  L.push(`- 仅旧研究有：${cmp.meta?.only_from ?? '-'} 项；仅新研究有：${cmp.meta?.only_to ?? '-'} 项`)
  L.push('- 数据缺失不等于业绩下降；单位/期间不一致的指标不做数值比较（列在不可比）。')
  const report = join(dir, 'report.md')
  writeFileSync(report, L.join('\n'), 'utf8')
  const result = { ok: true, cmd: 'compare', runs: [a, b], sameSubject, sameType,
    delivery: { from: ra.delivery, to: rb.delivery }, research: { from: ra.research, to: rb.research },
    metrics: { compared: cmp.compared_metrics, changes: (cmp.changes || []).length, unchanged: (cmp.unchanged || []).length,
      not_comparable: (cmp.not_comparable || []).length },
    claims: tally, report }
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
  console.log(JSON.stringify(result, null, 2))
}

function cmdContinue() {
  const base = arg('--run')
  const focus = arg('--focus') || '更新最近一期数据'
  if (!base) { console.log(JSON.stringify({ ok: false, reason: '需要 --run <baseRunId>' })); process.exit(2) }
  const rec = query({ limit: 5000 }).find((r) => r.run_id === base)
  if (!rec) { console.log(JSON.stringify({ ok: false, reason: 'base run 不在归档中' })); process.exit(4) }
  const v = readJson(join(OUT, base, 'verdict.json')) || {}
  if (rec.research_type !== 'stock') {
    console.log(JSON.stringify({ ok: false, status: 'not_supported', reason: `续研目前支持个股（stock），当前类型=${rec.research_type}`, base }))
    process.exit(5)
  }
  const code = (rec.subjects || [])[0]
  const task = `沿用 ${base} 的研究框架，重点更新 ${code} 的${focus}`
  const r = spawnSync(process.execPath, [CORE, '--task', task, '--parent', base], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  })
  const line = String(r.stdout || '').trim().split('\n').pop() || ''
  let out = null
  try { out = JSON.parse(line) } catch { out = null }
  console.log(JSON.stringify({
    ok: !!(out && out.runId), cmd: 'continue', base, focus, task,
    new_run: out, exit: r.status, stderr: String(r.stderr || '').slice(-300),
    relation: out ? { parent: base, new_run: out.runId } : null,
  }, null, 2))
}

if (cmd === 'query') cmdQuery()
else if (cmd === 'open') cmdOpen()
else if (cmd === 'compare') cmdCompare()
else if (cmd === 'continue') cmdContinue()
else {
  console.error('用法：history.mjs query|open|compare|continue ...')
  process.exit(2)
}
