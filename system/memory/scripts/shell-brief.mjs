#!/usr/bin/env node
/**
 * @file shell-brief.mjs
 * @brief shell 输出治理（T027 Canary）：跑命令后只回传「错误行 + 目标命中行 + 尾部」，全文落盘可恢复
 *
 * @details
 *   问题（`92` 2026-11-13 §三）：`shell` 是请求级工具输出第二大来源（≈28–33k tok/请求）；
 *   一条命令的完整日志（几百上千行）会永久留在会话历史，之后每次请求重复携带。
 *
 *   做法（**不改内置 shell**，独立入口）：
 *     1. **分开保留**：`stdout` / `stderr` / `退出码` 三者独立统计，**失败证据不丢**（错误行永远优先展示）；
 *     2. **目标提取**：按 `--goal` 关键词（CJK 二元组 + ASCII 标识符）+ 错误特征（error/fail/exception/…）打分，
 *        命中行带 ±N 行上下文与 `L<行号>`；
 *     3. **分页**：尾部默认 20 行；`--range A-B` 取区间；`--full` 取全文；
 *     4. **可恢复**：stdout/stderr 写 `.opencode/state/shell-cache/<sha1>.out|.err`，输出附 `sha1`；
 *     5. **不伪造**：无命中给 `MISS` + 退出码 + 尾部 + 指针，不做摘要编造。
 *
 * @usage
 *   node 07-memory/scripts/shell-brief.mjs --run "git log --stat -40" --goal "缓存 上下文"
 *   node 07-memory/scripts/shell-brief.mjs --run "npm test" --goal "FAIL" --tail 30
 *   node 07-memory/scripts/shell-brief.mjs --cache <sha1> --full        # 恢复全文（stdout）
 *   node 07-memory/scripts/shell-brief.mjs --cache <sha1> --range 10-40
 *   node 07-memory/scripts/shell-brief.mjs --fixture <file> [--stderr-file <f>] [--exit 1] --goal "..."  # 离线夹具
 *   node 07-memory/scripts/shell-brief.mjs --canary
 *
 * @exitcode 0 正常（含 MISS）｜1 自测失败 ｜2 参数错误 ｜其他 = 被执行命令的退出码（`--passthrough-exit`）
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const CACHE = join(ROOT, '.opencode/state/shell-cache')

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

/** 错误特征（命中即优先展示，保证失败证据不丢） */
const ERROR_RE = /\b(error|ERROR|failed|FAIL|failure|exception|Exception|Traceback|fatal|FATAL|panic|denied|refused|timeout)\b|错误|失败|异常|拒绝|超时/

/**
 * 关键词：ASCII 标识符（≥3）+ CJK 二元组
 * @param {string} s 目标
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
 * 提取命中行（带上下文），错误行单独收集
 * @param {string[]} lines 行数组
 * @param {Set<string>} keys 关键词
 * @param {{max:number, ctx:number, errMax:number}} opt 预算
 * @returns {{hits:Array<object>, errors:Array<object>}} 结果
 */
function scan(lines, keys, opt) {
  const hits = []
  const errors = []
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].toLowerCase()
    if (ERROR_RE.test(lines[i]) && errors.length < opt.errMax) errors.push({ no: i + 1, text: lines[i] })
    let n = 0
    for (const k of keys) if (low.includes(k)) n++
    if (n > 0) hits.push({ no: i + 1, n })
  }
  // 命中行合并成区间（含上下文），按分数排序后取预算
  hits.sort((a, b) => b.n - a.n)
  const kept = []
  let used = 0
  const taken = new Set()
  for (const h of hits) {
    if (used >= opt.max) break
    const a = Math.max(1, h.no - opt.ctx)
    const b = Math.min(lines.length, h.no + opt.ctx)
    const key = `${a}-${b}`
    if (kept.some((k) => k.key === key || (a >= k.a && b <= k.b))) continue
    const body = lines.slice(a - 1, b)
    let text = body.join('\n')
    if (text.length > 800) text = `${text.slice(0, 800)}…`
    kept.push({ key, a, b, text })
    used += text.length
    for (let i = a; i <= b; i++) taken.add(i)
  }
  kept.sort((x, y) => x.a - y.a)
  return { hits: kept, errors }
}

/**
 * 执行命令（或读夹具）
 * @param {object} o 选项
 * @returns {{out:string, err:string, code:number, cmd:string}} 结果
 */
function runCmd(o) {
  if (o.fixture) {
    return {
      out: readFileSync(resolve(o.fixture), 'utf8'),
      err: o.stderrFile && existsSync(resolve(o.stderrFile)) ? readFileSync(resolve(o.stderrFile), 'utf8') : '',
      code: Number(o.exitCode || 0),
      cmd: `(fixture) ${o.fixture}`,
    }
  }
  const r = spawnSync(o.cmd, { shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT })
  return { out: String(r.stdout || ''), err: String(r.stderr || ''), code: r.status == null ? 1 : r.status, cmd: o.cmd }
}

/**
 * 主体：执行 + 提取 + 落盘
 * @param {object} o 选项
 * @returns {object} 结果
 */
export function brief(o) {
  const r = runCmd(o)
  const sha = createHash('sha1').update(`${r.cmd}\n${r.out}\n${r.err}`).digest('hex').slice(0, 12)
  if (!existsSync(CACHE)) mkdirSync(CACHE, { recursive: true })
  const outFile = join(CACHE, `${sha}.out`)
  const errFile = join(CACHE, `${sha}.err`)
  if (!existsSync(outFile)) writeFileSync(outFile, r.out, 'utf8')
  if (!existsSync(errFile)) writeFileSync(errFile, r.err, 'utf8')
  const lines = r.out.split(/\r?\n/)
  const errLines = r.err.split(/\r?\n/).filter(Boolean)
  const { hits, errors } = scan(lines, keysOf(o.goal), { max: o.max, ctx: o.ctx, errMax: 12 })
  const tail = lines.slice(Math.max(0, lines.length - o.tail))

  const L = []
  L.push(`## 🖥️ ${r.cmd}`)
  L.push(`- 退出码：**${r.code}** ｜ stdout ${r.out.length} 字符 / ${r.out ? lines.length : 0} 行 ｜ stderr ${r.err.length} 字符 / ${errLines.length} 行`)
  L.push(`- 全文缓存：\`${outFile.replace(ROOT, '').replace(/\\/g, '/')}\`（stdout）· \`${errFile.replace(ROOT, '').replace(/\\/g, '/')}\`（stderr）｜ sha1 \`${sha}\``)
  if (errors.length) {
    L.push('')
    L.push(`### ❌ 错误/失败行（${errors.length}）`)
    for (const e of errors) L.push(`- L${e.no}: ${e.text.trim().slice(0, 220)}`)
  }
  if (errLines.length) {
    L.push('')
    L.push(`### ⚠️ stderr（前 6 行）`)
    for (const e of errLines.slice(0, 6)) L.push(`- ${e.trim().slice(0, 220)}`)
    if (errLines.length > 6) L.push(`- …（共 ${errLines.length} 行，用 --cache ${sha} --full 取）`)
  }
  if (hits.length) {
    L.push('')
    L.push(`### 🎯 命中片段（${hits.length}，预算 ≤${o.max} 字符）`)
    for (const h of hits) {
      L.push(`#### L${h.a}-${h.b}`)
      L.push('```')
      L.push(h.text)
      L.push('```')
    }
  } else {
    L.push('')
    L.push(`- 结果：**MISS**（目标未命中；未生成摘要）`)
  }
  if (tail.length) {
    L.push('')
    L.push(`### ⏹ 末尾 ${tail.length} 行`)
    L.push('```')
    L.push(tail.join('\n'))
    L.push('```')
  }
  L.push('')
  L.push(`> 恢复：\`--cache ${sha} --range A-B\` 取区间，\`--cache ${sha} --full\` 取全文（stdout）。`)
  return { text: L.join('\n'), code: r.code, sha, outLen: r.out.length, errLen: r.err.length, hits: hits.length, errors: errors.length, outFile }
}

const argv = process.argv.slice(2)

if (argv.includes('--canary')) {
  const dir = join(CACHE, '_canary')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const f = (name, text) => {
    const p = join(dir, name)
    writeFileSync(p, text, 'utf8')
    return p
  }
  const big = Array.from({ length: 400 }, (_, i) => `line ${i + 1}: normal progress output`).join('\n')
  const cases = [
    { name: '错误日志（stderr + 非零退出）', fixture: f('err.out', 'start\nbuilding...\nFAIL src/a.js\n'), stderrFile: f('err.err', 'Error: cannot read property x\n    at main (a.js:10)\n'), exitCode: 1, goal: 'FAIL error', expect: 'HIT' },
    { name: '编译日志（warning + 目标行）', fixture: f('build.out', `${big}\nwarning: unused variable foo\n`), exitCode: 0, goal: 'unused variable', expect: 'HIT' },
    { name: '正常输出（目标在中间）', fixture: f('ok.out', `${big}\nsummary: 12 files scanned\n${big}`), exitCode: 0, goal: 'summary files', expect: 'HIT' },
    { name: '空输出', fixture: f('empty.out', ''), exitCode: 0, goal: 'anything', expect: 'MISS' },
    { name: '超长输出（分页 + 尾部）', fixture: f('long.out', Array.from({ length: 3000 }, (_, i) => `row ${i}`).join('\n')), exitCode: 0, goal: 'no-such-keyword', expect: 'MISS' },
    { name: '全文可恢复', fixture: f('full.out', `${big}\nneedle here\n${big}`), exitCode: 0, goal: 'needle', expect: 'FULL' },
  ]
  const rows = []
  for (const c of cases) {
    const r = brief({ fixture: c.fixture, stderrFile: c.stderrFile, exitCode: c.exitCode, goal: c.goal, max: 900, ctx: 1, tail: 8 })
    let state = r.hits ? 'HIT' : 'MISS'
    if (c.expect === 'FULL') {
      const all = readFileSync(r.outFile, 'utf8')
      state = all.includes('needle here') ? 'FULL' : 'FAIL'
    }
    rows.push({ name: c.name, ok: state === c.expect, state, expect: c.expect, brief: r.text.length, out: r.outLen })
  }
  console.log('| # | 场景 | 结果 | 期望 | 简报字符 | 原输出字符 |')
  console.log('| --: | :-- | :-- | :-- | --: | --: |')
  rows.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅' : '❌'} ${r.state} | ${r.expect} | ${r.brief} | ${r.out} |`))
  const pass = rows.filter((r) => r.ok).length
  console.log(`\n[shell-brief] canary ${pass}/${rows.length} PASS`)
  process.exit(pass === rows.length ? 0 : 1)
}

const cache = argOf(argv, 'cache')
if (cache) {
  const base = join(CACHE, cache)
  const range = argOf(argv, 'range')
  const which = argv.includes('--stderr') ? `${base}.err` : `${base}.out`
  if (!existsSync(which)) {
    console.error(`[shell-brief] 缓存不存在：${which}`)
    process.exit(2)
  }
  const text = readFileSync(which, 'utf8')
  if (argv.includes('--full') || !range) {
    console.log(text)
  } else {
    const [a, b] = range.split('-').map(Number)
    const all = text.split(/\r?\n/)
    console.log(all.slice(a - 1, b).join('\n'))
    console.log(`\n[range] L${a}-${b} / 共 ${all.length} 行`)
  }
  process.exit(0)
}

const cmd = argOf(argv, 'run')
const fixture = argOf(argv, 'fixture')
if (!cmd && !fixture) {
  console.error('用法：node 07-memory/scripts/shell-brief.mjs --run "<命令>" --goal "<目标>" [--max 2000] [--tail 20] | --cache <sha1> [--range A-B|--full] | --canary')
  process.exit(2)
}

const r = brief({
  cmd: cmd || '',
  fixture,
  stderrFile: argOf(argv, 'stderr-file'),
  exitCode: argOf(argv, 'exit'),
  goal: argOf(argv, 'goal') || '',
  max: Number(argOf(argv, 'max') || 2000),
  ctx: Number(argOf(argv, 'ctx') || 2),
  tail: Number(argOf(argv, 'tail') || 20),
})
console.log(r.text)
console.log(`[brief] stdout ${r.outLen} 字符 → 简报 ${r.text.length} 字符（−${(((r.outLen - r.text.length) / (r.outLen || 1)) * 100).toFixed(1)}%）｜ 退出码 ${r.code} ｜ sha1 ${r.sha}`)
process.exit(argv.includes('--passthrough-exit') ? r.code : 0)
