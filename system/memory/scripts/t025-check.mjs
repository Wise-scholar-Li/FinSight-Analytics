#!/usr/bin/env node
/**
 * @file t025-check.mjs
 * @brief T025 真实上下文使用验收（可重复断言：注入实证 / 技能五态 / 请求级 token / 不虚报负对照）
 *
 * @details
 *   目的（`92 §六` 最终验收表 + `§七` 四类原始证据）：把「Memory 真注入 / Skill 真调用 / Workflow 证据 /
 *   Token 请求级明细」变成**可重复执行的断言**，而不是一轮口头结论。
 *
 *   断言清单（P = 必过，N = 负对照）：
 *     P1  DB 可读 + 会话定位成功 + 消息数 > 0
 *     P2  系统指令注入可证：keys=5 且 core/instructions 字符数 > 10000
 *     P3  请求级 token 明细可读（最近 assistant 含 cache_read > 0）
 *     P4  上下文包带注入标记，且事件账含同一 marker
 *     P5  `injection-events` 的 marker 在**真实会话消息**里可反查（INJECTED=yes）
 *     P6  `--expect` 指定的事实串出现在标记之后的 assistant 消息里（CONSUMED=yes）
 *     P7  技能账本含五态 `state` 字段，且取值 ∈ {DISCOVERED,SELECTED,LOADED,EXECUTED,RESULT_USED}
 *     P8  `skill-route --state` / `--code` 非法值 exit 2（参数校验有效）
 *     P9  `round-status` 含 `proof=` 与 `state=`，且 `injected=yes` ⇔ `proof=hit`（禁自证）
 *     N1  随机标记 → `INJECTED=no`（不虚报负对照）
 *     P10 Skill 正文**真实加载**：`--scan` 命中且含 `tool-output:skill`（区分路由建议与正文进会话）
 *     P11 Agent 执行登记：账本存在 `executed_by` + `stage` + `dispatched`（路由 ≠ 执行）
 *     P12 `route.mjs --stage` 非法值 exit 2（参数校验）
 *
 * @usage node system/memory/scripts/t025-check.mjs [--project 10-project-govlab] [--expect "事实串"]
 * @exitcode 0 全过 ｜ 1 有失败 ｜ 2 参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本目录 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** AI-OS 根 */
const ROOT = resolve(HERE, '..', '..', '..')

/**
 * 解析 `--key value`
 * @param {string} key 键
 * @param {string} fallback 缺省值
 * @returns {string} 值
 */
const argOf = (key, fallback) => {
  const i = process.argv.indexOf(`--${key}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const projectArg = argOf('project', '10-project-govlab')
const expectText = argOf('expect', '')

/**
 * 跑 node 脚本，返回 { out, code }
 * @param {string} script 脚本相对路径
 * @param {string[]} args 参数
 * @returns {{out:string, code:number}} 输出与退出码
 */
function run(script, args) {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60000 })
    return { out, code: 0 }
  } catch (e) {
    return { out: String((e && e.stdout) || '') + String((e && e.stderr) || ''), code: typeof e?.status === 'number' ? e.status : 1 }
  }
}

const results = []
/**
 * 记录一条断言
 * @param {string} name 断言名
 * @param {boolean} ok 是否通过
 * @param {string} detail 证据摘要
 */
const check = (name, ok, detail) => results.push({ name, ok, detail })

// ---------- P1 / P2 / P3：DB 体检（会话 / 系统指令 / 请求级 token） ----------
const jsonRun = run('system/memory/scripts/context-proof.mjs', ['--json'])
let proof = null
try {
  proof = JSON.parse(jsonRun.out)
} catch {
  /* 解析失败按空 */
}
check('P1 DB 可读 + 会话定位', Boolean(proof?.session?.id) && proof.session.messages > 0, proof ? `${proof.session.id} msgs=${proof.session.messages}` : 'JSON 解析失败')
const instChars = Number((jsonRun.out.match(/chars": (\d+)/g) || ['0']).pop()?.replace(/\D/g, '') || 0)
const coreInst = proof?.instructions?.keys?.find((k) => k.key === 'core/instructions')
check('P2 系统指令注入可证', (proof?.instructions?.keys?.length || 0) >= 5 && (coreInst?.chars || 0) > 10000, `keys=${proof?.instructions?.keys?.length || 0} core/instructions=${coreInst?.chars || 0} chars（合计 ${proof?.instructions?.chars || instChars}）`)
const reqs = proof?.requests || []
check('P3 请求级 token 明细', reqs.length > 0 && reqs.every((r) => r.input >= 0) && reqs.some((r) => r.cacheRead > 0), reqs.length ? `seq=${reqs.map((r) => r.seq).join('/')} cache_read=${reqs.map((r) => r.cacheRead).join('/')}` : '无 token 记录')

// ---------- P4：上下文包 + 事件账 marker 一致 ----------
// 注意：先取「本次运行前」的账本尾标记（= 真正交给模型的包），再用它做 P5/P6；
// 否则本轮新建的包尚未进入会话，必然自判 miss（假失败）。
let prevMarker = ''
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/injection-events.jsonl'), 'utf8').trim().split(/\r?\n/)
  prevMarker = JSON.parse(rows[rows.length - 1]).marker || ''
} catch {
  /* 无账本按空 */
}
const pkt = run('system/memory/scripts/context-packet.mjs', ['--project', projectArg, '--goal', 'T025 注入实证', '--budget', '1500'])
const pktMarker = (pkt.out.match(/标记=(\S+)/) || [])[1] || ''
let ledgerMarker = ''
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/injection-events.jsonl'), 'utf8').trim().split(/\r?\n/)
  ledgerMarker = JSON.parse(rows[rows.length - 1]).marker || ''
} catch {
  /* 无账本按空 */
}
check('P4 包与事件账 marker 一致', Boolean(ledgerMarker) && ledgerMarker === pktMarker, `packet=${pktMarker || '-'} ledger=${ledgerMarker || '-'}`)

// ---------- P5：真实会话消息反查（注入判定） ----------
const pinnedMarker = argOf('marker', prevMarker)
const proofRun = run('system/memory/scripts/context-proof.mjs', ['--marker', pinnedMarker || 'NONE'])
check('P5 marker 在会话消息可反查', /INJECTED=yes/.test(proofRun.out), (proofRun.out.match(/\[proof\.marker\][^\n]*/) || [''])[0] || '未命中')

/**
 * 读最近 N 个注入标记（能力断言用：不把「本轮恰好没引用」误判为能力缺失）
 * @param {number} n 取几个
 * @returns {string[]} marker 列表（新→旧）
 */
function recentMarkers(n) {
  try {
    const rows = readFileSync(join(ROOT, '.opencode/state/injection-events.jsonl'), 'utf8').trim().split(/\r?\n/)
    return rows
      .slice(-n)
      .map((l) => {
        try {
          return JSON.parse(l).marker
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .reverse()
  } catch {
    return []
  }
}

// ---------- P6：消费证据（至少一个近期包的独有事实出现在其后的 assistant 正文） ----------
if (expectText) {
  let hit = ''
  for (const m of [pinnedMarker, ...recentMarkers(6)].filter(Boolean)) {
    const cRun = run('system/memory/scripts/context-proof.mjs', ['--marker', m, '--expect', expectText])
    if (/CONSUMED=yes/.test(cRun.out)) {
      hit = (cRun.out.match(/\[proof\.consume\][^\n]*/) || [''])[0]
      break
    }
  }
  check('P6 消费证据（CONSUMED）', Boolean(hit), hit.slice(0, 100) || '近期 6 个包均无正文引用')
}

// ---------- P7：技能五态账本（只认 event=call，账本同时混有 suggest 建议行） ----------
let lastSkill = null
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/skill-router.jsonl'), 'utf8').trim().split(/\r?\n/)
  for (let i = rows.length - 1; i >= 0; i--) {
    const rec = JSON.parse(rows[i])
    if (rec && rec.event === 'call') {
      lastSkill = rec
      break
    }
  }
} catch {
  /* 无账本 */
}
const CHAIN = ['DISCOVERED', 'SELECTED', 'LOADED', 'EXECUTED', 'RESULT_USED']
check('P7 技能五态 state 字段', Boolean(lastSkill?.state) && CHAIN.includes(lastSkill.state), lastSkill ? `${lastSkill.skill}:${lastSkill.state}` : '无记录')

// ---------- P8：参数校验（非法 state / code 必须 exit 2） ----------
const badState = run('.opencode/lib/skill-route.mjs', ['--record', 't025-probe', '--state', 'BOGUS'])
const badCode = run('.opencode/lib/skill-route.mjs', ['--record', 't025-probe', '--code', 'BOGUS'])
check('P8 非法 state/code 被拒', badState.code === 2 && badCode.code === 2, `state_exit=${badState.code} code_exit=${badCode.code}`)

// ---------- P9：round-status 一致性（injected 必须有 proof 支撑） ----------
const st = run('system/memory/scripts/round-status.mjs', ['--project', projectArg, '--goal', 'T025 注入实证'])
const injectedYes = /injected=yes/.test(st.out)
const proofHit = /proof=hit/.test(st.out)
check('P9 injected 与 proof 一致', st.out.includes('proof=') && st.out.includes('state=') && injectedYes === proofHit, (st.out.match(/injected=\w+ proof=\S+/) || [''])[0] || '字段缺失')

// ---------- N1：负对照（随机标记必须判 no） ----------
const nRun = run('system/memory/scripts/context-proof.mjs', ['--marker', `NEG-${randomUUID()}`])
check('N1 负对照不虚报', /INJECTED=no/.test(nRun.out) && nRun.code === 1, `exit=${nRun.code}`)

// ---------- P10：Skill 正文真实加载（区分「路由建议」与「正文进入会话」） ----------
const SKILL_PHRASE = argOf('skill-phrase', '轮次收敛 + R-V1 · 功能真源')
const scanRun = run('system/memory/scripts/context-proof.mjs', ['--scan', SKILL_PHRASE])
const scanHits = Number((scanRun.out.match(/hits=(\d+)/) || [])[1] || 0)
check('P10 Skill 正文加载（tool-output:skill）', scanHits > 0 && /tool-output:skill@/.test(scanRun.out), (scanRun.out.match(/\[proof\.scan\][^\n]*/) || [''])[0].slice(0, 90))

// ---------- P11：Agent 路由 ≠ 执行（executed_by 必须显式） ----------
let execRec = null
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/agent-calls.jsonl'), 'utf8').trim().split(/\r?\n/)
  for (let i = rows.length - 1; i >= 0; i--) {
    const rec = JSON.parse(rows[i])
    if (rec && rec.executed_by) {
      execRec = rec
      break
    }
  }
} catch {
  /* 无账本 */
}
check(
  'P11 执行者登记（stage/executed_by）',
  Boolean(execRec) && ['EXECUTED', 'RESULT_RETURNED'].includes(execRec.stage) && typeof execRec.dispatched === 'boolean',
  execRec ? `${execRec.agent} · ${execRec.stage} · by=${execRec.executed_by} · 派发=${execRec.dispatched}` : '无执行记录',
)

// ---------- P12：--stage 非法值必须 exit 2 ----------
const badStage = run('.opencode/agents/route.mjs', ['--goal', 'x', '--executed', 'MAIN_SESSION_EXECUTED', '--stage', 'BOGUS'])
check('P12 非法 stage 被拒', badStage.code === 2, `exit=${badStage.code}`)

// ---------- P13：事实串由包自动提取 + 不在系统指令内（审核 ISSUE-T025-02） ----------
let pktPath = ''
try {
  const rows = readFileSync(join(ROOT, '.opencode/state/injection-events.jsonl'), 'utf8').trim().split(/\r?\n/)
  const lastEv = JSON.parse(rows[rows.length - 1])
  pktPath = lastEv.packet || ''
} catch {
  /* 无账本 */
}
const uRun = pktPath ? run('system/memory/scripts/context-proof.mjs', ['--marker', pinnedMarker || 'NONE', '--expect-from', pktPath, '--require-unique']) : { out: '' }
// 断言的是「机制」：包内自动提取 + 不在系统指令内（consumed 由 P6 覆盖，不在此重复要求本轮有引用）
check(
  'P13 事实串自动提取 + unique=yes',
  /unique=yes/.test(uRun.out) && /expect=/.test(uRun.out),
  (uRun.out.match(/\[proof\.consume\][^\n]*/) || [''])[0].slice(0, 90) || '无包路径',
)

// ---------- 汇总 ----------
const pass = results.filter((r) => r.ok).length
console.log('| # | 断言 | 结果 | 证据 |')
console.log('| --: | :-- | :-- | :-- |')
results.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅ PASS' : '❌ FAIL'} | ${String(r.detail).replace(/\|/g, '/')} |`))
console.log(`\n[t025-check] ${pass}/${results.length} PASS`)
process.exit(pass === results.length ? 0 : 1)
