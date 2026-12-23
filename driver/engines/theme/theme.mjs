#!/usr/bin/env node
/**
 * @file theme.mjs
 * @brief 主题研究（FIN-R13）：主题识别 → 行业映射（真实 vocab 约束）→ 关联公司 → 独立研究 → 主题综合判断 → 报告 → 归档。
 * @details 本地无产业链/概念/主营构成数据：产业链与"核心业务关联"一律标 unknown，不编造。
 * @usage node aios-core/theme.mjs --task "分析 AI 算力产业链的投资机会…" [--children runId,...]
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
const REP_N = 3

const SECTIONS = [
  ['demand', '需求与市场空间'],
  ['tech', '技术成熟度与发展阶段'],
  ['chain', '产业链关键环节'],
  ['supply', '供需关系'],
  ['competition', '竞争格局'],
  ['companies', '代表公司业务关联'],
  ['financials', '财务兑现能力'],
  ['valuation', '估值与市场表现'],
  ['risks', '主要风险'],
  ['variables', '关键观察变量'],
]

function pyJson(args, timeout = 240000) {
  const out = execFileSync(PY, args, { cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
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
  if (g.verdict !== 'PASS') return { failed: 'gate', obj: { code, name }, findings: g.findings }
  const rid = createHash('sha256').update(`${goal}${code}${Date.now()}`).digest('hex').slice(0, 12)
  const ex = await execute(plan, rid, goal)
  ex.__parent = aggId
  const d = deliver(goal, plan, g, ex, rid)
  const vj = JSON.parse(readFileSync(d.verdict, 'utf8'))
  let parts = {}
  try { parts = JSON.parse(readFileSync(join(STATE, rid, 's1.out.md'), 'utf8')).parts || {} } catch { parts = {} }
  return { obj: { code, name }, runId: rid, state: d.state, report: d.report, verdict: d.verdict, vj, parts }
}

/** 主题 → 真实行业（模型只在 110 个真实行业名中选，必须校验） */
async function mapIndustries(task) {
  const vocab = pyJson(['driver/calculation/py/theme_resolve.py', '--industries']).industries || []
  try {
    const j = await ask(
      '你是 FinSight 主题研究员。只输出 JSON：{"theme":"主题名","industries":["行业名"],"reasons":["..."],"unknown":["..."]}。' +
      '规则：① industries 只能从给定行业列表中原样选择（1~3 个），不得造行业；② 只选与主题有**直接业务关联**的行业；' +
      '③ 若主题跨行业无法映射，industries 留空并在 unknown 说明；④ 不得把"概念股"当依据。',
      `主题研究需求：${task}\n\n真实行业列表（stock_basic 110 个）：${vocab.join('、')}`, 120000)
    const picked = (j.industries || []).filter((x) => vocab.includes(x)).slice(0, 3)
    return { theme: String(j.theme || task).slice(0, 60), industries: picked, reasons: j.reasons || [], unknown: j.unknown || [], vocab_size: vocab.length }
  } catch (e) {
    return { theme: task.slice(0, 60), industries: [], reasons: [], unknown: [`行业映射失败：${String(e.message || e)}`], vocab_size: vocab.length }
  }
}

function industryRefs(factsByInd) {
  const refs = new Map()
  for (const f of factsByInd) {
    const ind = f.industry
    const b = f.breadth || {}
    const m = f.members || {}
    const add = (k, v, label) => { if (typeof v === 'number') refs.set(`theme:${ind}.${k}`, { value: v, label }) }
    add('members', m.members, `${ind} 成员数`)
    add('total_mv_yi', m.total_mv_yi, `${ind} 总市值`)
    add('top5_share_pct', m.top5_share_pct, `${ind} 前五市值集中度`)
    add('pe_median', m.pe_median, `${ind} PE 中位`)
    add('pb_median', m.pb_median, `${ind} PB 中位`)
    add('adv_ratio', b.adv_ratio, `${ind} 当日上涨占比`)
    add('adv_ratio_20d_mean', b.adv_ratio_20d_mean, `${ind} 20日均上涨占比`)
    add('chg_median', b.chg_median, `${ind} 当日中位涨跌`)
    add('chg_median_20d_cum', b.chg_median_20d_cum, `${ind} 20日累计中位涨跌`)
    add('amount_yi', b.amount_yi, `${ind} 成交额`)
  }
  return refs
}

async function synthesize(task, theme, industries, factsByInd, children, refs, freshness) {
  const allowed = new Set(refs.keys())
  for (const c of children) {
    let claims = []
    try { claims = JSON.parse(readFileSync(join(STATE, c.runId, 'claims.json'), 'utf8')) || [] } catch { claims = [] }
    const ok = new Set((((c.vj || {}).factcheck || {}).results || []).filter((r) => r.status === 'verified').map((r) => r.id))
    for (const x of claims) if (ok.has(x.id)) allowed.add(`${c.runId}:${x.id}`)
  }
  const input = {
    task, theme,
    price_freshness: freshness,
    industry_mapping: industries,
    chain_note: '本地无产业链/概念/主营构成数据：上游/中游/下游环节与"核心业务关联"无法确证',
    industries_facts: factsByInd.map((f) => ({ industry: f.industry, breadth: f.breadth, members: f.members, unavailable: (f.unavailable || []).length })),
    companies: children.map((c) => ({
      code: c.obj.code, name: c.obj.name, runId: c.runId, delivery: (c.vj || {}).delivery_status,
      coverage: ((c.vj || {}).coverage || {}).avg_coverage,
      verified_claims: (() => {
        let cl = []
        try { cl = JSON.parse(readFileSync(join(STATE, c.runId, 'claims.json'), 'utf8')) || [] } catch { cl = [] }
        const ok = new Set((((c.vj || {}).factcheck || {}).results || []).filter((r) => r.status === 'verified').map((r) => r.id))
        return cl.filter((x) => ok.has(x.id)).map((x) => ({ id: `${c.runId}:${x.id}`, claim: x.claim, value: x.value ?? null, unit: x.unit ?? null })).slice(0, 10)
      })(),
    })),
    allowed_refs: [...allowed].slice(0, 300),
  }
  const system = [
    '你是 FinSight 主题研究器（只输出 JSON）。',
    '输出：{"summary":"...","sections":[{"key":"demand|tech|chain|supply|competition|companies|financials|valuation|risks|variables","items":[{"text":"...","refs":["theme:..."|"runId:Cxxx"],"kind":"fact|calc|infer|unknown"}]}],"conclusion":"...","limitations":["..."]}',
    '硬规则：',
    '1) 十个 section 必须全给；无证据写 kind=unknown 并说明缺什么。',
    '2) 本地无产业链/概念/主营构成数据 → 上游/中游/下游环节、以及"核心业务关联"只能 unknown，禁止按行业标签或概念热度认定为核心公司。',
    '3) 主题行业映射是模型从真实行业表中选取的口径对齐，不等于主题的精确范围；引用行业数据时必须说明是框架 proxy。',
    '4) 不得仅凭股价涨幅或概念热度给出投资价值结论；不得把相关性写成因果。',
    '5) 只能引用 allowed_refs；每条至少 1 个引用。',
    '6) 若 price_freshness.status=stale，必须在 summary 明确写"行情非最新：截至 <data_asof>，落后 <lag_trading_days> 个交易日"，不得称当前市场表现。',
  ].join('\n')
  try {
    const j = await ask(system, `研究任务：${task}\n\n结构化输入：\n${JSON.stringify(input).slice(0, 24000)}`, 180000)
    let invalid = 0
    const sections = []
    for (const [key] of SECTIONS) {
      const sec = (j.sections || []).find((s) => s && s.key === key) || { items: [] }
      const items = []
      for (const it of sec.items || []) {
        const ok = (it.refs || []).filter((r) => allowed.has(String(r)))
        invalid += (it.refs || []).length - ok.length
        const kind = ['fact', 'calc', 'infer', 'unknown'].includes(it.kind) ? it.kind : 'infer'
        if (!ok.length && kind !== 'unknown') continue
        items.push({ text: String(it.text || '').slice(0, 400), refs: ok, kind })
      }
      sections.push({ key, items })
    }
    return {
      status: 'ok', sections, invalid_refs: invalid,
      kept_items: sections.reduce((a, s) => a + s.items.length, 0),
      summary: String(j.summary || '').slice(0, 500), conclusion: String(j.conclusion || '').slice(0, 800),
      limitations: j.limitations || [], model: process.env.FINSIGHT_PLAN_MODEL || 'deepseek-chat',
    }
  } catch (e) {
    return { status: 'failed', error: String(e.message || e).slice(0, 200), sections: [], limitations: [] }
  }
}

function n(v, u = '') { return typeof v === 'number' ? `${v}${u}` : '-' }

function render({ task, runId, theme, mapping, factsByInd, children, syn, delivery }) {
  const L = []
  const asof = (factsByInd.find((f) => (f.breadth || {}).asof) || {}).breadth?.asof || '-'
  L.push(`# FinSight 主题研究报告：${theme}`, '')
  L.push(`- run: \`${runId}\` ｜ 时间: ${stamp()} ｜ 数据截至: ${asof}`)
  L.push(`- 用户任务：${task}`)
  L.push(`- **交付状态：${delivery}** ｜ 行业框架：${mapping.industries.join('、') || '未映射'} ｜ 代表公司：${children.length} 家`)

  L.push('## 一、主题研究对象与范围')
  L.push(`- 用户主题：**${theme}**`)
  L.push(`- 采用行业框架（proxy）：${mapping.industries.join('、') || '无（未匹配到真实行业）'}`)
  L.push(`- 映射方法：模型在 stock_basic 110 个真实行业中选取（vocab=${mapping.vocab_size}），需人工复核`)
  if (mapping.unknown && mapping.unknown.length) L.push(`- 映射未知：${mapping.unknown.join('；')}`)
  L.push('- 期间：行情最新交易日；公司财务最近报告期')
  const fresh = (factsByInd.find((f) => f && f.freshness) || {}).freshness || null
  if (fresh && fresh.status && fresh.status !== 'unknown') {
    L.push(`- **数据时效（行情）**：${fresh.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${fresh.note}`)
  }

  L.push('## 二、主题定义与边界')
  L.push('- 本地**没有**主题/概念/产业链分类数据：主题的精确边界（哪些公司算核心、哪些只是概念）**无法用本地证据确证**')
  L.push(`- 因此本报告采用「行业框架 proxy」：${mapping.industries.join('、') || '-'} 的成员数与估值只能代表这些行业，不代表「${theme}」的精确范围`)
  L.push('- 公司关联分级：core=核心业务关联（本地无主营构成数据，一律 unknown）；related=所属行业成员（proxy）；indirect/concept_only 需业务证据，本地无法判定')

  L.push('## 三、核心驱动因素')
  L.push('- **unknown**：本地无政策、技术路线、订单、装机量等驱动因素数据；不编造驱动强度')
  L.push('- 可观测的仅有市场定价代理：行业 20 日累计中位涨跌与成交额（proxy，非基本面驱动）')

  L.push('## 四、产业链结构')
  L.push('- **unknown**：本地无产业链上中下游环节与环节间供需数据')
  L.push('- 不提供环节划分与利润分配判断；下节仅列所属行业的成员分布，不等于产业链结构')

  L.push('## 五、上游分析')
  L.push('- **unknown**：无上游原材料/设备/供应商数据；不做推测性上游清单')
  L.push('')
  L.push('## 六、中游分析')
  for (const f of factsByInd) {
    const m = f.members || {}
    L.push(`- ${f.industry}（proxy）：成员 ${m.members ?? '-'} 家 ｜ 总市值 ${n(m.total_mv_yi, ' 亿元')} ｜ PE 中位 ${n(m.pe_median, ' 倍')} ｜ PB 中位 ${n(m.pb_median, ' 倍')} ｜ 前五集中度 ${n(m.top5_share_pct, '%')}`)
  }
  L.push('- 以上为行业聚合口径，**不是**主题中游环节数据；核心环节判定 unknown')
  L.push('')
  L.push('## 七、下游与应用')
  L.push('- **unknown**：无终端应用/需求侧数据（如算力租赁、云厂商资本开支、服务器出货）')
  L.push('')

  L.push('## 八、关联上市公司')
  L.push('| 公司 | 代码 | 所属行业 | 关联类别 | 依据 |')
  L.push('| :-- | :-- | :-- | :-- | :-- |')
  for (const c of children) {
    const f = factsByInd.find((x) => (x.representatives || []).some((r) => r.code === c.obj.code))
    const rep = ((f || {}).representatives || []).find((r) => r.code === c.obj.code) || {}
    L.push(`| ${c.obj.name} | ${c.obj.code} | ${(f || {}).industry || '-'} | related（行业成员 proxy） | 市值第 ${rep.rank || '-'} 位；仅证明属于该行业，未证实为核心业务关联 |`)
  }
  L.push('')
  L.push('> 核心业务关联（core）需要主营构成/收入占比证据，本地缺失 → 全部 unknown；不得因概念标签或名称认定为核心。')

  L.push('## 九、代表公司研究（独立 runId）')
  L.push('| 公司 | 代码 | runId | 交付 | 覆盖率 | 报告 |')
  L.push('| :-- | :-- | :-- | :-- | :-- | :-- |')
  for (const c of children) {
    L.push(`| ${c.obj.name} | ${c.obj.code} | \`${c.runId}\` | ${(c.vj || {}).delivery_status || '-'} | ${((c.vj || {}).coverage || {}).avg_coverage ?? '-'}% | \`data/research/${c.runId}/report.md\` |`)
  }
  L.push('')
  L.push('> 代表公司按行业框架内总市值排序取前 3，仅为可复现选样；各公司业务与主题的实际收入占比 unknown。')

  L.push('## 十、主题综合判断（模型推理 + 引用校验）')
  if (syn.status !== 'ok') {
    L.push(`- ⚠️ 综合判断不可用：${syn.error || '未执行'}`)
  } else {
    if (syn.summary) L.push(`> ${syn.summary}`, '')
    for (const [key, label] of SECTIONS) {
      const sec = syn.sections.find((s) => s.key === key)
      L.push(`### ${label}`)
      if (!sec || !sec.items.length) { L.push('- 证据不足，未形成判断'); L.push(''); continue }
      sec.items.forEach((it, i) => {
        L.push(`${i + 1}. ${it.text}`)
        L.push(it.kind === 'unknown' ? '   - 引用：无（本地无数据，unknown）'
          : `   - 引用：${it.refs.map((r) => `\`${r}\``).join('、')} ｜ 类型：${it.kind}`)
      })
      L.push('')
    }
  }

  L.push('## 十一、机会与风险')
  const risk = (syn.sections || []).find((s) => s.key === 'risks')
  if (risk && risk.items.length) for (const it of risk.items) L.push(`- ${it.text}（${it.refs.map((r) => `\`${r}\``).join('、')}）`)
  else L.push('- 证据不足，未形成风险清单')
  L.push('')

  L.push('## 十二、数据质量、证据与未知项')
  L.push(`- 行业框架：${mapping.industries.length} 个（成员中位数/估值中位数，proxy=true）`)
  L.push(`- 未知项：产业链环节、终端需求、政策/技术驱动、核心业务关联（主营构成）、概念归属`)
  if (syn.status === 'ok') L.push(`- 综合判断：有效引用 ${syn.kept_items} 条 ｜ 无效引用 ${syn.invalid_refs} 处（已剔除）`)
  for (const l of (syn.limitations || []).slice(0, 6)) L.push(`  - 限制：${l}`)
  L.push('')

  L.push('## 十三、结论与交付状态')
  L.push(`- 交付：**${delivery}**`)
  L.push(`- 结论：${syn.conclusion || '证据不足，未形成综合结论'}`)
  L.push('')
  return L.join('\n')
}

async function main() {
  const task = arg('--task')
  if (!task) { console.error('用法：--task "分析XX主题…" [--children runId,...]'); process.exit(2) }
  const mapping = await mapIndustries(task)
  if (has('--dry')) { console.log(JSON.stringify({ ok: true, dry: true, mapping })); process.exit(0) }
  const factsByInd = []
  for (const ind of mapping.industries) {
    const f = pyJson(['driver/calculation/py/industry_facts.py', ind, 'proxy', mapping.theme])
    factsByInd.push(f)
  }
  // 代表公司：跨行业合并按市值排序去重
  const reps = []
  for (const f of factsByInd) for (const r of (f.representatives || [])) reps.push({ ...r, industry: f.industry })
  reps.sort((a, b) => (b.mv_yi || 0) - (a.mv_yi || 0))
  const picked = reps.slice(0, REP_N)
  const runId = createHash('sha256').update(`${task}${Date.now()}`).digest('hex').slice(0, 12)
  const children = []
  const reuse = (arg('--children') || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (reuse.length) {
    for (const rid of reuse) { const c = loadChild(rid); if (c) children.push(c) }
  } else {
    for (const r of picked) children.push(await runChild(r.code, r.name, runId))
  }
  const okChildren = children.filter((c) => c.runId)
  const refs = industryRefs(factsByInd)
  const freshness = (factsByInd.find((f) => f && f.freshness) || {}).freshness || null
  const syn = await synthesize(task, mapping.theme, mapping, factsByInd, okChildren, refs, freshness)
  const dels = children.map((c) => ((c.vj || {}).delivery_status) || 'BLOCKED')
  let delivery = dels.includes('BLOCKED') ? 'BLOCKED' : dels.includes('PARTIAL') ? 'PARTIAL' : 'PASS_WITH_WARNINGS'
  if (syn.status !== 'ok' && delivery !== 'BLOCKED') delivery = 'PARTIAL'
  if (!mapping.industries.length && delivery !== 'BLOCKED') delivery = 'PARTIAL'
  const body = render({ task, runId, theme: mapping.theme, mapping, factsByInd, children: okChildren, syn, delivery })
  const outDir = join(OUT, runId)
  mkdirSync(outDir, { recursive: true })
  const report = join(outDir, 'report.md')
  writeFileSync(report, body, 'utf8')
  const verdict = {
    task, run: runId, report_type: 'theme', subjects: [mapping.theme],
    theme: mapping.theme, mapping,
    execution_status: okChildren.length === children.length ? 'FULL' : 'PARTIAL',
    // FIN-V1-P1 状态语义对齐 fin-review-policy §4.1：PASS/PASS_WITH_WARNINGS → 目标覆盖 FULL；PARTIAL（映射失败/综合失败）→ PARTIAL
    research_status: delivery === 'BLOCKED' ? 'BLOCKED' : (delivery === 'PARTIAL' ? 'PARTIAL' : 'FULL'),
    delivery_status: delivery,
    industries: factsByInd.map((f) => ({ industry: f.industry, members: (f.members || {}).members,
      total_mv_yi: (f.members || {}).total_mv_yi, pe_median: (f.members || {}).pe_median })),
    companies: children.map((c) => ({ code: c.obj.code, name: c.obj.name, runId: c.runId || null,
      category: 'related', report: c.report || null, delivery: (c.vj || {}).delivery_status || 'BLOCKED' })),
    children: children.map((c) => ({ code: c.obj.code, name: c.obj.name, runId: c.runId || null,
      report: c.report || null, delivery: (c.vj || {}).delivery_status || 'BLOCKED' })),
    reused_from: reuse.length ? reuse : null,
    core_relation: 'unknown（本地无主营构成/收入占比数据）',
    chain_structure: 'unknown（本地无产业链环节数据）',
    facts: { freshness },
    data_quality: { grade: 'WARN', note: '行业框架为 proxy；产业链/核心关联/驱动因素不可用' },
    synthesis: { status: syn.status, error: syn.error || null, kept_items: syn.kept_items || 0, invalid_refs: syn.invalid_refs || 0,
      sections: (syn.sections || []).map((s) => ({ key: s.key, items: s.items.length })),
      conclusion: syn.conclusion || null, limitations: syn.limitations || [] },
    report, at: stamp(),
  }
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8')
  registerRunObservable(runId, {}, verdict, join(outDir, 'verdict.json'))
  console.log(JSON.stringify({ ok: delivery !== 'BLOCKED', runId, theme: mapping.theme, industries: mapping.industries,
    delivery, children: verdict.companies, sections: verdict.synthesis.sections, report }))
  process.exit(delivery === 'BLOCKED' ? 3 : 0)
}

if ((process.argv[1] || '').replace(/\\/g, '/').endsWith('driver/engines/theme/theme.mjs')) main()
