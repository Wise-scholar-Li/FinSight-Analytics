#!/usr/bin/env node
/**
 * @file market.mjs
 * @brief 市场研究（FIN-R12）：市场事实 → 综合判断（引用校验）→ 12 节报告 → 归档。
 * @details 复用 ask / registerRun；不虚构个股子任务（市场级聚合研究）。
 * @usage node aios-core/market.mjs --task "分析当前中国 A 股市场，包括..."
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ask } from '../stock/core.mjs'
import { registerRunObservable } from '../../archive/archive.mjs'
import { RESEARCH_ROOT } from '../../core/paths/index.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const VENV_PY = process.platform === 'win32' ? join(ROOT, '.venv', 'Scripts', 'python.exe') : join(ROOT, '.venv', 'bin', 'python')
const COMPILED_PY = join(ROOT, 'runtime', 'python', 'finsight-py.exe')
const PY = process.env.FINSIGHT_PY || (existsSync(COMPILED_PY) ? COMPILED_PY : (existsSync(VENV_PY) ? VENV_PY : (process.platform === 'win32' ? 'python' : 'python3')))
if (!process.env.FINSIGHT_ROOT) process.env.FINSIGHT_ROOT = ROOT
if (!process.env.FINSIGHT_PY && existsSync(PY)) process.env.FINSIGHT_PY = PY
const OUT = RESEARCH_ROOT
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (k) => process.argv.includes(k)
const stamp = () => new Date().toISOString()

const SECTIONS = [
  ['performance', '市场整体表现'],
  ['breadth', '市场宽度与内部结构'],
  ['activity', '成交与活跃度'],
  ['rotation', '行业强弱与轮动'],
  ['style', '市场风格'],
  ['valuation', '估值水平'],
  ['capital', '资金与宏观环境'],
  ['risks', '主要风险'],
  ['variables', '未来关键观察变量'],
]

function pyJson(args, timeout = 240000) {
  const out = execFileSync(PY, args, {
    cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  })
  return JSON.parse(String(out))
}

/** 可引用指标（真实字段，数值来自 market_facts） */
function buildRefs(f) {
  const refs = new Map()
  const add = (k, v, label, unit) => { if (typeof v === 'number') refs.set(`market:${k}`, { value: v, label, unit }) }
  for (const i of (f.indices || {}).items || []) {
    add(`${i.code}.close`, i.close, `${i.name} 收盘`, i.code)
    add(`${i.code}.chg`, i.chg_pct, `${i.name} 当日涨跌幅`, '%')
    add(`${i.code}.ret20`, i.ret20, `${i.name} 20日涨跌`, '%')
    add(`${i.code}.ret60`, i.ret60, `${i.name} 60日涨跌`, '%')
    add(`${i.code}.ret250`, i.ret250, `${i.name} 250日涨跌`, '%')
    add(`${i.code}.vol20`, i.vol20, `${i.name} 20日波动率`, '%')
    add(`${i.code}.amount_yi`, i.amount_yi, `${i.name} 成交额`, '亿元')
  }
  const b = f.breadth || {}
  add('breadth.up_ratio', b.up_ratio, '上涨家数占比', '%')
  add('breadth.down_ratio', b.down_ratio, '下跌家数占比', '%')
  add('breadth.up', b.up, '上涨家数', '家')
  add('breadth.down', b.down, '下跌家数', '家')
  add('breadth.total', b.total, '有效样本家数', '家')
  add('breadth.limit_up', b.limit_up, '涨停家数', '家')
  add('breadth.limit_down', b.limit_down, '跌停家数', '家')
  add('breadth.broke_rate', b.broke_rate, '炸板率', '%')
  const a = f.amount || {}
  add('amount.total_yi', a.total_yi, '全 A 成交额', '亿元')
  add('amount.mean20_yi', a.mean20_yi, '20日均成交额', '亿元')
  add('amount.ratio_vs_20d', a.ratio_vs_20d, '成交额/20日均值', '倍')
  for (const [k, v] of Object.entries(a.by_market_yi || {})) add(`amount.${k}_yi`, v, `${k} 成交额`, '亿元')
  const ind = f.industries || {}
  for (const x of ind.top || []) add(`ind.${x.industry}.chg20`, x.chg_20d_cum, `${x.industry} 20日累计中位涨跌`, '%')
  for (const x of ind.bottom || []) add(`ind.${x.industry}.chg20`, x.chg_20d_cum, `${x.industry} 20日累计中位涨跌`, '%')
  const v = f.valuation || {}
  add('valuation.pe', v.pe_median, '全 A PE 中位数', '倍')
  add('valuation.pb', v.pb_median, '全 A PB 中位数', '倍')
  add('valuation.pe_pct', v.pe_pct, 'PE 本地窗口分位', '%')
  add('valuation.pb_pct', v.pb_pct, 'PB 本地窗口分位', '%')
  const mf = f.moneyflow || {}
  add('moneyflow.latest', mf.latest_yi, '主力资金净流入（最新）', '亿元')
  add('moneyflow.sum5', mf.sum5_yi, '主力资金净流入（5日）', '亿元')
  add('moneyflow.sum20', mf.sum20_yi, '主力资金净流入（20日）', '亿元')
  const m = f.macro || {}
  for (const k of ['cpi', 'ppi', 'gdp', 'pmi_m', 'pmi_n']) {
    const x = m[k]
    if (x && typeof x.value === 'number') add(`macro.${k}`, x.value, `${x.label}（${x.period}）`, x.unit || '')
  }
  if (m.treasury) {
    add('macro.y10', m.treasury.y10, '美债10Y收益率', '%')
    add('macro.y30', m.treasury.y30, '美债30Y收益率', '%')
  }
  return refs
}

async function synthesize(task, facts, refs) {
  const allowed = new Set(refs.keys())
  const input = {
    task,
    scope: facts.scope,
    freshness: facts.freshness || null,
    asof: (facts.scope || {}).asof,
    indices: (facts.indices || {}).items,
    breadth: facts.breadth,
    amount: facts.amount,
    industries: { count: (facts.industries || {}).count, top: (facts.industries || {}).top, bottom: (facts.industries || {}).bottom, proxy: true },
    valuation: facts.valuation,
    moneyflow: facts.moneyflow,
    macro: facts.macro,
    unavailable: (facts.unavailable || []).map((u) => u.label),
    allowed_refs: [...allowed].slice(0, 300),
  }
  const system = [
    '你是 FinSight 市场研究器（只输出 JSON）。',
    '输出：{"summary":"...","sections":[{"key":"performance|breadth|activity|rotation|style|valuation|capital|risks|variables","items":[{"text":"...","refs":["market:xxx"],"kind":"fact|calc|infer|unknown"}]}],"conclusion":"...","limitations":["..."]}',
    '硬规则：',
    '1) 九个 section 必须全给；无证据的写 kind=unknown 并说明缺什么。',
    '2) 不得只总结指数涨跌；必须讨论内部结构（宽度/涨跌分布）与行业分化。',
    '3) 成交额 ≠ 资金净流入；资金只能引用 moneyflow:*（并注明 tushare 口径 proxy=待测）。',
    '4) 估值分位只能引用 valuation.pe_pct/pb_pct，并注明分位窗口只有本地样本长度（215 交易日），不得称为长周期历史分位。',
    '5) 风格（大盘/小盘/成长/价值）本地无数据 → 只能写 unknown，不得按市值臆造。',
    '6) 不得把相关性写成因果（如"成交额上升导致上涨"）。',
    '7) 只能引用 allowed_refs；每条至少 1 个引用。',
    '8) 若 freshness.status=stale，必须在摘要与首个 section 明确写"数据非最新：截至 <data_asof>，落后 <lag> 个交易日"，不得用"当前/最新"描述该数据。',
  ].join('\n')
  try {
    const j = await ask(system, `研究任务：${task}\n\n结构化市场事实：\n${JSON.stringify(input).slice(0, 24000)}`, 180000)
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

function n(v, unit = '') { return typeof v === 'number' ? `${v}${unit}` : '-' }

function render({ task, runId, facts, syn, delivery }) {
  const L = []
  const f = facts
  const b = f.breadth || {}
  const a = f.amount || {}
  const v = f.valuation || {}
  const mf = f.moneyflow || {}
  const ind = f.industries || {}
  const m = f.macro || {}
  const asof = (f.scope || {}).asof || '-'
  L.push('# FinSight 市场研究报告：中国 A 股市场', '')
  L.push(`- run: \`${runId}\` ｜ 时间: ${stamp()} ｜ 数据截至: ${asof}`)
  L.push(`- 用户任务：${task}`)
  L.push(`- **交付状态：${delivery}** ｜ 市场范围：A 股（沪/深/京）`)

  L.push('## 一、研究对象与范围')
  L.push('- 对象：中国 A 股市场（沪市 / 深市 / 北交所）')
  L.push(`- 期间：最新交易日 ${asof}；指数统计窗口 ${(f.indices || {}).items?.[0]?.range?.join('~') || '-'}`)
  if (f.freshness && f.freshness.status && f.freshness.status !== 'unknown') {
    L.push(`- **数据时效**：${f.freshness.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${f.freshness.note}`)
  }
  L.push('- 口径：指数=东财日线；宽度/成交=全 A 快照聚合；行业=成员中位数（proxy）；估值/资金=tushare 日聚合')

  L.push('## 二、主要指数表现')
  L.push('| 指数 | 收盘 | 当日 | 20日 | 60日 | 20日波动率 | 成交额(亿) |')
  L.push('| :-- | :-- | :-- | :-- | :-- | :-- | :-- |')
  for (const i of (f.indices || {}).items || []) {
    L.push(`| ${i.name}(${i.code}) | ${n(i.close)} | ${n(i.chg_pct, '%')} | ${n(i.ret20, '%')} | ${n(i.ret60, '%')} | ${n(i.vol20, '%')} | ${n(i.amount_yi)} |`)
  }
  L.push(`> 来源：${(f.indices || {}).items?.[0]?.source || '-'}；窗口 ${(f.indices || {}).items?.[0]?.days || '-'} 个交易日`)
  L.push('')

  L.push('## 三、市场宽度')
  L.push(`- 上涨 **${b.up ?? '-'}** 家 ／ 下跌 ${b.down ?? '-'} 家 ／ 平盘 ${b.flat ?? '-'} 家（样本 ${b.total ?? '-'} 家，${b.trade_date || '-'}）`)
  L.push(`- 上涨占比 **${n(b.up_ratio, '%')}** ｜ 下跌占比 ${n(b.down_ratio, '%')}`)
  L.push(`- 涨跌分布：${Object.entries(b.distribution || {}).map(([k, x]) => `${k}:${x}`).join(' ｜ ')}`)
  L.push(`- 涨停 ${b.limit_up ?? '-'} 家 ｜ 跌停 ${b.limit_down ?? '-'} 家 ｜ 炸板率 ${n(b.broke_rate, '%')}`)
  L.push(`> ${b.note || ''}`)
  L.push('')

  L.push('## 四、成交与活跃度')
  L.push(`- 全 A 成交额 **${n(a.total_yi, ' 亿元')}** ｜ 20 日均 ${n(a.mean20_yi, ' 亿元')} ｜ 比值 **${n(a.ratio_vs_20d, ' 倍')}**`)
  L.push(`- 分市场：${Object.entries(a.by_market_yi || {}).map(([k, x]) => `${k} ${x} 亿`).join(' ｜ ')}`)
  L.push(`> ${a.note || ''}（来源 ${a.source || '-'}，窗口 ${a.window_days || '-'} 日）`)
  L.push('')

  L.push('## 五、行业表现与轮动')
  L.push(`- 覆盖 ${ind.count ?? '-'} 个行业（成员中位数聚合，proxy）；按 20 日累计中位涨跌排序`)
  L.push(`- 领涨：${(ind.top || []).map((x) => `${x.industry} ${x.chg_20d_cum}%`).join('、') || '-'}`)
  L.push(`- 领跌：${(ind.bottom || []).map((x) => `${x.industry} ${x.chg_20d_cum}%`).join('、') || '-'}`)
  L.push(`> ${ind.note || ''}`)
  L.push('')

  L.push('## 六、市场风格')
  L.push('- **unknown**：本地无大盘/小盘/成长/价值风格指数与风格分类数据，不按市值臆造风格结论')
  L.push('')

  L.push('## 七、市场估值')
  L.push(`- 全 A PE 中位 **${n(v.pe_median, ' 倍')}** ｜ PB 中位 **${n(v.pb_median, ' 倍')}**（样本 ${v.sample ?? '-'} 家，${v.asof || '-'}）`)
  L.push(`- 本地窗口分位：PE **${n(v.pe_pct, '%')}** ｜ PB **${n(v.pb_pct, '%')}**（窗口 ${v.window_days ?? '-'} 个交易日）`)
  L.push(`> ${v.note || ''}`)
  L.push('')

  L.push('## 八、资金与宏观环境')
  L.push(`- 主力资金净流入：最新 ${n(mf.latest_yi, ' 亿元')} ｜ 5 日 ${n(mf.sum5_yi, ' 亿元')} ｜ 20 日 ${n(mf.sum20_yi, ' 亿元')}（口径 ${mf.source || '-'}，proxy=${mf.proxy}，证据等级 ${mf.evidence_level || '-'}）`)
  L.push(`- 宏观：${['cpi', 'ppi', 'gdp', 'pmi_m', 'pmi_n'].map((k) => {
    const x = m[k]
    if (!x) return null
    const u = { pct: '%', index: '', '%': '%' }[String(x.unit || '')] ?? (x.unit || '')
    return `${x.label} ${x.value}${u}（${x.period}）`
  }).filter(Boolean).join(' ｜ ') || 'unknown'}`)
  L.push(`- 海外利率：美债 10Y ${n((m.treasury || {}).y10, '%')} ｜ 30Y ${n((m.treasury || {}).y30, '%')}（${(m.treasury || {}).asof || '-'}，${(m.treasury || {}).source || '-'}）`)
  L.push('- 缺失：汇率、两融、北向资金（本地无数据源，标 unknown）')
  L.push('')

  L.push('## 九、市场综合判断（模型推理 + 引用校验）')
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

  L.push('## 十、主要机会和风险')
  const risk = (syn.sections || []).find((s) => s.key === 'risks')
  if (risk && risk.items.length) for (const it of risk.items) L.push(`- ${it.text}（${it.refs.map((r) => `\`${r}\``).join('、')}）`)
  else L.push('- 证据不足，未形成风险清单')
  L.push('')

  L.push('## 十一、证据、数据质量与未知')
  L.push(`- 可用数据：指数 ${(f.indices || {}).items?.length || 0} 个（${(f.indices || {}).items?.[0]?.days || 0} 交易日）｜宽度/成交（全 A 快照）｜行业 ${ind.count || 0} 个（proxy）｜估值 ${v.window_days || 0} 日｜资金 ${mf.window_days || ''}${mf.asof || ''}`)
  L.push('- 未知项：' + ((f.unavailable || []).map((u) => u.label).join('；') || '无'))
  if (syn.status === 'ok') L.push(`- 综合判断：有效引用 ${syn.kept_items} 条 ｜ 无效引用 ${syn.invalid_refs} 处（已剔除）`)
  for (const l of (syn.limitations || []).slice(0, 6)) L.push(`  - 限制：${l}`)
  L.push('')

  L.push('## 十二、Verdict 与交付状态')
  L.push(`- 交付：**${delivery}**`)
  L.push(`- 结论：${syn.conclusion || '证据不足，未形成综合结论'}`)
  L.push('')
  return L.join('\n')
}

async function main() {
  const task = arg('--task')
  if (!task) { console.error('用法：--task "分析当前中国A股市场..."'); process.exit(2) }
  const facts = pyJson(['driver/calculation/py/market_facts.py'])
  if (has('--dry')) { console.log(JSON.stringify({ ok: true, dry: true, asof: (facts.scope || {}).asof })); process.exit(0) }
  const refs = buildRefs(facts)
  const syn = await synthesize(task, facts, refs)
  const runId = createHash('sha256').update(`${task}${Date.now()}`).digest('hex').slice(0, 12)
  const delivery = syn.status === 'ok' ? 'PASS_WITH_WARNINGS' : 'PARTIAL'   // 风格/汇率/两融缺失 + 资金 proxy
  const body = render({ task, runId, facts, syn, delivery })
  const outDir = join(OUT, runId)
  mkdirSync(outDir, { recursive: true })
  const report = join(outDir, 'report.md')
  writeFileSync(report, body, 'utf8')
  const verdict = {
    task, run: runId, report_type: 'market', subjects: ['A股市场'],
    scope: facts.scope,
    execution_status: 'FULL',
    // FIN-V1-P1 状态语义对齐 fin-review-policy §4.1：目标覆盖完成（PASS/PASS_WITH_WARNINGS）→ FULL；综合判断失败/数据缺失降级由 delivery 表达
    research_status: (delivery === 'PASS' || delivery === 'PASS_WITH_WARNINGS') ? 'FULL' : 'PARTIAL',
    delivery_status: delivery,
    data_quality: { grade: 'WARN', note: '行业宽度与资金为 proxy；风格/汇率/两融/北向/指数成分不可用' },
    facts: {
      asof: (facts.scope || {}).asof,
      freshness: facts.freshness || null,
      indices: ((facts.indices || {}).items || []).map((x) => x.name),
      breadth: { up: facts.breadth?.up, down: facts.breadth?.down, up_ratio: facts.breadth?.up_ratio, total: facts.breadth?.total },
      amount: { total_yi: facts.amount?.total_yi, mean20_yi: facts.amount?.mean20_yi, ratio: facts.amount?.ratio_vs_20d },
      industries: { count: facts.industries?.count, top: (facts.industries?.top || []).map((x) => x.industry) },
      valuation: { pe: facts.valuation?.pe_median, pb: facts.valuation?.pb_median, pe_pct: facts.valuation?.pe_pct, window_days: facts.valuation?.window_days },
      moneyflow: { latest: facts.moneyflow?.latest_yi, sum20: facts.moneyflow?.sum20_yi, proxy: facts.moneyflow?.proxy },
      unavailable: (facts.unavailable || []).map((u) => u.item),
    },
    synthesis: { status: syn.status, error: syn.error || null, kept_items: syn.kept_items || 0, invalid_refs: syn.invalid_refs || 0,
      sections: (syn.sections || []).map((s) => ({ key: s.key, items: s.items.length })),
      conclusion: syn.conclusion || null, limitations: syn.limitations || [] },
    report, at: stamp(),
  }
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8')
  registerRunObservable(runId, {}, verdict, join(outDir, 'verdict.json'))
  console.log(JSON.stringify({ ok: delivery !== 'BLOCKED', runId, delivery, asof: verdict.facts.asof,
    sections: verdict.synthesis.sections, report, verdict: join(outDir, 'verdict.json') }))
  process.exit(delivery === 'BLOCKED' ? 3 : 0)
}

if ((process.argv[1] || '').replace(/\\/g, '/').endsWith('driver/engines/market/market.mjs')) main()
