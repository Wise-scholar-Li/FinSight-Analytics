/**
 * @file aios-context-router.js
 * @brief Brief 自动路由（T027 · P0）：工具输出超过阈值时，自动替换为「相关片段 + 行号 + 可恢复指针」
 *
 * @details
 *   问题（`92` 2026-11-13 §二）：三个 brief 工具能力已验证，但**覆盖率只有 0.5%~3.4%** ——
 *   压缩率再高，不被调用就没有收益。规则句依赖自觉，不可靠。
 *
 *   机制（V2 插件钩子，**不改宿主、不改内置工具**）：
 *     `ctx.tool.hook("execute.after", event => …)` —— 官方文档：「Inspect successful results or failures
 *     after execution」，`event.result` 可替换。因此可以在**结果进入上下文之前**做一次路由：
 *       1. 仅当 `status === "completed"` 且输出字符数 > `THRESHOLD`（默认 6,000）才处理；
 *       2. 抽取「相关块」：以当前任务目标（`02 §1.1` 的需求文本）为关键词，命中段落带 `L起-止`；
 *       3. 始终保留：首 15 行 + 末 15 行 + 错误/失败行（失败证据不丢）；
 *       4. 全文落 `.opencode/state/router-cache/<sha1>.txt`，简报里给路径与 `sha1`（可恢复）；
 *       5. 任何异常 → **原样放行**（绝不因为路由失败而丢结果）。
 *
 *   幂等：同一 `sha1` 只写一次缓存；已是简报（含 `router-cache` 字样）的输出不再二次处理。
 *   观测：每次路由写 `.opencode/state/context-router.jsonl`（tool / in / out / 节省比 / sha）。
 *
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（plugins/ → .opencode/ → root） */
const ROOT = process.env.AIOS_ROOT || join(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))))
const STATE = join(ROOT, '.opencode/state')
const CACHE = join(STATE, 'router-cache')
const LOG = join(STATE, 'context-router.jsonl')
/** 钩子探针账本（`T029-R1`：实测 `chat.message` 是否触发，决定 `round_id` 取值源） */
const PROBE = join(STATE, 'hook-probe.jsonl')
/** 当前轮次快照（`T029` 正向①：`round_id`） */
const ROUND = join(STATE, 'current-round.json')

/**
 * @brief 采集当前轮次标识（正向① 取值源）
 *        = `session.hook('context')` 中**最后一条 user 消息**的 `info.id`
 *        实测依据：`chat.message` 无命名空间（`chat.message:no-namespace`，不可注册）；
 *        `tool.execute.before` 的 `messageID` 属**助手消息**级，一轮内多次调用值不同 → 不能当轮次
 * @param {object} ev context 钩子事件
 * @return {void}
 */
function captureRound(ev) {
  try {
    const msgs = Array.isArray(ev?.messages) ? ev.messages : []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info = msgs[i]?.info || msgs[i] || {}
      if (String(info.role || '') !== 'user' || !info.id) continue
      if (!existsSync(STATE)) mkdirSync(STATE, { recursive: true })
      writeFileSync(
        ROUND,
        JSON.stringify({ at: new Date().toISOString(), sessionID: String(info.sessionID || ev?.sessionID || ''), round_id: String(info.id) }),
        'utf8',
      )
      return
    }
  } catch {
    /* 采集失败不影响主流程 */
  }
}

/**
 * @brief 读取轮次快照（工具钩子内用，避免重复扫消息）
 * @return {{round_id:string, sessionID:string}}
 */
function currentRound() {
  try {
    return JSON.parse(readFileSync(ROUND, 'utf8'))
  } catch {
    return { round_id: '', sessionID: '' }
  }
}

/**
 * @brief 记录一次钩子触发（只记字段名与可见 ID，不记内容）
 * @param {string} hook 钩子名
 * @param {object} ev 事件对象
 * @return {void}
 */
function logProbe(hook, ev) {
  try {
    if (!existsSync(STATE)) mkdirSync(STATE, { recursive: true })
    const row = {
      at: new Date().toISOString(),
      hook,
      keys: Object.keys(ev || {}).slice(0, 14),
      sessionID: String(ev?.sessionID || ''),
      messageID: String(ev?.messageID || ''),
      callID: String(ev?.callID || ''),
    }
    appendFileSync(PROBE, `${JSON.stringify(row)}\n`, 'utf8')
  } catch {
    /* 探针失败不影响主流程 */
  }
}

/**
 * @brief 注册钩子探针（`chat.message` 是轮次级标识的唯一来源，须实测能否触发）
 * @param {object} ctx V2 插件上下文
 * @return {Promise<string[]>} 注册结果
 */
async function probeHooks(ctx) {
  const out = []
  try {
    if (ctx?.chat && typeof ctx.chat.hook === 'function') {
      await ctx.chat.hook('message', (ev) => logProbe('chat.message', ev))
      out.push('chat.message:registered')
    } else {
      out.push('chat.message:no-namespace')
    }
  } catch (e) {
    out.push(`chat.message:failed:${String(e?.message ?? e).slice(0, 60)}`)
  }
  try {
    if (ctx?.session && typeof ctx.session.hook === 'function') {
      await ctx.session.hook('context', (ev) => captureRound(ev))
      out.push('session.context:registered')
    }
  } catch (e) {
    out.push(`session.context:failed:${String(e?.message ?? e).slice(0, 60)}`)
  }
  try {
    if (ctx?.tool && typeof ctx.tool.hook === 'function') {
      await ctx.tool.hook('execute.before', (ev) => logProbe('tool.execute.before', ev))
      out.push('tool.execute.before:registered')
    }
  } catch (e) {
    out.push(`tool.execute.before:failed:${String(e?.message ?? e).slice(0, 60)}`)
  }
  return out
}
const TRACE = join(STATE, 'read-trace.jsonl')
/** 去重指纹表（`tool::target::sha` → 首次记录），用于判 `dup_of` */
const SEEN = join(STATE, 'read-trace-seen.json')
const REQ_FILE = join(ROOT, (() => {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'system', 'project', 'profile.json'), 'utf8'))
    const office = raw.office || '10-project-govlab'
    const abbrev = raw.abbrev || 'os'
    return `${office}/${raw.requirements || `02-${abbrev}-requirements.md`}`
  } catch {
    return '10-project-govlab/02-os-requirements.md'
  }
})())

/** 触发阈值（字符）：低于此值不值得路由（固定头部开销） */
const THRESHOLD = 6000
/** 简报预算（字符） */
const BUDGET = 2400
/** 首/尾保底行数 */
const HEAD_LINES = 15
const TAIL_LINES = 15

/**
 * @brief 取当前任务目标关键词（`02 §1.1` 需求段；按 mtime 缓存，失败返回空集）
 * @return {Set<string>} 关键词
 */
let cacheGoal = { mtime: 0, keys: new Set() }
function goalKeys() {
  // 优先：`context-budget` 插件写入的「最后一条用户消息」关键词（L1 目标对齐，`99 §四`）
  try {
    const g = JSON.parse(readFileSync(join(STATE, 'context-goal.json'), 'utf8'))
    const ageMin = (Date.now() - new Date(g.at).getTime()) / 60000
    if (ageMin >= 0 && ageMin < 120 && Array.isArray(g.keys) && g.keys.length) return new Set(g.keys)
  } catch {}
  // 兜底：`02 §1.1` 需求段
  try {
    const st = statSync(REQ_FILE).mtimeMs
    if (cacheGoal.mtime === st) return cacheGoal.keys
    const text = readFileSync(REQ_FILE, 'utf8')
    const i = text.indexOf('### 需求：')
    const seg = i >= 0 ? text.slice(i, i + 1200) : text.slice(0, 1200)
    const keys = new Set()
    const low = seg.toLowerCase()
    for (const w of low.match(/[a-z_][a-z0-9_-]{2,}/g) || []) keys.add(w)
    for (const part of low.replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').split(' ')) {
      for (let k = 0; k + 2 <= part.length; k++) {
        const bi = part.slice(k, k + 2)
        if (/[\u4e00-\u9fa5]{2}/.test(bi)) keys.add(bi)
      }
    }
    cacheGoal = { mtime: st, keys }
    return keys
  } catch {
    return new Set()
  }
}

/**
 * @brief 把结果内容归一为纯文本
 * @param {unknown} content `event.result.content`
 * @returns {string} 文本
 */
function toText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : String(c?.text ?? JSON.stringify(c)))).join('\n')
  }
  return ''
}

/**
 * @brief 按原结构回写 content
 * @param {unknown} original 原 content
 * @param {string} text 新文本
 * @returns {unknown} 同形内容
 */
function keepShape(original, text) {
  if (typeof original === 'string') return text
  if (Array.isArray(original)) return [{ type: 'text', text }]
  return text
}

/**
 * @brief 抽块 + 打分（段落级；保留行号）
 * @param {string} text 全文
 * @param {Set<string>} keys 关键词
 * @returns {Array<{a:number,b:number,text:string,n:number}>} 命中块
 */
function pickBlocks(text, keys) {
  const lines = text.split(/\r?\n/)
  const blocks = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) {
      if (cur) {
        blocks.push(cur)
        cur = null
      }
      continue
    }
    if (!cur) cur = { a: i + 1, b: i + 1, text: lines[i] }
    else {
      cur.b = i + 1
      cur.text += `\n${lines[i]}`
    }
  }
  if (cur) blocks.push(cur)
  const scored = blocks.map((b) => {
    const low = b.text.toLowerCase()
    let n = 0
    for (const k of keys) if (low.includes(k)) n++
    return { ...b, n }
  })
  return scored.filter((b) => b.n > 0).sort((x, y) => y.n - x.n)
}

/**
 * @brief 生成简报
 * @param {object} p 参数
 * @returns {{text:string, kept:number, savings:number}} 简报
 */
function buildBrief(p) {
  const { tool, text, keys, sha } = p
  const lines = text.split(/\r?\n/)
  const hits = pickBlocks(text, keys)
  const errLines = []
  for (let i = 0; i < lines.length && errLines.length < 10; i++) {
    if (/\b(error|failed|FAIL|exception|Traceback|fatal|panic|denied|timeout)\b|错误|失败|异常|超时/.test(lines[i])) {
      errLines.push(`L${i + 1}: ${lines[i].trim().slice(0, 200)}`)
    }
  }
  const L = []
  L.push(`## 🧭 router · ${tool}（原 ${text.length} 字符 / ${lines.length} 行，已按任务目标裁剪）`)
  L.push(`- 全文：\`.opencode/state/router-cache/${sha}.txt\`（sha1 \`${sha}\`）`)
  // R3 溯源字段（`T028-R3`）：摘要必须能回到原文的哪一段
  const pushed = []
  const tailStart = Math.max(1, lines.length - TAIL_LINES + 1)
  L.push(
    `- 溯源：\`source_hash=${sha}\` · \`total_lines=${lines.length}\` · \`total_chars=${text.length}\` · \`evidence_range={{EVID}}\` · \`loaded_range=L1-${Math.min(HEAD_LINES, lines.length)}+L${tailStart}-${lines.length}\` · \`restore=router-cache/${sha}.txt\``,
  )
  if (errLines.length) {
    L.push('')
    L.push('### ❌ 错误/失败行')
    for (const e of errLines) L.push(`- ${e}`)
  }
  let used = L.join('\n').length
  if (hits.length) {
    L.push('')
    L.push('### 🎯 命中片段')
    for (const h of hits) {
      if (used >= BUDGET) break
      const body = h.text.length > 700 ? `${h.text.slice(0, 700)}…` : h.text
      L.push(`#### L${h.a}-${h.b}`)
      L.push(body)
      pushed.push(`L${h.a}-${h.b}`)
      used += body.length
    }
  } else {
    L.push('')
    L.push('- 结果：**MISS**（未命中任务关键词；仅给首尾与错误行，未编造摘要）')
  }
  L.push('')
  L.push(`### ⏹ 首 ${HEAD_LINES} 行`)
  L.push('```')
  L.push(lines.slice(0, HEAD_LINES).join('\n'))
  L.push('```')
  L.push(`### ⏹ 末 ${TAIL_LINES} 行`)
  L.push('```')
  L.push(lines.slice(Math.max(0, lines.length - TAIL_LINES)).join('\n'))
  L.push('```')
  L.push('')
  L.push(`> 需要原文：用 read 打开上面缓存文件（或 read 工具带 offset/limit 重读原文件）。`)
  const out = L.join('\n').replace('{{EVID}}', pushed.length ? pushed.join(',') : 'none')
  return {
    text: out,
    kept: hits.length,
    savings: text.length - out.length,
    meta: {
      source_hash: sha,
      total_lines: lines.length,
      total_chars: text.length,
      evidence_range: pushed.length ? pushed.join(',') : 'none',
      loaded_range: `L1-${Math.min(HEAD_LINES, lines.length)}+L${tailStart}-${lines.length}`,
      kept: hits.length,
    },
  }
}

/**
 * @brief 写一行观测账（失败静默）
 * @param {object} rec 记录
 * @return {void}
 */
function log(rec) {
  try {
    appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...rec })}\n`, 'utf8')
  } catch {}
}

/**
 * @brief 记录一次工具读取（`T028-R1` 读取审计基线 · 与是否路由无关，一律记录）
 * @param {object} event `execute.after` 事件
 * @return {void}
 */
function traceRead(event) {
  try {
    const tool = String(event?.tool || '')
    if (!['read', 'grep', 'glob', 'list', 'shell', 'webfetch'].includes(tool)) return
    const inp = event?.input || {}
    const target = String(inp.filePath || inp.path || inp.pattern || inp.command || inp.url || '')
    const text = toText(event?.result?.content)
    // 指纹取前 200k 字符 + 长度，避免超大输出拖慢钩子；空结果也计算（保证七字段永不为空）
    const sha = createHash('sha1').update(`${text.length}:${text.slice(0, 200000)}`).digest('hex').slice(0, 12)
    const key = `${tool}::${target}::${sha}`
    if (!existsSync(STATE)) mkdirSync(STATE, { recursive: true })
    let seen = {}
    try {
      seen = JSON.parse(readFileSync(SEEN, 'utf8'))
    } catch {
      seen = {}
    }
    const first = seen[key]
    // `T030-R3`：shell / grep 命令里的文件路径也入账（补通道盲区；历史行不改、不新增插件）
    const reads = (() => {
      if (tool === 'read') return target ? [target] : []
      if (tool !== 'shell' && tool !== 'grep') return []
      const found = String(target).match(/[\w./\\:-]+\.(?:md|json|jsonl|mjs|js|ts|log|txt|cmd|ps1|ya?ml)/g) || []
      // `ISSUE-T030-04`：只保留带路径分隔符的词元（滤掉 `console.log` 这类标识符噪声）
      return [...new Set(found.filter((t) => t.includes('/') || t.includes('\\')))].slice(0, 8)
    })()
    const row = {
      at: new Date().toISOString(),
      session: String(event?.sessionID || event?.sessionId || event?.session?.id || ''),
      tool,
      target,
      sha,
      chars: text.length,
      lines: text ? text.split('\n').length : 0,
      source: 'model_tool',
      status: String(event?.status || ''),
      round_id: currentRound().round_id,
      reads,
      partial: inp.offset != null || inp.limit != null ? `offset=${inp.offset ?? ''} limit=${inp.limit ?? ''}` : '',
      dup_of: first ? String(first.at || '') : '',
    }
    appendFileSync(TRACE, `${JSON.stringify(row)}\n`, 'utf8')
    if (!first) {
      seen[key] = { at: row.at, tool, target, chars: row.chars }
      const keys = Object.keys(seen)
      // 上限 500 条：超出丢最旧（保持文件可控）
      if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete seen[k]
      writeFileSync(SEEN, JSON.stringify(seen), 'utf8')
    }
  } catch (e) {
    log({ event: 'trace-failed', reason: String(e?.message ?? e).slice(0, 120) })
  }
}

/**
 * @brief 回写「被路由压缩」记录（`T028-R3` · `source=hook_inject`，不参与重复判定）
 * @param {object} p 参数
 * @return {void}
 */
function traceRoute(p) {
  try {
    const { event, tool, target, sha, outText, meta } = p
    const row = {
      at: new Date().toISOString(),
      session: String(event?.sessionID || event?.sessionId || event?.session?.id || ''),
      tool,
      target,
      sha,
      chars: outText.length,
      lines: outText.split('\n').length,
      source: 'hook_inject',
      status: 'completed',
      partial: '',
      dup_of: '',
      linked_sha: sha,
      evidence_range: meta?.evidence_range || '',
      loaded_range: meta?.loaded_range || '',
    }
    appendFileSync(TRACE, `${JSON.stringify(row)}\n`, 'utf8')
  } catch (e) {
    log({ event: 'trace-route-failed', reason: String(e?.message ?? e).slice(0, 120) })
  }
}

export default {
  id: 'aios-context-router',

  /**
   * @brief 装载：注册 `execute.after`，对超大工具输出做自动路由
   * @param {object} ctx V2 插件上下文
   * @return {Promise<void>}
   */
  async setup(ctx) {
    // A/B 开关（默认关闭开关）：AIOS_PLUGIN_OFF 含本插件 id 时不注册任何钩子
    if (String(process.env.AIOS_PLUGIN_OFF || '').includes('aios-context-router')) {
      log({ event: 'disabled-by-env', env: 'AIOS_PLUGIN_OFF' })
      return
    }
    if (!ctx?.tool || typeof ctx.tool.hook !== 'function') {
      log({ event: 'no-tool-hook' })
      return
    }
    try {
      // `T029-R1` 探针：实测 `chat.message`（轮次级 messageID）与 `tool.execute.before` 是否真触发
      const probed = await probeHooks(ctx)
      log({ event: 'probe-registered', hooks: probed })
      await ctx.tool.hook('execute.after', (event) => {
        try {
          traceRead(event)
          if (event?.status !== 'completed') return
          const tool = String(event.tool || '')
          if (!['read', 'webfetch', 'shell', 'grep'].includes(tool)) return
          // 恢复入口保护：显式读缓存/显式区间的调用不再二次裁剪（否则原文永远取不回）
          const inp = event.input || {}
          const target = String(inp.filePath || inp.path || inp.command || '')
          if (/router-cache|read-cache|shell-cache|webfetch-cache|history-cache/.test(target)) return
          if (inp.offset != null || inp.limit != null) return
          const content = event.result?.content
          const text = toText(content)
          if (!text || text.length < THRESHOLD) return
          if (text.includes('router-cache/')) return // 已是简报，避免二次处理
          const sha = createHash('sha1').update(text).digest('hex').slice(0, 12)
          if (!existsSync(CACHE)) mkdirSync(CACHE, { recursive: true })
          const full = join(CACHE, `${sha}.txt`)
          if (!existsSync(full)) writeFileSync(full, text, 'utf8')
          const brief = buildBrief({ tool, text, keys: goalKeys(), sha })
          if (brief.text.length >= text.length * 0.8) return // 收益不足则不动
          event.result = { ...event.result, content: keepShape(content, brief.text) }
          // R3：元数据落 sidecar + 向读追踪回写「被路由压缩」标记（source=hook_inject）
          try {
            writeFileSync(join(CACHE, `${sha}.json`), JSON.stringify(brief.meta), 'utf8')
          } catch {}
          traceRoute({ event, tool, target, sha, outText: brief.text, meta: brief.meta })
          log({ event: 'routed', tool, in: text.length, out: brief.text.length, kept: brief.kept, savings: brief.savings, sha })
        } catch (e) {
          log({ event: 'route-failed', reason: String(e?.message ?? e).slice(0, 120) })
        }
      })
      log({ event: 'registered', hook: 'execute.after', threshold: THRESHOLD, budget: BUDGET })
    } catch (e) {
      log({ event: 'register-failed', reason: String(e?.message ?? e).slice(0, 120) })
    }
  },
}
