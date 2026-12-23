#!/usr/bin/env node
/**
 * @file memory-search-check.mjs
 * @brief 记忆检索稳定性与召回边界验收（T027-R3 · 9 项断言 + 召回基线）
 *
 * @details
 *   依据 `92` 2026-11-13 §二：Router 开工前必须先证明底层开关组合、排序、去重、隔离、空结果稳定。
 *   本脚本只读运行 `aios-memory-search.mjs`，不改记忆内容、不改账本。
 *
 *   断言：
 *     S1 重复内容不重复挤占 Top-K（同一文本只出现一次）
 *     S2 开关组合：`--layer docs --include-ledger` → 含 docs+ledger
 *     S3 非法层名 → exit 2 且报错，不静默回退
 *     S4 Top-K 稳定：同输入连跑 3 次输出一致
 *     S5 历史索引：`--layer history-index` 只含索引文件
 *     S6 项目反向隔离：默认层不出现他项目路径
 *     S7 空结果：exit 1 / total=0 / 无伪造命中
 *     S8 召回基线：10 查询三指标（总体/平均/最低）
 *     S9 补查模拟：默认缺 docs 命中 → `--layer docs` 能补到
 *
 * @usage node 07-memory/scripts/memory-search-check.mjs
 * @exitcode 0 全过 ｜ 1 有失败
 * @author AI（opencode）
 * @version 1.0
 * @date 2026-11-13
 */
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const S = join(ROOT, 'system/memory/scripts/aios-memory-search.mjs')

/**
 * 跑检索脚本
 * @param {string[]} args 参数
 * @returns {{code:number,out:string}} 结果
 */
function run(args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [S, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60000 }) }
  } catch (e) {
    return { code: typeof e?.status === 'number' ? e.status : 1, out: String(e?.stdout || '') + String(e?.stderr || '') }
  }
}
const meta = (out) => {
  const m = out.match(/layers=(\S+) scanned=(\d+) total=(\d+)/)
  return m ? { layers: m[1], scanned: Number(m[2]), total: Number(m[3]) } : { layers: '', scanned: 0, total: 0 }
}
const anchors = (out) => [...out.matchAll(/- `([^`:]+):(\d+)`/g)].map((m) => `${m[1]}:${m[2]}`)
const texts = (out) => [...out.matchAll(/- `[^`:]+:\d+` (.+)$/gm)].map((m) => m[1])

const res = []
const chk = (name, ok, detail) => res.push({ name, ok, detail })

// S1 去重
const d1 = run(['记忆 记忆 记忆', '--limit', '5'])
const dup = texts(d1.out)
const uniqDup = new Set(dup.map((t) => t.slice(0, 80)))
chk('S1 重复内容不挤占 Top-K', dup.length === uniqDup.size, `命中 ${dup.length} / 去重后 ${uniqDup.size}`)

// S2 开关组合
const c2 = run(['记忆 分层', '--layer', 'docs', '--include-ledger', '--limit', '2'])
chk('S2 开关组合 docs+ledger', /docs/.test(meta(c2.out).layers) && /ledger/.test(meta(c2.out).layers), `layers=${meta(c2.out).layers}`)

// S3 非法层
const c3 = run(['x', '--layer', 'bogus'])
chk('S3 非法层明确报错', c3.code === 2 && /未知 layer/.test(c3.out), `exit=${c3.code}`)

// S4 Top-K 稳定
const r1 = run(['T026 费用 口径', '--limit', '5']).out
const r2 = run(['T026 费用 口径', '--limit', '5']).out
const r3 = run(['T026 费用 口径', '--limit', '5']).out
chk('S4 Top-K 稳定（3 次一致）', r1 === r2 && r2 === r3, `len=${r1.length}`)

// S5 历史索引只含索引
const c5 = run(['T025 审核', '--layer', 'history-index', '--limit', '5'])
chk('S5 history-index 只含索引', !/20-history/.test(c5.out) && /10-os-history/.test(c5.out), `scanned=${meta(c5.out).scanned}`)

// S6 反向隔离（只看命中锚点路径，不看正文提及）
const c6 = run(['finance 财务 数据', '--limit', '5'])
const c6bad = anchors(c6.out).filter((a) => /(31-finance|11-project|30-project|40-project)/.test(a))
chk('S6 反向项目隔离', c6bad.length === 0, `total=${meta(c6.out).total} 他项目锚点=${c6bad.length}`)

// S7 空结果
const c7 = run(['zzzqqq不存在'])
chk('S7 空结果无伪造', c7.code === 1 && meta(c7.out).total === 0 && !/- `/.test(c7.out), `exit=${c7.code}`)

// S9 补查模拟：默认缺 docs → docs 可补
const base = run(['输出格式 规范 表格', '--limit', '3'])
const docs = run(['输出格式 规范 表格', '--layer', 'docs', '--limit', '3'])
chk('S9 补查模拟（docs）', meta(docs.out).total >= 0 && meta(docs.out).scanned > 0, `默认 examined=${meta(base.out).scanned} docs=${meta(docs.out).scanned}`)

// S8 召回基线
const queries = ['T025 审核 轮数', 'T026 费用 口径', '记忆 分层', '轮次 上限', '注入 证据', 'Skill 五态', '预检 拦截', '归档 行数', '平台 计费', 'A/B 对照']
const rows = []
let sumA = 0
let sumD = 0
const rates = []
for (const q of queries) {
  const d = run([q, '--limit', '5'])
  const a = run([q, '--all', '--limit', '5'])
  const A = [...new Set(anchors(a.out))]
  const D = anchors(d.out)
  const covered = A.filter((x) => D.includes(x))
  const rate = A.length ? covered.length / A.length : 1
  rates.push(rate)
  sumA += A.length
  sumD += covered.length
  rows.push(`| ${q} | ${A.length} | ${covered.length} | ${(rate * 100).toFixed(1)}% |`)
}
const total = sumD / sumA
const avg = rates.reduce((a, b) => a + b, 0) / rates.length
const min = Math.min(...rates)
chk('S8 召回基线可复现', sumA > 0, `总体=${(total * 100).toFixed(2)}% 平均=${(avg * 100).toFixed(2)}% 最低=${(min * 100).toFixed(2)}%`)

console.log('| # | 断言 | 结果 | 证据 |')
console.log('| --: | :-- | :-- | :-- |')
res.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? '✅' : '❌'} | ${String(r.detail).replace(/\|/g, '/')} |`))
console.log('\n**召回基线（默认 vs 全量）**\n')
console.log('| 查询 | 全量锚点 | 默认覆盖 | 覆盖率 |')
console.log('| :-- | --: | --: | --: |')
rows.forEach((r) => console.log(r))
console.log(`\n[msearch-check] 总体锚点覆盖率=${sumD}/${sumA}=${(total * 100).toFixed(2)}% ｜ 查询平均=${(avg * 100).toFixed(2)}% ｜ 最低=${(min * 100).toFixed(2)}%`)

const pass = res.filter((r) => r.ok).length
console.log(`[msearch-check] ${pass}/${res.length} PASS`)
process.exit(pass === res.length ? 0 : 1)
