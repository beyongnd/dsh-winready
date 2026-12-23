/**
 * dsh-winready — Windows host readiness doctor for DeepSeek Harness.
 *
 * A function plugin registering:
 * - `win_doctor` tool: read-only, evidence-backed Windows environment checks
 *   covering reserved ports, long paths, code page / Python UTF-8, bash /
 *   PowerShell / git resolution and temp residue.
 * - `win_fix` tool: plan (default) or apply safe user-scope fixes named by a
 *   finding's `fixId`.
 * - `/winready` slash command: the same report for humans in chat.
 *
 * Only stable host surfaces are used: `ctx.tools.register()` with plain
 * JSON-Schema tool definitions and `ctx.commands.register()`.
 * @module dsh-winready
 */
import Schema from '@deepseek-ai/schemastery'
import { CATEGORIES } from './checks.js'
import { renderReport, resolveConfig, runDoctor } from './engine.js'
import { listFixIds, runFix } from './fixes.js'
import { createSystemProbe } from './probes.js'

export const name = 'dsh-winready'
export const inject = ['tools']

/** Plugin configuration; every field has a working default. */
export const Config = Schema.object({
  webPort: Schema.number().min(1).max(65535).default(3080)
    .description('要检查的 DSH Web 端口(默认 3080)。端口落在系统排除范围或已被占用时会给出替代端口。'),
  longPathWarnAt: Schema.number().min(100).max(259).default(180)
    .description('工作区/临时目录路径长度的提醒阈值(字符)。达到 260 且未启用长路径时直接判为风险。'),
  tempStaleDays: Schema.number().min(1).max(365).default(7)
    .description('临时目录中 dsh-* 残留超过多少天视为陈旧。'),
  allowAutoFix: Schema.boolean().default(true)
    .description('是否允许 win_fix(apply=true) 自动执行用户级安全修复(utf8-env、git-longpaths)。'),
  disabledChecks: Schema.array(Schema.string()).default([])
    .description('要跳过的检查 id 列表,例如 ["cleanup-temp"]。'),
})

const CATEGORY_VALUES = ['all', ...CATEGORIES]

const DOCTOR_DESCRIPTION = [
  'Windows 主机环境体检(只读),用于诊断 DSH 在 Windows 上常见的工具失败原因。',
  '检查项:端口 3080 是否落在 Hyper-V/WSL/Docker 的系统保留端口范围(EACCES 且无占用进程)、是否被占用及占用进程、',
  'LongPathsEnabled 长路径支持、工作区与临时目录路径长度和非 ASCII 字符、bash 是否被 WSL 抢占、PowerShell 版本与执行策略、',
  'git core.longpaths、控制台代码页(chcp)、Python 是否启用 PYTHONUTF8、临时目录 dsh-* 残留。',
  '何时使用:用户报告 Windows 特有的错误(启动报 EACCES/EADDRINUSE、路径过长/找不到文件、中文乱码、bash 或 PowerShell 脚本失败、',
  'Python 输出乱码、沙箱清理失败),或用户要求“检查/诊断 Windows 环境”“体检”。',
  '返回每项检查的严重级别(ok/info/warn/fail)、证据与修复命令;不修改系统。需要自动修复时再用 win_fix。',
].join('')

const FIX_DESCRIPTION = [
  '查看或执行 win_doctor 给出的 Windows 修复方案。',
  'fixId 取自 win_doctor 结果中的 fixId 字段(port、longpaths、utf8-env、git-longpaths、bash、node、codepage、temp-cleanup)。',
  '默认只预演:返回具体命令,不做任何修改。传 apply=true 时仅自动执行用户级、可还原的两项修复(utf8-env 设置用户环境变量、',
  'git-longpaths 设置 git 全局配置);需要管理员权限、会话级设置或删除文件的修复永远不会自动执行,只返回手动步骤。',
].join('')

const FINDING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'category', 'severity', 'title', 'detail', 'evidence', 'fix', 'fixId'],
  properties: {
    id: { type: 'string' },
    category: { type: 'string' },
    severity: { type: 'string', enum: ['ok', 'info', 'warn', 'fail'] },
    title: { type: 'string' },
    detail: { type: 'string' },
    evidence: { type: 'string' },
    fix: { type: 'string' },
    fixId: { type: 'string' },
  },
}

const DOCTOR_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['platform', 'status', 'score', 'summary', 'findings'],
  properties: {
    platform: { type: 'string' },
    status: { type: 'string', enum: ['healthy', 'degraded', 'at_risk', 'unsupported'] },
    score: { type: 'integer' },
    summary: {
      type: 'object',
      additionalProperties: false,
      required: ['ok', 'info', 'warn', 'fail'],
      properties: {
        ok: { type: 'integer' },
        info: { type: 'integer' },
        warn: { type: 'integer' },
        fail: { type: 'integer' },
      },
    },
    findings: { type: 'array', items: FINDING_SCHEMA },
  },
}

const FIX_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fixId', 'ok', 'applied', 'title', 'summary', 'steps', 'revert'],
  properties: {
    fixId: { type: 'string' },
    ok: { type: 'boolean' },
    applied: { type: 'boolean' },
    title: { type: 'string' },
    summary: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' } },
    revert: { type: 'string' },
  },
}

function renderFix(value) {
  const lines = [`## win_fix · ${value.title} (\`${value.fixId}\`)`, value.summary]
  if (value.steps.length > 0) {
    lines.push('')
    value.steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
  }
  if (value.revert) lines.push('', `还原方式: \`${value.revert}\``)
  return [{ type: 'text', text: lines.join('\n') }]
}

const USAGE = `用法: /winready [all|${CATEGORIES.join('|')}] | /winready fix <fixId> [apply]`

/**
 * Register the plugin on the host context.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config resolved plugin config
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)

  ctx.tools.register({
    name: 'win_doctor',
    description: DOCTOR_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: CATEGORY_VALUES,
          description: '只运行某一类检查;省略或 all 表示全部: runtime | port | path | shell | encoding | cleanup。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: DOCTOR_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderReport(value) }],
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      let category = 'all'
      if (input.category !== undefined) {
        if (typeof input.category !== 'string' || !CATEGORY_VALUES.includes(input.category)) {
          throw new Error(`win_doctor: category 必须是 ${CATEGORY_VALUES.join(' | ')} 之一`)
        }
        category = input.category
      }
      return runDoctor({ probe: createSystemProbe(), config: cfg, category, signal: exec?.signal })
    },
  })

  ctx.tools.register({
    name: 'win_fix',
    description: FIX_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        fixId: { type: 'string', description: 'win_doctor 结果里的 fixId,例如 port、longpaths、utf8-env、git-longpaths。' },
        apply: { type: 'boolean', description: '默认 false 只预演;true 才执行受支持的自动修复。' },
      },
      required: ['fixId'],
      additionalProperties: false,
    },
    output: {
      schema: FIX_OUTPUT_SCHEMA,
      render: (_args, value) => renderFix(value),
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      if (typeof input.fixId !== 'string' || input.fixId.trim() === '') {
        throw new Error('win_fix: fixId 必填,且为非空字符串')
      }
      if (input.apply !== undefined && typeof input.apply !== 'boolean') {
        throw new Error('win_fix: apply 必须是布尔值')
      }
      return runFix({
        fixId: input.fixId.trim(),
        apply: input.apply === true,
        probe: createSystemProbe(),
        config: cfg,
        signal: exec?.signal,
      })
    },
  })

  // The command registry is optional: a minimal profile without `commands`
  // still keeps both tools working.
  ctx.inject(['commands'], (commandCtx) => {
    const commands = commandCtx.commands
    if (!commands || typeof commands.register !== 'function') return
    commands.register({
      name: 'winready',
      description: 'Windows 环境体检:端口保留/长路径/UTF-8/Shell/Python/临时目录(只读诊断,可预演修复)',
      input: { hint: '[all|runtime|port|path|shell|encoding|cleanup] | fix <fixId> [apply]' },
      async handler(invocation) {
        const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
        const tokens = raw.split(/\s+/).filter(Boolean).map(token => token.toLowerCase())
        if (tokens[0] === 'fix') {
          const fixId = tokens[1]
          if (!fixId) {
            return { kind: 'error', text: `用法: /winready fix <fixId> [apply];可用 fixId: ${listFixIds().join(', ')}` }
          }
          const result = await runFix({
            fixId,
            apply: tokens.includes('apply'),
            probe: createSystemProbe(),
            config: cfg,
            signal: invocation?.signal,
          })
          return { kind: result.ok ? 'success' : 'error', text: renderFix(result)[0].text }
        }
        const category = tokens[0] ?? 'all'
        if (!CATEGORY_VALUES.includes(category)) {
          return { kind: 'error', text: USAGE }
        }
        const report = await runDoctor({
          probe: createSystemProbe(),
          config: cfg,
          category,
          signal: invocation?.signal,
        })
        return { kind: 'success', text: renderReport(report) }
      },
    })
  })

  ctx.logger?.info?.(`[dsh-winready] loaded: tools win_doctor, win_fix; command /winready (webPort=${cfg.webPort})`)
}
