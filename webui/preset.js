/**
 * @brief FinSight 面板 → 标准输入文本生成器（唯一真源）
 * @details
 *   1) FUNCTIONS = 金融分析功能清单（模板 / 参数 / 示例 / 参数校验）；
 *   2) build(kind, vals) 生成标准自然语言需求 nl，并封装为单行标准输入文本；
 *   3) catalog() 导出全部功能的标准输入文本目录（面板文档 / 测试共用，禁止另写副本）。
 *   面板按钮只负责生成一行标准输入文本，交给当前 OpenCode 会话执行；
 *   不直接调用研究引擎，不拼接多条命令，不允许注入。
 *   用法：FSPreset.build('stock', { subject: '宁德时代', focus: '现金流' })
 *        FSPreset.catalog()                # 返回全部功能的标准输入文本目录
 */
;(function (global) {
  'use strict'

  var ENTRY = 'node driver/interfaces/entry.mjs'
  var DAILY_REPORT = 'node driver/reporting/fs_report.mjs'
  var PREFIX = '执行 FinSight：'

  /** 清理用户输入：去换行/引号/反引号/分号与管道，防止参数错位或命令注入 */
  function clean(v) {
    return String(v == null ? '' : v)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/["'`]/g, '')
      .replace(/[;&|<>$]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /** 功能模板（每条 nl 都会经过 clean + 单行 wrapper，永不直接拼接命令） */
  var KINDS = {
    daily: function () {
      return { ok: true, nl: '按第一版分析目标与规则生成今日A股市场分析日报', command: DAILY_REPORT }
    },
    stock: function (v) {
      var subject = clean(v.subject)
      if (!subject) return { ok: false, ask: '请填写股票代码或公司名称' }
      var focus = clean(v.focus)
      return { ok: true, nl: '分析' + subject + (focus ? '的' + focus : '的营收、盈利能力与现金流') }
    },
    multi: function (v) {
      var list = clean(v.subjects).split(/[、,，\s]+/).map(clean).filter(Boolean)
      if (list.length < 2) return { ok: false, ask: '请至少填写两家公司（用、或逗号分隔）' }
      return { ok: true, nl: '对比' + list.join('、') + '的估值与财务' }
    },
    industry: function (v) {
      var subject = clean(v.subject)
      if (!subject) return { ok: false, ask: '请填写行业名称' }
      return { ok: true, nl: '分析' + subject + '行业的发展趋势与竞争格局' }
    },
    market: function (v) {
      var span = clean(v.span) || '最近三个月'
      return { ok: true, nl: '观察' + span + '的A股市场表现与行业轮动' }
    },
    theme: function (v) {
      var subject = clean(v.subject)
      if (!subject) return { ok: false, ask: '请填写主题名称（如 机器人 / AI算力）' }
      return { ok: true, nl: '研究' + subject + '产业链的投资机会' }
    },
    archive: function (v) {
      var op = clean(v.op) || 'list'
      var s = clean(v.subject)
      if (op === 'list') return { ok: true, nl: s ? '查询' + s + '的历史研究' : '查询最近的历史研究' }
      if (op === 'open') return s ? { ok: true, nl: '打开' + s + '最近一次研究报告' } : { ok: false, ask: '请填写要打开的标的' }
      if (op === 'compare') return s ? { ok: true, nl: '比较' + s + '最近两次研究' } : { ok: false, ask: '请填写要比较的标的' }
      if (op === 'continue') return s ? { ok: true, nl: '继续' + s + '上次研究，重点更新' + (clean(v.focus) || '现金流') } : { ok: false, ask: '请填写要续研的标的' }
      return { ok: false, ask: '未知档案操作' }
    },
  }

  /** 功能目录（元数据 + 示例；标准文本由 build 动态生成，保证与面板一致） */
  var FUNCTIONS = [
    { key: 'daily', kind: 'daily', label: '金融分析日报（第一版默认）', params: '无（读取第一版分析目标/规则/补充数据）', template: '按第一版分析目标与规则生成今日A股市场分析日报', example: {}, desc: '第一版默认金融分析日报：市场状态（五维评分/判据）+ 资金/宏观/价值三视角 + 元分析；数据日=最后交易日；无需输入研究对象。' },
    { key: 'stock', kind: 'stock', label: '个股研究', params: 'subject 必填；focus 可选', template: '分析{subject}的{focus|营收、盈利能力与现金流}', example: { subject: '宁德时代' }, desc: '单只股票/公司：默认分析营收、盈利能力与现金流，可按 focus 指定重点。' },
    { key: 'multi', kind: 'multi', label: '股票对比', params: 'subjects 必填（≥2 家）', template: '对比{subjects}的估值与财务', example: { subjects: '宁德时代、比亚迪、亿纬锂能' }, desc: '多只股票横向对比估值与财务，标的用顿号或逗号分隔。' },
    { key: 'industry', kind: 'industry', label: '行业研究', params: 'subject 必填', template: '分析{subject}行业的发展趋势与竞争格局', example: { subject: '动力电池' }, desc: '分析指定行业的发展趋势、竞争格局与代表公司。' },
    { key: 'market', kind: 'market', label: '市场观察', params: 'span 可选（默认最近三个月）', template: '观察{span}的A股市场表现与行业轮动', example: { span: '最近三个月' }, desc: '观察指定区间的 A 股市场表现与行业轮动。' },
    { key: 'theme', kind: 'theme', label: '主题研究', params: 'subject 必填', template: '研究{subject}产业链的投资机会', example: { subject: 'AI算力' }, desc: '研究指定主题/产业链的投资机会（行业 + 代表公司）。' },
    { key: 'archive:list', kind: 'archive', op: 'list', label: '历史查询', params: 'subject 可选', template: '查询{subject|最近}的历史研究', example: { subject: '宁德时代', op: 'list' }, desc: '按标的查询历史研究归档记录。' },
    { key: 'archive:open', kind: 'archive', op: 'open', label: '打开报告', params: 'subject 必填', template: '打开{subject}最近一次研究报告', example: { subject: '宁德时代', op: 'open' }, desc: '打开指定标的最近一次研究报告。' },
    { key: 'archive:compare', kind: 'archive', op: 'compare', label: '比较两次', params: 'subject 必填', template: '比较{subject}最近两次研究', example: { subject: '宁德时代', op: 'compare' }, desc: '比较指定标的最近两次研究的可比值。' },
    { key: 'archive:continue', kind: 'archive', op: 'continue', label: '继续研究', params: 'subject 必填；focus 可选（默认现金流）', template: '继续{subject}上次研究，重点更新{focus|现金流}', example: { subject: '宁德时代', focus: '现金流变化', op: 'continue' }, desc: '基于上次研究继续研究，重点更新指定维度。' },
  ]

  /** 封装为单行标准输入文本：执行 FinSight：node driver/interfaces/entry.mjs --task "<nl>" */
  function wrap(nl) {
    var oneLine = clean(nl)
    return PREFIX + ENTRY + ' --task "' + oneLine + '"'
  }

  /** 组装标准输入文本（单行命令 + 纯需求文本 nl 一并返回） */
  function build(kind, vals) {
    var fn = KINDS[kind]
    if (!fn) return { ok: false, text: '', ask: '未知功能' }
    var r = fn(vals || {})
    if (!r.ok) return { ok: false, text: '', ask: r.ask }
    var nl = clean(r.nl)
    // daily = 第一版整链日报入口（fs_report.mjs）；其余 = 唯一业务分发器 entry.mjs
    var text = r.command ? PREFIX + r.command : wrap(nl)
    return { ok: true, text: text, nl: nl }
  }

  /** 自由文本/兜底：同样走唯一 wrapper（不另拼命令） */
  function buildRaw(raw) {
    var nl = clean(raw)
    if (!nl) return { ok: false, text: '', ask: '请填写研究需求' }
    return { ok: true, text: wrap(nl), nl: nl }
  }

  /** 标准输入文本目录（从模板 + build 生成，文档/测试/面板共用） */
  function catalog() {
    return FUNCTIONS.map(function (d) {
      var vals = Object.assign({}, d.example || {})
      if (d.op) vals.op = d.op
      var built = build(d.kind, vals)
      return {
        key: d.key, kind: d.kind, op: d.op || null, label: d.label,
        params: d.params, template: d.template, desc: d.desc,
        example: d.example, nl: built.nl, standardText: built.text,
      }
    })
  }

  var api = {
    build: build,
    buildRaw: buildRaw,
    wrap: wrap,
    clean: clean,
    catalog: catalog,
    kinds: Object.keys(KINDS),
    entry: ENTRY,
    dailyReport: DAILY_REPORT,
    prefix: PREFIX,
  }
  global.FSPreset = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof globalThis !== 'undefined' ? globalThis : this)
