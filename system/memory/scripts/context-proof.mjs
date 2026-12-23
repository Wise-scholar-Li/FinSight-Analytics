#!/usr/bin/env node
/**
 * @file context-proof.mjs
 * @brief 注入实证（Context Proof）：从 OpenCode 本地 DB 读取**真实会话请求内容**，证明 Packet / 记忆 / 指令确实进入模型上下文
 *
 * @details
 *   缺口（`92 §四.4` 2026-11-13）：`injection-events.jsonl` 只证明「包已落盘」，**不等于**「包被 OpenCode 放进模型请求」。
 *   本脚本把「注入」从**自写账本**改为**可反查的外部事实**：
 *     - 数据源：`~/.local/share/opencode/opencode.db`（只读；`OPENCODE_DB_PATH` 可覆盖）
 *     - `session_message.data`：会话消息全文（= 后续每次请求的上下文前缀）
 *     - `instruction_state` / `instruction_blob`：系统指令注入的 hash 与正文
 *     - assistant 消息的 `tokens`：**请求级**明细（input / cache read / output）
 *
 *   判定口径（不虚报）：
 *     INJECTED = 标记串出现在本会话消息里（此后每条请求都携带它）
 *     CONSUMED = 标记之后有一条 assistant 消息，其正文含 `--expect` 指定的「只有包才提供」的事实串
 *     VERIFIED = INJECTED + CONSUMED + 人工确认（`--user-confirmed`），三者缺一不得标已验证
 *   `--scan <文本>`：扫描会话内文本出现位置，区分「模型正文 / 工具回显」（Skill 正文加载证据）
 *
 * @usage
 *   node 07-memory/scripts/context-proof.mjs --marker PKT-20261113120000
 *   node 07-memory/scripts/context-proof.mjs --marker PKT-x --expect "F-123" --user-confirmed
 *   node 07-memory/scripts/context-proof.mjs --session ses_xxx --tokens
 *   node 07-memory/scripts/context-proof.mjs --scan "轮次收敛 + R-V1"
 *
 * @exitcode 0 命中（或未给 marker 只做体检）｜ 1 给了 marker 但未命中 ｜ 2 参数 / DB 错误
 * @author AI（opencode）
 * @version 1.1
 * @date 2026-11-13
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 解析 `--key value`
 * @param {string[]} argv 参数
 * @param {string} key 键
 * @returns {string|null} 值
 */
function argOf(argv, key) {
  const i = argv.indexOf(`--${key}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}

const argv = process.argv.slice(2)
const wantJson = argv.includes('--json')
const marker = argOf(argv, 'marker') || ''
const expectArg = argOf(argv, 'expect') || ''
const expectFrom = argOf(argv, 'expect-from') || ''
const scanText = argOf(argv, 'scan') || ''
const requireUnique = argv.includes('--require-unique')

/**
 * 消费事实串：可由包自动提取（`--expect-from <packet>`），避免「人工挑一个恰好重合的串」自证
 * @param {string} file packet 文件路径
 * @returns {string} 首条 confirmed_memory 的正文（去掉 `F-00x` / `P-00x` 前缀）
 */
function expectFromPacket(file) {
  try {
    const t = readFileSync(file, 'utf8')
    const sec = (t.split(/^## confirmed_memory$/m)[1] || '').split(/^## /m)[0]
    const line = (sec.split(/\r?\n/).find((l) => l.trim().startsWith('- ')) || '').trim()
    return line.replace(/^-\s*/, '').replace(/^[FP]-\d+\s*/, '')
  } catch {
    return ''
  }
}
const expect = expectArg || (expectFrom ? expectFromPacket(expectFrom) : '')
const wantTokens = argv.includes('--tokens') || true
const userConfirmed = argv.includes('--user-confirmed')
const dirArg = (argOf(argv, 'dir') || 'AI-OS').replace(/\\/g, '/').replace(/\/+$/, '')
const sessionArg = argOf(argv, 'session') || 'latest'

/** DB 路径（与户部取数保持同一数据源） */
const dbPath = process.env.OPENCODE_DB_PATH || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
if (!existsSync(dbPath)) {
  console.error(`[proof] DB 不存在：${dbPath}`)
  process.exit(2)
}

/** 动态载入 node:sqlite（旧 Node 无内置 → 明确报错，不静默） */
let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  console.error('[proof] 当前 Node 无内置 node:sqlite（需 ≥22.5）')
  process.exit(2)
}

let db = null
let session = null
try {
  db = new DatabaseSync(dbPath, { readOnly: true })

  /** 选会话：显式 id 优先，否则取该目录「最近活跃且消息数 > 10」的会话（跳过 A/B、审核等一次性会话） */
  session =
    sessionArg === 'latest'
      ? db
          .prepare(
            `select * from session_v2 where directory like ?
             and (select count(*) from session_message m where m.session_id = session_v2.id) > 10
             order by time_updated desc limit 1`,
          )
          .get(`%${dirArg}%`)
      : db.prepare('select * from session_v2 where id = ?').get(sessionArg)
  if (!session) {
    console.error(`[proof] 未找到会话（dir=${dirArg} id=${sessionArg}）`)
    process.exit(2)
  }

  const sid = session.id
  const msgs = db
    .prepare('select id, type, seq, time_created, data from session_message where session_id = ? order by seq asc')
    .all(sid)

  // ---------- 1) 系统指令注入（hash + 正文体积） ----------
  const instState = db.prepare('select * from instruction_state where session_id = ? order by epoch_start desc limit 1').get(sid)
  const instKeys = []
  if (instState) {
    const cur = JSON.parse(instState.current_values || '{}')
    for (const [key, hash] of Object.entries(cur)) {
      const blob = db.prepare('select length(value) n from instruction_blob where hash = ?').get(hash)
      instKeys.push({ key, hash: String(hash).slice(0, 12), chars: blob ? Number(blob.n) : 0 })
    }
  }
  const instChars = instKeys.reduce((a, b) => a + b.chars, 0)

  // ---------- 2) marker 命中（INJECTED） ----------
  let hits = []
  let consumedSeq = null
  if (marker) {
    const esc = marker.replace(/'/g, "''")
    hits = db
      .prepare(`select id, type, seq, time_created, data from session_message where session_id = ? and instr(data, '${esc}') > 0 order by seq asc`)
      .all(sid)
    if (expect) {
      // 消费判定（严格）：基准 = **首次**命中（真正注入点）；且只认 assistant 的**正文/推理**，
      // 不认工具输出（包本身的工具回显不算「模型用了它」）。
      const firstSeq = hits.length ? Number(hits[0].seq) : -1
      const cands = db
        .prepare("select seq, data from session_message where session_id = ? and type = 'assistant' and seq > ? order by seq asc")
        .all(sid, firstSeq)
      for (const c of cands) {
        let d = null
        try {
          d = JSON.parse(c.data)
        } catch {
          continue
        }
        const own = (d?.content || []).filter((p) => p && p.type === 'text')
        if (own.some((p) => String(p.text || '').includes(expect))) {
          consumedSeq = Number(c.seq)
          break
        }
      }
    }
  }

  // ---------- 2b) 文本扫描（正文 / 工具输出分离）----------
  // 用途（`92 §四.1`）：证明 Skill 正文、记忆片段等**真的出现在会话内容里**，并区分
  // 「模型自己写的」与「工具回显的」——两者证据强度不同，不得混为一谈。
  let scan = null
  if (scanText) {
    const where = []
    let total = 0
    for (const m of msgs) {
      let d = null
      try {
        d = JSON.parse(m.data)
      } catch {
        continue
      }
      for (const p of d?.content || []) {
        if (!p) continue
        const t = String(p.text || '')
        if (t.includes(scanText)) {
          total++
          where.push(`${p.type}@${m.seq}`)
        }
        if (p.type === 'tool') {
          const out = (p.state?.content || []).map((c) => String(c.text || '')).join('')
          if (out.includes(scanText)) {
            total++
            where.push(`tool-output:${p.name}@${m.seq}`)
          }
        }
      }
    }
    scan = { text: scanText.slice(0, 40), hits: total, where: where.slice(0, 12) }
  }

  // ---------- 2c) 独有性校验（`92` 审核 `ISSUE-T025-02`）----------
  // 事实串若也存在于系统指令里（`instruction_blob`），就无法证明「模型是从包得到它」→ 不得判 CONSUMED。
  let unique = null
  if (expect) {
    try {
      const blobs = db.prepare('select value from instruction_blob').all()
      unique = !blobs.some((b) => String(b.value || '').includes(expect))
    } catch {
      unique = null
    }
  }

  // ---------- 3) 请求级 token 明细（最近 3 条 assistant） ----------
  const reqs = []
  for (const m of msgs) {
    if (m.type !== 'assistant') continue
    let d = null
    try {
      d = JSON.parse(m.data)
    } catch {
      continue
    }
    if (!d || !d.tokens) continue
    const t = d.tokens
    reqs.push({
      seq: Number(m.seq),
      at: new Date(Number(m.time_created)).toISOString().slice(11, 19),
      input: Number(t.input || 0),
      cacheRead: Number(t.cache?.read || 0),
      output: Number(t.output || 0),
      cost: Number(d.cost || 0),
    })
  }
  const lastReqs = reqs.slice(-3)

  const injected = marker ? hits.length > 0 : null
  const consumed = marker && expect ? consumedSeq !== null : null
  const verified = injected === true && consumed === true && unique === true && userConfirmed

  if (wantJson) {
    console.log(
      JSON.stringify(
        {
          session: { id: sid, dir: session.directory, messages: msgs.length, tokensInput: session.tokens_input, cacheRead: session.tokens_cache_read },
          instructions: { keys: instKeys, chars: instChars },
          marker: { value: marker, hits: hits.length, seqs: hits.map((h) => Number(h.seq)), consumedSeq, expect, unique },
          scan,
          requests: lastReqs,
          verdict: { INJECTED: injected, CONSUMED: consumed, VERIFIED: verified },
        },
        null,
        1,
      ),
    )
    process.exit(injected === false ? 1 : 0)
  }

  console.log(`[proof.db] path=${dbPath} ok`)
  console.log(
    `[proof.session] session=${sid} dir=${session.directory} messages=${msgs.length} tokens_input=${session.tokens_input} cache_read=${session.tokens_cache_read}`,
  )
  console.log(`[proof.instructions] keys=${instKeys.length} chars=${instChars} epoch=${instState ? instState.epoch_start : '?'}`)
  for (const k of instKeys) console.log(`  - ${k.key} hash=${k.hash} chars=${k.chars}`)
  if (!marker) {
    console.log('[proof.marker] 未给 --marker（仅体检；注入判定需标记串）')
  } else {
    console.log(`[proof.marker] marker=${marker} hits=${hits.length} seqs=${hits.map((h) => Number(h.seq)).join(',') || '-'}`)
    console.log(`[proof.marker.types] ${hits.map((h) => `${h.type}@${h.seq}`).join(' ') || '-'}`)
    if (expect) console.log(`[proof.consume] expect=${expect} consumed_seq=${consumedSeq ?? '-'} unique=${unique === null ? '?' : unique ? 'yes' : 'no（该串也在系统指令内 → 不得判 CONSUMED）'}`)
  }
  if (scan) {
    console.log(`[proof.scan] text=${scan.text} hits=${scan.hits} where=${scan.where.join(' ') || '-'}`)
  }
  if (wantTokens && lastReqs.length) {
    for (const r of lastReqs) {
      console.log(`[proof.request] seq=${r.seq} at=${r.at} input=${r.input} cache_read=${r.cacheRead} output=${r.output} cost=¥${r.cost.toFixed(6)}`)
    }
  }
  const yn = (v) => (v === null ? '?' : v ? 'yes' : 'no')
  console.log(`[proof.verdict] INJECTED=${yn(injected)} CONSUMED=${yn(consumed)} UNIQUE=${yn(unique)} VERIFIED=${verified ? 'yes' : 'no（需 unique=yes + --user-confirmed）'}`)
  if (requireUnique && unique === false) process.exit(1)
  process.exit(injected === false ? 1 : 0)
} catch (e) {
  console.error(`[proof] 读取失败：${String(e && e.message)}`)
  process.exit(2)
} finally {
  try {
    db?.close()
  } catch {
    /* 关闭失败不影响结论 */
  }
}
