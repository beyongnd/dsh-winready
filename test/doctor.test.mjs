import test from 'node:test'
import assert from 'node:assert/strict'
import { CATEGORIES, suggestFreePort } from '../lib/checks.js'
import { DEFAULT_CONFIG, renderReport, resolveConfig, runDoctor, summarizeReport } from '../lib/engine.js'
import { fail, healthyProbe, ok } from './helpers.mjs'

const ALL_CHECK_IDS = [
  'runtime-platform',
  'runtime-node',
  'runtime-dsh-home',
  'port-excluded',
  'port-bindable',
  'path-longpaths',
  'path-workspace',
  'path-temp',
  'shell-bash',
  'shell-powershell',
  'shell-exec-policy',
  'shell-git-longpaths',
  'encoding-codepage',
  'encoding-python-utf8',
  'cleanup-temp',
]

function byId(report, id) {
  return report.findings.find(item => item.id === id)
}

test('healthy Windows host passes every check', async () => {
  const report = await runDoctor({ probe: healthyProbe() })
  assert.equal(report.platform, 'win32')
  assert.equal(report.status, 'healthy')
  assert.equal(report.score, 100)
  assert.deepEqual(report.findings.map(item => item.id), ALL_CHECK_IDS)
  assert.deepEqual(report.summary, { ok: 15, info: 0, warn: 0, fail: 0 })
  for (const finding of report.findings) {
    assert.equal(finding.severity, 'ok', `${finding.id} should be ok: ${finding.detail}`)
    assert.equal(typeof finding.title, 'string')
    assert.equal(typeof finding.detail, 'string')
    assert.equal(typeof finding.evidence, 'string')
    assert.equal(typeof finding.fix, 'string')
    assert.equal(typeof finding.fixId, 'string')
  }
  const text = renderReport(report)
  assert.match(text, /HEALTHY/)
  assert.match(text, /100\/100/)
  assert.match(text, /通过 \(15\)/)
})

test('node version gate follows the DSH 0.3.0 requirement', async () => {
  const check = async (version) => byId(await runDoctor({ probe: healthyProbe({ nodeVersion: version }) }), 'runtime-node').severity
  assert.equal(await check('24.22.3'), 'ok')
  assert.equal(await check('24.23.0'), 'ok')
  assert.equal(await check('26.13.1'), 'ok')
  assert.equal(await check('27.0.0'), 'ok')
  assert.equal(await check('26.13.0'), 'warn')
  assert.equal(await check('25.4.0'), 'warn')
  assert.equal(await check('22.23.4'), 'warn')
  assert.equal(await check('22.18.9'), 'fail')
  assert.equal(await check('20.11.0'), 'fail')
})

test('reserved web port is a failure with an alternative port', async () => {
  const probe = healthyProbe({
    runs: {
      'netsh.exe': ok('开始端口    结束端口\n        3080        3080\n      13508       13508\n'),
    },
  })
  const report = await runDoctor({ probe, config: { webPort: 3080 } })
  const excluded = byId(report, 'port-excluded')
  assert.equal(excluded.severity, 'fail')
  assert.equal(excluded.fixId, 'port')
  assert.match(excluded.fix, /--port 13080/)
  assert.match(excluded.evidence, /3080/)
  const bindable = byId(report, 'port-bindable')
  assert.equal(bindable.severity, 'info')
  assert.match(bindable.title, /跳过绑定测试/)
  assert.equal(report.status, 'at_risk')
  assert.equal(report.score, 80)
})

test('busy port reports the owning process as info', async () => {
  const probe = healthyProbe({
    ports: { 3080: { status: 'in-use', code: 'EADDRINUSE' } },
    listeners: { 3080: { pid: 4321, name: 'node.exe' } },
  })
  const report = await runDoctor({ probe })
  const bindable = byId(report, 'port-bindable')
  assert.equal(bindable.severity, 'info')
  assert.match(bindable.title, /已被占用/)
  assert.match(bindable.detail, /PID 4321/)
  assert.match(bindable.detail, /node\.exe/)
  assert.match(bindable.fix, /13080/)
  assert.equal(report.summary.warn, 0)
  assert.equal(report.summary.fail, 0)
  assert.equal(report.status, 'healthy')
})

test('EACCES on bind is a failure', async () => {
  const probe = healthyProbe({ ports: { 3080: { status: 'denied', code: 'EACCES' } } })
  const report = await runDoctor({ probe })
  const bindable = byId(report, 'port-bindable')
  assert.equal(bindable.severity, 'fail')
  assert.match(bindable.title, /EACCES/)
  assert.match(bindable.fix, /--port 13080/)
})

test('netsh unavailable degrades to an info note', async () => {
  const probe = healthyProbe({ runs: { 'netsh.exe': fail(-1, '', 'ENOENT') } })
  const report = await runDoctor({ probe })
  const excluded = byId(report, 'port-excluded')
  assert.equal(excluded.severity, 'info')
  assert.match(excluded.evidence, /ENOENT/)
  assert.equal(byId(report, 'port-bindable').severity, 'ok')
})

test('longpaths disabled warns; long workspace path fails', async () => {
  const longCwd = `C:\\work\\${'a'.repeat(255)}`
  const probe = healthyProbe({
    cwd: longCwd,
    runs: {
      'reg.exe': ok('    LongPathsEnabled    REG_DWORD    0x0\n'),
    },
  })
  const report = await runDoctor({ probe, config: { longPathWarnAt: 180 } })
  const longpaths = byId(report, 'path-longpaths')
  assert.equal(longpaths.severity, 'warn')
  assert.equal(longpaths.fixId, 'longpaths')
  assert.match(longpaths.fix, /Set-ItemProperty/)
  const workspace = byId(report, 'path-workspace')
  assert.equal(workspace.severity, 'fail')
  assert.match(workspace.title, /达到/)
  assert.equal(workspace.fixId, 'longpaths')
  assert.equal(report.status, 'at_risk')
})

test('long workspace path with longpaths enabled downgrades to warn', async () => {
  const longCwd = `C:\\work\\${'a'.repeat(255)}`
  const probe = healthyProbe({ cwd: longCwd })
  const report = await runDoctor({ probe })
  assert.equal(byId(report, 'path-longpaths').severity, 'ok')
  assert.equal(byId(report, 'path-workspace').severity, 'warn')
  assert.equal(byId(report, 'path-workspace').fixId, '')
})

test('non-ASCII workspace path is an info note; non-ASCII temp path is a warning', async () => {
  const probe = healthyProbe({
    cwd: 'C:\\工作\\项目',
    tmpdir: 'C:\\Users\\张三\\AppData\\Local\\Temp',
  })
  const report = await runDoctor({ probe })
  const workspace = byId(report, 'path-workspace')
  assert.equal(workspace.severity, 'info')
  assert.match(workspace.title, /非 ASCII/)
  assert.equal(workspace.evidence.includes('nonAscii=4'), true)
  const temp = byId(report, 'path-temp')
  assert.equal(temp.severity, 'warn')
  assert.match(temp.title, /临时目录路径包含非 ASCII/)
})

test('unreadable registry falls back to info', async () => {
  const probe = healthyProbe({ runs: { 'reg.exe': fail(-1, '', 'EPERM') } })
  const report = await runDoctor({ probe })
  const longpaths = byId(report, 'path-longpaths')
  assert.equal(longpaths.severity, 'info')
  assert.match(longpaths.evidence, /EPERM/)
  assert.equal(byId(report, 'path-workspace').severity, 'ok')
})

test('bash resolution: WSL first warns, missing bash warns, Git Bash passes', async () => {
  const wsl = await runDoctor({
    probe: healthyProbe({ which: { bash: ['C:\\Windows\\System32\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'] } }),
  })
  assert.equal(byId(wsl, 'shell-bash').severity, 'warn')
  assert.match(byId(wsl, 'shell-bash').title, /WSL/)

  const missing = await runDoctor({ probe: healthyProbe({ which: { bash: [] } }) })
  assert.equal(byId(missing, 'shell-bash').severity, 'warn')
  assert.equal(byId(missing, 'shell-bash').fixId, 'bash')

  const gitBash = await runDoctor({
    probe: healthyProbe({ which: { bash: ['C:\\Program Files\\Git\\usr\\bin\\bash.exe'] } }),
  })
  assert.equal(byId(gitBash, 'shell-bash').severity, 'ok')
})

test('PowerShell: pwsh preferred, 5.1 only is info, none warns', async () => {
  const legacyOnly = await runDoctor({ probe: healthyProbe({ which: { pwsh: [] } }) })
  assert.equal(byId(legacyOnly, 'shell-powershell').severity, 'info')
  assert.match(byId(legacyOnly, 'shell-powershell').title, /5\.1/)

  const none = await runDoctor({ probe: healthyProbe({ which: { pwsh: [], powershell: [] } }) })
  assert.equal(byId(none, 'shell-powershell').severity, 'warn')
})

test('PowerShell execution policy Restricted warns', async () => {
  const probe = healthyProbe({ runs: { 'powershell.exe': ok('Restricted\r\n') } })
  const report = await runDoctor({ probe })
  const policy = byId(report, 'shell-exec-policy')
  assert.equal(policy.severity, 'warn')
  assert.match(policy.fix, /Set-ExecutionPolicy/)
})

test('git core.longpaths unset warns and is auto-fixable', async () => {
  const probe = healthyProbe({
    runs: {
      'git.exe config --global --get core.longpaths': fail(1, ''),
    },
  })
  const report = await runDoctor({ probe })
  const git = byId(report, 'shell-git-longpaths')
  assert.equal(git.severity, 'warn')
  assert.equal(git.fixId, 'git-longpaths')
  assert.equal(git.fix, 'git config --global core.longpaths true')
})

test('git missing is only info', async () => {
  const probe = healthyProbe({ runs: { 'git.exe --version': fail(-1, '', 'ENOENT') } })
  const report = await runDoctor({ probe })
  assert.equal(byId(report, 'shell-git-longpaths').severity, 'info')
})

test('code page 936 is info; python without UTF-8 env warns', async () => {
  const probe = healthyProbe({
    runs: { 'cmd.exe': ok('活动代码页: 936\r\n') },
    env: { PYTHONUTF8: undefined, PYTHONIOENCODING: undefined },
  })
  const result = await runDoctor({ probe })
  const codepage = byId(result, 'encoding-codepage')
  assert.equal(codepage.severity, 'info')
  assert.match(codepage.title, /936/)
  assert.match(codepage.title, /GBK/)
  const python = byId(result, 'encoding-python-utf8')
  assert.equal(python.severity, 'warn')
  assert.equal(python.fixId, 'utf8-env')
  assert.match(python.evidence, /codePage=936/)
})

test('python: WindowsApps alias is ignored, missing python passes, UTF-8 passes', async () => {
  const aliasOnly = await runDoctor({
    probe: healthyProbe({ which: { python: ['C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe'] } }),
  })
  assert.equal(byId(aliasOnly, 'encoding-python-utf8').severity, 'ok')
  assert.match(byId(aliasOnly, 'encoding-python-utf8').title, /未检测到可用的 Python/)

  const none = await runDoctor({ probe: healthyProbe({ which: { python: [] }, tmpdir: 'C:\\Temp' }) })
  assert.equal(byId(none, 'encoding-python-utf8').severity, 'ok')

  const utf8 = await runDoctor({ probe: healthyProbe() })
  assert.equal(byId(utf8, 'encoding-python-utf8').severity, 'ok')
})

test('temp residue: a few entries is info, many stale entries warn', async () => {
  const tmpdir = 'C:\\Users\\tester\\AppData\\Local\\Temp'
  const lists = { [tmpdir]: ['dsh-abc', 'dsh-def', 'other.tmp'] }
  const fresh = Date.parse('2026-12-22T00:00:00Z')
  const old = Date.parse('2026-12-01T00:00:00Z')
  const few = await runDoctor({
    probe: healthyProbe({
      lists,
      stats: {
        [`${tmpdir}\\dsh-abc`]: { exists: true, isDir: true, isFile: false, mtimeMs: fresh, size: 0 },
        [`${tmpdir}\\dsh-def`]: { exists: true, isDir: true, isFile: false, mtimeMs: fresh, size: 0 },
      },
      sizes: { [`${tmpdir}\\dsh-abc`]: { files: 2, bytes: 4096 }, [`${tmpdir}\\dsh-def`]: { files: 1, bytes: 1024 } },
    }),
  })
  const cleanup = byId(few, 'cleanup-temp')
  assert.equal(cleanup.severity, 'info')
  assert.match(cleanup.title, /存在 dsh-\* 残留/)
  assert.match(cleanup.evidence, /count=2/)
  assert.equal(cleanup.fixId, 'temp-cleanup')
  assert.match(cleanup.fix, /Get-ChildItem/)

  const names = Array.from({ length: 25 }, (_, index) => `dsh-${index}`)
  const stats = {}
  for (const name of names) stats[`${tmpdir}\\${name}`] = { exists: true, isDir: true, isFile: false, mtimeMs: old, size: 0 }
  const many = await runDoctor({ probe: healthyProbe({ lists: { [tmpdir]: names }, stats }) })
  assert.equal(byId(many, 'cleanup-temp').severity, 'warn')
  assert.match(byId(many, 'cleanup-temp').evidence, /stale\(>7d\)=25/)
})

test('non-Windows hosts return a single unsupported finding', async () => {
  const report = await runDoctor({ probe: healthyProbe({ platform: 'linux' }) })
  assert.equal(report.status, 'unsupported')
  assert.equal(report.findings.length, 1)
  assert.equal(report.findings[0].id, 'runtime-platform')
  assert.equal(report.findings[0].severity, 'info')
  assert.match(renderReport(report), /UNSUPPORTED/)
  assert.doesNotMatch(renderReport(report), /需要处理/)
})

test('category filter, disabledChecks and config defaults', async () => {
  const portOnly = await runDoctor({ probe: healthyProbe(), category: 'port' })
  assert.deepEqual(portOnly.findings.map(item => item.id), ['port-excluded', 'port-bindable'])
  assert.equal(portOnly.summary.ok, 2)

  const noCleanup = await runDoctor({ probe: healthyProbe(), config: { disabledChecks: ['cleanup-temp', 'runtime-dsh-home'] } })
  assert.equal(noCleanup.findings.some(item => item.id === 'cleanup-temp'), false)
  assert.equal(noCleanup.findings.some(item => item.id === 'runtime-dsh-home'), false)
  assert.equal(noCleanup.findings.length, 13)

  await assert.rejects(() => runDoctor({ probe: healthyProbe(), category: 'nope' }), /unknown category/)
  assert.deepEqual(resolveConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({ webPort: 70000, longPathWarnAt: 'x', disabledChecks: [1, 'a'] }), {
    ...DEFAULT_CONFIG,
    disabledChecks: ['a'],
  })
  assert.equal(resolveConfig({ webPort: 8080, allowAutoFix: false }).webPort, 8080)
  assert.equal(resolveConfig({ webPort: 8080, allowAutoFix: false }).allowAutoFix, false)
})

test('a throwing check becomes an info finding instead of failing the run', async () => {
  const probe = healthyProbe()
  probe.listDir = async () => { throw new Error('boom') }
  const report = await runDoctor({ probe })
  const cleanup = byId(report, 'cleanup-temp')
  assert.equal(cleanup.severity, 'info')
  assert.match(cleanup.title, /检查执行异常/)
  assert.equal(report.findings.length, 15)
})

test('suggestFreePort skips excluded and busy ports', async () => {
  const probe = healthyProbe({
    runs: { 'netsh.exe': ok('') },
    ports: { 13080: { status: 'in-use', code: 'EADDRINUSE' }, 13081: { status: 'denied', code: 'EACCES' } },
  })
  assert.equal(await suggestFreePort(probe, [{ start: 13080, end: 13082 }]), 13083)
  assert.equal(await suggestFreePort(probe, []), 13082)
})

test('report text lists actionable findings before notes and passes', async () => {
  const probe = healthyProbe({
    which: { pwsh: [] },
    runs: { 'git.exe config --global --get core.longpaths': fail(1, ''), 'cmd.exe': ok('Active code page: 936\n') },
  })
  const report = await runDoctor({ probe })
  const text = renderReport(report)
  assert.match(text, /DEGRADED/)
  assert.match(text, /### 需要处理 \(1\)/)
  assert.match(text, /### 提示 \(2\)/)
  assert.match(text, /### 通过 \(12\)/)
  assert.match(text, /win_fix fixId: `git-longpaths`/)
  assert.match(summarizeReport(report), /DEGRADED.*score 92\/100/)
  assert.deepEqual(CATEGORIES, ['runtime', 'port', 'path', 'shell', 'encoding', 'cleanup'])
})
