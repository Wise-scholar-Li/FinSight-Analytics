/**
 * @brief Research Quality：数据质量 + 事实核验 + 计算校验 + 证据校验（确定性）
 * @details 只读真实产物（stock-analyze 输出 JSON + evidence 文件），不使用 LLM 自证。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const FINITE = (v) => typeof v === 'number' && Number.isFinite(v)

/** 从 evidence 引用解析真实文件路径并读行数 */
export function evidenceHealth(root, refs, limit = 3) {
  const out = []
  for (const ref of (refs || []).slice(0, limit)) {
    // 派生指标（模块内计算，无独立文件）：不判失败，标注口径
    if (/^derived$/i.test(String(ref).trim())) {
      out.push({ ref, ok: true, rows: 0, reason: '派生计算（无独立文件）', path: null })
      continue
    }
    // 外部提供方引用（如 eastmoney:...）：无可校验文件，按「提供方可追溯」通过，且不参与重复行抽样
    if (!/^ingest:/.test(String(ref)) && /^[A-Za-z][\w.-]*:(?![/\\])/.test(String(ref))) {
      out.push({ ref, ok: true, rows: 0, reason: '外部提供方（不做文件校验）', path: null })
      continue
    }
    const isIngest = /^ingest:/.test(String(ref))
    const rawRef = String(ref).replace(/^ingest:/, '')
    const cands = isIngest
      ? [
          join(root, 'data', 'research', 'ingest', rawRef),
          join(root, 'data', 'research', 'ingest', `${rawRef}.jsonl`),
          join(root, 'data', 'market', rawRef),
          join(root, 'data', 'financial', rawRef)
        ]
      : [join(root, rawRef), join(root, 'data', rawRef)]
    const hit = cands.find((p) => existsSync(p))
    if (!hit) { out.push({ ref, ok: false, reason: '文件不存在' }); continue }
    let rows = 0
    try {
      if (hit.endsWith('.jsonl')) rows = readFileSync(hit, 'utf8').split('\n').filter((l) => l.trim()).length
      else rows = readdirSync(hit).length
    } catch { rows = -1 }
    out.push({ ref, ok: rows > 0, rows, path: hit })
  }
  return out
}

/** 指标身份字段（不是指标值，多源采集时跳过） */
const IDENTITY_KEYS = new Set(['ts_code', 'code', 'name', 'industry', 'period', 'date', 'trade_date',
  'periods', 'periods_range', 'coverage_note'])

/** 已知单位表：只登记可确定者；未登记 → null，按「口径未知」处理，不参与冲突裁决 */
const UNIT_BY_METRIC = {
  pe: '倍', pb: '倍', ps: '倍', pe_ttm: '倍', ps_ttm: '倍',
  roe: '%', roa: '%', gross_margin: '%', net_margin: '%', roe_yoy: '%', profit_yoy: '%',
  dividend_yield: '%', pct_chg: '%', adv_ratio: '%',
  close: '元', amount_yi: '亿元', total_mv_yi: '亿元', circ_mv_yi: '亿元', net_mf_amount_yi: '亿元'
}

/** 相对容差：按单位族区分，不对全指标机械套用同一阈值 */
const TOLERANCE_BY_UNIT = { '%': 0.02, '倍': 0.05, '亿元': 0.01, '元': 0.01 }
const DEFAULT_TOLERANCE = 0.05

/**
 * @brief 采集多源指标（在聚合/覆盖之前保留来源）
 * @details 每个 dep 产物按 parts[能力] 展开，保留 subject/value/unit/source/period/granularity。
 */
export function collectMetricSources(depResults) {
  const out = []
  for (const dep of depResults || []) {
    let j
    try { j = JSON.parse(readFileSync(dep.file, 'utf8')) } catch { continue }
    const subj = j.subject || {}
    const subject = subj.code || subj.name || '-'
    for (const [mod, v] of Object.entries(j.parts || {})) {
      const m = (v || {}).metrics || {}
      const period = m.period || m.trade_date || m.date || null
      const gran = typeof (v || {}).granularity === 'string'
        ? v.granularity
        : ((v || {}).granularity || {}).available || null
      const srcFile = ((v || {}).evidence || []).map((e) => e && e.file).filter(Boolean)[0] || `capability:${mod}`
      for (const [k, val] of Object.entries(m)) {
        if (IDENTITY_KEYS.has(k) || !FINITE(val)) continue
        out.push({
          metric_key: k, subject, value: val, unit: UNIT_BY_METRIC[k] ?? null,
          source: srcFile, capability: mod, period, granularity: gran
        })
      }
    }
  }
  return out
}

/** 相对偏差（两侧同时为 0 视为一致） */
function relDiff(a, b) {
  const x = Math.abs(a), y = Math.abs(b)
  const m = Math.max(x, y)
  return m === 0 ? 0 : Math.abs(a - b) / m
}

/**
 * @brief 同口径冲突检测（纯函数，无 I/O）
 * @details 比较前提全部相同才判数值：对象 / 指标 / 期间 / 粒度；单位必须已知且相同。
 *          单位未知或不同 → 归入 skipped（不可直接比较），不误判 contradicted。
 */
export function detectConflicts(sources) {
  const groups = new Map()
  for (const s of sources || []) {
    const key = [s.subject, s.metric_key, s.period || '-', s.granularity || '-'].join('|')
    const g = groups.get(key)
    if (g) g.push(s); else groups.set(key, [s])
  }
  const conflicts = []
  const skipped = []
  for (const [, rows] of groups) {
    if (rows.length < 2) continue
    for (let i = 0; i < rows.length; i++) {
      for (let k = i + 1; k < rows.length; k++) {
        const a = rows[i], b = rows[k]
        if (a.capability === b.capability) continue
        if (a.unit !== b.unit) {
          skipped.push({ metric: a.metric_key, subject: a.subject, period: a.period, reason: `单位不同（${a.unit} vs ${b.unit}），不可直接比较` })
          continue
        }
        if (a.unit === null) {
          skipped.push({ metric: a.metric_key, subject: a.subject, period: a.period, reason: '单位/口径未知，不参与冲突裁决' })
          continue
        }
        const tol = TOLERANCE_BY_UNIT[a.unit] ?? DEFAULT_TOLERANCE
        const r = relDiff(a.value, b.value)
        if (r <= tol) continue
        conflicts.push({
          metric: a.metric_key, subject: a.subject, period: a.period, unit: a.unit,
          a: { value: a.value, source: a.source, capability: a.capability },
          b: { value: b.value, source: b.source, capability: b.capability },
          rel_diff: Number(r.toFixed(4)), tolerance: tol,
          reason: `同对象/同期间/同单位两源偏差 ${(r * 100).toFixed(2)}% > 容差 ${(tol * 100).toFixed(0)}%`
        })
      }
    }
  }
  return { conflicts, skipped }
}

/** 数据质量：完整性/时效/单位/粒度/重复/来源 */
export function checkDataQuality(root, depResults) {
  const checks = []
  let totalMetrics = 0
  for (const dep of depResults || []) {
    let j
    try { j = JSON.parse(readFileSync(dep.file, 'utf8')) } catch { continue }
    const code = (j.subject || {}).code || '-'
    for (const [mod, v] of Object.entries(j.parts || {})) {
      const m = (v || {}).metrics || {}
      const keys = Object.keys(m)
      totalMetrics += keys.length
      const st = (v || {}).status
      const stGrade = st === 'ok' ? 'PASS' : (st === 'blocked' || st === 'skipped' || st === 'degraded' ? 'WARN' : 'FAIL')
      checks.push({ id: `${code}:${mod}:status`, grade: stGrade, note: `模块状态=${st}` })
      checks.push({ id: `${code}:${mod}:fields`, grade: keys.length >= 3 ? 'PASS' : 'WARN', note: `字段数=${keys.length}` })
      const nonFinite = keys.filter((k) => m[k] != null && typeof m[k] === 'number' && !FINITE(m[k]))
      checks.push({ id: `${code}:${mod}:numeric`, grade: nonFinite.length ? 'FAIL' : 'PASS', note: nonFinite.length ? `非法数值=${nonFinite.join(',')}` : '数值均为有限数' })
      const period = m.period || m.trade_date || m.date || null
      checks.push({ id: `${code}:${mod}:period`, grade: period ? 'PASS' : 'WARN', note: period ? `口径=${period}` : '未提供统计口径' })
      const gran = (v || {}).granularity
      const granNote = typeof gran === 'string'
        ? `粒度=${gran}`
        : `required=${gran?.required} available=${gran?.available} match=${gran?.match}`
      const granGrade = typeof gran === 'string'
        ? (/per_stock|aggregate/.test(gran) ? 'PASS' : 'WARN')
        : (gran?.required && gran?.available ? (gran.match ? 'PASS' : 'WARN') : 'WARN')
      checks.push({ id: `${code}:${mod}:granularity`, grade: granGrade, note: granNote })
      const evRefs = [...new Set(((v || {}).evidence || []).map((e) => e?.file).filter(Boolean))]
      const evh = evidenceHealth(root, evRefs, evRefs.length || 3)
      checks.push({ id: `${code}:${mod}:evidence`, grade: evh.every((x) => x.ok) ? 'PASS' : 'FAIL', note: evh.map((x) => `${x.ref}${x.ok ? `(${x.rows}行)` : `(${x.reason})`}`).join(' ') || '无证据引用' })
      // 重复行检测（仅 jsonl，抽样首 2000 行）
      const f0 = evh.find((x) => x.path && x.path.endsWith('.jsonl'))
      if (f0) {
        try {
          const lines = readFileSync(f0.path, 'utf8').split('\n').filter(Boolean).slice(0, 2000)
          const uniq = new Set(lines)
          const dupRate = lines.length ? (lines.length - uniq.size) / lines.length : 0
          checks.push({ id: `${code}:${mod}:duplicate`, grade: dupRate < 0.05 ? 'PASS' : 'WARN', note: `重复率=${(dupRate * 100).toFixed(2)}%（样本${lines.length}）` })
        } catch { /* ignore */ }
      }
    }
  }
  const grade = worstGrade(checks.map((c) => c.grade))
  return { grade, checks, metricCount: totalMetrics }
}

/** 指标单位（供报告渲染；未知返回空串） */
export function unitOf(k) { return UNIT_BY_METRIC[k] || '' }

/**
 * @brief 计算类 claim 的最小复核（只覆盖已有确定性公式，不做通用数学引擎）
 * @details 支持：① FCF = OCF - Capex（亿元）② Capex/OCF（%）
 * @return {{state:'PASS'|'CONFLICT'|'NEEDS_REVIEW', formula?:string, computed?:number, claim?:number, inputs?:object, tol?:number, reason?:string}}
 */
export function recheckCalcClaim(c, metricVals) {
  // 指标命名空间：优先取「本 claim 所属标的」的限定键，避免多标的时被其他对象的同名指标覆盖
  const pick = (k) => {
    const q = c.subject ? metricVals.get(`${c.subject}:${k}`) : null
    if (q != null) return q
    return metricVals.get(k)
  }
  const refs = new Set((c.metric_refs || []).map(bareMetric))
  const unit = String(c.unit || '')
  const claim = typeof c.value === 'number' ? c.value : null
  if (claim == null) return { state: 'NEEDS_REVIEW', reason: 'claim 未给出数值（作者已声明无法计算）' }

  const tolOf = (v) => (Math.abs(v) <= 1 ? 0.05 : Math.max(0.01, Math.abs(v) * 0.001))
  const cmp = (tag, formula, computed, inputs, outUnit) => {
    if (outUnit && unit && outUnit !== unit) return null
    if (!FINITE(computed)) return null
    // 容差必须覆盖 claim 自身的显示精度（31.5 vs 31.4592 属四舍五入，不是矛盾）
    const dec = (String(Math.abs(claim)).split('.')[1] || '').length
    const roundTol = dec === 0 ? 0.5 : 0.5 * Math.pow(10, -dec)
    const tol = Math.max(tolOf(computed), roundTol)
    const diff = Math.abs(computed - claim)
    return { tag, state: diff <= tol ? 'PASS' : 'CONFLICT', formula,
      computed: Number(computed.toFixed(4)), claim, inputs, tol, diff: Number(diff.toFixed(4)) }
  }

  const ocf = pick('ocf_yi')
  const capex = pick('capex_yi')
  const fcf = pick('fcf_yi')

  // 同一组引用可能有多个成立口径（FCF/OCF、CapEx/OCF、FCF=OCF−CapEx）：
  // 必须**逐个口径复算**，任一命中即 PASS —— 不能只套一个公式就把正确结论判成矛盾。
  const cands = []
  if (FINITE(ocf) && FINITE(fcf) && refs.has('ocf_yi') && refs.has('fcf_yi')) {
    cands.push(cmp('fcf', 'fcf_yi / ocf_yi * 100', (fcf / ocf) * 100, { fcf_yi: fcf, ocf_yi: ocf }, '%'))
  }
  if (FINITE(ocf) && FINITE(capex) && refs.has('ocf_yi') && refs.has('capex_yi')) {
    cands.push(cmp('capex', 'capex_yi / ocf_yi * 100', (capex / ocf) * 100, { capex_yi: capex, ocf_yi: ocf }, '%'))
  }
  if (FINITE(ocf) && FINITE(capex) && refs.has('ocf_yi') && refs.has('capex_yi') && refs.has('fcf_yi')) {
    cands.push(cmp('fcf_abs', 'fcf_yi = ocf_yi - capex_yi', ocf - capex, { ocf_yi: ocf, capex_yi: capex, fcf_yi: fcf }, '亿元'))
  }
  const valid = cands.filter(Boolean)
  const pass = valid.find((x) => x.state === 'PASS')
  if (pass) return { ...pass, candidates: valid.map(({ tag, state, formula, computed }) => ({ tag, state, formula, computed })) }
  if (valid.length) {
    const best = valid.slice().sort((a, b) => a.diff - b.diff)[0]
    return { ...best, state: 'CONFLICT', candidates: valid.map(({ tag, state, formula, computed }) => ({ tag, state, formula, computed })) }
  }
  // ③ 排序/对比类：正文按顺序列出多个引用指标的取值，且单调 → 复算值集与单调性
  const refVals = [...refs].map((r) => pick(r)).filter((v) => typeof v === 'number' && FINITE(v))
  const numsInText = (String(c.claim).match(/(?<![A-Za-z])-?\d+(?:\.\d+)?/g) || []).map(Number)
  if (refVals.length >= 2 && numsInText.length >= 2) {
    const close = (n) => refVals.some((v) => Math.abs(v - n) <= Math.max(0.05, Math.abs(v) * 0.002))
    const allMatch = numsInText.every(close)
    const desc = numsInText.every((n, i) => i === 0 || numsInText[i - 1] >= n - 1e-9)
    const asc = numsInText.every((n, i) => i === 0 || numsInText[i - 1] <= n + 1e-9)
    if (allMatch && (desc || asc)) {
      return { state: 'PASS', formula: `排序复算（${desc ? '降序' : '升序'}值集一致）`,
        computed: claim, claim, inputs: { refs: refVals, listed: numsInText }, tol: 0 }
    }
    // 极值类表述（"高于/最高/最大"）：claim 取值应等于引用集的最大（或最小）值
    const text = String(c.claim)
    const mx = Math.max(...refVals)
    const mn = Math.min(...refVals)
    const near = (target) => Math.abs(claim - target) <= Math.max(0.05, Math.abs(target) * 0.002)
    if (/(高于|大于|最高|最大|领先)/.test(text) && near(mx)) {
      return { state: 'PASS', formula: '极值复算（claim=引用最大值）',
        computed: mx, claim, inputs: { refs: refVals }, tol: 0 }
    }
    if (/(低于|小于|最低|最小|落后)/.test(text) && near(mn)) {
      return { state: 'PASS', formula: '极值复算（claim=引用最小值）',
        computed: mn, claim, inputs: { refs: refVals }, tol: 0 }
    }
  }
  return { state: 'NEEDS_REVIEW', reason: '无可用复核公式（现有确定性公式未覆盖该 claim）' }
}

/** 指标名去限定：`300750.SZ:roe` → `roe`（兼容 P12 直接输出限定键的情况） */
function bareMetric(r) {
  const s = String(r || '')
  const i = s.indexOf(':')
  return (i > 0 && /^\d{6}\.(?:SH|SZ|BJ)$/.test(s.slice(0, i))) ? s.slice(i + 1) : s
}

/** 期间归一：20260930 / 2026-09-30 → 20260930（其余原样） */
function normPeriod(p) {
  const m = String(p || '').match(/(\d{4})-?(\d{2})-?(\d{2})/)
  return m ? `${m[1]}${m[2]}${m[3]}` : String(p || '')
}

/** 引用是否属于该标的：claim 带股票代码时，指标必须能在该代码的限定键下解析 */
function refSubjectOk(c, ref, metricVals) {
  const subj = String((c && c.subject) || '')
  if (!/^\d{6}\.(?:SH|SZ|BJ)$/.test(subj)) return true
  const b = bareMetric(ref)
  if (String(ref).startsWith(`${subj}:`)) return true
  return metricVals.has(`${subj}:${b}`) || !metricVals.has(b)
}

/** 引用错配的自动识别：claim 的数值等于本标的下**其他**指标 → 说明是引用列错，不是事实相反 */
function explainByOtherMetric(c, metricVals) {
  if (typeof c.value !== 'number' || !FINITE(c.value)) return null
  const subj = String(c.subject || '')
  if (!subj) return null
  const refs = new Set((c.metric_refs || []).map(bareMetric))
  const tol = Math.abs(c.value) <= 1 ? 0.05 : Math.max(0.01, Math.abs(c.value) * 0.002)
  for (const [k, v] of metricVals) {
    if (!k.startsWith(`${subj}:`)) continue
    if (typeof v !== 'number' || !FINITE(v)) continue
    const name = k.slice(subj.length + 1)
    if (refs.has(name)) continue
    if (Math.abs(v - c.value) <= tol) return { metric: name, value: v }
  }
  return null
}

/** 语义成对指标（用于校验"谁高谁低"的表述方向） */
const COMPARE_PAIRS = [
  { hi: 'gross_margin', hiWord: '毛利率', lo: 'net_margin', loWord: '净利率' },
  { hi: 'revenue_yoy', hiWord: '营收', lo: 'profit_yoy', loWord: '利润' },
  { hi: 'roe', hiWord: 'roe', lo: 'net_margin', loWord: '净利率' },
]
const HIGHER_WORDS = /高于|大于|快于|超过|多于/
const LOWER_WORDS = /低于|小于|慢于|不及|少于/
const CORRECTION_WORDS = /实际|但|然而|不过|应为|应该是|修正|更正|正确|实则|而是|不等于|并非/

/** 抽取成对比较事件（按出现顺序，逐子句判断方向） */
function compareEvents(text, p) {
  const positions = []
  const re = new RegExp(`${p.hiWord}|${p.loWord}`, 'g')
  let m
  while ((m = re.exec(text))) positions.push({ word: m[0], idx: m.index })
  const events = []
  for (let i = 0; i + 1 < positions.length; i++) {
    const a = positions[i]
    const b = positions[i + 1]
    if (a.word === b.word) continue
    const between = text.slice(a.idx + a.word.length, b.idx)
    const cmp = HIGHER_WORDS.test(between) ? 'higher' : (LOWER_WORDS.test(between) ? 'lower' : null)
    if (!cmp) continue
    // 断言：前一个词相对后一个词是更高还是更低
    const assertsHiOverLo = (a.word === p.hiWord) === (cmp === 'higher')
    events.push({ idx: a.idx, assertsHiOverLo })
  }
  return events
}

/**
 * 方向校验（FIN-R20 修正）：
 * - 逐"比较事件"判断，而不是看整段关键词；
 * - 明确纠正（"实际/但/应为…" + 正确方向或复述真实值）→ 不判矛盾；
 * - 同一段既说对又说错且无纠正词 → 含糊（unknown），不硬判矛盾；
 * - 仍保留错误方向且无纠正 → contradicted。
 */
function directionIssue(c, metricVals) {
  const text = String(c.claim || '')
  if (!(HIGHER_WORDS.test(text) || LOWER_WORDS.test(text))) return null
  const subj = String(c.subject || '')
  const get = (k) => (subj && metricVals.get(`${subj}:${k}`) != null) ? metricVals.get(`${subj}:${k}`) : metricVals.get(k)
  for (const p of COMPARE_PAIRS) {
    const a = get(p.hi)
    const b = get(p.lo)
    if (typeof a !== 'number' || typeof b !== 'number') continue
    const events = compareEvents(text, p)
    if (!events.length) continue
    const truth = a >= b
    const wrong = events.filter((e) => e.assertsHiOverLo !== truth)
    if (!wrong.length) continue
    const right = events.filter((e) => e.assertsHiOverLo === truth)
    const corrected = wrong.every((w) => {
      const after = text.slice(w.idx)
      if (!CORRECTION_WORDS.test(after)) return false
      const ci = after.search(CORRECTION_WORDS)
      const tail = after.slice(ci)
      const rightAfter = right.some((r) => r.idx > w.idx)
      const restated = [a, b].some((v) => {
        const s = String(Math.abs(v))
        const head = s.includes('.') ? s.slice(0, s.indexOf('.') + 2) : s
        return tail.includes(head)
      })
      return rightAfter || restated
    })
    if (corrected) continue
    const pairText = `${p.hiWord}=${a}、${p.loWord}=${b}`
    if (!right.length) return { kind: 'wrong', note: `方向与数据相反：${pairText}` }
    return { kind: 'ambiguous', note: `同一表述前后矛盾（既称更高又称更低）：${pairText}` }
  }
  return null
}

/** 可用性校验：声称"无法给出/缺少/未提供"，但引用指标或明确指标组确有数值 → 不一致（降级 unknown） */
const AVAIL_GROUPS = [
  {
    re: /(缺少|无|没有|未提供|未给出|无法给出|无法获得|不可得)\s*(当前)?(的)?\s*(估值倍数|估值数据|估值指标|PE[_\s-]?TTM|PB\b|PS[_\s-]?TTM|市盈率|市净率|市销率)|(PE[_\s-]?TTM|PB\b|PS[_\s-]?TTM|估值倍数)[^。；\n]{0,30}(未提供|未给出|缺失|没有数据|无数据|无法获得)/i,
    metrics: ['pe_ttm', 'pb', 'ps_ttm', 'pe_pct_self', 'ps_pct_self'],
    label: '估值指标',
  },
]
function availabilityIssue(c, metricVals) {
  const text = String(c.claim || '')
  if (!/无法给出|无法确认|无法获得|无法量化|不可得|缺少|缺失|没有提供|未提供|未给出/.test(text)) return null
  const subj = String(c.subject || '')
  const valOf = (k) => {
    const v = (subj && metricVals.get(`${subj}:${k}`) != null) ? metricVals.get(`${subj}:${k}`) : metricVals.get(k)
    return (typeof v === 'number' && Number.isFinite(v)) ? v : null
  }
  for (const g of AVAIL_GROUPS) {
    if (!g.re.test(text)) continue
    const hit = g.metrics.map((k) => [k, valOf(k)]).find(([, v]) => v != null)
    if (hit) return `可用性不一致：结论称「${text.slice(0, 40)}」但输入已提供${g.label} ${hit[0]}=${hit[1]}`
  }
  // 兜底仅针对「直接声称该指标缺失」：必须缺失词与指标名相邻，避免把
  // 「缺少同行可比公司估值倍数/更长历史窗口」误判为「缺少自身 pe_ttm」。
  const missing = '(?:缺少|缺失|未提供|未给出|没有提供|无法提供)'
  const hit = (c.metric_refs || []).map(bareMetric).find((k) => {
    if (valOf(k) == null) return false
    const token = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(
      `${missing}[^。；\\n]{0,4}${token}(?![A-Za-z0-9_])|${token}(?![A-Za-z0-9_])[^。；\\n]{0,8}(?:未提供|未给出|缺失|没有数据|无数据|无法获得)`,
      'i'
    ).test(text)
  })
  return hit ? `可用性不一致：结论称「${text.slice(0, 40)}」但输入指标 ${hit} 有真实数值` : null
}

/** 事实核验：逐条 claim 定性（含同口径多源冲突裁决） */
export function checkClaims(claims, depResults, opts = {}) {
  const metricVals = new Map()
  const metricPeriod = new Map()
  const addPeriod = (key, period) => {
    if (!period) return
    if (!metricPeriod.has(key)) metricPeriod.set(key, new Set())
    metricPeriod.get(key).add(String(period))
  }
  const rawConflictIdx = new Map()
  const FIELD2METRIC = { roe: 'roe', grossprofit_margin: 'gross_margin', netprofit_margin: 'net_margin', debt_to_assets: 'debt_ratio' }
  for (const dep of depResults || []) {
    let j
    try { j = JSON.parse(readFileSync(dep.file, 'utf8')) } catch { continue }
    const code = (j.subject || {}).code || ''
    for (const [, v] of Object.entries(j.parts || {})) {
      const period = (v || {}).metrics && ((v.metrics.period) || (v.metrics.trade_date) || (v.metrics.date))
      for (const [k, val] of Object.entries((v || {}).metrics || {})) {
        metricVals.set(k, val)
        if (period && !IDENTITY_KEYS.has(k) && FINITE(val)) addPeriod(k, period)
        if (code) {
          metricVals.set(`${code}:${k}`, val)
          if (period && !IDENTITY_KEYS.has(k) && FINITE(val)) addPeriod(`${code}:${k}`, period)
        }
      }
      // 原始数据层未裁决冲突：引用该指标的结论 → source_conflict（不作确定性结论）
      for (const rc of (v || {}).data_conflicts || []) {
        if (rc.status !== 'unresolved') continue
        for (const f of rc.fields || []) {
          const m = FIELD2METRIC[f] || f
          rawConflictIdx.set(m, rc)
          if (code) rawConflictIdx.set(`${code}:${m}`, rc)
        }
      }
    }
  }
  const sources = opts.sources || collectMetricSources(depResults)
  const { conflicts, skipped } = detectConflicts(sources)
  const conflictIndex = new Map()
  for (const c of conflicts) conflictIndex.set(`${c.subject}:${c.metric}`, c)
  const judgeOne = (c) => {
    const refs = c.metric_refs || []
    // 多标的时同名指标会互相覆盖：先按 claim 所属标的取限定键（refs 也可能是 `代码:指标`）
    const bare = refs.map(bareMetric)
    const pickV = (r) => {
      const b = bareMetric(r)
      return (c.subject && metricVals.has(`${c.subject}:${b}`))
        ? metricVals.get(`${c.subject}:${b}`)
        : metricVals.get(b)
    }
    const vals = refs.map(pickV).filter((x) => x != null)
    // 期间对齐按**被引用指标各自的期间**判定（subject 级 period 会被其他模块覆盖，不能当唯一口径）
    const refPeriods = bare.flatMap((b) => {
      const ps = new Set([...(metricPeriod.get(`${c.subject}:${b}`) || []), ...(metricPeriod.get(b) || [])])
      return [...ps].filter((p) => p && !String(p).includes('~')).map((p) => ({ r: b, p }))
    })
    const periodBad = !!(c.period && refPeriods.length
      && !refPeriods.some((x) => normPeriod(x.p) === normPeriod(c.period)))
    const badPeriodRef = periodBad ? refPeriods[0] : null
    const numericClaim = c.type === 'fact' || c.type === 'calc'
    const badRef = numericClaim ? bare.find((b) => !refSubjectOk(c, b, metricVals)) : null
    let status = 'not_applicable'
    let note = ''
    if (badRef) {
      return { id: c.id, type: c.type, subject: c.subject, status: 'unknown',
        note: `引用对象不符：${badRef} 不属于 ${c.subject}（引用失效 → 降级，不作矛盾判定）` }
    }
    if (numericClaim && periodBad) {
      return { id: c.id, type: c.type, subject: c.subject, status: 'unknown',
        note: `引用期间不符：claim ${c.period} ≠ ${badPeriodRef.r} 的期间 ${badPeriodRef.p}（引用失效 → 降级，不作矛盾判定）` }
    }
    if (c.type === 'fact') {
      const hits = bare.map((b) => conflictIndex.get(b) || conflictIndex.get(`${c.subject}:${b}`)).filter(Boolean)
      const rawHits = bare.map((b) => rawConflictIdx.get(`${c.subject}:${b}`) || rawConflictIdx.get(b)).filter(Boolean)
      if (hits.length || rawHits.length) {
        status = 'source_conflict'
        const parts = []
        if (hits.length) parts.push(hits.map((h) => `${h.metric} 两源冲突：${h.a.source}=${h.a.value} vs ${h.b.source}=${h.b.value}（偏差 ${(h.rel_diff * 100).toFixed(2)}%）`).join('；'))
        for (const rc of rawHits) parts.push(`入库冲突（期间 ${rc.period || '-'}）：${rc.reason || '无锚字段可裁决，整组排除'}`)
        note = parts.join('；') + '；来源冲突未裁决 → 该结论不作确定性交付'
      } else {
        const ok = (c.evidence_refs || []).length > 0 && refs.length > 0 && vals.length === refs.length
        status = ok ? 'verified' : 'unverified'
        note = ok ? '指标与证据均命中' : '缺证据或指标不可解析'
      }
    } else if (c.type === 'calc') {
      if (c.value == null) {
        return { id: c.id, type: c.type, subject: c.subject, status: 'not_applicable',
          note: '计算类声明未给出数值（不做复算，保留为研究限制）' }
      }
      const rc = recheckCalcClaim(c, metricVals)
      if (rc.state === 'PASS') {
        status = 'verified'
        note = `复算一致：${rc.formula} = ${rc.computed}（claim ${rc.claim}，容差 ${rc.tol}）`
      } else if (rc.state === 'CONFLICT') {
        const alt = explainByOtherMetric(c, metricVals)
        if (alt) {
          status = 'unknown'
          note = `引用错配（不作矛盾）：claim 数值≈${alt.metric}=${alt.value}，但引用指标 ${refs.join('/')} 不支撑该结论 → 需修正引用`
        } else {
          status = 'contradicted'
          note = `复算不一致：${rc.formula} = ${rc.computed} ≠ claim ${rc.claim}（差 ${rc.diff} > 容差 ${rc.tol}）`
        }
      } else if (refs.length && vals.length === refs.length) {
        // 无确定性公式：保留原有「数值可由引用指标复算命中」启发式，仅作弱验证
        const numsInClaim = (String(c.claim).match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
        const cands = []
        for (let i = 0; i < vals.length; i++) for (let k = 0; k < vals.length; k++) {
          if (i !== k && FINITE(vals[i]) && FINITE(vals[k]) && vals[i] !== 0 && vals[k] !== 0) {
            const r1 = vals[k] / vals[i]
            const r2 = vals[i] / vals[k]
            // 同时给出比值与百分比两种口径（68.4% 与 0.684 都算命中）；引用值本身也作为候选（claim 复述已引用指标）
            cands.push(Math.abs(vals[i] - vals[k]), Math.abs(r1), Math.abs(r2), Math.abs(r1 * 100), Math.abs(r2 * 100), Math.abs(vals[i]))
          }
        }
        const tol = (x) => Math.abs(x) <= 1 ? 0.02 : 0.05 * Math.abs(x)
        const hit = numsInClaim.some((n) => cands.some((cand) => Math.abs(cand - n) <= tol(n)))
        status = hit ? 'verified' : 'unverified'
        note = hit ? '数值可由引用指标复算命中' : `需人工复核：${rc.reason}`
      } else {
        status = c.value == null ? 'not_applicable' : 'unverified'
        note = c.value == null
          ? '计算类声明未给出数值（不做复算，保留为研究限制）'
          : `需人工复核：${rc.reason || '引用的指标不完整'}`
      }
      if (rc.state !== 'NEEDS_REVIEW') return { id: c.id, type: c.type, subject: c.subject, status, note, calc_check: rc }
      if (c.value == null) return { id: c.id, type: c.type, subject: c.subject, status, note }
    } else if (c.type === 'infer') {
      status = 'not_applicable'
      note = '推断类，需人工判断前提是否成立'
    } else if (c.type === 'opinion') {
      status = 'not_applicable'
      note = 'AI 观点，非事实核验对象'
    } else {
      status = 'not_applicable'
      note = '未知项保留（证据不足，作为研究限制）'
    }
    return { id: c.id, type: c.type, subject: c.subject, status, note }
  }
  // 报告一致性守卫（FIN-R19 / D-004）：先判原文与数据是否矛盾，再定状态
  const results = (claims || []).map((c) => {
    const r = judgeOne(c)
    if (r.status === 'contradicted') return r
    const dir = directionIssue(c, metricVals)
    if (dir) {
      return { ...r, status: dir.kind === 'wrong' ? 'contradicted' : 'unknown', note: `${r.note ? `${r.note}；` : ''}${dir.note}` }
    }
    const avail = availabilityIssue(c, metricVals)
    if (avail) return { ...r, status: 'unknown', note: `${r.note ? `${r.note}；` : ''}${avail}` }
    return r
  })
  const tally = results.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a }, {})
  return { results, tally, conflicts, skipped, sources }
}

function worstGrade(grades) {
  const order = ['FAIL', 'WARN', 'PASS']
  for (const g of order) if (grades.includes(g)) return g
  return 'PASS'
}

/** 统一研究质量 → research_status */
export function judgeResearch({ execState, dq, fc, p12Gaps }) {
  const verified = fc.tally.verified || 0
  const unverified = fc.tally.unverified || 0
  const contradicted = fc.tally.contradicted || 0
  const sourceConflict = fc.tally.source_conflict || 0
  const conflictCount = (fc.conflicts || []).length
  const hasMetrics = dq.metricCount > 0
  let status = 'PARTIAL'
  const reasons = []
  if (!hasMetrics) { status = 'BLOCKED'; reasons.push('无任何真实指标') }
  else if (dq.grade === 'FAIL') { status = 'PARTIAL'; reasons.push('数据质量存在 FAIL 项') }
  if (status !== 'BLOCKED') {
    if (p12Gaps > 0) reasons.push(`P12 数据缺口 ${p12Gaps} 条`)
    if (unverified > 0) reasons.push(`待核验 claim ${unverified} 条`)
    // 同口径冲突：单独统计并说明影响范围，不机械阻断整份研究
    if (contradicted > 0) {
      reasons.push(`数据冲突 ${contradicted} 条（冲突指标 ${conflictCount} 组，受影响结论已限制采信）`)
    }
    if (sourceConflict > 0) reasons.push(`来源冲突未裁决 ${sourceConflict} 条（不作确定性结论）`)
    if (dq.grade === 'PASS' && p12Gaps === 0 && unverified === 0 && contradicted === 0
      && sourceConflict === 0 && verified > 0) {
      status = 'FULL'; reasons.push('质量与核验均通过')
    } else status = 'PARTIAL'
  }
  return { status, reasons, verified, unverified, contradicted, sourceConflict, conflictCount, hasMetrics }
}
