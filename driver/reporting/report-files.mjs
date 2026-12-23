#!/usr/bin/env node
/**
 * @file driver/reporting/report-files.mjs
 * @brief 报告产物文件别名与 TUI 可点击超链接（单一真源）
 * @details
 *   1. 统一维护 data/reports/<YYYY-MM-DD>/ 下各产物的中文别名与说明；
 *   2. 终端 TUI 输出使用 OSC 8 超链接；优先输出 WebUI 桥接的本地 HTTP 网关
 *      （http://localhost:<webPort>/files/data/reports/...），因为浏览器与 OpenCode TUI 的 openUrl 只允许 http/https；
 *      仅在无 WebUI 实例时降级为 file://（本机终端）。
 *   3. 不支持 / 不想显示 OSC 8 时可用 --no-link 或 FINSIGHT_NO_HYPERLINK=1 降级为纯文本；
 *   4. 供 driver/reporting/fs_report.mjs 与 driver/pipeline/scripts/run-daily-chain.ps1 复用。
 *
 * 用法：
 *   node driver/reporting/report-files.mjs --date 2026-12-15
 *   node driver/reporting/report-files.mjs --date 2026-12-15 --json
 *   node driver/reporting/report-files.mjs --date 2026-12-15 --no-link --log data/logs/daily-chain-2026-12-15.log
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 完整文件名 -> 中文别名 / 说明（按 basename 匹配，避免同名冲突） */
export const FILE_META = {
  'market-state.md': { alias: '市场状态数据', desc: '行情与指数基础数据' },
  'market-state.jsonl': { alias: '市场状态数据（JSONL）', desc: '行情与指数结构化记录' },
  'finance-analysis-input.md': { alias: '金融分析输入', desc: '研究输入与数据口径' },
  'data-status.jsonl': { alias: '采集状态', desc: '数据采集器状态记录' },
  'gaps.jsonl': { alias: '数据缺口清单', desc: '数据缺口与补数状态' },
  'resource-usage.jsonl': { alias: '资源使用记录', desc: '输入包体积与 token 估算' },
  'finance-analysis-output-flow.md': { alias: '业务流程报告', desc: '研究流程及执行过程' },
  'finance-analysis-output-macro.md': { alias: '宏观经济报告', desc: '宏观环境与经济变量' },
  'finance-analysis-output-value.md': { alias: '价值分析报告', desc: '经营与财务价值分析' },
  'finance-analysis-output-meta.md': { alias: '元分析报告', desc: '质量审视与结论汇总' },
  'report-manifest.json': { alias: '报告清单', desc: '整链报告生成清单（JSON）' },
}

/** 7 件核心交付物（缺一视为报告不完整） */
export const SEVEN_FILES = [
  'market-state.md',
  'market-state.jsonl',
  'finance-analysis-input.md',
  'finance-analysis-output-flow.md',
  'finance-analysis-output-macro.md',
  'finance-analysis-output-value.md',
  'finance-analysis-output-meta.md',
]

/** 日期目录内的推荐展示顺序 */
export const REPORT_FILE_ORDER = [
  'market-state.md',
  'market-state.jsonl',
  'finance-analysis-input.md',
  'finance-analysis-output-flow.md',
  'finance-analysis-output-macro.md',
  'finance-analysis-output-value.md',
  'finance-analysis-output-meta.md',
  'report-manifest.json',
  'data-status.jsonl',
  'gaps.jsonl',
  'resource-usage.jsonl',
]

export function fileMetaOf(nameOrPath) {
  const base = String(nameOrPath || '').split(/[\\/]/).pop() || ''
  const hit = FILE_META[base]
  if (hit) return { base, alias: hit.alias, desc: hit.desc }
  const ext = (base.match(/\.([^.]+)$/) || ['', ''])[1].toLowerCase()
  const stem = base.replace(/\.[^.]+$/, '') || base || '文件'
  if (ext === 'json') return { base, alias: stem, desc: 'JSON 数据文件' }
  if (ext === 'jsonl') return { base, alias: stem, desc: 'JSONL 结构化数据' }
  if (ext === 'md') return { base, alias: stem, desc: 'Markdown 报告文件' }
  return { base, alias: stem, desc: '报告文件' }
}

export function aliasForFile(nameOrPath) {
  return fileMetaOf(nameOrPath).alias
}

/** 产物相对项目根的 POSIX 路径（manifest / WebUI / TUI 共用） */
export function reportRelPath(date, name) {
  return `data/reports/${date}/${name}`.replace(/\\/g, '/')
}

/** Windows / POSIX 通用 file:/// URL（仅作本机终端降级；浏览器/OpenCode openUrl 不接受 file://） */
export function toFileUrl(absPath) {
  return pathToFileURL(resolve(absPath)).href
}

/** 当前 FinSight WebUI 桥接地址（由启动器 state/instances.json 或环境变量解析） */
export function resolveWebBase(root, env = process.env) {
  const explicit = env.FINSIGHT_WEB_URL || env.OPENCODE_WEB_URL || env.FIN_WEB_URL
  if (explicit && /^https?:\/\//i.test(String(explicit).trim())) return String(explicit).trim().replace(/\/+$/, '')
  if (env.FIN_WEB_PORT && /^\d+$/.test(String(env.FIN_WEB_PORT))) return `http://localhost:${env.FIN_WEB_PORT}`
  try {
    const stateFile = join(resolve(root), 'system', 'runtime', 'launcher', 'state', 'instances.json')
    if (!existsSync(stateFile)) return ''
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    const items = Array.isArray(parsed) ? parsed : [parsed]
    const webui = items
      .filter((x) => x && x.mode === 'webui' && Number(x.webPort) > 0)
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
    for (const it of webui) return `http://localhost:${Number(it.webPort)}`
  } catch { /* ignore */ }
  return ''
}

/** 生成浏览器/TUI 可点击的 HTTP 文件网关 URL：<webBase>/files/<相对项目路径> */
export function toWebUrl(absPath, root, opts = {}) {
  const base = opts.webBase != null ? opts.webBase : resolveWebBase(root)
  if (!base) return ''
  const rel = relative(resolve(root), resolve(absPath)).replace(/\\/g, '/')
  if (!rel || rel === '..' || rel.startsWith('../')) return ''
  const encoded = rel.split('/').map((p) => encodeURIComponent(p)).join('/')
  return `${base}/files/${encoded}`
}

export function hyperlinkEnabled(env = process.env) {
  // OpenCode TUI / shell 捕获环境常带 TERM=dumb 或 NO_COLOR=1，但渲染层仍可显示 OSC 8；
  // 因此默认开启，仅显式设置禁用变量或传 --no-link 时退化为纯文本。
  if (env.NO_HYPERLINKS === '1' || env.FINSIGHT_NO_HYPERLINK === '1') return false
  return true
}

/** OSC 8 超链接：终端支持时点击打开；不支持时可见文本仍然是中文别名 + 路径 */
export function osc8(url, text) {
  const esc = '\x1b'
  const st = '\x1b\\'
  return `${esc}]8;;${url}${st}${text}${esc}]8;;${st}`
}

export function formatFileLink(absPath, opts = {}) {
  const abs = resolve(absPath)
  const name = opts.name || abs.split(/[\\/]/).pop() || ''
  const meta = fileMetaOf(name)
  const alias = opts.alias || meta.alias
  const root = opts.root ? resolve(opts.root) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const rel = relative(root, abs).replace(/\\/g, '/')
  const label = `${alias}（${name}） · ${rel}`
  const enabled = opts.hyperlink != null ? Boolean(opts.hyperlink) : hyperlinkEnabled()
  if (!enabled) return label
  const webUrl = toWebUrl(abs, root, { webBase: opts.webBase })
  // 浏览器与 OpenCode TUI 的 openUrl 只接受 http/https；WebUI 运行时优先给本地 HTTP 网关链接。
  // 无 WebUI 实例时才降级为 file://（仅适合支持 OSC 8 的本机终端）。
  return osc8(webUrl || toFileUrl(abs), label)
}

function orderFiles(names) {
  const known = REPORT_FILE_ORDER.filter((n) => names.includes(n))
  const rest = names.filter((n) => !REPORT_FILE_ORDER.includes(n)).sort()
  return [...known, ...rest]
}

export function summarizeReportDir(date, root, opts = {}) {
  const absRoot = resolve(root)
  const dir = join(absRoot, 'data', 'reports', String(date))
  if (!existsSync(dir)) return { date, dir, exists: false, files: [] }
  const webBase = opts.webBase != null ? opts.webBase : resolveWebBase(absRoot)
  const names = orderFiles(readdirSync(dir).filter((n) => {
    try { return statSync(join(dir, n)).isFile() } catch { return false }
  }))
  const files = names.map((name) => {
    const abs = join(dir, name)
    const meta = fileMetaOf(name)
    const webUrl = webBase ? toWebUrl(abs, absRoot, { webBase }) : ''
    const fallbackUrl = toFileUrl(abs)
    return {
      name,
      alias: meta.alias,
      desc: meta.desc,
      path: reportRelPath(date, name),
      bytes: statSync(abs).size,
      web_url: webUrl,
      url: webUrl || fallbackUrl,
      ...(webUrl ? {} : { file_url: fallbackUrl }),
    }
  })
  return { date, dir, exists: true, files }
}

export function latestReportDate(root) {
  const reportsDir = join(resolve(root), 'data', 'reports')
  try {
    const latest = JSON.parse(readFileSync(join(reportsDir, 'latest-report.json'), 'utf8'))
    if (latest && /^\d{4}-\d{2}-\d{2}$/.test(String(latest.date || ''))) return String(latest.date)
  } catch { /* fallback to directory scan */ }
  try {
    const dirs = readdirSync(reportsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
      .map((d) => d.name)
      .sort()
    return dirs.at(-1) || new Date().toISOString().slice(0, 10)
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

function stripOsc8(text) {
  return String(text).replace(/\x1b\]8;;.*?\x1b\\/g, '')
}

/**
 * 打印日期目录文件清单（中文别名 + 可点击超链接）。
 * @returns {{date:string, dir:string, exists:boolean, files:Array}}
 */
export function printReportFiles({ date, root, stream = process.stdout, hyperlink = true, logFile = null, webBase = undefined }) {
  const inv = summarizeReportDir(date, root, { webBase })
  const lines = []
  if (!inv.exists) {
    lines.push(`📁 报告目录：data/reports/${date}/（尚未生成）`)
  } else {
    lines.push(`📁 报告目录：data/reports/${date}/（${inv.files.length} 件）`)
    for (const f of inv.files) {
      const abs = join(inv.dir, f.name)
      lines.push(`  • ${formatFileLink(abs, { name: f.name, root, hyperlink, webBase })}`)
    }
  }
  const text = lines.join('\n') + '\n'
  stream.write(text)
  if (logFile) {
    try { appendFileSync(logFile, stripOsc8(text), 'utf8') } catch { /* 日志失败不阻断 TUI */ }
  }
  return inv
}

function main() {
  const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined }
  const has = (k) => process.argv.includes(k)
  const here = fileURLToPath(import.meta.url)
  const root = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(here), '..', '..')
  const date = arg('--date') || latestReportDate(root)
  const hyperlink = !has('--no-link') && hyperlinkEnabled()
  const logFile = arg('--log') || null
  const webBase = arg('--web-base') || undefined
  if (has('--json')) {
    const inv = summarizeReportDir(date, root, { webBase })
    console.log(JSON.stringify(inv, null, 2))
    return
  }
  printReportFiles({ date, root, hyperlink, logFile, webBase })
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) main()
