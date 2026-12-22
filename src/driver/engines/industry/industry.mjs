#!/usr/bin/env node
/**
 * @file industry.mjs
 * @brief 行业研究（FIN-R10）：行业识别 → 行业事实 → 代表公司独立研究 → 行业综合判断 → 报告 → 父子归档。
 * @details 复用个股（stockPlan/execute/deliver）、质量四件套、archive；本文件只做行业编排与行业层判断。
 * @usage
 *   node aios-core/industry.mjs --task "分析中国动力电池行业，包括行业规模、增长趋势、竞争格局、产业链、代表公司和行业风险"
 *   node aios-core/industry.mjs --task "..." --children <runId,...>   # 复用已生成的代表公司研究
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
const clipText = (s, n) => {
  const t = String(s || '')
  if (t.length <= n) return t
  const cut = t.slice(0, n)
  const m = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf('、'))
  return (m >= Math.floor(n * 0.5) ? cut.slice(0, m + 1) : cut) + '…'
}

const SYN_SECTIONS = [
  ['stage', '行业发展阶段'],
  ['demand', '需求与供给'],
  ['drivers', '增长驱动因素'],
  ['competition', '竞争格局'],
  ['chain', '产业链利润与风险'],
  ['companies', '代表公司竞争差异'],
  ['opportunities', '行业机会与不确定性'],
  ['variables', '未来关键变量'],
]
const REP_N = 3

function pyJson(args, timeout = 180000) {
  const out = execFileSync(PY, args, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeout
  })
  return JSON.parse(String(out))
}

function loadChild(runId) {
  const vd = join(OUT, runId, 'verdict.json')
  if (!existsSync(vd)) return null
  const vj = JSON.parse(readFileSync(vd, 'utf8'))
  let parts = {}
  try { parts = JSON.parse(readFileSync(join(STATE, runId, 's1.out.md'), 'utf8')).parts || {} } catch { parts = {} }
  const code = (vj.subjects || [])[0] || null
  const name = (((parts || {}).market_perf || {}).metrics || {}).name || code
  return { obj: { code, name }, runId, state: vj.execution_status, report: join(OUT, runId, 'report.md'), verdict: vd, vj, parts }
}

async function runChild(code, name, aggId) {
  const goal = `分析 ${code}（${name}）的盈利能力与现金流`
  const plan = stockPlan(goal)
  const g = gate(goal, plan)
  if (g.verdict !== 'PASS') return { failed: 'gate', findings: g.findings, obj: { code, name } }
  const rid = createHash('sha256').update(`${goal}${code}${Date.now()}`).digest('hex').slice(0, 12)
  const ex = await execute(plan, rid, goal)
  ex.__parent = aggId
  const d = deliver(goal, plan, g, ex, rid)
  const vj = JSON.parse(readFileSync(d.verdict, 'utf8'))
  let parts = {}
  try { parts = JSON.parse(readFileSync(join(STATE, rid, 's1.out.md'), 'utf8')).parts || {} } catch { parts = {} }
  return { obj: { code, name }, runId: rid, state: d.state, report: d.report, verdict: d.verdict, vj, parts }
}

/** 行业层引用白名单（真实指标名：industry 来自 industry_facts，peer 来自 compare_values 统一共同期） */
function industryRefs(facts, peers) {
  const refs = new Map()
  const b = facts.breadth || {}
  const m = facts.members || {}
  const ix = facts.index || {}
  const add = (k, v, label) => { if (typeof v === 'number') refs.set(`industry:${k}`, { value: v, label }) }
  add('adv_ratio', b.adv_ratio, '行业上涨家数占比（最新）')
  add('adv_ratio_20d_mean', b.adv_ratio_20d_mean, '行业上涨家数占比（20日均）')
  add('up', b.up, '行业上涨家数（当日）')
  add('down', b.down, '行业下跌家数（当日）')
  add('flat', b.flat, '行业平盘家数（当日）')
  add('chg_median', b.chg_median, '行业成分股涨跌幅中位数（最新，%）')
  add('chg_median_20d_cum', b.chg_median_20d_cum, '20 日每日中位涨跌幅简单相加（非复利）')
  add('amount_yi', b.amount_yi, '行业成交额（亿元，最新）')
  add('amount_yi_20d_mean', b.amount_yi_20d_mean, '行业成交额（20日均）')
  add('members', m.members, '行业成员数')
  add('with_quote', m.with_quote, '有行情的成员数')
  add('total_mv_yi', m.total_mv_yi, '行业总市值（亿元）')
  add('top5_share_pct', m.top5_share_pct, '前五市值集中度（%，非市场份额）')
  add('top10_share_pct', m.top10_share_pct, '前十市值集中度（%，非市场份额）')
  add('pe_median', m.pe_median, '行业成员 PE 中位数（非代表企业均值）')
  add('pe_p25', m.pe_p25, '行业成员 PE 25 分位')
  add('pe_p75', m.pe_p75, '行业成员 PE 75 分位')
  add('pb_median', m.pb_median, '行业成员 PB 中位数')
  add('pb_p25', m.pb_p25, '行业成员 PB 25 分位')
  add('pb_p75', m.pb_p75, '行业成员 PB 75 分位')
  add('pe_sample', m.pe_sample, 'PE 有效样本数（剔除负值/缺失）')
  add('ret_1d', ix.ret_1d, '行业代理指数当日涨跌（等权连乘，%）')
  add('ret_5d', ix.ret_5d, '行业代理指数 5 日涨跌（%）')
  add('ret_20d', ix.ret_20d, '行业代理指数 20 日涨跌（%）')
  add('ret_60d', ix.ret_60d, '行业代理指数 60 日涨跌（%）')
  add('ret_since_start', ix.ret_since_start, '行业代理指数区间累计涨跌（%）')
  add('vol_20d_ann_pct', ix.vol_20d_ann_pct, '行业代理指数 20 日年化波动率（%）')
  for (const code of Object.keys((peers && peers.values) || {})) {
    for (const [k, v] of Object.entries(peers.values[code] || {})) {
      if (v && typeof v.value === 'number') {
        refs.set(`peer:${code}:${k}`, { value: v.value, label: `${code} ${v.label}（${v.unit}，${v.period || '-'}）` })
      }
    }
  }
  return refs
}

const PEER_ROWS = [
  ['revenue_yi', '营业收入', '亿元', 'income', 'revenue', (v) => v / 1e8],
  ['operate_profit_yi', '营业利润', '亿元', 'income', 'operate_profit', (v) => v / 1e8],
  ['net_profit_yi', '归母净利润', '亿元', 'income', 'net_profit', (v) => v / 1e8],
  ['roe', 'ROE', '%', 'fina', 'roe', (v) => v],
  ['gross_margin', '毛利率', '%', 'fina', 'gross_margin', (v) => v],
  ['net_margin', '净利率', '%', 'fina', 'net_margin', (v) => v],
  ['debt_ratio', '资产负债率', '%', 'balance', 'debt_ratio', (v) => v],
  ['ocf_yi', '经营现金流', '亿元', 'cashflow', 'ocf_yi', (v) => v],
  ['capex_yi', '资本开支', '亿元', 'cashflow', 'capex_yi', (v) => v],
  ['fcf_yi', '自由现金流', '亿元', 'cashflow', 'fcf_yi', (v) => v],
  ['pe_ttm', 'PE(TTM)', '倍', 'valuation', 'pe_ttm', (v) => v],
  ['pb', 'PB', '倍', 'valuation', 'pb', (v) => v],
]

/** 代表企业财务与估值对比：复用 compare_values（四表全局共同期 + 估值最近交易日） */
function buildPeers(cmp, reps) {
  if (!cmp || !cmp.ok || !cmp.groups || !reps || reps.length < 2) return null
  const na = cmp.not_applicable || {}
  const values = {}
  const rows = []
  for (const [name, label, unit, g, f, conv] of PEER_ROWS) {
    const grp = cmp.groups[g] || {}
    const cells = {}
    for (const rep of reps) {
      const code = rep.code
      const raw = ((grp.values || {})[code] || {})[f]
      const naList = na[code] || []
      let status = 'missing'
      let value = null
      if (naList.includes(name) || naList.includes(f)) status = 'not_applicable'
      else if (raw != null && !Number.isNaN(Number(raw))) {
        status = 'valid'
        value = Math.round(Number(conv(raw)) * 100) / 100
      }
      cells[code] = { status, value }
      if (status === 'valid') {
        if (!values[code]) values[code] = {}
        values[code][name] = { value, label, unit, period: g === 'valuation' ? (cmp.valuation_period || null) : (grp.period || null), status }
      }
    }
    rows.push({ name, label, unit, group: g, period: g === 'valuation' ? (cmp.valuation_period || null) : (grp.period || null), cells })
  }
  return {
    rows, values,
    global_financial_period: cmp.global_financial_period || null,
    valuation_period: cmp.valuation_period || null,
    freshness: cmp.freshness || null,
    not_applicable: na,
    source: 'compare_values.py（四张财务表全局共同期 + 估值最近交易日）',
  }
}

/** 调 market.cli（cwd=driver/acquisition）做按需定向补数，失败不抛（普通缺失不阻断研究） */
function runCli(args, timeout = 60000) {
  try {
    const out = execFileSync(PY, ['-m', 'market.cli', ...args], {
      cwd: join(ROOT, 'driver', 'acquisition'), encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    })
    return { exit: 0, tail: String(out).slice(-400) }
  } catch (e) {
    return { exit: e.status ?? 1, tail: String(e.stdout || '').slice(-200), err: String(e.stderr || e.message || '').slice(-300) }
  }
}

async function synthesize(task, industry, facts, children, refs, scope, peers, targetedSync) {
  const allowed = new Set(refs.keys())
  for (const c of children) {
    let claims = []
    try { claims = JSON.parse(readFileSync(join(STATE, c.runId, 'claims.json'), 'utf8')) || [] } catch { claims = [] }
    const res = ((c.vj || {}).factcheck || {}).results || []
    const ok = new Set(res.filter((r) => r.status === 'verified').map((r) => r.id))
    for (const cl of claims) if (ok.has(cl.id)) allowed.add(`${c.runId}:${cl.id}`)
  }
  const peerInput = peers ? {
    source: peers.source, global_financial_period: peers.global_financial_period, valuation_period: peers.valuation_period,
    freshness: peers.freshness,
    rows: peers.rows.map((r) => ({ metric: r.name, label: r.label, unit: r.unit, period: r.period,
      values: Object.fromEntries(Object.entries(r.cells).map(([code, c]) => [code, c.status === 'not_applicable' ? 'N/A' : (c.status === 'valid' ? c.value : 'MISSING')])) })),
    note: '代表企业仅 3 家样本（按总市值排序）；N/A=口径不适用（如银行无毛利率/资本开支/自由现金流），MISSING=缺失；不得把代表企业营收相加当行业总规模，也不得把代表企业 PE 均值当行业整体估值',
  } : null
  const input = {
    task, industry,
    scope: {
      type: (scope && scope.type) || 'exact',
      user_term: (scope && scope.user_term) || industry,
      mapping: (scope && scope.mapping) || null,
      warning: (scope && scope.type) === 'proxy'
        ? `用户研究的是「${scope.user_term}」，本地只有宽泛分类「${industry}」；所有 industry:* 指标与成员数都属于${industry}，不得当作${scope.user_term}行业数据；代表公司只是代理样本`
        : null,
    },
    classification: facts.classification || null,
    scope_note: '行业范围按 stock_basic.industry 单级分类；本地无行业规模/供需/份额/产业链/官方行业指数数据',
    freshness: facts.freshness || null,
    core_status: facts.core_status || null,
    representatives: facts.representatives || [],
    index: facts.index || null,
    targeted_sync: targetedSync ? { expected_period: targetedSync.expected_period, before_missing: targetedSync.before_missing, after_missing: targetedSync.after_missing } : null,
    peers: peerInput,
    facts: {
      breadth: facts.breadth, members: facts.members,
      industry_refs: Object.fromEntries([...refs].map(([k, v]) => [k, v.value])),
      unavailable: (facts.unavailable || []).map((u) => u.label),
    },
    companies: children.map((c) => ({
      code: c.obj.code, name: c.obj.name, runId: c.runId, delivery: (c.vj || {}).delivery_status,
      coverage: ((c.vj || {}).coverage || {}).avg_coverage,
      verified_claims: (() => {
        let claims = []
        try { claims = JSON.parse(readFileSync(join(STATE, c.runId, 'claims.json'), 'utf8')) || [] } catch { claims = [] }
        const res = ((c.vj || {}).factcheck || {}).results || []
        const ok = new Set(res.filter((r) => r.status === 'verified').map((r) => r.id))
        return claims.filter((x) => ok.has(x.id)).map((x) => ({ id: `${c.runId}:${x.id}`, claim: x.claim, value: x.value ?? null, unit: x.unit ?? null })).slice(0, 10)
      })(),
    })),
    allowed_refs: [...allowed].slice(0, 400),
  }
  const system = [
    '你是 FinSight 行业研究器（只输出 JSON）。',
    '输出：{"summary":"...","sections":[{"key":"stage|demand|drivers|competition|chain|companies|opportunities|variables","items":[{"text":"...","refs":["industry:xxx"|"runId:Cxxx"],"kind":"fact|calc|infer|unknown"}]}],"risks":[{"text":"...","refs":[...]}],"conclusion":"...","limitations":["..."]}',
    '硬规则：',
    '1) 八个 section 必须全给；无证据的写 kind=unknown 并说明缺什么（不要编造规模/份额/供需数值）。',
    '2) 行业规模/供需/市场份额/产业链环节本地无数据 → 只能写 unknown 与影响；禁止用代表企业营收相加冒充行业总规模。',
    '3) `top5_share_pct` / `top10_share_pct` 是市值集中度，禁止称为市场份额。',
    '4) 一家代表公司表现好 ≠ 行业景气；不得把相关性写成因果。',
    '5) 只能引用 allowed_refs；每条 ≥1 个引用，关键判断建议 ≥2 个。',
    '6) 行业宽度数据是 proxy（个股聚合）；index:* 是成员等权连乘的代理指数（本地无官方行业指数），引用时必须说明"代理/proxy"口径，不得称为申万/中信行业指数。',
    '7) 区分口径：行业整体/成员聚合（industry:* 宽度、估值分位、市值集中度）；代表企业（peer:* 与 runId:Cxxx，仅 3 家样本）；proxy（宽泛分类、等权指数）；AI 推断（kind=infer）。不得把代表企业 PE 均值当作行业整体估值（行业估值用 industry:pe_median/pe_p25/pe_p75 并注明是成员样本分位）。',
    '8) 若 scope.type=proxy：用户研究的是细分行业（scope.user_term），本地只有宽泛分类（industry）。所有 industry:* 数据必须表述为"宽泛分类 proxy"，不得称为该细分行业数据；代表公司只是代理样本，不得称为核心企业；核心企业状态必须写明 unknown 及原因。',
    '9) 若 freshness.status=stale，必须写明"数据非最新：截至 <data_asof>，落后 <lag> 个交易日"，不得用"当前/最新"描述。',
  ].join('\n')
  try {
    const j = await ask(system, `研究任务：${task}\n\n结构化输入：\n${JSON.stringify(input).slice(0, 32000)}`, 180000)
    let invalid = 0
    const sections = []
    for (const key of SYN_SECTIONS.map((x) => x[0])) {
      const sec = (j.sections || []).find((s) => s && s.key === key) || { items: [] }
      const items = []
      for (const it of sec.items || []) {
        const refsOk = (it.refs || []).filter((r) => allowed.has(String(r)))
        invalid += (it.refs || []).length - refsOk.length
        const kind = ['fact', 'calc', 'infer', 'unknown'].includes(it.kind) ? it.kind : 'infer'
        // unknown = 本地无数据，允许无引用（不得用无关指标充当证据）
        if (!refsOk.length && kind !== 'unknown') continue
        items.push({ text: String(it.text || '').slice(0, 400), refs: refsOk, kind })
      }
      sections.push({ key, items })
    }
    const risks = (j.risks || []).map((r) => ({ text: String(r.text || r).slice(0, 300), refs: (r.refs || []).filter((x) => allowed.has(String(x))) })).filter((r) => r.refs.length)
    return {
      status: 'ok', sections, risks, invalid_refs: invalid,
      kept_items: sections.reduce((a, s) => a + s.items.length, 0),
      summary: clipText(j.summary, 1000), conclusion: clipText(j.conclusion, 1200),
      limitations: j.limitations || [], model: process.env.FINSIGHT_PLAN_MODEL || 'deepseek-chat',
    }
  } catch (e) {
    return { status: 'failed', error: String(e.message || e).slice(0, 200), sections: [], risks: [], limitations: [] }
  }
}

function fmtVal(v, unit) {
  if (v == null) return '-'
  if (unit === '亿元') return `${Number(v.toFixed(2))} 亿元`
  return String(v)
}

function render({ task, runId, industry, scopeNote, facts, children, syn, delivery, scope, peers, targetedSync }) {
  const L = []
  const b = facts.breadth || {}
  const m = facts.members || {}
  const ix = facts.index || {}
  const cls = facts.classification || {}
  const isProxy = !!(scope && scope.type === 'proxy')
  const userTerm = (scope && scope.user_term) || industry
  const fresh = facts.freshness || null
  const freshLine = (fresh && fresh.status && fresh.status !== 'unknown')
    ? `${fresh.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${fresh.note}`
    : 'unknown（时效检查不可用）'
  L.push(`# FinSight 行业研究报告：${userTerm}${isProxy ? `（proxy：${industry}）` : ''}`, '')
  L.push(`- run: \`${runId}\` ｜ 时间: ${stamp()} ｜ 行情数据截至: ${ix.asof || b.asof || m.asof || '-'}`)
  L.push(`- 用户任务：${task}`)
  L.push(`- **交付状态：${delivery}** ｜ 代表公司研究 ${children.length} 家 ｜ 范围类型：${isProxy ? 'proxy（细分行业无本地分类）' : 'exact（分类即研究对象）'}`)

  // 一、研究范围与行业分类口径
  L.push('## 一、研究范围与行业分类口径')
  L.push(`- 用户研究对象：**${userTerm}**`)
  L.push(`- 采用分类：**${industry}**（${cls.standard || 'stock_basic.industry'}）`)
  L.push(`- 映射关系：${scopeNote}${isProxy ? ' —— **两者不是同一行业范围**' : '（分类即研究对象）'}`)
  L.push(`- 分类体系：单级行业名称（层级 ${cls.levels ?? 1} ｜ 行业数 ${cls.industry_count ?? '-'} ｜ 行业代码：${cls.has_industry_code ? '有' : '无'} ｜ 成分调整历史：${cls.has_history_adjustment ? '有' : '无'}）`)
  L.push(`- 成员来源与更新时间：${cls.member_source || 'stock_basic'}（本地文件更新 ${cls.member_asof || '-'}）`)
  L.push(`- 地域与范围：A 股上市公司（不含非上市企业/海外同业） ｜ 期间：行情交易日 ${ix.asof || b.asof || '-'} ／ 财务报告期 ${(peers && peers.global_financial_period) || '-'}`)
  if (isProxy) L.push(`- ⚠️ 数据归属：本报告的行业数值**全部属于「${industry}」宽泛分类**，不是「${userTerm}」行业数据；「${userTerm}」本地无成员名单、规模、供需与份额数据`)

  // 二、数据来源、采集时间与时效
  L.push('## 二、数据来源、采集时间与时效')
  L.push(`- **数据时效（行情）**：${freshLine}`)
  L.push('| 数据块 | 来源 | 数据日期 / 期间 | 说明 |')
  L.push('| :-- | :-- | :-- | :-- |')
  L.push(`| 行业分类与成员 | ${cls.member_source || 'stock_basic'} | 文件更新 ${cls.member_asof || '-'} | 单级分类「${industry}」当前成员快照 |`)
  L.push(`| 行业行情（代理指数） | ${ix.source || '-'} | ${ix.range ? ix.range.join('~') : '-'}（${ix.days ?? 0} 日） | 成员等权日收益连乘，proxy=true |`)
  L.push(`| 行业宽度 / 成交额 / 涨跌家数 | ${b.source || '-'} | ${b.asof || '-'} | 个股日行情聚合（proxy=true） |`)
  L.push(`| 成员市值 / 估值分布 | ${m.source || '-'} | ${m.asof || '-'} | daily_basic 最新快照 |`)
  L.push(`| 代表企业财务（四表） | compare_values（tushare income/fina/balance/cashflow） | 共同报告期 ${(peers && peers.global_financial_period) || '-'} | 四表全局共同期，非行情日 |`)
  L.push(`| 代表企业估值 | compare_values（tushare daily_basic） | ${(peers && peers.valuation_period) || '-'} | 估值计算日（最近交易日） |`)
  L.push('| 代表企业子研究 | 独立个股 runId（见第十二节） | 各自报告期 | P11/P12 + DQ/Claims/Verdict |')

  // 三、行业行情表现
  L.push('## 三、行业行情表现（代理指数 + 成分广度）')
  if (ix.available) {
    L.push(`- 口径：**${ix.method}**｜ ${ix.note}`)
    L.push(`- 代理指数：点位 **${ix.level}**（base=${ix.base}，${ix.range[0]}~${ix.range[1]}，${ix.days} 个交易日，最新覆盖成员 ${ix.members_used_latest}/${ix.members_total}）`)
    L.push(`- 阶段涨跌幅：当日 **${ix.ret_1d}%** ｜ 5 日 ${ix.ret_5d ?? '-'}% ｜ 20 日 **${ix.ret_20d ?? '-'}%** ｜ 60 日 ${ix.ret_60d ?? '-'}% ｜ 区间累计 ${ix.ret_since_start ?? '-'}% ｜ 20 日年化波动率 ${ix.vol_20d_ann_pct ?? '-'}%`)
  } else L.push(`- 代理指数：**unknown**（${ix.reason || '无数据'}）`)
  if (b.available) {
    L.push(`- 成分广度（${b.asof}）：上涨 **${b.up ?? '-'}** 家 ／ 下跌 ${b.down ?? '-'} 家 ／ 平盘 ${b.flat ?? '-'} 家（样本 ${b.count ?? b.members ?? '-'} 家），上涨占比 ${b.adv_ratio ?? '-'}%（20日均 ${b.adv_ratio_20d_mean ?? '-'}%）`)
    L.push(`- 中位涨跌幅：当日 ${b.chg_median ?? '-'}% ｜ 20 日每日中位简单相加 ${b.chg_median_20d_cum ?? '-'}%（非复利，仅参考；阶段涨跌以代理指数为准）`)
    L.push(`- 成交额：最新 **${fmtVal(b.amount_yi, '亿元')}** ｜ 20 日均 ${fmtVal(b.amount_yi_20d_mean, '亿元')}（来源 ${b.source || '-'}）`)
  } else L.push(`- 行业宽度：**unknown**（${b.reason || '无数据'}）`)

  // 四、行业成分与代表企业
  L.push('## 四、行业成分与代表企业')
  L.push(`- 成员：**${m.members ?? '-'}** 家（有行情 ${m.with_quote ?? '-'} 家）｜ 总市值 ${fmtVal(m.total_mv_yi, '亿元')}（${m.asof || '-'}）`)
  L.push(`- 集中度：前五市值集中度 **${m.top5_share_pct ?? '-'}%** ｜ 前十 ${m.top10_share_pct ?? '-'}%（**市值口径，不是市场份额**）`)
  if (isProxy) L.push(`- ⚠️ 上述成员数/市值是「${industry}」宽泛分类口径，**不是「${userTerm}」行业成员**；本地无「${userTerm}」成员名单与主营构成数据`)
  L.push(`- 核心企业确认状态：**${(facts.core_status || '').startsWith('unknown') ? 'unknown' : '已确证'}** — ${(facts.core_status || '').replace(/^unknown[：:]/, '')}`)
  L.push('| 公司 | 代码 | 类别 | 选择依据 | runId | 交付 | 覆盖率 | 报告 |')
  L.push('| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |')
  for (const c of children) {
    const rep = (facts.representatives || []).find((x) => x.code === c.obj.code) || {}
    const cat = rep.category === 'core' ? '核心（同分类成员）' : '关联（代理样本）'
    const ev = rep.evidence || `宽泛分类市值第 ${rep.rank || '-'} 位`
    L.push(`| ${c.obj.name} | ${c.obj.code} | ${cat} | 市值第 ${rep.rank || '-'} 位（${rep.mv_yi ?? '-'} 亿元）｜${ev} | \`${c.runId}\` | ${(c.vj || {}).delivery_status || '-'} | ${((c.vj || {}).coverage || {}).avg_coverage ?? '-'}% | \`data/research/${c.runId}/report.md\` |`)
  }
  L.push('')
  L.push(isProxy
    ? `> 选样规则：按「${industry}」总市值排序取前 3，仅作**代理样本**；本地无「${userTerm}」成员数据，**这 3 家不得称为 ${userTerm} 核心企业**。`
    : '> 选样规则：按研究行业总市值排序取前 3（同分类成员）；不代表行业全部，公司结论不直接外推为行业结论。')

  // 五、代表企业财务与估值对比
  L.push('## 五、代表企业财务与估值对比')
  if (!peers) {
    L.push('- 代表企业不足 2 家，未生成横向对比表（单家结果见其独立报告）。')
  } else {
    L.push(`- 口径：财务指标取四张财务报表**全局共同报告期 ${peers.global_financial_period || '-'}**（compare_values 对齐）；估值 PE(TTM)/PB 取最近交易日 **${peers.valuation_period || '-'}**；来源 \`${peers.source}\``)
    const pf = peers.freshness || null
    if (pf && pf.status && pf.status !== 'unknown') {
      L.push(`- 估值行情时效：${pf.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${pf.note}（估值计算日 ${pf.data_asof} 与财务报告期分开）`)
    }
    if (targetedSync) {
      if (targetedSync.attempted) {
        const before = Object.entries(targetedSync.before_missing || {}).map(([c, ds]) => `${c}(${ds.join(',')})`).join('；') || '无'
        const after = Object.entries(targetedSync.after_missing || {}).map(([c, ds]) => `${c}(${ds.join(',')})`).join('；') || '无'
        L.push(`- **按需定向采集**：预期最新报告期 ${targetedSync.expected_period || '-'} ｜ 采集前缺失：${before} ｜ 执行 ${(targetedSync.commands || []).length} 条 \`market.cli sync-*\`（--codes 仅代表企业）｜ 采集后仍缺失：${after}`)
      } else {
        L.push(`- 按需定向采集检查：预期最新报告期 ${targetedSync.expected_period || '-'} ｜ 代表企业缺失：${Object.keys(targetedSync.before_missing || {}).length ? Object.keys(targetedSync.before_missing).join('、') : '无'}`)
      }
    }
    L.push('| 指标（单位） | ' + children.map((c) => `${c.obj.name || c.obj.code}（${c.obj.code}）`).join(' | ') + ' | 数据期 / 口径 |')
    L.push('| :-- | ' + children.map(() => ':--').join(' | ') + ' | :-- |')
    for (const r of peers.rows) {
      const cells = children.map((c) => {
        const cell = (r.cells || {})[c.obj.code] || {}
        if (cell.status === 'not_applicable') return 'N/A'
        if (cell.status !== 'valid' || cell.value == null) return '—'
        return `${cell.value}${r.unit === '%' ? '%' : ''}`
      })
      L.push(`| ${r.label}（${r.unit}） | ${cells.join(' | ')} | ${r.period || '-'} ｜ ${r.group === 'valuation' ? '估值交易日' : '财务报告期'} |`)
    }
    L.push('')
    L.push('> 说明：`N/A` = 口径不适用（如银行无毛利率/净利率/资本开支/自由现金流）；`—` = 数据缺失。代表企业仅 3 家样本，**不得**把代表企业营收相加当作行业总规模，也**不得**用代表企业 PE 均值冒充行业整体估值（行业估值分布见第六节成员分位）。')
  }

  // 六、行业竞争情况（有数据才输出）
  L.push('## 六、行业竞争情况（有数据才输出）')
  L.push(`- 成员与集中度：${m.members ?? '-'} 家；前五市值集中度 ${m.top5_share_pct ?? '-'}%，前十 ${m.top10_share_pct ?? '-'}%（市值口径，非市场份额）`)
  if (typeof m.pe_median === 'number') {
    L.push(`- 行业估值分布（成员样本，PE 有效 ${m.pe_sample ?? '-'} 家，剔除负值/缺失 ${m.pe_excluded_negative_or_missing ?? '-'} 家）：PE 中位 **${m.pe_median}**（P25 ${m.pe_p25 ?? '-'} ／ P75 ${m.pe_p75 ?? '-'}）｜ PB 中位 **${m.pb_median ?? '-'}**（P25 ${m.pb_p25 ?? '-'} ／ P75 ${m.pb_p75 ?? '-'}，样本 ${m.pb_sample ?? '-'} 家）`)
    L.push(`- 口径：${m.pe_definition || '成员 PE(TTM) 正值样本分位；不是行业整体估值，也不等于代表企业均值'}`)
  } else L.push('- 行业估值分布：**unknown**（无有效成员估值样本）')
  L.push('- 市场份额 / 壁垒 / 格局变化：**unknown** — 本地无第三方份额与壁垒数据；禁止用公司营收占比或市值集中度冒充市场份额')
  L.push('- 产业链上中下游环节与利润分配：**unknown** — 本地无产业链环节数据源')

  // 七、行业综合判断（模型推理 + 引用校验）
  L.push('## 七、行业综合判断（模型推理 + 引用校验）')
  if (syn.status !== 'ok') {
    L.push(`- ⚠️ 综合判断不可用：${syn.error || '未执行'}`)
  } else {
    if (syn.summary) L.push(`> ${syn.summary}`, '')
    for (const [key, label] of SYN_SECTIONS) {
      const sec = syn.sections.find((s) => s.key === key)
      L.push(`### ${label}`)
      if (!sec || !sec.items.length) { L.push('- 证据不足，未形成判断'); L.push(''); continue }
      sec.items.forEach((it, i) => {
        L.push(`${i + 1}. ${it.text}`)
        L.push(it.kind === 'unknown'
          ? '   - 引用：无（本地无数据，unknown）'
          : `   - 引用：${it.refs.map((r) => `\`${r}\``).join('、')} ｜ 类型：${it.kind}`)
      })
      L.push('')
    }
  }

  // 八、行业风险与不确定性
  L.push('## 八、行业风险与不确定性')
  if (syn.status === 'ok' && (syn.risks || []).length) {
    for (const r of syn.risks) L.push(`- ${r.text}（${r.refs.map((x) => `\`${x}\``).join('、')}）`)
  } else L.push('- 证据不足，未形成风险清单')
  L.push('')

  // 九、事实、计算、推断、观点与未知
  L.push('## 九、事实、计算、推断、观点与未知')
  const kinds = { fact: 0, calc: 0, infer: 0, unknown: 0 }
  for (const s of (syn.sections || [])) for (const it of (s.items || [])) kinds[it.kind] = (kinds[it.kind] || 0) + 1
  L.push(`- 条目类型分布（综合判断）：事实 fact ${kinds.fact} ｜ 计算 calc ${kinds.calc} ｜ 推断 infer ${kinds.infer} ｜ 未知 unknown ${kinds.unknown}`)
  L.push('- 事实：数据源直接给出的数值（行情快照、成员市值/估值、财务四表数值、已核验 Claims）')
  L.push('- 计算：本地确定性计算（代理指数连乘、阶段涨跌、广度占比、分位数、市值集中度、四表共同期对齐）')
  L.push('- 推断：模型综合判断（kind=infer）与综合结论（summary/conclusion），均经引用校验，属推断性观点')
  L.push('- 观点：本系统不输出独立投资观点；综合结论仅作推断性观点，不构成事实或投资建议')
  L.push('- 未知：kind=unknown 条目 + 本地无数据源项（见第十节）')

  // 十、数据缺失与 proxy 限制
  L.push('## 十、数据缺失与 proxy 限制')
  L.push(`- 行业宽度 proxy：${b.proxy ? '是（个股聚合）' : '否'} ｜ 证据等级：${b.evidence_level || '-'} ｜ 覆盖 ${b.days ?? 0} 个交易日（${(b.range || []).join('~') || '-'}）`)
  L.push(`- 行业行情代理指数：${ix.proxy ? '是（成员等权连乘，非官方行业指数，含成分静态偏差）' : '否'} ｜ 本地无申万/中信等官方行业指数`)
  if (isProxy) L.push(`- ⚠️ 范围 proxy：研究的是「${userTerm}」，数据属于宽泛分类「${industry}」；核心企业 unknown`)
  L.push('- 未知/缺失项：')
  for (const u of (facts.unavailable || [])) L.push(`  - **${u.label}**：${u.reason}`)
  if (syn.status === 'ok') L.push(`- 综合判断引用校验：有效引用 ${syn.kept_items} 条 ｜ 无效引用 ${syn.invalid_refs} 处（已剔除）`)
  for (const l of (syn.limitations || []).slice(0, 8)) L.push(`  - 限制：${l}`)
  L.push('')

  // 十一、综合研究结论
  L.push('## 十一、综合研究结论')
  L.push(`- 交付：**${delivery}** ｜ 代表企业研究 ${children.length} 家 ｜ 范围：${isProxy ? `proxy（${industry}）` : `exact（${industry}）`}`)
  if (syn.status === 'ok' && syn.summary) L.push(`- 摘要：${syn.summary}`)
  L.push(`- 结论：${syn.conclusion || '证据不足，未形成综合结论'}`)
  L.push('')

  // 十二、代表公司子研究索引与交付状态
  L.push('## 十二、代表公司子研究索引与交付状态')
  for (const c of children) {
    L.push(`- ${c.obj.code} ${c.obj.name}：run \`${c.runId}\` ｜ report \`data/research/${c.runId}/report.md\` ｜ verdict \`data/research/${c.runId}/verdict.json\` ｜ parent=\`${runId}\``)
  }
  L.push(`- Verdict：\`data/research/${runId}/verdict.json\` ｜ 数据质量：WARN（行业层 ${(facts.unavailable || []).length} 项 unknown + proxy 指数/宽度）`)
  L.push('')
  return L.join('\n')
}

async function main() {
  const task = arg('--task')
  if (!task) { console.error('用法：--task "分析XX行业 ..." [--children runId,...]'); process.exit(2) }
  const res = pyJson(['driver/calculation/py/industry_resolve.py', task])
  if (has('--dry')) { console.log(JSON.stringify({ ok: true, dry: true, resolve: res })); process.exit(res.ok ? 0 : 3) }
  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, status: 'industry_unresolved', candidates: res.candidates, note: '行业名不在 stock_basic 分类中，需用户澄清' }))
    process.exit(4)
  }
  const industry = res.industry
  const facts = pyJson(['driver/calculation/py/industry_facts.py', industry, res.scope_type || 'exact', res.user_term || industry])
  const runId = createHash('sha256').update(`${task}${Date.now()}`).digest('hex').slice(0, 12)

  const reuse = (arg('--children') || '').split(',').map((s) => s.trim()).filter(Boolean)
  const reps = (facts.representatives || [])
  // FIN-R28：代表企业财务覆盖检查 → 仅对缺失企业/缺失表按需定向采集（不做全市场刷新）
  let targetedSync = null
  if (!reuse.length && reps.length) {
    const codes = reps.map((r) => r.code)
    let cov = pyJson(['driver/calculation/py/fin_coverage.py', codes.join(',')])
    const before = cov.missing_details || {}
    targetedSync = {
      attempted: false, expected_period: cov.expected_period, before_missing: before, after_missing: before,
      commands: [], before_codes: cov.codes || null, after_codes: cov.codes || null,
    }
    if ((cov.missing_codes || []).length && !has('--no-sync')) {
      targetedSync.attempted = true
      const DS_CLI = { fina_indicator: 'fina', income: 'income', balancesheet: 'balancesheet', cashflow: 'cashflow' }
      for (const [ds, sub] of Object.entries(DS_CLI)) {
        const need = cov.missing_codes.filter((c) => (before[c] || []).includes(ds))
        if (!need.length) continue
        const args = [`sync-${sub}`, '--codes', need.join(','), '--start', '20260101', '--end', '20261231']
        const r = runCli(args, 90000)
        targetedSync.commands.push({ dataset: ds, codes: need, cmd: `python -m market.cli ${args.join(' ')}`, exit: r.exit, tail: String(r.tail || r.err || '').slice(-200) })
      }
      const covAfter = pyJson(['driver/calculation/py/fin_coverage.py', codes.join(',')])
      targetedSync.after_missing = covAfter.missing_details || {}
      targetedSync.after_codes = covAfter.codes || null
    }
  }

  const children = []
  if (reuse.length) {
    for (const rid of reuse) { const c = loadChild(rid); if (c) children.push(c) }
  } else {
    for (const r of reps) children.push(await runChild(r.code, r.name, runId))
  }
  const okChildren = children.filter((c) => c.runId)
  // 代表企业财务与估值对比：复用 compare_values（四表全局共同期 + 估值日 + freshness）
  let peers = null
  if (okChildren.length >= 2) {
    try {
      const cmp = pyJson(['driver/calculation/py/compare_values.py', okChildren.map((c) => c.obj.code).join(',')], 120000)
      peers = buildPeers(cmp, okChildren.map((c) => ({ code: c.obj.code, name: c.obj.name || c.obj.code })))
    } catch { peers = null }
  }
  const refs = industryRefs(facts, peers)
  const scope = { type: res.scope_type, user_term: res.user_term || industry, industry, mapping: res.how }
  const syn = await synthesize(task, industry, facts, okChildren, refs, scope, peers, targetedSync)

  const dels = children.map((c) => ((c.vj || {}).delivery_status) || 'BLOCKED')
  let delivery = dels.includes('BLOCKED') ? 'BLOCKED'
    : dels.includes('PARTIAL') ? 'PARTIAL'
      : 'PASS_WITH_WARNINGS'      // 行业层 5 项数据 unknown → 至少带警告交付
  // 细分行业无本地分类（proxy）：用户要的核心对象没有直接答案 → PARTIAL
  if (scope.type === 'proxy' && delivery !== 'BLOCKED') delivery = 'PARTIAL'
  // 行业综合判断缺失 = 本轮核心业务内容未完成 → PARTIAL（不包装成带警告）
  if (syn.status !== 'ok' && delivery !== 'BLOCKED') delivery = 'PARTIAL'

  const body = render({ task, runId, industry, scopeNote: res.how || 'vocab', facts, children: okChildren, syn, delivery, scope, peers, targetedSync })
  const outDir = join(OUT, runId)
  mkdirSync(outDir, { recursive: true })
  const report = join(outDir, 'report.md')
  writeFileSync(report, body, 'utf8')
  const verdict = {
    task, run: runId, report_type: 'industry',
    subjects: [scope.type === 'proxy' ? scope.user_term : industry],
    industry, industry_scope: res,
    scope,
    reused_from: reuse.length ? reuse : null,
    core_status: facts.core_status || null,
    representatives: facts.representatives || [],
    execution_status: okChildren.length === children.length ? 'FULL' : 'PARTIAL',
    // FIN-V1-P1 状态语义对齐 fin-review-policy §4.1：exact + PASS_WITH_WARNINGS → 目标覆盖 FULL；proxy/PARTIAL → PARTIAL
    research_status: delivery === 'BLOCKED' ? 'BLOCKED' : (delivery === 'PARTIAL' ? 'PARTIAL' : 'FULL'),
    delivery_status: delivery,
    data_quality: { grade: 'WARN', note: scope.type === 'proxy'
      ? `细分行业「${scope.user_term}」无本地分类，行业数据为「${industry}」proxy；规模/供需/份额/产业链/官方行业指数不可用`
      : '行业规模/供需/周期/份额/产业链/官方行业指数无本地数据源；行情为成员等权代理' },
    classification: facts.classification || null,
    index: facts.index || null,
    facts: {
      breadth: facts.breadth, freshness: facts.freshness || null, index: facts.index || null,
      classification: facts.classification || null,
      members: {
        asof: (facts.members || {}).asof, members: (facts.members || {}).members, with_quote: (facts.members || {}).with_quote,
        total_mv_yi: (facts.members || {}).total_mv_yi, top5_share_pct: (facts.members || {}).top5_share_pct,
        top10_share_pct: (facts.members || {}).top10_share_pct, pe_median: (facts.members || {}).pe_median,
        pe_p25: (facts.members || {}).pe_p25, pe_p75: (facts.members || {}).pe_p75,
        pb_median: (facts.members || {}).pb_median, pb_p25: (facts.members || {}).pb_p25, pb_p75: (facts.members || {}).pb_p75,
        pe_sample: (facts.members || {}).pe_sample, pb_sample: (facts.members || {}).pb_sample,
      },
      unavailable: (facts.unavailable || []).map((u) => u.item),
    },
    peers: peers ? {
      source: peers.source, global_financial_period: peers.global_financial_period, valuation_period: peers.valuation_period,
      freshness: peers.freshness, rows: peers.rows, not_applicable: peers.not_applicable,
    } : null,
    targeted_sync: targetedSync,
    children: children.map((c) => ({ code: c.obj.code, name: c.obj.name, runId: c.runId || null, report: c.report || null,
      delivery: (c.vj || {}).delivery_status || 'BLOCKED' })),
    synthesis: { status: syn.status, error: syn.error || null, kept_items: syn.kept_items || 0, invalid_refs: syn.invalid_refs || 0,
      sections: (syn.sections || []).map((s) => ({ key: s.key, items: s.items.length })), conclusion: syn.conclusion || null,
      limitations: syn.limitations || [] },
    report, at: stamp(),
  }
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8')
  registerRunObservable(runId, {}, verdict, join(outDir, 'verdict.json'))
  console.log(JSON.stringify({ ok: delivery !== 'BLOCKED', runId, industry, scope, delivery, children: verdict.children,
    reports: verdict.synthesis.sections, report, verdict: join(outDir, 'verdict.json') }))
  process.exit(delivery === 'BLOCKED' ? 3 : 0)
}

if ((process.argv[1] || '').replace(/\\/g, '/').endsWith('driver/engines/industry/industry.mjs')) main()
