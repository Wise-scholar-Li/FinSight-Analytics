/**
 * @file deepseek-cache-summary.mjs
 * @brief DeepSeek 缓存用量「每轮摘要」核心逻辑库（纯函数，无副作用，可独立单测）。
 * @details
 *   职责：把 `opencode-deepseek-cache` 插件产出的 `.opencode/deepseek-cache-usage.jsonl`
 *   解析为「轮次」指标，并按规则生成一行 `[DeepSeek Cache]` 摘要。
 *   边界：本文件不读磁盘、不调 opencode、不打印；读盘与钩子挂载见
 *        `.opencode/plugins/deepseek-cache-summary.js`。
 *   数据真源：JSONL 三类记录（见下），字段语义以插件源码 `cache-stats.ts` 为准。
 *
 *   JSONL 记录类型：
 *     1) fingerprint : {"t","hit":0,"miss":0,"type":"fingerprint","pc","fp"}
 *     2) baseline    : {"t","type":"baseline","sessionID","input","cacheRead","cacheWrite","output","fp"}
 *     3) usage       : {"t","hit","miss","write","output","fp","model"}
 *
 *   关键口径（不可随意改）：
 *     - `baseline.cacheRead` 是**累计值**，禁止累加；命中/未命中只累加 `usage.hit/miss`。
 *     - 输出 token 取 `baseline.output`（`usage.output` 常为 0）。
 *
 * @author   AI（opencode）
 * @version  1.0
 * @date     2026-09-28
 * 修改日志：
 *   2026-09-28 v1.0 新建：解析 / 配对 / 指标 / 判定 / 格式化。
 */

/** 摘要行统一前缀标记（DeepSeek 默认；GLM 见 PROVIDERS）。 */
export const MARKER = '[DeepSeek Cache]'

/** 各 provider 的摘要前缀与显示名。 */
export const PROVIDERS = {
    deepseek: { prefix: '[DeepSeek Cache]', label: 'DeepSeek' },
    glm: { prefix: '[GLM Cache]', label: 'GLM' },
}

/** 取 provider 前缀；未知 provider 回退 DeepSeek。 */
export function providerPrefix(provider) {
    return (PROVIDERS[provider] || PROVIDERS.deepseek).prefix
}

/**
 * @brief 从模型 / 供应商信息推断 provider。
 * @param {{providerID?:string, modelID?:string, model?:string}} info 模型信息。
 * @return {'glm'|'deepseek'} 命中 GLM 关键字返回 glm，否则 deepseek。
 * @note 依据 providerID / modelID 中的关键字，避免依赖具体型号列表。
 */
export function detectProvider(info) {
    const text = `${info?.providerID || ''} ${info?.modelID || ''} ${info?.model || ''}`.toLowerCase()
    if (/glm|zhipu|bigmodel|chatglm|智谱/.test(text)) return 'glm'
    return 'deepseek'
}

/** 最终总结报告锚点：AI 输出含此行时视为「最终报告」，摘要插入其正上方。 */
export const REPORT_MARKER_DEFAULT = '修改项'

/**
 * 默认计价（CNY / 每百万 token）。
 * **本地静态元数据**：写死在配置/默认里，插件本地读取、本地计算；
 * **绝不每轮联网搜索**（搜索会经模型产生额外 token）。厂商调价时由用户手动改，
 * 或在用户显式指令下由脚本/一次性更新 —— 都不经过模型。
 * 单价默认取用户确认值；实际生效以 `cache-usage.config.json` 的 `pricing` 为准。
 */
export const DEFAULT_PRICING = {
    enabled: true, // false = 完全关闭费用计算（摘要不含费用）
    provider: 'deepseek', // 仅标注用；单价以字段为准
    currency: 'CNY', // 币种；CNY 显示 ¥
    updated: null, // 定价基准日期（YYYY-MM-DD，仅标注，不参与计算）
    cacheHitPerMillion: 0.02,
    cacheMissPerMillion: 1.0,
    cacheWritePerMillion: 1.0,
    outputPerMillion: 4.0,
    peak: null, // 可选：高峰时段单价覆盖集（与 offPeakHours 配合）
    offPeak: null, // 可选：空闲时段单价覆盖集
    offPeakHours: null, // 可选：空闲时段 [起,止)（本地时区小时，如 [0,8]）
}

/** 币种 → 符号（未知币种退化为空前缀 + 币种码）。 */
const CURRENCY_SYMBOL = { CNY: '¥', RMB: '¥', USD: '$', EUR: '€' }

/** 金额格式化：按币种加符号，固定 4 位小数（小额费用可辨）。 */
function money(currency, value) {
    const symbol = CURRENCY_SYMBOL[currency]
    const n = num(value).toFixed(4)
    return symbol ? `${symbol}${n}` : `${n} ${currency || ''}`.trim()
}

/** 归一化计价对象（字段缺失/非法一律回退默认），保证下游只见到数。 */
function normalizePricing(pricing) {
    const p = { ...DEFAULT_PRICING, ...(pricing && typeof pricing === 'object' ? pricing : {}) }
    return {
        enabled: p.enabled !== false,
        provider: typeof p.provider === 'string' ? p.provider : DEFAULT_PRICING.provider,
        currency: typeof p.currency === 'string' && p.currency ? p.currency : DEFAULT_PRICING.currency,
        updated: typeof p.updated === 'string' && p.updated ? p.updated : null,
        cacheHitPerMillion: num(p.cacheHitPerMillion),
        cacheMissPerMillion: num(p.cacheMissPerMillion),
        cacheWritePerMillion: num(p.cacheWritePerMillion),
        outputPerMillion: num(p.outputPerMillion),
    }
}

/**
 * @brief 解析生效单价（支持可选分时段）。
 * @param {object} pricing 配置中的 pricing 段。
 * @param {number} whenMs 计费时刻（毫秒）；默认当前时间。
 * @return {object} 归一化单价（含 enabled / currency / 四项单价）。
 * @note 分时段规则：仅当 `offPeakHours=[起,止)`（本地时区小时）存在时启用；
 *       命中窗口 → 叠加 `offPeak`，否则叠加 `peak`；两段均缺 → 用基础单价。
 */
export function resolvePricing(pricing, whenMs = Date.now(), provider = 'deepseek') {
    const base = { ...DEFAULT_PRICING, ...(pricing && typeof pricing === 'object' ? pricing : {}) }
    // 多模型定价表（裁定 1）：按 provider 选模型；DeepSeek 分峰谷，GLM 走 flat
    const models = base.models && typeof base.models === 'object' ? base.models : null
    if (models) {
        const key = (base.providerModels && base.providerModels[provider]) || base.defaultModel || provider
        const entry = models[key] || models[base.defaultModel]
        if (entry) {
            const rate = entry.flat
                ? entry.flat
                : (resolvePeriod(base, whenMs).tier === 'peak' ? (entry.peak || entry.offPeak) : (entry.offPeak || entry.peak))
            if (rate) {
                return normalizePricing({
                    ...base,
                    cacheHitPerMillion: num(rate.hit),
                    cacheMissPerMillion: num(rate.miss),
                    outputPerMillion: num(rate.out),
                    cacheWritePerMillion: num(rate.write !== undefined ? rate.write : base.cacheWritePerMillion),
                })
            }
        }
    }
    // 兼容：扁平定价 + 峰谷覆盖（offPeakHours / DeepSeek 默认规则）
    const period = resolvePeriod(base, whenMs)
    const overlay = period.tier === 'peak' ? base.peak : base.offPeak
    const chosen = overlay && typeof overlay === 'object' ? { ...base, ...overlay } : base
    return normalizePricing(chosen)
}

/**
 * @brief 判定计费时段（空闲 / 高峰）。
 * @param {object} pricing pricing 段（读 `offPeakHours` 覆盖）。
 * @param {number} whenMs 计费时刻（毫秒）；默认当前时间。
 * @return {{tier:'peak'|'offpeak', label:'高峰'|'空闲', note:string, source:'hours'|'deepseek'}}
 * @note 判定优先用配置 `offPeakHours=[起,止)`（本地时区小时）；未配置则按 **DeepSeek 北京时间规则**：
 *       工作日 09:00–12:00 / 14:00–18:00 = 高峰，其余时段与周末 = 空闲。
 *       中国法定节假日无法离线判定 → 工作日结果附「（未校验节假日）」提示。
 */
export function resolvePeriod(pricing, whenMs = Date.now()) {
    const base = { ...DEFAULT_PRICING, ...(pricing && typeof pricing === 'object' ? pricing : {}) }
    const hours = Array.isArray(base.offPeakHours) ? base.offPeakHours : null
    if (hours && hours.length === 2 && Number.isFinite(hours[0]) && Number.isFinite(hours[1])) {
        const [start, end] = hours
        const hour = new Date(whenMs).getHours()
        const inOffPeak = start <= end ? hour >= start && hour < end : hour >= start || hour < end
        return {
            tier: inOffPeak ? 'offpeak' : 'peak',
            label: inOffPeak ? '空闲' : '高峰',
            note: '',
            source: 'hours',
        }
    }
    // periodRules（裁定 1：peakWindows + utcOffsetHours；周末/调休周末 → off-peak）
    const rules = base.periodRules
    if (rules && Array.isArray(rules.peakWindows)) {
        const off = Number.isFinite(rules.utcOffsetHours) ? rules.utcOffsetHours : 8
        const local = new Date(whenMs + off * 3600 * 1000)
        const day = local.getUTCDay() // 0=周日 .. 6=周六
        const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
        let inPeak = false
        for (const w of rules.peakWindows) {
            const days = Array.isArray(w.weekdays) ? w.weekdays : [1, 2, 3, 4, 5]
            if (!days.includes(day)) continue
            const [sh, sm] = String(w.start || '00:00').split(':').map(Number)
            const [eh, em] = String(w.end || '00:00').split(':').map(Number)
            if (minutes >= sh * 60 + sm && minutes < eh * 60 + em) { inPeak = true; break }
        }
        const isWeekend = day === 0 || day === 6
        return {
            tier: inPeak ? 'peak' : 'offpeak',
            label: inPeak ? '高峰' : '空闲',
            note: isWeekend ? '' : '（未校验节假日）',
            source: 'rules',
        }
    }
    // DeepSeek 北京时间（UTC+8）规则
    const beijing = new Date(whenMs + 8 * 3600 * 1000)
    const day = beijing.getUTCDay() // 0=周日 .. 6=周六
    const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes()
    const isWeekend = day === 0 || day === 6
    const inPeak =
        !isWeekend && ((minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60))
    return {
        tier: inPeak ? 'peak' : 'offpeak',
        label: inPeak ? '高峰' : '空闲',
        note: isWeekend ? '' : '（未校验节假日）',
        source: 'deepseek',
    }
}

/**
 * @brief 计算单轮费用（纯函数，本地）。
 * @param {object} usage 用量：至少含 { hit, miss, write?, output? }（可为 pairTurns 的 turn）。
 * @param {object|null} baseline 配对基线：兜底提供 output（usage.output 缺省时）。
 * @param {object} pricing 已解析或原始 pricing（内部会归一）。
 * @return {{currency,hit,miss,write,output,hitCost,missCost,writeCost,inputCost,outputCost,totalCost}}
 * @note 输入费用 = hit×命中单价 + miss×未命中单价 + write×写入单价；
 *       输出费用 = output×输出单价；单价按「每百万 token」折算。
 */
export function computeTurnCost(usage, baseline, pricing) {
    const p = normalizePricing(pricing)
    const hit = num(usage && usage.hit)
    const miss = num(usage && usage.miss)
    const write = num(usage && usage.write)
    const output = num(baseline && baseline.output) || num(usage && usage.output)
    const M = 1_000_000
    const hitCost = (hit * p.cacheHitPerMillion) / M
    const missCost = (miss * p.cacheMissPerMillion) / M
    const writeCost = (write * p.cacheWritePerMillion) / M
    const inputCost = hitCost + missCost + writeCost
    const outputCost = (output * p.outputPerMillion) / M
    return {
        currency: p.currency,
        hit,
        miss,
        write,
        output,
        hitCost,
        missCost,
        writeCost,
        inputCost,
        outputCost,
        totalCost: inputCost + outputCost,
    }
}

/**
 * @brief 汇总费用（本轮 + 累计 + 节省）。
 * @param {object} report computeReport 的返回。
 * @param {object} config 配置（读取 config.pricing）。
 * @param {number} whenMs 计费时刻；默认当前时间。
 * @return {object} { enabled, pricing, period, currency, latest, cumulative }
 *   - period：{ tier:'peak'|'offpeak', label:'高峰'|'空闲', note }
 *   - cumulative：{ hit,miss,write,output,inputCost,outputCost,totalCost,turns,noCacheTotal,saved,savedRate }
 * @note 「无缓存花费」= 全部输入按未命中计 + 输出；节省 = 无缓存花费 − 实际费用。
 */
export function computeCostReport(report, config = DEFAULT_CONFIG, whenMs = Date.now()) {
    const provider = config && config.provider === 'glm' ? 'glm' : 'deepseek'
    const pricing = resolvePricing(config && config.pricing, whenMs, provider)
    const period = resolvePeriod(config && config.pricing, whenMs) // 空闲/高峰档位（展示用）
    if (!pricing.enabled) return { enabled: false, pricing, period }
    const turns = (report && report.turns) || []
    const M = 1_000_000
    const cum = { hit: 0, miss: 0, write: 0, output: 0, inputCost: 0, outputCost: 0, totalCost: 0 }
    for (const turn of turns) {
        const c = computeTurnCost(turn, null, pricing)
        cum.hit += c.hit
        cum.miss += c.miss
        cum.write += c.write
        cum.output += c.output
        cum.inputCost += c.inputCost
        cum.outputCost += c.outputCost
        cum.totalCost += c.totalCost
    }
    const latest = report && report.latest ? computeTurnCost(report.latest, null, pricing) : null
    const noCacheTotal = ((cum.hit + cum.miss) * pricing.cacheMissPerMillion) / M + cum.outputCost
    const saved = noCacheTotal - cum.totalCost
    const savedRate = noCacheTotal > 0 ? saved / noCacheTotal : null
    return {
        enabled: true,
        pricing,
        period,
        currency: pricing.currency,
        latest,
        cumulative: { ...cum, turns: turns.length, noCacheTotal, saved, savedRate },
    }
}

// ---------------------------------------------------------------------------
// 会话可信度算法（§四 · 后台，仅参与计算；中间量禁止进入明面输出）
// ---------------------------------------------------------------------------

/** 会话可信度算法参数（§4.1）。 */
export const SESSION_PARAMS = {
    PREHEAT: 3,
    EWMA_ALPHA: 0.3,
    BASELINE_WINDOW: 5,
    TREND_WINDOW: 5,
    STREAK_THRESHOLD: 3,
    CONFIDENCE_CAP: 0.95,
    NEUTRAL_SCORE: 0.75,
    ANCHOR_DECAY_START: 20,
    ANCHOR_DECAY_RATE: 0.01,
}

/** 线性回归斜率（x = 0..n-1）。点数 < 2 → 0。 */
function linregSlope(ys) {
    const n = ys.length
    if (n < 2) return 0
    const meanX = (n - 1) / 2
    const meanY = ys.reduce((a, b) => a + b, 0) / n
    let numr = 0
    let den = 0
    for (let i = 0; i < n; i++) {
        numr += (i - meanX) * (ys[i] - meanY)
        den += (i - meanX) ** 2
    }
    return den === 0 ? 0 : numr / den
}

/**
 * @brief 会话可信度算法（§四）。后台计算；明面只取其 level / trendLabel（分数不外露）。
 * @param {Array<object>} turns computeReport().turns。
 * @param {object} config 配置（可含 session 覆盖 §4.1 参数）。
 * @return {object} {rounds,ewma,baseline,slope,slopeNorm,streak,absStab,prefixChanged,
 *   decay,weight,score,level,icon,trendLabel,warnings,offset,preheat,dist}
 */
/**
 * @brief §4.3 会话可信度分档（明面映射）。
 * @param {number} score 综合分 [0,1]。
 * @param {number} rounds 会话轮数。
 * @param {object} P 参数（含 confHigh / confMid / PREHEAT）。
 * @return {'预热期'|'高'|'中'|'低'}
 */
export function levelOf(score, rounds, P = SESSION_PARAMS) {
    const high = Number.isFinite(P.confHigh) ? P.confHigh : 0.80
    const mid = Number.isFinite(P.confMid) ? P.confMid : 0.55
    if (rounds <= (P.PREHEAT || 3)) return '预热期'
    if (score >= high) return '高'
    if (score >= mid) return '中'
    return '低'
}

function scoreSession(list, P) {
    const rounds = list.length
    const H = list.map((t) => (num(t.hit) + num(t.miss)) > 0 ? num(t.hit) / (num(t.hit) + num(t.miss)) : 0)

    let ewma = null // 指数加权
    for (const h of H) ewma = ewma === null ? h : P.EWMA_ALPHA * h + (1 - P.EWMA_ALPHA) * ewma

    const afterPreheat = H.slice(P.PREHEAT, P.PREHEAT + P.BASELINE_WINDOW)
    const baseline = afterPreheat.length ? afterPreheat.reduce((a, b) => a + b, 0) / afterPreheat.length : null

    const slope = linregSlope(H.slice(-P.TREND_WINDOW))
    const slopeNorm = Math.max(-1, Math.min(1, slope * 10))

    const last3 = H.slice(-3)
    const streak = last3.length ? last3.filter((h) => h > 0.85).length / 3 : 0

    const hits = list.map((t) => num(t.hit))
    const meanHit = hits.length ? hits.reduce((a, b) => a + b, 0) / hits.length : 0
    const absStab = meanHit > 0 ? Math.min(1, num(list[rounds - 1] && list[rounds - 1].hit) / meanHit) : 0

    const cur = list[rounds - 1] || {}
    const prev = list[rounds - 2] || {}
    const prefixChanged = cur.fp && prev.fp && cur.fp !== prev.fp ? 1 : 0

    const N_anchor = rounds // 距锚点轮数（锚点刷新机制待补，暂以会话轮数近似）
    const decay = Math.max(0.75, 1 - Math.max(0, N_anchor - P.ANCHOR_DECAY_START) * P.ANCHOR_DECAY_RATE)
    const weight = Math.min(P.CONFIDENCE_CAP, 1 - 1 / (1 + rounds * 0.1))

    const e = ewma === null ? 0 : ewma
    const raw =
        e * 0.40 +
        (baseline === null ? 0 : (1 - Math.abs(e - baseline)) * 0.20) +
        ((1 + slopeNorm) / 2) * 0.15 +
        streak * 0.10 +
        absStab * 0.10 +
        (1 - prefixChanged) * 0.05
    const score = raw * decay * weight + (1 - weight) * P.NEUTRAL_SCORE

    const level = levelOf(score, rounds, P)
    const icon = level === '预热期' ? '⏳' : level === '高' ? '✅' : level === '中' ? '⚠️' : '❌'

    const trendLabel = slope > 0.02 ? '↗ 改善' : slope < -0.02 ? '↘ 恶化' : '→ 稳定'

    const lowCount = H.filter((h) => h < 0.5).length
    const warnings = []
    if (ewma !== null && ewma < 0.70) warnings.push('EWMA<0.70')
    if (slope < -0.02) warnings.push('趋势下降')
    if (streak < 0.33) warnings.push('连续性不足')
    if (N_anchor >= 30) warnings.push('锚点久未刷新')
    if (lowCount >= 2) warnings.push('低可信度≥2')

    return {
        rounds, ewma, baseline, slope, slopeNorm, streak, absStab, prefixChanged,
        decay, weight, score, level, icon, trendLabel, warnings, offset: warnings.length >= 2, preheat: P.PREHEAT,
    }
}

/**
 * @brief 会话可信度算法（§四）·公开入口；附逐轮「可信度分布」（按前缀重算，预热轮不计）。
 * @param {Array<object>} turns computeReport().turns。
 * @param {object} config 配置（可含 session 覆盖 §4.1 参数）。
 * @return {object} scoreSession 结果 + { dist:{高,中,低} }。
 */
export function computeSessionStats(turns, config = DEFAULT_CONFIG) {
    const cfg = mergeConfig(config)
    const P = {
        ...SESSION_PARAMS,
        ...(cfg.session || {}),
        confHigh: cfg.thresholds.confHigh,
        confMid: cfg.thresholds.confMid,
    }
    const list = Array.isArray(turns) ? turns : []
    const base = scoreSession(list, P)
    const dist = { 高: 0, 中: 0, 低: 0 }
    for (let i = 1; i <= list.length; i++) {
        const s = scoreSession(list.slice(0, i), P)
        if (dist[s.level] !== undefined) dist[s.level]++
    }
    return { ...base, dist }
}

/**
 * @brief 汇总「明面展示用」费用。
 * @param {object} cost computeCostReport 的返回。
 * @return {{total:number,noCache:number,saved:number,savedRate:number|null}} 元。
 * @note 2026-10-24 修订：`total` 改为**含命中输入费**（`inputCost + outputCost`），
 *       与「输入分命中/未命中、都要计入本轮费用」口径一致；`noCache` 仍按全量未命中价估算。
 */
function displayCost(cost) {
    const M = 1_000_000
    const missRate = cost.pricing.cacheMissPerMillion
    const total = cost.cumulative.inputCost + cost.cumulative.outputCost
    const noCache = ((cost.cumulative.hit + cost.cumulative.miss) * missRate) / M + cost.cumulative.outputCost
    const saved = noCache - total
    return { total, noCache, saved, savedRate: noCache > 0 ? saved / noCache : null }
}

/**
 * @brief 生成费用区块（§2.1 第 2–3 行）。
 * @param {object} report computeReport 的返回。
 * @param {object} config 配置。
 * @param {number} whenMs 计费时刻；默认当前时间。
 * @return {string|null} 两行文本（本轮费用 / 会话累计）；无本轮数据或未启用 → null。
 * @note 本轮费用 = 命中输入费 + 未命中输入费 (+ 写入费) + 输出费（2026-10-24 起三者全列）；金额 4 位、tokens 千分位。
 */
export function buildCostBlock(report, config = DEFAULT_CONFIG, whenMs = Date.now()) {
    const cfg = mergeConfig(config)
    const cost = computeCostReport(report, cfg, whenMs)
    if (!cost.enabled || !cost.latest) return null // 无本轮数据 → 不出费用块（§六.5）
    const st = computeSessionStats(report && report.turns, cfg)
    const cur = cost.currency
    const l = cost.latest
    const roundTotal = l.inputCost + l.outputCost
    const d = displayCost(cost)
    const savedPct = d.savedRate === null ? null : d.savedRate * 100
    const stamp = cost.pricing.updated ? ` · 定价 ${cost.pricing.updated}` : ''
    const per = cost.period && cost.period.label ? ` · ${cost.period.label}时段` : ''
    const cumRate = report && Object.prototype.hasOwnProperty.call(report, 'cumulativeRate') ? report.cumulativeRate : null
    const baseTxt = st.baseline === null ? '—' : pct(st.baseline)
    return [
        `本轮费用 | 输入 命中 ${fmt(l.hit)} ${money(cur, l.hitCost)} + 未命中 ${fmt(l.miss)} ${money(cur, l.missCost)}${l.write > 0 ? ` + 写入 ${fmt(l.write)} ${money(cur, l.writeCost)}` : ''} + 输出 ${fmt(l.output)} ${money(cur, l.outputCost)} = 总计 ${money(cur, roundTotal)}${stamp}${per}`,
        `会话累计 | 模型调用 ${fmt(st.rounds)} 次（含工具往返） | 累计命中率 ${cumRate === null ? '—' : pct(cumRate)}（基线 ${baseTxt} / 趋势 ${st.trendLabel}） | 累计费用 ${money(cur, d.total)} | 节省 ${money(cur, d.saved)}${savedPct === null ? '' : ` (${savedPct.toFixed(1)}%)`}`,
    ].join('\n')
}

/**
 * @brief §2.4 偏移预警块（触发时追加，纯函数）。
 * @param {object} stats computeSessionStats 的返回。
 * @param {object} config 配置。
 * @return {string|null} 三行预警；未触发返回 null。
 */
export function buildOffsetWarning(stats, config = DEFAULT_CONFIG) {
    const cfg = mergeConfig(config)
    if (!stats || !stats.offset) return null
    return [
        `${emoji(cfg, ' ❌')} 偏移预警 | 当前可信度 ${stats.level}（${stats.score.toFixed(2)}）`.trim(),
        `触发原因 | ${stats.warnings.join(' ｜ ')}`,
        '建议动作 | 刷新锚点（重述任务目标）或开启新会话',
    ].join('\n')
}

/**
 * @brief §2.5 会话统计块（供 `/session` / `/stats` 查询）。
 * @param {object} report computeReport 的返回。
 * @param {object} config 配置。
 * @return {string} 统计块（多行）。
 */
export function buildSessionStatsLine(report, config = DEFAULT_CONFIG) {
    const cfg = mergeConfig(config)
    const turns = Array.isArray(report && report.turns) ? report.turns : []
    const st = computeSessionStats(turns, cfg)
    const cost = computeCostReport(report || {}, cfg)
    const cur = cost.currency
    const d = displayCost(cost)
    const savedPct = d.savedRate !== null ? `（${(d.savedRate * 100).toFixed(1)}%）` : ''
    const cumRate = report && Object.prototype.hasOwnProperty.call(report, 'cumulativeRate') ? report.cumulativeRate : null
    return [
        `📊 本会话统计 | 已执行 ${fmt(st.rounds)} 轮（预热 ${st.preheat} 轮）`,
        `累计费用 ${money(cur, d.total)} | 节省 ${money(cur, d.saved)}${savedPct}`,
        `累计命中率 ${cumRate === null ? '—' : pct(cumRate)} ${st.icon} | 基线 ${st.baseline === null ? '—' : pct(st.baseline)} | 趋势 ${st.trendLabel}`,
        `可信度分布 | 高 ${st.dist['高']} | 中 ${st.dist['中']} | 低 ${st.dist['低']}`,
        `最近一轮 | 可信度：${st.level} | 前缀变动 ${st.prefixChanged} 次 | 距锚点 ${st.rounds} 轮`,
        `统计置信度 ${st.weight.toFixed(2)}`,
    ].join('\n')
}

/**
 * 默认配置。字段沿用用户方案 schema，另补三个内部字段：
 * pairToleranceMs（配对时间容差）、maxTailBytes（增量读取上限）、summaryLogPath（兜底日志）。
 */
export const DEFAULT_CONFIG = {
    enabled: true,
    provider: 'auto', // 'auto' | 'deepseek' | 'glm'；auto = 按模型自动推断
    dataSource: 'auto', // 'auto' | 'jsonl'（DeepSeek）| 'plugin_hook'（GLM，读消息 tokens）
    filePath: null, // null = 按 provider 自动定位（见插件 resolveJsonlPath）
    windowSize: 10, // 最近 N 轮滚动统计窗口
    appendToOutput: false, // 默认「严格 0」：不写进助手正文，避免回传模型；仅入日志
    logToConsole: false, // 是否同时写 opencode 应用日志
    showEmoji: true, // 是否显示 emoji
    showCumulative: true, // 是否显示累计命中率
    showCost: true, // 摘要行是否附带「本轮/累计费用」（本地计算，0 token）
    emphasize: true, // 用 Markdown 标记标签（0 token；核心数据不染色）
    emphasizeStyle: 'bold', // 标签标记样式：'bold'（默认，不用斜体）/ 'italic' / 'none'
    pricing: DEFAULT_PRICING, // 计价（本地费用计算；字段见 DEFAULT_PRICING）
    language: 'zh-CN',
    thresholds: {
        goodRate: 0.8, // 命中率 >= goodRate => 不弹窗（绿色）
        warnRate: 0.5, // 命中率 >= warnRate => 轻量弹窗
        confHigh: 0.80, // §4.3 会话可信度：综合分 >= confHigh => 高
        confMid: 0.55, // §4.3：>= confMid => 中；否则低
        missWarn: null, // 未命中量告警阈值；null = 按 provider 自动（deepseek 500 / glm 5000）
        missDominance: 2, // 未命中突增倍数
        coldStartRounds: 2, // 会话前 N 轮豁免弹窗（冷启动，命中低属正常）
    },
    abortThreshold: 0.5, // 命中率 < 此值时弹窗含「取消任务，中止输出」
    fallbackModel: 'zai-coding-plan/glm-5.3-flash', // 备用模型（自动 fallback）
    muteForSession: false, // 本会话不再提醒（运行期可变；不落盘则新会话恢复）
    pairToleranceMs: 100, // baseline 与 usage 的时间容差（实测同轮差约 1ms）
    maxTailBytes: 512 * 1024, // 单次读取文件末尾上限，用于增量/大文件保护
    summaryLogPath: null, // null = 自动定位 <project>/.opencode/deepseek-cache-summary.log
    reportMarker: REPORT_MARKER_DEFAULT, // 最终报告锚点（摘要插入其正上方）
    reportLogPath: null, // null = 与 summaryLogPath 相同
    toastOnReport: false, // 是否用 TUI toast 带外提示（0 token；默认关）
    switchLogPath: null, // null = ~/.config/opencode/model-switch.log（决策日志）
}

/** 数值归一：非有限数或负数一律归 0，防止坏数据污染统计。 */
function num(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * @brief 取生效的未命中告警阈值。
 * @param {'deepseek'|'glm'} provider 生效 provider。
 * @param {object} thresholds 已合并的阈值。
 * @return {number} 阈值（配置显式值优先，否则按 provider 默认）。
 */
function missWarnFor(provider, thresholds) {
    if (typeof thresholds?.missWarn === 'number') return thresholds.missWarn
    return provider === 'glm' ? 5000 : 500
}

/** 判定一条记录是否为 usage（无 type，且带数值 hit/miss）。 */
function isUsageRecord(record) {
    if (!record || typeof record !== 'object') return false
    if (record.type) return false // fingerprint / baseline 已带 type，直接排除
    return typeof record.hit === 'number' || typeof record.miss === 'number'
}

/**
 * @brief 宽容解析 JSONL 文本为记录数组。
 * @param {string} text 原始文本（可能包含空行 / 坏行 / 末行被截断）。
 * @return {Array<object>} 成功解析的记录；坏行静默跳过（不抛异常）。
 */
export function parseJsonl(text) {
    const records = []
    if (typeof text !== 'string' || text.length === 0) return records
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (!line) continue // 空行跳过
        try {
            records.push(JSON.parse(line))
        } catch {
            // 坏 JSON：可能是并发写入导致的半行，跳过，下次再读
        }
    }
    return records
}

/**
 * @brief 把记录序列配对为「轮次」（baseline + 其后最近的 usage）。
 * @param {Array<object>} records 记录数组（按文件顺序）。
 * @param {number} toleranceMs 时间容差（毫秒）。
 * @return {Array<object>} 轮次数组；每项含 input/hit/miss/write/output/rate 等。
 * @note 配对规则：fp 相同（任一为空则视为可配），且时间差在容差内；
 *       容差外则退化为「最近一个 fp 相同的前置 baseline」。
 */
export function pairTurns(
    records,
    toleranceMs = DEFAULT_CONFIG.pairToleranceMs,
    provider = 'deepseek',
) {
    const isGlm = provider === 'glm' // GLM：无 baseline，input = 命中 + 未命中（= prompt 总量）
    const turns = []
    let lastBaseline = null // 最近的、尚未被后续 usage 消耗的 baseline

    for (const record of records) {
        if (!record || typeof record !== 'object') continue

        // baseline：仅记录为「最近基线」，等待其后的 usage
        if (record.type === 'baseline') {
            lastBaseline = record
            continue
        }
        // fingerprint：与命中率无关，跳过
        if (record.type === 'fingerprint') continue
        // 其它非 usage 记录：跳过
        if (!isUsageRecord(record)) continue

        const hit = num(record.hit)
        const miss = num(record.miss)
        const write = num(record.write)

        // 尝试与本轮 baseline 配对（先容差内，再退化为最近同 fp）
        let base = null
        if (lastBaseline) {
            const sameFp = !lastBaseline.fp || !record.fp || lastBaseline.fp === record.fp
            const dt = Math.abs(num(record.t) - num(lastBaseline.t))
            if (sameFp && dt <= toleranceMs) base = lastBaseline
            else if (sameFp) base = lastBaseline
        }

        // 输出 token：GLM 取 usage.output；DeepSeek 取 baseline.output（usage.output 常为 0）
        const output = isGlm ? num(record.output) : base ? num(base.output) : num(record.output)
        // 输入 token：GLM = prompt 总量（命中+未命中）；DeepSeek = baseline.input
        const input = isGlm ? hit + miss : base ? num(base.input) : 0

        turns.push({
            t: num(record.t),
            id: record.id,
            fp: record.fp || (base ? base.fp : undefined),
            sessionID: base ? base.sessionID : record.sessionID,
            input,
            hit,
            miss,
            write,
            output,
            total: isGlm ? input : input + hit + miss,
            rate: hit + miss > 0 ? hit / (hit + miss) : null,
            paired: isGlm ? true : !!base,
        })
    }

    return turns
}

/**
 * @brief 解析生效的 provider（显式优先，否则按探测结果）。
 * @param {string} configProvider 配置值（auto / deepseek / glm）。
 * @param {string} detected 自动探测结果（deepseek / glm）。
 * @return {'deepseek'|'glm'} 生效 provider。
 */
export function resolveProvider(configProvider, detected) {
    if (configProvider && configProvider !== 'auto') return configProvider
    return detected === 'glm' ? 'glm' : 'deepseek'
}

/**
 * @brief 把一条 assistant 消息的 tokens 转为用量记录（GLM 用，usage 形态）。
 * @param {object} tokens opencode 归一化 tokens：{ input, output, cache:{read,write} }。
 * @param {{id?:string, model?:string, t?:number, sessionID?:string}} meta 附加信息（messageID / 模型 / 时间 / 会话）。
 * @return {object|null} 用量记录；无有效数据（全 0 或非法）返回 null。
 * @note GLM 为隐式缓存，无 write；命中取 cache.read，未命中取 input，输出取 output。
 */
export function tokensToUsageRecord(tokens, meta = {}, provider = 'glm') {
    if (!tokens || typeof tokens !== 'object') return null
    const hit = num(tokens.cache && tokens.cache.read)
    const miss = num(tokens.input)
    const output = num(tokens.output)
    if (hit === 0 && miss === 0 && output === 0) return null // 无有效 token，跳过
    const t = num(meta.t) || Date.now()
    return {
        t,
        ...(meta.id ? { id: meta.id } : {}),
        ...(meta.sessionID ? { sessionID: meta.sessionID } : {}),
        hit,
        miss,
        write: provider === 'deepseek' ? num(tokens.cache && tokens.cache.write) : 0,
        output,
        ...(meta.model ? { model: meta.model } : {}),
        provider,
    }
}

/** 求和小工具。 */
function sum(list) {
    return list.reduce((acc, v) => acc + num(v), 0)
}

/**
 * @brief 计算综合报告（单轮 / 累计 / 最近窗口 / 判定 / 可信度）。
 * @param {Array<object>} records JSONL 记录。
 * @param {object} config 已合并默认值的配置。
 * @param {string} [sessionID] 会话 ID；提供则**只统计该会话**（累计口径 = 当前会话上下文）。
 * @return {object} 报告对象；无数据时 turns 为空、latest 为 null。
 */
export function computeReport(records, config = DEFAULT_CONFIG, sessionID = null) {
    const cfg = config || DEFAULT_CONFIG
    const thresholds = { ...DEFAULT_CONFIG.thresholds, ...(cfg.thresholds || {}) }
    const provider = cfg.provider === 'glm' ? 'glm' : 'deepseek' // 'auto' 已在插件侧解析；此处仅 glm 特殊
    const allTurns = pairTurns(records, cfg.pairToleranceMs, provider)
    // 累计口径 = 仅当前会话上下文（跨会话混入无关因素，不利于观察主线偏离）；
    // sessionID 缺省时向后兼容 → 不过滤。
    const turns = sessionID ? allTurns.filter((x) => x.sessionID === sessionID) : allTurns

    // 累计命中率：只累加 usage 的 hit/miss（不含 baseline 的累计 cacheRead）
    const sumHit = sum(turns.map((x) => x.hit))
    const sumMiss = sum(turns.map((x) => x.miss))
    const cumTotal = sumHit + sumMiss
    const cumulativeRate = cumTotal > 0 ? sumHit / cumTotal : null

    // （原「最近窗口命中率 recentRate」已删除：死代码，且规则禁止滚动平均）

    const latest = turns.length > 0 ? turns[turns.length - 1] : null
    const previous = turns.length > 1 ? turns[turns.length - 2] : null

    // 冷启动判定（provider 相关）
    let coldStart = false
    if (latest && latest.rate !== null) {
        if (provider === 'glm') {
            // GLM：前 coldStartRounds 轮内且命中未达良好 → 建缓存中（低命中属正常）
            coldStart = turns.length <= thresholds.coldStartRounds && latest.rate < thresholds.goodRate
        } else if (latest.fp) {
            // DeepSeek：当前 fp 首次出现 且 命中率偏低
            const firstIdx = turns.findIndex((x) => x.fp === latest.fp)
            coldStart = firstIdx === turns.length - 1 && latest.rate < thresholds.warnRate
        }
    }

    // 指纹变化：本轮 fp 与上一轮不同
    const fpChanged = !!(latest && previous && latest.fp && previous.fp && latest.fp !== previous.fp)

    // 连续低命中：最近 3 轮命中率均 < warnRate
    const last3 = turns.slice(-3)
    const continuousLow =
        last3.length === 3 && last3.every((x) => x.rate !== null && x.rate < thresholds.warnRate)

    // 未命中突增：相对上一轮「明显上升」才叫突增（需上一轮已有未命中作对照）
    // 判据：上一轮 miss > 0，且本轮 miss > missDominance 倍上一轮，且绝对值 > max(1000, missWarn)
    const missSpike = !!(
        latest &&
        previous &&
        previous.miss > 0 &&
        latest.miss > thresholds.missDominance * previous.miss &&
        latest.miss > Math.max(1000, missWarnFor(provider, thresholds))
    )

    return {
        provider,
        turns,
        latest,
        previous,
        sumHit,
        sumMiss,
        cumulativeRate,
        windowSize: Math.min(turns.length, Math.max(1, cfg.windowSize || 10)),
        coldStart,
        fpChanged,
        continuousLow,
        missSpike,
        thresholds,
    }
}

/**
 * @brief 计算可信度标签。
 * @return {{label: string, icon: string}} 例如 {label:'可信度高', icon:'✅'}
 * @note 口径以用户方案「示例输出」为准：命中率达标即高（未命中突增除外），
 *       `missWarn` 仅用于低命中提示，不作「高」的硬门槛（方案示例 miss=968 仍为高）。
 */
export function confidenceOf(report, config = DEFAULT_CONFIG) {
    const t = report.thresholds || { ...DEFAULT_CONFIG.thresholds, ...(config.thresholds || {}) }
    const latest = report.latest
    if (!latest || latest.rate === null) return { label: '未知', icon: '❓' }
    if (report.missSpike) return { label: '低', icon: '⚠️' }
    if (latest.rate >= t.goodRate) return { label: '高', icon: '✅' }
    if (latest.rate >= t.warnRate) return { label: '中', icon: '🟡' }
    return { label: '低', icon: '⚠️' }
}

/** 千分位格式化整数。 */
function fmt(value) {
    return Math.round(num(value)).toLocaleString('en-US')
}

/** 百分比格式化，rate 为 null 时返回 null。 */
function pct(rate) {
    if (rate === null || rate === undefined) return null
    // 防「仍有未命中却显示 100.0%」的假象（2026-10-24 修复）：
    // 未达 100% 时自动增加小数位，直到能显示出差异；真正 100% 才显示 100.0%
    for (let d = 1; d <= 4; d += 1) {
        const txt = (rate * 100).toFixed(d)
        if (rate >= 1 || Number(txt) < 100) return `${txt}%`
    }
    return '<100%'
}

/** 依据配置挑选 emoji（关闭时返回空串）。 */
function emoji(config, value) {
    return config.showEmoji ? value : ''
}

/** （原 appendCostParts 已删：费用改由 buildCostBlock 独立成块，不再并入摘要行。） */

/**
 * @brief 生成一行缓存摘要（前缀按 provider 取 `[DeepSeek Cache]` / `[GLM Cache]`）。
 * @param {object} report computeReport 的返回。
 * @param {object} config 配置。
 * @return {string} 摘要行（不含换行）；无数据时返回「无缓存数据」行。
 */
export function buildSummaryLine(report, config = DEFAULT_CONFIG) {
    const cfg = mergeConfig(config)
    const provider = cfg.provider === 'glm' ? 'glm' : 'deepseek'
    const prefix = providerPrefix(provider)
    const latest = report && report.latest

    // 无任何用量 → 明面只报「无数据」（不编造命中率）
    if (!latest) {
        return `${prefix}${emoji(cfg, ' ❓')} 无缓存数据（本 session 尚无 usage 记录）`
    }

    const turns = Array.isArray(report.turns) ? report.turns : []
    const st = computeSessionStats(turns, cfg)

    // §2.3 冷启动 / 无本轮数据：1 行，仅会话累计
    if (latest.rate === null) {
        const cost = computeCostReport(report, cfg)
        const parts = [
            `${prefix}${emoji(cfg, ' 🟢')} 会话累计`,
            `模型调用 ${fmt(st.rounds)} 次（含工具往返）`,
            `累计命中率 ${report.cumulativeRate === null ? '—' : pct(report.cumulativeRate)}`,
        ]
        if (cost.enabled) {
            parts.push(`累计费用 ${money(cost.currency, cost.cumulative.totalCost)}`)
            parts.push(
                `节省 ${money(cost.currency, cost.cumulative.saved)}` +
                (cost.cumulative.savedRate === null ? '' : ` (${(cost.cumulative.savedRate * 100).toFixed(1)}%)`),
            )
        }
        return parts.join(' | ')
    }

    // §2.1 / §2.2 第 1 行（本轮）；预热期不出「可信度」
    const isPreheat = st.level === '预热期'
    const inTok = latest.hit + latest.miss
    const head = isPreheat
        ? `${prefix}${emoji(cfg, ' ⏳')} 预热期（第 ${st.rounds}/${st.preheat} 轮）`
        : `${prefix}${emoji(cfg, ' ' + st.icon)} 本轮`
    const parts = [
        head,
        `命中率 ${pct(latest.rate)}（命中 ${fmt(latest.hit)} / 输入 ${fmt(inTok)}）`,
        `未命中 ${fmt(latest.miss)}`,
        `输出 ${fmt(latest.output)}`,
    ]
    if (!isPreheat) parts.push(`可信度 ${st.level}`)
    return parts.join(' | ')
}

/** 弹窗选项（按区间）。warn=轻量，bad=重量。 */
export const DECISION_OPTIONS = {
    warn: [
        '切换 GLM 继续分析',
        '切换 GLM + 解锁已有知识库索引',
        '切换 GLM + 全工程关键字搜索',
        '取消任务，中止输出',
        '本次会话不再提醒',
    ],
    bad: [
        '切换 GLM 继续分析',
        '切换 GLM + 全 SDK 全盘索引',
        '切换 GLM + 全工程关键字搜索',
        '取消任务，中止输出',
        '本次会话不再提醒',
    ],
}

/**
 * @brief 生成单轮决策载荷（只对本轮负责，不累积历史）。
 * @param {object} report computeReport 的返回（含 latest / coldStart）。
 * @param {object} config 配置（会经 mergeConfig 归一）。
 * @return {object} 决策：{active, tier, rate, miss, hit, consumed, projected, abortSave, options, reason, ...}
 * @note
 *   - tier：good（≥goodRate，不弹）/ warn（≥warnRate，轻量弹）/ bad（<warnRate，重量弹）。
 *   - 冷启动豁免**仅适用于 warn（50%–80%）**；bad（<50%）**不豁免**，首轮即弹（严重未命中需立即干预）。
 *   - muteForSession=true 时全部静音（active=false）。
 *   - consumed = 本轮 prompt 合计 + 输出；projected/abortSave 为**估算**。
 */
export function buildDecision(report, config = DEFAULT_CONFIG) {
    const cfg = mergeConfig(config)
    const provider = cfg.provider === 'glm' ? 'glm' : 'deepseek'
    const base = { prefix: providerPrefix(provider), provider }
    const latest = report && report.latest

    if (!latest || latest.rate === null) return { active: false, reason: '无缓存数据', ...base }

    const hit = latest.hit
    const miss = latest.miss
    const inputTotal = hit + miss
    const consumed = inputTotal + latest.output // 本轮实际计费 token（近似）
    const projected = consumed // 下一轮预计消耗（粗估，与本轮同量级）
    const abortSave = projected // 中止可节省（= projected）
    const turnCount = report && Array.isArray(report.turns) ? report.turns.length : 0
    const common = {
        ...base, rate: latest.rate, hit, miss, inputTotal, consumed, projected, abortSave, turnCount,
    }

    const { goodRate, warnRate, coldStartRounds } = cfg.thresholds
    let tier = 'bad'
    if (latest.rate >= goodRate) tier = 'good'
    else if (latest.rate >= warnRate) tier = 'warn'

    // 命中良好：不弹
    if (tier === 'good') return { active: false, reason: '命中良好', tier, ...common }

    // 会话静音：全部不弹（含 bad）
    if (cfg.muteForSession) return { active: false, reason: '本次会话静音', muted: true, tier, ...common }

    // 冷启动豁免：**仅 warn（50%–80%）**；bad（<50%）不豁免
    if (tier === 'warn' && turnCount <= coldStartRounds) {
        return { active: false, reason: '冷启动豁免', coldStart: true, tier, ...common }
    }

    const abortOffered =
        latest.rate < (typeof cfg.abortThreshold === 'number' ? cfg.abortThreshold : 0.5)
    return {
        active: true,
        tier,
        abortOffered,
        options: DECISION_OPTIONS[tier].slice(),
        ...common,
    }
}

/**
 * @brief 由决策载荷生成弹窗文案（供 AI 调 `question` / `AskUserQuestion` 使用）。
 * @param {object} decision buildDecision 的返回。
 * @param {object} config 配置。
 * @return {string|null} 弹窗文本；decision 非 active 返回 null。
 * @note 未命中来源**降级为聚合级**：opencode 无 per-file 缓存归属，不编造文件。
 */
export function buildDecisionPrompt(decision, config = DEFAULT_CONFIG) {
    if (!decision || !decision.active) return null
    const n = (x) => Math.round(x).toLocaleString('en-US')
    const lines = []
    lines.push('⚠️ 缓存命中率偏低')
    lines.push('')
    lines.push(`本轮命中率: ${(decision.rate * 100).toFixed(0)}%`)
    lines.push(`未命中 Token: ${n(decision.miss)}`)
    lines.push(`已消耗 Token: ${n(decision.consumed)}`)
    lines.push(`预计继续消耗: ${n(decision.projected)}（估算）`)
    lines.push(`中止可节省: 约 ${n(decision.abortSave)} Token（估算）`)
    lines.push('')
    lines.push('未命中的上下文来源（聚合级，opencode 无 per-file 缓存归属）:')
    lines.push(`  - 未命中 Token: ${n(decision.miss)}`)
    lines.push(`  - 本轮输入合计: ${n(decision.inputTotal)}（命中 ${n(decision.hit)}）`)
    lines.push('')
    lines.push('请选择处理方式:')
    for (const opt of decision.options) lines.push(`[ ${opt} ]`)
    return lines.join('\n')
}

/**
 * @brief 生成决策日志行（写入 model-switch.log）。
 * @param {object} decision 决策载荷。
 * @param {string} choice 用户选择。
 * @param {string} result 执行结果。
 * @return {string} 单行日志。
 */
export function formatDecisionLog(decision, choice, result) {
    const ts = new Date().toISOString()
    const rate =
        decision && typeof decision.rate === 'number' ? `${(decision.rate * 100).toFixed(1)}%` : 'n/a'
    const tier = decision && decision.tier ? decision.tier : '-'
    return `${ts} 本轮命中率=${rate} tier=${tier} 选择=${choice || '-'} 动作=${result || '-'}`
}

/**
 * @brief 判断文本是否包含「最终报告锚点」。
 * @param {string} text 待判断文本。
 * @param {string} marker 锚点字符串，默认「修改项：」。
 * @return {boolean} 含锚点返回 true。
 */
export function hasReportMarker(text, marker = REPORT_MARKER_DEFAULT) {
    return typeof text === 'string' && typeof marker === 'string' && marker.length > 0 && text.includes(marker)
}

/**
 * @brief 在「锚点行」正上方插入一行（纯函数，仅做文本拼接）。
 * @param {string} text 原文。
 * @param {string} line 要插入的摘要行。
 * @param {string} marker 锚点，默认「修改项：」。
 * @return {{text: string, inserted: boolean}}
 *   - inserted=true ：已插入，text 为新文本。
 *   - inserted=false：未插入（原文已含 MARKER / 无锚点 / 参数非法），text 原样返回。
 * @note 优先按「行首」匹配锚点，找不到再退化为「包含」匹配。
 */
export function insertAboveMarker(text, line, marker = REPORT_MARKER_DEFAULT) {
    if (typeof text !== 'string' || typeof line !== 'string' || line.length === 0) {
        return { text, inserted: false }
    }
    if (text.includes(MARKER)) return { text, inserted: false } // 幂等：已含摘要
    if (!hasReportMarker(text, marker)) return { text, inserted: false } // 无锚点

    const lines = text.split(/\r?\n/)
    let at = lines.findIndex((l) => l.startsWith(marker)) // 行首匹配
    if (at < 0) at = lines.findIndex((l) => l.includes(marker)) // 包含匹配
    if (at < 0) return { text, inserted: false }

    lines.splice(at, 0, line)
    return { text: lines.join('\n'), inserted: true }
}

/**
 * @brief 深度合并用户配置到默认配置。
 * @param {object} user 用户配置（可缺字段）。
 * @return {object} 合并后的完整配置。
 */
export function mergeConfig(user) {
    const src = user && typeof user === 'object' ? user : {}
    return {
        ...DEFAULT_CONFIG,
        ...src,
        thresholds: { ...DEFAULT_CONFIG.thresholds, ...(src.thresholds || {}) },
        pricing: { ...DEFAULT_PRICING, ...(src.pricing || {}) },
    }
}

/**
 * 固定的「标签」词表：**只给这些标签加斜体**，数值/金额/百分比等核心数据一律不动。
 * 词表固定，避免引入额外样式与插件。
 */
export const EMPHASIS_LABELS = [
    '[DeepSeek Cache]',
    '[GLM Cache]',
    '本轮输入',
    '本轮费用',
    '本轮',
    '会话累计',
    '累计命中率',
    '累计费用',
    '累计',
    '命中率',
    '可信度',
    '基线',
    '趋势',
    '预热期',
    '偏移预警',
    '高峰时段',
    '空闲时段',
    '修改项',
    '时间',
]

/** （原 EMPHASIS_RE 已删：emphasize 改为内联「最长优先·单次替换」正则。） */

/**
 * @brief 用 Markdown 标记**标签**（默认**粗体** `**标签**`；可切斜体 / 关闭）。
 * @param {string} text 原文（本插件自生成的块）。
 * @param {'bold'|'italic'|'none'} [style] 标记样式，默认 `'bold'`（**不用斜体**）。
 * @return {string} 标签加上标记后的文本。
 * @note 只用固定词表 `EMPHASIS_LABELS`；纯字符串拼接 → **0 token**；幂等（先清标记再加）。
 */
export function emphasize(text, style = 'bold') {
    if (typeof text !== 'string') return text
    // 清理已有标记，确保幂等性
    const clean = text.replace(/\*+/g, '')

    // 标准化：所有标签/标题统一使用粗体，数值保持原样
    if (style === 'none') return clean

    // 标签词表：**最长优先、单次替换**（避免「命中率」被「命中」、「本轮费用」被「本轮」二次破坏）
    const labels = [
        ...EMPHASIS_LABELS,
        '输入', '输出', '未命中', '命中', '节省', '指纹', '变化', '可能', '失效', '本地',
        '明细', '模型', '轮次', '消耗', '统计', '缓存', 'DeepSeek', 'GLM', '费用', '请求',
        '定价', '时段', '空闲', '高峰', '本轮', '会话累计', '累计命中率', '基线', '趋势',
        '预热期', '偏移预警', '触发原因', '建议动作',
    ]
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(labels.slice().sort((a, b) => b.length - a.length).map(esc).join('|'), 'g')

    let result = clean.replace(re, (m) => `**${m}**`)
    result = result.replace(/(✅|📊|💰|📈|⚠️|❌|🟢|⏳)/g, (m) => `**${m}**`)
    return style === 'italic' ? result.replace(/\*\*/g, '*') : result
}
