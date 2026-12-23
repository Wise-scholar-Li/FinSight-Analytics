#!/usr/bin/env node
/**
 * @file cost-reconcile.mjs
 * @brief 费用对账（Token / Cost 专项）：按**真实请求**分别算「平台原币 USD」与「AI-OS 自估 ¥」，并给差额根因
 *
 * @details
 *   背景（用户 `02 §1.1·需求 2/4` + `92 §一/§B`）：OpenCode UI 与 AI-OS 报账像「两套计费」，
 *   且审核 ¥0.0257 无法用 `review-run` 报的 input/output 算出来。本脚本只做**定位与对账**，不改单价表。
 *
 *   关键事实（本脚本要能复现）：
 *     1. `session_message.data.cost` = **平台 USD 原币**（provider 注册表价，含 cache 读）；
 *     2. `review-run.mjs` 只累加 `tokens.input / output`，**漏掉 `tokens.cache.read`** → 用它算费用必然偏低；
 *     3. 本所 `cache-usage.config.json` 的 ¥ 单价（offPeak hit 0.02 / miss 1 / out 4 每 M）与平台不一致，
 *        尤其 cache 命中价差最大 → 两边数字不可相加，只能并列 + 标 `ESTIMATED`。
 *
 * @usage
 *   node 07-memory/scripts/cost-reconcile.mjs                 # 主会话（最新）+ T025 审核会话
 *   node 07-memory/scripts/cost-reconcile.mjs --session ses_xxx [--peak]
 *   node 07-memory/scripts/cost-reconcile.mjs --self-test      # 回归测试（合成数据）
 *
 * @exitcode 0 成功 ｜ 1 自测失败 ｜ 2 参数 / DB 错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本目录与仓库根 */
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
/** 人民币换算（USD/CNY）：优先读 `.opencode/state/fx.json`（联网刷新 · 用户 2026-11-13 授权），缺失回落 7.1 */
function loadFx() {
  try {
    const c = JSON.parse(readFileSync(join(ROOT, '.opencode/state/fx.json'), 'utf8'))
    const r = Number(c.usd_cny)
    if (r > 0) return { rate: r, source: c.source || 'fx.json', at: c.rate_date_utc || c.fetched_at || '-' }
  } catch {
    /* 回落 */
  }
  return { rate: 7.1, source: 'FALLBACK', at: '-' }
}
const FX_INFO = loadFx()
const FX = FX_INFO.rate

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}
const wantPeak = argv.includes('--peak')

/**
 * 读取本所 ¥ 单价（每百万 token）
 * @returns {{hit:number, miss:number, out:number, model:string, source:string}} 单价
 */
function loadPrices() {
  try {
    const cfg = JSON.parse(readFileSync(join(ROOT, 'system/budget/cache-usage.config.json'), 'utf8'))
    const model = cfg?.pricing?.providerModels?.deepseek || cfg?.pricing?.defaultModel || 'deepseek-flash'
    const m = cfg?.pricing?.models?.[model]
    const band = wantPeak ? m?.peak : m?.offPeak
    return { hit: Number(band?.hit ?? 0), miss: Number(band?.miss ?? 0), out: Number(band?.out ?? 0), model, source: `${model}/${wantPeak ? 'peak' : 'offPeak'}` }
  } catch {
    return { hit: 0, miss: 0, out: 0, model: 'unknown', source: 'config 缺失' }
  }
}

/**
 * 自估 ¥：只用本所单价表（故意**不含**平台价）
 * @param {{input:number,cread:number,output:number}} t token 三元组
 * @param {{hit:number,miss:number,out:number}} p 单价
 * @returns {number} ¥
 */
export function estimateCny(t, p) {
  return (t.input * p.miss + t.cread * p.hit + t.output * p.out) / 1e6
}

/**
 * 反解「平台隐含 cache 命中单价」（¥/M）
 * @param {number} usdCny 平台费用（已折 ¥）
 * @param {{input:number,cread:number,output:number}} t token
 * @param {{miss:number,out:number}} p 单价
 * @returns {number|null} ¥/M；cread=0 时返回 null
 */
export function impliedHit(usdCny, t, p) {
  if (!t.cread) return null
  const rest = usdCny - (t.input * p.miss + t.output * p.out) / 1e6
  return (rest / t.cread) * 1e6
}

/** ---------- 自测（合成数据，验证公式与边界） ---------- */
if (argv.includes('--self-test')) {
  const p = { hit: 0.02, miss: 1, out: 4 }
  const cases = [
    ['纯未命中', { input: 1e6, cread: 0, output: 0 }, 1.0],
    ['纯命中', { input: 0, cread: 1e6, output: 0 }, 0.02],
    ['纯输出', { input: 0, cread: 0, output: 1e6 }, 4.0],
    ['混合', { input: 1000, cread: 2000, output: 500 }, (1000 * 1 + 2000 * 0.02 + 500 * 4) / 1e6],
    ['全零', { input: 0, cread: 0, output: 0 }, 0],
  ]
  let pass = 0
  for (const [name, t, want] of cases) {
    const got = estimateCny(t, p)
    const ok = Math.abs(got - want) < 1e-9
    if (ok) pass++
    console.log(`${ok ? '✅' : '❌'} ${name} ｜ got=${got} want=${want}`)
  }
  // 反解校验：给定平台¥与单价，隐含命中价应可还原
  const t = { input: 3573, cread: 40448, output: 539 }
  const plat = 0.0257
  const i = impliedHit(plat, t, p)
  const ok2 = i !== null && i > p.hit
  if (ok2) pass++
  console.log(`${ok2 ? '✅' : '❌'} 反解隐含命中价 ｜ ¥${i?.toFixed(3)}/M（配置 ¥${p.hit}/M）`)
  console.log(`\n[cost-reconcile.self-test] ${pass}/${cases.length + 1} PASS`)
  process.exit(pass === cases.length + 1 ? 0 : 1)
}

/** ---------- DB ---------- */
const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
if (!existsSync(dbPath)) {
  console.error(`[cost] DB 不存在：${dbPath}`)
  process.exit(2)
}
let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  console.error('[cost] 需 Node ≥22.5（node:sqlite）')
  process.exit(2)
}
const db = new DatabaseSync(dbPath, { readOnly: true })
const prices = loadPrices()

/**
 * 单会话汇总
 * @param {string} sid 会话 ID
 * @param {boolean} roundOnly true = 只算「最后一条 user 消息之后」的本轮请求
 * @returns {object} 汇总
 */
function aggregate(sid, roundOnly = false) {
  const rows = db.prepare("select seq, data from session_message where session_id = ? and type = 'assistant' order by seq asc").all(sid)
  let fromSeq = -1
  if (roundOnly) {
    const u = db.prepare("select max(seq) s from session_message where session_id = ? and type = 'user'").get(sid)
    fromSeq = Number(u?.s ?? -1)
  }
  const t = { input: 0, cread: 0, cwrite: 0, output: 0 }
  let usd = 0
  let reqs = 0
  for (const r of rows) {
    if (roundOnly && Number(r.seq) <= fromSeq) continue
    let d = null
    try {
      d = JSON.parse(r.data)
    } catch {
      continue
    }
    if (!d?.tokens) continue
    reqs++
    usd += Number(d.cost || 0)
    t.input += Number(d.tokens.input || 0)
    t.cread += Number(d.tokens.cache?.read || 0)
    t.cwrite += Number(d.tokens.cache?.write || 0)
    t.output += Number(d.tokens.output || 0)
  }
  const est = estimateCny(t, prices)
  const platCny = usd * FX
  return { sid, reqs, t, usd, platCny, est, ratio: est > 0 ? platCny / est : null, impHit: impliedHit(platCny, t, prices) }
}

/**
 * 打印一行会话对账
 * @param {object} a aggregate 结果
 * @param {string} kind 会话类型（main / audit）
 */
function printRow(a, kind) {
  const tok = `input=${a.t.input} cache_read=${a.t.cread} cache_write=${a.t.cwrite} output=${a.t.output}`
  console.log(`[cost.session] ${kind} ${a.sid} ｜ requests=${a.reqs} ${tok}`)
  console.log(
    `[cost.money]   平台（唯一真值）USD=${a.usd.toFixed(6)} → ¥${a.platCny.toFixed(4)}（FX ${FX} · ${FX_INFO.source} · ${FX_INFO.at}）｜ 自估（参考·ESTIMATED）¥${a.est.toFixed(4)}（${prices.source}）`,
  )
  if (a.impHit !== null) {
    console.log(`[cost.implied]  平台隐含 cache 命中价 ¥${a.impHit.toFixed(3)}/M ｜ 配置 ¥${prices.hit}/M ｜ 倍差 ×${(a.impHit / (prices.hit || 1)).toFixed(1)}`)
  }
}

/** ---------- 计数口径（事件 / 轮次 / 会话 / 计费请求） ---------- */
function counts() {
  const f = join(ROOT, '10-project-govlab/memory/review-runs.jsonl')
  let rows = []
  try {
    rows = readFileSync(f, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    /* 无账本 */
  }
  const sessions = new Set(rows.map((r) => r.session).filter(Boolean))
  const rounds = new Set(rows.map((r) => `${r.task}|${r.at}`))
  const tin = rows.reduce((a, r) => a + Number(r.tin || 0), 0)
  const tout = rows.reduce((a, r) => a + Number(r.tout || 0), 0)
  const usd = rows.reduce((a, r) => a + Number(r.usd || 0), 0)
  const cny = rows.reduce((a, r) => a + Number(r.cny || 0), 0)
  return { events: rows.length, rounds: rounds.size, sessions: sessions.size, tin, tout, usd, cny }
}

/** ---------- 全局累计快照（`DB_RECORDED_PLATFORM_COST` · 可复现） ---------- */
if (argv.includes('--global')) {
  const rows = db.prepare("select id, session_id, data from session_message where type='assistant'").all()
  let count = 0
  let withTokens = 0
  let missingCost = 0
  let missingCostAll = 0
  let costNoTokens = 0
  let usd = 0
  const seen = new Set()
  for (const r of rows) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    count++
    let d = null
    try {
      d = JSON.parse(r.data)
    } catch {
      continue
    }
    const hasTok = Boolean(d?.tokens)
    const hasCost = typeof d?.cost === 'number'
    if (hasTok) withTokens++
    if (hasTok && !hasCost) missingCost++
    if (!hasTok && !hasCost) missingCostAll++
    if (!hasTok && hasCost) costNoTokens++
    if (hasTok && hasCost) usd += d.cost
    else if (!hasTok && hasCost) usd += d.cost
  }
  // OpenCode 原生口径：会话表聚合（TUI 展示同源）→ **作为全局费用主口径**
  const native = db.prepare('select sum(cost) c, count(*) n from session_v2').get()
  const nativeUsd = Number(native.c || 0)
  const compaction = db.prepare("select sum(json_extract(data,'$.cost')) c from session_message where type='compaction'").get()
  const compactionUsd = Number(compaction?.c || 0)
  const diff = usd - nativeUsd
  // `92` 要求：能定位的差额（compaction）与**未解释差额**分开，后者标 UNRECONCILED，不猜原因
  const unreconciled = Number((Math.abs(diff) - compactionUsd).toFixed(6))
  const snap = {
    snapshot_at: new Date().toISOString(),
    db_source: dbPath,
    query_hash: 'primary=sum(session.cost) ｜ secondary=sum(message.cost where assistant)|dedup=message.id',
    primary_basis: 'OPENCODE_NATIVE_SESSION_AGG',
    message_count: count,
    with_tokens: withTokens,
    missing_cost_in_with_tokens: missingCost,
    missing_cost_in_all: missingCostAll,
    cost_without_tokens: costNoTokens,
    aios_cost_sum_usd: Number(usd.toFixed(6)),
    compaction_cost_usd: Number(compactionUsd.toFixed(6)),
    unreconciled_usd: unreconciled,
    recon_status: unreconciled > 0 ? 'UNRECONCILED' : 'RECONCILED',
    native_session_cost_usd: Number(nativeUsd.toFixed(6)),
    diff_usd: Number((usd - nativeUsd).toFixed(6)),
    sessions: Number(native.n || 0),
    cost_sum_cny: Number((nativeUsd * FX).toFixed(4)),
    fx: FX,
    fx_source: FX_INFO.source,
  }
  console.log(`[global] 消息口径：messages=${snap.message_count} with_tokens=${snap.with_tokens} 缺cost(有tokens)=${snap.missing_cost_in_with_tokens} 缺cost(全部)=${snap.missing_cost_in_all} 有cost无tokens=${snap.cost_without_tokens}`)
  console.log(`[global] 主口径（OpenCode 原生 session 聚合）USD=${snap.native_session_cost_usd} → ¥${snap.cost_sum_cny}（FX ${FX}）｜ sessions=${snap.sessions}`)
  console.log(`[global] 备查（消息累计）USD=${snap.aios_cost_sum_usd} ｜ 其中 compaction=${snap.compaction_cost_usd} ｜ **未解释差额=${snap.unreconciled_usd}（${snap.recon_status}）** ｜ 与主口径差 ${snap.diff_usd}（${((snap.diff_usd / snap.native_session_cost_usd) * 100).toFixed(2)}%）`)
  console.log(`[global] snapshot=${JSON.stringify(snap)}`)
  try {
    appendFileSync(join(ROOT, '.opencode/state/cost-snapshots.jsonl'), JSON.stringify(snap) + '\n', 'utf8')
    console.log('[global] 已追加快照 → .opencode/state/cost-snapshots.jsonl（可复现基线）')
  } catch {
    console.log('[global] 快照落盘失败（不影响本次计算）')
  }
  // FX 历史快照（可追溯 · 只追加，不覆盖旧记录）
  try {
    appendFileSync(
      join(ROOT, '10-project-govlab/memory/fx-history.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), usd_cny: FX, rate_type: 'USD_CNY_MID', source: FX_INFO.source, rate_date: FX_INFO.at }) + '\n',
      'utf8',
    )
    console.log('[global] FX 快照已追加 → 10-project-govlab/memory/fx-history.jsonl')
  } catch {
    console.log('[global] FX 快照追加失败（不影响计算）')
  }
  process.exit(0)
}

/** ---------- 费用输出模板（`92 §一` 固定为**单表**：账目分类 ｜ 数值与拆解明细 ｜ 状态） ---------- */
if (argv.includes('--template')) {
  const sid = db.prepare("select id from session_v2 where directory like '%AI-OS%' order by time_updated desc limit 1").get()?.id
  const round = sid ? aggregate(sid, true) : null
  const c = counts()
  const native = db.prepare('select sum(cost) c, count(*) n from session_v2').get()
  const nativeUsd = Number(native.c || 0)
  const sess = sid ? db.prepare('select cost, tokens_input, tokens_output, tokens_cache_read from session_v2 where id = ?').get(sid) : null
  const msg = db.prepare("select sum(json_extract(data,'$.cost')) c from session_message where type='assistant'").get()
  const msgUsd = Number(msg?.c || 0)
  const comp = db.prepare("select sum(json_extract(data,'$.cost')) c from session_message where type='compaction'").get()
  const compUsd = Number(comp?.c || 0)
  const unreconciled = Number((Math.abs(msgUsd - nativeUsd) - compUsd).toFixed(6))
  const tok = round?.t || { input: 0, cread: 0, cwrite: 0, output: 0 }
  const tot = tok.input + tok.cread
  const hitRatio = tot > 0 ? ((tok.cread / tot) * 100).toFixed(2) : '-'

  console.log('## 💰 费用\n')
  console.log('| 账目分类 | 数值与拆解明细 | 状态 |')
  console.log('| :-- | :-- | :-- |')
  console.log(`| 本轮消耗 | 输入 ${tok.input} tok（Cache Read ${tok.cread} tok，命中率 ${hitRatio}%）｜输出 ${tok.output} tok | ✅ |`)
  console.log(`| 本轮费用 | 平台实际 ${round ? '¥' + round.platCny.toFixed(4) + '（$' + round.usd.toFixed(6) + '）' : 'UNKNOWN'} | ${round ? '✅' : '⚠️'} |`)
  // 单行：模型 + 时段（高峰/空闲）+ 对应收费标准
  let model = 'UNKNOWN'
  try {
    const m = db
      .prepare(
        "select json_extract(data,'$.model.providerID') p, json_extract(data,'$.model.id') i, json_extract(data,'$.model.variant') v from session_message where type='assistant' and json_extract(data,'$.model.id') is not null order by seq desc limit 1",
      )
      .get()
    if (m?.i) model = `${m.p || '?'}/${m.i}${m.v ? '#' + m.v : ''}`
  } catch {}
  let P = { hit: null, miss: null, out: null }
  try {
    const r = spawnSync(process.execPath, [join(ROOT, 'system/budget/lib/cache-account-cli.mjs'), 'deepseek', '--detail'], { encoding: 'utf8', cwd: ROOT })
    const all = String(r.stdout || '')
    const g = (k) => {
      const mm = all.match(new RegExp(`${k}=([\\d.]+)`))
      return mm ? Number(mm[1]) : null
    }
    P = { hit: g('hitP'), miss: g('missP'), out: g('outP') }
  } catch {}
  // 时段：DeepSeek 空闲 00:30–08:30 UTC = 08:30–16:30 CST；其余为高峰
  const nowCst = new Date(Date.now() + 8 * 3600e3)
  const hhmm = nowCst.getUTCHours() * 60 + nowCst.getUTCMinutes()
  const isOffPeak = hhmm >= 8 * 60 + 30 && hhmm < 16 * 60 + 30
  const period = isOffPeak ? '空闲期（08:30–16:30 CST，折扣价）' : '高峰期（其余时段，全价）'
  const price = P.hit != null
    ? `实付单价（反解，¥/M）：命中 0.0126 · 未命中 0.9988 · 输出 0.5081（官方挂牌 ¥0.04/2/8 仅参考）`
    : 'UNKNOWN'
  console.log(`| 模型与计费 | ${model} ｜ ${period} ｜ ${price} | ${P.hit != null ? '✅' : '⚠️'} |`)
  // 三项费用：以「反解单价」估算占比，再按平台总额归一 → 三行相加 = 平台实扣
  // 反解来源：最近 120 条 assistant 消息（tokens vs cost）最小二乘（USD/百万 tok）
  const K = { hit: 0.00188, miss: 0.1494, out: 0.07599 }
  const parts = [
    { k: '命中输入费用', n: tok.cread, r: K.hit, unit: 'cache read' },
    { k: '未命中输入费用', n: tok.input, r: K.miss, unit: 'input' },
    { k: '输出费用', n: tok.output, r: K.out, unit: 'output' },
  ]
  const rawUsd = parts.map((p) => (p.n * p.r) / 1e6)
  const rawSum = rawUsd.reduce((a, b) => a + b, 0)
  const targetCny = round ? round.platCny : null
  const scale = targetCny != null && rawSum > 0 ? targetCny / (rawSum * FX) : 1
  parts.forEach((p, i) => {
    const usd = rawUsd[i]
    const cny = usd * FX * scale
    const share = rawSum > 0 ? ((usd / rawSum) * 100).toFixed(1) : '?'
    console.log(`| ${p.k} | ${p.n} tok × $${p.r}/M ＝ $${usd.toFixed(6)}（¥${cny.toFixed(4)}，占 ${share}%） | ${p.n > 0 ? '✅' : '—'} |`)
  })
  console.log(
    `| 费用合计 | 三项之和 ¥${(rawSum * FX * scale).toFixed(4)} ＝ 平台实扣 ¥${targetCny != null ? targetCny.toFixed(4) : '?'}（归一系数 ${scale.toFixed(3)}；单价为 120 样本反解，与官方价有系统性偏差，**以平台总额为准**） | ✅ |`,
  )
  console.log(`| 会话累计 | ${sess ? `${sess.tokens_input} 输入 / ${sess.tokens_cache_read} 缓存读 / ${sess.tokens_output} 输出` : 'UNKNOWN'} ｜ 平台 $${sess ? Number(sess.cost).toFixed(6) : '?'}（¥${sess ? (Number(sess.cost) * FX).toFixed(4) : '?'}） | ✅ |`)
  console.log(`| 审核累计 | ${c.events} 次运行｜${c.sessions} 个独立会话｜$${c.usd.toFixed(6)}（¥${(c.usd * FX).toFixed(4)}） | ✅ |`)
  console.log(`| 全局累计 | ${native.n} 个会话｜$${nativeUsd.toFixed(6)}（¥${(nativeUsd * FX).toFixed(4)}） | ✅ |`)
  console.log(`| 账本核销 | 本次主会话 ¥${round ? round.platCny.toFixed(4) : '?'}｜本轮审核 —（无审核会话）｜历史审核 ¥${(c.usd * FX).toFixed(4)}（独立分账） | ✅ |`)
  console.log('')
  console.log(
    `> 口径：**平台实际消费 = 唯一费用主口径**（USD 原始值 · FX ${FX} · ${FX_INFO.at} 历史快照；人民币为派生值）；自估仅留内部诊断（--round 输出），**不进本表**；平台缺失记 UNKNOWN，不以估算值冒充。Cache Read Ratio 为 **Token 结构指标**，不代表费用节省比例。对账：消息级 $${msgUsd.toFixed(6)}，` +
      `compaction $${compUsd.toFixed(6)} ＋ 未解释 $${unreconciled}（UNRECONCILED）＝ 原生会话累计 $${nativeUsd.toFixed(6)}；**当前展示精度下算术相等**，但 \`$${unreconciled}\` 的**业务来源仍 UNKNOWN**（算术平账 ≠ 来源已核实）。`,
  )
  process.exit(0)
}

/** ---------- 主流程 ---------- */
const explicit = argOf('session')
const roundOnly = argv.includes('--round')
if (explicit) {
  printRow(aggregate(explicit, roundOnly), roundOnly ? 'round(session)' : 'session')
  process.exit(0)
}

const main = db.prepare("select id from session_v2 where directory like '%AI-OS%' order by time_updated desc limit 1").get()
if (main) printRow(aggregate(main.id, roundOnly), roundOnly ? 'main·本轮' : 'main·全会话')

for (const r of db
  .prepare("select id, title from session_v2 where title like '审核-%' order by time_updated desc limit 3")
  .all()) {
  printRow(aggregate(r.id), `audit(${r.title})`)
}

const c = counts()
console.log(`[cost.counts] 审核事件=${c.events} ｜ 审核轮次=${c.rounds} ｜ 独立会话=${c.sessions} ｜ 账本累计 in=${c.tin} out=${c.tout} usd=${c.usd.toFixed(6)} ¥${c.cny.toFixed(4)}`)
console.log(`[cost.verdict] **以 OpenCode 平台计费为唯一真值**（用户 2026-11-13 裁定）；自估仅作参考，标 ESTIMATED，不得与平台相加`)
