/**
 * System probe: the only module that touches the real Windows host.
 *
 * Every check consumes the plain probe object built here, so the doctor
 * engine stays pure and testable with a fake probe. All child processes run
 * through execFile with an argument array (never a shell string), a timeout,
 * `windowsHide`, and the caller's AbortSignal.
 * @module dsh-winready/probes
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { decodeOutput, parseNetstatListener, parseTasklistName, parseWhereOutput } from './parsers.js'

const MAX_BUFFER = 2 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 6000

/**
 * Create the probe backed by the current Windows host.
 * @param {{ timeoutMs?: number, env?: NodeJS.ProcessEnv, platform?: string }} [options]
 */
export function createSystemProbe(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows'
  const sys32 = (name) => path.win32.join(systemRoot, 'System32', name)
  const windowsPowerShell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

  /**
   * Run one executable and capture decoded output. Abort errors are rethrown
   * so tool cancellation reaches the registry as TOOL_ABORTED.
   */
  function run(file, args = [], runOptions = {}) {
    const { signal, timeout = timeoutMs } = runOptions
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      try {
        execFile(file, args, {
          encoding: 'buffer',
          windowsHide: true,
          timeout,
          maxBuffer: MAX_BUFFER,
          signal,
        }, (error, stdout, stderr) => {
          if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
            reject(error)
            return
          }
          const errorCode = error && typeof error.code === 'string' ? error.code : undefined
          const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : -1)
          finish({
            ok: error === null,
            code,
            stdout: decodeOutput(stdout),
            stderr: decodeOutput(stderr),
            errorCode,
          })
        })
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          reject(error)
        } else {
          finish({ ok: false, code: -1, stdout: '', stderr: String(error?.message ?? error), errorCode: error?.code })
        }
      }
    })
  }

  const probe = {
    platform,
    osRelease: os.release(),
    arch: process.arch,
    nodeVersion: process.versions.node,
    cwd: process.cwd(),
    home: os.homedir(),
    dshHome: env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME : path.join(os.homedir(), '.dsh'),
    tmpdir: os.tmpdir(),
    env,
    systemRoot,
    sys32,
    windowsPowerShell,
    now: () => Date.now(),
    run,

    /** Locate executables by name via `where.exe`. */
    async which(name, runOptions = {}) {
      if (platform !== 'win32') return []
      const result = await run(sys32('where.exe'), [name], runOptions)
      if (!result.ok && result.stdout.trim() === '') return []
      return parseWhereOutput(result.stdout)
    },

    /** Stat one path without throwing on missing entries. */
    async stat(target) {
      try {
        const info = await fs.lstat(target)
        return { exists: true, isDir: info.isDirectory(), isFile: info.isFile(), mtimeMs: info.mtimeMs, size: info.size }
      } catch {
        return { exists: false, isDir: false, isFile: false, mtimeMs: 0, size: 0 }
      }
    },

    /** Read one directory (names only); missing or unreadable directories yield []. */
    async listDir(target) {
      try {
        return (await fs.readdir(target)).map(name => String(name))
      } catch {
        return []
      }
    },

    /**
     * Try binding 127.0.0.1:<port>. EACCES means the port is reserved by an
     * excluded range (Hyper-V/WSL/Docker) or blocked by policy.
     * @returns {Promise<{status: 'free' | 'in-use' | 'denied' | 'error', code?: string}>}
     */
    probePort(port, runOptions = {}) {
      return new Promise((resolve) => {
        const server = net.createServer()
        let settled = false
        const finish = (value) => {
          if (settled) return
          settled = true
          try { server.close() } catch { /* already closed */ }
          resolve(value)
        }
        server.unref()
        server.once('error', (error) => {
          const code = error?.code
          finish({ status: code === 'EADDRINUSE' ? 'in-use' : code === 'EACCES' ? 'denied' : 'error', code })
        })
        if (runOptions.signal?.aborted) {
          finish({ status: 'error', code: 'ABORT_ERR' })
          return
        }
        try {
          server.listen({ port, host: '127.0.0.1', exclusive: true }, () => finish({ status: 'free' }))
        } catch (error) {
          finish({ status: 'error', code: error?.code })
        }
      })
    },

    /** Find the process listening on a TCP port via netstat + tasklist. */
    async findListener(port, runOptions = {}) {
      const netstat = await run(sys32('netstat.exe'), ['-ano', '-p', 'tcp'], runOptions)
      if (!netstat.ok) return null
      const pid = parseNetstatListener(netstat.stdout, port)
      if (pid === null) return null
      const tasklist = await run(sys32('tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], runOptions)
      const name = tasklist.ok ? parseTasklistName(tasklist.stdout) : null
      return { pid, name: name ?? '未知进程' }
    },

    /** Bounded recursive size of a directory (never follows symlinks). */
    async dirSize(root, limits = {}) {
      const maxFiles = limits.maxFiles ?? 400
      const maxDepth = limits.maxDepth ?? 3
      const state = { files: 0, bytes: 0 }
      async function walk(dir, depth) {
        if (depth > maxDepth || state.files >= maxFiles) return
        let entries
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (state.files >= maxFiles) return
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            await walk(full, depth + 1)
          } else if (entry.isFile()) {
            try {
              const info = await fs.lstat(full)
              state.bytes += info.size
              state.files += 1
            } catch { /* raced with cleanup */ }
          }
        }
      }
      await walk(root, 0)
      return { files: state.files, bytes: state.bytes }
    },
  }
  return probe
}
