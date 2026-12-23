#!/usr/bin/env node
/**
 * @file aios-guard.mjs
 * @brief 违规前置拦截器（S-001/S-002 的"硬校验"补丁）
 *
 * @details
 *   背景：宿主 v2.2.5 无插件工具拦截（`tool.execute.before` 不触发），无法在工具层硬阻断。
 *   本脚本提供两个可执行检查点：
 *     1) `--check "<命令>"`：检查 shell 命令是否用「管道改写源文件」（Set-Content / Out-File /
 *        Add-Content / Tee-Object / `>` 重定向到源码类文件）→ 命中即 exit 1（违反 S-001）。
 *     2) `--scan-encoding <路径...>`：扫描 .md/.mjs/.js/.ts/.json 是否出现 U+FFFD（乱码）或 BOM，
 *        乱码即 exit 1（S-001 的后果检测）。
 *   用法约定：**AI 在执行任何"写文件类" shell 命令前必须先跑 `--check`**；
 *   手改文件后跑一次 `--scan-encoding`。
 *
 *   退出码：0 通过 ｜ 1 违规 ｜ 2 参数错误
 *
 * @author AI（opencode）
 * @version 0.1
 * @date 2026-11-06
 * 修改日志：
 *   2026-11-06 v0.1 首版（命令检查 + 编码扫描 + self-test）
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/** 危险命令模式：直接写文件（无论目标） */
const BLOCK_COMMANDS = [
  { re: /\bSet-Content\b/i, name: 'Set-Content' },
  { re: /\bOut-File\b/i, name: 'Out-File' },
  { re: /\bAdd-Content\b/i, name: 'Add-Content' },
  { re: /\bTee-Object\b/i, name: 'Tee-Object' },
]
/** 重定向到源码类文件（`> path.md` / `>> path.mjs` 等） */
const REDIRECT_RE = /(>>?)\s*["']?([^\s"'|]+\.(md|mjs|js|ts|json|ya?ml|ps1|txt))\b/i
/** 临时目录白名单（写临时文件不算违规） */
const TEMP_HINT = /\$env:TEMP|%TEMP%|\/tmp\/|\\Temp\\/i
/** 编码扫描的扩展名 */
const SCAN_EXT = /\.(md|mjs|js|ts|json|ya?ml|ps1|txt)$/i

/**
 * @brief 检查命令是否违反 S-001
 * @param {string} cmd shell 命令
 * @return {{ ok: boolean, reason: string }} 结果
 */
function checkCommand(cmd) {
  for (const item of BLOCK_COMMANDS) {
    if (item.re.test(cmd)) {
      return { ok: false, reason: `命中 ${item.name}（管道改写）→ 违反 S-001，请改用 write/edit 工具` }
    }
  }
  const m = cmd.match(REDIRECT_RE)
  if (m) {
    if (TEMP_HINT.test(m[2])) {
      return { ok: true, reason: `重定向到临时目录（${m[2]}）→ 允许（不涉及源文件）` }
    }
    return { ok: false, reason: `重定向 \`${m[1]} ${m[2]}\` 会覆盖源文件 → 违反 S-001，请改用 write/edit 工具` }
  }
  return { ok: true, reason: 'ok' }
}

/**
 * @brief 递归收集待扫描文件
 * @param {string} target 文件或目录
 * @param {string[]} out 收集结果
 * @return {string[]} 文件列表
 */
function collect(target, out = []) {
  if (!existsSync(target)) return out
  const st = statSync(target)
  if (st.isDirectory()) {
    if (/node_modules|\.git/.test(target)) return out
    for (const name of readdirSync(target)) collect(join(target, name), out)
  } else if (SCAN_EXT.test(target) && st.size <= 2 * 1024 * 1024) {
    out.push(target)
  }
  return out
}

/**
 * @brief 扫描编码问题（U+FFFD / BOM）
 * @param {string[]} targets 路径
 * @return {{ ok: boolean, bad: string[], bom: string[] }} 结果
 */
function scanEncoding(targets) {
  const bad = []
  const bom = []
  for (const t of targets) {
    for (const file of collect(t)) {
      const text = readFileSync(file, 'utf8')
      if (text.includes('\uFFFD')) bad.push(file)
      else if (text.charCodeAt(0) === 0xfeff) bom.push(file)
    }
  }
  return { ok: bad.length === 0, bad, bom }
}

/**
 * @brief 自测：命令检查 + 编码检查夹具
 * @return {boolean} 是否全部符合预期
 */
function selfTest() {
  const cases = [
    { cmd: 'Get-Content a.md', expect: true },
    { cmd: 'node system/memory/scripts/memory-consolidate.mjs', expect: true },
    { cmd: 'Get-Content a.md | Set-Content a.md', expect: false },
    { cmd: 'Out-File -FilePath x.md', expect: false },
    { cmd: 'Add-Content x.mjs', expect: false },
    { cmd: 'echo hi > 10-project-govlab/02-os-requirements.md', expect: false },
    { cmd: 'echo hi > $env:TEMP\\out.txt', expect: true },
  ]
  let ok = true
  for (const c of cases) {
    const r = checkCommand(c.cmd)
    const matched = r.ok === c.expect
    if (!matched) ok = false
    console.log(`[self-test] ${c.expect ? 'ALLOW' : 'BLOCK'} ← ${c.cmd} : ${matched ? 'OK' : 'MISMATCH'}`)
  }
  return ok
}

/**
 * @brief 主流程
 * @return {void}
 */
function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1)

  const checkIdx = argv.indexOf('--check')
  if (checkIdx >= 0) {
    const cmd = argv[checkIdx + 1]
    if (!cmd) {
      console.error('[guard] 用法：--check "<命令>"')
      process.exit(2)
    }
    const r = checkCommand(cmd)
    console.log(`[guard] ${r.ok ? 'PASS' : 'BLOCK'} ${r.reason}`)
    process.exit(r.ok ? 0 : 1)
  }

  const scanIdx = argv.indexOf('--scan-encoding')
  if (scanIdx >= 0) {
    const targets = argv.slice(scanIdx + 1).filter((x) => !x.startsWith('--'))
    if (targets.length === 0) {
      console.error('[guard] 用法：--scan-encoding <路径...>')
      process.exit(2)
    }
    const r = scanEncoding(targets)
    for (const f of r.bad) console.log(`[guard] FAIL 乱码(U+FFFD)：${f}`)
    for (const f of r.bom) console.log(`[guard] WARN BOM：${f}`)
    console.log(`[guard] scan=${targets.length} 目录/文件 ｜ 乱码=${r.bad.length} ｜ BOM=${r.bom.length}`)
    process.exit(r.ok ? 0 : 1)
  }

  console.error('[guard] 用法：--check "<命令>" | --scan-encoding <路径...> | --self-test')
  process.exit(2)
}

main()
