import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../lib/index.js'
import { runDoctor } from '../lib/engine.js'
import { runFix } from '../lib/fixes.js'
import { assertConforms, assertSupportedSchema, fail, healthyProbe, ok } from './helpers.mjs'

/** Fake Cordis context that records tool and command registrations. */
function createFakeContext() {
  const tools = []
  const commands = []
  const logs = []
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
    inject(deps, callback) {
      callback(ctx)
    },
    logger: {
      info(message) { logs.push(message) },
    },
  }
  return { ctx, tools, commands, logs }
}

function setup(config = {}) {
  const fake = createFakeContext()
  plugin.apply(fake.ctx, plugin.Config(config))
  return fake
}

test('function plugin exports named name/inject/Config/apply and no default export', () => {
  assert.equal(plugin.name, 'dsh-winready')
  assert.deepEqual(plugin.inject, ['tools'])
  assert.equal(typeof plugin.Config, 'function')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal('default' in plugin, false)
})

test('Config resolves defaults and applies overrides', () => {
  const defaults = plugin.Config({})
  assert.deepEqual(defaults, {
    webPort: 3080,
    longPathWarnAt: 180,
    tempStaleDays: 7,
    allowAutoFix: true,
    disabledChecks: [],
  })
  const custom = plugin.Config({ webPort: 8080, disabledChecks: ['cleanup-temp'] })
  assert.equal(custom.webPort, 8080)
  assert.deepEqual(custom.disabledChecks, ['cleanup-temp'])
  assert.throws(() => plugin.Config({ webPort: 70000 }))
})

test('apply registers win_doctor and win_fix with DSH-supported schemas', () => {
  const { tools, commands, logs } = setup()
  assert.deepEqual(tools.map(tool => tool.name), ['win_doctor', 'win_fix'])
  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'winready')
  assert.equal(logs.length, 1)
  assert.match(logs[0], /\[dsh-winready\] loaded/)

  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 40)
    assertSupportedSchema(tool.parameters, `${tool.name}.parameters`)
    assert.equal(tool.parameters.type, 'object')
    assertSupportedSchema(tool.output.schema, `${tool.name}.output.schema`)
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
  const doctor = tools.find(tool => tool.name === 'win_doctor')
  assert.deepEqual(doctor.parameters.properties.category.enum, ['all', 'runtime', 'port', 'path', 'shell', 'encoding', 'cleanup'])
  const fix = tools.find(tool => tool.name === 'win_fix')
  assert.deepEqual(fix.parameters.required, ['fixId'])
})

test('canonical outputs from doctor and fixes satisfy the tool output schemas', async () => {
  const { tools } = setup()
  const doctor = tools.find(tool => tool.name === 'win_doctor')
  const fix = tools.find(tool => tool.name === 'win_fix')

  const probe = healthyProbe({
    which: { pwsh: [] },
    runs: { 'cmd.exe': ok('Active code page: 936\n'), 'git.exe config --global --get core.longpaths': fail(1, '') },
  })
  const report = await runDoctor({ probe })
  assertConforms(doctor.output.schema, report)
  const rendered = doctor.output.render({}, report)
  assert.equal(Array.isArray(rendered), true)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /Windows 环境体检/)

  for (const [fixId, apply] of [['utf8-env', false], ['utf8-env', true], ['git-longpaths', false], ['longpaths', true], ['nope', false]]) {
    const result = await runFix({ fixId, apply, probe: healthyProbe() })
    assertConforms(fix.output.schema, result, `win_fix(${fixId}, ${apply})`)
    const view = fix.output.render({ fixId, apply }, result)
    assert.equal(view[0].type, 'text')
    assert.ok(view[0].text.length > 0)
  }
})

test('/winready rejects unknown categories and bad fix subcommands without touching the host', async () => {
  const { commands } = setup()
  const handler = commands[0].handler
  const invocation = (rawInput) => ({ rawInput, agent: null, signal: undefined })

  const bad = await handler(invocation('bogus'))
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /用法: \/winready/)

  const missing = await handler(invocation('fix'))
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /utf8-env/)

  const unknown = await handler(invocation('fix nope'))
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /未知修复项/)

  const plan = await handler(invocation('fix utf8-env'))
  assert.equal(plan.kind, 'success')
  assert.match(plan.text, /setx PYTHONUTF8 1/)
  assert.match(plan.text, /预演/)
})

test('tool execute validates arguments before probing', async () => {
  const { tools } = setup()
  const doctor = tools.find(tool => tool.name === 'win_doctor')
  const fix = tools.find(tool => tool.name === 'win_fix')
  await assert.rejects(() => doctor.execute({ category: 'nope' }, { signal: undefined }), /category 必须是/)
  await assert.rejects(() => fix.execute({}, { signal: undefined }), /fixId 必填/)
  await assert.rejects(() => fix.execute({ fixId: 'utf8-env', apply: 'yes' }, { signal: undefined }), /apply 必须是布尔值/)
})
