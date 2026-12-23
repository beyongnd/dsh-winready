/**
 * Fix catalog for findings reported by `win_doctor`.
 *
 * Only two fixes are auto-applicable, both reversible and user-scoped:
 * `utf8-env` (setx user environment variables) and `git-longpaths`
 * (`git config --global`). Everything else needs an administrator shell,
 * a running-session change, or file deletion and is returned as a manual
 * step list only — the plugin never escalates privileges and never deletes
 * user files on its own.
 * @module dsh-winready/fixes
 */
import { parseExcludedRanges } from './parsers.js'
import { resolveConfig } from './engine.js'
import { suggestFreePort } from './checks.js'

async function gitConfigApply(probe, cfg, runOptions) {
  const steps = ['git config --global core.longpaths true']
  const result = await probe.run('git.exe', ['config', '--global', 'core.longpaths', 'true'], runOptions)
  if (!result.ok) {
    return { ok: false, changed: [], steps, error: `git 退出码 ${result.code}${result.errorCode ? ` (${result.errorCode})` : ''}` }
  }
  const verify = await probe.run('git.exe', ['config', '--global', '--get', 'core.longpaths'], runOptions)
  const value = verify.ok ? verify.stdout.trim() : ''
  if (value.toLowerCase() !== 'true') {
    return { ok: false, changed: [], steps, error: '写入后读取 core.longpaths 仍未返回 true' }
  }
  return { ok: true, changed: ['git core.longpaths=true'], steps }
}

async function setxApply(probe, cfg, runOptions) {
  const pairs = [['PYTHONUTF8', '1'], ['PYTHONIOENCODING', 'utf-8']]
  const steps = pairs.map(([name, value]) => `setx ${name} ${value}`)
  const changed = []
  for (const [name, value] of pairs) {
    const result = await probe.run(probe.sys32('setx.exe'), [name, value], runOptions)
    if (!result.ok) {
      return {
        ok: false,
        changed,
        steps,
        error: `setx ${name} 退出码 ${result.code}${result.errorCode ? ` (${result.errorCode})` : ''}`,
      }
    }
    changed.push(`${name}=${value}`)
  }
  return { ok: true, changed, steps }
}

/**
 * Fix catalog. `plan` returns the exact manual commands; `apply` exists only
 * for auto fixes and resolves to `{ ok, changed, steps, error? }`.
 */
export const FIXES = {
  'utf8-env': {
    id: 'utf8-env',
    title: '启用 Python UTF-8 模式(用户级环境变量)',
    auto: true,
    revert: 'reg delete HKCU\\Environment /v PYTHONUTF8 /f & reg delete HKCU\\Environment /v PYTHONIOENCODING /f',
    plan: () => ['setx PYTHONUTF8 1', 'setx PYTHONIOENCODING utf-8', '关闭并重新打开终端/重启 DSH 后生效'],
    apply: setxApply,
  },
  'git-longpaths': {
    id: 'git-longpaths',
    title: '为 Git 启用 core.longpaths',
    auto: true,
    revert: 'git config --global --unset core.longpaths',
    plan: () => ['git config --global core.longpaths true'],
    apply: gitConfigApply,
  },
  port: {
    id: 'port',
    title: '改用系统未保留且当前空闲的端口启动 DSH Web',
    auto: false,
    revert: '',
    async plan(probe, cfg, runOptions) {
      const netsh = await probe.run(probe.sys32('netsh.exe'), ['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'], runOptions)
      const excluded = netsh.ok ? parseExcludedRanges(netsh.stdout) : []
      const port = await suggestFreePort(probe, excluded, runOptions)
      if (port === null) {
        return [
          '未能自动选出可用端口;请先查看系统排除的 TCP 端口范围:',
          'netsh interface ipv4 show excludedportrange protocol=tcp',
          '然后在范围外任选一个端口: dsh web --port <port>',
        ]
      }
      const scopeNote = excluded.length > 0
        ? `已避开 ${excluded.length} 段系统保留范围`
        : '系统当前没有保留端口范围'
      return [
        `建议端口: ${port}(${scopeNote},且此刻可绑定)`,
        `启动命令: dsh web --port ${port}`,
        `或: npx @deepseek-ai/dsh web --port ${port}`,
        `若旧进程占用原端口 ${cfg.webPort}: Get-NetTCPConnection -LocalPort ${cfg.webPort} -State Listen 可查到占用进程`,
      ]
    },
  },
  longpaths: {
    id: 'longpaths',
    title: '启用 Windows 长路径支持 (LongPathsEnabled)',
    auto: false,
    revert: "Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -Value 0 -Type DWord",
    plan: () => [
      '以管理员身份打开 PowerShell,然后执行:',
      "Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -Value 1 -Type DWord",
      '执行后重启 DSH,再运行 /winready 复检',
    ],
  },
  node: {
    id: 'node',
    title: '升级 Node.js 到 DSH 0.3.0 支持的版本',
    auto: false,
    revert: '',
    plan: () => [
      '安装 Node.js 24.22.3 或更高版本(DSH 0.3.0 要求 ^24.22.3 或 >=26.13.1): https://nodejs.org/',
      '新开终端运行 node --version 确认版本,然后重启 DSH',
    ],
  },
  bash: {
    id: 'bash',
    title: '安装 Git for Windows (Git Bash)',
    auto: false,
    revert: '',
    plan: () => [
      '安装 Git for Windows: https://gitforwindows.org/(自带 Git Bash)',
      '把 Git 的 bin 目录(通常是 C:\\Program Files\\Git\\bin)加入 PATH,并确保它排在 C:\\Windows\\System32 之前',
      '新开终端运行 where bash 确认第一个结果是 Git 的 bash.exe',
    ],
  },
  codepage: {
    id: 'codepage',
    title: '在会话中使用 UTF-8 代码页',
    auto: false,
    revert: '',
    plan: () => [
      '在启动 DSH 的终端里先执行: chcp 65001',
      '同时为 Python 设置 PYTHONUTF8=1(可调用 win_fix 的 fixId: utf8-env)',
    ],
  },
  'temp-cleanup': {
    id: 'temp-cleanup',
    title: '清理陈旧的 dsh-* 临时目录',
    auto: false,
    revert: '',
    plan: (probe, cfg) => [
      `仅清理 ${cfg.tempStaleDays} 天前未更新的 dsh-* 目录(当前用户,无需管理员):`,
      `Get-ChildItem $env:TEMP -Directory -Filter 'dsh-*' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-${cfg.tempStaleDays}) } | Remove-Item -Recurse -Force`,
      '执行前确认没有正在运行的长任务或会话仍在使用这些临时目录',
    ],
  },
}

/** Available fix ids in catalog order. */
export function listFixIds() {
  return Object.keys(FIXES)
}

/**
 * Plan or apply one fix.
 * @param {{ fixId: string, apply?: boolean, probe: object, config?: object, signal?: AbortSignal }} options
 * @returns {Promise<{fixId: string, ok: boolean, applied: boolean, title: string, summary: string, steps: string[], revert: string}>}
 */
export async function runFix(options) {
  const { fixId, apply = false, probe, signal } = options ?? {}
  if (!probe) throw new TypeError('runFix requires a probe')
  const cfg = resolveConfig(options?.config)
  const runOptions = { signal }
  const key = typeof fixId === 'string' ? fixId.trim() : ''
  const fix = FIXES[key] ?? FIXES[key.toLowerCase()]
  if (!fix) {
    return {
      fixId: key,
      ok: false,
      applied: false,
      title: '未知修复项',
      summary: `未知的 fixId "${key}";可用值: ${listFixIds().join(', ')}`,
      steps: [],
      revert: '',
    }
  }
  const base = { fixId: fix.id, ok: true, applied: false, title: fix.title, steps: [], revert: fix.revert ?? '' }

  if (!apply) {
    const steps = await fix.plan(probe, cfg, runOptions)
    return {
      ...base,
      summary: fix.auto
        ? '预演:未修改任何内容。传入 apply=true 可自动执行此项(用户级修改,可还原)。'
        : '预演:未修改任何内容。此项需要手动执行以下步骤。',
      steps,
    }
  }

  if (!fix.auto) {
    return {
      ...base,
      summary: '此项不支持自动执行(需要管理员权限、会话级设置或删除文件),请手动执行以下步骤。',
      steps: await fix.plan(probe, cfg, runOptions),
    }
  }

  if (!cfg.allowAutoFix) {
    return {
      ...base,
      ok: false,
      summary: '配置 allowAutoFix=false,已禁止自动修复;请手动执行以下步骤。',
      steps: await fix.plan(probe, cfg, runOptions),
    }
  }

  const outcome = await fix.apply(probe, cfg, runOptions)
  if (!outcome.ok) {
    return {
      ...base,
      ok: false,
      summary: `自动修复失败: ${outcome.error};未完成的部分请手动执行以下步骤。`,
      steps: outcome.steps,
    }
  }
  return {
    ...base,
    applied: true,
    summary: `已自动执行并校验(${outcome.changed.join(', ')});新开终端/重启 DSH 后生效。可再次调用 win_doctor 复检。`,
    steps: outcome.steps,
  }
}
