/**
 * @file aios-context-budget.js
 * @brief 请求级上下文构成观测（T027）：在真正派发给模型的请求上，按来源统计字符与估算 tok
 *
 * @details
 *   为什么需要它（`92` 2026-11-13 §三.1 / §六）：
 *   - 上一轮的 `98% 工具输出` 是「compaction 后数据库历史」的构成，**不是请求级证据**；
 *   - `char/1.9` 是经验系数，不是 tokenizer → 只能给占比，不能当绝对值；
 *   - 只有 `session.hook("context")` 能看到**真正要发出去的** `system` / `messages` / `tools`。
 *
 *   本插件**只观测、不改写**：不 push、不删、不改 options；任何异常静默吞掉，绝不影响会话。
 *   输出：`.opencode/state/context-budget.jsonl`（每次请求一行，供 `request-breakdown` 汇总）。
 *
 *   字段：
 *     systemChars / systemParts[{key,chars}]  —— 指令来源（key 来自 metadata.experimental.instructions）
 *     msgChars{user,assistant,tool,...}       —— 历史消息按角色
 *     toolChars{read,grep,bash,...}           —— 工具输出按工具名
 *     toolsChars / toolsCount                 —— 本轮工具定义（schema）体积
 *     totalChars                              —— 以上合计（不含 tokenizer 误差）
 *
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */

import { appendFileSync } from 'node:fs'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 包/仓根（`AIOS_ROOT` 优先；独立包用启动脚本注入） */
const ROOT = process.env.AIOS_ROOT || join(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))))
/** 状态目录（随根走，不依赖插件放置位置） */
const STATE_DIR = join(ROOT, '.opencode', 'state')
/** 观测账本 */
const LOG_FILE = join(STATE_DIR, 'context-budget.jsonl')

/**
 * @brief 安全取字符串长度
 * @param {unknown} v 任意值
 * @return {number} 字符数（非字符串按 JSON 长度，失败 0）
 */
function len(v) {
  if (v == null) return 0
  if (typeof v === 'string') return v.length
  try {
    return JSON.stringify(v).length
  } catch {
    return 0
  }
}

/**
 * @brief 统计一条消息的文本/工具体积
 * @param {object} m 消息对象
 * @param {Record<string, number>} toolChars 工具输出累计（按工具名）
 * @return {number} 该消息字符数
 */
function measureMessage(m, toolChars) {
  let chars = 0
  const parts = Array.isArray(m?.parts) ? m.parts : Array.isArray(m?.content) ? m.content : []
  for (const p of parts) {
    const type = p?.type || p?.kind || 'unknown'
    if (type === 'text' || type === 'reasoning') {
      chars += len(p?.text ?? p?.content ?? p?.value)
    } else if (type === 'tool' || type === 'tool-result' || type === 'tool_result') {
      // 工具结果：优先取 content 数组里的 text，其次整体序列化
      const inner = Array.isArray(p?.state?.content) ? p.state.content : Array.isArray(p?.content) ? p.content : null
      const out = inner ? inner.map((c) => (typeof c?.text === 'string' ? c.text : len(c))).reduce((a, b) => a + b, 0) : len(p?.state ?? p?.output ?? p)
      const name = String(p?.name || p?.toolName || p?.state?.title || 'tool')
      toolChars[name] = (toolChars[name] || 0) + out
      chars += out
    } else if (type === 'tool-call' || type === 'tool_call') {
      chars += len(p?.input ?? p?.args)
    } else {
      chars += len(p)
    }
  }
  return chars
}

export default {
  id: 'aios-context-budget',

  /**
   * @brief 装载：注册 `context` 钩子（每请求一次，纯观测）
   * @param {object} ctx V2 插件上下文
   * @return {Promise<void>}
   */
  async setup(ctx) {
    // A/B 开关（默认关闭开关）：AIOS_PLUGIN_OFF 含本插件 id 时不注册任何钩子
    if (String(process.env.AIOS_PLUGIN_OFF || '').includes('aios-context-budget')) return
    if (!ctx?.session || typeof ctx.session.hook !== 'function') return
    try {
      await ctx.session.hook('context', async (event) => {
        try {
          // system：按指令来源拆分（metadata.experimental.instructions 是副本，改它无效）
          const parts = Array.isArray(event?.system) ? event.system : []
          const systemParts = []
          let systemChars = 0
          for (const p of parts) {
            const srcs = p?.metadata?.experimental?.instructions
            if (Array.isArray(srcs) && srcs.length) {
              for (const s of srcs) {
                const c = len(s?.text)
                systemChars += c
                systemParts.push({ key: String(s?.key || '?'), chars: c })
              }
            } else {
              const c = len(p?.text ?? p)
              systemChars += c
              systemParts.push({ key: 'system', chars: c })
            }
          }

          // messages：按角色 + 工具名拆分
          const msgs = Array.isArray(event?.messages) ? event.messages : []
          const msgChars = {}
          const toolChars = {}
          for (const m of msgs) {
            const role = String(m?.role || m?.type || 'unknown')
            const c = measureMessage(m, toolChars)
            msgChars[role] = (msgChars[role] || 0) + c
          }

          // tools：本轮工具定义体积
          const tools = event?.tools && typeof event.tools === 'object' ? event.tools : {}
          const toolNames = Object.keys(tools)
          const toolsChars = toolNames.reduce((a, k) => a + k.length + len(tools[k]), 0)

          const msgTotal = Object.values(msgChars).reduce((a, b) => a + b, 0)
          const toolTotal = Object.values(toolChars).reduce((a, b) => a + b, 0)
          const rec = {
            at: new Date().toISOString(),
            session_id: String(event?.sessionID || ''),
            agent: String(event?.agent || ''),
            system_chars: systemChars,
            system_parts: systemParts.slice(0, 12),
            msg_chars: msgChars,
            messages: msgs.length,
            tool_output_chars: toolTotal,
            tool_chars: Object.fromEntries(Object.entries(toolChars).sort((a, b) => b[1] - a[1]).slice(0, 10)),
            tools_count: toolNames.length,
            tools_chars: toolsChars,
            total_chars: systemChars + msgTotal + toolsChars,
          }
          appendFileSync(LOG_FILE, `${JSON.stringify(rec)}\n`, 'utf-8')

          // L1 目标对齐：把「最后一条**实质性**用户消息」的关键词写给路由插件（`99 §四` 任务相关性断点）
          const lastUser = [...msgs].reverse().find((m) => String(m?.role || '') === 'user')
          if (lastUser) {
            const text = (Array.isArray(lastUser.parts) ? lastUser.parts : Array.isArray(lastUser.content) ? lastUser.content : [])
              .map((p) => (typeof p?.text === 'string' ? p.text : ''))
              .join(' ')
              .slice(-600)
            // 入场指令（`按照 …/00-os-startup.md 执行`）不是任务目标 → 不写关键词，让路由回退到 `02 §1.1`
            const isEntry = /00-os-[a-z]+-startup\.md|^\s*按照\s/i.test(text.trim())
            const keys = new Set()
            if (!isEntry) {
              for (const w of text.toLowerCase().match(/[a-z_][a-z0-9_-]{2,}/g) || []) keys.add(w)
              for (const seg of text.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').split(' ')) {
                for (let k = 0; k + 2 <= seg.length; k++) {
                  const bi = seg.slice(k, k + 2)
                  if (/[\u4e00-\u9fa5]{2}/.test(bi)) keys.add(bi)
                }
              }
            }
            writeFileSync(
              join(STATE_DIR, 'context-goal.json'),
              JSON.stringify({ at: new Date().toISOString(), from: isEntry ? 'entry' : 'user', keys: [...keys].slice(0, 80), sample: text.slice(-120) }),
              'utf-8',
            )
          }
        } catch {
          // 观测失败不得影响请求
        }
      })
    } catch {
      // 注册失败不阻塞会话
    }
  },
}
