#!/usr/bin/env node
/**
 * @file read-brief.mjs
 * @brief read 输出治理（T027 Canary）：按目标只回传命中片段 + 行号，全文仍可 `--range/--full` 取回
 *
 * @details
 *   问题（`92` 2026-11-13 §二 · `03#T027-R13`）：`read` 是全仓累计消耗最大的工具
 *   （实测 116 次调用 / 440,180 字符；单次最大 **32,268 字符**；`92` 被整篇读 10+ 次累计 193,856 字符）。
 *   整篇读入的内容会永久留在会话历史，之后每次请求都重复携带。
 *
 *   做法（**不改内置 read**，独立入口）：
 *     1. **按目标定位**：文件切成「块」（Markdown 按标题/段落/围栏代码；代码按空行 + 函数/类边界），
 *        用目标关键词（ASCII 标识符 + CJK 二元组）与 `--symbol` 打分；
 *     2. **带锚点返回**：每块附 `L<起>-<止>` 行号与最近标题（或所属函数名），可精确定位；
 *     3. **可恢复**：`--range A-B` 打印区间原文，`--full` 打印全文；输出带 `sha1`（版本标识）；
 *     4. **不伪造**：无命中 → `MISS` + 目录（Markdown 标题 / 代码顶层符号），不生成编造摘要。
 *
 * @usage
 *   node 07-memory/scripts/read-brief.mjs --file <路径> --goal "工具输出 治理 行号" [--max 2400] [--top 6]
 *   node 07-memory/scripts/read-brief.mjs --file <路径> --symbol "scoreEntry"        # 按符号定位
 *   node 07-memory/scripts/read-brief.mjs --file <路径> --range 116-140             # 恢复区间原文
 *   node 07-memory/scripts/read-brief.mjs --file <路径> --full                      # 恢复全文
 *   node 07-memory/scripts/read-brief.mjs --canary                                  # 6 场景自测
 *
 * @exitcode 0 正常（含 MISS）｜1 自测失败 ｜2 参数/读文件失败
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const CACHE = join(ROOT, '.opencode/state/read-cache')

/**
 * 解析 `--key value`
 * @param {string[]} argv 参数
 * @param {string} key 键
 * @returns {string|null} 值
 */
function argOf(argv, key) {
  const i = argv.indexOf(`--${key}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}

/**
 * 关键词集合：ASCII 标识符（≥3）+ CJK 二元组
 * @param {string} s 目标文本
 * @returns {Set<string>} 关键词
 */
function keysOf(s) {
  const out = new Set()
  const t = String(s || '').toLowerCase()
  for (const w of t.match(/[a-z_][a-z0-9_-]{2,}/g) || []) out.add(w)
  for (const seg of t.replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').split(' ')) {
    for (let i = 0; i + 2 <= seg.length; i++) {
      const bi = seg.slice(i, i + 2)
      if (/[\u4e00-\u9fa5]{2}/.test(bi)) out.add(bi)
    }
  }
  return out
}

/**
 * 切块：Markdown 按标题/段落/围栏代码；其他按空行聚合，保留行号
 * @param {string} text 文件全文
 * @param {string} file 文件名（判语言）
 * @returns {Array<{start:number,end:number,text:string,heading:string,symbol:string}>} 块
 */
export function toBlocks(text, file) {
  const lines = text.split(/\r?\n/)
  const isMd = /\.(md|mdx|markdown)$/i.test(file)
  const blocks = []
  let cur = null
  let heading = ''
  let inFence = false
  const flush = () => {
    if (!cur) return
    const body = cur.lines.join('\n').trim()
    if (body) blocks.push({ start: cur.start, end: cur.end, text: body, heading, symbol: cur.symbol || '' })
    cur = null
  }
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    const no = i + 1
    if (isMd && /^```/.test(ln)) {
      inFence = !inFence
      if (!cur) cur = { start: no, end: no, lines: [], symbol: '' }
      cur.lines.push(ln)
      cur.end = no
      continue
    }
    if (!inFence && isMd && /^#{1,4}\s/.test(ln)) {
      flush()
      heading = ln.replace(/^#+\s*/, '').trim()
      cur = { start: no, end: no, lines: [ln], symbol: '' }
      cur.end = no
      continue
    }
    if (!isMd && /^(export\s+)?(async\s+)?(function|class)\s+\w+|^(const|let)\s+\w+\s*=\s*(async\s*)?\(/.test(ln)) {
      flush()
      cur = { start: no, end: no, lines: [ln], symbol: (ln.match(/(function|class)\s+(\w+)|(?:const|let)\s+(\w+)/) || []).slice(2).find(Boolean) || '' }
      cur.end = no
      continue
    }
    if (!ln.trim()) {
      // 空行结尾：Markdown 里作为一个段落块结束；代码里作为语句组分隔
      if (cur && cur.lines.length) {
        flush()
      }
      continue
    }
    if (!cur) cur = { start: no, end: no, lines: [], symbol: '' }
    cur.lines.push(ln)
    cur.end = no
  }
  flush()
  return blocks
}

/**
 * 打分与筛选
 * @param {Array<object>} blocks 块
 * @param {Set<string>} keys 关键词
 * @param {string} symbol 指定符号
 * @param {{max:number,top:number}} opt 预算
 * @returns {{kept:Array<object>, hit:number}} 命中块（按文中顺序）
 */
export function pick(blocks, keys, symbol, opt) {
  const sym = String(symbol || '').toLowerCase()
  const scored = blocks.map((b, i) => {
    const low = `${b.heading} ${b.symbol} ${b.text}`.toLowerCase()
    let n = 0
    for (const k of keys) if (low.includes(k)) n++
    if (sym && (b.symbol.toLowerCase() === sym || low.includes(sym))) n += 5
    return { ...b, i, n }
  })
  const kept = []
  let used = 0
  for (const b of scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n)) {
    if (kept.length >= opt.top || used >= opt.max) break
    const t = b.text.length > 700 ? `${b.text.slice(0, 700)}\n…（该块共 ${b.end - b.start + 1} 行，用 --range ${b.start}-${b.end} 取全文）` : b.text
    kept.push({ ...b, text: t })
    used += t.length
  }
  kept.sort((a, b) => a.start - b.start)
  return { kept, hit: kept.length }
}

/**
 * 生成目录（MISS 时给，避免编造）
 * @param {Array<object>} blocks 块
 * @returns {string[]} 目录行
 */
function outline(blocks) {
  const heads = blocks.filter((b) => b.heading).map((b) => `L${b.start} ${b.heading}`)
  if (heads.length) return heads.slice(0, 12)
  return blocks.filter((b) => b.symbol).map((b) => `L${b.start} ${b.symbol}()`).slice(0, 12)
}

/**
 * 主流程
 * @param {{file:string,goal:string,symbol?:string,max:number,top:number}} o 选项
 * @returns {object} 结果
 */
export function brief(o) {
  const abs = resolve(o.file)
  const text = readFileSync(abs, 'utf8')
  const sha = createHash('sha1').update(text).digest('hex').slice(0, 12)
  const lines = text.split(/\r?\n/).length
  const blocks = toBlocks(text, abs)
  const { kept, hit } = pick(blocks, keysOf(o.goal), o.symbol || '', { max: o.max, top: o.top })
  if (!existsSync(CACHE)) mkdirSync(CACHE, { recursive: true })
  const cacheFile = join(CACHE, `${sha}.txt`)
  if (!existsSync(cacheFile)) writeFileSync(cacheFile, text, 'utf8')

  const out = []
  out.push(`## 📄 ${abs.replace(ROOT, '').replace(/\\/g, '/')}`)
  out.push(`- 原文：${lines} 行 / ${text.length} 字符 ｜ sha1 \`${sha}\` ｜ 全文缓存 \`${cacheFile.replace(ROOT, '').replace(/\\/g, '/')}\``)
  if (!hit) {
    out.push(`- 结果：**MISS**（目标未命中；未生成摘要）`)
    const ol = outline(blocks)
    out.push(`- 目录：${ol.length ? ol.join(' ｜ ') : '（无可列标题/符号）'}`)
  } else {
    out.push(`- 命中：${hit} 块（预算 ≤${o.max} 字符；按文中顺序输出，含行号）`)
    out.push('')
    for (const k of kept) {
      const head = k.heading || k.symbol || '(无标题)'
      out.push(`### ${head} · L${k.start}-${k.end}`)
      out.push(k.text)
      out.push('')
    }
    out.push('> 恢复：`--range <起>-<止>` 取区间原文，`--full` 取全文。')
  }
  return { text: out.join('\n'), fullLines: lines, fullChars: text.length, sha, hit, kept, cacheFile }
}

const argv = process.argv.slice(2)

if (argv.includes('--canary')) {
  const dir = join(CACHE, '_canary')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const writeFixture = (name, body) => {
    const p = join(dir, name)
    writeFileSync(p, body, 'utf8')
    return p
  }
  const md = (head, mid, tail) => `# Doc\n\nintro paragraph about unrelated topic.\n\n${head}\n\nmiddle filler paragraph.\n\n${mid}\n\ntail filler paragraph.\n\n${tail}\n`
  const KEY = 'context injection hook'
  const cases = [
    { name: '内容在开头', file: writeFixture('a.md', md(`## Start\n\n${KEY} described at the top.`, '## Other\n\nunrelated.', '## End\n\nunrelated.')), expect: 'HIT' },
    { name: '内容在中间', file: writeFixture('b.md', md('## A\n\nunrelated filler.', `## Mid\n\n${KEY} described in the middle.`, '## C\n\nunrelated filler.')), expect: 'HIT' },
    { name: '内容在末尾', file: writeFixture('c.md', md('## A\n\nunrelated filler.', '## B\n\nunrelated filler.', `## Z\n\n${KEY} described at the very end.`)), expect: 'HIT' },
    { name: '无匹配', file: writeFixture('d.md', md('## Pricing\n\nplans and billing.', '## Legal\n\nterms apply.', '## FAQ\n\n常见问题.')), expect: 'MISS' },
    { name: '代码块命中', file: writeFixture('e.js', `function unrelated() {\n  return 1\n}\n\nexport function contextHook(event) {\n  // inject into system prompt before dispatch\n  event.system.push({ type: 'text', text: 'ctx' })\n  return true\n}\n`), expect: 'HIT', symbol: 'contextHook' },
    { name: '跨段恢复（--range）', file: writeFixture('f.md', md('## A\n\nline one.', '## B\n\ntarget content here.', '## C\n\nlast.')), expect: 'RANGE', goal: 'target content' },
  ]
  const rows = []
  for (const c of cases) {
    const r = brief({ file: c.file, goal: c.goal || KEY, symbol: c.symbol || '', max: 1200, top: 4 })
    let state = r.hit ? 'HIT' : 'MISS'
    if (c.expect === 'RANGE') {
      // 用命中块的行号做区间恢复，验证锚点可用
      const range = r.kept.length ? `${r.kept[0].start}-${r.kept[0].end}` : '1-2'
      const full = readFileSync(c.file, 'utf8').split(/\r?\n/)
      const a = Number(range.split('-')[0])
      const b = Number(range.split('-')[1])
      const seg = full.slice(a - 1, b).join('\n')
      state = seg.includes('target content') ? 'RANGE' : 'FAIL'
    }
    rows.push({ name: c.name, ok: state === c.expect, state, expect: c.expect, brief: r.text.length, full: r.fullChars })
  }
  console.log('| # | 场景 | 结果 | 期望 | 简报字符 | 原文字符 |')
  console.log('| --: | :-- | :-- | :-- | --: | --: |')
  rows.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅' : '❌'} ${r.state} | ${r.expect} | ${r.brief} | ${r.full} |`))
  const pass = rows.filter((r) => r.ok).length
  console.log(`\n[read-brief] canary ${pass}/${rows.length} PASS`)
  process.exit(pass === rows.length ? 0 : 1)
}

const file = argOf(argv, 'file')
if (!file) {
  console.error('用法：node 07-memory/scripts/read-brief.mjs --file <路径> --goal "<目标>" [--max 2400] [--top 6] [--symbol X] | --range A-B | --full | --canary')
  process.exit(2)
}
if (!existsSync(resolve(file))) {
  console.error(`[read-brief] 文件不存在：${file}`)
  process.exit(2)
}
if (argv.includes('--full')) {
  const t = readFileSync(resolve(file), 'utf8')
  console.log(t)
  process.exit(0)
}
const range = argOf(argv, 'range')
if (range) {
  const [a, b] = range.split('-').map(Number)
  if (!a || !b) {
    console.error('[read-brief] --range 需形如 120-180')
    process.exit(2)
  }
  const all = readFileSync(resolve(file), 'utf8').split(/\r?\n/)
  console.log(all.slice(a - 1, b).join('\n'))
  console.log(`\n[range] L${a}-${b} / 共 ${all.length} 行`)
  process.exit(0)
}

const r = brief({ file, goal: argOf(argv, 'goal') || '', symbol: argOf(argv, 'symbol') || '', max: Number(argOf(argv, 'max') || 2400), top: Number(argOf(argv, 'top') || 6) })
console.log(r.text)
console.log(`[brief] 全文 ${r.fullChars} 字符 / ${r.fullLines} 行 → 简报 ${r.text.length} 字符（−${(((r.fullChars - r.text.length) / r.fullChars) * 100).toFixed(1)}%）｜ sha1 ${r.sha}`)
