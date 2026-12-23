/**
 * @brief P12 五分类研究推理（从 core.mjs 抽出，便于独立维护）
 * @details 输入：任务、依赖产物(JSON 文件路径)、markdown 清单
 *          输出：带五分类与真实引用校验的 markdown
 */
import { existsSync, readFileSync } from 'node:fs'

const TYPES = ['fact', 'calc', 'infer', 'opinion', 'unknown']
const LABEL = { fact: '事实（fact）', calc: '计算（calc）', infer: '推断（infer）', opinion: '观点（opinion）', unknown: '未知（unknown）' }

/** 关键指标确定性摘录：长 JSON 截断时仍把估值等后段指标送入 P12，避免“输入未提供”误判 */
export function metricsDigest(jsonFiles) {
  const lines = []
  for (const f of jsonFiles || []) {
    if (!f || !existsSync(f)) continue
    let j
    try { j = JSON.parse(readFileSync(f, 'utf8')) } catch { continue }
    const who = (j.subject && (j.subject.code || j.subject.name || j.subject.type)) || ''
    for (const [part, v] of Object.entries(j.parts || {})) {
      const nums = Object.entries((v || {}).metrics || {}).filter(([, x]) => typeof x === 'number' && Number.isFinite(x))
      if (nums.length) lines.push(`- ${who}/${part}: ${nums.map(([k, x]) => `${k}=${x}`).join(', ')}`)
    }
  }
  return lines.join('\n')
}

/** 收集真实指标/证据索引（用于校验 LLM 引用，而不是相信它自证） */
export function buildIndexes(jsonFiles) {
  const metricIdx = new Set()
  const evIdx = new Set()
  for (const f of jsonFiles || []) {
    if (!f || !existsSync(f)) continue
    let j
    try { j = JSON.parse(readFileSync(f, 'utf8')) } catch { continue }
    const code = (j.subject || {}).code || ''
    for (const [, v] of Object.entries(j.parts || {})) {
      for (const k of Object.keys((v || {}).metrics || {})) {
        metricIdx.add(k)
        if (code) metricIdx.add(`${code}:${k}`)
      }
      for (const e of (v || {}).evidence || []) if (e?.file) evIdx.add(String(e.file))
    }
  }
  return { metricIdx, evIdx }
}

/** 校验并规整 claims */
export function normalizeClaims(rawClaims, metricIdx, evIdx) {
  const problems = []
  const claims = (Array.isArray(rawClaims) ? rawClaims : []).map((c, i) => {
    const id = c.id || `C${String(i + 1).padStart(3, '0')}`
    const type = TYPES.includes(c.type) ? c.type : 'unknown'
    const mr = (c.metric_refs || []).filter((m) => metricIdx.has(m) || metricIdx.has(String(m).split(':').pop()))
    const er = (c.evidence_refs || []).filter((e) => evIdx.has(e))
    const lost = (c.metric_refs || []).length - mr.length + ((c.evidence_refs || []).length - er.length)
    if (lost > 0) problems.push(`${id}: 有 ${lost} 条引用无法在真实产物中定位`)
    if (type === 'calc' && mr.length === 0) problems.push(`${id}: calc 缺少有效 metric_refs`)
    if (type === 'fact' && er.length === 0) problems.push(`${id}: fact 缺少有效 evidence_refs`)
    return { ...c, id, type, metric_refs: mr, evidence_refs: er }
  })
  return { claims, problems }
}

/** 渲染为 markdown（按五分类分组 + 引用校验） */
export function renderP12(claims, problems, j, metricIdx, evIdx) {
  const by = (t) => claims.filter((c) => c.type === t)
  const sec = (title, list) => (list.length
    ? ['', `## ${title}`, ...list.map((c) => `- **${c.id}** ${c.claim}${c.value != null ? `（${c.value}${c.unit || ''}）` : ''}${c.metric_refs?.length ? ` ｜指标:${c.metric_refs.join(',')}` : ''}${c.evidence_refs?.length ? ` ｜证据:${c.evidence_refs.join(',')}` : ''}${(c.limitations || []).length ? ` ｜限制:${c.limitations.join('；')}` : ''}`)]
    : [])
  return [
    '## 研究结论（五分类）',
    ...sec(LABEL.fact, by('fact')),
    ...sec(LABEL.calc, by('calc')),
    ...sec(LABEL.infer, by('infer')),
    ...sec(LABEL.opinion, by('opinion')),
    ...sec(LABEL.unknown, by('unknown')),
    '',
    '## 引用校验',
    `- claims=${claims.length} ｜ 指标索引=${metricIdx.size} ｜ 证据索引=${evIdx.size}`,
    ...(problems.length ? problems.map((p) => `- ❌ ${p}`) : ['- ✅ 全部引用可在真实产物中定位']),
    '',
    '## 主要风险', ...((j.risks || []).map((r) => `- ${r}`)),
    '',
    '## 数据缺口', ...((j.gaps || []).map((g) => `- ${g}`))
  ].join('\n')
}

/** 构造提示词（五分类 + 引用约束） */
export function buildPrompt(task, input, multiHint, metricIdx, evIdx) {
  return [
    '你是 FinSight 研究推理器（P12）。只输出 JSON：{"claims":[...],"risks":["..."],"gaps":["..."]}。',
    '每条 claim = {"id":"C001","type":"fact|calc|infer|opinion|unknown","subject":"代码或行业","claim":"一句话结论",',
    '"value":数值或null,"unit":"%|倍|亿元|null","period":"YYYY-MM-DD或null","metric_refs":["指标名"],"evidence_refs":["证据文件"],"reasoning":"依据","limitations":["限制"]}。',
    '硬规则：fact 必须有 evidence_refs；calc 必须有 metric_refs 且 value 取自输入真实数值；infer 必须写明依据的 claim 编号；',
    '比较类表述（高于/低于/快于/慢于/超过/不及）必须与引用指标的真实数值方向一致：数值小的不得写成"高于"，反向表述会被判定为与数据矛盾；',
    '指标可用性以输入 metrics 为准：输入中存在数值的指标，不得写"无法给出/缺少/不可得/未提供"；确实无值时才写 unknown 并说明缺什么；',
    '估值指标：输入 metrics 含 pe_ttm/pb/ps_ttm/pe_pct_self/ps_pct_self 时，不得称"缺少估值倍数/无法量化估值高低"；只能说明缺少历史/同行比较等具体维度；存在倍数不等于低估或高估；',
    '比率计算必须同单位：涉及"元/亿元"混合的指标时，优先使用 metrics 中带 _yi（亿元）后缀的版本（如 net_profit_yi / revenue_yi），不得把元与亿元直接相除；',
    '偿债能力如输入含 current_ratio/quick_ratio/debt_to_eqt/ocf_to_debt/interestdebt_yi，必须据此分析短期偿债、资本结构与现金流偿债能力；只有确实无这些指标时才写 unknown；',
    'opinion 必须明确是 AI 判断；证据不足一律 unknown 并写明缺什么。禁止编造输入中不存在的数值；禁止把 infer/opinion 写成 fact。',
    `可用指标名（必须从中选）：${[...metricIdx].slice(0, 120).join(', ')}`,
    `可用证据文件：${[...evIdx].slice(0, 20).join(', ')}`,
    '若输入是「研究计划/缺口清单」而非数据结果，则全部用 unknown，并在 gaps 说明。',
    `研究任务：${task}`,
    multiHint || '',
    '真实分析输入：',
    input
  ].filter(Boolean).join('\n')
}
