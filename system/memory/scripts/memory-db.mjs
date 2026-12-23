#!/usr/bin/env node
/**
 * @file memory-db.mjs
 * @brief FinSight 分层记忆体数据库：用户规则 / 功能需求 / 规则-需求桥接表 / 财经数据保留
 * @details
 *   单一根：system/memory/（DB 落 store/memory.db；种子定义在 seed/memory-seed.json）
 *   表：
 *     user_rules                 用户规则索引（权威原文仍在 source_path）
 *     feature_requirements       功能需求数据库
 *     rule_requirement_bridge    规则 ↔ 需求桥接数据表
 *     financial_data_assets      财经数据资产与保留策略登记
 *     financial_retention_checks 每次 sync 的保留校验快照
 *   用法：
 *     node system/memory/scripts/memory-db.mjs sync            # 物化种子并扫描资产
 *     node system/memory/scripts/memory-db.mjs audit           # 只读校验分层完整性
 *     node system/memory/scripts/memory-db.mjs query "关键词"  # 跨层检索
 *     node system/memory/scripts/memory-db.mjs summary         # 查看分层摘要
 * @exitcode 0 成功 / 1 审计失败 / 2 参数或读取错误
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY } from './lib/profile.mjs'

const ROOT = MEMORY.root
const DB_FILE = MEMORY.db || join(MEMORY.store, 'memory.db')
const SEED_FILE = MEMORY.seed || join(ROOT, 'system/memory/seed/memory-seed.json')
const SUMMARY_FILE = MEMORY.summary || join(MEMORY.store, 'memory-summary.json')

// Node 24 的 node:sqlite 仍会打印实验性警告；仅屏蔽该条，不影响其他警告。
const originalEmitWarning = process.emitWarning
process.emitWarning = function (warning, ...args) {
  if (String(warning).includes('SQLite is an experimental feature')) return
  return originalEmitWarning.call(process, warning, ...args)
}
const { DatabaseSync } = await import('node:sqlite')
process.emitWarning = originalEmitWarning

const nowIso = () => new Date().toISOString()
const relOf = (p) => String(p || '').replace(/\\/g, '/')

function sha256File(abs) {
  try { return createHash('sha256').update(readFileSync(abs)).digest('hex') } catch { return null }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}

function statTree(abs) {
  if (!existsSync(abs)) return { exists: false, files: 0, bytes: 0, newest: null }
  let files = 0
  let bytes = 0
  let newest = 0
  const walk = (p) => {
    const st = statSync(p)
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) walk(join(p, name))
      return
    }
    if (st.isFile()) {
      files += 1
      bytes += st.size
      if (st.mtimeMs > newest) newest = st.mtimeMs
    }
  }
  walk(abs)
  return { exists: true, files, bytes, newest: newest ? new Date(newest).toISOString() : null }
}

function openDb() {
  mkdirSync(dirname(DB_FILE), { recursive: true })
  const db = new DatabaseSync(DB_FILE)
  db.exec('PRAGMA foreign_keys = ON')
  initSchema(db)
  return db
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_rules (
      rule_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      rule_text TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_anchor TEXT,
      authority TEXT NOT NULL,
      status TEXT NOT NULL,
      source_hash TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feature_requirements (
      req_id TEXT PRIMARY KEY,
      feature_key TEXT NOT NULL,
      title TEXT NOT NULL,
      requirement TEXT NOT NULL,
      acceptance TEXT,
      priority TEXT,
      status TEXT NOT NULL,
      owner_area TEXT,
      source_path TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rule_requirement_bridge (
      link_id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      evidence TEXT,
      note TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (rule_id) REFERENCES user_rules(rule_id),
      FOREIGN KEY (req_id) REFERENCES feature_requirements(req_id)
    );
    CREATE TABLE IF NOT EXISTS requirement_data_bridge (
      link_id TEXT PRIMARY KEY,
      req_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      evidence TEXT,
      note TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (req_id) REFERENCES feature_requirements(req_id),
      FOREIGN KEY (asset_id) REFERENCES financial_data_assets(asset_id)
    );
    CREATE TABLE IF NOT EXISTS financial_data_assets (
      asset_id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      retention_class TEXT NOT NULL,
      delete_policy TEXT NOT NULL,
      policy_source TEXT,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS financial_retention_checks (
      check_id INTEGER PRIMARY KEY AUTOINCREMENT,
      checked_at TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      path TEXT NOT NULL,
      exists_flag INTEGER NOT NULL,
      files INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      newest_mtime TEXT,
      status TEXT NOT NULL,
      detail TEXT,
      FOREIGN KEY (asset_id) REFERENCES financial_data_assets(asset_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_rule ON rule_requirement_bridge(rule_id);
    CREATE INDEX IF NOT EXISTS idx_bridge_req ON rule_requirement_bridge(req_id);
    CREATE INDEX IF NOT EXISTS idx_req_data_req ON requirement_data_bridge(req_id);
    CREATE INDEX IF NOT EXISTS idx_req_data_asset ON requirement_data_bridge(asset_id);
    CREATE INDEX IF NOT EXISTS idx_retention_asset ON financial_retention_checks(asset_id);
  `)
}

function sync() {
  const seed = readJson(SEED_FILE)
  if (!seed || typeof seed !== 'object') throw new Error(`种子读取失败：${SEED_FILE}`)
  const retentionCfg = readJson(join(ROOT, 'config/defaults/data-retention.json')) || {}
  const retentionPolicies = retentionCfg.retention_policies || {}
  const db = openDb()
  const ts = nowIso()
  const seedVersion = String(seed.version ?? 1)
  const run = db.prepare.bind(db)
  const exec = db.exec.bind(db)

  exec('BEGIN')
  try {
    exec('DELETE FROM financial_retention_checks')
    exec('DELETE FROM requirement_data_bridge')
    exec('DELETE FROM rule_requirement_bridge')
    exec('DELETE FROM feature_requirements')
    exec('DELETE FROM user_rules')
    exec('DELETE FROM financial_data_assets')

    const insRule = db.prepare(`INSERT INTO user_rules
      (rule_id,title,rule_text,rule_type,source_path,source_anchor,authority,status,source_hash,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    for (const r of seed.user_rules || []) {
      const src = relOf(r.source_path)
      const abs = join(ROOT, src)
      insRule.run(r.rule_id, r.title, r.rule_text, r.rule_type, src, r.source_anchor || '', r.authority || 'user', r.status || 'active', sha256File(abs), ts)
    }

    const insReq = db.prepare(`INSERT INTO feature_requirements
      (req_id,feature_key,title,requirement,acceptance,priority,status,owner_area,source_path,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    for (const r of seed.feature_requirements || []) {
      insReq.run(r.req_id, r.feature_key, r.title, r.requirement, r.acceptance || '', r.priority || 'P1', r.status || 'active', r.owner_area || '', relOf(r.source_path || ''), ts)
    }

    const insBridge = db.prepare(`INSERT INTO rule_requirement_bridge
      (link_id,rule_id,req_id,relation,evidence,note,updated_at)
      VALUES (?,?,?,?,?,?,?)`)
    for (const b of seed.rule_requirement_bridge || []) {
      insBridge.run(b.link_id, b.rule_id, b.req_id, b.relation || 'governs', b.evidence || '', b.note || '', ts)
    }

    const insAsset = db.prepare(`INSERT INTO financial_data_assets
      (asset_id,path,category,retention_class,delete_policy,policy_source,status,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`)
    const insCheck = db.prepare(`INSERT INTO financial_retention_checks
      (checked_at,asset_id,path,exists_flag,files,bytes,newest_mtime,status,detail)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    const checks = []
    for (const a of seed.financial_data_assets || []) {
      const rel = relOf(a.path)
      const stats = statTree(join(ROOT, rel))
      const status = !stats.exists ? 'MISSING' : stats.files === 0 ? 'EMPTY' : 'OK'
      const policy = retentionPolicies[a.retention_class] || {}
      insAsset.run(a.asset_id, rel, a.category, a.retention_class, policy.delete_policy || a.delete_policy || a.retention_class, policy.policy_source || a.policy_source || '', status, ts)
      insCheck.run(ts, a.asset_id, rel, stats.exists ? 1 : 0, stats.files, stats.bytes, stats.newest || '', status, a.retention_class === 'permanent' ? 'protected-permanent' : a.retention_class)
      checks.push({ asset_id: a.asset_id, path: rel, retention_class: a.retention_class, status, files: stats.files, bytes: stats.bytes, newest_mtime: stats.newest })
    }

    const insReqData = db.prepare(`INSERT INTO requirement_data_bridge
      (link_id,req_id,asset_id,relation,evidence,note,updated_at)
      VALUES (?,?,?,?,?,?,?)`)
    for (const b of seed.requirement_data_bridge || []) {
      insReqData.run(b.link_id, b.req_id, b.asset_id, b.relation || 'reads', b.evidence || '', b.note || '', ts)
    }

    const setMeta = db.prepare(`INSERT INTO memory_meta (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    setMeta.run('schema_version', '1')
    setMeta.run('seed_version', seedVersion)
    setMeta.run('synced_at', ts)
    exec('COMMIT')

    const counts = {
      user_rules: Number(db.prepare('SELECT COUNT(*) AS n FROM user_rules').get().n),
      feature_requirements: Number(db.prepare('SELECT COUNT(*) AS n FROM feature_requirements').get().n),
      rule_requirement_bridge: Number(db.prepare('SELECT COUNT(*) AS n FROM rule_requirement_bridge').get().n),
      requirement_data_bridge: Number(db.prepare('SELECT COUNT(*) AS n FROM requirement_data_bridge').get().n),
      financial_data_assets: Number(db.prepare('SELECT COUNT(*) AS n FROM financial_data_assets').get().n),
      financial_retention_checks: Number(db.prepare('SELECT COUNT(*) AS n FROM financial_retention_checks').get().n),
    }
    const summary = {
      ok: checks.every((c) => c.status === 'OK'),
      synced_at: ts,
      db: relOf(DB_FILE.replace(ROOT, '').replace(/^[/\\]/, '')),
      seed: relOf(SEED_FILE.replace(ROOT, '').replace(/^[/\\]/, '')),
      counts,
      finance: { checks },
    }
    mkdirSync(dirname(SUMMARY_FILE), { recursive: true })
    writeFileSync(SUMMARY_FILE, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    db.close()
    return summary
  } catch (e) {
    try { exec('ROLLBACK') } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
    throw e
  }
}

function auditMemoryDb() {
  const lines = []
  let ok = true
  const fail = (line) => { ok = false; lines.push(`FAIL ${line}`) }
  const pass = (line) => lines.push(`PASS ${line}`)

  if (!existsSync(DB_FILE)) {
    return { ok: false, lines: [`FAIL A0 数据库不存在：${DB_FILE}（运行 memory-db.mjs sync）`], counts: null }
  }
  let db
  try { db = new DatabaseSync(DB_FILE) } catch (e) {
    return { ok: false, lines: [`FAIL A0 数据库无法打开：${e.message}`], counts: null }
  }
  try {
    db.exec('PRAGMA foreign_keys = ON')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => x.name))
    const need = ['memory_meta', 'user_rules', 'feature_requirements', 'rule_requirement_bridge', 'requirement_data_bridge', 'financial_data_assets', 'financial_retention_checks']
    const miss = need.filter((t) => !tables.has(t))
    if (miss.length) fail(`A0 缺表：${miss.join(', ')}`)
    else pass('A0 表结构齐全（7 张表）')

    const counts = {
      user_rules: Number(db.prepare('SELECT COUNT(*) AS n FROM user_rules').get().n),
      feature_requirements: Number(db.prepare('SELECT COUNT(*) AS n FROM feature_requirements').get().n),
      rule_requirement_bridge: Number(db.prepare('SELECT COUNT(*) AS n FROM rule_requirement_bridge').get().n),
      requirement_data_bridge: Number(db.prepare('SELECT COUNT(*) AS n FROM requirement_data_bridge').get().n),
      financial_data_assets: Number(db.prepare('SELECT COUNT(*) AS n FROM financial_data_assets').get().n),
      financial_retention_checks: Number(db.prepare('SELECT COUNT(*) AS n FROM financial_retention_checks').get().n),
    }
    if (counts.user_rules > 0 && counts.feature_requirements > 0 && counts.rule_requirement_bridge > 0 && counts.requirement_data_bridge > 0 && counts.financial_data_assets > 0) {
      pass(`A1 分层非空：规则 ${counts.user_rules} / 需求 ${counts.feature_requirements} / 规则桥接 ${counts.rule_requirement_bridge} / 数据桥接 ${counts.requirement_data_bridge} / 财经资产 ${counts.financial_data_assets}`)
    } else {
      fail(`A1 分层存在空表：${JSON.stringify(counts)}`)
    }

    // 用户规则：字段、状态、权威源与哈希
    let ruleBad = 0
    const rules = db.prepare('SELECT * FROM user_rules ORDER BY rule_id').all()
    for (const r of rules) {
      const missing = ['rule_id', 'title', 'rule_text', 'rule_type', 'source_path', 'authority', 'status'].filter((k) => !String(r[k] || '').trim())
      if (missing.length) { ruleBad++; fail(`A2 ${r.rule_id || '(无 id)'} 缺字段：${missing.join(',')}`); continue }
      if (!['active', 'draft', 'deprecated'].includes(r.status)) { ruleBad++; fail(`A2 ${r.rule_id} 非法状态：${r.status}`); continue }
      const abs = join(ROOT, r.source_path)
      if (!existsSync(abs)) { ruleBad++; fail(`A2 ${r.rule_id} 权威源不存在：${r.source_path}`); continue }
      const h = sha256File(abs)
      if (!r.source_hash || h !== r.source_hash) { ruleBad++; fail(`A2 ${r.rule_id} 权威源已变化（需 sync）：${r.source_path}`) }
    }
    if (!ruleBad) pass(`A2 用户规则 ${rules.length} 条来源与哈希一致`)

    // 功能需求数据库
    let reqBad = 0
    const reqs = db.prepare('SELECT * FROM feature_requirements ORDER BY req_id').all()
    for (const r of reqs) {
      const missing = ['req_id', 'feature_key', 'title', 'requirement', 'status'].filter((k) => !String(r[k] || '').trim())
      if (missing.length) { reqBad++; fail(`A3 ${r.req_id || '(无 id)'} 缺字段：${missing.join(',')}`); continue }
      if (!['planned', 'active', 'done', 'blocked'].includes(r.status)) { reqBad++; fail(`A3 ${r.req_id} 非法状态：${r.status}`); continue }
    }
    if (!reqBad) pass(`A3 功能需求 ${reqs.length} 条字段与状态合法`)

    // 桥接表：无孤立引用、关系与证据非空
    let bridgeBad = 0
    const ruleIds = new Set(rules.map((r) => r.rule_id))
    const reqIds = new Set(reqs.map((r) => r.req_id))
    const links = db.prepare('SELECT * FROM rule_requirement_bridge ORDER BY link_id').all()
    for (const b of links) {
      if (!ruleIds.has(b.rule_id)) { bridgeBad++; fail(`A4 ${b.link_id} 引用不存在规则 ${b.rule_id}`) }
      if (!reqIds.has(b.req_id)) { bridgeBad++; fail(`A4 ${b.link_id} 引用不存在需求 ${b.req_id}`) }
      if (!String(b.relation || '').trim() || !String(b.evidence || '').trim()) { bridgeBad++; fail(`A4 ${b.link_id} relation/evidence 为空`) }
    }
    const rdLinks = db.prepare('SELECT * FROM requirement_data_bridge ORDER BY link_id').all()
    for (const b of rdLinks) {
      if (!reqIds.has(b.req_id)) { bridgeBad++; fail(`A4 ${b.link_id} 引用不存在需求 ${b.req_id}`) }
      if (!String(b.relation || '').trim() || !String(b.evidence || '').trim()) { bridgeBad++; fail(`A4 ${b.link_id} relation/evidence 为空`) }
    }
    const fk = db.prepare('PRAGMA foreign_key_check').all()
    if (fk.length) { bridgeBad++; fail(`A4 外键检查失败：${fk.length} 条`) }
    if (!bridgeBad) pass(`A4 规则桥接 ${links.length} 条 + 需求数据桥接 ${rdLinks.length} 条无孤立引用/外键正常`)

    // 需求-数据桥接引用的资产必须存在；永久财经资产必须被至少一条需求桥接覆盖
    const assetIds = new Set(db.prepare('SELECT asset_id FROM financial_data_assets').all().map((a) => a.asset_id))
    let rdBad = 0
    for (const b of rdLinks) if (!assetIds.has(b.asset_id)) { rdBad++; fail(`A4b ${b.link_id} 引用不存在资产 ${b.asset_id}`) }
    for (const a of db.prepare("SELECT asset_id FROM financial_data_assets WHERE retention_class='permanent' ORDER BY asset_id").all()) {
      if (!rdLinks.some((b) => b.asset_id === a.asset_id)) { rdBad++; fail(`A4b 永久财经资产 ${a.asset_id} 未被需求-数据桥接覆盖`) }
    }
    if (!rdBad) pass('A4b 需求-数据桥接资产引用有效且永久财经资产已被覆盖')

    // 财经数据资产：存在、非空、保留策略与检查快照
    let assetBad = 0
    const protectedPaths = []
    const assets = db.prepare('SELECT * FROM financial_data_assets ORDER BY asset_id').all()
    for (const a of assets) {
      if (!String(a.retention_class || '').trim() || !String(a.delete_policy || '').trim()) { assetBad++; fail(`A5 ${a.asset_id} 缺保留策略`) }
      const stats = statTree(join(ROOT, a.path))
      if (!stats.exists) { assetBad++; fail(`A5 ${a.asset_id} 路径不存在：${a.path}`); continue }
      if (stats.files === 0) { assetBad++; fail(`A5 ${a.asset_id} 目录为空：${a.path}`); continue }
      const chk = db.prepare('SELECT status, files, bytes FROM financial_retention_checks WHERE asset_id=? ORDER BY check_id DESC LIMIT 1').get(a.asset_id)
      if (!chk || chk.status !== 'OK') { assetBad++; fail(`A5 ${a.asset_id} 缺少 OK 保留检查快照`) }
      else if (Number(chk.files) !== stats.files || Number(chk.bytes) !== stats.bytes) {
        assetBad++; fail(`A5 ${a.asset_id} 保留快照过期（files ${chk.files}->${stats.files}, bytes ${chk.bytes}->${stats.bytes}；运行 sync）`)
      }
      if (a.retention_class === 'permanent') protectedPaths.push(a.path)
    }
    if (!assetBad) pass(`A5 财经数据资产 ${assets.length} 项存在/非空且保留快照与磁盘一致`)

    // 保留策略接线：机读配置（唯一真源）+ 文档 + 清理器 + 默认 dry-run + DB permanent 资产覆盖
    let policyBad = 0
    const cleanupDoc = existsSync(join(ROOT, 'data/CLEANUP-RULES.md')) ? readFileSync(join(ROOT, 'data/CLEANUP-RULES.md'), 'utf8') : ''
    const cleanupCode = existsSync(join(ROOT, 'driver/maintenance/cleanup-data.mjs')) ? readFileSync(join(ROOT, 'driver/maintenance/cleanup-data.mjs'), 'utf8') : ''
    const retentionCfg = readJson(join(ROOT, 'config/defaults/data-retention.json'))
    const cfgPrefixes = retentionCfg && Array.isArray(retentionCfg.protected_prefixes) ? retentionCfg.protected_prefixes : []
    const cfgPatterns = retentionCfg && Array.isArray(retentionCfg.protected_patterns) ? retentionCfg.protected_patterns.map((p) => new RegExp(p)) : []
    if (!retentionCfg) { policyBad++; fail('A6 缺少机读保留配置 config/defaults/data-retention.json') }
    for (const req of ['data/market', 'data/financial', 'data/evidence']) {
      if (!cleanupDoc.includes(req)) { policyBad++; fail(`A6 CLEANUP-RULES.md 未声明保护路径 ${req}`) }
      if (!cfgPrefixes.includes(req)) { policyBad++; fail(`A6 data-retention.json protected_prefixes 未包含 ${req}`) }
    }
    if (!cleanupCode.includes('data-retention.json') || !cleanupCode.includes('protected_patterns')) {
      policyBad++; fail('A6 cleanup-data.mjs 未从 data-retention.json 读取保护清单')
    }
    if (!cleanupCode.includes("const APPLY = process.argv.includes('--apply')")) { policyBad++; fail('A6 cleanup-data.mjs 默认 dry-run 逻辑缺失') }
    for (const p of protectedPaths) {
      const covered = cfgPrefixes.some((x) => p === x || p.startsWith(x + '/')) || cfgPatterns.some((rx) => rx.test(p))
      if (!covered) { policyBad++; fail(`A6 DB permanent 资产 ${p} 未被 data-retention.json 覆盖`) }
    }
    const cfgPermanent = retentionCfg && Array.isArray(retentionCfg.permanent_assets) ? retentionCfg.permanent_assets : []
    for (const p of protectedPaths) if (!cfgPermanent.includes(p)) { policyBad++; fail(`A6 DB permanent 资产 ${p} 未列入 config permanent_assets`) }
    for (const p of cfgPermanent) if (!protectedPaths.includes(p)) { policyBad++; fail(`A6 config permanent_assets ${p} 未登记为 DB permanent 资产`) }
    const cfgPolicies = retentionCfg && retentionCfg.retention_policies ? retentionCfg.retention_policies : {}
    for (const a of db.prepare('SELECT asset_id, path, retention_class, delete_policy, policy_source FROM financial_data_assets ORDER BY asset_id').all()) {
      const pol = cfgPolicies[a.retention_class]
      if (!pol) { policyBad++; fail(`A6 retention_policies 缺 ${a.retention_class}`); continue }
      if (a.delete_policy !== pol.delete_policy || a.policy_source !== pol.policy_source) {
        policyBad++; fail(`A6 ${a.asset_id} 策略文案未从 data-retention.json 派生`)
      }
    }
    if (!protectedPaths.includes('data/market') || !protectedPaths.includes('data/financial')) {
      policyBad++; fail('A6 财经核心资产未登记 permanent 保护')
    }
    if (!policyBad) pass('A6 财经数据保护（机读配置/文档/清理器/dry-run/DB 资产）接线一致')

    return { ok, lines, counts }
  } catch (e) {
    return { ok: false, lines: [...lines, `FAIL A9 读取数据库异常：${e.message}`], counts: null }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function summary() {
  const saved = readJson(SUMMARY_FILE)
  if (saved) return saved
  if (!existsSync(DB_FILE)) return null
  try {
    const db = new DatabaseSync(DB_FILE)
    const counts = {}
    for (const t of ['user_rules', 'feature_requirements', 'rule_requirement_bridge', 'requirement_data_bridge', 'financial_data_assets', 'financial_retention_checks']) {
      counts[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n)
    }
    const meta = db.prepare('SELECT key,value FROM memory_meta').all()
    db.close()
    return { ok: true, counts, meta: Object.fromEntries(meta.map((x) => [x.key, x.value])), fallback: true }
  } catch { return null }
}

function queryDb(q) {
  const words = String(q || '').toLowerCase().split(/[\s,，、；;]+/).filter(Boolean)
  if (!words.length) return null
  if (!existsSync(DB_FILE)) return { query: q, hits: [], error: 'db-missing' }
  const db = new DatabaseSync(DB_FILE)
  const match = (hay) => { const s = String(hay || '').toLowerCase(); return words.every((w) => s.includes(w)) }
  const hits = []
  for (const r of db.prepare('SELECT * FROM user_rules ORDER BY rule_id').all()) {
    if (match(`${r.rule_id} ${r.title} ${r.rule_text} ${r.source_path}`)) hits.push({ layer: 'user_rules', id: r.rule_id, title: r.title, text: r.rule_text, source: `${r.source_path}#${r.source_anchor || ''}` })
  }
  for (const r of db.prepare('SELECT * FROM feature_requirements ORDER BY req_id').all()) {
    if (match(`${r.req_id} ${r.feature_key} ${r.title} ${r.requirement} ${r.acceptance} ${r.owner_area}`)) hits.push({ layer: 'feature_requirements', id: r.req_id, title: r.title, text: r.requirement, source: r.source_path || r.owner_area })
  }
  for (const b of db.prepare(`SELECT b.*, r.title AS rule_title, q.title AS req_title
      FROM rule_requirement_bridge b
      LEFT JOIN user_rules r ON r.rule_id=b.rule_id
      LEFT JOIN feature_requirements q ON q.req_id=b.req_id ORDER BY b.link_id`).all()) {
    if (match(`${b.link_id} ${b.rule_id} ${b.req_id} ${b.relation} ${b.evidence} ${b.note} ${b.rule_title} ${b.req_title}`)) hits.push({ layer: 'rule_requirement_bridge', id: b.link_id, title: `${b.rule_id} → ${b.req_id}`, text: `${b.relation} · ${b.evidence}`, source: b.note })
  }
  for (const b of db.prepare(`SELECT b.*, q.title AS req_title, a.path AS asset_path
      FROM requirement_data_bridge b
      LEFT JOIN feature_requirements q ON q.req_id=b.req_id
      LEFT JOIN financial_data_assets a ON a.asset_id=b.asset_id ORDER BY b.link_id`).all()) {
    if (match(`${b.link_id} ${b.req_id} ${b.req_title} ${b.asset_id} ${b.asset_path} ${b.relation} ${b.evidence} ${b.note}`)) hits.push({ layer: 'requirement_data_bridge', id: b.link_id, title: `${b.req_id} → ${b.asset_id}`, text: `${b.relation} · ${b.asset_path} · ${b.note}`, source: b.evidence })
  }
  for (const a of db.prepare('SELECT * FROM financial_data_assets ORDER BY asset_id').all()) {
    if (match(`${a.asset_id} ${a.path} ${a.category} ${a.retention_class} ${a.delete_policy}`)) hits.push({ layer: 'financial_data_assets', id: a.asset_id, title: a.path, text: `${a.retention_class} · ${a.delete_policy}`, source: a.policy_source })
  }
  db.close()
  return { query: q, hits }
}

function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0] || 'summary'
  const asJson = argv.includes('--json')
  if (cmd === 'sync') {
    try {
      const s = sync()
      console.log(JSON.stringify(s, null, 2))
      process.exit(s.ok ? 0 : 1)
    } catch (e) {
      console.error(JSON.stringify({ ok: false, error: String(e && e.message || e) }))
      process.exit(2)
    }
  }
  if (cmd === 'audit') {
    const r = auditMemoryDb()
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else {
      for (const l of r.lines) console.log(`- ${l}`)
      console.log(`\n[memory-db] ${r.ok ? 'PASS' : 'FAIL'}`)
    }
    process.exit(r.ok ? 0 : 1)
  }
  if (cmd === 'query') {
    const q = argv.slice(1).filter((x) => !x.startsWith('--')).join(' ')
    if (!q) { console.error('用法：node system/memory/scripts/memory-db.mjs query "关键词"'); process.exit(2) }
    const r = queryDb(q)
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else if (!r.hits.length) console.log('[memory-db] 无命中')
    else for (const h of r.hits) console.log(`[${h.layer}] ${h.id} ${h.title} — ${h.text}${h.source ? ` (${h.source})` : ''}`)
    process.exit(0)
  }
  if (cmd === 'summary') {
    const s = summary()
    if (!s) { console.error('数据库尚未初始化：node system/memory/scripts/memory-db.mjs sync'); process.exit(2) }
    console.log(JSON.stringify(s, null, 2))
    process.exit(0)
  }
  console.error('用法：node system/memory/scripts/memory-db.mjs <sync|audit|query|summary>')
  process.exit(2)
}

export { auditMemoryDb, summary as readMemoryDbSummary, queryDb, DB_FILE, SEED_FILE, SUMMARY_FILE }

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) main()
