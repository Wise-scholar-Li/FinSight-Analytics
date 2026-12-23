#!/usr/bin/env node
/**
 * @file user-lock.mjs
 * @brief 用户区锁定（把「用户写的目标 / 补充 / 授权段」钉成 sha256 指纹，AI 每轮自检是否被改）
 *
 * @details
 *   背景：`90` / `91` / `02 §1.1` 是**用户区**，AI 不得代写、不得顺手改。
 *   但「不得」靠自觉不可靠 —— 本脚本把当前内容算成 sha256 存进 `state`，下轮比对：
 *   **内容变了就是变了**，不再靠记忆判断。
 *
 *   锁什么（三处，够用且不吵）：
 *     1. `02-<abbr>-requirements.md` 的 `## 1.1` 整段（只锁用户区，AI 区随便改）；
 *     2. `90-<abbr>-user-goal.md` 全文；
 *     3. `91-<abbr>-user-supplement.md` 全文。
 *   不锁：`92`（审核结果，频繁变）、`99`（草稿板，随手写）。
 *
 * @usage
 *   node 07-memory/scripts/user-lock.mjs --init
 *   node 07-memory/scripts/user-lock.mjs --seal [--by "用户"] [--why "首填完成"]
 *   node 07-memory/scripts/user-lock.mjs --check [--quiet]
 *   node 07-memory/scripts/user-lock.mjs --files
 *
 * @exitcode 0 = 全部一致（或已 seal）；2 = 有文件变动 / 缺失 / 从未 seal
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PROFILE } from './lib/profile.mjs'

const argv = process.argv.slice(2)
const has = (k) => argv.includes(`--${k}`)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}

/** 状态文件（相对包根） */
const STATE = join(PROFILE.root, PROFILE.userLock)

/**
 * @brief 取 `02` 的 `## 1.1` 段（用户区）；找不到返回 null
 * @param {string} text 文件全文
 * @return {string|null} 段落文本
 */
function section11(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^##\s+1\.1/.test(l))
  if (start < 0) return null
  let end = start + 1
  // `###` 不匹配 `^##\s` → 子标题不会截断
  while (end < lines.length && !/^##\s/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

/**
 * @brief 待锁清单（顺序固定，便于人工对照）
 * @return {Array<{key:string,label:string,path:string,section?:boolean}>} 清单
 */
function targets() {
  const rel = (file) => PROFILE.rel(file).replace(/\\/g, '/')
  return [
    { key: `${rel(PROFILE.requirements)}#1.1`, label: 'project-authority §1.1 用户区', path: join(PROFILE.dir, PROFILE.requirements), section: true },
    { key: rel(PROFILE.userGoal), label: 'user-goal 用户目标', path: join(PROFILE.dir, PROFILE.userGoal) },
    { key: rel(PROFILE.userSupplement), label: 'user-supplement 用户补充', path: join(PROFILE.dir, PROFILE.userSupplement) },
  ]
}

/**
 * @brief 计算单个目标的指纹
 * @param {{path:string,section?:boolean}} t 目标
 * @return {{ok:boolean,sha:string,bytes:number,lines:number}} 指纹
 */
function fingerprint(t) {
  if (!existsSync(t.path)) return { ok: false, sha: '', bytes: 0, lines: 0 }
  let text = readFileSync(t.path, 'utf8')
  if (t.section) {
    const seg = section11(text)
    if (seg === null) return { ok: false, sha: '', bytes: 0, lines: 0 }
    text = seg
  }
  // 统一换行，避免 CRLF/LF 切换造成假变更
  const norm = text.replace(/\r\n/g, '\n').trim()
  return {
    ok: true,
    sha: createHash('sha256').update(norm, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(norm, 'utf8'),
    lines: norm ? norm.split('\n').length : 0,
  }
}

/**
 * @brief 读取已存的锁
 * @return {object|null} `{at, by, why, files:{key:{sha,bytes,lines}}}`
 */
function readLock() {
  if (!existsSync(STATE)) return null
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return null
  }
}

/**
 * @brief 本地时间戳（`YYYY-MM-DD HH:mm:ss`，避免 toISOString 的 UTC 偏移误导）
 * @return {string} 时间串
 */
function nowText() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * @brief 首次安装补齐用户区文件（`--init`）
 *
 * @details 为什么需要：`92` / `99` / `T0`~`T9` 被 `.gitignore` 忽略（仅本机保存），
 *   新克隆的分发包里没有它们 → 漏斗缺件、用户不知道往哪写。本函数按最小骨架补建，**已存在则跳过**。
 * @return {void}
 */
function init() {
  const OUT = [
    [PROFILE.tempGoal, '📥 原始输入 · 目标（→ user-goal）', '用户目标 / 边界 / 验收 的**原始想法**先写这里；AGI 翻译/汇总后进 `user-goal`。'],
    [PROFILE.tempSupplement, '📥 原始输入 · 补充（→ user-supplement）', '补数 / 纠错 / 澄清 先写这里；AGI 去重编号后进 `user-supplement`（`UIN-91-NNN`）。'],
    [PROFILE.tempReview, '📥 原始输入 · 审核（→ user-review）', '看完产出的第一反应 / 打回理由 先写这里；AGI 翻译/归一后进 `user-review`，结论仍由用户确认。'],
    [PROFILE.tempPasteboard, '📥 原始输入 · 草稿板（→ 99 草稿板）', '长文 / 链接堆 / 会议记录 先写这里；AI 摘要后摘进 `99`。'],
    [PROFILE.userReview, '✅ user-review · 用户审核结果', '用户对 AI 产出的结论与要求（通过 / 打回 / 阻塞）。**AI 不代写结论**。'],
    [PROFILE.pasteboard, '📋 99 · 用户草稿板', '原样粘贴区；AI 不改字、不做结论。'],
  ]
  let made = 0
  for (const [file, title, note] of OUT) {
    const p = join(PROFILE.dir, file)
    if (existsSync(p)) continue
    const body = [
      `# ${title}`,
      '',
      `> 归属：\`${PROFILE.office}/${file}\`（\`user-lock.mjs --init\` 自动补建）`,
      `> ${note}`,
      '> ⚠️ 本次为**骨架**：内容由你补，AI 只读。',
      '',
      '---',
      '',
      '## 📥 待处理 / 条目',
      '',
      '（在这里开始写）',
      '',
    ].join('\n')
    writeFileSync(p, body, 'utf8')
    console.log(`  + 补建 ${file}`)
    made++
  }
  console.log(`[user-lock] 🧱 --init 完成：新建 ${made} 个，其余已存在`)
}

function seal() {
  const files = {}
  for (const t of targets()) {
    const f = fingerprint(t)
    if (!f.ok) {
      console.error(`[user-lock] ✗ 目标不存在或缺 §1.1：${t.key}`)
      process.exit(2)
    }
    files[t.key] = { label: t.label, sha: f.sha, bytes: f.bytes, lines: f.lines }
  }
  const payload = {
    at: nowText(),
    by: argOf('by') || '用户',
    why: argOf('why') || 'seal',
    files,
  }
  mkdirSync(dirname(STATE), { recursive: true })
  writeFileSync(STATE, JSON.stringify(payload, null, 1), 'utf8')
  console.log(`[user-lock] 🔒 已锁定 ${Object.keys(files).length} 项 → ${PROFILE.userLock}`)
  for (const [k, v] of Object.entries(files)) console.log(`  - ${v.label}｜${v.lines} 行 / ${v.bytes} 字节｜${v.sha.slice(0, 12)}`)
  console.log('> 之后每轮开工前跑 `--check`；内容变了会报 CHANGED，需用户确认是有意修改。')
}

function check() {
  const lock = readLock()
  if (!lock) {
    console.log('[user-lock] ⚠️ 尚未锁定（无 state 文件）→ 先跑 `--seal`')
    process.exit(2)
  }
  let bad = 0
  console.log(`[user-lock] 比对基准：${lock.at}（by ${lock.by}）`)
  for (const t of targets()) {
    const f = fingerprint(t)
    const old = lock.files[t.key]
    if (!f.ok) {
      console.log(`  ❌ MISSING ｜${t.label}`)
      bad++
      continue
    }
    if (!old) {
      console.log(`  ⚠️ NEW      ｜${t.label}（锁定后新增，未纳入基准）`)
      bad++
      continue
    }
    if (old.sha === f.sha) {
      console.log(`  ✅ OK       ｜${t.label}｜${f.lines} 行`)
    } else {
      console.log(`  ❌ CHANGED  ｜${t.label}｜${old.lines} → ${f.lines} 行｜${old.sha.slice(0, 12)} → ${f.sha.slice(0, 12)}`)
      bad++
    }
  }
  if (bad === 0) {
    console.log('[user-lock] ✅ 用户区一致（3/3）')
    process.exit(0)
  }
  console.log(`[user-lock] ⚠️ ${bad} 项与锁定基准不一致 → 先确认「用户有意修改」还是「被误改」`)
  process.exit(2)
}

function list() {
  console.log(`[user-lock] 锁定清单（包根：${PROFILE.root}）`)
  for (const t of targets()) {
    const f = fingerprint(t)
    const shown = PROFILE.rel(t.path).replace(/\\/g, '/') + (t.section ? '#1.1' : '')
    console.log(`  - ${t.label}｜${shown}｜${f.ok ? `${f.lines} 行 / ${f.bytes} 字节` : '缺失'}`)
  }
  console.log(`  - 状态文件：${PROFILE.userLock}（${existsSync(STATE) ? '存在' : '未生成'}）`)
}

if (has('seal')) seal()
else if (has('init')) init()
else if (has('files')) list()
else check()