import test from 'node:test'
import assert from 'node:assert/strict'
import { FIXES, listFixIds, runFix } from '../lib/fixes.js'
import { fail, healthyProbe, ok } from './helpers.mjs'

test('catalog advertises only utf8-env and git-longpaths as auto fixes', () => {
  const auto = Object.values(FIXES).filter(fix => fix.auto).map(fix => fix.id)
  assert.deepEqual(auto.sort(), ['git-longpaths', 'utf8-env'])
  assert.deepEqual(listFixIds(), ['utf8-env', 'git-longpaths', 'port', 'longpaths', 'node', 'bash', 'codepage', 'temp-cleanup'])
})

test('dry-run never executes anything', async () => {
  const probe = healthyProbe()
  const result = await runFix({ fixId: 'utf8-env', probe })
  assert.equal(result.ok, true)
  assert.equal(result.applied, false)
  assert.deepEqual(result.steps.slice(0, 2), ['setx PYTHONUTF8 1', 'setx PYTHONIOENCODING utf-8'])
  assert.match(result.summary, /预演/)
  assert.match(result.revert, /reg delete HKCU\\Environment/)
  assert.equal(probe.calls.length, 0)
})

test('apply utf8-env runs setx twice and reports applied', async () => {
  const probe = healthyProbe()
  const result = await runFix({ fixId: 'utf8-env', apply: true, probe })
  assert.equal(result.ok, true)
  assert.equal(result.applied, true)
  assert.match(result.summary, /PYTHONUTF8=1/)
  assert.match(result.summary, /PYTHONIOENCODING=utf-8/)
  const setxCalls = probe.calls.filter(call => call.kind === 'run' && /setx\.exe$/i.test(call.file))
  assert.deepEqual(setxCalls.map(call => call.args), [['PYTHONUTF8', '1'], ['PYTHONIOENCODING', 'utf-8']])
})

test('failed setx is reported and not marked applied', async () => {
  let count = 0
  const probe = healthyProbe({
    runs: {
      'setx.exe': () => {
        count += 1
        return count === 1 ? ok('成功') : { ok: false, code: 1, stdout: '', stderr: 'denied', errorCode: undefined }
      },
    },
  })
  const result = await runFix({ fixId: 'utf8-env', apply: true, probe })
  assert.equal(result.ok, false)
  assert.equal(result.applied, false)
  assert.match(result.summary, /自动修复失败/)
  assert.match(result.summary, /PYTHONIOENCODING/)
  // Only the first variable is listed as a step that ran; both planned steps stay visible.
  assert.deepEqual(result.steps, ['setx PYTHONUTF8 1', 'setx PYTHONIOENCODING utf-8'])
})

test('git-longpaths apply verifies the stored value', async () => {
  const probe = healthyProbe()
  const result = await runFix({ fixId: 'git-longpaths', apply: true, probe })
  assert.equal(result.ok, true)
  assert.equal(result.applied, true)
  const calls = probe.calls.filter(call => call.kind === 'run' && /git\.exe$/i.test(call.file))
  assert.deepEqual(calls.map(call => call.args), [
    ['config', '--global', 'core.longpaths', 'true'],
    ['config', '--global', '--get', 'core.longpaths'],
  ])

  const notStored = healthyProbe({ runs: { 'git.exe config --global --get core.longpaths': ok('false\n') } })
  const failed = await runFix({ fixId: 'git-longpaths', apply: true, probe: notStored })
  assert.equal(failed.ok, false)
  assert.equal(failed.applied, false)
  assert.match(failed.summary, /仍未返回 true/)
})

test('manual fixes return steps and are never auto-applied', async () => {
  const probe = healthyProbe()
  const longpaths = await runFix({ fixId: 'longpaths', apply: true, probe })
  assert.equal(longpaths.ok, true)
  assert.equal(longpaths.applied, false)
  assert.match(longpaths.summary, /不支持自动执行/)
  assert.ok(longpaths.steps.some(step => step.includes('Set-ItemProperty')))
  assert.equal(probe.calls.length, 0)

  const temp = await runFix({ fixId: 'temp-cleanup', apply: true, probe, config: { tempStaleDays: 14 } })
  assert.equal(temp.applied, false)
  assert.ok(temp.steps.some(step => step.includes('AddDays(-14)')))
  assert.ok(temp.steps.some(step => step.includes('Remove-Item')))
})

test('port fix suggests the first free non-excluded port', async () => {
  const probe = healthyProbe({
    runs: {
      'netsh.exe': ok('开始端口 结束端口\n 3080 3080\n 13080 13081\n'),
    },
    ports: { 13082: { status: 'in-use', code: 'EADDRINUSE' } },
  })
  const plan = await runFix({ fixId: 'port', probe, config: { webPort: 3080 } })
  assert.equal(plan.ok, true)
  assert.equal(plan.applied, false)
  assert.match(plan.steps[0], /13083/)
  assert.ok(plan.steps.some(step => step.includes('dsh web --port 13083')))
})

test('allowAutoFix=false blocks auto fixes', async () => {
  const probe = healthyProbe()
  const result = await runFix({ fixId: 'utf8-env', apply: true, probe, config: { allowAutoFix: false } })
  assert.equal(result.ok, false)
  assert.equal(result.applied, false)
  assert.match(result.summary, /allowAutoFix=false/)
  assert.equal(probe.calls.length, 0)
})

test('fixId matching is case-insensitive', async () => {
  const result = await runFix({ fixId: 'UTF8-ENV', probe: healthyProbe() })
  assert.equal(result.ok, true)
  assert.equal(result.fixId, 'utf8-env')
})

test('unknown fixId is an honest failure listing catalog ids', async () => {
  const result = await runFix({ fixId: 'nope', probe: healthyProbe() })
  assert.equal(result.ok, false)
  assert.equal(result.applied, false)
  assert.equal(result.title, '未知修复项')
  assert.match(result.summary, /utf8-env/)
  assert.deepEqual(result.steps, [])
})

test('git config failure is reported', async () => {
  const probe = healthyProbe({ runs: { 'git.exe config --global core.longpaths true': fail(128, '') } })
  const result = await runFix({ fixId: 'git-longpaths', apply: true, probe })
  assert.equal(result.ok, false)
  assert.match(result.summary, /退出码 128/)
})
