/**
 * Check definitions for the Windows readiness doctor.
 *
 * Each check receives the probe and a shared context and returns one finding:
 * { id, category, severity, title, detail, evidence, fix, fixId }.
 * Checks never throw for host conditions they cannot observe: an unreadable
 * source becomes an `info` finding that names the failing probe, so one
 * missing tool never hides the remaining results.
 * @module dsh-winready/checks
 */
import {
  codePageLabel,
  compareVersions,
  describePath,
  formatRanges,
  parseCodePage,
  parseExcludedRanges,
  parseRegDword,
  rangeContains,
} from './parsers.js'

/** Check categories in report order. */
export const CATEGORIES = ['runtime', 'port', 'path', 'shell', 'encoding', 'cleanup']

/** Lowest Node.js version the historical DSH requirement accepts. */
const NODE_FLOOR = '22.19.0'
/** Node.js version line required by DSH 0.3.0: `^24.22.3 || >=26.13.1`. */
const NODE_RECOMMENDED = '24.22.3'
const NODE_RECOMMENDED_NEXT = '26.13.1'

/** Whether a version satisfies `^24.22.3 || >=26.13.1`. */
function satisfiesRecommendedNode(version) {
  const [major = 0] = String(version).replace(/^v/i, '').split('.').map(part => Number.parseInt(part, 10) || 0)
  if (major < 24) return false
  if (major === 24) return compareVersions(version, NODE_RECOMMENDED) >= 0
  if (major === 25) return false
  if (major === 26) return compareVersions(version, NODE_RECOMMENDED_NEXT) >= 0
  return true
}

/** First port tried when suggesting an alternative to an excluded or busy port. */
export const SUGGESTED_PORT_START = 13080
const SUGGESTED_PORT_SPAN = 40

function finding(id, category, severity, title, detail, evidence = '', fix = '', fixId = '') {
  return { id, category, severity, title, detail, evidence, fix, fixId }
}

function errorText(result) {
  if (!result) return '无结果'
  if (result.errorCode) return result.errorCode
  return `exit ${result.code}`
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Bind-test ports above the common exclusion ranges until one is both outside
 * the excluded ranges and free right now.
 */
export async function suggestFreePort(probe, excluded, runOptions = {}) {
  for (let port = SUGGESTED_PORT_START; port < SUGGESTED_PORT_START + SUGGESTED_PORT_SPAN; port++) {
    if (rangeContains(excluded, port)) continue
    const result = await probe.probePort(port, runOptions)
    if (result.status === 'free') return port
  }
  return null
}

async function suggestedPort(probe, shared, runOptions) {
  if (shared.suggestedPort !== undefined) return shared.suggestedPort
  shared.suggestedPort = await suggestFreePort(probe, shared.excludedRanges ?? [], runOptions)
  return shared.suggestedPort
}

const CHECKS = [
  {
    id: 'runtime-platform',
    category: 'runtime',
    async run(probe) {
      if (probe.platform !== 'win32') {
        return finding(
          'runtime-platform', 'runtime', 'info',
          '非 Windows 平台',
          '共 15 项检查只针对 Windows 主机;当前系统不是 Windows,已跳过其余检查。',
          `${probe.platform} ${probe.osRelease} ${probe.arch}`,
        )
      }
      return finding(
        'runtime-platform', 'runtime', 'ok',
        'Windows 主机',
        '已确认运行在 Windows 主机上,开始执行环境体检。',
        `win32 ${probe.osRelease} (${probe.arch})`,
      )
    },
  },

  {
    id: 'runtime-node',
    category: 'runtime',
    async run(probe) {
      const version = probe.nodeVersion
      if (compareVersions(version, NODE_FLOOR) < 0) {
        return finding(
          'runtime-node', 'runtime', 'fail',
          `Node.js 版本过低 (v${version})`,
          `检测到 Node.js v${version},低于 DSH 可运行的最低版本 ${NODE_FLOOR}。请升级 Node.js 后重试。`,
          `node v${version}`,
          `安装 Node.js ${NODE_RECOMMENDED} 或更高版本 (DSH 0.3.0 要求 ^24.22.3 或 >=26.13.1)`,
          'node',
        )
      }
      if (!satisfiesRecommendedNode(version)) {
        return finding(
          'runtime-node', 'runtime', 'warn',
          `Node.js 版本偏旧 (v${version})`,
          `Node.js v${version} 可运行旧版 DSH,但 DSH 0.3.0 起要求 ^24.22.3 或 >=26.13.1。升级 DSH 前建议先升级 Node.js。`,
          `node v${version}`,
          `升级到 Node.js ${NODE_RECOMMENDED} 或更高版本 (^24.22.3 或 >=26.13.1)`,
          'node',
        )
      }
      return finding(
        'runtime-node', 'runtime', 'ok',
        `Node.js 版本 v${version}`,
        'Node.js 版本满足 DSH 0.3.0 的要求。',
        `node v${version}`,
      )
    },
  },

  {
    id: 'runtime-dsh-home',
    category: 'runtime',
    async run(probe) {
      const info = await probe.stat(probe.dshHome)
      if (!info.exists) {
        return finding(
          'runtime-dsh-home', 'runtime', 'info',
          'DSH 主目录尚未创建',
          '首次启动 DSH 时会自动创建该目录。若 DSH_HOME 环境变量指向了错误位置,配置、会话与插件会被写入那个路径,建议确认。',
          probe.dshHome,
        )
      }
      if (!info.isDir) {
        return finding(
          'runtime-dsh-home', 'runtime', 'warn',
          'DSH 主目录不是目录',
          'DSH_HOME 指向的路径存在但不是目录,DSH 无法写入配置与会话。',
          probe.dshHome,
          '检查 DSH_HOME 环境变量,或移除同名文件',
          '',
        )
      }
      return finding('runtime-dsh-home', 'runtime', 'ok', 'DSH 主目录存在', 'DSH 主目录可访问。', probe.dshHome)
    },
  },

  {
    id: 'port-excluded',
    category: 'port',
    async run(probe, ctx) {
      const port = ctx.cfg.webPort
      const result = await probe.run(probe.sys32('netsh.exe'), ['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'], ctx.runOptions)
      if (!result.ok) {
        return finding(
          'port-excluded', 'port', 'info',
          '无法读取系统排除端口范围',
          'netsh 执行失败,无法判断 Web 端口是否落在系统保留范围内。可手动运行 netsh interface ipv4 show excludedportrange protocol=tcp 确认。',
          `netsh.exe: ${errorText(result)}`,
        )
      }
      const ranges = parseExcludedRanges(result.stdout)
      ctx.shared.excludedRanges = ranges
      const evidence = `排除范围: ${formatRanges(ranges)}`
      if (rangeContains(ranges, port)) {
        const alternative = await suggestedPort(probe, ctx.shared, ctx.runOptions)
        const fix = alternative !== null
          ? `dsh web --port ${alternative} (或 npx @deepseek-ai/dsh web --port ${alternative})`
          : '换用排除范围外的端口: dsh web --port <port>'
        return finding(
          'port-excluded', 'port', 'fail',
          `端口 ${port} 位于系统排除端口范围内`,
          'Hyper-V、WSL2、Docker 等会把部分 TCP 端口保留给系统。监听落在排除范围内的端口会直接报 EACCES,而且找不到占用进程——结束进程无效,只能改用范围外的端口。',
          `${evidence}; 目标端口 ${port}`,
          fix,
          'port',
        )
      }
      return finding(
        'port-excluded', 'port', 'ok',
        `端口 ${port} 不在系统排除端口范围内`,
        '系统保留端口范围未覆盖 DSH Web 端口。',
        evidence,
      )
    },
  },

  {
    id: 'port-bindable',
    category: 'port',
    async run(probe, ctx) {
      const port = ctx.cfg.webPort
      if (rangeContains(ctx.shared.excludedRanges ?? [], port)) {
        return finding(
          'port-bindable', 'port', 'info',
          `端口 ${port} 已被排除范围保留,跳过绑定测试`,
          '该端口已在 port-excluded 检查中判定为系统保留端口,不再重复试绑。',
          `127.0.0.1:${port} excluded`,
        )
      }
      const result = await probe.probePort(port, ctx.runOptions)
      if (result.status === 'free') {
        return finding(
          'port-bindable', 'port', 'ok',
          `端口 ${port} 当前可绑定`,
          `127.0.0.1:${port} 未被占用,DSH Web 可直接使用该端口。`,
          `127.0.0.1:${port} free`,
        )
      }
      if (result.status === 'in-use') {
        const listener = await probe.findListener(port, ctx.runOptions)
        const owner = listener ? `PID ${listener.pid} (${listener.name})` : '未知进程'
        const alternative = await suggestedPort(probe, ctx.shared, ctx.runOptions)
        const fix = alternative !== null
          ? `若启动报 EADDRINUSE:结束旧进程,或改用 dsh web --port ${alternative}`
          : '若启动报 EADDRINUSE:结束占用该端口的旧进程,或改用 dsh web --port <port>'
        return finding(
          'port-bindable', 'port', 'info',
          `端口 ${port} 已被占用`,
          `端口 ${port} 正被 ${owner} 占用。如果当前 DSH 正在运行,这通常就是它自己;只有当启动时报 EADDRINUSE 才需要处理。`,
          `127.0.0.1:${port} in-use; ${owner}`,
          fix,
          'port',
        )
      }
      if (result.status === 'denied') {
        const alternative = await suggestedPort(probe, ctx.shared, ctx.runOptions)
        const fix = alternative !== null
          ? `dsh web --port ${alternative} (或 npx @deepseek-ai/dsh web --port ${alternative})`
          : '换用其它端口: dsh web --port <port>'
        return finding(
          'port-bindable', 'port', 'fail',
          `端口 ${port} 监听被拒绝 (EACCES)`,
          '绑定 127.0.0.1 时返回 EACCES,通常表示端口被系统保留或被安全策略阻止。请改用范围外的端口。',
          `127.0.0.1:${port} EACCES`,
          fix,
          'port',
        )
      }
      return finding(
        'port-bindable', 'port', 'info',
        `无法检测端口 ${port}`,
        '绑定测试返回了未预期的错误,不影响其它检查。',
        `127.0.0.1:${port} ${result.code ?? 'error'}`,
      )
    },
  },

  {
    id: 'path-longpaths',
    category: 'path',
    async run(probe, ctx) {
      const result = await probe.run(probe.sys32('reg.exe'), ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'], ctx.runOptions)
      const value = result.ok ? parseRegDword(result.stdout, 'LongPathsEnabled') : null
      if (value === null) {
        ctx.shared.longPathsEnabled = undefined
        return finding(
          'path-longpaths', 'path', 'info',
          '无法读取 LongPathsEnabled',
          '未能从注册表读到 LongPathsEnabled(reg.exe 不可用或值不存在)。该项不影响其它检查,可手动确认长路径支持是否启用。',
          `reg.exe: ${errorText(result)}`,
        )
      }
      ctx.shared.longPathsEnabled = value === 1
      if (value === 1) {
        return finding(
          'path-longpaths', 'path', 'ok',
          '系统已启用长路径支持',
          'LongPathsEnabled=1,超过 260 字符的路径对声明长路径感知的进程可用。',
          'LongPathsEnabled=1',
        )
      }
      return finding(
        'path-longpaths', 'path', 'warn',
        '系统未启用长路径支持 (LongPathsEnabled=0)',
        '未启用时长路径(超过 260 字符)上的文件操作会报 ENOENT / 路径过长。工作区层级较深或插件目录较长时,建议以管理员身份开启。',
        'LongPathsEnabled=0',
        "以管理员身份运行 PowerShell: Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -Value 1 -Type DWord",
        'longpaths',
      )
    },
  },

  {
    id: 'path-workspace',
    category: 'path',
    async run(probe, ctx) {
      const target = probe.cwd
      const stats = describePath(target)
      const warnAt = ctx.cfg.longPathWarnAt
      const enabled = ctx.shared.longPathsEnabled
      const evidence = `path=${target}; length=${stats.length}; nonAscii=${stats.nonAscii}; LongPathsEnabled=${enabled === true ? 1 : enabled === false ? 0 : 'unknown'}`

      if (stats.length >= 260 && enabled !== true) {
        return finding(
          'path-workspace', 'path', 'fail',
          `工作区路径达到 ${stats.length} 字符,且未启用长路径`,
          '未启用长路径支持时,超过 260 字符的路径会让文件工具与子进程报路径过长/找不到文件。请开启 LongPathsEnabled,或把工作区移到更短的路径。',
          evidence,
          "以管理员身份开启 LongPathsEnabled;或将工作区移到较短的路径(如 C:\\work\\project)",
          'longpaths',
        )
      }
      if (stats.length > warnAt) {
        const fix = enabled === true
          ? '工作区路径较长,可考虑移到更短的路径'
          : "开启 LongPathsEnabled: Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -Value 1 -Type DWord"
        return finding(
          'path-workspace', 'path', 'warn',
          `工作区路径较长 (${stats.length} 字符)`,
          `工作区路径长度 ${stats.length} 字符,超过提醒阈值 ${warnAt};离 MAX_PATH(260) 越近,未启用长路径的工具越容易失败。`,
          evidence,
          fix,
          enabled === true ? '' : 'longpaths',
        )
      }
      if (stats.nonAscii > 0) {
        return finding(
          'path-workspace', 'path', 'info',
          '工作区路径包含非 ASCII 字符',
          `路径中共有 ${stats.nonAscii} 个非 ASCII 字符(如中文)。大多数工具可正常处理,但部分原生程序、旧脚本与编码不当的子进程会截断路径或乱码;若遇到找不到文件或乱码,把工作区移到纯 ASCII 路径(如 C:\\work\\project)通常可解决。`,
          evidence,
          '若出现乱码或找不到文件:将工作区移到纯 ASCII 路径,如 C:\\work\\project',
        )
      }
      return finding(
        'path-workspace', 'path', 'ok',
        '工作区路径正常',
        `工作区路径长度 ${stats.length} 字符,全部为 ASCII,未触发长度提醒。`,
        evidence,
      )
    },
  },

  {
    id: 'path-temp',
    category: 'path',
    async run(probe) {
      const target = probe.tmpdir
      const stats = describePath(target)
      const evidence = `path=${target}; length=${stats.length}; nonAscii=${stats.nonAscii}`
      if (stats.nonAscii > 0) {
        return finding(
          'path-temp', 'path', 'warn',
          '临时目录路径包含非 ASCII 字符',
          `临时目录含 ${stats.nonAscii} 个非 ASCII 字符,通常因为 Windows 用户名是中文。DSH 的沙箱临时目录、原生模块和部分脚本在非 ASCII 路径下更容易出现清理失败、截断或乱码。可把 TEMP/TMP 指向纯 ASCII 目录(如 C:\\Temp)后重启。`,
          evidence,
          '把用户环境变量 TEMP 与 TMP 设为 C:\\Temp 并重启 DSH(先创建该目录)',
        )
      }
      return finding(
        'path-temp', 'path', 'ok',
        '临时目录路径为 ASCII',
        '临时目录路径不含非 ASCII 字符,长度在合理范围。',
        evidence,
      )
    },
  },

  {
    id: 'shell-bash',
    category: 'shell',
    async run(probe, ctx) {
      const items = await probe.which('bash', ctx.runOptions)
      ctx.shared.bashPaths = items
      if (items.length === 0) {
        return finding(
          'shell-bash', 'shell', 'warn',
          '未找到 bash',
          'PATH 中没有可用的 bash。DSH 的部分工具与脚本依赖 POSIX shell;Windows 上建议安装 Git for Windows(自带 Git Bash),并确保其 bin 目录在 PATH 中。',
          'where bash: 无结果',
          '安装 Git for Windows (https://gitforwindows.org/),并把 Git\\bin 加入 PATH',
          'bash',
        )
      }
      const first = items[0]
      if (/[\\/]system32[\\/]bash\.exe$/i.test(first)) {
        return finding(
          'shell-bash', 'shell', 'warn',
          'bash 首先解析到 WSL 的 bash.exe',
          `PATH 中第一个 bash 是 ${first}(WSL)。按 Git Bash 约定(如 /c/ 挂载路径)编写的命令交给 WSL bash 会失败。若需要 Git Bash,请把 Git for Windows 的 bin 目录移到 System32 之前。`,
          `bash → ${first}; 候选 ${items.length} 个`,
          '在 PATH 中把 Git\\bin 移到 C:\\Windows\\System32 之前,或明确使用 Git Bash 的绝对路径',
          'bash',
        )
      }
      return finding(
        'shell-bash', 'shell', 'ok',
        'bash 可用',
        `bash 解析到 ${first}${items.length > 1 ? `(共 ${items.length} 个候选)` : ''}。`,
        `bash → ${first}`,
      )
    },
  },

  {
    id: 'shell-powershell',
    category: 'shell',
    async run(probe, ctx) {
      const pwsh = await probe.which('pwsh', ctx.runOptions)
      const legacy = await probe.which('powershell', ctx.runOptions)
      ctx.shared.pwshPaths = pwsh
      ctx.shared.powershellPaths = legacy
      if (pwsh.length > 0) {
        return finding(
          'shell-powershell', 'shell', 'ok',
          'PowerShell 7 (pwsh) 可用',
          legacy.length > 0
            ? `pwsh 7 与 Windows PowerShell 5.1 均可用(pwsh: ${pwsh[0]})。`
            : `pwsh 7 可用: ${pwsh[0]}。`,
          `pwsh → ${pwsh[0]}${legacy.length > 0 ? `; powershell → ${legacy[0]}` : ''}`,
        )
      }
      if (legacy.length > 0) {
        return finding(
          'shell-powershell', 'shell', 'info',
          '未找到 PowerShell 7,仅 Windows PowerShell 5.1 可用',
          `PATH 中没有 pwsh,但系统自带 Windows PowerShell 5.1 可用(${legacy[0]})。依赖 PowerShell 7 语法(如 ??、&& 运算符)的脚本在 5.1 上会报错。`,
          `powershell → ${legacy[0]}`,
          '如需 PowerShell 7: winget install --id Microsoft.PowerShell',
        )
      }
      return finding(
        'shell-powershell', 'shell', 'warn',
        '未找到 PowerShell',
        'PATH 中既没有 pwsh 也没有 powershell,依赖 PowerShell 的工具会失败。',
        'where pwsh / where powershell: 无结果',
        '确认 C:\\Windows\\System32\\WindowsPowerShell\\v1.0 在 PATH 中,或安装 PowerShell 7',
      )
    },
  },

  {
    id: 'shell-exec-policy',
    category: 'shell',
    async run(probe, ctx) {
      const pwsh = ctx.shared.pwshPaths ?? []
      const legacy = ctx.shared.powershellPaths ?? []
      const binary = pwsh[0] ?? legacy[0] ?? probe.windowsPowerShell
      const result = await probe.run(binary, ['-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy'], { ...ctx.runOptions, timeout: 9000 })
      const value = result.ok ? result.stdout.trim().split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '' : ''
      const policy = value.toLowerCase()
      if (policy === '') {
        return finding(
          'shell-exec-policy', 'shell', 'info',
          '无法读取 PowerShell 执行策略',
          '未能从 PowerShell 获取执行策略;该项不影响其它检查。',
          `Get-ExecutionPolicy: ${errorText(result)}`,
        )
      }
      if (policy === 'restricted' || policy === 'allsigned') {
        return finding(
          'shell-exec-policy', 'shell', 'warn',
          `PowerShell 执行策略为 ${value}`,
          `.ps1 脚本在该策略下无法运行(AllSigned 还要求脚本签名)。依赖 PowerShell 脚本的工具或插件会失败。`,
          `Get-ExecutionPolicy → ${value}`,
          'Set-ExecutionPolicy -Scope CurrentUser RemoteSigned',
        )
      }
      return finding(
        'shell-exec-policy', 'shell', 'ok',
        `PowerShell 执行策略为 ${value}`,
        '当前执行策略允许运行本地脚本。',
        `Get-ExecutionPolicy → ${value}`,
      )
    },
  },

  {
    id: 'shell-git-longpaths',
    category: 'shell',
    async run(probe, ctx) {
      const version = await probe.run('git.exe', ['--version'], ctx.runOptions)
      if (!version.ok) {
        return finding(
          'shell-git-longpaths', 'shell', 'info',
          '未找到 git',
          'PATH 中没有 git,跳过 Git 相关检查。',
          `git --version: ${errorText(version)}`,
        )
      }
      const gitVersion = version.stdout.trim()
      const config = await probe.run('git.exe', ['config', '--global', '--get', 'core.longpaths'], ctx.runOptions)
      const value = config.ok ? config.stdout.trim() : ''
      if (value.toLowerCase() === 'true') {
        return finding(
          'shell-git-longpaths', 'shell', 'ok',
          'Git 已启用 core.longpaths',
          '长路径仓库的 git 操作可正常工作。',
          `${gitVersion}; core.longpaths=true`,
        )
      }
      return finding(
        'shell-git-longpaths', 'shell', 'warn',
        'Git 未启用 core.longpaths',
        `Windows 上路径超过 260 字符时,git 操作(尤其深层目录的长路径仓库)可能失败。${value === '' ? '当前未设置 core.longpaths。' : `当前 core.longpaths=${value}。`}`,
        `${gitVersion}; core.longpaths=${value === '' ? '未设置' : value}`,
        'git config --global core.longpaths true',
        'git-longpaths',
      )
    },
  },

  {
    id: 'encoding-codepage',
    category: 'encoding',
    async run(probe, ctx) {
      const result = await probe.run(probe.sys32('cmd.exe'), ['/d', '/s', '/c', 'chcp'], ctx.runOptions)
      const codePage = result.ok ? parseCodePage(result.stdout) : null
      ctx.shared.codePage = codePage
      if (codePage === null) {
        return finding(
          'encoding-codepage', 'encoding', 'info',
          '无法识别控制台代码页',
          '未能从 chcp 输出识别代码页,该项不影响其它检查。',
          `chcp: ${errorText(result)}`,
        )
      }
      if (codePage === 65001) {
        return finding(
          'encoding-codepage', 'encoding', 'ok',
          '控制台代码页为 UTF-8 (65001)',
          '当前控制台使用 UTF-8 代码页。',
          'chcp → 65001',
        )
      }
      return finding(
        'encoding-codepage', 'encoding', 'info',
        `控制台代码页为 ${codePage} (${codePageLabel(codePage)})`,
        '传统代码页下,子进程输出中文或读取 UTF-8 文本时更容易出现乱码。可在启动 DSH 的终端先执行 chcp 65001,并为 Python 设置 PYTHONUTF8=1。',
        `chcp → ${codePage} (${codePageLabel(codePage)})`,
        '在启动 DSH 的终端先执行: chcp 65001',
        'codepage',
      )
    },
  },

  {
    id: 'encoding-python-utf8',
    category: 'encoding',
    async run(probe, ctx) {
      const paths = await probe.which('python', ctx.runOptions)
      ctx.shared.pythonPaths = paths
      const real = paths.filter(item => !/windowsapps[\\/]python\.exe$/i.test(item))
      const evidenceBase = real.length > 0 ? `python → ${real[0]}` : 'where python: 无结果'
      if (real.length === 0) {
        return finding(
          'encoding-python-utf8', 'encoding', 'ok',
          '未检测到可用的 Python',
          paths.length > 0
            ? '只找到 Microsoft Store 的 python.exe 占位别名,不视为已安装 Python。'
            : 'PATH 中没有 python,跳过 Python 编码检查。',
          paths.length > 0 ? `${evidenceBase}; 仅有 Store 占位别名 ${paths[0]}` : evidenceBase,
        )
      }
      const pythonUtf8 = probe.env.PYTHONUTF8 === '1'
      const ioEncoding = probe.env.PYTHONIOENCODING ?? ''
      const ioUtf8 = /\butf-?8\b/i.test(ioEncoding)
      const evidence = `${evidenceBase}; PYTHONUTF8=${probe.env.PYTHONUTF8 ?? '(未设置)'}; PYTHONIOENCODING=${ioEncoding === '' ? '(未设置)' : ioEncoding}; codePage=${ctx.shared.codePage ?? 'unknown'}`
      if (pythonUtf8 || ioUtf8) {
        return finding(
          'encoding-python-utf8', 'encoding', 'ok',
          'Python UTF-8 模式已启用',
          'PYTHONUTF8 / PYTHONIOENCODING 已启用 UTF-8,Python 子进程的中文输出与文件读写不易乱码。',
          evidence,
        )
      }
      return finding(
        'encoding-python-utf8', 'encoding', 'warn',
        'Python 未启用 UTF-8 模式',
        `检测到 Python(${real[0]}),但没有设置 PYTHONUTF8=1 或 PYTHONIOENCODING=utf-8。在代码页 ${ctx.shared.codePage ?? '未知'} 下,Python 的管道输出与默认文本编码容易出现乱码或 UnicodeEncodeError。`,
        evidence,
        'setx PYTHONUTF8 1 并 setx PYTHONIOENCODING utf-8(新开终端/重启 DSH 后生效)',
        'utf8-env',
      )
    },
  },

  {
    id: 'cleanup-temp',
    category: 'cleanup',
    async run(probe, ctx) {
      const names = await probe.listDir(probe.tmpdir)
      const dshNames = names.filter(name => /^dsh-/i.test(name)).slice(0, 400)
      if (dshNames.length === 0) {
        return finding(
          'cleanup-temp', 'cleanup', 'ok',
          '临时目录没有 dsh-* 残留',
          '临时目录中未发现 DSH 遗留的临时目录或文件。',
          `dir=${probe.tmpdir}; count=0`,
        )
      }
      const now = probe.now()
      const staleAfterMs = ctx.cfg.tempStaleDays * 24 * 60 * 60 * 1000
      let stale = 0
      let bytes = 0
      let knownBytes = true
      for (const name of dshNames) {
        const info = await probe.stat(`${probe.tmpdir}\\${name}`)
        if (!info.exists) continue
        if (now - info.mtimeMs > staleAfterMs) stale += 1
        if (info.isDir) {
          const size = await probe.dirSize(`${probe.tmpdir}\\${name}`, { maxFiles: 300, maxDepth: 2 })
          bytes += size.bytes
        } else if (info.isFile) {
          bytes += info.size
        } else {
          knownBytes = false
        }
      }
      const sizeText = knownBytes ? formatBytes(bytes) : `>= ${formatBytes(bytes)}`
      const evidence = `dir=${probe.tmpdir}; count=${dshNames.length}; stale(>${ctx.cfg.tempStaleDays}d)=${stale}; size~${sizeText}`
      const fix = `PowerShell: Get-ChildItem $env:TEMP -Directory -Filter 'dsh-*' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-${ctx.cfg.tempStaleDays}) } | Remove-Item -Recurse -Force`
      const detail = `临时目录中有 ${dshNames.length} 个 dsh-* 条目,其中 ${stale} 个超过 ${ctx.cfg.tempStaleDays} 天未更新,合计约 ${sizeText}。它们多为沙箱或运行时的临时目录;长期积累会占用磁盘,清理前请确认没有仍在使用 DSH 的会话。`
      if (stale > 20 || dshNames.length > 200 || bytes > 200 * 1024 * 1024) {
        return finding(
          'cleanup-temp', 'cleanup', 'warn',
          '临时目录积累较多 dsh-* 残留',
          detail,
          evidence,
          fix,
          'temp-cleanup',
        )
      }
      return finding(
        'cleanup-temp', 'cleanup', 'info',
        '临时目录存在 dsh-* 残留',
        detail,
        evidence,
        fix,
        'temp-cleanup',
      )
    },
  },
]

export { CHECKS }

/** Find a check by id. */
export function getCheck(id) {
  return CHECKS.find(check => check.id === id)
}
