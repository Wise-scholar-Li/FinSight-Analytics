#!/usr/bin/env node
/**
 * @file multi.mjs
 * @brief 多股对比研究（FIN-R8）：每只股票独立研究（独立 runId / 报告 / 归档），再生成统一口径比较矩阵与综合报告。
 * @details
 *   复用：core.execute / core.deliver（个股 P11+P12+质量四件套+归档）、quality.checkClaims、archive.registerRun。
 *   只新增：多股任务组织、指标对齐、比较矩阵、综合结论与父子关联。
 * @usage
 *   node aios-core/multi.mjs --task "对比宁德时代、美的集团的盈利能力与现金流"
 *   node aios-core/multi.mjs --task "..." --dry        # 只解析标的，不执行
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ask, deliver, execute, gate, stockPlan } from '../stock/core.mjs'
import { registerRunObservable } from '../../archive/archive.mjs'
import { RESEARCH_ROOT, RESEARCH_STATE_ROOT } from '../../core/paths/index.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const VENV_PY = process.platform === 'win32' ? join(ROOT, '.venv', 'Scripts', 'python.exe') : join(ROOT, '.venv', 'bin', 'python')
const COMPILED_PY = join(ROOT, 'runtime', 'python', 'finsight-py.exe')
const PY = process.env.FINSIGHT_PY || (existsSync(COMPILED_PY) ? COMPILED_PY : (existsSync(VENV_PY) ? VENV_PY : (process.platform === 'win32' ? 'python' : 'python3')))
if (!process.env.FINSIGHT_ROOT) process.env.FINSIGHT_ROOT = ROOT
if (!process.env.FINSIGHT_PY && existsSync(PY)) process.env.FINSIGHT_PY = PY
const STATE = RESEARCH_STATE_ROOT
const OUT = RESEARCH_ROOT
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (k) => process.argv.includes(k)
const stamp = () => new Date().toISOString()

/** 比较指标表：只在「同定义 / 同单位」时比较；N/A 不进入分母 */
const METRICS = [
  { key: 'revenue', label: '营业收入', unit: '元' },
  { key: 'operate_profit', label: '营业利润', unit: '元' },
  { key: 'net_profit', label: '归母净利润', unit: '元' },
  { key: 'roe', label: 'ROE', unit: '%' },
  { key: 'gross_margin', label: '毛利率', unit: '%' },
  { key: 'net_margin', label: '净利率', unit: '%' },
  { key: 'debt_ratio', label: '资产负债率', unit: '%' },
  { key: 'ocf_yi', label: '经营现金流', unit: '亿元' },
  { key: 'capex_yi', label: '资本开支', unit: '亿元' },
  { key: 'fcf_yi', label: '自由现金流', unit: '亿元' },
  { key: 'pe_ttm', label: 'PE(TTM)', unit: '倍' },
  { key: 'pb', label: 'PB', unit: '倍' },
]
const DIMS = [
  { dim: 'financial', label: '财务（营收/利润/现金流）' },
  { dim: 'valuation', label: '估值' },
  { dim: 'moneyflow', label: '资金流' },
]

/** 解析全部标的（复用 analysis_plan.parse_goal，不另建分类器） */
function resolveObjects(task) {
  const out = execFileSync(PY, ['driver/calculation/py/multi_objects.py', task], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    maxBuffer: 16 * 1024 * 1024
  })
  return JSON.parse(String(out))
}

/** 从多股目标里取研究维度文字（"对比A、B的盈利能力" → "盈利能力"） */
function aspectOf(task) {
  const m = String(task).match(/的([^的]{2,})$/)
  if (m) return m[1].replace(/[。?？!！\s]+$/, '')
  return String(task).replace(/^(请|帮我|麻烦)?\s*(对比|比较|相比)\s*/, '').replace(/^[\s\S]*?的/, '')
}

/** 每只股票的独立研究结果（runId + 报告 + 指标 + 覆盖率状态） */
function runOne(obj, aspect, aggId) {
  const goal = `分析 ${obj.code}（${obj.name || obj.code}）的${aspect}`
  const plan = stockPlan(goal)
  const g = gate(goal, plan)
  if (g.verdict !== 'PASS') return { obj, goal, gate: g, failed: 'gate:' + (g.findings || []).join('；') }
  const rid = createHash('sha256').update(`${goal}${obj.code}${Date.now()}`).digest('hex').slice(0, 12)
  return (async () => {
    const ex = await execute(plan, rid, goal)
    ex.__parent = aggId
    const d = deliver(goal, plan, g, ex, rid)
    const vj = JSON.parse(readFileSync(d.verdict, 'utf8'))
    // 指标与覆盖率：直接读该 child 的 P11 产物（真实数值，不做二次加工）
    let parts = {}
    try { parts = JSON.parse(readFileSync(join(STATE, rid, 's1.out.md'), 'utf8')).parts || {} } catch { parts = {} }
    return { obj, goal, gate: g, runId: rid, state: d.state, report: d.report, verdict: d.verdict, vj, parts }
  })()
}

/** 统一口径取值（共同最新报告期；无共同期则各自最新并披露） */
const GROUP_OF = {
  revenue: 'income', operate_profit: 'income', net_profit: 'income',
  roe: 'fina', gross_margin: 'fina', net_margin: 'fina',
  debt_ratio: 'balance', ocf_yi: 'cashflow', capex_yi: 'cashflow', fcf_yi: 'cashflow',
  pe_ttm: 'valuation', pb: 'valuation',
}

function compareValues(codes) {
  const out = execFileSync(PY, ['driver/calculation/py/compare_values.py', codes.join(',')], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    maxBuffer: 16 * 1024 * 1024
  })
  return JSON.parse(String(out))
}

function cellOf(parts, key) {
  for (const [mod, part] of Object.entries(parts || {})) {
    const m = (part && part.metrics) || {}
    if (!(key in m)) continue
    const cov = (part.coverage || []).find((e) => e.metric === key)
    return {
      value: typeof m[key] === 'number' ? m[key] : null,
      period: m.period || m.latest_trade_date || null,
      status: cov ? cov.status : (typeof m[key] === 'number' ? 'valid' : 'missing'),
      module: mod,
      evidence: ((part.evidence || [])[0] || {}).file || null,
    }
  }
  return { value: null, period: null, status: 'not_applicable', module: null, evidence: null }
}

function fmt(v, unit) {
  if (v == null) return '-'
  if (unit === '元') return (v / 1e8).toFixed(2) + ' 亿元'
  return Number.isInteger(v) ? v : Number(v.toFixed(2))
}

/** 比较矩阵 + 可比性判定 + 综合结论（数值取自共同报告期，全部指向 child runId） */
function buildMatrix(children, cmp) {
  const rows = []
  const naMap = (cmp && cmp.not_applicable) || {}
  for (const mt of METRICS) {
    const g = ((cmp && cmp.groups) || {})[GROUP_OF[mt.key]] || {}
    const cells = children.map((c) => {
      const isNA = (naMap[c.obj.code] || []).includes(mt.key)
      const raw = isNA ? null : (((g.values || {})[c.obj.code] || {})[mt.key])
      return {
        code: c.obj.code, name: c.obj.name, runId: c.runId,
        value: typeof raw === 'number' ? raw : null,
        period: g.period || null,
        status: isNA ? 'not_applicable' : (typeof raw === 'number' ? 'valid' : 'missing'),
        module: null, evidence: null,
      }
    })
    const numeric = cells.filter((x) => typeof x.value === 'number')
    const na = cells.filter((x) => x.status === 'not_applicable')
    const missing = cells.filter((x) => x.status !== 'not_applicable' && typeof x.value !== 'number')
    const comparable = numeric.length >= 2
    const periodMismatch = !g.aligned
    let best = null
    let worst = null
    if (comparable) {
      const sorted = [...numeric].sort((a, b) => b.value - a.value)
      best = sorted[0]
      worst = sorted[sorted.length - 1]
    }
    rows.push({
      metric: mt.key, label: mt.label, unit: mt.unit, cells, period: g.period || null,
      comparable, numeric: numeric.length,
      not_applicable: na.map((x) => x.code),
      missing: missing.map((x) => x.code),
      period_mismatch: periodMismatch,
      periods: periodMismatch ? [...new Set(cells.map((x) => x.period).filter(Boolean))] : [g.period],
      best: best ? { code: best.code, value: best.value, runId: best.runId } : null,
      worst: worst ? { code: worst.code, value: worst.value, runId: worst.runId } : null,
    })
  }
  return rows
}

/** 综合分析维度（顺序即报告顺序） */
const SYN_SECTIONS = [
  ['profitability', '盈利能力'],
  ['quality', '盈利质量'],
  ['growth', '成长能力'],
  ['cashflow', '现金流'],
  ['risk', '财务风险'],
  ['valuation', '估值'],
]

/** 证据集：矩阵指标 + 各子研究的已核验结论（综合判断只能引用这两类真实对象） */
function buildEvidence(children) {
  const out = []
  for (const c of children) {
    let claims = []
    try { claims = JSON.parse(readFileSync(join(STATE, c.runId, 'claims.json'), 'utf8')) || [] } catch { claims = [] }
    const res = ((c.vj || {}).factcheck || {}).results || []
    const okIds = new Set(res.filter((r) => r.status === 'verified').map((r) => r.id))
    const f = (c.parts || {}).per_stock_fundamental || {}
    const fm = f.metrics || {}
    out.push({
      code: c.obj.code, name: c.obj.name, runId: c.runId,
      delivery: (c.vj || {}).delivery_status || 'UNKNOWN',
      research: (c.vj || {}).research_status || 'UNKNOWN',
      dq: ((c.vj || {}).data_quality || {}).grade || null,
      coverage: ((c.vj || {}).coverage || {}).avg_coverage,
      coverage_gaps: (((c.vj || {}).coverage || {}).below_full || []).map((x) => `${x.metric}:${x.coverage}%`),
      growth: { revenue_yoy: fm.revenue_yoy ?? null, profit_yoy: fm.profit_yoy ?? null },
      price: (() => { const p = cellOf(c.parts, 'close_last'); return { value: p.value, period: p.period } })(),
      claims: claims.filter((x) => okIds.has(x.id)).map((x) => ({
        id: `${c.runId}:${x.id}`, type: x.type, claim: x.claim, value: x.value ?? null,
        unit: x.unit ?? null, metric_refs: x.metric_refs || [],
      })),
    })
  }
  return out
}

/** 综合分析：模型推理 + 引用校验（引用不成立 → 降为 unknown，不进结论） */
async function synthesize(task, rows, ev, align, freshness) {
  const allowed = new Set()
  for (const r of rows) for (const c of r.cells) if (c.status === 'valid') allowed.add(`${c.code}:${r.metric}`)
  for (const e of ev) {
    if (e.growth.revenue_yoy != null) allowed.add(`${e.code}:revenue_yoy`)
    if (e.growth.profit_yoy != null) allowed.add(`${e.code}:profit_yoy`)
    for (const cl of e.claims) allowed.add(cl.id)
  }
  const matrix = rows.map((r) => ({
    metric: r.metric, label: r.label, unit: r.unit, period: r.period,
    values: Object.fromEntries(r.cells.map((c) => [c.code, c.status === 'not_applicable' ? 'N/A' : (typeof c.value === 'number' ? c.value : 'MISSING')])),
    comparable: r.comparable, not_applicable: r.not_applicable, missing: r.missing, period_mismatch: r.period_mismatch,
  }))
  const comparableRows = rows.filter((r) => r.comparable && !r.period_mismatch)
  const coverageIncomplete = ev.some((e) => (e.coverage != null && e.coverage < 100) || (e.coverage_gaps || []).length > 0)
  const input = {
    task, aligned_periods: align, price_freshness: freshness,
    comparison_scope: {
      comparable_metrics: comparableRows.map((r) => r.metric),
      coverage_incomplete: coverageIncomplete,
      note: coverageIncomplete ? '存在覆盖率不足/缺口，本报告不是完整比较；结论必须限定到已覆盖且可比的具体指标' : '覆盖完整',
    },
    companies: ev.map((e) => ({ code: e.code, name: e.name, runId: e.runId, delivery: e.delivery,
      dq: e.dq, coverage: e.coverage, coverage_gaps: e.coverage_gaps, growth: e.growth, price: e.price,
      verified_claims: e.claims.slice(0, 12) })),
    matrix,
    allowed_refs: [...allowed].slice(0, 400),
  }
  const system = [
    '你是 FinSight 多股综合研究器（只输出 JSON）。',
    '输出结构：{"summary":"一句话总体判断","sections":[{"key":"profitability|quality|growth|cashflow|risk|valuation","items":[{"text":"判断","refs":["ref"],"kind":"fact|calc|infer|unknown"}]}],"strengths":{"代码":[{"text":"优势","refs":["ref"]}]},"weaknesses":{"代码":[{"text":"弱点","refs":["ref"]}]},"conclusion":"综合结论","limitations":["限制"]}',
    '六个 section 必须全部给出；每个至少有 1 条 item（确实无证据才写 kind=unknown 并说明缺什么）。',
    '硬规则：',
    '1) 不得只复述极值；必须解释差异（每条 ≥2 个 refs，或 1 个 ref 但说明另一侧为 N/A/MISSING）。',
    '2) 单项指标不得判定公司整体优劣；不得给统一投资排名；不得把相关性写成因果。',
    '3) N/A = 口径不适用，MISSING = 数据缺失；两者都不得当作 0 或"经营差"。',
    '4) period_mismatch=true 的指标不得横向比较。',
    '5) 只能引用 allowed_refs 中的字符串（矩阵指标=代码:指标，结论=子run:结论号）；证据不足写 kind=unknown 并说明缺什么。',
    '6) 银行等特殊财务结构必须说明不可比原因（如无毛利率口径）。',
    '7) strengths/weaknesses 每一项也必须是 {text, refs}，refs 规则同上；不允许编造任何数值或结论编号。',
    '8) 若 price_freshness.status=stale，必须在 summary 明确写"估值行情非最新：截至 <data_asof>，落后 <lag_trading_days> 个交易日"，不得称当前估值。',
    '9) 禁止使用"整体优于/全面优于/全面强于/整体强于"等总体排名措辞；结论必须限定到已覆盖且可比的具体指标（如"在已覆盖的 ROE/毛利率/FCF/负债率上"），并说明覆盖不足时不是完整比较。',
    '10) 不同业务结构（如电池 vs 整车+电池）的指标差异要提示业务模式差异，不能单独判定经营优劣。',
  ].join('\n')
  try {
    const j = await ask(system, `研究任务：${task}\n\n结构化输入（真实矩阵 + 子研究事实 + 允许引用）：\n${JSON.stringify(input).slice(0, 24000)}`, 180000)
    const sections = []
    let invalid = 0
    let kept = 0
    const unknown = []
    const qualify = (s) => String(s || '')
      .replace(/整体优于/g, '在已覆盖的可比指标上优于')
      .replace(/全面优于/g, '在已覆盖的可比指标上优于')
      .replace(/整体强于/g, '在已覆盖的可比指标上强于')
      .replace(/全面强于/g, '在已覆盖的可比指标上强于')
    for (const key of SYN_SECTIONS.map((x) => x[0])) {
      const sec = (j.sections || []).find((s) => s && s.key === key) || { items: [] }
      const items = []
      for (const it of sec.items || []) {
        const refs = (it.refs || []).filter((r) => allowed.has(String(r)))
        invalid += (it.refs || []).length - refs.length
        if (!refs.length) { unknown.push(`${it.text}（无有效引用，降级 unknown）`); continue }
        items.push({ text: qualify(String(it.text || '')).slice(0, 400), refs, kind: ['fact', 'calc', 'infer', 'unknown'].includes(it.kind) ? it.kind : 'infer' })
        kept += 1
      }
      sections.push({ key, items })
    }
    const normList = (v) => {
      const out = {}
      for (const [code, arr] of Object.entries(v || {})) {
        const items = []
        for (const it of Array.isArray(arr) ? arr : []) {
          const text = typeof it === 'string' ? it : String(it.text || '')
          const refs = (typeof it === 'string' ? [] : (it.refs || [])).filter((r) => allowed.has(String(r)))
          if (!refs.length) { unknown.push(`${code} 优势/弱点缺有效引用：${String(text).slice(0, 80)}`); continue }
          items.push({ text: qualify(String(text)).slice(0, 300), refs })
        }
        if (items.length) out[code] = items
      }
      return out
    }
    // 模型漏项时的确定性兜底（只用真实数值与允许引用，不编造）
    const growthFallback = () => {
      const rowsG = ev.filter((e) => e.growth.revenue_yoy != null || e.growth.profit_yoy != null)
      if (!rowsG.length) return null
      const text = '同比增速：' + rowsG.map((e) => `${e.code} 营收 ${e.growth.revenue_yoy == null ? 'N/A' : e.growth.revenue_yoy + '%'}、净利 ${e.growth.profit_yoy == null ? 'N/A' : e.growth.profit_yoy + '%'}`).join('；')
      const refs = rowsG.flatMap((e) => [
        e.growth.revenue_yoy != null ? `${e.code}:revenue_yoy` : null,
        e.growth.profit_yoy != null ? `${e.code}:profit_yoy` : null,
      ].filter(Boolean))
      return refs.length ? { text, refs, kind: 'fact' } : null
    }
    const qualityFallback = () => {
      const fcf = rows.find((r) => r.metric === 'fcf_yi')
      const ocf = rows.find((r) => r.metric === 'ocf_yi')
      if (!fcf || !ocf) return null
      const parts = []
      const refs = []
      for (const c of fcf.cells) {
        const o = ocf.cells.find((x) => x.code === c.code) || {}
        if (typeof c.value === 'number' && typeof o.value === 'number' && o.value !== 0) {
          parts.push(`${c.code} FCF/OCF ${((c.value / o.value) * 100).toFixed(1)}%`)
          refs.push(`${c.code}:fcf_yi`, `${c.code}:ocf_yi`)
        }
      }
      return parts.length ? { text: `现金转化（FCF/经营现金流）：${parts.join('；')}`, refs: [...new Set(refs)], kind: 'calc' } : null
    }
    const ensure = (key, item) => {
      const sec = sections.find((s) => s.key === key)
      if (sec && !sec.items.length && item && item.refs.length) sec.items.push(item)
    }
    ensure('growth', growthFallback())
    ensure('quality', qualityFallback())
    return {
      status: 'ok', sections, invalid_refs: invalid, kept_items: sections.reduce((a, s) => a + s.items.length, 0),
      summary: qualify(String(j.summary || '')).slice(0, 500),
      conclusion: qualify(String(j.conclusion || '')).slice(0, 800),
      strengths: normList(j.strengths), weaknesses: normList(j.weaknesses),
      limitations: [...(j.limitations || []), ...unknown].slice(0, 12),
      model: process.env.FINSIGHT_PLAN_MODEL || 'deepseek-chat',
    }
  } catch (e) {
    return { status: 'failed', error: String(e.message || e).slice(0, 200), sections: [], limitations: [], strengths: {}, weaknesses: {} }
  }
}

/** 统一缺口事实：矩阵 + 子研究覆盖 + 综合限制同一来源，供 §七/§八 共用 */
function buildGapFacts(rows, children, syn) {
  const na = rows.filter((r) => r.not_applicable.length).map((r) => `${r.label}（${r.not_applicable.join(',')}）`)
  const missing = rows.filter((r) => r.missing.length).map((r) => `${r.label}（${r.missing.join(',')}）`)
  const period = rows.filter((r) => r.period_mismatch).map((r) => `${r.label}（${r.periods.join(' / ')}）`)
  const coverage = children.map((c) => {
    const cov = ((c.vj || {}).coverage) || {}
    const below = (cov.below_full || [])
      .filter((x) => x.coverage == null || x.coverage < 100)
      .map((x) => `${x.metric} ${x.coverage == null ? '-' : x.coverage + '%'}`)
    if (cov.avg_coverage == null && !below.length) return null
    if ((cov.avg_coverage != null && cov.avg_coverage < 100) || below.length) {
      return `${c.obj.code}（均值 ${cov.avg_coverage == null ? '-' : cov.avg_coverage + '%'}；${below.join('、') || '部分指标覆盖不足'}）`
    }
    return null
  }).filter(Boolean)
  const limitations = [...((syn && syn.limitations) || [])].map(String).filter(Boolean)
  return { na, missing, period, coverage, limitations }
}

function renderReport({ task, aggId, objects, children, rows, aspect, syn, delivery, globalPeriod, valuationPeriod, freshness, gapFacts }) {
  const L = []
  L.push(`# FinSight 多股对比研究报告：${task}`, '')
  L.push(`- run: \`${aggId}\` ｜ 时间: ${stamp()} ｜ 研究维度: ${aspect}`)
  L.push(`- 标的: ${children.map((c) => `${c.obj.name || '-'}(${c.obj.code})`).join('、')}（${children.length} 只，各自独立研究）`)
  const deliveries = children.map((c) => (c.vj && c.vj.delivery_status) || 'UNKNOWN')
  L.push(`- **交付状态：${delivery}** ｜ 子研究交付: ${children.map((c) => `${c.obj.code}=${(c.vj || {}).delivery_status || 'UNKNOWN'}`).join(' ｜ ')}`)
  if (freshness && freshness.status && freshness.status !== 'unknown') {
    L.push(`- **数据时效（估值行情）**：${freshness.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${freshness.note}（估值计算日 ${valuationPeriod || '-'}；财务报告期 ${globalPeriod || '-'}，两者分开）`)
  }
  L.push('')

  L.push('## 一、各标的独立研究（独立 runId / 报告 / 归档）')
  L.push('| 标的 | 代码 | runId | 执行 | 研究 | 交付 | 覆盖率均值 | 价格快照 | 独立报告 |')
  L.push('| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |')
  for (const c of children) {
    const price = cellOf(c.parts, 'close_last')
    const cov = (c.vj && c.vj.coverage) || {}
    L.push(`| ${c.obj.name || '-'} | ${c.obj.code} | \`${c.runId}\` | ${c.state} | ${(c.vj || {}).research_status || '-'} | **${(c.vj || {}).delivery_status || '-'}** | ${cov.avg_coverage == null ? '-' : cov.avg_coverage + '%'} | ${price.value == null ? 'PRICE_UNAVAILABLE' : `${price.value}（${price.period}）`} | \`data/research/${c.runId}/report.md\` |`)
  }
  L.push('')
  L.push(globalPeriod
    ? `> ⚠️ 子报告为各自最新报告期，可能与矩阵统一财务期 **${globalPeriod}** 不同；横向对比以第二节矩阵为准。`
    : '> ⚠️ 子报告为各自最新报告期；矩阵各指标行按各自共同期取值，期间见各格。')
  L.push('## 二、统一口径比较矩阵')
  L.push('| 指标（单位） | ' + children.map((c) => `${c.obj.name || c.obj.code}（${c.runId}）`).join(' | ') + ' | 可比性 |')
  L.push('| :-- | ' + children.map(() => ':--').join(' | ') + ' | :-- |')
  for (const r of rows) {
    const cs = r.cells.map((x) => (typeof x.value === 'number'
      ? `${fmt(x.value, r.unit)}${x.period ? `（${x.period}）` : ''}`
      : (x.status === 'not_applicable' ? 'N/A' : '—')))
    const why = []
    if (!r.comparable) why.push(`可比值 ${r.numeric}/${r.cells.length}`)
    if (r.not_applicable.length) why.push(`N/A:${r.not_applicable.join(',')}`)
    if (r.missing.length) why.push(`缺：${r.missing.join(',')}`)
    if (r.period_mismatch) why.push(`期间不一致:${r.periods.join('/')}`)
    L.push(`| ${r.label}（${r.unit}） | ${cs.join(' | ')} | ${why.join('；') || '可比'} |`)
  }
  L.push('')
  L.push(globalPeriod
    ? `> 对齐口径：四张财务报表统一取共同报告期 **${globalPeriod}**（所有标的均有的最新共同期）；估值取最近交易日 ${[...new Set(rows.filter((r) => r.metric === 'pe_ttm' || r.metric === 'pb').map((r) => r.period).filter(Boolean))].join('/') || '-'}。`
    : `> 对齐口径：各指标组独立取共同最新期 ${[...new Set(rows.map((r) => r.period).filter(Boolean))].join(' / ') || '-'} —— **跨表期间不一致**（无四表全局共同期），跨行比较需看各格期间。`)
  L.push('> 规则：仅当指标定义/单位一致且 ≥2 个标的有数值时才比较；`N/A` 为口径不适用（不进分母）；`—` 为数据缺失；期间不一致只并列展示，不做环比。')
  L.push('')

  L.push('## 三、指标极值（机械排序，不构成综合判断）')
  let n = 0
  for (const r of rows) {
    if (!r.comparable || r.period_mismatch) continue
    if (r.best.value === r.worst.value) continue
    n += 1
    L.push(`${n}. **${r.label}**：最高 ${r.best.code} ${fmt(r.best.value, r.unit)} ／ 最低 ${r.worst.code} ${fmt(r.worst.value, r.unit)}（来源 \`${r.best.runId}\` / \`${r.worst.runId}\`）`)
  }
  if (!n) L.push('- 无可比且期间一致的数值指标，暂不出横向结论（见第二节可比性列）')
  L.push('')

  L.push('## 四、综合研究判断（模型推理 + 引用校验）')
  if (!syn || syn.status !== 'ok') {
    L.push(`- ⚠️ 综合判断不可用：${(syn && syn.error) || '未执行'}（矩阵与子研究结论仍然有效，见第二/三节）`)
  } else {
    if (syn.summary) L.push(`> ${syn.summary}`, '')
    for (const key of SYN_SECTIONS.map((x) => x[0])) {
      const sec = (syn.sections || []).find((s) => s.key === key)
      const label = (SYN_SECTIONS.find((x) => x[0] === key) || [key, key])[1]
      L.push(`### ${label}`)
      const items = (sec && sec.items) || []
      if (!items.length) { L.push('- 证据不足，未形成判断（见第七节限制）'); L.push(''); continue }
      items.forEach((it, i) => {
        L.push(`${i + 1}. ${it.text}`)
        L.push(`   - 引用：${it.refs.map((r) => `\`${r}\``).join('、')} ｜ 类型：${it.kind}`)
      })
      L.push('')
    }
  }

  L.push('## 五、各公司优势与弱点')
  const codes = children.map((c) => c.obj.code)
  const fmtList = (arr) => (arr && arr.length
    ? arr.map((x) => `${x.text}（${x.refs.map((r) => `\`${r}\``).join('、')}）`).join('；')
    : '证据不足')
  for (const code of codes) {
    const nm = (children.find((c) => c.obj.code === code) || {}).obj.name || code
    const s = (((syn && syn.strengths) || {})[code]) || []
    const w = (((syn && syn.weaknesses) || {})[code]) || []
    L.push(`- **${nm}（${code}）**`)
    L.push(`  - 优势：${fmtList(s)}`)
    L.push(`  - 弱点：${fmtList(w)}`)
  }
  L.push('')

  L.push('## 六、综合研究结论')
  L.push(`- ${(syn && syn.conclusion) || '证据不足，未形成综合结论'}`)
  L.push('')

  L.push('## 七、不可比与缺口披露')
  const gf = gapFacts || buildGapFacts(rows, children, syn)
  L.push(`- 矩阵口径不适用：${gf.na.length ? gf.na.join('；') : '无'}`)
  L.push(`- 矩阵数据缺失：${gf.missing.length ? gf.missing.join('；') : '无'}`)
  L.push(`- 矩阵期间不一致：${gf.period.length ? gf.period.join('；') : '无'}`)
  L.push(`- 指标覆盖缺口：${gf.coverage.length ? gf.coverage.join('；') : '无'}`)
  L.push(`- 其他已披露限制：${gf.limitations.length ? gf.limitations.join('；') : '无'}`)
  L.push('- 说明：以上缺口事实与第四节综合判断、第八节、比较矩阵及子研究 Verdict 同源；存在覆盖/缺失时本报告不构成完整比较；N/A 不等于 0，缺失不等于经营差。')
  L.push('')

  L.push('## 八、数据质量与证据限制')
  for (const c of children) {
    const v = c.vj || {}
    const cov = v.coverage || {}
    L.push(`- ${c.obj.code}：交付 ${v.delivery_status || '-'} ｜ DQ ${((v.data_quality || {}).grade) || '-'} ｜ 覆盖率 ${cov.avg_coverage == null ? '-' : cov.avg_coverage + '%'} ｜ 核验 ${JSON.stringify((v.factcheck || {}).tally || {})}`)
  }
  L.push(`- 覆盖缺口：${gf.coverage.length ? gf.coverage.join('；') : '无'}`)
  if (syn && syn.status === 'ok') {
    L.push(`- 综合判断：有效引用 ${syn.kept_items} 条 ｜ 无效引用 ${syn.invalid_refs} 处（无效引用已剔除，不进入结论）`)
    for (const l of gf.limitations) L.push(`  - 限制：${l}`)
  }
  L.push('- 估值口径：PE(TTM)/PB 取最近交易日快照；财务指标取共同报告期，跨周期不做环比。')
  L.push('')

  L.push('## 九、关联与追溯')
  for (const c of children) {
    L.push(`- ${c.obj.code}：run \`${c.runId}\` ｜ 结果 \`data/research/${c.runId}/verdict.json\` ｜ 报告 \`data/research/${c.runId}/report.md\` ｜ parent=\`${aggId}\``)
  }
  L.push(`- 综合报告：\`data/research/${aggId}/report.md\`；综合 verdict：\`data/research/${aggId}/verdict.json\``)
  L.push('')
  L.push('## 十、限制')
  L.push('- 综合判断基于共同报告期的比较矩阵与各子研究的已核验结论；未核验/矛盾结论不进入综合判断。')
  L.push('- 结构性差异（如银行无毛利率）以 N/A 排除，不强行对齐，也不参与排名。')
  L.push('- 综合结论不含预测；个股结论与证据见各子报告 Claims 段。')
  L.push('')
  return L.join('\n')
}

/** 复用已生成的子研究（--reuse）：只重建矩阵与综合判断，不重跑个股研究 */
function loadChild(runId) {
  const vd = join(OUT, runId, 'verdict.json')
  if (!existsSync(vd)) return null
  const vj = JSON.parse(readFileSync(vd, 'utf8'))
  let parts = {}
  try { parts = JSON.parse(readFileSync(join(STATE, runId, 's1.out.md'), 'utf8')).parts || {} } catch { parts = {} }
  const code = (vj.subjects || [])[0] || null
  const name = (((parts || {}).market_perf || {}).metrics || {}).name || code
  return { obj: { code, name }, runId, state: vj.execution_status, report: join(OUT, runId, 'report.md'),
    verdict: vd, vj, parts }
}

async function main() {
  const task = arg('--task')
  if (!task) { console.error('用法：--task "对比A、B、C的..." [--dry]'); process.exit(2) }
  let meta
  try { meta = resolveObjects(task) } catch (e) { console.log(JSON.stringify({ ok: false, error: String(e.message || e) })); process.exit(3) }
  const objs = meta.objects || []
  if (has('--dry')) { console.log(JSON.stringify({ ok: true, dry: true, subject_type: meta.subject_type, objects: objs })); process.exit(0) }
  if (objs.length < 2) {
    console.log(JSON.stringify({ ok: false, status: 'need_more_objects', objects: objs, note: '多股对比至少需要 2 个可解析的真实标的' }))
    process.exit(4)
  }

  const aspect = aspectOf(task) || '盈利能力与现金流'
  const aggId = createHash('sha256').update(`${task}${Date.now()}`).digest('hex').slice(0, 12)
  const children = []
  const reuse = (arg('--reuse') || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (reuse.length) {
    for (const rid of reuse) {
      const c = loadChild(rid)
      if (c) children.push(c)
    }
    if (children.length < 2) {
      console.log(JSON.stringify({ ok: false, status: 'reuse_failed', note: '可复用的子研究不足 2 个' }))
      process.exit(4)
    }
  } else {
    for (const o of objs) {
      const c = await runOne(o, aspect, aggId)
      children.push(c)
    }
  }
  const okChildren = children.filter((c) => c.runId)
  let cmp = { groups: {}, not_applicable: {} }
  try { cmp = compareValues(okChildren.map((c) => c.obj.code)) } catch { /* 取值失败 → 矩阵按缺失处理 */ }
  const rows = buildMatrix(okChildren, cmp)
  const ev = buildEvidence(okChildren)
  const align = [...new Set(rows.map((r) => r.period).filter(Boolean))]
  const freshness = (cmp && cmp.freshness) || null
  const syn = await synthesize(task, rows, ev, align, freshness)
  const dels = children.map((c) => ((c.vj || {}).delivery_status) || 'BLOCKED')
  let delivery = dels.includes('BLOCKED') ? 'BLOCKED'
    : dels.includes('PARTIAL') ? 'PARTIAL'
      : dels.includes('PASS_WITH_WARNINGS') ? 'PASS_WITH_WARNINGS' : 'PASS'
  if (syn.status !== 'ok' && delivery === 'PASS') delivery = 'PASS_WITH_WARNINGS'
  const globalPeriod = (cmp && cmp.global_financial_period) || null
  const valuationPeriod = (cmp && cmp.valuation_period) || null
  const gapFacts = buildGapFacts(rows, okChildren, syn)
  const body = renderReport({ task, aggId, objects: objs, children: okChildren, rows, aspect, syn, delivery, globalPeriod, valuationPeriod, freshness, gapFacts })

  const outDir = join(OUT, aggId)
  mkdirSync(outDir, { recursive: true })
  const report = join(outDir, 'report.md')
  writeFileSync(report, body, 'utf8')

  const execution = children.every((c) => c.state === 'FULL') ? 'FULL' : (children.some((c) => c.state) ? 'PARTIAL' : 'BLOCKED')
  // 统一交付契约：多股 DQ = 子研究 DQ 的最差等级（此前缺失，Archive dq 为 null）
  const rank = { FAIL: 3, WARN: 2, PASS: 1 }
  const childGrades = children.map((c) => ((c.vj || {}).data_quality || {}).grade).filter(Boolean)
  const dqGrade = childGrades.length ? childGrades.sort((a, b) => (rank[b] || 0) - (rank[a] || 0))[0] : null
  const verdict = {
    task, run: aggId, report_type: 'multi', subjects: objs.map((o) => o.code),
    execution_status: execution,
    // FIN-V1-P1 状态语义对齐 fin-review-policy §4.1：目标覆盖 FULL ↔ delivery 为 PASS/PASS_WITH_WARNINGS（且综合判断成功）；
    // 之前写成 delivery==='PASS'→FULL，导致 PASS_WITH_WARNINGS 永远 research=PARTIAL，与其他引擎/策略不一致。
    research_status: delivery === 'BLOCKED' ? 'BLOCKED' : ((delivery === 'PARTIAL' || syn.status !== 'ok') ? 'PARTIAL' : 'FULL'),
    delivery_status: delivery,
    data_quality: { grade: dqGrade, note: '多股 DQ = 子研究 DQ 最差等级' },
    children: children.map((c) => ({ code: c.obj.code, name: c.obj.name, runId: c.runId || null, report: c.report || null,
      delivery: (c.vj || {}).delivery_status || 'BLOCKED', gate: (c.gate || {}).verdict || null })),
    matrix: { rows: rows.length, comparable: rows.filter((r) => r.comparable).length,
      not_applicable: rows.filter((r) => r.not_applicable.length).length,
      period_mismatch: rows.filter((r) => r.period_mismatch).length },
    alignment: {
      global_financial_period: globalPeriod,
      valuation_period: valuationPeriod,
      periods: [...new Set(rows.map((r) => r.period).filter(Boolean))],
      aligned_groups: Object.entries((cmp && cmp.groups) || {}).filter(([, g]) => g.aligned).map(([k]) => k),
      not_applicable: (cmp && cmp.not_applicable) || {},
    },
    facts: { valuation_asof: valuationPeriod, freshness },
    coverage: { children: children.length, with_children_ok: okChildren.length },
    gap_facts: gapFacts,
    reused_from: reuse.length ? reuse : null,
    synthesis: {
      status: syn.status, error: syn.error || null, model: syn.model || null,
      kept_items: syn.kept_items || 0, invalid_refs: syn.invalid_refs || 0,
      sections: (syn.sections || []).map((s) => ({ key: s.key, items: s.items.length })),
      summary: syn.summary || null, conclusion: syn.conclusion || null,
      limitations: syn.limitations || [],
    },
    report, at: stamp()
  }
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8')
  registerRunObservable(aggId, {}, verdict, join(outDir, 'verdict.json'))

  console.log(JSON.stringify({ ok: delivery !== 'BLOCKED', runId: aggId, delivery, children: verdict.children,
    matrix: verdict.matrix, report, verdict: join(outDir, 'verdict.json') }))
  process.exit(delivery === 'BLOCKED' ? 3 : 0)
}

if ((process.argv[1] || '').replace(/\\/g, '/').endsWith('driver/engines/multi/multi.mjs')) main()
