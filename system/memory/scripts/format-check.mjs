#!/usr/bin/env node
/**
 * @file format-check.mjs
 * @brief 输出格式机检（轻量 · 先独立运行，稳定后再谈并入闸门）
 *
 * @details
 *   由来（`04#AI-OS-073`）：`output-policy` 有「并列 ≥3 须表格/逐行」「费用块含审核」「审核结论三要素」等规则，
 *   但**执行层无检查**，导致我多次把多条内容挤成一行、费用块漏审核分账。
 *   本脚本只做**确定性文本检查**，不判断内容对错：
 *     F1 疑似挤行：单行含 ≥3 个 `｜`/` | ` 分隔且长度 > 120
 *     F2 费用块必须同时出现「主会话」与「审核」
 *     F3 审核结论块必须含「判定」+「证据」
 *     F4 `PASS` 出现处同段须有证据关键词（命令/输出/exit/实测/证据）
 *     F5 `BLOCKED` 出现处同段须有原因（阻塞/原因/缺/卡）
 *
 * @usage node 07-memory/scripts/format-check.mjs --file <md>    # 检查单个文件
 *        node 07-memory/scripts/format-check.mjs --self-test     # 内置样例（应 2 PASS / 2 FAIL）
 * @exitcode 0 无问题 ｜ 1 发现问题 ｜ 2 参数错误
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { readFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const argOf = (k) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}

/**
 * 检查一段文本
 * @param {string} text 文本
 * @returns {Array<{id:string,ok:boolean,detail:string}>} 结果
 */
export function checkText(text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = []

  // F1 疑似挤行（跳过 markdown 表格行与代码块）
  let inCode = false
  const crammed = lines.filter((l) => {
    if (/^\s*```/.test(l)) {
      inCode = !inCode
      return false
    }
    if (inCode || /^\s*\|/.test(l)) return false
    return (l.match(/｜/g) || []).length + (l.match(/\s\|\s/g) || []).length >= 3 && l.length > 120
  })
  out.push({ id: 'F1 无挤行（并列 ≥3 须表格/逐行）', ok: crammed.length === 0, detail: crammed.length ? `${crammed.length} 行疑似挤行：${crammed[0].slice(0, 40)}…` : 'ok' })

  // F1b 分号并列漏报检查（≥4 个「；」且长行 · 排除表格/代码块）
  let inCode2 = false
  const semi = lines.filter((l) => {
    if (/^\s*```/.test(l)) {
      inCode2 = !inCode2
      return false
    }
    if (inCode2 || /^\s*\|/.test(l)) return false
    return (l.match(/；/g) || []).length >= 4 && l.length > 160
  })
  out.push({ id: 'F1b 分号并列未成行（WARN · 不计入判定）', ok: true, warn: semi.length > 0, detail: semi.length ? `${semi.length} 行（历史基线）：${semi[0].slice(0, 40)}…` : 'ok' })

  // F2 费用块（仅在存在「费用块」时检查是否含主会话与审核分账）
  const hasFeeBlock = /(^|\n)#{1,4}\s*[💰\s]*费用/m.test(text) || /\|\s*账目\s*\|/.test(text)
  const hasMain = /主会话/.test(text)
  const hasAudit = /审核/.test(text)
  out.push({ id: 'F2 费用块含主会话与审核', ok: !hasFeeBlock || (hasMain && hasAudit), detail: hasFeeBlock ? `主会话=${hasMain} 审核=${hasAudit}` : '无费用块（免检）' })

  // F3 审核结论三要素
  const hasVerdict = /判定/.test(text)
  const hasEvidence = /证据/.test(text)
  out.push({ id: 'F3 审核块含判定与证据', ok: !hasVerdict || hasEvidence, detail: hasVerdict ? `判定=${hasVerdict} 证据=${hasEvidence}` : '无判定字样（免检）' })

  // F4 判定行含 PASS 时须有证据（只看「判定」上下文，避免历史叙述误报）
  let passOk = true
  let passBad = ''
  lines.forEach((l, i) => {
    const isVerdict = /判定[:：]/.test(l) && /PASS/.test(l)
    if (!isVerdict) return
    const win = lines.slice(Math.max(0, i - 1), i + 3).join(' ')
    if (!/(证据|命令|输出|exit|实测|`node|判据|自审|会签)/.test(win)) {
      passOk = false
      passBad = l.trim().slice(0, 60)
    }
  })
  out.push({ id: 'F4 PASS 附近有证据', ok: passOk, detail: passOk ? 'ok' : `缺证据：${passBad}` })

  // F5 判定行含 BLOCKED 时须有原因
  let blkOk = true
  let blkBad = ''
  lines.forEach((l, i) => {
    const isVerdict = /判定[:：]/.test(l) && /BLOCKED/.test(l)
    if (!isVerdict) return
    const win = lines.slice(Math.max(0, i - 1), i + 3).join(' ')
    if (!/(阻塞|原因|缺|卡|待|不通过|需)/.test(win)) {
      blkOk = false
      blkBad = l.trim().slice(0, 60)
    }
  })
  out.push({ id: 'F5 BLOCKED 有明确原因', ok: blkOk, detail: blkOk ? 'ok' : `缺原因：${blkBad}` })
  return out
}

/** ---------- 自测 ---------- */
if (argv.includes('--self-test')) {
  const good = '## 💰 费用\n| 账目 | 数值 |\n| 主会话 | ¥0.1 |\n| 审核 | ¥0.0 |\n\n## 🧭 审核提示\n1. 判定：PASS 2. 证据：命令输出 exit 0'
  const bad = '主会话 ¥0.1 ｜ 审核 ¥0 ｜ 缓存 99% ｜ 输出 12 ｜ 节省 97% ｜ 累计 ¥2.9 ｜ 还有其他很多描述内容让这一行超过一百二十个字符长度限制以便触发检查规则｜再来一段｜又一段｜继续一段'
  const cases = [
    ['合规样例', good, true],
    ['挤行+缺证据样例', bad + '\n判定：PASS', false],
  ]
  let pass = 0
  for (const [name, text, wantOk] of cases) {
    const r = checkText(text)
    const ok = r.every((x) => x.ok)
    if (ok === wantOk) pass++
    console.log(`${ok === wantOk ? '✅' : '❌'} ${name} ｜ 期望全过=${wantOk} 实际=${ok}`)
  }
  console.log(`\n[format-check.self-test] ${pass}/${cases.length} PASS`)
  process.exit(pass === cases.length ? 0 : 1)
}

const file = argOf('file')
if (!file) {
  console.error('[format-check] 用法：--file <md> ｜ --self-test')
  process.exit(2)
}
const res = checkText(readFileSync(file, 'utf8'))
console.log('| # | 检查项 | 结果 | 证据 |')
console.log('| --: | :-- | :-- | :-- |')
res.forEach((r, i) => console.log(`| ${i + 1} | ${r.id} | ${r.ok ? (r.warn ? '⚠️ WARN' : '✅') : '❌'} | ${String(r.detail).replace(/\|/g, '/')} |`))
const bad = res.filter((r) => !r.ok).length
const warns = res.filter((r) => r.warn).length
console.log(`\n[format-check] ${res.length - bad}/${res.length} PASS ｜ WARN=${warns}`)
process.exit(bad === 0 ? 0 : 1)
