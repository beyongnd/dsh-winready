#!/usr/bin/env node
/**
 * Release scan for dsh-winready.
 *
 * Verifies the publish shape (manifest, patch, pure-JS lib, locale JSON), then
 * scans every shipped file for secrets, real-user home paths and credentials.
 * Any hit fails the run with exit code 1 unless the line carries an explicit
 * `dsh-scan-ignore:` comment. Exit code 0 means the package is clean to pack.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const notes = []

function fail(message) {
  failures.push(message)
}

function pass(message) {
  notes.push(message)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    fail(`invalid JSON: ${path.relative(ROOT, file)} (${error.message})`)
    return null
  }
}

function listFiles(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

// ---------- 1. Manifest shape ----------
const pkgPath = path.join(ROOT, 'package.json')
const pkg = readJson(pkgPath)
if (pkg) {
  if (typeof pkg.name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) fail('package.json name must be a lowercase package name')
  if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(pkg.version)) fail('package.json version must be semver')
  if (pkg.type !== 'module') fail('package.json must declare "type": "module"')
  if (pkg.main !== 'lib/index.js') fail('package.json main must be lib/index.js')
  if (!pkg.dsh || !pkg.dsh.bundle || typeof pkg.dsh.bundle.patch !== 'string') fail('package.json must declare dsh.bundle.patch')
  if (typeof pkg.engines?.dsh !== 'string') fail('package.json must declare engines.dsh')
  if (pkg.engines?.node === undefined) fail('package.json must declare engines.node')
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.peerDependencies ?? {}) }
  for (const [dep, range] of Object.entries(deps)) {
    if (dep.startsWith('@deepseek-ai/') && /(^|\s)(latest|\*)(\s|$)/.test(String(range))) {
      fail(`dependency ${dep} must pin an explicit range (not latest/*)`)
    }
  }
  if (Array.isArray(pkg.files)) {
    for (const item of pkg.files) {
      if (item.includes('node_modules') || item.includes('..') || path.isAbsolute(item)) fail(`package.json files entry "${item}" is not allowed`)
    }
  } else {
    fail('package.json must declare a files list')
  }
  if (pkg.dsh?.bundle?.patch && !fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch))) {
    fail(`dsh.bundle.patch points to a missing file: ${pkg.dsh.bundle.patch}`)
  } else if (pkg.dsh?.bundle?.patch) {
    pass('manifest: dsh.bundle.patch exists')
  }
}

// ---------- 2. Bundle patch ----------
const patchPath = path.join(ROOT, 'cordis.patch.yml')
if (!fs.existsSync(patchPath)) {
  fail('cordis.patch.yml is missing')
} else {
  const patch = fs.readFileSync(patchPath, 'utf8')
  if (!patch.includes('- insert:')) fail('cordis.patch.yml must contain an "- insert:" row')
  if (pkg && !patch.includes('name: ' + pkg.name)) fail(`cordis.patch.yml must insert a row whose name is ${pkg?.name}`)
  if (!patch.includes('id: ' + (pkg?.name ?? ''))) fail('cordis.patch.yml must assign the plugin id')
  pass('patch: cordis.patch.yml inserts the plugin row')
}

// ---------- 3. Required files and pure-JS lib ----------
for (const required of ['lib/index.js', 'README.md', 'LICENSE', 'locale/en.json', 'locale/zh.json']) {
  if (!fs.existsSync(path.join(ROOT, required))) fail(`required file missing: ${required}`)
}
const libDir = path.join(ROOT, 'lib')
if (fs.existsSync(libDir)) {
  const libFiles = listFiles(libDir)
  const nonJs = libFiles.filter(file => !file.endsWith('.js') && !file.endsWith('.d.ts'))
  if (nonJs.length > 0) fail(`lib must ship plain JavaScript only; found: ${nonJs.map(f => path.relative(ROOT, f)).join(', ')}`)
  for (const file of libFiles.filter(item => item.endsWith('.js'))) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
    } catch (error) {
      fail(`syntax check failed: ${path.relative(ROOT, file)} (${String(error.stderr ?? error.message).trim().split('\n')[0]})`)
    }
  }
  pass(`lib: ${libFiles.length} files are plain JavaScript and parse cleanly`)
}
for (const locale of ['locale/en.json', 'locale/zh.json']) {
  const data = readJson(path.join(ROOT, locale))
  if (data && (typeof data.meta?.title !== 'string' || typeof data.meta?.description !== 'string')) {
    fail(`${locale} must provide meta.title and meta.description strings`)
  }
}

// ---------- 4. Secret / PII scan over shipped files ----------
function expandShippedFiles() {
  const entries = new Set(['package.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg'])
  const add = (item) => {
    const clean = item.replace(/^\.\//, '')
    if (clean.includes('*')) {
      const dir = path.dirname(path.join(ROOT, clean))
      const pattern = new RegExp('^' + path.basename(clean).replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$')
      if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) if (pattern.test(name)) add(path.posix.join(path.posix.dirname(clean), name))
      return
    }
    const full = path.join(ROOT, clean)
    if (!fs.existsSync(full)) { fail(`package.json files entry does not exist: ${clean}`); return }
    const stat = fs.statSync(full)
    if (stat.isDirectory()) {
      for (const file of listFiles(full)) entries.add(path.relative(ROOT, file).split(path.sep).join('/'))
    } else {
      entries.add(clean)
    }
  }
  for (const item of pkg?.files ?? []) add(item)
  return [...entries]
}

const shipped = expandShippedFiles()
const scanRules = [
  { id: 'user-home-path', regex: /[A-Za-z]:\\Users\\(?!<|\$|%|\{|tester|user\b)[A-Za-z0-9._-]+/gi, why: 'absolute user home path' },
  { id: 'posix-home-path', regex: /\/(?:Users|home)\/(?!<|\$|%|\{|user\b|runner\b)[A-Za-z0-9._-]+/g, why: 'absolute POSIX home path' },
  { id: 'openai-style-key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g, why: 'API key literal' },
  { id: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, why: 'GitHub token literal' },
  { id: 'aws-key', regex: /\bAKIA[0-9A-Z]{16}\b/g, why: 'AWS access key literal' },
  { id: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, why: 'private key block' },
  { id: 'assigned-secret', regex: /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*['"][^'"\s]{12,}['"]/gi, why: 'assigned secret literal' },
  { id: 'email-address', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, why: 'email address' },
]

const findings = []
for (const relative of shipped) {
  const full = path.join(ROOT, relative)
  const text = fs.readFileSync(full, 'utf8')
  const lines = text.split(/\r?\n/)
  lines.forEach((line, index) => {
    for (const rule of scanRules) {
      rule.regex.lastIndex = 0
      let match
      while ((match = rule.regex.exec(line)) !== null) {
        if (line.includes('dsh-scan-ignore:')) continue
        findings.push({ file: relative, line: index + 1, rule: rule.id, why: rule.why, snippet: match[0] })
      }
    }
  })
}

if (findings.length > 0) {
  for (const hit of findings) fail(`scan hit [${hit.rule}] ${hit.file}:${hit.line} — ${hit.why}: ${hit.snippet.slice(0, 12)}…`)
} else {
  pass(`scan: ${shipped.length} shipped files clean across ${scanRules.length} rules`)
}

// ---------- Report ----------
console.log(`dsh-winready release scan · ${shipped.length} shipped files`)
for (const note of notes) console.log(`  PASS  ${note}`)
for (const problem of failures) console.error(`  FAIL  ${problem}`)
if (failures.length > 0) {
  console.error(`\nscan failed: ${failures.length} problem(s)`)
  process.exit(1)
}
console.log('\nscan passed: exit 0')
process.exit(0)
