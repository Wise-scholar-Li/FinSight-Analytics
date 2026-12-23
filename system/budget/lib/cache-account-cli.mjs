#!/usr/bin/env node
/**
 * @file cache-account-cli.mjs
 * @brief 户部「3 行报账块」确定性输出入口（OpenCode 2.x 无正文内联钩子的替代方案）。
 * @details
 *   OpenCode 2.x 移除了 `experimental.text.complete`，插件已无法把摘要插进模型正文。
 *   因此改为：AI 执行本脚本 → 原样转述输出。数字由脚本计算，AI 不手写。
 *   输出固定 3 行：
 *     1) 本轮结果（命中率 / 未命中 / 输出 / 可信度）
 *     2) 本轮费用
 *     3) 会话累计
 * @author   AI（opencode）
 * @version  1.1
 * @date     2026-10-22
 * 修改日志：
 *   2026-10-18 v1.0 新建（替代 V1 的正文内联插入）。
 *   2026-10-22 v1.1 新增 `opencode.db` 只读数据源兜底：V1→V2 迁移后
 *                    写账本的 npm 插件（V1 API）不再加载，JSONL 停止增长；
 *                    当 JSONL 无本会话记录时改从本地 DB 现算，输出口径不变。
 *
 * 用法：
 *   node .opencode/lib/cache-account-cli.mjs [provider] [sessionID]
 *   - provider  可显式传 deepseek | glm；缺省读配置，再缺省按 deepseek
 *   - sessionID 缺省取环境变量 OPENCODE_SESSION_ID（会话累计口径）
 *   - 数据源  优先 JSONL；无本会话记录时回退 DB（路径可用 OPENCODE_DB_PATH 覆盖）
 *   - stdout 恒为 3 行报账块；数据源提示只走 stderr，不污染正文
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildCostBlock,
  buildSummaryLine,
  computeCostReport,
  computeReport,
  detectProvider,
  mergeConfig,
  parseJsonl,
} from './deepseek-cache-summary.mjs'

/**
 * @brief 读取项目配置 `cache-usage.config.json`（与插件同序）。
 * @param {string} projectDir 项目根目录。
 * @return {object} 合并后的完整配置。
 */
function loadConfig(projectDir) {
  const candidates = [
    join(projectDir, 'cache-usage.config.json'),
    join(projectDir, '.opencode', 'cache-usage.config.json'),
    join(projectDir, 'system', 'budget', 'cache-usage.config.json'),
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        return mergeConfig(JSON.parse(readFileSync(candidate, 'utf-8')))
      }
    } catch {
      // 配置损坏 → 回退默认，不阻塞输出
    }
  }
  return mergeConfig(null)
}

/**
 * @brief 解析 provider：显式参数 > 配置 > deepseek 兜底。
 * @param {object} config 已合并配置。
 * @return {'deepseek'|'glm'} 生效 provider。
 */
function resolveProviderArg(config) {
  // 跳过 `--append` 之类开关，避免把 flag 当成 provider（2026-11-11 修）
  const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const arg = (positional[0] || '').toLowerCase()
  if (arg === 'deepseek' || arg === 'glm') return arg
  return config.provider === 'glm' ? 'glm' : 'deepseek'
}

/**
 * @brief 定位 opencode 本地数据库（V2 持久化位置）。
 * @return {string} 数据库绝对路径；可用环境变量 OPENCODE_DB_PATH 覆盖。
 */
function resolveDbPath() {
  if (process.env.OPENCODE_DB_PATH) return process.env.OPENCODE_DB_PATH
  return join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
}

/**
 * @brief 安全转非负数字（DB 字段可能为 null / 字符串 / 缺失）。
 * @param {*} value 原始值。
 * @return {number} 合法正数原样返回，否则 0。
 */
function toNum(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * @brief 从 opencode 数据库只读提取某会话的用量记录。
 * @details 输出形态与 JSONL 完全一致（baseline + usage 成对），下游 `computeReport`
 *          口径不变。V2 表 = `session_message`，V1 表 = `message`；任一缺失静默跳过。
 * @param {string} dbPath 数据库路径。
 * @param {string|null} sessionID 会话 ID（缺省则不查）。
 * @param {'deepseek'|'glm'} provider 生效 provider。
 * @return {Promise<Array<object>>} 记录数组；任何失败（无驱动 / 无表 / 被占用）返回空数组，不抛异常。
 * @note 只读打开，不写库、不锁库；单行解析失败仅跳过该行。
 */
async function readDbRecords(dbPath, sessionID, provider) {
  if (!sessionID || !existsSync(dbPath)) return []
  let DatabaseSync = null
  try {
    ;({ DatabaseSync } = await import('node:sqlite')) // Node >= 22.5 内置
  } catch {
    return [] // 无内置 sqlite → 静默回退
  }

  const queries = [
    'select data from session_message where session_id = ? order by seq asc',
    'select data from message where session_id = ? order by time_created asc',
  ]
  const rows = []
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    for (const sql of queries) {
      try {
        const found = db.prepare(sql).all(sessionID)
        if (found && found.length > 0) {
          rows.push(...found)
          break // V2 表命中即用，避免与 V1 表重复计数
        }
      } catch {
        // 该表不存在（跨版本）→ 试下一个
      }
    }
  } catch {
    return [] // 库被占用 / 非 sqlite → 静默回退
  } finally {
    try {
      db?.close()
    } catch {
      // 关闭失败不阻塞报账
    }
  }

  const records = []
  for (const row of rows) {
    let msg = null
    try {
      msg = JSON.parse(row.data)
    } catch {
      continue // 坏行跳过
    }
    const info = msg?.info ?? msg // V2 直接带 tokens，V1 在 info 内
    const tokens = info?.tokens ?? null
    if (!tokens) continue
    const hit = toNum(tokens.cache?.read)
    const miss = toNum(tokens.input)
    const output = toNum(tokens.output)
    if (hit === 0 && miss === 0 && output === 0) continue // 无有效用量
    const t = toNum(info.time?.created) || toNum(msg?.time?.created) || Date.now()

    // 2026-11-11 修复（计费 bug）：逐条记录消息实际模型，后续据此自动选择价目表
    // （此前依赖调用方手传 provider → 传错即整轮按错误单价计费，已实测高估 6.8~7.7 倍）
    const modelID = info?.model?.id ?? null
    const modelProvider = detectProvider({ providerID: info?.model?.providerID, modelID })

    // baseline 供 DeepSeek 口径取 output 与会话归属；usage 提供 hit/miss
    records.push({ type: 'baseline', t, sessionID, input: miss, cacheRead: hit, output, fp: 'db' })
    records.push({ t, sessionID, hit, miss, write: toNum(tokens.cache?.write), output, fp: 'db', provider: modelProvider, modelID, modelProvider })
  }
  return records
}

/**
 * @brief 依据 DB 记录的消息模型字段，自动判定计费 provider。
 * @details 2026-11-11 计费 bug 修复：provider 不再由调用方手工指定（易传错），
 *          以消息实际模型为准确认；多条记录按输入 token 加权取主模型。
 * @param {Array<object>} records readDbRecords 产出的记录。
 * @param {'deepseek'|'glm'} fallback 无模型字段时的兜底 provider。
 * @return {{provider: 'deepseek'|'glm', minority: number}} provider + 少数模型 token 占比（0~1）。
 */
function pickProviderFromRecords(records, fallback) {
  let deepseek = 0
  let glm = 0
  for (const r of records) {
    if (r.type === 'baseline' || typeof r.hit !== 'number' || !r.modelProvider) continue
    const weight = r.hit + r.miss
    if (r.modelProvider === 'glm') glm += weight
    else deepseek += weight
  }
  const total = deepseek + glm
  if (total === 0) return { provider: fallback, minority: 0 }
  return {
    provider: glm > deepseek ? 'glm' : 'deepseek',
    minority: Math.min(deepseek, glm) / total,
  }
}

const projectDir = process.cwd()
const config = loadConfig(projectDir)
const provider = resolveProviderArg(config)
const sessionID =
  process.argv.slice(2).filter((a) => !a.startsWith('--'))[1] || process.env.OPENCODE_SESSION_ID || null
const jsonlPath =
  config.filePath || join(projectDir, '.opencode', `${provider}-cache-usage.jsonl`)

let scoped = { ...config, provider }
const jsonlRecords = existsSync(jsonlPath) ? parseJsonl(readFileSync(jsonlPath, 'utf-8')) : []
let report = computeReport(jsonlRecords, scoped, sessionID)

// JSONL 得不到本会话有效轮次（V2 起写账插件不再加载 / 旧记录未配对）→ 回退本地 DB 现算
const wantAppend = process.argv.includes('--append')
let dbRecords = []
let effectiveProvider = provider
if ((report.turns.length === 0 || wantAppend) && sessionID) {
  dbRecords = await readDbRecords(resolveDbPath(), sessionID, provider)
  if (report.turns.length === 0 && dbRecords.length > 0) {
    console.error(`[cache-account] 数据源: opencode.db（JSONL 无本会话轮次: ${jsonlPath}）`)
    // 2026-11-11 计费 bug 修复：以消息实际模型为准，覆盖手工 provider 参数
    const picked = pickProviderFromRecords(dbRecords, provider)
    if (picked.provider !== provider) {
      console.error(`[cache-account] provider 自动识别: ${picked.provider}（原 ${provider}，依据消息模型字段）`)
      effectiveProvider = picked.provider
    }
    if (picked.minority > 0.001) {
      console.error(
        `[cache-account] 会话含多模型（少数占比 ${(picked.minority * 100).toFixed(1)}%），按主模型 ${effectiveProvider} 计费`,
      )
    }
    report = computeReport(dbRecords, { ...config, provider: effectiveProvider }, sessionID)
    scoped = { ...config, provider: effectiveProvider } // 输出前缀 / 计费单价同步使用识别结果
  }
}
// `--append`：把带 sessionID 的 DB 记录补进中央账本（`04#AI-OS-057`：账本缺会话归因）
if (wantAppend && dbRecords.length > 0) {
  try {
    const { appendDbRecordsToLedger } = await import('./cache-ledger-append.mjs')
    const r = appendDbRecordsToLedger(dbRecords, { provider: effectiveProvider })
    console.error(`[cache-account] 账本追加: 新增 ${r.added} 条（已存在 ${r.skipped} 条）→ ${r.path}`)
  } catch (error) {
    console.error(`[cache-account] 账本追加失败（不影响报账）: ${String(error && error.message ? error.message : error)}`)
  }
}

if (report.turns.length === 0) {
  // 全新安装/尚未产生会话用量属于正常空态：明确提示但不作为异常退出
  console.error(`[cache-account] 无用量记录（新安装或尚未产生会话用量）: ${jsonlPath}`)
  process.exitCode = 0
}

console.log(buildSummaryLine(report, scoped))

const block = buildCostBlock(report, scoped)
if (block) console.log(block)

// `--detail`：结构化明细（供 AI 填「费用归因」五段表，**取数不手写**）
// 口径：费用 = 本轮 命中/未命中/输出 × 当前时段单价；占比按本轮合计归一；ctx = 本轮上下文（hit+miss）
if (process.argv.includes('--detail')) {
  const cost = computeCostReport(report, scoped)
  const l = cost && cost.latest
  if (!l) {
    console.log('[detail] 无本轮数据')
  } else {
    const total = Number(l.totalCost || l.inputCost + l.outputCost) || 0
    const pct = (v) => (total > 0 ? ((Number(v) / total) * 100).toFixed(1) : '0.0')
    const hitShare = Number(pct(l.hitCost))
    const ctx = Number(l.hit || 0) + Number(l.miss || 0)
    const level = ctx >= 200000 ? '极高' : ctx >= 100000 ? '偏高' : ctx >= 50000 ? '中' : '低'
    const ctxNote =
      level === '极高'
        ? '接近上下文上限，成本随历史线性放大'
        : level === '偏高'
          ? '继续增长会显著抬升成本'
          : level === '中'
            ? '正常范围'
            : '健康'
    const cum = cost.cumulative || {}
    const savedRate = cum.savedRate == null ? 0 : cum.savedRate * 100
    const strong =
      hitShare >= 70
        ? '本任务完成后立即新开会话（预计单轮回落到 ¥0.001~0.003）'
        : hitShare >= 40
          ? '优先精简材料 + 切片读取，降低未命中输入'
          : '输出占比偏高 → 收紧回复篇幅与表格数量'
    const cause =
      hitShare >= 70 ? `历史重发（命中占比 ${hitShare}%）` : hitShare >= 40 ? `输入为主（命中 ${hitShare}%）` : `输出为主（${pct(l.outputCost)}%）`
    console.log(
      [
        `[detail.summary] 本轮 ¥${total.toFixed(4)} ｜ 主因：${cause}`,
        `[detail.items] hit=${l.hit} hitP=${cost.pricing.cacheHitPerMillion} hitCost=${Number(l.hitCost).toFixed(4)} hitShare=${hitShare}`,
        `miss=${l.miss} missP=${cost.pricing.cacheMissPerMillion} missCost=${Number(l.missCost).toFixed(4)} missShare=${pct(l.missCost)}`,
        `out=${l.output} outP=${cost.pricing.outputPerMillion} outCost=${Number(l.outputCost).toFixed(4)} outShare=${pct(l.outputCost)} total=${total.toFixed(4)}`,
        `[detail.context] ctx=${ctx} level=${level} note=${ctxNote}`,
        `[detail.session] turns=${cum.turns || 0} cumCost=${Number(cum.totalCost || 0).toFixed(4)} saved=${Number(cum.saved || 0).toFixed(4)} savedRate=${savedRate.toFixed(1)}`,
        `[detail.advice] strong=${strong} hint=避免读取大文件；单文件 >300 行切片`,
      ].join('\n'),
    )
  }
}
