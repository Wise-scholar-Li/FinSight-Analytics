// FinSight WebUI ⇄ 后端工作链 桥接服务（零依赖）
// 定位：面板「启动研究」/「整链」统一任务入口，管理异步任务生命周期：
//   accepted → running → driver_completed → ai_processing → completed / failed
// 接口：GET /status · POST /run · GET /report · GET /task/<id> · GET /tasks
// 兼容：POST /run 无 body 仍触发日链 run-daily-chain.ps1（legacy）；带 JSON {task} 触发真实研究 entry.mjs。
import { createServer } from "node:http"
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { EVIDENCE_ROOT, LOG_ROOT, REPORT_ROOT, RESEARCH_ROOT, SYSTEM_ROOT } from "../../core/paths/index.mjs"

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..")
const SCRIPT = join(ROOT, "driver", "pipeline", "scripts", "run-daily-chain.ps1")
const FS_REPORT = join(ROOT, "driver", "reporting", "fs_report.mjs")
const ENTRY = join(ROOT, "driver", "interfaces", "entry.mjs")
const REPORTS = REPORT_ROOT
const LOGS = LOG_ROOT
const TASK_STORE = join(LOGS, "bridge-tasks.json")
const argPort = process.argv.indexOf("--port")
const PORT = Number(process.env.FIN_BRIDGE_PORT ?? (argPort > -1 ? process.argv[argPort + 1] : 47100))

// A1 (2026-11-16): /run auto-execution entry is DENIED by default.
// Only a server-side start config may enable it; request params/headers cannot change it.
const ALLOW_RUN = process.env.FIN_ALLOW_RUN === "1"
const RESEARCH_TIMEOUT = Number(process.env.FIN_BRIDGE_RESEARCH_TIMEOUT_MS || 600000)

const EXPECTED = [
  "market-state.md",
  "market-state.jsonl",
  "finance-analysis-input.md",
  "finance-analysis-output-flow.md",
  "finance-analysis-output-macro.md",
  "finance-analysis-output-value.md",
  "finance-analysis-output-meta.md",
]
const AI_OUTPUTS = EXPECTED.slice(3)

// 2026-11-14 会话轮换与冻结策略（沿用）
const SESSION_POLICY = {
  weeklyDays: 7,
  ctxTokenLimit: 60000,
  handoff: join(SYSTEM_ROOT, "runtime", "session-handoff", "12-fin-session-handoff.md"),
}

/** 兼容旧 /status 字段（legacy daily-chain 视图） */
const state = {
  running: false,
  phase: "idle",
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  reportDir: null,
  logPath: null,
  missing: [],
  lastError: null,
  aiBin: null,
  aiSession: null,
  aiTokens: 0,
  frozen: null,
}

/** taskId -> task record（持久化到 data/logs/bridge-tasks.json） */
const tasks = new Map()
let activeTaskId = null

function readTasksFile() {
  try {
    const arr = JSON.parse(readFileSync(TASK_STORE, "utf8"))
    if (!Array.isArray(arr)) return
    for (const t of arr) if (t && t.taskId) tasks.set(t.taskId, t)
    for (const t of tasks.values()) {
      if (["accepted", "running", "driver_completed", "ai_processing"].includes(String(t.status))) {
        t.status = "failed"
        t.error = t.error || "bridge-restarted"
        t.finishedAt = t.finishedAt || new Date().toISOString()
      }
    }
  } catch { /* first run */ }
}
function saveTasks() {
  try {
    mkdirSync(LOGS, { recursive: true })
    const arr = [...tasks.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(-50)
    writeFileSync(TASK_STORE, JSON.stringify(arr, null, 1), "utf8")
  } catch { /* best effort */ }
}
if (!existsSync(LOGS)) mkdirSync(LOGS, { recursive: true })
readTasksFile()

function taskById(id) { return tasks.get(String(id || "")) || null }
function taskSummary(t) {
  if (!t) return null
  return {
    taskId: t.taskId, type: t.type, status: t.status, phase: t.phase || t.status,
    runId: t.runId || null, reportPath: t.reportPath || null, archive: t.archive || null,
    createdAt: t.createdAt, startedAt: t.startedAt || null, finishedAt: t.finishedAt || null,
    error: t.error || null,
    request: t.request || null,
    result: t.result || null,
  }
}
function newTaskId(prefix = "task") {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 6)
  return `${prefix}-${stamp}-${rand}`
}
function logTo(t, text) {
  if (!t || !t.logPath) return
  try { appendFileSync(t.logPath, `[${new Date().toISOString()}] ${text}\n`, "utf8") } catch { }
}
function setStatus(t, status) {
  if (!t) return
  t.status = status
  saveTasks()
}
function finishTask(t, status, error = null) {
  if (!t) return
  t.status = status
  t.finishedAt = new Date().toISOString()
  t.error = error || null
  if (t._child && !t._child.killed) { /* child already exited */ }
  if (activeTaskId === t.taskId) {
    activeTaskId = null
    state.running = false
    state.phase = status === "completed" ? "done" : "failed"
    state.finishedAt = t.finishedAt
    state.exitCode = status === "completed" ? 0 : (t.ai && t.ai.exitCode != null ? t.ai.exitCode : (t.driver && t.driver.exitCode != null ? t.driver.exitCode : 1))
    state.lastError = error || null
  }
  saveTasks()
}

/** 最新报告目录（YYYY-MM-DD 目录、按名称取最大） */
function latestReportDir() {
  if (!existsSync(REPORTS)) return null
  const dirs = readdirSync(REPORTS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort()
  if (!dirs.length) return null
  const dir = join(REPORTS, dirs.at(-1))
  return { name: dirs.at(-1), path: dir, files: readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()) }
}

function logLine(text) {
  if (!state.logPath) return
  try { appendFileSync(state.logPath, text + "\n", "utf8") } catch { }
}

/** ① 日链 Driver 脚本 */
function runDailyScript(t) {
  t.phase = "script"
  logTo(t, "script start")
  logLine(`[${new Date().toISOString()}] script start`)
  const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], { cwd: ROOT, windowsHide: true })
  t._child = child
  t.driver = { ...(t.driver || {}), status: "running", startedAt: new Date().toISOString(), exitCode: null }
  child.stdout.on("data", (b) => {
    const text = String(b).trimEnd()
    logLine(text)
    try { appendFileSync(t.logPath, text + "\n", "utf8") } catch { }
  })
  child.stderr.on("data", (b) => {
    const text = "[stderr] " + String(b).trimEnd()
    logLine(text)
    try { appendFileSync(t.logPath, text + "\n", "utf8") } catch { }
  })
  child.on("error", (err) => {
    t.driver = { ...(t.driver || {}), status: "failed", finishedAt: new Date().toISOString(), exitCode: -1, error: String(err) }
    logTo(t, `script error=${String(err)}`)
    finishTask(t, "failed", `script error: ${String(err)}`)
  })
  child.on("close", (code) => {
    const ts = new Date().toISOString()
    t.driver = { ...(t.driver || {}), status: code === 0 ? "completed" : "failed", finishedAt: ts, exitCode: code }
    logTo(t, `script exit=${code}`)
    logLine(`[${ts}] script exit=${code}`)
    if (code !== 0) return finishTask(t, "failed", `script exit ${code}`)
    setStatus(t, "driver_completed")
    startAI(t, 0)
  })
}

function freezeIfNeeded(t, sessionID, tokens) {
  const now = new Date()
  let lastFreeze = null
  if (existsSync(SESSION_POLICY.handoff)) {
    const text = readFileSyncSafe(SESSION_POLICY.handoff)
    const matches = [...text.matchAll(/## 元信息[\s\S]*?时间：([0-9-]{10})/g)]
    if (matches.length) lastFreeze = new Date(matches.at(-1)[1])
  }
  const weekly = !lastFreeze || (now - lastFreeze) / 86400000 >= SESSION_POLICY.weeklyDays
  const tooBig = tokens >= SESSION_POLICY.ctxTokenLimit
  if (!weekly && !tooBig) return
  const latest = latestReportDir()
  const reason = tooBig ? `上下文达阈（${tokens} tok ≥ ${SESSION_POLICY.ctxTokenLimit}）` : `周更（距上次冻结 ≥${SESSION_POLICY.weeklyDays} 天）`
  const block = [
    `# FS-CHAIN-${now.toISOString().slice(0, 10)}`, "",
    "## 元信息",
    `- 时间：${now.toISOString().slice(0, 16).replace("T", " ")}`,
    "- 项目：31-FinSight-Analytics（fin-office）",
    `- 状态：已冻结（${reason}）`,
    `- 会话：${sessionID ?? "-"} ｜ 上下文：${tokens} tok`, "",
    "## 目标",
    "- FinSight 面板一键整链（数据链 → AI 段 4 视角报告）", "",
    "## 已完成",
    `- 数据链 + AI 段触发完成；报告目录：${latest ? latest.name : "-"}`, "",
    "## 待办",
    "- 下一会话：按 user-goal / user-supplement / user-review 最新内容继续整链 / 复核报告", "",
    "## 证据 / 文件",
    `- reports/${latest ? latest.name : "-"}/ ｜ logs/chain-visual-*.log`, "",
    "---", "",
  ].join("\n")
  mkdirSync(join(SESSION_POLICY.handoff, ".."), { recursive: true })
  appendFileSync(SESSION_POLICY.handoff, block, "utf8")
  state.frozen = { at: now.toISOString(), reason, sessionID, tokens, file: SESSION_POLICY.handoff }
  logLine(`[${new Date().toISOString()}] frozen: ${reason} → ${SESSION_POLICY.handoff}`)
}

function readFileSyncSafe(p) { try { return readFileSync(p, "utf8") } catch { return "" } }

function refreshIntegrityBaseline() {
  const script = join(ROOT, "driver", "maintenance", "backbone.mjs")
  if (!existsSync(script)) return { ok: true, skipped: true }
  try {
    const r = spawnSync(process.execPath, [script, "sync", "--quick", "--json"], {
      cwd: ROOT, env: { ...process.env, FINSIGHT_ROOT: ROOT }, encoding: "utf8", timeout: 120000, stdio: "ignore",
    })
    return { ok: r.status === 0, exit: r.status }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

function appendEvidence(task, code, latest) {
  try {
    const f = join(EVIDENCE_ROOT, "03-fin-evidence.md")
    const text = existsSync(f) ? readFileSyncSafe(f) : ""
    const nums = [...text.matchAll(/^### FIN-R(\d+)\b/gm)].map((m) => Number(m[1]))
    const n = (nums.length ? Math.max(...nums) : 0) + 1
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
    const files = latest ? latest.files.length : 0
    mkdirSync(EVIDENCE_ROOT, { recursive: true })
    appendFileSync(f, `\n### FIN-R${n} · ${stamp} · 面板整链\n- 动作：run-daily-chain.ps1（collect/analyze/render）→ fs_report.mjs（读取 viewpoint-* skills + viewpoints.md → flow/macro/value/meta）\n- 结果：task=${task.taskId} status=${task.status} exit=${code} 缺项=${(task.ai && task.ai.missing || []).length}\n- 文件：data/reports/${latest ? latest.name : "-"}（${files} 件）\n- 判据：脚本段数值守卫 43 项（内置）\n`, "utf8")
  } catch (e) { logTo(task, "03 append error: " + e) }
}

/** ② AI 段（日链整链 4 视角）：统一走 fs_report.mjs（读取 viewpoint-* skill，落日期目录） */
function startAI(t, aiAttempt = 0) {
  t.phase = "ai"
  t.status = "ai_processing"
  t.ai = {
    status: "running", startedAt: t.ai?.startedAt || new Date().toISOString(), finishedAt: null,
    exitCode: null, attempt: aiAttempt, missing: [], sessionID: null, tokens: 0,
    bin: "node driver/reporting/fs_report.mjs",
  }
  state.running = true
  state.phase = "ai"
  logTo(t, "ai start (fs_report.mjs -> viewpoint skills)")
  logLine(`[${new Date().toISOString()}] ai start (task=${t.taskId} attempt=${aiAttempt} script=fs_report.mjs)`)
  state.aiBin = t.ai.bin
  state.aiExec = t.ai.bin
  if (!existsSync(FS_REPORT)) {
    t.ai = { ...t.ai, status: "failed", finishedAt: new Date().toISOString(), exitCode: -1, error: "fs-report-missing" }
    return finishTask(t, "failed", "fs-report-missing")
  }
  let stdout = ""
  let buf = ""
  const child = spawn(process.execPath, [FS_REPORT, "--skip-script"], {
    cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, FINSIGHT_ROOT: ROOT, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
  })
  t._child = child
  const onLine = (line) => {
    if (!line.trim()) return
    try { appendFileSync(t.logPath, line.trimEnd().slice(0, 4000) + "\n", "utf8") } catch { }
  }
  child.stdout.on("data", (b) => {
    const text = String(b)
    stdout += text
    logLine(text.trimEnd())
    buf += text
    const lines = buf.split("\n")
    buf = lines.pop() ?? ""
    lines.forEach(onLine)
  })
  child.stderr.on("data", (b) => {
    const text = "[ai stderr] " + String(b).trimEnd().slice(0, 2000)
    logLine(text)
    try { appendFileSync(t.logPath, text + "\n", "utf8") } catch { }
  })
  child.on("error", (err) => {
    t.ai = { ...t.ai, status: "failed", finishedAt: new Date().toISOString(), exitCode: -1, error: String(err) }
    logTo(t, `ai error=${String(err)}`)
    finishTask(t, "failed", `ai error: ${String(err)}`)
  })
  child.on("close", (code) => {
    if (buf.trim()) onLine(buf)
    logTo(t, `ai exit=${code} script=fs_report.mjs`)
    if (code !== 0 && aiAttempt < 1) {
      logTo(t, `ai retry #${aiAttempt + 1}`)
      return startAI(t, aiAttempt + 1)
    }
    const out = parseEntryOutput(stdout)
    const outDate = out && /^\d{4}-\d{2}-\d{2}$/.test(String(out.date || "")) ? String(out.date) : null
    let latest = latestReportDir()
    if (outDate) {
      const dir = join(REPORTS, outDate)
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => { try { return statSync(join(dir, f)).isFile() } catch { return false } }) : []
      latest = { name: outDate, path: dir, files }
    }
    const missing = latest ? EXPECTED.filter((f) => !latest.files.includes(f)) : EXPECTED.slice()
    const aiMissing = AI_OUTPUTS.filter((f) => missing.includes(f))
    const ok = code === 0 && aiMissing.length === 0 && missing.length === 0 && (!out || out.ok !== false)
    t.ai = {
      ...t.ai, status: ok ? "completed" : "failed", finishedAt: new Date().toISOString(),
      exitCode: code, missing, tokens: 0, skills: (out && out.skills) || [],
    }
    t.reportPath = latest ? relative(ROOT, latest.path).replace(/\\/g, "/") : null
    t.result = {
      ok, kind: "daily-chain", reportDir: t.reportPath,
      date: outDate || (latest && latest.name) || null,
      missing, expected: EXPECTED,
      skills: (out && out.skills) || [],
      files: (out && out.fileLinks) || [],
    }
    state.reportDir = latest ? latest.path : null
    state.missing = missing
    if (ok) {
      appendEvidence(t, code, latest)
      const bb = refreshIntegrityBaseline()
      if (bb && !bb.ok) logTo(t, `backbone sync --quick warning: ${bb.error || ("exit=" + bb.exit)}`)
      finishTask(t, "completed")
    } else {
      const reason = code !== 0 ? `fs_report exit ${code}` : (missing.length ? `missing-outputs: ${missing.join(",")}` : "fs_report failed")
      finishTask(t, "failed", reason)
    }
  })
}

/** ③ 真实研究任务：entry.mjs（Driver + P11/P12 + DQ + Archive） */
function parseEntryOutput(stdout) {
  const txt = String(stdout || "").trim()
  if (!txt) return null
  try { const j = JSON.parse(txt); if (j && typeof j === "object") return j } catch { }
  const a = txt.indexOf("{"), b = txt.lastIndexOf("}")
  if (a >= 0 && b > a) { try { const j = JSON.parse(txt.slice(a, b + 1)); if (j && typeof j === "object") return j } catch { } }
  return null
}
function archiveHasRun(runId) {
  try {
    const idx = join(RESEARCH_ROOT, "archive", "index.jsonl")
    if (!existsSync(idx)) return false
    return readFileSync(idx, "utf8").split(/\r?\n/).filter(Boolean).some((l) => { try { return JSON.parse(l).run_id === runId } catch { return l.includes(`"run_id":"${runId}"`) } })
  } catch { return false }
}
function runResearchTask(t) {
  t.phase = "running"
  t.status = "running"
  state.running = true
  state.phase = "running"
  t.startedAt = new Date().toISOString()
  state.startedAt = t.startedAt
  t.driver = { status: "running", startedAt: t.startedAt, finishedAt: null, exitCode: null }
  t.ai = { status: "pending", note: "P11/P12 embedded in entry.mjs", startedAt: null, finishedAt: null }
  saveTasks()
  const taskText = String(t.request?.task || "")
  logTo(t, `task start type=research task=${taskText}`)
  const env = { ...process.env, FINSIGHT_ROOT: ROOT, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
  const child = spawn(process.execPath, [ENTRY, "--task", taskText], { cwd: ROOT, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  t._child = child
  let stdout = "", stderr = "", timedOut = false
  let timer = null
  if (RESEARCH_TIMEOUT > 0) timer = setTimeout(() => { timedOut = true; try { child.kill() } catch { } }, RESEARCH_TIMEOUT)
  child.stdout.on("data", (b) => { stdout += String(b); try { appendFileSync(t.logPath, String(b), "utf8") } catch { } })
  child.stderr.on("data", (b) => { stderr += String(b); try { appendFileSync(t.logPath, "[stderr] " + String(b), "utf8") } catch { } })
  child.on("error", (err) => {
    if (timer) clearTimeout(timer)
    t.driver = { ...t.driver, status: "failed", finishedAt: new Date().toISOString(), exitCode: -1, error: String(err) }
    logTo(t, `task error=${String(err)}`)
    finishTask(t, "failed", `entry error: ${String(err)}`)
  })
  child.on("close", (code) => {
    if (timer) clearTimeout(timer)
    const ts = new Date().toISOString()
    t.driver = { ...t.driver, status: code === 0 && !timedOut ? "completed" : "failed", finishedAt: ts, exitCode: code }
    logTo(t, `driver exit=${code}${timedOut ? " (timeout)" : ""}`)
    if (timedOut) return finishTask(t, "failed", `entry timeout after ${RESEARCH_TIMEOUT}ms`)
    const out = parseEntryOutput(stdout)
    if (code !== 0 || !out || out.ok === false) {
      const msg = timedOut ? "timeout" : (out && out.error ? String(out.error) : (out && out.reason ? String(out.reason) : `entry exit ${code}`))
      t.result = out ? { ok: false, route: out.route || null, status: out.status || null, error: out.error || null, warnings: out.warnings || [] } : null
      return finishTask(t, "failed", msg || "entry failed")
    }
    setStatus(t, "driver_completed")
    const runId = out.runId || null
    const route = out.route || null
    const reportRaw = out.report || null
    let reportPath = null
    if (reportRaw) {
      const abs = resolve(ROOT, String(reportRaw))
      const rel = relative(resolve(ROOT), abs).replace(/\\/g, "/")
      reportPath = (!rel.startsWith("..") && !isAbsolute(rel)) ? rel : String(reportRaw)
    }
    const reportAbs = reportPath ? resolve(ROOT, reportPath) : null
    const reportExists = !!(reportAbs && existsSync(reportAbs))
    t.runId = runId
    t.execution = out.execution || null
    t.research = out.research || null
    t.delivery = out.delivery || null
    t.dq = out.dq || null
    t.reportPath = reportPath
    t.reportExists = reportExists
    t.archive = { status: runId ? (archiveHasRun(runId) ? "archived" : "missing") : "not_applicable", runId: runId || null, error: out.archive_error || null }
    t.phase = "completed"
    t.ai = { status: "completed", note: "P11/P12 embedded in entry.mjs (report/verdict/evidence verified)", startedAt: ts, finishedAt: new Date().toISOString() }
    t.result = {
      ok: true, route, status: out.status || null, runId, execution: t.execution, research: t.research,
      delivery: t.delivery, dq: t.dq, report: reportPath, reportExists,
      warnings: Array.isArray(out.warnings) ? out.warnings : [],
      archive: t.archive.status,
      archiveError: out.archive_error || null,
    }
    logTo(t, `task completed route=${route || "-"} runId=${runId || "-"} reportExists=${reportExists} archive=${t.archive.status}${out.archive_error ? ` archiveError=${out.archive_error}` : ""}`)
    if (runId && (!reportExists || t.archive.status !== "archived")) {
      return finishTask(t, "failed", (!reportExists ? "report-missing" : "archive-missing") + (out.archive_error ? ` (${out.archive_error})` : ""))
    }
    finishTask(t, "completed")
  })
}

function createTask(type, request) {
  if (activeTaskId) {
    const active = taskById(activeTaskId)
    if (active && ["accepted", "running", "driver_completed", "ai_processing"].includes(String(active.status))) {
      return { ok: false, reason: "running", error: "task-running", taskId: activeTaskId, status: active.status, phase: state.phase }
    }
    activeTaskId = null
  }
  if (type === "daily-chain" && (!existsSync(SCRIPT) || !existsSync(FS_REPORT))) return { ok: false, error: "script-missing" }
  if (type === "research" && !existsSync(ENTRY)) return { ok: false, error: "entry-missing" }
  const ts = new Date().toISOString()
  const taskId = newTaskId(type === "research" ? "task" : "chain")
  const stamp = ts.replace(/[:.]/g, "-")
  const logPath = join(LOGS, type === "research" ? `bridge-${taskId}.log` : `chain-visual-${stamp}.log`)
  const task = {
    taskId, type, status: "accepted", phase: "accepted", request: request || {},
    runId: null, execution: null, research: null, delivery: null, dq: null, reportPath: null, reportExists: false,
    archive: null, error: null, result: null,
    driver: { status: "pending", startedAt: null, finishedAt: null, exitCode: null },
    ai: { status: "pending", startedAt: null, finishedAt: null },
    createdAt: ts, startedAt: null, finishedAt: null, logPath,
  }
  tasks.set(taskId, task)
  activeTaskId = taskId
  state.running = true
  state.startedAt = ts
  state.finishedAt = null
  state.exitCode = null
  state.lastError = null
  state.missing = []
  state.reportDir = null
  state.logPath = logPath
  state.frozen = null
  state.aiSession = null
  state.aiTokens = 0
  state.phase = "accepted"
  saveTasks()
  if (type === "research") {
    setImmediate(() => runResearchTask(task))
  } else {
    setImmediate(() => {
      logLine(`[${new Date().toISOString()}] run start`)
      setStatus(task, "running")
      runDailyScript(task)
    })
  }
  return { ok: true, taskId, status: "accepted", type, logPath, hasLogPath: true }
}

const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type",
  "content-type": "application/json; charset=utf-8",
}
function send(res, status, obj) { res.writeHead(status, headers); res.end(JSON.stringify(obj)) }
function readJsonBody(req) {
  return new Promise((resolveBody) => {
    const chunks = []
    req.on("data", (b) => chunks.push(b))
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8").trim()
      if (!txt) { resolveBody({ ok: true, body: null }); return }
      try { resolveBody({ ok: true, body: JSON.parse(txt) }) } catch { resolveBody({ ok: false, error: "invalid-json" }) }
    })
    req.on("error", () => resolveBody({ ok: true, body: null }))
  })
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`)
  if (req.method === "OPTIONS") { res.writeHead(204, headers); res.end(); return }
  if (req.method === "GET" && url.pathname === "/status") {
    const t = taskById(activeTaskId) || [...tasks.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null
    send(res, 200, {
      ...state, expected: EXPECTED, port: PORT, root: ROOT,
      taskId: t ? t.taskId : null,
      runId: t ? t.runId || null : null,
      status: t ? t.status : "idle",
      task: taskSummary(t),
      tasks: [...tasks.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 20).map(taskSummary),
    })
    return
  }
  if (req.method === "GET" && url.pathname === "/tasks") {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 20)))
    const list = [...tasks.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit).map(taskSummary)
    send(res, 200, { ok: true, tasks: list })
    return
  }
  if (req.method === "GET" && url.pathname.startsWith("/task/")) {
    const id = decodeURIComponent(url.pathname.slice("/task/".length))
    const t = taskById(id)
    if (!t) return send(res, 404, { ok: false, error: "task-not-found", taskId: id })
    const reportPath = t.reportPath || null
    const reportAbs = reportPath ? resolve(ROOT, reportPath) : null
    send(res, 200, { ok: true, task: { ...t, reportExists: !!(reportAbs && existsSync(reportAbs)) } })
    return
  }
  if (req.method === "GET" && url.pathname === "/report") {
    const latest = latestReportDir()
    const missing = latest ? EXPECTED.filter((f) => !latest.files.includes(f)) : EXPECTED.slice()
    send(res, 200, { ok: !!(latest && missing.length === 0), available: !!latest, latest, expected: EXPECTED, missing })
    return
  }
  if (req.method === "POST" && url.pathname === "/run") {
    // A1: deny BEFORE creating/spawning any task.
    if (!ALLOW_RUN) return send(res, 403, { ok: false, error: "run-disabled", hint: "server-side FIN_ALLOW_RUN=1 required" })
    const parsed = await readJsonBody(req)
    if (!parsed.ok) return send(res, 400, { ok: false, error: "invalid-json" })
    const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {}
    const taskText = typeof body.task === "string" ? body.task.trim() : ""
    let result
    if (taskText) {
      result = createTask("research", { task: taskText, kind: body.kind || null, command: body.command || null })
    } else {
      result = createTask("daily-chain", { task: "", kind: body.kind || null, command: body.command || null })
    }
    send(res, result.ok ? 200 : 409, result)
    return
  }
  send(res, 404, { error: "not-found" })
}).listen(PORT, "127.0.0.1", () => {
  console.log(`[fin-bridge] listening http://127.0.0.1:${PORT} · script=${SCRIPT} · entry=${ENTRY}`)
})
