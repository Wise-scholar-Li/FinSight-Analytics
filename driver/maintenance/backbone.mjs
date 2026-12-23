#!/usr/bin/env node
/**
 * @file backbone.mjs
 * @brief FinSight 系统骨干一致性：路径契约 / 研究归档 / 报告清单 / 分层记忆 / 财经数据保留 / 清理保护 / 继承校验
 * @details
 *   一次性检查或修复骨干链条，避免各子系统各自维护状态：
 *   1) 归档修复：扫描 data/research/<runId>/verdict.json，补登记缺失 run；为历史归档行回填真实 report_files
 *   2) 记忆同步：memory-db.mjs sync（刷新分层规则/需求/桥接/财经保留快照）
 *   3) 完整性基线：baseline 生成财经核心数据 SHA256 基线（store/data-integrity.json）；check 校验内容未漂移
 *   4) 只读校验：路径契约、归档完整性、报告 manifest、分层记忆审计、清理器保护、数据完整性、继承一致性
 *   5) 深度分级：check 默认深度（完整 SHA256）；--fast 只比对文件数/字节数（供 /health 高频巡检）
 *   用法：
 *     node driver/maintenance/backbone.mjs check [--fast] [--json]
 *     node driver/maintenance/backbone.mjs sync [--dry] [--quick] [--json]
 *     node driver/maintenance/backbone.mjs baseline [--json]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DATA_ROOT, KNOWLEDGE_ROOT, MEMORY_ROOT, MEMORY_STORE_ROOT,
  PROJECT_ROOT, REPORT_ROOT, RESEARCH_ARCHIVE_ROOT, RESEARCH_ROOT,
} from '../core/paths/index.mjs'
import { registerRun } from '../archive/archive.mjs'

const ROOT = PROJECT_ROOT
const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_FILE = join(RESEARCH_ARCHIVE_ROOT, 'index.jsonl')
const RETENTION_CONFIG_FILE = join(ROOT, 'config', 'defaults', 'data-retention.json')
const INTEGRITY_FILE = join(MEMORY_STORE_ROOT, 'data-integrity.json')
const REPORT_ORDER = ['report.md', 'verdict.json', 'plan.json', 'gate.json', 'factcheck.json', 'data-quality.json']
const RETENTION_CONFIG = (() => { try { return JSON.parse(readFileSync(RETENTION_CONFIG_FILE, 'utf8')) } catch { return null } })()
const rel = (p) => p.replace(/\\/g, '/').replace(ROOT.replace(/\\/g, '/') + '/', '')

const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'check'
const DRY = argv.includes('--dry')
const JSON_OUT = argv.includes('--json')
const QUICK = argv.includes('--quick')
const FAST = argv.includes('--fast')

function cli(script, args = [], timeout = 120000) {
  const r = spawnSync(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, encoding: 'utf8', timeout })
  return { code: r.status == null ? -1 : r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error ? String(r.error.message || r.error) : '' }
}

function parseJsonOutput(text) {
  const s = String(text || '').trim()
  if (!s) return null
  try { return JSON.parse(s) } catch { /* 尝试截取最后一个 JSON 块 */ }
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)) } catch { /* ignore */ } }
  return null
}

function scanReportFiles(runId) {
  const dir = join(RESEARCH_ROOT, runId)
  const out = []
  for (const name of REPORT_ORDER) {
    const abs = join(dir, name)
    if (!existsSync(abs)) continue
    try { out.push({ name, bytes: statSync(abs).size }) } catch { out.push({ name, bytes: 0 }) }
  }
  return out
}

function readIndexLines() {
  if (!existsSync(INDEX_FILE)) return []
  return readFileSync(INDEX_FILE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
}

function parseRows(lines) {
  return lines.map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}

function listRunDirs() {
  if (!existsSync(RESEARCH_ROOT)) return []
  return readdirSync(RESEARCH_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^[0-9a-f]{12}$/.test(d.name))
    .map((d) => d.name)
}

function reconcileArchive({ dry = false } = {}) {
  const beforeLines = readIndexLines()
  const beforeRows = parseRows(beforeLines)
  const known = new Set(beforeRows.map((r) => r.run_id).filter(Boolean))
  const runDirs = listRunDirs()
  const runWithVerdict = runDirs.filter((id) => existsSync(join(RESEARCH_ROOT, id, 'verdict.json')))
  const missingRuns = runWithVerdict.filter((id) => !known.has(id))
  const registered = []
  if (!dry) {
    for (const id of missingRuns) {
      try {
        const r = registerRun(id)
        if (r && r.ok) registered.push(id)
      } catch { /* check 阶段会报告仍未登记 */ }
    }
  }

  // 重新读取（registerRun 可能已追加缺失 run）
  const lines = readIndexLines()
  let updatedRows = 0
  const outLines = lines.map((line) => {
    let row
    try { row = JSON.parse(line) } catch { return line }
    const runId = String(row.run_id || '')
    if (!runId || !existsSync(join(RESEARCH_ROOT, runId))) return line
    const files = scanReportFiles(runId)
    if (!files.length) return line
    const same = Array.isArray(row.report_files) && row.report_files.length === files.length
      && row.report_files.every((f, i) => f && f.name === files[i].name && Number(f.bytes) === files[i].bytes)
    if (same) return line
    if (dry) { updatedRows += 1; return line }
    row.report_files = files
    updatedRows += 1
    return JSON.stringify(row)
  })

  let backup = null
  if (!dry && updatedRows > 0) {
    try {
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
      const dir = join(tmpdir(), 'opencode')
      mkdirSync(dir, { recursive: true })
      backup = join(dir, `archive-index-backup-${stamp}.jsonl`)
      copyFileSync(INDEX_FILE, backup)
    } catch { backup = null }
    const body = outLines.join('\n') + (outLines.length ? '\n' : '')
    const tmp = `${INDEX_FILE}.tmp-${process.pid}`
    writeFileSync(tmp, body, 'utf8')
    try { renameSync(tmp, INDEX_FILE) } catch { writeFileSync(INDEX_FILE, body, 'utf8') }
  }
  return {
    dry,
    scannedRuns: runDirs.length,
    missingRuns,
    registered,
    updatedRows,
    backup,
    totalRows: outLines.length,
  }
}

function walkFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(p))
    else if (e.isFile()) out.push(p)
  }
  return out
}

function integrityAssets() {
  if (RETENTION_CONFIG && Array.isArray(RETENTION_CONFIG.integrity_assets) && RETENTION_CONFIG.integrity_assets.length) return RETENTION_CONFIG.integrity_assets
  return ['data/financial', 'data/market']
}

/** 轻量扫描：只统计文件数与字节数（不读文件内容，供 --fast 模式） */
function scanAssetTree(assetRel) {
  const abs = join(ROOT, assetRel)
  if (!existsSync(abs)) return { exists: false, files: 0, bytes: 0 }
  const list = walkFiles(abs)
  let bytes = 0
  for (const file of list) {
    try { bytes += statSync(file).size } catch { /* ignore */ }
  }
  return { exists: true, files: list.length, bytes }
}

function buildAssetTree(assetRel) {
  const abs = join(ROOT, assetRel)
  if (!existsSync(abs)) return { exists: false, files: 0, bytes: 0, tree_sha256: null }
  const list = walkFiles(abs).sort((a, b) => a.localeCompare(b))
  const h = createHash('sha256')
  let bytes = 0
  for (const file of list) {
    const b = readFileSync(file)
    const sha = createHash('sha256').update(b).digest('hex')
    bytes += b.length
    h.update(`${rel(file)}:${b.length}:${sha}\n`)
  }
  return { exists: true, files: list.length, bytes, tree_sha256: h.digest('hex') }
}

/** 财经核心数据完整性基线（config/defaults/data-retention.json integrity_assets；默认 data/financial + data/market） */
function buildIntegrityBaseline() {
  const assets = {}
  let totalFiles = 0
  let totalBytes = 0
  for (const rel of integrityAssets()) {
    const tree = buildAssetTree(rel)
    assets[rel] = tree
    totalFiles += tree.files
    totalBytes += tree.bytes
  }
  const manifest = {
    version: 1,
    scope: 'financial-core-integrity',
    algorithm: 'sha256',
    note: '财经核心数据 SHA256 基线；数据合法更新后需手动重新运行 backbone.mjs baseline',
    built_at: new Date().toISOString(),
    assets,
    total_files: totalFiles,
    total_bytes: totalBytes,
  }
  mkdirSync(MEMORY_STORE_ROOT, { recursive: true })
  writeFileSync(INTEGRITY_FILE, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

/** 完整性校验：fast=true 仅比对文件数/字节数；默认深度比对 SHA256 */
function verifyIntegrity({ fast = false } = {}) {
  if (!existsSync(INTEGRITY_FILE)) return { ok: false, detail: 'integrity baseline missing；运行 node driver/maintenance/backbone.mjs baseline' }
  let saved = null
  try { saved = JSON.parse(readFileSync(INTEGRITY_FILE, 'utf8')) } catch (e) { return { ok: false, detail: 'integrity baseline parse error: ' + e.message } }
  const problems = []
  const expected = integrityAssets()
  const savedAssets = saved && saved.assets && typeof saved.assets === 'object' ? saved.assets : {}
  for (const rel of expected) {
    const old = savedAssets[rel]
    if (!old) { problems.push(`${rel}: baseline missing`); continue }
    const cur = fast ? scanAssetTree(rel) : buildAssetTree(rel)
    if (!cur.exists) { problems.push(`${rel}: missing`); continue }
    const changed = cur.files !== old.files || cur.bytes !== old.bytes || (!fast && cur.tree_sha256 !== old.tree_sha256)
    if (changed) {
      problems.push(`${rel}: changed (files ${old.files}->${cur.files}, bytes ${old.bytes}->${cur.bytes})`)
    }
  }
  for (const k of Object.keys(savedAssets)) if (!expected.includes(k)) problems.push(`extra baseline asset: ${k}`)
  const mode = fast ? 'fast(stat-only, sha256-skipped)' : 'deep(sha256)'
  return {
    ok: problems.length === 0,
    detail: problems.length ? `${mode} ` + problems.slice(0, 3).join('; ') : `${mode} assets=${expected.length} files=${saved.total_files} bytes=${saved.total_bytes}`,
  }
}

function isProtectedCleanupPath(p) {
  const s = String(p || '').replace(/\\/g, '/')
  if (!s.startsWith('data/')) return true
  if (!RETENTION_CONFIG) return false
  const patterns = (Array.isArray(RETENTION_CONFIG.protected_patterns) ? RETENTION_CONFIG.protected_patterns : []).map((x) => new RegExp(x))
  if (patterns.some((rx) => rx.test(s))) return true
  const prefixes = Array.isArray(RETENTION_CONFIG.protected_prefixes) ? RETENTION_CONFIG.protected_prefixes : []
  return prefixes.some((x) => s === x || s.startsWith(x + '/') || (x.endsWith('-') && s.startsWith(x)))
}

function runChecks({ fast = false } = {}) {
  const checks = []
  const add = (id, ok, detail) => checks.push({ id, ok: !!ok, detail: String(detail || '') })

  // 1. 路径契约：记忆体单一根指向 system/memory，不再指向已废弃 data/memory / data/knowledge
  const expectedMem = join(ROOT, 'system', 'memory')
  const expectedKnow = join(expectedMem, 'store', 'knowledge')
  const pathOk = MEMORY_ROOT === expectedMem && MEMORY_STORE_ROOT === join(expectedMem, 'store') && KNOWLEDGE_ROOT === expectedKnow
    && !existsSync(join(DATA_ROOT, 'memory')) && !existsSync(join(DATA_ROOT, 'knowledge'))
  const pyPaths = existsSync(join(ROOT, 'driver/core/paths/__init__.py')) ? readFileSync(join(ROOT, 'driver/core/paths/__init__.py'), 'utf8') : ''
  const pyOk = /MEMORY_ROOT\s*=\s*SYSTEM_ROOT\s*\/\s*"memory"/.test(pyPaths) && !/MEMORY_ROOT\s*=\s*DATA_ROOT/.test(pyPaths)
  add('path-contract', pathOk && pyOk, `node=${pathOk ? 'ok' : 'bad'} python=${pyOk ? 'ok' : 'bad'} memory=${rel(MEMORY_ROOT)} knowledge=${rel(KNOWLEDGE_ROOT)}`)

  // 2. 归档完整性：索引/目录/报告/文件清单一致
  const lines = readIndexLines()
  const rows = parseRows(lines)
  const ids = rows.map((r) => String(r.run_id || '')).filter(Boolean)
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i)
  const known = new Set(ids)
  const runDirs = listRunDirs()
  const runWithVerdict = runDirs.filter((id) => existsSync(join(RESEARCH_ROOT, id, 'verdict.json')))
  const missingRuns = runWithVerdict.filter((id) => !known.has(id))
  const missingReport = rows.filter((r) => r.report_path && !existsSync(join(ROOT, String(r.report_path).replace(/\\/g, '/'))))
  const missingVerdict = rows.filter((r) => r.verdict_path && !existsSync(join(ROOT, String(r.verdict_path).replace(/\\/g, '/'))))
  const noFiles = rows.filter((r) => !Array.isArray(r.report_files) || !r.report_files.length)
  const staleFiles = rows.filter((r) => {
    if (!Array.isArray(r.report_files) || !r.report_files.length) return false
    const runId = String(r.run_id || '')
    if (!existsSync(join(RESEARCH_ROOT, runId))) return true
    const actual = scanReportFiles(runId)
    return actual.length !== r.report_files.length || actual.some((f, i) => !r.report_files[i] || r.report_files[i].name !== f.name || Number(r.report_files[i].bytes) !== f.bytes)
  })
  const orphanRows = rows.filter((r) => r.run_id && /^[0-9a-f]{12}$/.test(String(r.run_id)) && !existsSync(join(RESEARCH_ROOT, String(r.run_id))))
  const archiveOk = !dup.length && !missingRuns.length && !missingReport.length && !missingVerdict.length && !noFiles.length && !staleFiles.length && !orphanRows.length
  add('archive', archiveOk, `rows=${rows.length} dup=${dup.length} missingRuns=${missingRuns.length} missingReport=${missingReport.length} missingVerdict=${missingVerdict.length} noReportFiles=${noFiles.length} staleReportFiles=${staleFiles.length} orphanRows=${orphanRows.length}${missingRuns.length ? ' ids=' + missingRuns.slice(0, 5).join(',') : ''}`)

  // 3. 报告清单：fs_report 7 件 manifest + 最新研究 run 报告
  const latestPath = join(REPORT_ROOT, 'latest-report.json')
  let manifestOk = false
  let manifestDetail = 'latest-report.json missing'
  if (existsSync(latestPath)) {
    try {
      const m = JSON.parse(readFileSync(latestPath, 'utf8'))
      const seven = Array.isArray(m.seven) ? m.seven : []
      const miss = seven.filter((n) => !existsSync(join(REPORT_ROOT, String(m.date || ''), n)))
      manifestOk = !!m.ok && seven.length === 7 && !miss.length && seven.every((n) => Array.isArray(m.files) && m.files.some((f) => f.name === n && f.exists))
      manifestDetail = `date=${m.date || '?'} seven=${seven.length} missing=${miss.length} ok=${!!m.ok}`
    } catch (e) { manifestDetail = 'parse-error: ' + e.message }
  }
  const latestResearch = rows.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0]
  const researchOk = !!(latestResearch && latestResearch.report_path && existsSync(join(ROOT, String(latestResearch.report_path).replace(/\\/g, '/'))) && Array.isArray(latestResearch.report_files) && latestResearch.report_files.some((f) => f.name === 'report.md'))
  add('report-manifest', manifestOk && researchOk, `${manifestDetail}; latestRun=${latestResearch ? latestResearch.run_id : '?'} researchFiles=${latestResearch && Array.isArray(latestResearch.report_files) ? latestResearch.report_files.length : 0}`)

  // 4. 分层记忆数据库审计（含财经数据保留检查）
  const memAudit = cli('system/memory/scripts/memory-db.mjs', ['audit', '--json'])
  const memJson = parseJsonOutput(memAudit.stdout)
  add('memory-db', memAudit.code === 0 && !!memJson && memJson.ok === true, `exit=${memAudit.code} lines=${memJson && Array.isArray(memJson.lines) ? memJson.lines.length : 0}${memAudit.code !== 0 ? ' ' + (memAudit.stderr || '').slice(0, 120) : ''}`)

  // 4b. 保留策略唯一机读真源：config/defaults/data-retention.json 被清理器/记忆审计共用
  const cleanupCodeText = existsSync(join(ROOT, 'driver/maintenance/cleanup-data.mjs')) ? readFileSync(join(ROOT, 'driver/maintenance/cleanup-data.mjs'), 'utf8') : ''
  const prefixes = RETENTION_CONFIG && Array.isArray(RETENTION_CONFIG.protected_prefixes) ? RETENTION_CONFIG.protected_prefixes : []
  const retentionOk = !!RETENTION_CONFIG
    && ['data/market', 'data/financial', 'data/evidence'].every((p) => prefixes.includes(p))
    && cleanupCodeText.includes('data-retention.json')
    && cleanupCodeText.includes('protected_patterns')
  add('retention-policy', retentionOk, `config=${RETENTION_CONFIG ? 'ok' : 'missing'} prefixes=${prefixes.length} cleanupUsesConfig=${cleanupCodeText.includes('data-retention.json')}`)

  // 5. 清理器保护：默认 dry-run，候选不得命中受保护路径
  const clean = cli('driver/maintenance/cleanup-data.mjs', ['--json'])
  const cleanJson = parseJsonOutput(clean.stdout)
  const badItems = cleanJson && Array.isArray(cleanJson.items) ? cleanJson.items.filter((it) => isProtectedCleanupPath(it.path)) : []
  add('cleanup-guard', clean.code === 0 && !!cleanJson && cleanJson.apply === false && badItems.length === 0, `exit=${clean.code} apply=${cleanJson ? cleanJson.apply : '?'} candidates=${cleanJson && cleanJson.items ? cleanJson.items.length : 0} protectedHits=${badItems.length}`)

  // 5b. 财经核心数据完整性（SHA256 基线；fast 模式只核对文件数/字节数，供高频巡检）
  const integrity = verifyIntegrity({ fast })
  add('data-integrity', integrity.ok, integrity.detail)

  // 6. 旧三索引 + 继承一致性
  const oldAudit = cli('system/memory/scripts/memory-audit.mjs', [])
  add('memory-index-audit', oldAudit.code === 0, `exit=${oldAudit.code}${oldAudit.code !== 0 ? ' ' + (oldAudit.stdout || oldAudit.stderr).slice(-160) : ''}`)
  const inh = cli('system/memory/scripts/check-inheritance.mjs', ['--json'])
  const inhJson = parseJsonOutput(inh.stdout)
  const inhOk = inh.code === 0 && inhJson && inhJson.summary && inhJson.summary.missing === 0 && inhJson.summary.drift === 0
  add('inheritance', !!inhOk, `exit=${inh.code}${inhJson && inhJson.summary ? ' checked=' + inhJson.summary.checked + ' missing=' + inhJson.summary.missing + ' drift=' + inhJson.summary.drift : ''}`)

  return { ok: checks.every((c) => c.ok), checks }
}

function printCheck(result) {
  for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.id} ｜ ${c.detail}`)
  console.log(`\n[backbone] ${result.ok ? 'PASS' : 'FAIL'}`)
}

function main() {
  if (cmd === 'baseline') {
    try {
      const m = buildIntegrityBaseline()
      if (JSON_OUT) console.log(JSON.stringify(m, null, 2))
      else console.log(`[backbone baseline] PASS assets=${Object.keys(m.assets).length} files=${m.total_files} bytes=${m.total_bytes} algorithm=sha256`)
      process.exit(0)
    } catch (e) {
      console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }))
      process.exit(2)
    }
  }
  if (cmd === 'sync') {
    const rec = reconcileArchive({ dry: DRY })
    let mem = null
    let baseline = null
    if (!DRY) {
      const r = cli('system/memory/scripts/memory-db.mjs', ['sync'])
      mem = { exit: r.code, summary: parseJsonOutput(r.stdout), error: r.code !== 0 ? (r.stderr || r.stdout).slice(-300) : '' }
      // 合法修复/研究完成后刷新完整性基线（含 archive / evidence 变更），再跑 check
      baseline = buildIntegrityBaseline()
    }
    if (QUICK) {
      const ok = DRY ? true : !!(mem && mem.exit === 0 && mem.summary && mem.summary.ok === true && baseline)
      const result = { ok, dry: DRY, quick: true, reconcile: rec, memorySync: mem, integrityBaseline: baseline ? { files: baseline.total_files, bytes: baseline.total_bytes, built_at: baseline.built_at } : null }
      if (JSON_OUT) console.log(JSON.stringify(result, null, 2))
      else console.log(`[backbone sync --quick] ${ok ? 'PASS' : 'FAIL'} archiveUpdated=${rec.updatedRows} memory=${mem && mem.summary ? 'ok' : 'fail'} baseline=${baseline ? 'ok' : 'fail'}`)
      process.exit(ok ? 0 : 1)
    }
    const check = runChecks()
    const result = {
      ok: DRY ? true : (check.ok && mem && mem.exit === 0 && mem.summary && mem.summary.ok === true && !!baseline),
      dry: DRY,
      reconcile: rec,
      memorySync: mem,
      integrityBaseline: baseline ? { files: baseline.total_files, bytes: baseline.total_bytes, built_at: baseline.built_at } : null,
      check,
    }
    if (JSON_OUT) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(`[backbone sync] dry=${DRY}`)
      console.log(`- archive: runs=${rec.scannedRuns} missing=${rec.missingRuns.length} registered=${rec.registered.length} updatedRows=${rec.updatedRows} backup=${rec.backup || '(none)'}`)
      if (mem) console.log(`- memory: exit=${mem.exit} ok=${mem.summary ? mem.summary.ok : '?'} counts=${mem.summary ? JSON.stringify(mem.summary.counts) : '?'}`)
      console.log('- checks:')
      for (const c of check.checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.id} ｜ ${c.detail}`)
      console.log(`\n[backbone sync] ${result.ok ? 'PASS' : 'FAIL'}`)
    }
    process.exit(result.ok ? 0 : 1)
  }
  if (cmd === 'check') {
    const result = runChecks({ fast: FAST })
    result.mode = FAST ? 'fast' : 'deep'
    if (JSON_OUT) console.log(JSON.stringify(result, null, 2))
    else printCheck(result)
    process.exit(result.ok ? 0 : 1)
  }
  console.error('用法：node driver/maintenance/backbone.mjs <check|sync|baseline> [--fast] [--quick] [--dry] [--json]')
  process.exit(2)
}

main()
