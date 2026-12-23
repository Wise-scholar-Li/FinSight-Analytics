#!/usr/bin/env node
/**
 * @file system/opencode/capabilities.mjs
 * @brief FinSight 非必要能力（skills / MCP / plugins）默认关闭 + 按需开关（FIN-V1-P2）
 * @details 默认状态（opencode.json）：
 *          - 技能：policies 拒绝 skill.use *，仅允许 finsight-research；
 *          - MCP：mcp.servers 全部 disabled=true + policies 拒绝 mcp.use *；
 *          - 插件：plugins 禁用 aios-context-budget / aios-context-router。
 *          用法：
 *            node system/opencode/capabilities.mjs list
 *            node system/opencode/capabilities.mjs enable  skill <id> | mcp <name> | plugin <id>
 *            node system/opencode/capabilities.mjs disable skill <id> | mcp <name> | plugin <id>
 *          开启失败（不存在/未定义/配置写失败）→ 明确中文错误 + exit 1（供 AI 提示用户，不静默忽略）。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.FINSIGHT_ROOT ? resolve(process.env.FINSIGHT_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const RAW_ARGS = process.argv.slice(2)
const GLOBAL = RAW_ARGS.includes('--global')
const ARGS = RAW_ARGS.filter((x) => x !== '--global')
const GLOBAL_DIR = process.env.OPENCODE_CONFIG_DIR || join(homedir(), '.config', 'opencode')
const CFG = GLOBAL ? join(GLOBAL_DIR, 'opencode.json') : join(ROOT, 'opencode.json')
const SCOPE = GLOBAL ? 'global' : 'project'
const ESSENTIAL_SKILL = 'finsight-research'
if (GLOBAL && !existsSync(CFG)) {
  console.error(`[capabilities] 本地级配置不存在：${CFG}（请检查 OPENCODE_CONFIG_DIR 或先创建 opencode.json）`)
  process.exit(1)
}

function fail(msg, extra = '') {
  console.error(`[capabilities] 开启/关闭失败：${msg}${extra ? '\n' + extra : ''}`)
  process.exit(1)
}
function loadCfg() {
  try {
    return JSON.parse(readFileSync(CFG, 'utf8'))
  } catch (e) {
    fail(`无法读取 ${CFG}：${e.message}`)
  }
}
function saveCfg(cfg) {
  try {
    writeFileSync(CFG, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  } catch (e) {
    fail(`无法写入 ${CFG}：${e.message}`)
  }
}
function ensureArrays(cfg) {
  cfg.policies = Array.isArray(cfg.policies) ? cfg.policies : []
  cfg.plugins = Array.isArray(cfg.plugins) ? cfg.plugins : []
  cfg.mcp = cfg.mcp && typeof cfg.mcp === 'object' ? cfg.mcp : {}
  cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === 'object' ? cfg.mcp.servers : {}
  return cfg
}

function discoverSkills() {
  const dirs = [
    join(ROOT, '.opencode', 'skills'),
    join(ROOT, 'system', 'opencode', 'skills'),
    join(ROOT, 'analysts', 'skills'),
    join(homedir(), '.config', 'opencode', 'skills'),
    join(homedir(), '.claude', 'skills'),
    join(homedir(), '.agents', 'skills'),
  ]
  const out = new Map()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue
      const p = join(dir, name, 'SKILL.md')
      if (existsSync(p) && !out.has(name)) out.set(name, p)
    }
  }
  return out
}
function discoverLocalPlugins() {
  const dirs = GLOBAL ? [join(GLOBAL_DIR, 'plugins'), join(homedir(), '.config', 'opencode', 'plugins')] : [join(ROOT, '.opencode', 'plugins'), join(ROOT, 'system', 'opencode', 'plugins')]
  const out = new Set()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) if (/\.(js|ts|mjs)$/.test(f)) out.add(f.replace(/\.(js|ts|mjs)$/, ''))
  }
  return [...out]
}

function activeSkills(cfg) {
  const allowed = new Set()
  const list = cfg.policies.filter((p) => p && p.action === 'skill.use')
  const denyAll = list.some((p) => p.resource === '*' && p.effect === 'deny')
  if (!denyAll) { for (const id of discoverSkills().keys()) allowed.add(id); return [...allowed].sort() }
  for (const p of list) if (p.effect === 'allow' && p.resource !== '*') allowed.add(p.resource)
  if (allowed.size === 0) { for (const id of discoverSkills().keys()) allowed.add(id) }
  return [...allowed].sort()
}

function doList() {
  const cfg = ensureArrays(loadCfg())
  const skillsAll = [...discoverSkills().keys()].sort()
  const allowed = activeSkills(cfg)
  const mcp = Object.entries(cfg.mcp.servers).map(([k, v]) => ({ name: k, disabled: !!v.disabled }))
  const pluginsOff = cfg.plugins.filter((x) => typeof x === 'string' && x.startsWith('-')).map((x) => x.slice(1))
  const localPlugins = discoverLocalPlugins()
  const mcpDenyAll = cfg.policies.some((p) => p && p.action === 'mcp.use' && p.resource === '*' && p.effect === 'deny')
  console.log(JSON.stringify({
    scope: SCOPE,
    config: CFG,
    skills: { defaultDenyAll: cfg.policies.some((p) => p.action === 'skill.use' && p.resource === '*' && p.effect === 'deny'), allowed, discovered: skillsAll },
    mcp: { denyAll: mcpDenyAll, servers: mcp },
    plugins: { disabledConfig: pluginsOff, localDiscovered: localPlugins },
  }, null, 2))
  return 0
}

function doEnable(kind, name) {
  if (!kind || !name) fail('用法：enable <skill|mcp|plugin> <name>')
  const cfg = ensureArrays(loadCfg())
  if (kind === 'skill') {
    const skills = discoverSkills()
    if (!skills.has(name)) fail(`技能 "${name}" 不存在（未在 .opencode/skills 或 ~/.config/opencode/skills 找到 SKILL.md）`, `可用技能：${[...skills.keys()].sort().join(', ') || '无'}`)
    if (!cfg.policies.some((p) => p.action === 'skill.use' && p.resource === name && p.effect === 'allow')) {
      cfg.policies.push({ action: 'skill.use', resource: name, effect: 'allow' })
    }
  } else if (kind === 'mcp') {
    if (!cfg.mcp.servers[name]) fail(`MCP 服务器 "${name}" 未在项目 opencode.json 的 mcp.servers 中定义`, `已定义：${Object.keys(cfg.mcp.servers).join(', ') || '无'}（新增服务器需先补齐 type/url 或 command，再开启）`)
    cfg.mcp.servers[name].disabled = false
    if (!cfg.policies.some((p) => p.action === 'mcp.use' && p.resource === name && p.effect === 'allow')) {
      cfg.policies.push({ action: 'mcp.use', resource: name, effect: 'allow' })
    }
  } else if (kind === 'plugin') {
    const local = discoverLocalPlugins()
    const known = new Set([...local, ...cfg.plugins.filter((x) => typeof x === 'string' && !x.startsWith('-')).map((x) => x.replace(/@.*$/, '').split('/').pop())])
    if (!known.has(name)) fail(`插件 "${name}" 未发现`, `可用本机插件：${[...known].sort().join(', ') || '无'}`)
    cfg.plugins = cfg.plugins.filter((x) => x !== `-${name}`)
    if (!cfg.plugins.includes(name)) cfg.plugins.push(name)
  } else fail(`未知类型 "${kind}"（仅支持 skill / mcp / plugin）`)
  saveCfg(cfg)
  console.log(JSON.stringify({ ok: true, action: 'enable', kind, name, config: CFG, note: kind === 'mcp' ? '已写入项目配置并热加载；若连接/OAuth 失败请在 OpenCode /mcps 查看状态并告知用户' : '已写入项目配置（热加载）' }, null, 2))
  return 0
}

function doDisable(kind, name) {
  if (!kind || !name) fail('用法：disable <skill|mcp|plugin> <name>')
  const cfg = ensureArrays(loadCfg())
  if (kind === 'skill') {
    if (name === ESSENTIAL_SKILL) fail(`"${ESSENTIAL_SKILL}" 是 FinSight 统一研究入口必需技能，不允许关闭（如需临时处理请人工修改配置并说明原因）`)
    cfg.policies = cfg.policies.filter((p) => !(p.action === 'skill.use' && p.resource === name && p.effect === 'allow'))
  } else if (kind === 'mcp') {
    if (!cfg.mcp.servers[name]) fail(`MCP 服务器 "${name}" 未定义`)
    cfg.mcp.servers[name].disabled = true
    cfg.policies = cfg.policies.filter((p) => !(p.action === 'mcp.use' && p.resource === name && p.effect === 'allow'))
  } else if (kind === 'plugin') {
    cfg.plugins = cfg.plugins.filter((x) => x !== name)
    if (!cfg.plugins.includes(`-${name}`)) cfg.plugins.push(`-${name}`)
  } else fail(`未知类型 "${kind}"（仅支持 skill / mcp / plugin）`)
  saveCfg(cfg)
  console.log(JSON.stringify({ ok: true, action: 'disable', kind, name, config: CFG }, null, 2))
  return 0
}

const [cmd, kind, name] = ARGS
if (cmd === 'list' || !cmd) process.exit(doList())
if (cmd === 'enable') process.exit(doEnable(kind, name))
if (cmd === 'disable') process.exit(doDisable(kind, name))
fail(`未知命令 "${cmd}"（支持 list / enable / disable）`)
