/**
 * @brief FinSight 研究档案：自动登记 / 查询 / 打开 / 比较 / 续研 / 重建
 * @details 只用 data/research/<runId>/ 现有产物 + JSONL 索引；不建数据库，不改研究引擎。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, appendFileSync, writeFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { RESEARCH_ROOT, RESEARCH_STATE_ROOT } from '../core/paths/index.mjs'
import { unitOf } from '../verdict/quality.mjs'

const OUT = RESEARCH_ROOT
const ARCH = join(OUT, 'archive')
const INDEX = join(ARCH, 'index.jsonl')
const SCHEMA = join(ARCH, 'schema.json')
const STATE = RESEARCH_STATE_ROOT

function readJSON(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

function ensureArch() {
  if (!existsSync(ARCH)) mkdirSync(ARCH, { recursive: true })
  if (!existsSync(SCHEMA)) {
    writeFileSync(SCHEMA, JSON.stringify({
      version: 1,
      fields: ['run_id', 'research_type', 'subjects', 'title', 'created_at', 'execution', 'research',
        'dq', 'report_path', 'plan_path', 'verdict_path', 'report_files', 'data_period', 'parent_run_id',
        'metric_sources', 'verified', 'unverified', 'partial_reason'],
      note: 'append-only；同一 run_id 幂等；路径限定在 data/research/ 内',
    }, null, 2), 'utf8')
  }
}

/** 从计划/结论中提取研究对象（代码 + 行业名），不猜、不补 */
export function extractSubjects(plan, verdict) {
  const out = new Set()
  const text = JSON.stringify(plan || {})
  for (const m of text.match(/\d{6}\.(?:SH|SZ|BJ)/g) || []) out.add(m)
  for (const i of (plan?.theme?.industries || [])) out.add(String(i))
  for (const o of (plan?.theme?.objects || [])) if (o?.code) out.add(String(o.code))
  for (const s of (verdict?.subjects || [])) if (s) out.add(String(s))
  if (!out.size) for (const m of JSON.stringify(verdict?.task || '').match(/\d{6}\.(?:SH|SZ|BJ)/g) || []) out.add(m)
  return [...out]
}

/** 从各步产物里取「对象|指标」值 + 单位 + 统计期间，供历史比较（只取真实产物） */
export function runMetrics(runId) {
  const dir = join(STATE, runId)
  const out = new Map()
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.out.md'))) {
    const t = readFileSync(join(dir, f), 'utf8')
    const a = t.indexOf('{'), b = t.lastIndexOf('}')
    if (a < 0 || b <= a) continue
    let parsed = null
    try { parsed = JSON.parse(t.slice(a, b + 1)) } catch { /* ignore */ }
    if (!parsed) continue
    const code = (parsed.subject || {}).code || ''
    for (const [, part] of Object.entries(parsed.parts || {})) {
      const ms = (part || {}).metrics || {}
      const period = ms.period || ms.trade_date || ms.date || null
      for (const [k, v] of Object.entries(ms)) {
        if (typeof v !== 'number') continue
        if (['periods', 'periods_range', 'window_days', 'window_rows', 'sample_days', 'requested_rows'].includes(k)) continue
        out.set(`${code || '-'}|${k}`, { subject: code || '-', metric: k, value: v,
          unit: unitOf(k) || null, period: period == null ? null : String(period) })
      }
    }
  }
  return out
}

/** @brief 幂等登记一条研究（同一 run_id 只登记一次） */
export function registerRun(runId, opts = {}) {
  ensureArch()
  if (!runId) return { ok: false, reason: 'no_run_id' }
  const dir = join(OUT, runId)
  const verdict = readJSON(join(dir, 'verdict.json'))
  if (!verdict) return { ok: false, reason: 'verdict_missing' }
  const plan = readJSON(join(dir, 'plan.json')) || {}
  const running = readIndex()
  if (running.some((r) => r.run_id === runId)) return { ok: true, idempotent: true, run_id: runId }
  const type = verdict.report_type || 'stock'
  const q = (verdict.data_quality || {}).grade || null
  const tally = (verdict.factcheck || {}).tally || {}
  const REPORT_FILE_ORDER = ['report.md', 'verdict.json', 'plan.json', 'gate.json', 'factcheck.json', 'data-quality.json']
  const reportFiles = REPORT_FILE_ORDER.filter((name) => existsSync(join(dir, name))).map((name) => {
    try { return { name, bytes: statSync(join(dir, name)).size } } catch { return { name, bytes: 0 } }
  })
  const rec = {
    run_id: runId,
    research_type: type,
    subjects: extractSubjects(plan, verdict),
    children: (verdict.children || []).map((c) => c.runId).filter(Boolean),
    reused_children: (verdict.reused_from || []).filter(Boolean),
    reused_from: (() => {
      const kids = (verdict.reused_from || []).filter(Boolean)
      if (!kids.length) return null
      const parents = [...new Set(kids.map((k) => {
        const v = readJSON(join(OUT, k, 'verdict.json')) || {}
        return v.parent_run_id || null
      }).filter(Boolean))]
      return parents.length === 1 ? parents[0] : null   // 只有来源唯一时才归并，否则 null（不猜）
    })(),
    title: String(verdict.task || plan.task || '').slice(0, 120),
    created_at: verdict.at || new Date().toISOString(),
    execution: verdict.execution_status || null,
    research: verdict.research_status || null,
    delivery: verdict.delivery_status || null,
    dq: q,
    report_path: `data/research/${runId}/report.md`,
    plan_path: `data/research/${runId}/plan.json`,
    verdict_path: `data/research/${runId}/verdict.json`,
    report_files: reportFiles,
    data_period: (verdict.research_detail || {}).data_period || null,
    parent_run_id: opts.parent || verdict.parent_run_id || null,
    metric_sources: verdict.metric_sources || 0,
    verified: tally.verified || 0,
    unverified: tally.unverified || 0,
    partial_reason: ((verdict.research_detail || {}).judged || {}).reasons || [],
  }
  appendFileSync(INDEX, JSON.stringify(rec) + '\n', 'utf8')
  return { ok: true, run_id: runId, record: rec }
}

/**
 * @brief 可观测归档登记：失败时写回 verdict.archive_error / archive 状态 + 错误日志 + stderr
 * @details 修复 D-007：引擎 catch 不再静默吞掉 registerRun 异常；成功路径不改变 verdict 结构。
 */
export function registerRunObservable(runId, opts = {}, verdict = null, verdictPath = null) {
  try {
    const r = registerRun(runId, opts)
    if (!r || r.ok === false) {
      const message = String((r && r.reason) || 'register_failed')
      return reportArchiveError(runId, message, verdict, verdictPath)
    }
    return r
  } catch (e) {
    return reportArchiveError(runId, String((e && e.message) || e), verdict, verdictPath)
  }
}

function reportArchiveError(runId, message, verdict, verdictPath) {
  const at = new Date().toISOString()
  if (verdict && typeof verdict === 'object') {
    verdict.archive_error = message
    verdict.archive = { status: 'failed', run_id: runId, error: message, at }
    if (verdictPath) {
      try { writeFileSync(verdictPath, JSON.stringify(verdict, null, 2), 'utf8') } catch { /* ignore */ }
    }
  }
  try {
    ensureArch()
    appendFileSync(join(ARCH, 'errors.jsonl'), JSON.stringify({ at, run_id: runId, error: message }) + '\n', 'utf8')
  } catch { /* ignore */ }
  try { console.error(JSON.stringify({ archive_error: message, run_id: runId })) } catch { /* ignore */ }
  return { ok: false, error: message, run_id: runId }
}

function readIndex() {
  if (!existsSync(INDEX)) return []
  const seen = new Set()
  const rows = []
  for (const line of readFileSync(INDEX, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s) continue
    let j = null
    try { j = JSON.parse(s) } catch { continue }
    if (!j?.run_id || seen.has(j.run_id)) continue
    seen.add(j.run_id)
    rows.push(j)
  }
  return rows
}

/** 查询：按对象（代码/行业名/主题词）、类型、状态、最近 N 条 */
export function query({ subject, type, status, limit = 10 } = {}) {
  let rows = readIndex()
  if (subject) {
    const k = String(subject)
    rows = rows.filter((r) => (r.subjects || []).some((s) => s === k || s.includes(k)) || String(r.title).includes(k))
  }
  if (type) rows = rows.filter((r) => r.research_type === type)
  if (status) rows = rows.filter((r) => r.research === status || r.execution === status || r.dq === status)
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return rows.slice(0, limit)
}

/** 打开报告：必须命中真实文件，且限定在 data/research 内 */
export function openRun(runId) {
  const p = join(OUT, String(runId || ''), 'report.md')
  if (!resolve(p).startsWith(resolve(OUT) + sep)) return { ok: false, reason: 'path_escape' }
  if (!existsSync(p)) return { ok: false, reason: 'report_missing', path: p }
  return { ok: true, path: p, bytes: readFileSync(p, 'utf8').length }
}

/** 期间归一：20260930 / 2026-09-30 → 20260930（其余原样） */
function normPeriod(p) {
  const m = String(p || '').match(/(\d{4})-?(\d{2})-?(\d{2})/)
  return m ? `${m[1]}${m[2]}${m[3]}` : String(p || '')
}

/** 比较：只比双方都有、且单位/期间/口径一致的指标；不一致的进 not_comparable 并说明原因 */
export function compare(a, b, opts = {}) {
  const ma = runMetrics(a), mb = runMetrics(b)
  const keys = [...ma.keys()].filter((k) => mb.has(k))
  const changes = []
  const notComparable = []
  const unchanged = []
  for (const k of keys) {
    const x = ma.get(k), y = mb.get(k)
    if (!x.unit || !y.unit) { notComparable.push({ subject: x.subject, metric: x.metric, reason: '单位/口径未登记，需人工确认', from: x.value, to: y.value, from_unit: x.unit, to_unit: y.unit }); continue }
    if (x.unit !== y.unit) { notComparable.push({ subject: x.subject, metric: x.metric, reason: '单位不一致', from_unit: x.unit, to_unit: y.unit, from: x.value, to: y.value }); continue }
    if (normPeriod(x.period) !== normPeriod(y.period)) { notComparable.push({ subject: x.subject, metric: x.metric, reason: '统计期间不一致', from_period: x.period, to_period: y.period, from: x.value, to: y.value }); continue }
    if (x.value === y.value) { unchanged.push({ subject: x.subject, metric: x.metric, value: x.value, unit: x.unit, period: x.period }); continue }
    const rel = (Math.abs(x.value) > 1e-9) ? (y.value - x.value) / Math.abs(x.value) : null
    changes.push({ subject: x.subject, metric: x.metric, unit: x.unit, period: x.period,
      from: x.value, to: y.value, delta: Number((y.value - x.value).toFixed(4)),
      rel_pct: rel == null ? null : Number((rel * 100).toFixed(2)) })
  }
  const va = readJSON(join(OUT, a, 'verdict.json')) || {}
  const vb = readJSON(join(OUT, b, 'verdict.json')) || {}
  const onlyFrom = [...ma.keys()].filter((k) => !mb.has(k))
  const onlyTo = [...mb.keys()].filter((k) => !ma.has(k))
  const meta = {
    from: { run_id: a, at: va.at, research: va.research_status, dq: (va.data_quality || {}).grade, verified: (va.factcheck || {}).tally?.verified ?? null, unverified: (va.factcheck || {}).tally?.unverified ?? null },
    to: { run_id: b, at: vb.at, research: vb.research_status, dq: (vb.data_quality || {}).grade, verified: (vb.factcheck || {}).tally?.verified ?? null, unverified: (vb.factcheck || {}).tally?.unverified ?? null },
    only_from: onlyFrom.length,
    only_to: onlyTo.length,
    only_from_metrics: onlyFrom,
    only_to_metrics: onlyTo,
  }
  const comparable = changes.length + unchanged.length
  return { ok: comparable > 0, compared_metrics: comparable, common_metrics: keys.length,
    changes: changes.slice(0, opts.limit || 40),
    unchanged: unchanged.slice(0, opts.limit || 20),
    not_comparable: notComparable.slice(0, opts.limit || 40),
    meta }
}

/** 重建索引：扫描 data/research/<runId>/verdict.json，幂等、不删不改原始产物 */
export function rebuild() {
  ensureArch()
  const before = readIndex().length
  const nonRuns = new Set(['archive', 'state', 'ingest', 'replay', 'history', 'p9'])
  const dirs = readdirSync(OUT, { withFileTypes: true }).filter((d) => d.isDirectory() && !nonRuns.has(d.name)).map((d) => d.name)
  const added = []
  const skipped = []
  for (const d of dirs) {
    const v = readJSON(join(OUT, d, 'verdict.json'))
    if (!v) { skipped.push(d); continue }
    const r = registerRun(d)
    if (r.ok && !r.idempotent) added.push(d)
  }
  return { ok: true, before, after: readIndex().length, added, skipped }
}

function fmt(rows) {
  return rows.map((r) => `${r.created_at}｜${r.research_type}｜${(r.subjects || []).join(',') || '-'}｜exec ${r.execution}｜res ${r.research}｜dq ${r.dq}｜${r.run_id}\n    ${r.report_path}`).join('\n')
}

// CLI
const argv = process.argv.slice(2)
const has = (f) => argv.includes(`--${f}`)
const val = (f) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : null }

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('driver/archive/archive.mjs')) {
  if (has('rebuild')) console.log(JSON.stringify(rebuild(), null, 1))
  else if (has('list')) {
    const rows = query({ subject: val('subject'), type: val('type'), status: val('status'), limit: Number(val('limit') || 10) })
    console.log(`命中 ${rows.length} 条\n` + fmt(rows))
  } else if (has('open')) {
    const r = openRun(val('open'))
    console.log(r.ok ? `报告：${r.path}（${r.bytes} 字符）` : `打开失败：${r.reason}`)
  } else if (has('compare')) {
    const r = compare(val('a'), val('b'))
    console.log(JSON.stringify(r, null, 1))
  } else if (has('register')) {
    console.log(JSON.stringify(registerRun(val('register'), { parent: val('parent') }), null, 1))
  } else {
    console.log('用法：--rebuild | --list [--subject x] [--type t] [--status s] [--limit n] | --open <runId> | --compare --a <id> --b <id> | --register <runId>')
  }
}
