#!/usr/bin/env node
/**
 * @file entry.mjs
 * @brief FinSight 统一业务入口（FIN-R15）：自然语言 → 路由 → 已有研究引擎 → 统一结果契约。
 * @details 路由只做分类与参数装配，**复用** 六类引擎与历史命令，不复制业务逻辑。
 * @usage
 *   node aios-core/entry.mjs --task "分析宁德时代的盈利能力和现金流"
 *   node aios-core/entry.mjs --task "..." --route-only    # 只输出路由，不执行
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { query } from '../archive/archive.mjs'
import { RESEARCH_ROOT } from '../core/paths/index.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
// FIN-V1-P1：Python 解释器解析统一（FINSIGHT_PY 覆盖 → 项目 .venv → PATH 兜底），避免 .venv 缺失时静默失败
const VENV_PY = process.platform === 'win32' ? join(ROOT, '.venv', 'Scripts', 'python.exe') : join(ROOT, '.venv', 'bin', 'python')
const COMPILED_PY = join(ROOT, 'runtime', 'python', 'finsight-py.exe')
const PY = process.env.FINSIGHT_PY || (existsSync(COMPILED_PY) ? COMPILED_PY : (existsSync(VENV_PY) ? VENV_PY : (process.platform === 'win32' ? 'python' : 'python3')))
if (!process.env.FINSIGHT_ROOT) process.env.FINSIGHT_ROOT = ROOT
if (!process.env.FINSIGHT_PY && existsSync(PY)) process.env.FINSIGHT_PY = PY
const NODE = process.execPath
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (k) => process.argv.includes(k)

const CODE_RE = /\d{6}\.(?:SH|SZ|BJ)/g
const RUN_RE = /\b([0-9a-f]{12})\b/g
const runIdsOf = (text) => [...new Set(text.match(RUN_RE) || [])]

function pyJson(args) {
  const r = spawnSync(PY, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
  const txt = String(r.stdout || '').trim()
  // 允许非 0 退出（如 multi_objects 在 <2 个标的时返回 3）：只要能解析出 JSON 就用
  const a = txt.indexOf('{')
  const b = txt.lastIndexOf('}')
  if (a < 0 || b <= a) return {}
  try {
    const v = JSON.parse(txt.slice(a, b + 1))
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}
  } catch { return {} }
}

/** 标的解析（复用 multi_objects：名称→代码 + 行业解析均来自真实数据） */
function objects(text) {
  try { return pyJson(['driver/calculation/py/multi_objects.py', text]).objects || [] } catch { return [] }
}

/** 历史操作的子意图与参数 */
function historyPlan(text) {
  const runIds = runIdsOf(text)          // FIN-V1-P1：支持显式指定一个或两个 runId（旧,新）
  const runId = runIds[0] || null
  const objs = objects(text)
  const subject = (objs[0] && (objs[0].code || objs[0].name)) || null
  const name = (objs[0] && (objs[0].name || objs[0].code)) || null
  if (/继续|接着|续研/.test(text)) {
    const focus = (text.match(/重点(?:更新|分析|看)?\s*([^。；;\n]+)/) || [])[1] || '更新最近一期数据'
    return { subroute: 'continue', base: runId, subject, name, focus }
  }
  if (/打开|查看/.test(text)) return { subroute: 'open', run: runId, subject, name }
  if (/比较|对比/.test(text)) return { subroute: 'compare', runs: runIds, subject, name }
  // 「最新/最近一次研究/报告」= 想看一眼已有结果 → 打开，而不是重新跑研究
  if (/(最新|最近)的?(一?次)?(研究|报告)/.test(text)) return { subroute: 'open', run: runId, subject, name }
  return { subroute: 'query', subject: subject || name, name, run: runId }
}

function classify(text) {
  const codes = [...new Set(text.match(CODE_RE) || [])]
  const objs = objects(text)
  const historyHint =
    /历史|之前|以前|上次|此前|过往|研究记录/.test(text)
    || /打开.{0,8}(报告|研究)/.test(text)
    || /(最新|最近)的?(一?次)?(研究|报告)/.test(text)
    || (/(比较|对比)/.test(text) && /(两次|历史|研究结果|上次|报告)/.test(text))
    || (/继续|接着/.test(text) && /研究|分析/.test(text))
    || runIdsOf(text).length > 0      // FIN-V1-P1：显式 runId 视为历史操作
  if (historyHint) return { route: 'history', plan: historyPlan(text) }
  // FIN-V1-P1：区分「市场整体」与业务词「市场份额/市场规模/市场空间/占有率…」——后者不是市场研究
  const bizMarket = /市场(?:中|里)?的?(?:份额|规模|空间|容量|占有率|地位|竞争力|拓展|营销)/.test(text)
  if (!bizMarket && /市场|大盘|A\s*股|指数|两市|涨跌停/.test(text)) return { route: 'market', codes, objs }
  // 主题信号强于行业：含「产业链/主题/赛道/概念/题材」时，即使出现"行业"字样也按主题研究
  if (/产业链|主题|赛道|概念|题材/.test(text)) return { route: 'theme', codes, objs }
  if (/行业|市场(?:中|里)?的?(?:规模|空间|容量)/.test(text)) return { route: 'industry', codes, objs }
  if (objs.length >= 2 || codes.length >= 2) return { route: 'multi', codes, objs }
  if (objs.length === 1 || codes.length === 1) return { route: 'stock', codes, objs }
  return { route: 'unknown', codes, objs }
}

function runNode(script, args) {
  const r = spawnSync(NODE, [join(ROOT, { 'core.mjs': 'driver/engines/stock/core.mjs', 'multi.mjs': 'driver/engines/multi/multi.mjs', 'industry.mjs': 'driver/engines/industry/industry.mjs', 'market.mjs': 'driver/engines/market/market.mjs', 'theme.mjs': 'driver/engines/theme/theme.mjs', 'history.mjs': 'driver/engines/history/history.mjs' }[script] || script), ...args], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  })
  const lines = String(r.stdout || '').trim().split('\n').filter(Boolean)
  const txt = String(r.stdout || '')
  let parsed = null
  // 优先整体解析（模块输出常为多行 pretty JSON），失败再退化为首尾大括号切片
  const a = txt.indexOf('{')
  const b = txt.lastIndexOf('}')
  if (a >= 0 && b > a) {
    try { parsed = JSON.parse(txt.slice(a, b + 1)) } catch { parsed = null }
  }
  if (!parsed) {
    for (let i = lines.length - 1; i >= 0 && !parsed; i--) {
      try { parsed = JSON.parse(lines[i]) } catch { /* 继续向上找 */ }
    }
  }
  return { exit: r.status, data: parsed, raw: String(r.stdout || ''), err: String(r.stderr || (r.error && r.error.message) || '').slice(-400) }
}

/** 历史操作：解析 run、调用 history.mjs */
function runHistory(plan, text) {
  const rows = query({ limit: 5000 })
  const bySubject = (s) => rows
    .filter((r) => (r.subjects || []).some((x) => String(x).includes(s)) || String(r.title || '').includes(s))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  // 个股问题优先个股报告，且「独立研究」优先于多股/行业/主题的子研究
  // （子研究也是 stock 类型，但用户说"最近一次研究"通常指独立完成的那份，FIN-R25）
  const preferStock = (list) => {
    const stock = list.filter((r) => r.research_type === 'stock')
    const pool = stock.length ? stock : list
    const standalone = pool.filter((r) => !r.parent_run_id)
    return standalone.length ? standalone : pool
  }
  const sub = plan.subject || plan.name
  if (plan.subroute === 'continue') {
    const base = plan.base || (sub ? (preferStock(bySubject(sub))[0] || {}).run_id : null)
    if (!base) return { ok: false, route: 'history', subroute: 'continue', status: 'PARTIAL', reason: '未找到可续研的历史个股研究', hint: '先做一次个股研究，或提供 runId' }
    return { ...runNode('history.mjs', ['continue', '--run', base, '--focus', plan.focus]), base, focus: plan.focus }
  }
  if (plan.subroute === 'open') {
    const list = sub ? preferStock(bySubject(sub)) : []
    const run = plan.run || (list[0] || {}).run_id
    if (!run) return { ok: false, route: 'history', subroute: 'open', status: 'PARTIAL', reason: '未找到可打开的历史研究', hint: '提供公司名或 runId' }
    return { ...runNode('history.mjs', ['open', '--run', run]), run }
  }
  if (plan.subroute === 'compare') {
    // FIN-V1-P1：显式给出两个 runId → 按用户顺序（旧,新）直接比较，不再走自动选型
    if (Array.isArray(plan.runs) && plan.runs.length >= 2) {
      return { ...runNode('history.mjs', ['compare', '--runs', `${plan.runs[0]},${plan.runs[1]}`]), runs: [plan.runs[0], plan.runs[1]] }
    }
    const list = sub ? preferStock(bySubject(sub)) : []
    const a = (plan.runs && plan.runs[0]) || (list[0] || {}).run_id
    const at = (rows.find((x) => x.run_id === a) || {}).research_type
    const b = (list.filter((r) => r.run_id !== a && r.research_type === at)[0] || {}).run_id
      || (list.filter((r) => r.run_id !== a)[0] || {}).run_id
    if (!a || !b) return { ok: false, route: 'history', subroute: 'compare', status: 'PARTIAL', reason: '同一对象的历史研究不足两次，无法比较', hint: '需要至少两次同类型研究' }
    // history.mjs compare 的语义是 --runs <旧>,<新>（报告标题 旧→新、旧值/新值、newly_added 以新研究为准）；
    // 这里 a 是最新、b 是上一次，必须按 [b, a] 传入，否则新旧颠倒（FIN-R27 实测发现）
    return { ...runNode('history.mjs', ['compare', '--runs', `${b},${a}`]), runs: [b, a] }
  }
  const args = ['query', '--limit', '20']
  if (plan.run) args.push('--run', plan.run)
  else if (sub) args.push('--subject', sub)
  return { ...runNode('history.mjs', args), subject: sub, run: plan.run || null }
}

/** 统一结果契约：状态只映射，不美化 */
function shape(route, subroute, r, extra = {}) {
  const d = r.data || {}
  const delRaw = d.delivery
  const delivery = (delRaw && typeof delRaw === 'object') ? (delRaw.to || null) : (delRaw || null)
  const deliveryFrom = (delRaw && typeof delRaw === 'object') ? (delRaw.from || null) : null
  // FIN-V1-P1：history compare 的 d.research 是 {from,to}；统一结果契约的 research 必须是字符串（to 状态），from 放 research_from
  const resRaw = d.research
  const research = (resRaw && typeof resRaw === 'object') ? (resRaw.to || null) : (resRaw || null)
  const researchFrom = (resRaw && typeof resRaw === 'object') ? (resRaw.from || null) : null
  const runId = d.runId || (d.new_run && d.new_run.runId) || (d.relations && d.relations.runId)
    || d.base || (Array.isArray(d.runs) ? d.runs[d.runs.length - 1] : null) || null
  let status = delivery || (d.ok === false ? 'PARTIAL' : (r.exit === 0 ? 'PASS' : 'FAILED'))
  const warnings = []
  if (d.dq && d.dq !== 'PASS') warnings.push(`数据质量：${d.dq}`)
  if (typeof research === 'string' && research && research !== 'FULL') warnings.push(`研究状态：${research}`)
  if (typeof delivery === 'string' && delivery && delivery !== 'PASS') warnings.push(`交付状态：${delivery}`)
  if (Array.isArray(d.unavailable) && d.unavailable.length) warnings.push(`材料缺失：${d.unavailable.slice(0, 3).join('；')}`)
  if (d.synthesis && d.synthesis.status === 'failed') warnings.push('综合判断失败')
  // 历史比较：0 项可比时不得报"干净 PASS"
  const cmpMetrics = d.metrics && typeof d.metrics === 'object' ? d.metrics : null
  if (cmpMetrics && cmpMetrics.compared === 0) {
    warnings.push('可比指标 0 项，比较结论有限')
    if (status === 'PASS') status = 'PASS_WITH_WARNINGS'
  }
  return {
    ok: r.exit === 0 && d.ok !== false,
    route, subroute, status,
    runId,
    delivery, delivery_from: deliveryFrom, research, research_from: researchFrom, dq: d.dq || null,
    subjects: d.subjects || (d.relations && d.relations.subjects)
      || (d.children ? d.children.map((c) => c.code || c) : null) || (d.theme ? [d.theme] : null),
    report: d.report || (d.materials && d.materials.report && d.materials.report.path) || null,
    summary: (d.synthesis && d.synthesis.conclusion) || (d.new_run && d.new_run.report) || null,
    warnings, exit: r.exit, error: r.err || null,
    ...extra,
    detail: d,
  }
}

/** 研究完成后触发轻量骨干同步：归档回填 + 分层记忆/财经保留快照刷新（不阻断回执） */
function syncBackboneAfterRun(route, subroute) {
  try {
    if (route === 'unknown') return
    if (route === 'history' && subroute !== 'continue') return
    const script = join(ROOT, 'driver', 'maintenance', 'backbone.mjs')
    if (!existsSync(script)) return
    if (!existsSync(join(ROOT, 'system', 'memory', 'store', 'memory.db'))) return
    spawnSync(NODE, [script, 'sync', '--quick', '--json'], {
      cwd: ROOT, env: { ...process.env, FINSIGHT_ROOT: ROOT }, encoding: 'utf8', timeout: 30000, stdio: 'ignore',
    })
  } catch { /* 骨干同步失败不影响研究回执 */ }
}

function main() {
  const task = arg('--task')
  if (!task) { console.log(JSON.stringify({ ok: false, status: 'FAILED', reason: '缺少 --task' })); process.exit(2) }
  const c = classify(task)
  if (has('--route-only')) {
    console.log(JSON.stringify({ ok: true, route: c.route, plan: c.plan || null, objects: c.objs || [], codes: c.codes || [] }, null, 2))
    return
  }
  let out
  if (c.route === 'history') {
    const r = runHistory(c.plan, task)
    out = shape('history', c.plan.subroute, { data: r.data || r, exit: r.exit ?? (r.ok === false ? 4 : 0), err: r.err || null },
      { base: r.base || null, runs: r.runs || null, focus: r.focus || null, run: r.run || null })
    if (r.ok === false) { out.ok = false; out.status = r.status || 'PARTIAL'; out.reason = r.reason; out.hint = r.hint }
  } else if (c.route === 'stock') {
    out = shape('stock', null, runNode('core.mjs', ['--task', task]))
  } else if (c.route === 'multi') {
    const reuse = arg('--children')
    out = shape('multi', null, runNode('multi.mjs', reuse ? ['--task', task, '--reuse', reuse] : ['--task', task]))
  } else if (c.route === 'industry') {
    const kids = arg('--children')
    out = shape('industry', null, runNode('industry.mjs', kids ? ['--task', task, '--children', kids] : ['--task', task]))
  } else if (c.route === 'market') {
    out = shape('market', null, runNode('market.mjs', ['--task', task]))
  } else if (c.route === 'theme') {
    const kids = arg('--children')
    out = shape('theme', null, runNode('theme.mjs', kids ? ['--task', task, '--children', kids] : ['--task', task]))
  } else {
    out = { ok: false, route: 'unknown', status: 'PARTIAL', reason: '无法识别研究类型（个股/多股/行业/市场/主题/历史）', task }
  }
  // 统一补齐：subjects / dq / report 以 verdict.json 为准（引擎 stdout 不含这些字段）
  if (out.runId) {
    const vp = join(RESEARCH_ROOT, out.runId, 'verdict.json')
    if (existsSync(vp)) {
      try {
        const v = JSON.parse(readFileSync(vp, 'utf8'))
        out.subjects = (Array.isArray(v.subjects) && v.subjects.length) ? v.subjects : (out.subjects || null)
        out.execution = out.execution || v.execution_status || null
        out.dq = out.dq || ((v.data_quality || {}).grade || null)
        out.research = out.research || v.research_status || null
        out.delivery = out.delivery || v.delivery_status || null
        out.report = out.report || v.report || null
        if (v.archive_error) out.archive_error = v.archive_error
        if (!out.summary && v.synthesis && v.synthesis.conclusion) out.summary = v.synthesis.conclusion
        if (out.status === 'PASS' && out.delivery && out.delivery !== 'PASS') out.status = out.delivery
      } catch { /* ignore */ }
    }
  }
  console.log(JSON.stringify(out, null, 2))
  // P0：研究完成后自动刷新骨干/财经保留快照（轻量 quick 同步；失败不影响研究回执）
  if (out.runId) syncBackboneAfterRun(c.route, out.subroute)
  process.exit(out.ok ? 0 : (out.status === 'BLOCKED' ? 3 : 4))
}

main()
