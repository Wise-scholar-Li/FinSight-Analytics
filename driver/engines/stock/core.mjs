#!/usr/bin/env node
/**
 * @file core.mjs
 * @brief FinSight 项目级三省最小闭环（中书规划 → 门下审核 → 尚书执行 → 验收交付）
 * @details
 *   - 能力来源：driver/interfaces/cli/cli.py 的真实子命令（venv python 调用），登记为 adapter-python
 *   - 中书：一次真实模型调用生成结构化计划（复用 AI-OS 的 DeepSeek 通道方式，独立实现）
 *   - 门下：确定性预检（依赖/能力存在/验收/权限）+ 可选中立模型复核；PASS/REJECT/BLOCKED
 *   - 尚书：按依赖顺序真实调用能力，落盘输出与证据；失败即停并记录
 *   - 交付：报告（真实输出拼装）+ verdict.json
 * @usage
 *   node aios-core/core.mjs --task "..." [--no-llm] [--out <dir>]
 *   node aios-core/core.mjs --selftest
 */
import { execFileSync } from 'node:child_process'
import { buildIndexes, buildPrompt, metricsDigest, normalizeClaims, renderP12 } from '../../pipeline/p12/p12.mjs'
import { checkClaims, checkDataQuality, judgeResearch, unitOf } from '../../verdict/quality.mjs'
import { registerRunObservable } from '../../archive/archive.mjs'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { REPORT_ROOT, RESEARCH_ROOT, RESEARCH_STATE_ROOT } from '../../core/paths/index.mjs'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const STATE = RESEARCH_STATE_ROOT
// FIN-V1-P1：解释器解析统一（FINSIGHT_PY 覆盖 → 项目 .venv → PATH 兜底）
const VENV_PY = process.platform === 'win32' ? join(ROOT, '.venv', 'Scripts', 'python.exe') : join(ROOT, '.venv', 'bin', 'python')
const COMPILED_PY = join(ROOT, 'runtime', 'python', 'finsight-py.exe')
const PY = process.env.FINSIGHT_PY || (existsSync(COMPILED_PY) ? COMPILED_PY : (existsSync(VENV_PY) ? VENV_PY : (process.platform === 'win32' ? 'python' : 'python3')))
if (!process.env.FINSIGHT_ROOT) process.env.FINSIGHT_ROOT = ROOT
if (!process.env.FINSIGHT_PY && existsSync(PY)) process.env.FINSIGHT_PY = PY

/** 能力登记（第一批：只登记能离线真实运行或可判定的入口） */
const REGISTRY = [
  { id: 'fin.data-stats', desc: 'A股披露数据统计（样本/增速中位数/口径）', entry: ['driver/interfaces/cli/cli.py', 'data-stats'], args: [], grain: 'aggregate', avail: 'available', timeout: 180000 },
  { id: 'fin.cache-info', desc: '研究缓存与版本状态', entry: ['driver/interfaces/cli/cli.py', 'cache-info'], args: [], grain: 'aggregate', avail: 'available', timeout: 120000 },
  { id: 'fin.p11', desc: 'P11 研究任务规划+本地计算+渲染（离线：跳过采集/同步）', entry: ['driver/interfaces/cli/cli.py', 'pipeline'], argsTemplate: ['--goal', '{task}', '--mode', 'research', '--skip-collect', '--skip-sync', '--force'], grain: 'artifact', avail: 'available', timeout: 900000 },
  { id: 'fin.stock-plan', desc: 'P11 个股研究计划（解析目标→维度→任务→数据缺口）', entry: ['driver/pipeline/p11/stock_plan.py', '{task}'], grain: 'artifact', avail: 'available', timeout: 180000 },
  { id: 'fin.stock-analyze', desc: 'P11 个股执行（build_plan + run_plan，输出真实指标与粒度缺口）', entry: ['driver/pipeline/p11/stock_analyze.py', '{task}'], grain: 'artifact', avail: 'available', timeout: 600000 },
  { id: 'fin.p12', desc: 'P12 研究推理（读取 P11 分析输入，LLM 生成结论/风险/缺口）', kind: 'llm', grain: 'artifact', avail: 'available', timeout: 180000 }
]

const arg = (k) => {
  const i = process.argv.indexOf(k)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const has = (k) => process.argv.includes(k)
const stamp = () => new Date().toISOString()

/** @brief 读 DeepSeek 凭据（不打印） */
function loadKey() {
  // 独立部署：优先环境变量（不依赖开发机的 ~/.local/share/opencode/auth.json）
  const env = process.env.DEEPSEEK_API_KEY || process.env.FINSIGHT_API_KEY
  if (env) return env.trim()
  const p = join(homedir(), '.local', 'share', 'opencode', 'auth.json')
  if (!existsSync(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const d = j.deepseek
    const k = typeof d === 'string' ? d : d?.key || d?.apiKey || d?.access
    return k || null
  } catch {
    return null
  }
}

/** @brief 一次模型调用（只输出 JSON）：非严格 JSON 自动重试 1 次 */
export async function ask(system, user, timeoutMs = 120000) {
  const key = loadKey()
  if (!key) throw new Error('缺少模型凭据（auth.json.deepseek）')
  const call = async () => {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: process.env.FINSIGHT_PLAN_MODEL || 'deepseek-chat', temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
        signal: ac.signal
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json()
      const txt = j?.choices?.[0]?.message?.content || '{}'
      try {
        return JSON.parse(txt)
      } catch {
        // 模型有时在 JSON 后追加文字：取首个 { 到末个 } 再解析
        const a = String(txt).indexOf('{')
        const b = String(txt).lastIndexOf('}')
        if (a >= 0 && b > a) return JSON.parse(String(txt).slice(a, b + 1))
        throw new Error('no-json-object')
      }
    } finally {
      clearTimeout(t)
    }
  }
  try {
    return await call()
  } catch (e) {
    const msg = String(e?.message || e)
    // 只对"非严格 JSON"重试一次；HTTP/网络错误直接抛出，避免重复计费
    if (!/JSON at position|Unexpected|Expected|Unterminated|is not valid JSON|no-json-object/.test(msg)) throw e
    return await call()
  }
}

/** @brief 运行 Python 能力并解析最后一段 JSON */
function pyJSON(args, timeout = 180000) {
  const py = PY
  const out = execFileSync(py, args, {
    cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  })
  const s = String(out)
  const a = s.indexOf('{'), b = s.lastIndexOf('}')
  return JSON.parse(s.slice(a, b + 1))
}

/** @brief 行情快照时效检查（FIN-R27）：交易日历比对，失败返回 null 不阻断研究 */
function freshnessOf(asof) {
  if (!asof) return null
  try {
    const out = execFileSync(PY, ['driver/calculation/py/freshness.py', String(asof)], {
      cwd: ROOT, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    })
    return JSON.parse(String(out).trim())
  } catch { return null }
}

/** @brief 用既有 goal 解析器判定研究对象类型（不另建关键词分类器） */
function subjectOf(task) {
  try {
    const j = pyJSON(['driver/pipeline/p11/stock_plan.py', task])
    return String(j.subject_type || 'unknown')
  } catch { return 'unknown' }
}

/** @brief 个股（含仅名称、无代码）：确定性两跳计划，不交给主题拆解（避免单股问题被拆成多对象） */
export function stockPlan(task) {
  return {
    requirements: ['个股研究：真实行情快照 + 财务/估值/现金流指标 + 证据文件', 'P12 基于真实分析输入给出结论/风险/缺口'],
    subtasks: [
      { id: 's1', goal: 'P11 个股分析', acceptance: '真实指标与证据文件（个股粒度）', capability: 'fin.stock-analyze', deps: [], args: [task] },
      { id: 's2', goal: 'P12 研究推理', acceptance: '结论+风险+数据缺口', capability: 'fin.p12', deps: ['s1'] }
    ],
    subject_type: 'stock',
    reason: 'stock-plan'
  }
}

/** @brief 市场/指数类：市场级能力单跳 + 推理（不得降级为个股分析） */
function marketPlan(task) {
  return {
    requirements: ['市场级研究：指数/成交/广度/行业表现', '使用市场级数据，不以个股替代'],
    subtasks: [
      { id: 's1', goal: task, acceptance: '市场级指标（指数/成交额/涨跌幅/行业表现）+ 证据文件', capability: 'fin.stock-analyze', deps: [] },
      { id: 's2', goal: '市场研究推理', acceptance: '结论+风险+缺口（标注聚合口径与不可比项）', capability: 'fin.p12', deps: ['s1'] }
    ],
    reason: 'market-plan'
  }
}

/**
 * @brief 无股票代码时：开放式目标 → 拆解为真实对象与子研究
 * @details 模型只在「真实行业词表」内选择（不编造），行业成员由 daily_basic 市值展开。
 */
async function themeSubtasks(task) {
  let vocab = []
  try { vocab = pyJSON(['driver/calculation/py/theme_resolve.py', '--industries']).industries || [] } catch { return null }
  if (!vocab.length) return null
  let dec
  try {
    dec = await ask(
      '你是 FinSight 中书省，负责把开放式研究目标拆成可执行的研究对象。只输出 JSON：{"industries":["行业名"],"stocks":["公司名"],"reason":"..."}。规则：① industries 只能从给定行业列表中原样选择（0~2 个）；② stocks 只能填真实存在的 A 股公司名称（0~3 个）；③ 不得编造；④ 主题若无对应行业，industries 留空。',
      `研究目标：${task}\n\n真实行业列表：${vocab.join('、')}`
    )
  } catch { return null }
  const inds = (dec.industries || []).filter((x) => vocab.includes(x)).slice(0, 2)
  const stocks = (dec.stocks || []).slice(0, 3)
  if (!inds.length && !stocks.length) return null
  let pick
  try { pick = pyJSON(['driver/calculation/py/theme_resolve.py', '--pick', task, inds.join(','), stocks.join(',')]) } catch { return null }
  const subs = []
  let i = 1
  for (const ind of pick.industries || []) {
    subs.push({ id: `s${i++}`, goal: `分析${ind}行业的发展趋势与代表公司`, acceptance: '行业级指标与证据文件（聚合口径须标注）', capability: 'fin.stock-analyze', deps: [], args: [`分析${ind}行业的发展趋势与代表公司`] })
  }
  for (const o of pick.objects || []) {
    subs.push({ id: `s${i++}`, goal: `分析${o.name}(${o.code})的估值与基本面`, acceptance: '个股估值/财务指标明细与证据文件', capability: 'fin.stock-analyze', deps: [], args: [`分析${o.code}的估值与基本面`] })
  }
  if (!subs.length) return null
  subs.push({ id: `s${i}`, goal: '主题研究推理与横向比较', acceptance: '结论+风险+缺口（含主题拆解说明与不可比项）', capability: 'fin.p12', deps: subs.map((s) => s.id) })
  return {
    requirements: [`主题拆解行业：${(pick.industries || []).join('、') || '无'}`,
      `研究对象 ${(pick.objects || []).length} 个`, '基于真实数据完成研究与推理', ...(pick.gaps || [])],
    subtasks: subs, theme: pick, reason: 'theme-decomposed'
  }
}

/** @brief 中书：生成计划 */
export async function plan(task, modelless = false) {
  const caps = REGISTRY.map((c) => `- ${c.id}（${c.grain}，${c.avail}）：${c.desc}`).join('\n')
  if (modelless) {
    return { requirements: ['完成 P11 研究计划与本地计算', 'P12 基于真实分析输入给出结论/风险/缺口'], subtasks: [{ id: 's1', goal: 'P11 研究计划与本地计算', acceptance: '产出分析输入文件', capability: 'fin.p11', deps: [] }, { id: 's2', goal: 'P12 研究推理', acceptance: '结论+3 风险+数据缺口', capability: 'fin.p12', deps: ['s1'] }], reason: 'deterministic-fallback' }
  }
  // 无股票代码：先按既有解析器判定对象类型，再决定拆解路径
  if (!/\d{6}\.(?:SH|SZ|BJ)/.test(String(task))) {
    const st = subjectOf(task)
    if (st === 'market' || st === 'index' || st === 'macro') return { ...marketPlan(task), subject_type: 'market' }
    if (st === 'stock') return stockPlan(task)
    const t = await themeSubtasks(task)
    if (t) return { ...t, subject_type: (st === 'industry' && /行业/.test(String(task))) ? 'industry' : 'theme' }
  }
  return ask(
    '你是 FinSight 中书省。只输出 JSON：{"requirements":["..."],"subtasks":[{"id":"s1","goal":"...","acceptance":"...","capability":"capability_id","deps":[]}],"reason":"..."}。规则：1~4 个子任务；只能使用给定能力 id；acceptance 必须写出要的证据粒度（聚合统计/明细/文件）。若研究目标指向单个个股（含 6 位股票代码），必须先用 fin.stock-analyze 执行个股分析与粒度校验，再交给 fin.p12 推理；不得用市场级能力替代个股研究。若需要**对比多个标的**，请为每个标的分别调用 fin.stock-analyze，并在 args 中写明该标的代码（例如 ["分析 002594.SZ 的估值"]），最后一跳交给 fin.p12 做横向比较。',
    `用户任务：${task}\n\n可用能力：\n${caps}`
  )
}

/** @brief 门下：确定性审核（+ 可选模型复核） */
export function gate(task, p) {
  const findings = []
  const ids = new Set((p.subtasks || []).map((s) => s.id))
  if (!Array.isArray(p.subtasks) || !p.subtasks.length) findings.push('计划为空')
  if ((p.subtasks || []).length > 8) findings.push('子任务过多')
  for (const s of p.subtasks || []) {
    if (!String(s.acceptance || '').trim()) findings.push(`${s.id} 缺验收条件`)
    for (const d of s.deps || []) if (!ids.has(d)) findings.push(`${s.id} 依赖不存在 ${d}`)
    const c = REGISTRY.find((x) => x.id === s.capability)
    if (!c) findings.push(`${s.id} 能力未登记：${s.capability}`)
    else if (c.avail !== 'available') findings.push(`${s.id} 能力不可用：${c.id}（${c.avail}）`)
  }
  return { verdict: findings.length ? 'REJECT' : 'PASS', findings, at: stamp() }
}

/** @brief 尚书：按依赖执行 */
export async function execute(p, runId, task) {
  let objIdx = 0
  const multiCodes = [...new Set([...String(task).matchAll(/(\d{6}\.(?:SH|SZ|BJ))/g)].map((m) => m[1]))]
  const dir = join(STATE, runId)
  mkdirSync(dir, { recursive: true })
  const done = new Map()
  const trace = []
  const ready = (s) => (s.deps || []).every((d) => done.get(d)?.status === 'done')
  let guard = 0
  while (done.size < (p.subtasks || []).length && guard++ < 20) {
    const s = p.subtasks.find((x) => !done.has(x.id) && ready(x))
    if (!s) break
    const c = REGISTRY.find((x) => x.id === s.capability)
    if (!c) {
      done.set(s.id, { status: 'failed', reason: 'capability-missing' })
      trace.push({ id: s.id, status: 'failed', reason: 'capability-missing' })
      continue
    }
    let out = ''
    let code = 0
    let artifacts = []
    try {
      if (c.kind === 'llm') {
        // P12：读取上一步 P11 的分析输入（真实文件），交给模型做研究推理
        const prevs = (s.deps || []).map((d) => done.get(d)).filter(Boolean).reverse()
        const mdList = prevs.flatMap((pv) => [...(pv.artifacts || []).filter((p) => /\.md$/.test(p) || /\.json$/.test(p)), pv.file]).filter(Boolean)
        let md = mdList[0]
        let inputKind = 'markdown'
        if (!md || !existsSync(md)) {
          // 幂等命中时 pipeline 不回传 artifacts → 回落到当日/最近报告目录
          const rep = REPORT_ROOT
          const dirs = existsSync(rep) ? (await import('node:fs')).readdirSync(rep).sort().reverse() : []
          for (const d of dirs) {
            const cand = join(rep, d, 'finance-analysis-input.md')
            if (existsSync(cand)) {
              md = cand
              break
            }
          }
        }
        if (!md || !existsSync(md)) throw new Error('缺少 P11 分析输入（*.md）')
        const rawInput = mdList.length > 1
          ? mdList.map(function (p) { return '### 来源 ' + p + '\n' + readFileSync(p, 'utf8').slice(0, 12000) }).join('\n\n')
          : readFileSync(md, 'utf8').slice(0, 32000)
        const digest = metricsDigest(mdList)
        const input = digest ? `${rawInput}\n\n关键指标（确定性摘录；可用性判断以此为准）：\n${digest}` : rawInput
        const idx = buildIndexes(mdList)
        const j = await ask(buildPrompt(task, input, mdList.length > 1 ? '（本次含多组标的，请逐项对比并说明不可比项）' : '', idx.metricIdx, idx.evIdx), '请按要求输出 JSON。')
        const norm = normalizeClaims(j.claims, idx.metricIdx, idx.evIdx)
        try { writeFileSync(join(dir, 'claims.json'), JSON.stringify(norm.claims), 'utf8') } catch {}
        out = renderP12(norm.claims, norm.problems, j, idx.metricIdx, idx.evIdx)
        artifacts = [md]
      } else {
        const fill = (x) => String(x).replace('{task}', task).replace('{object}', (s.object && (s.object.code || s.object.name)) || '')
        let useArgs = s.args && s.args.length ? s.args : c.argsTemplate || c.args || []
        // 多标的：个股类步骤按出现顺序绑定不同代码（与模型是否给 args 无关）
        if (multiCodes.length > 1 && /^fin\.stock-/.test(c.id)) {
          useArgs = [`分析 ${multiCodes[objIdx % multiCodes.length]} 的估值与基本面`]
          objIdx += 1
        }
        // entry 里若已含 {task} 槽位，就用（可能的）对象级 goal 替换它，避免重复追加参数
        const goalArg = useArgs[0] != null ? String(useArgs[0]) : task
        const a = c.entry.includes('{task}')
          ? c.entry.map((x) => (x === '{task}' ? goalArg : fill(x)))
          : [...c.entry.map(fill), ...useArgs.map(fill)]
        s.__args = a.slice(c.entry.length)
        const pyEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
        const res = execFileSync(PY, a, { cwd: ROOT, encoding: 'utf8', timeout: c.timeout, maxBuffer: 16 * 1024 * 1024, env: pyEnv })
        try { writeFileSync(join(dir, `${s.id}.argv.json`), JSON.stringify(a), 'utf8') } catch {}
        out = res
        try {
          const txt = String(res)
          const a0 = txt.indexOf('{')
          const b0 = txt.lastIndexOf('}')
          if (a0 >= 0 && b0 > a0) {
            const parsed = JSON.parse(txt.slice(a0, b0 + 1))
            artifacts = (parsed.stages || []).flatMap((st) => st.artifacts || [])
          }
        } catch {}
      }
    } catch (e) {
      code = e.status ?? 1
      out = String(e.stdout || '') + String(e.stderr || '') || String(e.message || e)
    }
    const ok = code === 0 && String(out).trim().length > 0
    const file = join(dir, `${s.id}.out.md`)
    writeFileSync(file, out, 'utf8')
    done.set(s.id, { status: ok ? 'done' : 'failed', reason: ok ? null : `exit=${code}`, file, capability: c.id, artifacts, args: s.__args || null })
    trace.push({ id: s.id, capability: c.id, exit: code, status: ok ? 'done' : 'failed', file, artifacts, args: s.__args || null })
  }
  for (const s of p.subtasks || []) if (!done.has(s.id)) done.set(s.id, { status: 'skipped', reason: '依赖未满足或前序失败' })
  return { dir, trace, results: [...done.entries()].map(([k, v]) => ({ id: k, ...v })) }
}

/** @brief 研究结论状态（区别于执行状态） */
export function researchStatus(ex) {
  // 先判定「是否真的算出了指标」：有 parts 才可能得出结论（避免用关键词误判）
  const computed = (ex.results || []).some((r) => {
    try {
      const j = JSON.parse(readFileSync(r.file, 'utf8'))
      return j && j.parts && Object.keys(j.parts).length > 0
    } catch { return false }
  })
  const p12 = ex.results.find((r) => r.capability === 'fin.p12' && r.file)
  if (!p12) return { status: 'UNKNOWN', gaps: 0, open: 0, blocking: 0, p12_text: 0, reason: '无 P12 输出' }
  // 研究状态以**结构化缺口**为准（kind/severity/resolved_by 来自执行器），P12 文本缺口只作提示
  const sg = structuredGaps(ex)
  const open = sg.filter((x) => !x.resolved_by)
  const blocking = open.filter((x) => x.severity === 'blocking')
  let p12Text = 0
  try {
    const t = readFileSync(p12.file, 'utf8')
    p12Text = (t.split('## 数据缺口')[1] || '').split('\n').filter((l) => l.trim().startsWith('-')).length
  } catch { p12Text = 0 }
  if (!computed) {
    return { status: 'BLOCKED', gaps: open.length, open: open.length, blocking: blocking.length, p12_text: p12Text, reason: '无真实计算结果（parts 为空）' }
  }
  const important = open.filter((x) => x.severity !== 'minor')
  // 运行期数据需求：information_needs 的 pending 项 = 执行器判定「应得而未得」（非 LLM 文本）
  const pending = pendingNeeds(ex)
  const status = (important.length || pending.length) ? 'PARTIAL' : 'FULL'
  return {
    status, gaps: important.length + pending.length, open: open.length, blocking: blocking.length, p12_text: p12Text,
    structured: sg, pending_needs: pending,
    reason: [important.length ? `结构化缺口 ${important.length} 条` : '', pending.length ? `运行期未满足数据需求 ${pending.length} 项` : '',
      sg.length - open.length ? `已解决 ${sg.length - open.length} 条` : ''].filter(Boolean).join('；') || '无未解决的重要缺口'
  }
}

/** @brief 运行期未满足的数据需求（information_needs.status ∉ available/derived） */
export function pendingNeeds(ex) {
  const out = []
  for (const r of ex.results || []) {
    if (!r.file || r.capability === 'fin.p12') continue
    let j
    try { j = JSON.parse(readFileSync(r.file, 'utf8')) } catch { continue }
    const subject = (j.subject || {}).code || (j.subject || {}).type || r.id
    for (const n of j.information_needs || []) {
      const st = String(n.status || '')
      if (st === 'available' || st === 'derived') continue
      out.push({ subject, id: n.id || n.name || n.metric || '-', status: st || 'unknown', detail: n.detail || n.reason || '' })
    }
  }
  return out
}

/** @brief 结构化缺口：从各能力执行结果（parts/gaps）汇总，带 severity/resolved_by */
export function structuredGaps(ex) {
  const out = []
  for (const r of ex.results || []) {
    if (!r.file || r.capability === 'fin.p12') continue
    let j
    try { j = JSON.parse(readFileSync(r.file, 'utf8')) } catch { continue }
    const subject = (j.subject || {}).code || (j.subject || {}).type || r.id
    for (const g of j.gaps || []) out.push({ ...g, subject, step: r.id })
  }
  return out
}

/** @brief 交付状态（业务四态）：内核三态不表达"带警告交付"，由报告层一对一映射（不改内核枚举）
 *  - 目标覆盖不足（researchStatus=PARTIAL：重要结构化缺口 / 运行期未满足需求）→ PARTIAL
 *  - 仅质量与核验有问题（judgeResearch=PARTIAL：数据缺口 / 待核验 / 冲突，已披露）→ PASS_WITH_WARNINGS
 *  - 存在矛盾结论（contradicted>0，已逐条作废）→ PARTIAL；一条已核验结论都不剩 → BLOCKED
 *  - 无真实计算结果或质量判定 BLOCKED → BLOCKED
 *  - 两者都 FULL → PASS
 */
export function deliveryStatus(rs, judged, ctx = {}) {
  const r = String((rs || {}).status || 'UNKNOWN')
  const j = String((judged || {}).status || 'UNKNOWN')
  const contradicted = Number(ctx.contradicted != null ? ctx.contradicted : (judged || {}).contradicted || 0)
  const coreContradicted = Number(ctx.coreContradicted || 0)
  const verified = Number((judged || {}).verified || 0)
  if (r === 'BLOCKED' || j === 'BLOCKED') return 'BLOCKED'
  // 核心结论矛盾且无法裁决（数据优先、已作废该结论）：少一条确定性结论 → PARTIAL；
  // 若一条已核验结论都不剩（核心研究无法保证正确）→ 整体 BLOCKED。
  if (coreContradicted > 0) return verified > 0 ? 'PARTIAL' : 'BLOCKED'
  if (r === 'PARTIAL') return 'PARTIAL'
  // 原始数据层未裁决冲突：相关指标不作确定性引用，但其他研究继续 → 带警告交付
  if (Number(ctx.unresolvedConflicts || 0) > 0) return 'PASS_WITH_WARNINGS'
  // 非核心/对比项矛盾：已排除该结论，主体研究不受影响 → 带警告交付
  if (contradicted > 0) return 'PASS_WITH_WARNINGS'
  if (j === 'PARTIAL') return 'PASS_WITH_WARNINGS'
  if (r === 'FULL' && j === 'FULL') return 'PASS'
  return 'PASS_WITH_WARNINGS'
}

/** 研究主体代码集合（用于区分「核心结论」与「非核心/对比项结论」） */
function mainSubjectCodes(p) {
  const s = new Set()
  try {
    const g = (p && p.goal_spec) || {}
    if ((g.subject || {}).code) s.add(String(g.subject.code))
    for (const o of (p && p.analysis_objects) || []) if (o && o.code) s.add(String(o.code))
  } catch { /* ignore */ }
  return s
}

/** @brief 研究类型判定（驱动报告结构）：theme / multi / industry / market / stock */
export function reportType(p, ex) {
  if (p && p.subject_type) return p.subject_type === 'stock_multi' ? 'multi' : p.subject_type
  if (p && p.theme) return 'theme'
  const subjects = new Set()
  let first = ''
  for (const r of ex.results || []) {
    if (!r.file || r.capability === 'fin.p12') continue
    try {
      const j = JSON.parse(readFileSync(r.file, 'utf8'))
      const st = String(j.subject_type || '')
      if (st && !first) first = st
      const code = (j.subject || {}).code
      if (code) subjects.add(code)
      else if ((j.subject || {}).type) subjects.add(`type:${j.subject.type}`)
    } catch { /* ignore */ }
  }
  if (subjects.size > 1) return 'multi'
  if (first === 'stock_multi') return 'multi'
  return first || 'stock'
}

const TYPE_TITLE = {
  stock: '股票研究报告', multi: '多股票比较报告', industry: '行业研究报告',
  market: '市场研究报告', theme: '主题研究报告'
}

/** 指标渲染：值 + 单位（真实计算值，不做换算） */
function fmtMetric(k, v) {
  const u = unitOf(k)
  if (typeof v !== 'number') return `${k}=${JSON.stringify(v)}`
  const n = Number.isInteger(v) ? v : Number(v.toFixed(4))
  return `${k}=${n}${u}`
}

/** 按研究类型生成报告结构（章节是否出现由真实产物决定） */
export function renderReport({ task, runId, gate, state, type, deps, claims, dq, fcheck, judged, rs, planTheme, replan, coreCodes, delivery, priceFresh }) {
  const L = []
  L.push(`# FinSight ${TYPE_TITLE[type] || '研究报告'}：${task}`, '')
  L.push(`- run: \`${runId}\` ｜ 时间: ${stamp()}`)
  L.push(`- 研究类型: **${type}** ｜ 门下: **${gate.verdict}** ｜ 执行: **${state}** ｜ 研究状态: **${judged.status}**`)
  L.push(`- **交付状态: ${delivery || deliveryStatus(rs, judged)}**（目标覆盖 ${rs.status} ｜ 质量核验 ${judged.status}）`)
  L.push(`- 数据质量: **${dq.grade}** ｜ 多源指标 ${(fcheck.sources || []).length} 条 ｜ 冲突 ${(fcheck.conflicts || []).length} 组`, '')

  // 一、研究概要
  const subjects = [...new Set(deps.map((d) => d.subject).filter(Boolean))]
  L.push('## 一、研究概要')
  L.push(`- 研究对象：${subjects.join('、') || '（未解析到对象）'}`)
  if (priceFresh && priceFresh.status && priceFresh.status !== 'unknown') {
    L.push(`- **数据时效（行情）**：${priceFresh.status === 'stale' ? '⚠️ **非最新**' : '✅ 最新'} —— ${priceFresh.note}（行情交易日 ${priceFresh.data_asof}；财务报告期与行情交易日分开）`)
  }
  if (planTheme) {
    L.push(`- 主题拆解行业：${(planTheme.industries || []).join('、') || '无'}`)
    L.push(`- 代表公司：${(planTheme.objects || []).map((o) => `${o.name}(${o.code})`).join('、') || '无'}`)
  }
  const rpl = (replan || {}).loop || {}
  L.push(`- 动态重规划：${replan && replan.changed ? '已触发' : '未触发'}${rpl.rounds != null ? `（轮次 ${rpl.rounds}，停止原因 ${rpl.stop || '-'}）` : ''}`)
  L.push('')

  // 二、类型化研究内容（全部来自 parts.metrics）
  const sectionOf = {
    stock: '二、公司研究',
    multi: '二、各对象独立结果',
    industry: '二、行业表现与结构',
    market: '二、市场表现与广度',
    theme: '二、主题拆解与子研究'
  }
  L.push(`## ${sectionOf[type] || '二、研究结果'}`)
  if (type === 'multi') {
    L.push('| 对象 | 模块 | 关键指标 | 证据 |', '| :-- | :-- | :-- | :-- |')
    for (const d of deps) {
      for (const [mod, part] of Object.entries(d.parts || {})) {
        const keys = Object.keys(part.metrics || {}).filter((k) => typeof part.metrics[k] === 'number').slice(0, 6)
        L.push(`| ${d.subject || '-'} | ${mod} | ${keys.map((k) => fmtMetric(k, part.metrics[k])).join(' ｜ ') || '无'} | ${(part.evidence || []).map((e) => e.file).join('<br>') || '-'} |`)
      }
    }
  } else {
    const seenPart = new Set()
    for (const d of deps) {
      for (const [mod, part] of Object.entries(d.parts || {})) {
        const pkey = `${d.subject || '-'}|${mod}`
        if (seenPart.has(pkey)) continue
        seenPart.add(pkey)
        const nums = Object.entries(part.metrics || {}).filter(([, v]) => typeof v === 'number')
        const period = (part.metrics || {}).period || (part.metrics || {}).date || (part.metrics || {}).trade_date || '-'
        L.push(`### ${d.subject || '-'} · ${mod}（${part.status}）`)
        L.push(`- 统计期间：${period} ｜ 粒度：${typeof part.granularity === 'string' ? part.granularity : JSON.stringify(part.granularity || null)}`)
        if (mod === 'market_perf') {
          const pm = part.metrics || {}
          if (part.status === 'ok' && pm.close_last != null) {
            L.push(`- **价格快照**：${pm.name || '-'}(${pm.ts_code || d.subject || '-'}) ｜ 收盘价 ${fmtMetric('close', pm.close_last)} ｜ 交易日 ${pm.latest_trade_date || '-'} ｜ 来源 ${pm.price_source || '-'} ｜ ${pm.price_basis || '最近交易日收盘价'}`)
          } else {
            L.push(`- **价格快照**：**PRICE_UNAVAILABLE**（原因：${part.reason || part.fit_note || '无有效行情'}）`)
          }
        }
        if (nums.length) L.push(`- 指标：${nums.slice(0, 8).map(([k, v]) => fmtMetric(k, v)).join(' ｜ ')}`)
        if (part.metrics && typeof part.metrics.current_ratio === 'number') {
          const pm2 = part.metrics
          L.push(`- **偿债能力**：流动比率 ${pm2.current_ratio} ｜ 速动比率 ${pm2.quick_ratio ?? '-'} ｜ 产权比率 ${pm2.debt_to_eqt ?? '-'} ｜ OCF/有息负债 ${pm2.ocf_to_debt ?? '-'} ｜ 有息负债 ${pm2.interestdebt_yi ?? '-'} 亿元`)
        }
        const nested = Object.entries(part.metrics || {}).filter(([, v]) => v && typeof v === 'object')
        for (const [k, v] of nested.slice(0, 3)) L.push(`- ${k}：${JSON.stringify(v).slice(0, 300)}`)
        const ev = (part.evidence || []).map((e) => `${e.file}${e.rows ? `(${e.rows}行)` : ''}`)
        if (ev.length) L.push(`- 证据：${ev.join('、')}`)
        L.push('')
      }
    }
  }

  // 三、AI 深度研究（五分类）
  L.push('## 三、AI 深度研究（五分类 Claims）')
  const bad = new Map()
  const conflict = new Map()
  for (const r of (fcheck.results || [])) {
    if (r.status === 'contradicted') bad.set(r.id, r.note)
    else if (r.status === 'source_conflict') conflict.set(r.id, r.note)
  }
  const byType = { fact: [], calc: [], infer: [], opinion: [], unknown: [] }
  const availBad = new Map()
  for (const r of (fcheck.results || [])) if (/可用性不一致/.test(String(r.note || ''))) availBad.set(r.id, r.note)
  for (const c of claims || []) (byType[c.type] || (byType[c.type] = [])).push(c)
  const label = { fact: '事实', calc: '计算', infer: '推断', opinion: '观点', unknown: '未知' }
  for (const t of ['fact', 'calc', 'infer', 'opinion', 'unknown']) {
    const rows = (byType[t] || []).filter((c) => !bad.has(c.id) && !conflict.has(c.id) && !availBad.has(c.id))
    if (!rows.length) continue
    L.push(`### ${label[t]}（${rows.length} 条）`)
    for (const c of rows.slice(0, 12)) {
      const val = c.value != null ? `＝${c.value}${c.unit || ''}` : ''
      L.push(`- **${c.id}**${val} ｜ ${c.subject || '-'} ｜ ${String(c.claim).slice(0, 160)}`)
      if ((c.metric_refs || []).length) L.push(`  - 指标：${c.metric_refs.join('、')} ｜ 证据：${(c.evidence_refs || []).join('、') || '-'}`)
    }
  }
  if (bad.size) {
    L.push(`### 矛盾结论（不可采信，${bad.size} 条）`)
    for (const c of (claims || []).filter((x) => bad.has(x.id))) {
      const isCore = !coreCodes || coreCodes.size === 0 || (c.subject && coreCodes.has(String(c.subject)))
      L.push(`- ❌ **${c.id}**（${c.type}）｜ ${String(c.claim).slice(0, 140)}`)
      L.push(`  - 处置：**数据优先 → 本条作废**，不进入确定性结论；影响：${isCore ? '核心结论（已阻断该结论）' : '非核心/对比项（已排除，不影响主体研究）'}；原因：${bad.get(c.id)}`)
    }
    L.push('')
  }
  if (conflict.size) {
    L.push(`### 来源冲突（待裁决，${conflict.size} 条）`)
    for (const c of (claims || []).filter((x) => conflict.has(x.id))) {
      L.push(`- ⚔️ **${c.id}**（${c.type}）｜ ${String(c.claim).slice(0, 140)}`)
      L.push(`  - 处置：**不作确定性结论**，保留冲突原文待裁决（不影响其他结论）；原因：${conflict.get(c.id)}`)
    }
    L.push('')
  }
  if (availBad.size) {
    L.push(`### 可用性不一致（不可采信，已剔除，${availBad.size} 条）`)
    for (const c of (claims || []).filter((x) => availBad.has(x.id))) {
      L.push(`- ❌ **${c.id}**（${c.type}）｜ ${String(c.claim).slice(0, 140)}`)
      L.push(`  - 原因：${availBad.get(c.id)}`)
    }
    L.push('')
  }
  if (!(claims || []).some((c) => !bad.has(c.id) && !conflict.has(c.id) && !availBad.has(c.id))) L.push('- （本 run 无可用结构化 claims）')
  L.push('')

  // 四、研究质量
  L.push('## 四、研究质量')
  L.push(`- Data Quality: **${dq.grade}**（检查 ${dq.checks.length} 项，指标 ${dq.metricCount} 个）`)
  for (const c of dq.checks.filter((x) => x.grade !== 'PASS').slice(0, 6)) L.push(`  - ${c.grade === 'FAIL' ? '❌' : '⚠️'} ${c.id}: ${c.note}`)
  // S5 覆盖率：来自各能力产出的 coverage（分母=应已披露期间）
  const cov = []
  const rawConf = []
  for (const d of deps) {
    for (const [mod, p] of Object.entries(d.parts || {})) {
      for (const e of (p && p.coverage) || []) cov.push(e)
      for (const c of (p && p.data_conflicts) || []) rawConf.push({ subject: d.subject, dataset: mod, ...c })
    }
  }
  if (cov.length) {
    L.push('', '### 指标覆盖率（S5）')
    L.push('| 指标 | 有效期数 | 缺失 | 未披露 | 覆盖率 | 状态 | 影响 |')
    L.push('| :-- | :-- | :-- | :-- | :-- | :-- | :-- |')
    for (const e of cov) {
      const v = e.valid || []
      const span = v.length ? `（${v[0]}~${v[v.length - 1]}）` : ''
      L.push(`| ${e.label || e.metric} | ${v.length}${span} | ${(e.missing || []).length} | ${(e.not_yet_reported || []).length} | ${e.coverage == null ? '-' : `${e.coverage}%`} | ${e.status} | ${String(e.impact || '').slice(0, 40)} |`)
    }
    L.push('  - 口径：分母 = 期间内**应已披露**报告期；未披露与不适用不计入；覆盖不足只披露影响，不阻断研究')
  }
  if (rawConf.length) {
    L.push('', '### 来源冲突（原始数据层）')
    for (const c of rawConf.slice(0, 8)) {
      const st = c.status || '-'
      L.push(`- ${st === 'unresolved' ? '⚔️' : '🔧'} ${c.subject || '-'} ｜ ${c.dataset} ｜ 期间 ${c.period || '-'} ｜ 状态 **${st}** ｜ 字段 ${(c.fields || []).join(',') || '-'}`)
      if (c.anchor) L.push(`  - 裁决：锚字段 ${c.anchor}=${c.anchor_value} → 保留 ${JSON.stringify(c.kept)}；剔除 ${JSON.stringify(c.dropped)}`)
      if (st === 'unresolved') L.push('  - 影响：**该期间整组排除、不参与计算**；引用该指标的结论不得作确定性结论')
      if (st === 'duplicate') L.push('  - 影响：完全重复记录 → 保留 1 条，数值不受影响')
    }
  }
  L.push(`- Factcheck: verified=${fcheck.tally.verified || 0} ｜ unverified=${fcheck.tally.unverified || 0} ｜ contradicted=${fcheck.tally.contradicted || 0}${bad.size ? '（已作废，见第三节）' : ''} ｜ source_conflict=${fcheck.tally.source_conflict || 0}${conflict.size ? '（待裁决，见第三节）' : ''} ｜ not_applicable=${fcheck.tally.not_applicable || 0}`)
  for (const x of fcheck.results.filter((r) => r.status === 'unverified').slice(0, 6)) L.push(`  - ❓ ${x.id}（${x.type}）: ${x.note}`)
  for (const c of (fcheck.conflicts || []).slice(0, 6)) {
    L.push(`  - ⚔️ ${c.subject} ${c.metric}（${c.period || '期间未标'}）: ${c.a.source}=${c.a.value} vs ${c.b.source}=${c.b.value}（偏差 ${(c.rel_diff * 100).toFixed(2)}%）`)
  }
  L.push(`- **研究状态: ${judged.status}**（${judged.reasons.join('；')}）`, '')

  // 五、缺口与限制
  L.push('## 五、数据缺口与限制')
  const gaps = rs.structured || []
  if (!gaps.length) L.push('- 无结构化缺口')
  for (const gp of gaps.slice(0, 10)) {
    L.push(`- ${gp.severity === 'blocking' ? '🔴' : '⚠️'} ${gp.subject} ｜ ${gp.kind || gp.cause || '-'} ｜ ${gp.dataset || '-'}：${String(gp.detail || '').slice(0, 120)}${gp.resolved_by ? `（已由 ${gp.resolved_by} 解决）` : ''}`)
  }
  if (rs.p12_text) L.push(`- P12 提示缺口 ${rs.p12_text} 条（文本提示，不作为状态依据）`)
  const pend = rs.pending_needs || []
  if (pend.length) {
    L.push(`- 运行期未满足数据需求 ${pend.length} 项（执行器判定，驱动状态降级）：`)
    for (const n of pend.slice(0, 10)) L.push(`  - ${n.subject} ｜ ${n.id} ｜ ${n.status}${n.detail ? `：${String(n.detail).slice(0, 100)}` : ''}`)
  }
  L.push('')

  // 六、证据与产物
  L.push('## 六、证据与产物')
  const files = [...new Set(deps.flatMap((d) => Object.values(d.parts || {}).flatMap((v) => (v.evidence || []).map((e) => e.file))).filter(Boolean))]
  for (const f of files.slice(0, 12)) L.push(`- 数据证据：\`${f}\``)
  L.push(`- 产物目录：\`data/research/${runId}/\`（report.md / verdict.json / plan.json / gate.json / factcheck.json / data-quality.json）`)
  L.push('')

  // 七、执行轨迹（可追溯）
  L.push('## 七、执行轨迹')
  for (const t of ex_trace_of(deps)) L.push(`- ${t}`)
  L.push('')
  return L.join('\n')
}

/** 执行轨迹文本（由 deps 元数据生成） */
function ex_trace_of(deps) {
  return deps.map((d) => `${d.id} ｜ ${d.capability || '-'} ｜ ${d.status} ｜ ${d.subject || '-'}`)
}


/** @brief 交付：拼装报告 + verdict（写入 data/research/<runId>/） */
export function deliver(task, p, g, ex, runId) {
  const okAll = ex.results.every((r) => r.status === 'done')
  const state = okAll ? 'FULL' : ex.results.some((r) => r.status === 'done') ? 'PARTIAL' : 'BLOCKED'
  const rs = researchStatus(ex)
  // Research Quality：数据质量 + 事实核验 + 统一裁决（确定性，不用 LLM 自证）
  const depResults = ex.results.filter((r) => r.capability && r.capability !== 'fin.p12' && r.file)
  const dq = checkDataQuality(ROOT, depResults)
  let claims = []
  try { claims = JSON.parse(readFileSync(join(ex.dir, 'claims.json'), 'utf8')) } catch { claims = [] }
  const fcheck = checkClaims(claims, depResults)
  const judged = judgeResearch({ execState: state, dq, fc: fcheck, p12Gaps: rs.gaps })
  const coreCodes = mainSubjectCodes(p)
  const contra = (fcheck.results || []).filter((r) => r.status === 'contradicted')
  const coreContra = contra.filter((r) => !r.subject || coreCodes.size === 0 || coreCodes.has(String(r.subject)))
  const rawConflicts = []
  for (const r of ex.results || []) {
    if (!r.file) continue
    let j = {}
    try { j = JSON.parse(readFileSync(r.file, 'utf8')) } catch { continue }
    for (const p2 of Object.values(j.parts || {})) {
      for (const c of (p2 && p2.data_conflicts) || []) rawConflicts.push({ subject: (j.subject || {}).code || null, ...c })
    }
  }
  const unresolvedConf = rawConflicts.filter((c) => c.status === 'unresolved')
  const delivery = deliveryStatus(rs, judged, {
    contradicted: contra.length, coreContradicted: coreContra.length,
    unresolvedConflicts: unresolvedConf.length
  })
  const outDir = join(RESEARCH_ROOT, runId)
  mkdirSync(outDir, { recursive: true })
  // 解析各步骤真实产物（parts/subject），供类型化报告使用
  const deps = depResults.map((r) => {
    let j = {}
    try { j = JSON.parse(readFileSync(r.file, 'utf8')) } catch { j = {} }
    return { ...r, subject: (j.subject || {}).code || (j.subject || {}).type || null, parts: j.parts || {}, replan: j.replan || null, gaps: j.gaps || [] }
  })
  const type = reportType(p, ex)
  // 行情快照时效（FIN-R27）：取各依赖 part 的行情交易日（如 market_perf.latest_trade_date），与财务报告期分开
  const priceAsOf = deps
    .flatMap((d) => Object.values(d.parts || {}).map((p2) => p2 && p2.metrics && p2.metrics.latest_trade_date).filter(Boolean))
    .map(String).sort().pop() || null
  const priceFresh = freshnessOf(priceAsOf)
  const replan = deps.map((d) => d.replan).filter(Boolean).sort((a, b) => ((b.loop || {}).rounds || 0) - ((a.loop || {}).rounds || 0))[0] || null
  const covAll = deps.flatMap((d) => Object.values(d.parts || {}).flatMap((p2) => (p2 && p2.coverage) || []))
  const covUsable = covAll.filter((e) => e.coverage != null)
  const covSummary = {
    metrics: covAll.length,
    avg_coverage: covUsable.length ? Number((covUsable.reduce((a, e) => a + e.coverage, 0) / covUsable.length).toFixed(1)) : null,
    status_counts: covAll.reduce((a, e) => { a[e.status] = (a[e.status] || 0) + 1; return a }, {}),
    below_full: covAll.filter((e) => e.coverage != null && e.coverage < 100)
      .map((e) => ({ metric: e.metric, coverage: e.coverage, missing: (e.missing || []).length, not_yet_reported: (e.not_yet_reported || []).length })),
  }
  const body = [
    renderReport({ task, runId, gate: g, state, type, deps, claims, dq, fcheck, judged, rs, planTheme: p.theme || null, replan, coreCodes, delivery, priceFresh }),
    '',
    '## 附录：P12 原始推理输出',
    '',
    ...ex.results.filter((r) => r.capability === 'fin.p12' && r.file).slice(-1).map((r) => `\n${readFileSync(r.file, 'utf8').slice(0, 6000)}`),
    '',
    '## 缺失与限制',
    ...(okAll ? ['- 无'] : ex.results.filter((r) => r.status !== 'done').map((r) => `- ${r.id}: ${r.status}（${r.reason || '-'}）`))
  ].join('\n')
  const file = join(outDir, 'report.md')
  writeFileSync(file, body, 'utf8')
  // 复制计划/审核快照，保持 runId 关联
  for (const [src, name] of [[join(STATE, `${runId}.plan.json`), 'plan.json'], [join(STATE, `${runId}.gate.json`), 'gate.json']]) {
    if (existsSync(src)) writeFileSync(join(outDir, name), readFileSync(src))
  }
  // Factcheck：仅当存在报告与证据文件时才真实执行（否则如实记录 skipped）
  let fc = { status: 'skipped', reason: '无证据文件' }
  const now = new Date()
  const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const evDir = join(REPORT_ROOT, day)
  const evCands = [join(evDir, 'data-status.jsonl'), join(evDir, 'gaps.jsonl')]
  const ev = evCands.find((x) => existsSync(x))
  if (ev) {
    try {
      const out = execFileSync(PY, ['driver/calculation/factcheck.py', '--report', file, '--evidence', ev], { cwd: ROOT, encoding: 'utf8', timeout: 120000 })
      fc = { status: 'executed', exit: 0, out: String(out).slice(0, 2000) }
    } catch (e) {
      fc = { status: 'executed', exit: e.status ?? 1, out: String(e.stdout || e.message || '').slice(0, 2000) }
    }
  }
  writeFileSync(join(outDir, 'factcheck.json'), JSON.stringify({ status: 'executed', tally: fcheck.tally, results: fcheck.results, conflicts: fcheck.conflicts || [], skipped: fcheck.skipped || [] }, null, 2), 'utf8')
  // Data Quality：由 quality.mjs 基于真实产物确定性计算（不再 unavailable）
  writeFileSync(join(outDir, 'data-quality.json'), JSON.stringify({ grade: dq.grade, metricCount: dq.metricCount, checks: dq.checks }, null, 2), 'utf8')
  const verdict = { task, run: runId, gate: g, execution_status: state, research_status: judged.status, delivery_status: delivery, subjects: [...new Set(deps.map((d) => d.subject).filter(Boolean))], blocked_claims: (fcheck.results || []).filter((r) => r.status === 'contradicted').map((r) => r.id), core_contradicted_claims: coreContra.map((r) => r.id), coverage: covSummary, data_conflicts: { total: rawConflicts.length, unresolved: unresolvedConf.length, items: rawConflicts.slice(0, 10) }, report_type: type, metric_sources: (fcheck.sources || []).length, conflicts: fcheck.conflicts || [], skipped_comparisons: fcheck.skipped || [], gaps_detail: { structured: (rs.structured || []).length, open: rs.open || 0, blocking: rs.blocking || 0, pending_needs: (rs.pending_needs || []).length, p12_text: rs.p12_text || 0 }, dynamic_replan: replan ? { changed: !!replan.changed, rounds: (replan.loop || {}).rounds ?? null, stop: (replan.loop || {}).stop || null, verification_after: replan.verification_after || null } : { changed: false, rounds: 0, stop: 'no_replan' }, research_detail: { ...rs, judged, data_quality: dq, factcheck: fcheck }, factcheck: { status: 'executed', tally: fcheck.tally, results: fcheck.results }, data_quality: { grade: dq.grade, metricCount: dq.metricCount, checks: dq.checks }, trace: ex.trace, facts: { price_asof: priceAsOf, freshness: priceFresh }, parent_run_id: (ex && ex.__parent) || null, report: file, at: stamp() }
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8')
  registerRunObservable(runId, { parent: (ex && ex.__parent) || null }, verdict, join(outDir, 'verdict.json'))
  return { state, report: file, verdict: join(outDir, 'verdict.json') }
}

/** @brief 自测：注册表 + 审核拒绝路径（不调用模型） */
function selftest() {
  const rows = []
  const g1 = gate('t', { subtasks: [{ id: 's1', goal: 'g', acceptance: '', capability: 'fin.data-stats', deps: [] }] })
  rows.push(['空验收 → REJECT', g1.verdict === 'REJECT'])
  const g2 = gate('t', { subtasks: [{ id: 's1', goal: 'g', acceptance: '聚合统计', capability: 'nope', deps: [] }] })
  rows.push(['未登记能力 → REJECT', g2.verdict === 'REJECT'])
  const g3 = gate('t', { subtasks: [{ id: 's1', goal: 'g', acceptance: '聚合统计', capability: 'fin.pipeline', deps: [] }] })
  rows.push(['unverified 能力 → REJECT', g3.verdict === 'REJECT'])
  const g4 = gate('t', { subtasks: [{ id: 's1', goal: 'g', acceptance: '聚合统计', capability: 'fin.data-stats', deps: [] }] })
  rows.push(['合规计划 → PASS', g4.verdict === 'PASS'])
  for (const [n, ok] of rows) console.log(`${ok ? 'PASS' : 'FAIL'} ${n}`)
  console.log(`RESULT ${rows.filter((r) => r[1]).length}/${rows.length}`)
  return rows.every((r) => r[1])
}

async function main() {
  if (has('--selftest')) process.exit(selftest() ? 0 : 1)
  const task = arg('--task')
  if (!task) {
    console.error('用法：--task "<研究任务>" [--no-llm] [--parent <runId>] | --selftest')
    process.exit(2)
  }
  // 续研：历史报告只作背景，当前数据一律重新获取
  let taskFor = task
  const parentId = arg('--parent')
  if (parentId) {
    const prev = join(RESEARCH_ROOT, parentId, 'report.md')
    if (existsSync(prev)) {
      const digest = readFileSync(prev, 'utf8').slice(0, 1200)
      taskFor = `【历史研究背景（runId=${parentId}，仅作参考，不代表当前数值）】\n${digest}\n\n【本次新问题】\n${task}`
    }
  }
  mkdirSync(STATE, { recursive: true })
  const runId = createHash('sha256').update(`${task}${Date.now()}`).digest('hex').slice(0, 12)
  const p = await plan(taskFor, has('--no-llm'))
  writeFileSync(join(STATE, `${runId}.plan.json`), JSON.stringify(p, null, 2), 'utf8')
  const g = await gate(task, p)
  writeFileSync(join(STATE, `${runId}.gate.json`), JSON.stringify(g, null, 2), 'utf8')
  appendFileSync(join(STATE, 'runs.jsonl'), `${JSON.stringify({ runId, task, plan: p.subtasks?.length, gate: g.verdict, at: stamp() })}\n`, 'utf8')
  if (g.verdict !== 'PASS') {
    console.log(JSON.stringify({ ok: false, runId, gate: g.verdict, findings: g.findings, note: '门下拒绝 → 尚书不执行' }))
    process.exit(4)
  }
  const ex = await execute(p, runId, task)
  ex.__parent = arg('--parent') || null
  const d = deliver(task, p, g, ex, runId)
  const vj = JSON.parse(readFileSync(d.verdict, 'utf8'))
  console.log(JSON.stringify({ ok: d.state === 'FULL', runId, gate: g.verdict, execution: d.state, research: vj.research_status, delivery: vj.delivery_status, trace: ex.trace, report: d.report, verdict: d.verdict }))
  process.exit(d.state === 'FULL' ? 0 : 3)
}

// 仅在直接执行时运行主流程（被测试 import 时不触发）
const invokedDirectly = (process.argv[1] || '').replace(/\\/g, '/').endsWith('driver/engines/stock/core.mjs')
if (invokedDirectly) main()
