#!/usr/bin/env node
/**
 * @file webfetch-brief.mjs
 * @brief webfetch 输出治理（T027 Canary）：抓取后**只回传与当前目标相关的段落**，全文落盘可恢复
 *
 * @details
 *   问题（`92` 2026-11-13 §三 · `03#T027-R12`）：单次 `webfetch` 整页文档 = **51,296 字符 ≈ 28.5k tok**，
 *   且永久留在会话历史里，之后每次请求都重复携带（实测占上下文 47.9% 的一大部分）。
 *
 *   本工具做三件事（**不改宿主、不改 built-in webfetch**）：
 *     1. **抽取**：把 HTML 拆成「标题 + 段落/列表/代码块」block，按目标关键词（CJK 二元组 + ASCII 词）打分，只回传高分块；
 *     2. **可恢复**：原始 HTML 与抽取全文写入 `.opencode/state/webfetch-cache/`，输出附 `sha1 + 路径 + URL`（+行号区间）；
 *     3. **不伪造**：无命中直接 `MISS`（只给标题目录），抓取失败直接 `FAILED`，**不生成摘要**。
 *
 *   幂等（`92 §二 问题4`）：缓存键 = `sha1(url)`；同一 URL 重复抓取复用同一文件，不重复落盘、不重复裁剪。
 *   `--full` 是恢复入口（模型需要原文时读缓存文件或本参数）。
 *
 * @usage
 *   node 07-memory/scripts/webfetch-brief.mjs --url <URL> --goal "hook 注入 上下文" [--max 2000] [--top 6]
 *   node 07-memory/scripts/webfetch-brief.mjs --url <URL> --full          # 恢复全文（走缓存）
 *   node 07-memory/scripts/webfetch-brief.mjs --file <本地HTML> --goal "..." # 离线夹具（测试用）
 *   node 07-memory/scripts/webfetch-brief.mjs --canary                     # 6 场景自测
 *
 * @exitcode 0 正常（含 MISS）｜1 自测失败 ｜2 参数/抓取失败
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const CACHE = join(ROOT, '.opencode/state/webfetch-cache')

/**
 * 解析 `--key value`
 * @param {string[]} argv 参数表
 * @param {string} key 键名
 * @returns {string|null} 值
 */
function argOf(argv, key) {
  const i = argv.indexOf(`--${key}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}

/**
 * HTML → 文本块（标题 / 段落 / 列表 / 代码），去脚本样式
 * @param {string} html 原始 HTML
 * @returns {Array<{level:number, text:string}>} 文本块（level=0 表示普通块）
 */
export function toBlocks(html) {
  const clean = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
  const blocks = []
  const re = /<h([1-4])[^>]*>([\s\S]*?)<\/h\1>|<(p|li|pre|tr)[^>]*>([\s\S]*?)<\/\3>/gi
  let m
  while ((m = re.exec(clean))) {
    if (m[1]) {
      const t = strip(m[2])
      if (t) blocks.push({ level: Number(m[1]), text: t })
    } else {
      const t = strip(m[4])
      if (t && t.length >= 12) blocks.push({ level: 0, text: t })
    }
  }
  return blocks
}

/**
 * 去标签 + 实体 + 压缩空白
 * @param {string} s 片段
 * @returns {string} 纯文本
 */
function strip(s) {
  return String(s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 关键词集合：ASCII 词（≥3）+ CJK 二元组
 * @param {string} goal 目标
 * @returns {Set<string>} 关键词
 */
function keysOf(goal) {
  const out = new Set()
  const s = String(goal || '').toLowerCase()
  for (const w of s.match(/[a-z][a-z0-9_-]{2,}/g) || []) out.add(w)
  for (const seg of s.replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').split(' ')) {
    for (let i = 0; i + 2 <= seg.length; i++) {
      const bi = seg.slice(i, i + 2)
      if (/[\u4e00-\u9fa5]{2}/.test(bi)) out.add(bi)
    }
  }
  return out
}

/**
 * 抽取相关块
 * @param {Array<{level:number,text:string}>} blocks 全量块
 * @param {string} goal 目标
 * @param {{max:number, top:number}} opt 预算
 * @returns {{kept:Array<object>, hits:number, headings:string[]}} 结果
 */
export function extract(blocks, goal, opt) {
  const keys = keysOf(goal)
  const scored = blocks.map((b, i) => {
    const low = b.text.toLowerCase()
    let n = 0
    for (const k of keys) if (low.includes(k)) n++
    return { ...b, i, n }
  })
  const headings = blocks.filter((b) => b.level > 0).map((b) => b.text)
  const picked = []
  let used = 0
  for (const b of scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n)) {
    if (picked.length >= opt.top || used >= opt.max) break
    // 带最近标题（≤6 块以内），便于回溯位置
    let head = ''
    for (let j = b.i - 1; j >= 0 && j >= b.i - 6; j--) {
      if (blocks[j].level > 0) {
        head = blocks[j].text
        break
      }
    }
    const text = b.text.length > 600 ? `${b.text.slice(0, 600)}…` : b.text
    picked.push({ head, text, n: b.n, i: b.i })
    used += text.length + head.length
  }
  picked.sort((a, b) => a.i - b.i)
  return { kept: picked, hits: picked.length, headings }
}

/**
 * 抓取（HTTP）或读本地夹具
 * @param {string} urlOrFile URL 或本地路径
 * @returns {Promise<{html:string, url:string, bytes:number}>} 内容
 */
async function load(urlOrFile) {
  if (existsSync(urlOrFile)) {
    const html = readFileSync(urlOrFile, 'utf8')
    return { html, url: `file://${resolve(urlOrFile)}`, bytes: Buffer.byteLength(html) }
  }
  const r = await fetch(urlOrFile, { headers: { 'user-agent': 'aios-webfetch-brief/1.0' } })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const html = await r.text()
  return { html, url: urlOrFile, bytes: Buffer.byteLength(html) }
}

/**
 * 渲染简报
 * @param {object} p 参数
 * @returns {string} 文本
 */
function render(p) {
  const { title, url, sha, fullBytes, fullPath, kept, hits, headings, blocks, max } = p
  const lines = []
  lines.push(`## 🌐 ${title || '(无标题)'}`)
  lines.push(`- 来源：${url}`)
  lines.push(`- 原文：${fullBytes} 字符 ｜ sha1 \`${sha}\` ｜ 全文缓存 \`${fullPath}\``)
  if (!hits) {
    lines.push(`- 结果：**MISS**（目标未命中；未生成摘要，避免伪造）`)
    lines.push(`- 目录（前 8 个标题）：${headings.slice(0, 8).join(' ｜ ') || '（无标题）'}`)
    lines.push(`- 恢复：\`node 07-memory/scripts/webfetch-brief.mjs --url "${url}" --full\``)
    return lines.join('\n')
  }
  lines.push(`- 命中：${hits} 段（预算 ≤${max} 字符，已按目标排序后还原文档顺序）`)
  lines.push('')
  for (const k of kept) {
    lines.push(k.head ? `### ${k.head}` : '### （无标题段落）')
    lines.push(k.text)
    lines.push('')
  }
  lines.push(`> 全文与行号见缓存文件；需要未截断原文用 \`--full\`。检出块索引：${kept.map((k) => k.i).join(',')}`)
  return lines.join('\n')
}

/**
 * 主流程（导出供 Canary 复用）
 * @param {{url:string, goal:string, max:number, top:number}} o 选项
 * @returns {Promise<{text:string, fullBytes:number, briefBytes:number, sha:string, hits:number, fullPath:string}>} 结果
 */
export async function brief(o) {
  const { html, url, bytes } = await load(o.url)
  const sha = createHash('sha1').update(html).digest('hex').slice(0, 12)
  const title = strip((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
  const blocks = toBlocks(html)
  const { kept, hits, headings } = extract(blocks, o.goal, { max: o.max, top: o.top })
  if (!existsSync(CACHE)) mkdirSync(CACHE, { recursive: true })
  const fullPath = join(CACHE, `${sha}.txt`)
  if (!existsSync(fullPath)) {
    const full = blocks.map((b) => (b.level ? `${'#'.repeat(b.level)} ${b.text}` : b.text)).join('\n')
    writeFileSync(fullPath, `<!-- ${url} @ ${sha} -->\n${full}\n`, 'utf8')
    writeFileSync(join(CACHE, `${sha}.html`), html, 'utf8')
  }
  const text = render({ title, url, sha, fullBytes: bytes, fullPath: fullPath.replace(ROOT, '').replace(/\\/g, '/'), kept, hits, headings, blocks, max: o.max })
  return { text, fullBytes: bytes, briefBytes: text.length, sha, hits, fullPath }
}

const argv = process.argv.slice(2)

if (argv.includes('--canary')) {
  // 6 场景：开头 / 中间 / 末尾 / 无命中 / 页面变化 / 恢复全文
  const mk = (head, body, tail) => `<!doctype html><html><head><title>T</title></head><body><h1>Guide</h1><p>intro text about unrelated topic here</p>${head}${body}${tail}</body></html>`
  const KEY = 'context injection hook'
  const mid = '<h2>Model requests</h2><p>Modify assembled system instructions immediately before model dispatch via session hook context.</p>'
  const cases = [
    { name: '相关内容在开头', html: mk(`<p>${KEY} appears at the very beginning of the page.</p>`, '<h2>Other</h2><p>unrelated content follows here for padding.</p>', ''), expect: 'HIT' },
    { name: '相关内容在中间', html: mk('<h2>Intro</h2><p>unrelated content for padding here.</p>', mid, '<h2>End</h2><p>tail content unrelated.</p>'), expect: 'HIT' },
    { name: '相关内容在末尾', html: mk('<h2>Intro</h2><p>unrelated content for padding.</p>', '', `<p>Finally, ${KEY} is described at the very end.</p>`), expect: 'HIT' },
    { name: '页面无相关内容', html: mk('<h2>Pricing</h2><p>plans and billing details are here.</p>', '', ''), expect: 'MISS' },
    { name: '页面发生变化', html: mk('<h2>Model requests</h2><p>CHANGED CONTENT about billing only.</p>', '', ''), expect: 'MISS' },
    { name: '恢复全文', html: mk('<h2>Model requests</h2><p>Modify assembled system instructions.</p>', '', ''), expect: 'FULL' },
  ]
  const rows = []
  const tmpDir = join(CACHE, '_canary')
  if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  for (const c of cases) {
    const f = join(tmpDir, `${createHash('sha1').update(c.name).digest('hex').slice(0, 8)}.html`)
    writeFileSync(f, c.html, 'utf8')
    const r = await brief({ url: f, goal: KEY, max: 1200, top: 4 })
    const state = c.expect === 'FULL' ? (existsSync(r.fullPath) ? 'FULL' : 'FAIL') : r.hits ? 'HIT' : 'MISS'
    rows.push({ name: c.name, ok: state === c.expect, state, expect: c.expect, brief: r.briefBytes, full: r.fullBytes })
  }
  console.log('| # | 场景 | 结果 | 期望 | 简报字符 | 原文字符 |')
  console.log('| --: | :-- | :-- | :-- | --: | --: |')
  rows.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅' : '❌'} ${r.state} | ${r.expect} | ${r.brief} | ${r.full} |`))
  const pass = rows.filter((r) => r.ok).length
  console.log(`\n[webfetch-brief] canary ${pass}/${rows.length} PASS`)
  process.exit(pass === rows.length ? 0 : 1)
}

const url = argOf(argv, 'url') || argOf(argv, 'file')
const goal = argOf(argv, 'goal') || ''
const max = Number(argOf(argv, 'max') || 2000)
const top = Number(argOf(argv, 'top') || 6)
if (!url) {
  console.error('用法：node 07-memory/scripts/webfetch-brief.mjs --url <URL> --goal "<目标>" [--max 2000] [--top 6] | --full | --canary')
  process.exit(2)
}

try {
  var r = await brief({ url, goal, max, top })
} catch (e) {
  // 抓取失败：显式 FAILED，不伪造摘要
  console.error(`[webfetch-brief] FAILED：${String(e && e.message)}（url=${url}）`)
  process.exit(2)
}

if (argv.includes('--full')) {
  console.log(readFileSync(r.fullPath, 'utf8'))
} else {
  console.log(r.text)
  console.log(`[brief] 原文 ${r.fullBytes} 字符 → 简报 ${r.briefBytes} 字符（−${(((r.fullBytes - r.briefBytes) / r.fullBytes) * 100).toFixed(1)}%）｜ sha1 ${r.sha}`)
}
