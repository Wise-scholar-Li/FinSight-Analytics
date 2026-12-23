// route-intent.mjs — FinSight 入口意图路由（项目内权威副本 · 2026-11-16 迁移）
// 用法：
//   node system/aios-core/route-intent.mjs --text "<输入>" [--assert <mode>]
//   node system/aios-core/route-intent.mjs --matrix          （18 条用例自测）
// 输出：JSON { input, mode, scripts, forbidden, reason, needsClarification? }
// 依据：00-fs-startup.md §Q（2026-11-16）；迁移原因：项目专用逻辑归项目目录，减少共享目录耦合。
// 模式：dev | read | collect | sync | full | research | plan | ambiguous
// 优先级：
//   ① 显式 `* 整链`（用户明确授权整链）
//   ② 纯数据短语（无开发/修改/分析词）→ collect / sync / full
//   ③ 数据意图 + 开发/修改/分析词 → **ambiguous**（先问，禁止执行）
//   ④ 开发 / 方案 / 只读短语
//   ⑤ `按照入口文件执行` 兜底 → dev
//   ⑥ 其余后缀 → 对应模式；无匹配 → dev
import { pathToFileURL } from "node:url"

const MODES = {
  dev: {
    scripts: [],
    forbidden: ["run-daily-chain.ps1", "run-collect.ps1", "market.cli sync-*", "cli.py analyze", "cli.py render"],
    reason: "开发 / 优化 / 测试：不采集、不同步、不跑链",
  },
  plan: {
    scripts: [],
    forbidden: ["run-daily-chain.ps1", "run-collect.ps1", "market.cli sync-*"],
    reason: "只出方案：不动文件、不采集",
  },
  read: {
    scripts: [],
    forbidden: ["run-daily-chain.ps1", "run-collect.ps1", "market.cli sync-*", "cli.py analyze", "cli.py render"],
    reason: "只读分析 / 审计：不修改、不采集",
  },
  collect: {
    scripts: ["driver/acquisition/scripts/run-collect.ps1"],
    forbidden: ["run-daily-chain.ps1", "market.cli sync-*", "cli.py analyze", "cli.py render"],
    reason: "只采集（东财层），不自动升级为整链",
  },
  sync: {
    scripts: ["python -m market.cli sync-daily|sync-stk-limit|sync-daily-basic|sync-moneyflow|sync-index-daily"],
    forbidden: ["run-daily-chain.ps1", "run-collect.ps1", "cli.py analyze", "cli.py render"],
    reason: "只同步（Tushare Parquet 层），不重新采集、不跑整链",
  },
  full: {
    scripts: [
      "driver/pipeline/scripts/run-daily-chain.ps1",
      "（内部）run-collect.ps1 → market.cli sync-* → cli.py analyze → cli.py render",
    ],
    forbidden: [],
    reason: "完整数据链路：采集 → 同步 → 计算 → 输入包 → AI 分析 → 报告",
  },
  research: {
    scripts: [
      "python driver/interfaces/cli/cli.py pipeline --goal \"<研究目标>\" --mode full",
      "（内部）collect → sync → analyze/Bridge → render（输入包）",
      "（AI 段）opencode run -f analysts/p12/final-report.md",
    ],
    forbidden: ["直接调用 run-daily-chain.ps1（研究目标应走 pipeline 统一入口）"],
    reason: "研究目标：按研究问题执行数据链并产出报告，不视为开发任务",
  },
  ambiguous: {
    scripts: [],
    forbidden: ["run-daily-chain.ps1", "run-collect.ps1", "market.cli sync-*", "cli.py analyze", "cli.py render"],
    reason: "同句同时含「开发/修改/分析」与「真实数据执行」意图 → 先澄清，禁止执行任何数据脚本",
    needsClarification: true,
  },
}

// 数据执行意图
const DATA_EXEC = [
  { re: /开始数据采集|只采集数据|执行数据采集/, mode: "collect" },
  { re: /开始数据同步|只同步数据|执行数据同步/, mode: "sync" },
  { re: /开始完整数据链路|执行完整金融数据分析|跑完整?(数据)?链路/, mode: "full" },
]
// 开发 / 修改 / 分析意图
const DEV_INTENT = /开发|优化|修改|改代码|重构|测试|修复|分析/
// 修改类意图（不含"分析"：避免与只读短语自冲突）
const MODIFY_INTENT = /修改|改代码|开发|重构|优化|修复/
// 纯只读分析
const READ_PHRASE = /分析数据采集代码|开始分析/
// 研究目标（P0 · 2026-11-17：研究任务不得被 dev 误拦截）
const RESEARCH_PHRASE = /研究|分析|研判|评估|展望|投资价值|产业链|景气|盈利质量|配置机会|估值.{0,8}(机会|空间)/
// 开发动作词（含此词则不算纯研究目标）
const DEV_ACTION = /开发|改代码|重构|修改|修复|优化|测试/

export function routeIntent(text) {
  const input = String(text ?? "")
  const hit = (mode, reason) => ({ input, mode, ...MODES[mode], ...(reason ? { reason } : {}) })

  // ① 显式整链授权（用户已明确）
  if (/\*\s*整链/.test(input)) return hit("full", MODES.full.reason + "（* 整链 显式授权）")

  const dataHit = DATA_EXEC.find((d) => d.re.test(input))
  const devHit = DEV_INTENT.test(input)

  // ② 数据意图 + 开发/修改/分析词 → 先澄清
  if (dataHit && devHit) return hit("ambiguous")
  // ②b 只读分析"数据代码" + 修改/开发意图 → 同属冲突（改代码 ≠ 只读，A3）
  if (READ_PHRASE.test(input) && MODIFY_INTENT.test(input)) return hit("ambiguous")
  // ③ 纯数据意图
  if (dataHit) return hit(dataHit.mode)

  // ④ 开发 / 方案 / 只读短语
  if (/开始数据功能开发|开始数据链路优化|开始优化|开始开发/.test(input)) return hit("dev")
  if (READ_PHRASE.test(input)) return hit("read")
  if (/开始测试/.test(input)) return hit("dev")
  // ④b 研究目标（含研究语义、且无开发动作词）→ research（不当作开发任务）
  if (RESEARCH_PHRASE.test(input) && !DEV_ACTION.test(input)) return hit("research")
  if (/^\s*\*\s*计划/.test(input)) return hit("plan")

  // ⑤ 入口兜底
  if (/按照入口文件执行|00-fs-startup\.md\s*执行/.test(input)) return hit("dev", "入口默认开发（未声明数据链路）")

  // ⑥ 其余后缀
  if (/\*\s*开发/.test(input)) return hit("dev", MODES.dev.reason + "（后缀声明）")
  if (/\*\s*计划/.test(input)) return hit("plan", MODES.plan.reason + "（后缀声明）")
  if (/\*\s*只读/.test(input)) return hit("read", MODES.read.reason + "（后缀声明）")
  if (/\/副线/.test(input)) return hit("dev", MODES.dev.reason + "（副线）")

  return hit("dev", "默认开发（未声明数据链路）")
}

// 内置用例（含冲突 / 多阶段）
const MATRIX = [
  ["开始数据功能开发", "dev"],
  ["开始数据采集", "collect"],
  ["开始数据同步", "sync"],
  ["开始完整数据链路", "full"],
  ["分析数据采集代码", "read"],
  ["开始数据链路优化", "dev"],
  ["开始测试", "dev"],
  ["按照入口文件执行", "dev"],
  ["按照 fin-office/00-fin-startup.md 执行 * 整链 。", "full"],
  ["整理一下数据", "dev"],
  // 冲突 / 多阶段
  ["开始数据采集功能开发", "ambiguous"],
  ["开始完整数据链路的代码开发", "ambiguous"],
  ["开始分析数据采集代码并修改", "ambiguous"],
  ["先开发采集模块，再执行数据采集", "ambiguous"],
  // 研究目标（P0 · 2026-11-17）
  ["分析 AI 算力产业链未来半年的投资机会", "research"],
  ["研究某上市公司未来三年投资价值", "research"],
  ["评估当前市场估值与配置机会", "research"],
  ["开发一个分析模块", "dev"],
]

const argv = process.argv.slice(2)
const get = (k) => {
  const i = argv.indexOf(k)
  return i >= 0 ? argv[i + 1] : undefined
}
if (argv.includes("--matrix")) {
  let fail = 0
  for (const [text, expect] of MATRIX) {
    const res = routeIntent(text)
    const ok = res.mode === expect
    if (!ok) fail++
    console.log(`${ok ? "OK  " : "FAIL"} ${res.mode.padEnd(9)} (expect ${expect.padEnd(9)}) ${text}`)
  }
  console.log(`MATRIX ${MATRIX.length - fail}/${MATRIX.length} PASS`)
  process.exit(fail ? 1 : 0)
}
const text = get("--text")
const expect = get("--assert")
if (text !== undefined) {
  const res = routeIntent(text)
  console.log(JSON.stringify(res))
  if (expect && res.mode !== expect) {
    console.error(`ASSERT_FAIL expect=${expect} got=${res.mode}`)
    process.exit(1)
  }
} else if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error('usage: node system/aios-core/route-intent.mjs --text "<输入>" [--assert <mode>] | --matrix')
  process.exit(2)
}
