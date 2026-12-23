#!/usr/bin/env node
/**
 * @file driver/reporting/fs_report.mjs
 * @brief 原整链报告生成（FIN-V1-P2）：脚本段 analyze/render → AI 段 flow → macro → value → meta
 * @details
 *   1) 运行 driver/interfaces/cli/cli.py analyze/render（确定性，生成 market-state.* / finance-analysis-input.md / data-status / gaps / resource-usage）；
 *   2) 读取项目级 skill（analysts/skills/viewpoint-{flow,macro,value}/SKILL.md）+ analysts/p12/viewpoints.md，并在 manifest 记录 skill 路径 / 字节数 / SHA256；
 *   3) 串行生成 finance-analysis-output-{flow,macro,value,meta}.md，全部落 data/reports/<数据日>/（日期目录，文件名不重复日期）；
 *   4) 校验 7 件核心产物 + 写 report-manifest.json（相对路径）与 data/reports/latest-report.json；
 *   5) TUI 输出：每个文件显示中文别名 + 可点击本地 HTTP 超链接（WebUI 桥接 /files/ 网关，见 report-files.mjs）。
 *
 * 用法：
 *   node driver/reporting/fs_report.mjs [--date YYYY-MM-DD] [--skip-script] [--model deepseek-chat]
 *   node driver/reporting/fs_report.mjs --date YYYY-MM-DD --manifest-only   # 只重建 manifest / 打印 TUI 文件清单，不调用模型
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { DATA_ROOT, PROJECT_ROOT, REPORT_ROOT } from '../core/paths/index.mjs'
import {
  REPORT_FILE_ORDER,
  SEVEN_FILES,
  fileMetaOf,
  formatFileLink,
  printReportFiles,
  reportRelPath,
  summarizeReportDir,
} from './report-files.mjs'

const ROOT = PROJECT_ROOT
const VENV_PY = process.platform === 'win32' ? join(ROOT, '.venv', 'Scripts', 'python.exe') : join(ROOT, '.venv', 'bin', 'python')
const COMPILED_PY = join(ROOT, 'runtime', 'python', 'finsight-py.exe')
const PY = process.env.FINSIGHT_PY || (existsSync(COMPILED_PY) ? COMPILED_PY : (existsSync(VENV_PY) ? VENV_PY : (process.platform === 'win32' ? 'python' : 'python3')))
if (!process.env.FINSIGHT_ROOT) process.env.FINSIGHT_ROOT = ROOT
if (!process.env.FINSIGHT_PY && existsSync(PY)) process.env.FINSIGHT_PY = PY
const LLM_URL = process.env.FINSIGHT_LLM_URL || 'https://api.deepseek.com/chat/completions'
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (k) => process.argv.includes(k)
const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` }

function loadKey() {
  const env = process.env.DEEPSEEK_API_KEY || process.env.FINSIGHT_API_KEY
  if (env && env.trim()) return env.trim()
  const p = join(homedir(), '.local', 'share', 'opencode', 'auth.json')
  if (!existsSync(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const d = j.deepseek
    const k = typeof d === 'string' ? d : d?.key || d?.apiKey || d?.access
    return k || null
  } catch { return null }
}

function latestTradeDate() {
  try {
    const lines = readFileSync(join(DATA_ROOT, 'market', 'data-status.jsonl'), 'utf8').split('\n').filter(Boolean)
    let last = null
    for (const l of lines) {
      try { const o = JSON.parse(l); if (o.trade_date && /^\d{4}-\d{2}-\d{2}$/.test(String(o.trade_date))) last = String(o.trade_date) } catch { /* ignore */ }
    }
    if (last) return last
  } catch { /* ignore */ }
  try {
    const dirs = readdirSync(REPORT_ROOT).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort()
    if (dirs.length) return dirs.at(-1)
  } catch { /* ignore */ }
  return new Date().toISOString().slice(0, 10)
}

function runScriptStage(date) {
  const cli = join(ROOT, 'driver', 'interfaces', 'cli', 'cli.py')
  for (const cmd of ['analyze', 'render']) {
    const args = [cli, cmd, '--date', date, '--force']
    const r = spawnSync(PY, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeout: 120000 })
    if (r.status !== 0) {
      throw new Error(`cli.py ${cmd} 失败（exit=${r.status}）：${String(r.stderr || r.stdout || r.error?.message || '').slice(-400)}`)
    }
  }
}

/** 合法数据更新后的财经核心数据完整性基线刷新（仅当运行了 analyze/render 脚本段；--skip-script 由日链负责） */
function refreshIntegrityBaseline() {
  if (has('--skip-script') || has('--no-baseline')) return { skipped: true, reason: has('--skip-script') ? 'skip-script' : 'no-baseline' }
  const script = join(ROOT, 'driver', 'maintenance', 'backbone.mjs')
  if (!existsSync(script)) return { skipped: true, reason: 'backbone-missing' }
  const r = spawnSync(process.execPath, [script, 'sync', '--quick', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, FINSIGHT_ROOT: ROOT } })
  let assets = null
  try {
    const j = JSON.parse(String(r.stdout || ''))
    const b = j && (j.integrityBaseline || j)
    assets = b && b.files != null ? `${b.files} files / ${b.bytes} bytes` : null
  } catch { /* ignore */ }
  return { skipped: false, ok: r.status === 0, exit: r.status, assets, error: r.status === 0 ? '' : String(r.stderr || r.stdout || '').trim().slice(0, 200) }
}

function section(md, startNo, endNo) {
  const lines = md.split('\n')
  const out = []
  let on = false
  for (const l of lines) {
    const m = l.match(/^##\s+(\d+)\./)
    if (m) {
      const n = Number(m[1])
      on = n >= startNo && n <= endNo
    }
    if (on) out.push(l)
  }
  return out.join('\n').trim()
}

function extractInput(md, ranges, cap = 15000) {
  const parts = ranges.map(([a, b]) => section(md, a, b)).filter(Boolean)
  const txt = parts.join('\n\n')
  return txt.length > cap ? txt.slice(0, cap) + '\n…（输入包已按长度截断）' : txt
}

async function callLLM(key, model, system, user, maxTokens = 8192) {
  const ac = new AbortController()
  const timeoutMs = Number(process.env.FINSIGHT_LLM_TIMEOUT_MS || 120000)
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(LLM_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      signal: ac.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j = await res.json()
    const choice = j?.choices?.[0] || {}
    return { text: String(choice?.message?.content || '').trim(), finish: String(choice?.finish_reason || '') }
  } finally { clearTimeout(t) }
}

const REQUIRED = {
  flow: ['核心结论', '宽度与情绪', '资金流向', '题材轮动', '微观结构判断', '短线机会与风险', '失效条件', '给客户的一句话', '数据缺口', '分析依据'],
  macro: ['核心结论', '分母端', 'PPI-CPI', '美林时钟', '市场状态', '配置含义', '失效条件', '给客户的一句话', '数据缺口', '分析依据'],
  value: ['核心结论', '业绩兑现', '估值分位', '安全边际', '盈利质量', '风险', '失效条件', '给客户的一句话', '数据缺口', '分析依据'],
  meta: ['核心结论', '多视角共识', '核心分歧与应对', '数据支撑与证据分级', '风险提示', '免责声明', '分析依据'],
}

function missingMarkers(id, body) {
  const miss = REQUIRED[id].filter((m) => !body.includes(m))
  if (id === 'meta') for (const w of ['资金派', '宏观派', '价值派']) if (!body.includes(w)) miss.push(w)
  return miss
}

async function generateComplete(key, model, id, system, user, maxTokens = 8192) {
  let lastErr = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { text, finish } = await callLLM(key, model, system, attempt === 1 ? user : user + '\n\n注意：上一版输出不完整/被截断或缺少必要章节。请确保输出完整（全部章节 + 结尾免责声明），可适当精简每节内容但不得省略章节。', maxTokens)
    if (finish === 'length') { lastErr = '输出被截断（finish_reason=length）'; continue }
    if (!/^##\s/m.test(text)) { lastErr = '输出非 Markdown 章节格式'; continue }
    const miss = missingMarkers(id, text)
    if (miss.length) { lastErr = `缺少必要章节/要素：${miss.join(', ')}`; continue }
    return text
  }
  throw new Error(`${id} 生成失败：${lastErr}`)
}

const VIEWPOINTS = {
  flow: {
    title: '🌊 资金派视角 · 微观结构与资金博弈',
    skill: 'analysts/skills/viewpoint-flow/SKILL.md',
    ranges: [[2, 3], [5, 6]],
    heads: ['## 1. 🎯 核心结论', '## 2. 📊 宽度与情绪（实测值 + 判据命中）', '## 3. 💰 资金流向（行业成交额 + 净流入 proxy）', '## 4. 🔄 题材轮动（行业中位数 · 前 3 / 后 3）', '## 5. 🧠 微观结构判断（承接力 + 行为代理）', '## 6. 🎯 短线机会与风险（条件式 · 不推荐个股）', '## 7. 🚨 失效条件与观察窗口', '## 8. 💬 给客户的一句话', '## ⚠️ 数据缺口与口径约束', '## 🧮 分析依据'],
    extra: '只从输入包取数；不引用美债/PPI（属宏观派），不引用财报基本面（属价值派）。每个关键数字标【已确认】/【推演】/【待测】，缺失写【待测】或 ❌ 未接入，不得编造。',
  },
  macro: {
    title: '🏛️ 宏观派视角 · 宏观与资产配置',
    skill: 'analysts/skills/viewpoint-macro/SKILL.md',
    ranges: [[2, 6], [8, 10]],
    heads: ['## 1. 🎯 核心结论', '## 2. 📉 分母端（美债利率与估值中枢）', '## 3. 🔀 PPI-CPI 剪刀差（上游 vs 中游）', '## 4. 🕐 美林时钟定位（【推演】）', '## 5. 📊 市场状态与量能条件', '## 6. 🧭 配置含义（条件式 · 不推荐个股）', '## 7. 🚨 失效条件与观察窗口', '## 8. 💬 给客户的一句话', '## ⚠️ 数据缺口与口径约束', '## 🧮 分析依据'],
    extra: '只用输入包中的美债/PPI-CPI/市场状态数据；不展开涨停炸板微观结构（属资金派），不逐股谈估值分位（属价值派）；缺失写【待测】/❌ 未接入。',
  },
  value: {
    title: '💎 价值派视角 · 基本面与质量价值',
    skill: 'analysts/skills/viewpoint-value/SKILL.md',
    ranges: [[3, 6], [8, 8]],
    heads: ['## 1. 🎯 核心结论', '## 2. 📈 业绩兑现（分子）', '## 3. 📉 估值分位（分母）', '## 4. 🛡️ 安全边际清单（条件式 · 不报目标价）', '## 5. 🧪 盈利质量（可观测代理）', '## 6. ⚠️ 风险（需求 / 估值 / 样本）', '## 7. 🚨 失效条件与观察窗口', '## 8. 💬 给客户的一句话', '## ⚠️ 数据缺口与口径约束', '## 🧮 分析依据'],
    extra: '只用输入包；样本量不足/缺失（如自由现金流、估值分位）必须显式写【待测】或 ❌ 未接入，不编造；不展开涨停/炸板与美债分母端细算。',
  },
  meta: {
    title: '🧠 元分析视角 · 多视角融合与决策备忘录',
    skill: 'analysts/p12/viewpoints.md',
    heads: ['## 1. 🎯 核心结论', '## 2. 🤝 多视角共识', '## 3. ⚔️ 核心分歧与应对', '## 4. 📊 数据支撑与证据分级', '## 5. ⚠️ 风险提示（明确推翻条件）', '## 6. 📜 免责声明', '## 🧮 分析依据（元分析）'],
    extra: '只从三派产出与同日输入包取数据，不引入新数据；全文必须至少各出现一次「资金派」「宏观派」「价值派」；共识/分歧每条必须署名派别（如【资金派 vs 价值派】）。',
  },
}

const SKILL_IDS = ['flow', 'macro', 'value', 'meta']

function skillMeta(id, relPath, text) {
  const buf = Buffer.from(String(text || ''), 'utf8')
  return {
    id,
    path: relPath,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  }
}

function inspectSkills() {
  return SKILL_IDS.map((id) => {
    const relPath = VIEWPOINTS[id].skill
    const abs = join(ROOT, relPath)
    if (!existsSync(abs)) return { id, path: relPath, exists: false, bytes: 0, sha256: '' }
    const text = readFileSync(abs, 'utf8')
    return { ...skillMeta(id, relPath, text), exists: true }
  })
}

function loadSkill(id) {
  const relPath = VIEWPOINTS[id].skill
  const abs = join(ROOT, relPath)
  if (!existsSync(abs)) throw new Error(`缺少视角 skill 文件：${relPath}（${id}）`)
  const text = readFileSync(abs, 'utf8')
  if (!text.trim()) throw new Error(`视角 skill 文件为空：${relPath}（${id}）`)
  return { meta: skillMeta(id, relPath, text), text }
}

function header(id, date, model) {
  const v = VIEWPOINTS[id]
  const now = stamp()
  const src = id === 'meta'
    ? `> 输入来源：同目录 \`finance-analysis-output-{flow,macro,value}.md\` 及 \`data/reports/${date}/finance-analysis-input.md\`\n> 方法来源：\`${v.skill}\``
    : `> 输入来源：\`data/reports/${date}/finance-analysis-input.md\`\n> 方法来源：\`${v.skill}\``
  return `# ${v.title} · ${date}\n\n> 生成：${now} ｜ 视角：\`${id}\` ｜ 数据基准日（as-of）：**${date}** ｜ 模型：\`${model}\`\n${src}\n> 证据分级：【已确认】（接口实测）/【推演】（机制推断）/【待测】（未接入或人工）/【未知】\n\n`
}

function logSavedFile(date, name, extra = '') {
  const abs = join(REPORT_ROOT, date, name)
  const link = formatFileLink(abs, { name, root: ROOT })
  console.log(`[fs_report] ✅ ${link}${extra ? `（${extra}）` : ''}`)
}

function writeManifest(date, payload) {
  const dir = join(REPORT_ROOT, date)
  mkdirSync(dir, { recursive: true })
  const artifactNames = REPORT_FILE_ORDER.filter((n) => n !== 'report-manifest.json')
  const files = artifactNames.map((name) => {
    const abs = join(dir, name)
    const exists = existsSync(abs)
    const meta = fileMetaOf(name)
    return {
      name,
      alias: meta.alias,
      desc: meta.desc,
      path: reportRelPath(date, name),
      exists,
      bytes: exists ? statSync(abs).size : 0,
    }
  })
  const missing = SEVEN_FILES.filter((n) => !existsSync(join(dir, n)))
  const skills = Array.isArray(payload.skills) ? payload.skills : inspectSkills()
  const man = {
    ...payload,
    ok: Boolean(payload.ok) && missing.length === 0,
    date,
    report_dir: `data/reports/${date}`,
    files,
    seven: SEVEN_FILES,
    missing,
    skills,
    manifest: reportRelPath(date, 'report-manifest.json'),
    generated_at: stamp(),
  }
  writeFileSync(join(dir, 'report-manifest.json'), JSON.stringify(man, null, 2) + '\n', 'utf8')
  try { writeFileSync(join(REPORT_ROOT, 'latest-report.json'), JSON.stringify(man, null, 2) + '\n', 'utf8') } catch { /* ignore */ }
  return man
}

function finalSummary(man, extra = {}) {
  const inv = summarizeReportDir(man.date, ROOT)
  const links = inv.files.map((f) => ({
    name: f.name, alias: f.alias, path: f.path, web_url: f.web_url, url: f.url,
    ...(f.file_url ? { file_url: f.file_url } : {}),
  }))
  return {
    ok: man.ok,
    date: man.date,
    dir: join(REPORT_ROOT, man.date),
    reportDir: man.report_dir,
    files: man.files.filter((f) => f.exists).map((f) => f.name),
    missing: man.missing,
    errors: man.errors || [],
    skills: (man.skills || []).map((s) => `${s.id}:${s.path}`),
    elapsed_ms: man.elapsed_ms,
    fileLinks: links,
    ...extra,
  }
}

async function main() {
  const t0 = Date.now()
  const date = arg('--date') || latestTradeDate()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    console.error(JSON.stringify({ ok: false, date, error: `无效日期：${date}（需 YYYY-MM-DD）` }))
    process.exitCode = 2
    return
  }
  const model = arg('--model') || process.env.FINSIGHT_REPORT_MODEL || process.env.FINSIGHT_PLAN_MODEL || 'deepseek-chat'
  const dir = join(REPORT_ROOT, date)
  const errors = []

  // 仅重建 manifest / 打印 TUI 文件清单：不调用脚本段与模型，可用于修复已生成目录的旧路径。
  if (has('--manifest-only')) {
    try {
      mkdirSync(dir, { recursive: true })
      const man = writeManifest(date, { ok: true, errors: [], model, elapsed_ms: Date.now() - t0, manifest_only: true })
      printReportFiles({ date, root: ROOT, stream: process.stdout })
      console.log(JSON.stringify(finalSummary(man, { manifest_only: true }), null, 2))
      process.exitCode = man.ok ? 0 : 1
      return
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 500)
      console.error(JSON.stringify({ ok: false, date, error: msg }))
      process.exitCode = 1
      return
    }
  }

  try {
    if (!has('--skip-script')) runScriptStage(date)
    const inputPath = join(dir, 'finance-analysis-input.md')
    if (!existsSync(inputPath)) throw new Error(`缺输入包：${inputPath}`)
    const input = readFileSync(inputPath, 'utf8')
    const key = loadKey()
    if (!key) throw new Error('缺少模型凭据（DEEPSEEK_API_KEY / FINSIGHT_API_KEY / ~/.local/share/opencode/auth.json）')
    const shared = '你是 FinSight 金融分析师。严格遵守：只使用给定输入数据，不臆造；缺失写【待测】/❌ 未接入；证据分级【已确认】/【推演】/【待测】/【未知】；禁止 ASCII 边框；矩阵用表格；文末必须写「不构成投资建议」。只输出 Markdown 正文（从章节 1 开始），不要输出开场白。'

    const outputs = {}
    const skillsUsed = []
    for (const id of ['flow', 'macro', 'value']) {
      const v = VIEWPOINTS[id]
      const { meta: sm, text: skill } = loadSkill(id)
      skillsUsed.push(sm)
      const trimmedSkill = skill.length > 5000 ? skill.slice(0, 5000) : skill
      const system = `${shared}\n\n【方法论：${v.skill}】\n${trimmedSkill}\n\n【本视角规则】${v.extra}`
      const user = `请生成 ${date} 的「${id}」视角报告正文（Markdown）。\n必须严格按以下章节标题顺序输出（标题后可加内容，10 个章节不可缺）：\n${v.heads.join('\n')}\n\n== 输入包（${date}）==\n${extractInput(input, v.ranges)}`
      let body = await generateComplete(key, model, id, system, user)
      if (!/不构成投资建议/.test(body)) body += '\n\n---\n> ⚠️ 本报告仅供研究参考，不构成投资建议。\n'
      const full = header(id, date, model) + body.trim() + '\n'
      const name = `finance-analysis-output-${id}.md`
      writeFileSync(join(dir, name), full, 'utf8')
      outputs[id] = full
      logSavedFile(date, name, `${full.length} 字符`)
    }

    // meta：读三派产出 + 输入包 §6 切片
    const v = VIEWPOINTS.meta
    const { meta: metaSkillMeta, text: metaSkill } = loadSkill('meta')
    skillsUsed.push(metaSkillMeta)
    const viewTail = (() => { const i = metaSkill.indexOf('## 3.'); return i >= 0 ? metaSkill.slice(i, i + 2600) : metaSkill.slice(-2600) })()
    const system = `${shared}\n\n【方法论：viewpoints.md §3 元分析】\n${viewTail}\n\n【本视角规则】${v.extra}`
    const user = `请生成 ${date} 的「meta」元分析报告正文（Markdown）。\n章节顺序必须为：\n${v.heads.join('\n')}\n\n== 资金派产出 ==\n${outputs.flow}\n\n== 宏观派产出 ==\n${outputs.macro}\n\n== 价值派产出 ==\n${outputs.value}\n\n== 输入包 §6 指标切片 ==\n${extractInput(input, [[6, 6]], 6000)}`
    let meta = await generateComplete(key, model, 'meta', system, user, 8192)
    if (!/不构成投资建议/.test(meta)) meta += '\n\n---\n⚠️ 本报告仅供研究参考，不构成投资建议。\n'
    const metaFull = header('meta', date, model) + meta.trim() + '\n'
    writeFileSync(join(dir, 'finance-analysis-output-meta.md'), metaFull, 'utf8')
    logSavedFile(date, 'finance-analysis-output-meta.md', `${metaFull.length} 字符`)

    // 先写完全部报告 + manifest + latest-report，再刷新记忆保留快照与 SHA256 基线，
    // 否则 data/reports 快照会漏算 manifest/latest-report 导致 backbone check A5 过期。
    const man = writeManifest(date, {
      ok: errors.length === 0,
      errors,
      model,
      elapsed_ms: Date.now() - t0,
      pipeline: {
        script: has('--skip-script') ? 'skipped' : 'analyze+render',
        skills: 'loaded',
        outputs: ['flow', 'macro', 'value', 'meta'],
      },
      skills: skillsUsed,
    })
    const baseline = refreshIntegrityBaseline()
    const baselineOk = baseline.skipped || baseline.ok
    if (!baselineOk) errors.push(`backbone baseline 失败：${baseline.error}`)
    printReportFiles({ date, root: ROOT, stream: process.stdout })
    console.log(JSON.stringify(finalSummary(man, { errors, integrity_baseline: baseline }), null, 2))
    process.exitCode = man.ok && baselineOk ? 0 : 1
  } catch (e) {
    const msg = String(e?.message || e).slice(0, 500)
    try { writeManifest(date, { ok: false, errors: [msg], model, elapsed_ms: Date.now() - t0, skills: inspectSkills() }) } catch { /* ignore */ }
    console.error(JSON.stringify({ ok: false, date, error: msg }))
    process.exitCode = 1
  }
}

main()
