/**
 * Doctor engine: resolves config, runs checks in a deterministic order, scores
 * the host and renders the human/model-facing report.
 * @module dsh-winready/engine
 */
import { CATEGORIES, CHECKS } from './checks.js'

/** Default plugin configuration; mirrors the Schemastery schema in index.js. */
export const DEFAULT_CONFIG = Object.freeze({
  webPort: 3080,
  longPathWarnAt: 180,
  tempStaleDays: 7,
  allowAutoFix: true,
  disabledChecks: [],
})

const SEVERITIES = ['ok', 'info', 'warn', 'fail']
const CHECK_BY_ID = new Map(CHECKS.map(check => [check.id, check]))
const CHECK_ORDER = new Map(CHECKS.map((check, index) => [check.id, index]))
const SCORE_PENALTY = { fail: 20, warn: 8, info: 0, ok: 0 }
const STATUS_LABELS = {
  healthy: 'HEALTHY(健康)',
  degraded: 'DEGRADED(需注意)',
  at_risk: 'AT_RISK(有风险)',
  unsupported: 'UNSUPPORTED(非 Windows 平台)',
}

/** Normalize a raw config object into complete, validated values. */
export function resolveConfig(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const webPort = Number.isInteger(source.webPort) && source.webPort >= 1 && source.webPort <= 65535
    ? source.webPort
    : DEFAULT_CONFIG.webPort
  const longPathWarnAt = Number.isFinite(source.longPathWarnAt) && source.longPathWarnAt >= 100 && source.longPathWarnAt <= 259
    ? Math.trunc(source.longPathWarnAt)
    : DEFAULT_CONFIG.longPathWarnAt
  const tempStaleDays = Number.isFinite(source.tempStaleDays) && source.tempStaleDays >= 1 && source.tempStaleDays <= 365
    ? Math.trunc(source.tempStaleDays)
    : DEFAULT_CONFIG.tempStaleDays
  const allowAutoFix = typeof source.allowAutoFix === 'boolean' ? source.allowAutoFix : DEFAULT_CONFIG.allowAutoFix
  const disabledChecks = Array.isArray(source.disabledChecks)
    ? source.disabledChecks.filter(item => typeof item === 'string')
    : []
  return { webPort, longPathWarnAt, tempStaleDays, allowAutoFix, disabledChecks }
}

/** Validate a category argument; throws on an unknown value. */
export function normalizeCategory(category) {
  const value = category === undefined || category === null || category === '' ? 'all' : String(category)
  if (value !== 'all' && !CATEGORIES.includes(value)) {
    throw new RangeError(`unknown category "${value}"; expected one of: all, ${CATEGORIES.join(', ')}`)
  }
  return value
}

function fallbackFinding(check, error) {
  return {
    id: check.id,
    category: check.category,
    severity: 'info',
    title: `检查执行异常: ${check.id}`,
    detail: `该项检查运行时抛出错误,不影响其它检查: ${error?.message ?? String(error)}`,
    evidence: error?.name ?? 'Error',
    fix: '',
    fixId: '',
  }
}

async function executeCheck(check, probe, context) {
  try {
    const result = await check.run(probe, context)
    if (result === null || typeof result !== 'object' || typeof result.id !== 'string') {
      return fallbackFinding(check, new Error('check returned no finding'))
    }
    return result
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error
    return fallbackFinding(check, error)
  }
}

function summarize(findings) {
  const summary = { ok: 0, info: 0, warn: 0, fail: 0 }
  for (const item of findings) {
    if (SEVERITIES.includes(item.severity)) summary[item.severity] += 1
  }
  return summary
}

function scoreOf(summary) {
  let score = 100
  for (const severity of SEVERITIES) score -= SCORE_PENALTY[severity] * summary[severity]
  return Math.max(0, Math.min(100, score))
}

function statusOf(summary) {
  if (summary.fail > 0) return 'at_risk'
  if (summary.warn > 0) return 'degraded'
  return 'healthy'
}

/**
 * Run the doctor against a probe.
 * @param {{ probe: object, config?: object, category?: string, signal?: AbortSignal }} options
 * @returns {Promise<{platform: string, status: string, score: number, summary: {ok: number, info: number, warn: number, fail: number}, findings: object[]}>}
 */
export async function runDoctor(options) {
  const { probe, config, signal } = options ?? {}
  if (!probe) throw new TypeError('runDoctor requires a probe')
  const cfg = resolveConfig(config)
  const category = normalizeCategory(options?.category)
  const runOptions = { signal }
  const shared = {}
  const context = { cfg, shared, runOptions }

  // Non-Windows hosts get one honest finding instead of a pile of skipped checks.
  if (probe.platform !== 'win32') {
    const platformCheck = CHECK_BY_ID.get('runtime-platform')
    const finding = platformCheck ? await executeCheck(platformCheck, probe, context) : null
    const findings = finding ? [finding] : []
    return { platform: probe.platform, status: 'unsupported', score: 0, summary: summarize(findings), findings }
  }

  const disabled = new Set(cfg.disabledChecks)
  const selected = CHECKS.filter(check => !disabled.has(check.id) && (category === 'all' || check.category === category))

  const results = new Map()
  // Phase 1: checks whose results later checks depend on (long-path support
  // feeds the path checks; excluded port ranges feed the bind test).
  for (const id of ['runtime-platform', 'path-longpaths', 'port-excluded']) {
    const check = selected.find(item => item.id === id)
    if (check) results.set(id, await executeCheck(check, probe, context))
  }
  // Phase 2: everything else, in parallel; unexpected errors stay per-check.
  const rest = selected.filter(check => !results.has(check.id))
  const settled = await Promise.all(rest.map(async check => [check.id, await executeCheck(check, probe, context)]))
  for (const [id, finding] of settled) results.set(id, finding)

  const findings = selected
    .map(check => results.get(check.id))
    .filter(Boolean)
    .sort((left, right) => (CHECK_ORDER.get(left.id) ?? 999) - (CHECK_ORDER.get(right.id) ?? 999))

  const summary = summarize(findings)
  return {
    platform: probe.platform,
    status: statusOf(summary),
    score: scoreOf(summary),
    summary,
    findings,
  }
}

/** One-line summary for logs and compact messages. */
export function summarizeReport(report) {
  const { summary } = report
  return `${STATUS_LABELS[report.status] ?? report.status} · score ${report.score}/100 · ok ${summary.ok} · info ${summary.info} · warn ${summary.warn} · fail ${summary.fail}`
}

function renderFinding(finding) {
  const lines = [`- **[${finding.severity.toUpperCase()}]** \`${finding.id}\` ${finding.title}`]
  if (finding.detail) lines.push(`  - 说明: ${finding.detail}`)
  if (finding.evidence) lines.push(`  - 证据: \`${finding.evidence}\``)
  if (finding.fix) {
    const suffix = finding.fixId ? `(win_fix fixId: \`${finding.fixId}\`)` : ''
    lines.push(`  - 修复: ${finding.fix}${suffix ? ` ${suffix}` : ''}`)
  }
  return lines.join('\n')
}

/**
 * Render a report as Markdown for the `/winready` command and the
 * `win_doctor` tool result.
 * @param {object} report canonical report returned by runDoctor
 * @returns {string}
 */
export function renderReport(report) {
  const { summary } = report
  const lines = []
  lines.push('## Windows 环境体检 (dsh-winready)')
  if (report.status === 'unsupported') {
    lines.push(`状态: **${STATUS_LABELS.unsupported}**`)
  } else {
    lines.push(`状态: **${STATUS_LABELS[report.status] ?? report.status}** · 评分 **${report.score}/100**`)
  }
  lines.push(`统计: ok ${summary.ok} · info ${summary.info} · warn ${summary.warn} · fail ${summary.fail}`)

  const actionable = report.findings.filter(item => item.severity === 'fail' || item.severity === 'warn')
  const notes = report.findings.filter(item => item.severity === 'info')
  const passed = report.findings.filter(item => item.severity === 'ok')

  if (actionable.length > 0) {
    lines.push('', `### 需要处理 (${actionable.length})`)
    for (const item of actionable) lines.push(renderFinding(item))
  }
  if (notes.length > 0) {
    lines.push('', `### 提示 (${notes.length})`)
    for (const item of notes) lines.push(renderFinding(item))
  }
  if (passed.length > 0) {
    lines.push('', `### 通过 (${passed.length})`)
    for (const item of passed) lines.push(renderFinding(item))
  }
  if (report.status !== 'unsupported') {
    lines.push('', '_本报告为只读体检,不会修改系统;需要自动修复时调用 win_fix(fixId, apply=true),或按“修复”一栏手动执行。_')
  }
  return lines.join('\n')
}
