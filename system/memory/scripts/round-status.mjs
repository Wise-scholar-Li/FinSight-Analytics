#!/usr/bin/env node
/**
 * @file round-status.mjs
 * @brief 每轮 TUI「工作流 / 技能 / 记忆体 / 闸门 / 产物」块的数据装配（取数，不替代渲染）
 *
 * @details
 *   问题（2026-11-12 用户实测）：技能路由 10,079 条建议 / 12 次真实调用；记忆体 brief 已存在
 *   但 TUI 无一行显示 → 「只建议不执行 + 用了不可见」。本脚本把 4 类状态压成 4 行机读输出，
 *   让 AI **填块不手写状态**（闸门 / 产物 由本轮实际执行结果补）。
 *
 *   输出（固定 4 行）：
 *     [status.phase] phase=Sx task=… set_by=… at=…
 *     [status.memory] brief=NNNtok facts=N prefs=N scenes=N hit=N debts=N retrieve=N states=… injected=yes|no proof=hit|miss(标记)
 *     [status.skill] suggest=<skill|none> source=<phase:Sx|route> calls=N last=<date|none> state=<skill:五态> code=<CODE>
 *     [status.hint] 未调原因码：NO_MATCH / NO_TRIGGER / PHASE_MISMATCH / HOST_NO_HOOK / MANUAL_SKIP / REJECTED / LOAD_FAILED / EXECUTION_FAILED / OTHER
 *
 *   **v1.1（2026-11-13）**：`INJECTED` 不再只看 `injection-events.jsonl`（落盘 ≠ 注入），
 *   改为调 `context-proof.mjs --marker` 在真实会话消息里反查；查不到则 `injected=no` 并给 `proof=miss`。
 *
 * @usage node 07-memory/scripts/round-status.mjs [--project 10-project-govlab] [--goal "目标"]
 * @exitcode 0 成功 ｜ 2 参数/路径错误
 * @author AI（opencode）
 * @version 1.1
 * @date 2026-11-13
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROFILE } from './lib/profile.mjs'

/** 脚本目录 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const ROOT = resolve(HERE, '..', '..', '..')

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
const projectArg = argOf(argv, 'project') || PROFILE.office
const projectDir = resolve(ROOT, projectArg)
const goal = argOf(argv, 'goal') || ''
if (!existsSync(projectDir)) {
  console.error(`[round-status] 项目不存在：${projectDir}`)
  process.exit(2)
}

/** 子进程跑 node 脚本并取 stdout（失败返回空串，不抛） */
function runNode(script, args) {
  try {
    return execFileSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000 })
  } catch {
    return ''
  }
}

// 1) 阶段投影 + **派生阶段**（`92` 三轮追问：不能长期靠人工写 phase.json）
let phase = '?'
let task = '?'
let setBy = '?'
let at = '?'
try {
  const p = JSON.parse(readFileSync(join(ROOT, '.opencode/state/phase.json'), 'utf8'))
  phase = p.phase || '?'
  task = p.task || 'null'
  setBy = p.set_by || 'null'
  at = p.at || '?'
} catch {
  /* 缺文件按 ? 显示 */
}

/** 从 `02` 派生当前任务与阶段建议（不改 phase.json，只读） */
let activeTask = 'none'
let derivedStage = '-'
try {
  const req = readFileSync(join(projectDir, PROFILE.requirements), 'utf8')
  for (const chunk of req.split(/^### /m)) {
    const m = chunk.match(/`(AI-OS-T\d+)`/)
    if (!m) continue
    const body = chunk.split('\n').slice(1).join('\n')
    if (/status\s*:\s*active/i.test(body)) {
      activeTask = m[1]
      derivedStage = /V1\s*草案|待冻结|待签/.test(body) ? 'WAITING_HUMAN' : 'S1+'
      break
    }
  }
} catch {
  /* 读不到按 none */
}
const projection = activeTask === 'none' ? 'NO_ACTIVE' : task === 'null' || activeTask !== task ? 'STALE' : 'OK'

// 2) 记忆体简报（取计数，不重复渲染正文）
const briefOut = runNode(join(HERE, 'memory-brief.mjs'), ['--project', projectArg, ...(goal ? ['--goal', goal] : [])])
const mem = { facts: 0, prefs: 0, scenes: 0, debts: 0, tok: 0 }
{
  const m = briefOut.match(/facts=(\d+) prefs=(\d+) scenes=(\d+) debts=(\d+)/)
  if (m) {
    mem.facts = Number(m[1])
    mem.prefs = Number(m[2])
    mem.scenes = Number(m[3])
    mem.debts = Number(m[4])
  }
  const t = briefOut.match(/≈ (\d+) tok/)
  if (t) mem.tok = Number(t[1])
}

// 场景命中数（简报里 "·命中n" 出现的次数）
const hit = (briefOut.match(/·命中\d+/g) || []).length

// 跨层检索（T024-B）：有 goal 才检索；命中数用于记忆体状态判定（不许虚报）
let retrieve = 0
if (goal) {
  const searchOut = runNode(join(HERE, 'aios-memory-search.mjs'), [goal, '--limit', '3'])
  const m = searchOut.match(/total=(\d+)/)
  if (m) retrieve = Number(m[1])
}
const states = ['GENERATED']
if (goal) states.push('RETRIEVED')
if (retrieve > 0) states.push('MATCHED')

// 注入实证（v1.1 · `92 §四.4`）：事件账只证明「包已落盘」；INJECTED 须在真实会话消息里反查到标记
// 回溯最近 5 个包（当轮新建的包此时尚未进入会话，直接判 miss 会造成假阴性）
let injected = 'no'
let proofLine = 'proof=-'
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/injection-events.jsonl'), 'utf8').trim().split(/\r?\n/)
  const recent = rows
    .slice(-5)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter((e) => e && e.marker)
    .reverse()
  let hit = null
  for (const e of recent) {
    const out = runNode(join(HERE, 'context-proof.mjs'), ['--marker', e.marker])
    const m = out.match(/marker=(\S+) hits=(\d+)/)
    if (m && Number(m[2]) > 0) {
      hit = { marker: m[1], n: m[2] }
      break
    }
  }
  if (hit) {
    injected = 'yes'
    states.push('INJECTED')
    proofLine = `proof=hit(${hit.marker}×${hit.n})`
  } else if (recent.length) {
    proofLine = `proof=miss(${recent[0].marker})`
  } else {
    proofLine = 'proof=no-marker（事件账无注入标记）'
  }
} catch {
  /* 无事件文件按 no */
}

// 3) 技能建议（skill-route 只给建议，不执行）
const routeOut = runNode(join(ROOT, '.opencode/lib/skill-route.mjs'), goal ? [goal] : [])
const suggestLine = (routeOut.split(/\r?\n/).find((l) => l.startsWith('建议：')) || '').replace('建议：', '').trim()
const suggest = /无匹配/.test(suggestLine) ? 'none' : (suggestLine.match(/`?([a-z0-9-]+)`?/i) || [])[1] || 'none'
const source = suggest === 'none' ? 'route' : `phase:${phase}`

// 4) 真实调用记录（skill-call-*.json）
let calls = 0
let last = 'none'
try {
  const dir = join(ROOT, '.opencode/state')
  const files = readdirSync(dir).filter((f) => /^skill-call-.*\.json$/.test(f))
  calls = files.length
  const times = files.map((f) => statSync(join(dir, f)).mtimeMs)
  if (times.length) last = new Date(Math.max(...times)).toISOString().slice(0, 10)
} catch {
  /* 目录缺失按 0 */
}

// 最近一次调用记录的状态（五态链 · `92 §三`）：账本混有 suggest 建议行，只认 event=call
let lastState = 'none'
let lastCode = ''
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/skill-router.jsonl'), 'utf8').trim().split(/\r?\n/)
  for (let i = rows.length - 1; i >= 0; i--) {
    const rec = JSON.parse(rows[i])
    if (rec && rec.event === 'call') {
      lastState = `${rec.skill}:${rec.state || 'UNKNOWN'}`
      lastCode = rec.code || ''
      break
    }
  }
} catch {
  /* 无账本按 none */
}

/** 未调原因码（确定性推导，不猜；账本有真值优先用真值；已调用则无原因码 → `-`） */
const code = lastCode || (lastState !== 'none' ? '-' : suggest === 'none' ? 'NO_MATCH' : calls === 0 ? 'NO_TRIGGER' : 'OTHER')

// 5) 审核费用（`requirement §1.1·需求 2`：审核会话也要进账）
// 口径 = `review-run.mjs --report`（本次 / 累积 / 总计），此处直读账本，避免每轮起子进程。
let auditCount = 0
let auditSum = 0
let auditUsd = 0
let auditSessions = 0
let auditLast = '-'
try {
  const f = join(projectDir, 'memory', 'review-runs.jsonl')
  const rows = readFileSync(f, 'utf8')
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
  const paid = rows.filter((r) => r.task && typeof r.cny === 'number')
  auditCount = paid.length
  auditSum = paid.reduce((a, r) => a + Number(r.cny || 0), 0)
  auditUsd = paid.reduce((a, r) => a + Number(r.usd || 0), 0)
  auditSessions = new Set(paid.map((r) => r.session).filter(Boolean)).size
  const lastRec = paid[paid.length - 1]
  if (lastRec) auditLast = `${String(lastRec.task).replace('AI-OS-', '')}/${lastRec.verdict}/¥${Number(lastRec.cny).toFixed(4)}`
} catch {
  /* 无审核账本按 0 */
}

console.log(`[status.phase] stage=${phase} task=${task} set_by=${setBy} at=${at} ｜ 三大维度：阶段进度=${phase} ｜ 执行状态=${derivedStage} ｜ 投影状态=${projection} ｜ 02_task=${activeTask}`)
console.log(`[status.memory] brief=${mem.tok}tok facts=${mem.facts} prefs=${mem.prefs} scenes=${mem.scenes} hit=${hit} debts=${mem.debts} retrieve=${retrieve} states=${states.join(',')} injected=${injected} ${proofLine}`)
console.log(`[status.skill] suggest=${suggest} source=${source} calls=${calls} last=${last} state=${lastState} code=${code}`)
console.log(`[status.cost] audits=${auditCount} events / ${auditCount} rounds / ${auditSessions} sessions ｜ audit_platform_usd=$${auditUsd.toFixed(6)} ｜ audit_platform_cny=¥${auditSum.toFixed(4)} ｜ basis=PLATFORM（唯一真值 · 用户 2026-11-13 裁定） ｜ last=${auditLast}`)
console.log('[status.hint] 原因码：NO_MATCH / NO_TRIGGER / PHASE_MISMATCH / HOST_NO_HOOK / MANUAL_SKIP / REJECTED / LOAD_FAILED / EXECUTION_FAILED / OTHER')
