/**
 * Pure parsers for Windows command output.
 *
 * Windows tools print localized labels (Chinese, Japanese, ...), so every
 * parser keys on structure and digits, never on localized words. Each parser
 * is a pure function so it can be unit-tested without spawning a process.
 * @module dsh-winready/parsers
 */

/** Decode a raw process output buffer: UTF-8 when valid, GBK otherwise. */
export function decodeOutput(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '')
  if (bytes.length === 0) return ''
  const utf8 = new TextDecoder('utf-8').decode(bytes)
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(bytes)
  } catch {
    return utf8
  }
}

/**
 * Parse `netsh interface ipv4 show excludedportrange protocol=tcp` output.
 * Rows are lines holding exactly two integers; headers and footnote lines
 * never match.
 * @param {string} text
 * @returns {{start: number, end: number}[]}
 */
export function parseExcludedRanges(text) {
  const ranges = []
  const seen = new Set()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*(\d{1,5})\s+(\d{1,5})\s*$/.exec(line)
    if (!match) continue
    const start = Number(match[1])
    const end = Number(match[2])
    if (start < 1 || end > 65535 || start > end) continue
    const key = `${start}-${end}`
    if (seen.has(key)) continue
    seen.add(key)
    ranges.push({ start, end })
  }
  return ranges
}

/** Whether a TCP port falls inside any excluded range. */
export function rangeContains(ranges, port) {
  return (ranges ?? []).some(range => port >= range.start && port <= range.end)
}

/** Render excluded ranges for evidence lines, e.g. "80-80, 13508-13508". */
export function formatRanges(ranges) {
  if (!ranges || ranges.length === 0) return '(无)'
  return ranges.map(range => (range.start === range.end ? String(range.start) : `${range.start}-${range.end}`)).join(', ')
}

/**
 * Parse `where.exe <name>` output into a clean path list.
 * Missing commands produce empty stdout and exit code 1, so callers never
 * need to inspect the exit code for "not found".
 * @param {string} text
 * @returns {string[]}
 */
export function parseWhereOutput(text) {
  const found = []
  const seen = new Set()
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0) continue
    // where.exe prints absolute paths; localized notices ("信息: ...", "INFO: ...") are skipped.
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(line)) continue
    const key = line.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    found.push(line)
  }
  return found
}

/**
 * Parse a REG_DWORD value such as `LongPathsEnabled    REG_DWORD    0x0` from
 * `reg query` output.
 * @param {string} text
 * @param {string} name
 * @returns {number | null}
 */
export function parseRegDword(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s+REG_DWORD\\s+0x([0-9a-fA-F]+)`).exec(String(text ?? ''))
  if (!match) return null
  const value = Number.parseInt(match[1], 16)
  return Number.isFinite(value) ? value : null
}

/**
 * Parse the active console code page from `chcp` output, e.g.
 * "活动代码页: 936" or "Active code page: 936".
 * @param {string} text
 * @returns {number | null}
 */
export function parseCodePage(text) {
  const match = /(\d{3,5})/.exec(String(text ?? ''))
  if (!match) return null
  const value = Number(match[1])
  return value >= 1 && value <= 65535 ? value : null
}

/** Friendly code-page label used in the encoding check. */
export function codePageLabel(codePage) {
  const labels = {
    936: 'GBK',
    950: 'Big5',
    932: 'Shift-JIS',
    949: 'EUC-KR',
    437: 'OEM-US',
    850: 'OEM-Latin1',
    1252: 'Windows-1252',
    65001: 'UTF-8',
  }
  return labels[codePage] ?? `code page ${codePage}`
}

/**
 * Find the PID listening on a TCP port from `netstat -ano -p tcp` output.
 * netstat columns are structural: protocol, local address, foreign address,
 * state, PID. Localized state words are tolerated by accepting any state
 * token; only loopback/wildcard listeners match.
 * @param {string} text
 * @param {number} port
 * @returns {number | null}
 */
export function parseNetstatListener(text, port) {
  const suffix = `:${port}`
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < 5) continue
    if (tokens[0].toUpperCase() !== 'TCP') continue
    const local = tokens[1]
    const foreign = tokens[2]
    if (!local.endsWith(suffix)) continue
    if (!/^(0\.0\.0\.0|\[::\]|\*):(0|\*)$/.test(foreign)) continue
    const pid = Number(tokens[tokens.length - 1])
    if (Number.isInteger(pid) && pid > 0) return pid
  }
  return null
}

/**
 * Parse the executable name from `tasklist /FI "PID eq <pid>" /FO CSV /NH`
 * output, e.g. `"node.exe","1234","Console","1","40,000 K"`.
 * @param {string} text
 * @returns {string | null}
 */
export function parseTasklistName(text) {
  const line = String(text ?? '').split(/\r?\n/).map(part => part.trim()).find(part => part.length > 0)
  if (!line) return null
  const quoted = /^"([^"]+)"/.exec(line)
  if (quoted) return quoted[1]
  const plain = line.split(',')[0]?.trim()
  return plain && !plain.startsWith('信息') ? plain : null
}

/** Compare dotted numeric versions; non-numeric suffixes are ignored. */
export function compareVersions(a, b) {
  const parse = (value) => String(value ?? '').replace(/^v/i, '').split(/[.+-]/).map(part => Number.parseInt(part, 10) || 0)
  const left = parse(a)
  const right = parse(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return 0
}

/** Format a path length and non-ASCII character count for evidence. */
export function describePath(value) {
  const text = String(value ?? '')
  let nonAscii = 0
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) > 0x7f) nonAscii++
  }
  return { length: text.length, nonAscii }
}
