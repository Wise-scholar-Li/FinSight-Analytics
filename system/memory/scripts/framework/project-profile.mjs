/**
 * @file project-profile.mjs
 * @brief 系统级框架的项目画像解析（F1 预检 / F2 机检 / F3 闸门 升系统级 · 用户 2026-11-11 需求 1/2）
 *
 * @details 设计前提（用户原话）：「所有项目的基础模板类似，对应的文件和操作方式都是类似的，
 *          都有 02/03/04/92/99 等等文件」→ 于是**不复制脚本**，只把「文件名怎么找」收拢到系统层。
 *          各项目办事处文件命名 = `<序号>-<项目缩写>-<用途>.md`（如 `03-os-evidence.md` /
 *          `03-fin-evidence.md`）→ 本模块按「序号 + 用途后缀」通配解析，脚本里不再写死缩写。
 *
 *          用法（项目侧）：
 *            import { profileOf, projectFromArgv } from '<AIOS_ROOT>/07-memory/scripts/framework/project-profile.mjs'
 *            const PROJECT = projectFromArgv(process.argv) ?? resolve(HERE, '..')
 *            const F = profileOf(PROJECT)      // { req, ev, pend, rules, pack, hist, hand, rev, paste, abbr }
 *
 * @usage node -e "import('<路径>').then(m=>console.log(m.profileOf('10-project-govlab')))"
 * @note 只做「解析」，不做「校验」：缺失文件返回 null，由调用方决定是跳过还是报错。
 */
import { existsSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** 办事处文件用途表：key → 序号 + 文件名后缀判据（顺序即优先级，越具体越靠前） */
const KINDS = {
  req: { num: '02', test: /-requirements\.md$/ },
  ev: { num: '03', test: /-evidence\.md$/ },
  pend: { num: '04', test: /-pending\.md$/ },
  rules: { num: '07', test: /control-rules\.md$|rules\.md$/ },
  pack: { num: '08', test: /review-pack\.md$|pack\.md$/ },
  hist: { num: '10', test: /-history\.md$/ },
  hand: { num: '12', test: /session-handoff\.md$|handoff\.md$/ },
  rev: { num: '92', test: /\.md$/ },
  paste: { num: '99', test: /\.md$/ },
}

/**
 * 从命令行取 `--project <dir>`（相对当前目录或绝对路径）
 * @param {string[]} argv `process.argv`
 * @returns {string|null} 绝对路径；未提供返回 null
 */
export function projectFromArgv(argv) {
  const i = argv.indexOf('--project')
  if (i < 0) return null
  const v = argv[i + 1]
  if (!v) return null
  return isAbsolute(v) ? v : resolve(process.cwd(), v)
}

/**
 * 判断目录是否「像一个办事处」（含 `02-*-requirements.md`）
 * @param {string} dir 目录
 * @returns {boolean} 是否命中办事处模板
 */
export function isOffice(dir) {
  try {
    return readdirSync(dir).some((f) => /^02-.+-requirements\.md$/.test(f))
  } catch {
    return false
  }
}

/**
 * 解析某办事处的文件画像
 * @param {string} dir 办事处目录（相对 → 按当前目录解析）
 * @returns {{abbr: string|null} & Record<string, string|null>} 各类文件绝对路径（缺失 = null）
 */
export function profileOf(dir) {
  const abs = isAbsolute(dir) ? dir : resolve(process.cwd(), dir)
  if (!existsSync(abs)) throw new Error(`办事处目录不存在：${dir}`)
  const files = readdirSync(abs)
  const out = { abbr: null }
  for (const [key, k] of Object.entries(KINDS)) {
    // 同序号可能多份（如 07 有多个 md）→ 取排序后的第一个，保证确定性
    const hit = files
      .filter((f) => f.startsWith(k.num + '-') && k.test.test(f) && !f.startsWith('.'))
      .sort()[0]
    out[key] = hit ? join(abs, hit) : null
    if (key === 'req' && hit) {
      // `02-os-requirements.md` → `os`；`02-<abbr>-requirements.md` → `<abbr>`（FinSight 已用 profile.json 覆写为 project-authority.md）
      const m = hit.match(/^02-(.+)-requirements\.md$/)
      out.abbr = m ? m[1] : null
    }
  }
  return out
}

/**
 * 自检：解析结果中必填项是否齐全（`02` / `03` 至少要有）
 * @param {ReturnType<typeof profileOf>} p 画像
 * @returns {string[]} 缺失项 key 列表（空 = 齐全）
 */
export function missingRequired(p) {
  return ['req', 'ev'].filter((k) => !p[k])
}
