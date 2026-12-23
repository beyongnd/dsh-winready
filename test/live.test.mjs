import test from 'node:test'
import assert from 'node:assert/strict'
import { runDoctor, renderReport } from '../lib/engine.js'
import { runFix } from '../lib/fixes.js'
import { createSystemProbe } from '../lib/probes.js'
import { assertConforms } from './helpers.mjs'

test('live host: real probe produces a complete, schema-valid report', { timeout: 90000 }, async () => {
  const probe = createSystemProbe()
  const report = await runDoctor({ probe, config: {} })
  const ids = report.findings.map(item => item.id)

  if (process.platform !== 'win32') {
    assert.equal(report.status, 'unsupported')
    assert.deepEqual(ids, ['runtime-platform'])
    return
  }

  assert.equal(report.platform, 'win32')
  assert.equal(ids.length, 15)
  assert.equal(new Set(ids).size, 15)
  assert.ok(['healthy', 'degraded', 'at_risk'].includes(report.status))
  assert.ok(report.score >= 0 && report.score <= 100)
  assert.equal(report.summary.ok + report.summary.info + report.summary.warn + report.summary.fail, 15)
  for (const finding of report.findings) {
    assert.ok(['ok', 'info', 'warn', 'fail'].includes(finding.severity), finding.id)
    assert.ok(finding.title.length > 0, `${finding.id} needs a title`)
    assert.ok(finding.evidence.length > 0, `${finding.id} needs evidence`)
  }
  const text = renderReport(report)
  assert.match(text, /Windows 环境体检/)
  assert.match(text, new RegExp(report.status.toUpperCase()))

  // A dry-run port fix against the live host must never modify anything.
  const plan = await runFix({ fixId: 'port', probe, config: {} })
  assert.equal(plan.applied, false)
  assert.ok(plan.steps.length > 0)

  // Emit the live report for the run log (visible with `node --test`).
  console.log(text)
})

test('live host: doctor output conforms to the published win_doctor output schema', { timeout: 90000 }, async () => {
  const { tools } = await import('../lib/index.js').then(async (plugin) => {
    const registered = []
    const ctx = {
      tools: { register(definition) { registered.push(definition); return () => {} } },
      commands: { register() { return () => {} } },
      inject(_deps, callback) { callback(ctx) },
      logger: { info() {} },
    }
    plugin.apply(ctx, plugin.Config({}))
    return { tools: registered }
  })
  const doctor = tools.find(tool => tool.name === 'win_doctor')
  const report = await runDoctor({ probe: createSystemProbe(), config: {} })
  assertConforms(doctor.output.schema, report)
})
