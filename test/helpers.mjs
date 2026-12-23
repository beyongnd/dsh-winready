/**
 * Test helpers: fake host probe and a minimal JSON-Schema subset checker that
 * mirrors DSH's supported tool schema keywords.
 */
export const SYS = 'C:\\Windows\\System32\\'

const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '', errorCode: undefined })
const fail = (code = 1, stdout = '', errorCode = undefined) => ({ ok: false, code, stdout, stderr: '', errorCode })

function defaultRun(base, args) {
  switch (base) {
    case 'netsh.exe':
      return ok('协议 tcp 端口排除范围\n\n开始端口    结束端口\n----------    --------\n        80          80\n     13508       13508\n')
    case 'reg.exe':
      return ok('HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\n    LongPathsEnabled    REG_DWORD    0x1\n')
    case 'cmd.exe':
      return ok('Active code page: 65001\n')
    case 'powershell.exe':
      return ok('RemoteSigned\n')
    case 'git.exe':
      if (args[0] === '--version') return ok('git version 2.47.1.windows.1\n')
      if (args[0] === 'config' && args.includes('--get')) return ok('true\n')
      if (args[0] === 'config') return ok('')
      return ok('')
    case 'setx.exe':
      return ok('成功: 指定的值已得到保存。\n')
    default:
      return ok('')
  }
}

/**
 * Build a fake probe that represents a fully healthy Windows host. Pass
 * `overrides` to change one response; `runs` entries override command results
 * keyed by `"<exe basename> <args joined>"` or just the basename.
 */
export function healthyProbe(overrides = {}) {
  const calls = []
  const env = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...(overrides.env ?? {}) }
  const runOverrides = overrides.runs ?? {}
  const whichMap = {
    bash: ['C:\\Program Files\\Git\\bin\\bash.exe'],
    pwsh: ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'],
    powershell: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
    python: ['C:\\Python312\\python.exe'],
    ...(overrides.which ?? {}),
  }
  const portStates = overrides.ports ?? {}
  const listeners = overrides.listeners ?? {}
  const statMap = overrides.stats ?? {}
  const listMap = overrides.lists ?? {}
  const sizeMap = overrides.sizes ?? {}
  const now = overrides.now ?? Date.parse('2026-12-23T00:00:00Z')
  const defaultStat = { exists: true, isDir: true, isFile: false, mtimeMs: Date.parse('2026-12-20T00:00:00Z'), size: 0 }

  const probe = {
    platform: overrides.platform ?? 'win32',
    osRelease: overrides.osRelease ?? '10.0.26100',
    arch: overrides.arch ?? 'x64',
    nodeVersion: overrides.nodeVersion ?? '24.22.3',
    cwd: overrides.cwd ?? 'C:\\work\\project',
    home: overrides.home ?? 'C:\\Users\\tester',
    dshHome: overrides.dshHome ?? 'C:\\Users\\tester\\.dsh',
    tmpdir: overrides.tmpdir ?? 'C:\\Users\\tester\\AppData\\Local\\Temp',
    env,
    windowsPowerShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    sys32: name => `C:\\Windows\\System32\\${name}`,
    calls,
    now: () => now,
    async run(file, args = []) {
      calls.push({ kind: 'run', file, args })
      const base = String(file).split('\\').pop().toLowerCase()
      const key = `${base} ${args.join(' ')}`
      const handler = runOverrides[key] ?? runOverrides[base]
      if (typeof handler === 'function') return handler({ file, args })
      if (handler !== undefined) return handler
      return defaultRun(base, args)
    },
    async which(name) {
      calls.push({ kind: 'which', name })
      return (whichMap[name] ?? []).slice()
    },
    async stat(target) {
      return statMap[target] ?? defaultStat
    },
    async listDir(target) {
      return (listMap[target] ?? []).slice()
    },
    async probePort(port) {
      calls.push({ kind: 'probePort', port })
      return portStates[port] ?? { status: 'free' }
    },
    async findListener(port) {
      return listeners[port] ?? null
    },
    async dirSize(target) {
      return sizeMap[target] ?? { files: 0, bytes: 0 }
    },
  }
  return probe
}

export { ok, fail }

/** Assert a value conforms to the DSH-supported JSON-Schema subset. */
export function assertConforms(schema, value, path = 'value') {
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${path} must be an object, got ${typeof value}`)
    }
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required but missing`)
    }
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false) throw new Error(`${path}.${key} is not declared in the schema`)
        continue
      }
      assertConforms(properties[key], item, `${path}.${key}`)
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`)
    for (const [index, item] of value.entries()) assertConforms(schema.items, item, `${path}[${index}]`)
    return
  }
  if (schema.type === 'string' && typeof value !== 'string') throw new Error(`${path} must be a string`)
  if (schema.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${path} must be a boolean`)
  if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`${path} must be a number`)
  if (schema.type === 'integer' && !Number.isInteger(value)) throw new Error(`${path} must be an integer`)
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${path} must be one of ${schema.enum.join(', ')}`)
}

/** Assert a schema tree uses only the keywords DSH supports. */
export function assertSupportedSchema(schema, path = 'schema') {
  const allowed = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key)) throw new Error(`${path}.${key} is not a supported schema keyword`)
  }
  if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(schema.type)) {
    throw new Error(`${path}.type is not supported`)
  }
  if (schema.type === 'object') {
    const properties = schema.properties ?? {}
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      throw new Error(`${path}.additionalProperties must be boolean`)
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) throw new Error(`${path}.required must be an array`)
      for (const key of schema.required) {
        if (!Object.hasOwn(properties, key)) throw new Error(`${path}.required names undeclared property ${key}`)
      }
    }
    for (const [key, item] of Object.entries(properties)) assertSupportedSchema(item, `${path}.properties.${key}`)
  }
  if (schema.type === 'array') assertSupportedSchema(schema.items, `${path}.items`)
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw new Error(`${path}.enum must be a non-empty array`)
  }
}
