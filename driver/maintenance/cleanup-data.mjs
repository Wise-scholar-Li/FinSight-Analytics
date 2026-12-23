#!/usr/bin/env node
/**
 * data/ 自动清理执行器（规则真源：data/CLEANUP-RULES.md）
 *
 * 用法：
 *   node driver/maintenance/cleanup-data.mjs            # 预览（默认 dry-run，不删除）
 *   node driver/maintenance/cleanup-data.mjs --apply    # 备份后执行清理
 *   node driver/maintenance/cleanup-data.mjs --json     # 输出机读摘要
 *
 * 安全边界：
 *   1. 只允许处理 data/ 下的候选路径，保护清单内的路径一律拒绝。
 *   2. --apply 先打包备份到系统临时目录（%TEMP%/opencode/），再执行删除/轮转。
 *   3. 默认 dry-run；未显式 --apply 不落盘。
 */
import {
  readdirSync, statSync, existsSync, readFileSync, writeFileSync,
  mkdirSync, copyFileSync, cpSync, rmSync, rmdirSync,
} from 'node:fs'
import { join, relative, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const DATA = join(ROOT, 'data')
const APPLY = process.argv.includes('--apply')
const JSON_OUT = process.argv.includes('--json')
const DAY = 86400000
const NOW = Date.now()
const CUTOFF_7D = NOW - 7 * DAY
const CUTOFF_30D = NOW - 30 * DAY

const rel = (p) => relative(ROOT, p).replace(/\\/g, '/')
const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }
const mtime = (p) => { try { return statSync(p).mtimeMs } catch { return 0 } }
function newestMtime(p) {
  if (!isDir(p)) return mtime(p)
  return walkFiles(p).reduce((m, f) => Math.max(m, mtime(f)), 0)
}
const pad = (n) => String(n).padStart(2, '0')
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const CUTOFF_7D_STR = fmtDate(new Date(CUTOFF_7D))
const CUTOFF_30D_STR = fmtDate(new Date(CUTOFF_30D))

function walkFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(p))
    else if (e.isFile()) out.push(p)
  }
  return out
}
function targetStats(p) {
  if (isFile(p)) return { files: 1, bytes: statSync(p).size }
  if (!isDir(p)) return { files: 0, bytes: 0 }
  let files = 0, bytes = 0
  for (const f of walkFiles(p)) { files++; bytes += statSync(f).size }
  return { files, bytes }
}

// 保护清单唯一机读真源：config/defaults/data-retention.json（与 data/CLEANUP-RULES.md 人类说明对应）
// 注：记忆体已统一收进 system/memory/store/（单一根），不在 data/ 下，本清理器只处理 data/。
const RETENTION_CONFIG = JSON.parse(readFileSync(join(ROOT, 'config', 'defaults', 'data-retention.json'), 'utf8'))
const PROTECTED_PREFIXES = Array.isArray(RETENTION_CONFIG.protected_prefixes) ? RETENTION_CONFIG.protected_prefixes : []
const PROTECTED_PATTERNS = (Array.isArray(RETENTION_CONFIG.protected_patterns) ? RETENTION_CONFIG.protected_patterns : []).map((p) => new RegExp(p))
const PROTECTED_EXACT = new Set(PROTECTED_PREFIXES)
function isProtected(p) {
  const r = rel(p)
  if (!r.startsWith('data/')) return true
  if (PROTECTED_PATTERNS.some((rx) => rx.test(r))) return true
  return [...PROTECTED_EXACT].some((x) => r === x || r.startsWith(x + '/') || (x.endsWith('-') && r.startsWith(x)))
}

const targets = new Map() // path -> { kind: 'dir'|'file'|'rotate', reason }
function add(path, kind, reason) {
  if (!existsSync(path)) return
  if (isProtected(path)) throw new Error(`拒绝加入受保护路径：${rel(path)}`)
  if (!targets.has(path)) targets.set(path, { kind, reason })
}
const addDir = (p, reason) => add(p, 'dir', reason)
const addFile = (p, reason) => add(p, 'file', reason)
const addRotate = (p, reason) => add(p, 'rotate', reason)

// 1) 缓存：可重建，直接清理
if (existsSync(join(DATA, 'cache'))) addDir(join(DATA, 'cache'), 'cache（可重建缓存）')

// 2) research/state：已完成 run 的中间态 / 超过 7 天的孤立 state
const STATE = join(DATA, 'research', 'state')
if (existsSync(STATE)) {
  for (const e of readdirSync(STATE, { withFileTypes: true })) {
    if (e.name === 'runs.jsonl') continue
    const p = join(STATE, e.name)
    const id = e.isDirectory() ? e.name : e.name.replace(/\.(plan|gate)\.json$/, '')
    const completed = /^[0-9a-f]{12}$/.test(id)
      && existsSync(join(DATA, 'research', id, 'report.md'))
      && existsSync(join(DATA, 'research', id, 'verdict.json'))
    if (completed) {
      add(p, e.isDirectory() ? 'dir' : 'file', '已完成 run 的 state 中间产物（正式 run 已保留）')
    } else if (newestMtime(p) < CUTOFF_7D) {
      add(p, e.isDirectory() ? 'dir' : 'file', '孤立 state（无对应正式 run，>7 天）')
    }
  }
}

// 3) reports：保留 latest-report.json 指向的日期 + 证据台账引用日期，其余日期快照清理
const REPORTS = join(DATA, 'reports')
if (existsSync(REPORTS)) {
  const protectedDates = new Set()
  const latestPath = join(REPORTS, 'latest-report.json')
  if (isFile(latestPath)) {
    try {
      const latest = JSON.parse(readFileSync(latestPath, 'utf8'))
      if (latest && latest.date) protectedDates.add(String(latest.date))
    } catch { /* 忽略损坏的指针，保守起见不额外保护 */ }
  }
  const evPath = join(DATA, 'evidence', '03-fin-evidence.md')
  if (isFile(evPath)) {
    const ev = readFileSync(evPath, 'utf8')
    for (const m of ev.matchAll(/reports\/(\d{4}-\d{2}-\d{2})/g)) protectedDates.add(m[1])
  }
  for (const e of readdirSync(REPORTS, { withFileTypes: true })) {
    if (!e.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(e.name)) continue
    if (!protectedDates.has(e.name)) {
      addDir(join(REPORTS, e.name), '历史报告快照（非 latest / 非证据引用）')
    }
  }
}

// 4) logs：轮转调用日志 + 清理过期调试/链日志与旧状态
const LOGS = join(DATA, 'logs')
if (existsSync(LOGS)) {
  // 4.1 market/calls.jsonl 保留最近 30 天
  const calls = join(LOGS, 'market', 'calls.jsonl')
  if (isFile(calls)) {
    const lines = readFileSync(calls, 'utf8').split(/\r?\n/).filter(Boolean)
    let kept = 0, dropped = 0
    for (const line of lines) {
      let ts = null
      try { ts = JSON.parse(line).ts || null } catch { /* 保留无法解析的行 */ }
      if (ts && !Number.isNaN(Date.parse(ts)) && Date.parse(ts) < CUTOFF_30D) dropped++
      else kept++
    }
    if (dropped > 0) addRotate(calls, `API 调用日志轮转（保留最近 30 天，丢弃 ${dropped} 行）`)
  }
  // 4.2 market 下的旧状态/同步快照（>30 天）
  const MARKET_LOGS = join(LOGS, 'market')
  if (isDir(MARKET_LOGS)) {
    for (const e of readdirSync(MARKET_LOGS, { withFileTypes: true })) {
      if (!e.isFile() || e.name === 'calls.jsonl') continue
      const p = join(MARKET_LOGS, e.name)
      if (mtime(p) < CUTOFF_30D) addFile(p, '旧市场同步/状态日志（>30 天）')
    }
  }
  // 4.3 顶层调试日志（>7 天）
  for (const e of readdirSync(LOGS, { withFileTypes: true })) {
    if (!e.isFile()) continue
    const p = join(LOGS, e.name)
    if (/^(chain-visual-.*\.log|chain-instruct-.*\.md)$/.test(e.name) && mtime(p) < CUTOFF_7D) {
      addFile(p, '链调试日志（>7 天）')
    }
    if (/^(daily-chain-|bridge-).*\.log$/.test(e.name) && mtime(p) < CUTOFF_30D) {
      addFile(p, '日链/桥接日志（>30 天）')
    }
  }
  // 4.4 历史测试/基线目录（>30 天且非 state/locks/market）
  for (const e of readdirSync(LOGS, { withFileTypes: true })) {
    if (!e.isDirectory() || ['state', 'locks', 'market'].includes(e.name)) continue
    const p = join(LOGS, e.name)
    const files = walkFiles(p)
    const newest = files.reduce((m, f) => Math.max(m, mtime(f)), 0)
    if (newest > 0 && newest < CUTOFF_30D) addDir(p, '历史日志/测试产物目录（>30 天）')
  }
  // 4.5 日级幂等状态（>30 天）
  const LOG_STATE = join(LOGS, 'state')
  if (isDir(LOG_STATE)) {
    for (const e of readdirSync(LOG_STATE, { withFileTypes: true })) {
      if (!e.isFile()) continue
      const m = e.name.match(/^(\d{4}-\d{2}-\d{2})\.json$/)
      if (m && m[1] < CUTOFF_30D_STR) addFile(join(LOG_STATE, e.name), '旧日链幂等状态（>30 天）')
    }
  }
}

// 5) research/replay：可重跑的 replay 输出
if (existsSync(join(DATA, 'research', 'replay'))) {
  addDir(join(DATA, 'research', 'replay'), 'replay 输出（可重跑生成）')
}

// 6) research/history/legacy：历史测试产物（保留 compare-* 研究对比）
if (existsSync(join(DATA, 'research', 'history', 'legacy'))) {
  addDir(join(DATA, 'research', 'history', 'legacy'), '历史测试产物 legacy（非运行输入）')
}

// ---------- 计划汇总 ----------
const items = []
let totalFiles = 0, totalBytes = 0
for (const [path, meta] of targets) {
  const st = meta.kind === 'rotate'
    ? { files: 1, bytes: statSync(path).size }
    : targetStats(path)
  totalFiles += st.files
  totalBytes += st.bytes
  items.push({ path: rel(path), kind: meta.kind, reason: meta.reason, files: st.files, bytes: st.bytes })
}
items.sort((a, b) => a.path.localeCompare(b.path))

if (JSON_OUT && !APPLY) {
  console.log(JSON.stringify({ apply: false, items, totalFiles, totalBytes, totalMB: +(totalBytes / 1048576).toFixed(2) }, null, 2))
  process.exit(0)
}
if (!APPLY) {
  console.log(`[cleanup-data] DRY-RUN：${items.length} 个候选，${totalFiles} 文件，${(totalBytes / 1048576).toFixed(2)} MB`)
  for (const it of items) console.log(`  - ${it.kind.padEnd(6)} ${it.path} (${it.files}f / ${(it.bytes / 1024).toFixed(1)}KB) — ${it.reason}`)
  console.log('[cleanup-data] 未执行删除；加 --apply 才会备份并清理')
  process.exit(0)
}

// ---------- 备份 ----------
function backup() {
  if (targets.size === 0) return null
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const base = join(tmpdir(), 'opencode')
  mkdirSync(base, { recursive: true })
  const stage = join(base, `data-cleanup-backup-${stamp}`)
  const zip = join(base, `data-cleanup-backup-${stamp}.zip`)
  rmSync(stage, { recursive: true, force: true })
  rmSync(zip, { force: true })
  mkdirSync(stage, { recursive: true })
  for (const path of targets.keys()) {
    const dest = join(stage, rel(path))
    mkdirSync(dirname(dest), { recursive: true })
    if (isDir(path)) cpSync(path, dest, { recursive: true })
    else copyFileSync(path, dest)
  }
  let out = zip
  if (process.platform === 'win32') {
    const cmd = `Compress-Archive -LiteralPath '${stage.replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal`
    const r = spawnSync('powershell', ['-NoProfile', '-Command', cmd], { stdio: 'pipe', encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`备份压缩失败：${r.stderr || r.stdout}`)
    rmSync(stage, { recursive: true, force: true })
  } else {
    out = stage
  }
  return out
}

const backupPath = backup()

// ---------- 执行 ----------
let removedFiles = 0, removedBytes = 0, rotatedLines = 0
const byReason = new Map()
for (const [path, meta] of targets) {
  if (meta.kind === 'rotate') {
    const before = readFileSync(path, 'utf8')
    const lines = before.split(/\r?\n/).filter(Boolean)
    const kept = lines.filter((line) => {
      let ts = null
      try { ts = JSON.parse(line).ts || null } catch { return true }
      if (!ts || Number.isNaN(Date.parse(ts))) return true
      return Date.parse(ts) >= CUTOFF_30D
    })
    const after = kept.join('\n') + (kept.length ? '\n' : '')
    writeFileSync(path, after, 'utf8')
    const dropped = lines.length - kept.length
    const bytes = Buffer.byteLength(before) - Buffer.byteLength(after)
    rotatedLines += dropped
    removedBytes += bytes
    const cur = byReason.get(meta.reason) || { files: 0, lines: 0, bytes: 0 }
    cur.lines += dropped; cur.bytes += bytes; byReason.set(meta.reason, cur)
    continue
  }
  const st = targetStats(path)
  rmSync(path, { recursive: true, force: true })
  removedFiles += st.files
  removedBytes += st.bytes
  const cur = byReason.get(meta.reason) || { files: 0, lines: 0, bytes: 0 }
  cur.files += st.files; cur.bytes += st.bytes; byReason.set(meta.reason, cur)
}

// 清理空目录（仅限低风险运行态目录）
function pruneEmptyChildren(dir) {
  if (!isDir(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const p = join(dir, e.name)
    pruneEmptyChildren(p)
    try { if (readdirSync(p).length === 0) rmdirSync(p) } catch { /* 忽略 */ }
  }
}
pruneEmptyChildren(join(DATA, 'logs'))
pruneEmptyChildren(join(DATA, 'research', 'state'))
pruneEmptyChildren(join(DATA, 'research', 'history'))
try { if (isDir(join(DATA, 'cache')) && readdirSync(join(DATA, 'cache')).length === 0) rmdirSync(join(DATA, 'cache')) } catch { /* 忽略 */ }

const summary = {
  apply: true, backup: backupPath, targets: items.length,
  removedFiles, rotatedLines, removedMB: +(removedBytes / 1048576).toFixed(2),
  byReason: Object.fromEntries([...byReason].map(([k, v]) => [k, {
    files: v.files || 0, lines: v.lines || 0, KB: +(v.bytes / 1024).toFixed(1),
  }])),
}
console.log(JSON.stringify(summary, null, 2))
