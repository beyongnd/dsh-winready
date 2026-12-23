import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codePageLabel,
  compareVersions,
  decodeOutput,
  describePath,
  formatRanges,
  parseCodePage,
  parseExcludedRanges,
  parseNetstatListener,
  parseRegDword,
  parseTasklistName,
  parseWhereOutput,
  rangeContains,
} from '../lib/parsers.js'

test('parseExcludedRanges reads Chinese and English netsh output', () => {
  const zh = [
    '协议 tcp 端口排除范围',
    '',
    '开始端口    结束端口',
    '----------    --------',
    '        80          80',
    '     13508       13508',
    '     50000       50059',
    '',
    '* - 管理的端口排除。',
  ].join('\r\n')
  const en = [
    '',
    'Protocol tcp Port Exclusion Ranges',
    '',
    'Start Port    End Port',
    '----------    --------',
    '        80          80',
    '     13508       13508',
    '',
    '* - Administered port exclusions.',
  ].join('\n')
  const expected = [
    { start: 80, end: 80 },
    { start: 13508, end: 13508 },
    { start: 50000, end: 50059 },
  ]
  assert.deepEqual(parseExcludedRanges(zh), expected)
  assert.deepEqual(parseExcludedRanges(en), expected.slice(0, 2))
  assert.deepEqual(parseExcludedRanges(''), [])
  assert.deepEqual(parseExcludedRanges('no ranges here 12 34 56'), [])
})

test('rangeContains and formatRanges', () => {
  const ranges = [{ start: 80, end: 80 }, { start: 50000, end: 50059 }]
  assert.equal(rangeContains(ranges, 80), true)
  assert.equal(rangeContains(ranges, 50030), true)
  assert.equal(rangeContains(ranges, 50060), false)
  assert.equal(rangeContains(ranges, 3080), false)
  assert.equal(rangeContains([], 3080), false)
  assert.equal(formatRanges(ranges), '80, 50000-50059')
  assert.equal(formatRanges([]), '(无)')
})

test('parseWhereOutput keeps real paths and drops localized prose', () => {
  const text = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Windows\\System32\\bash.exe',
    '',
    '信息: 用提供的模式无法找到文件。',
    'c:\\program files\\git\\bin\\bash.exe',
  ].join('\r\n')
  assert.deepEqual(parseWhereOutput(text), [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Windows\\System32\\bash.exe',
  ])
  assert.deepEqual(parseWhereOutput(''), [])
})

test('parseRegDword reads hex values', () => {
  const enabled = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\r\n    LongPathsEnabled    REG_DWORD    0x1\r\n'
  const disabled = '    LongPathsEnabled    REG_DWORD    0x0\r\n'
  assert.equal(parseRegDword(enabled, 'LongPathsEnabled'), 1)
  assert.equal(parseRegDword(disabled, 'LongPathsEnabled'), 0)
  assert.equal(parseRegDword('nothing', 'LongPathsEnabled'), null)
})

test('parseCodePage handles localized chcp output', () => {
  assert.equal(parseCodePage('活动代码页: 936\r\n'), 936)
  assert.equal(parseCodePage('Active code page: 65001\n'), 65001)
  assert.equal(parseCodePage(''), null)
  assert.equal(codePageLabel(936), 'GBK')
  assert.equal(codePageLabel(65001), 'UTF-8')
  assert.equal(codePageLabel(777), 'code page 777')
})

test('parseNetstatListener finds the listening PID', () => {
  const text = [
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    127.0.0.1:3080         0.0.0.0:0              LISTENING       4321',
    '  TCP    127.0.0.1:3080         127.0.0.1:51234        ESTABLISHED     4321',
    '  TCP    127.0.0.1:13080        0.0.0.0:0              LISTENING       9999',
  ].join('\r\n')
  assert.equal(parseNetstatListener(text, 3080), 4321)
  assert.equal(parseNetstatListener(text, 13080), 9999)
  assert.equal(parseNetstatListener(text, 3081), null)
  assert.equal(parseNetstatListener('', 3080), null)
})

test('parseTasklistName reads CSV and plain output', () => {
  assert.equal(parseTasklistName('"node.exe","4321","Console","1","40,000 K"\r\n'), 'node.exe')
  assert.equal(parseTasklistName('信息: 没有运行的任务匹配指定标准。\r\n'), null)
  assert.equal(parseTasklistName(''), null)
})

test('compareVersions orders dotted versions', () => {
  assert.equal(compareVersions('24.22.3', '24.22.3'), 0)
  assert.equal(compareVersions('22.23.4', '22.19.0') > 0, true)
  assert.equal(compareVersions('22.18.0', '22.19.0') < 0, true)
  assert.equal(compareVersions('v24.22.3', '24.22.3'), 0)
  assert.equal(compareVersions('24.22.10', '24.22.9') > 0, true)
  assert.equal(compareVersions('26.13.1', '24.22.3') > 0, true)
})

test('describePath counts length and non-ASCII characters', () => {
  assert.deepEqual(describePath('C:\\work\\project'), { length: 15, nonAscii: 0 })
  assert.deepEqual(describePath('C:\\工作\\项目'), { length: 8, nonAscii: 4 })
  assert.deepEqual(describePath(''), { length: 0, nonAscii: 0 })
})

test('decodeOutput prefers UTF-8 and falls back to GBK', () => {
  assert.equal(decodeOutput(Buffer.from('Active code page: 65001', 'utf8')), 'Active code page: 65001')
  const gbk = Buffer.from([0xbb, 0xee, 0xb6, 0xaf, 0xb4, 0xfa, 0xc2, 0xeb, 0xd2, 0xb3, 0x3a, 0x20, 0x39, 0x33, 0x36])
  assert.equal(decodeOutput(gbk), '活动代码页: 936')
  assert.equal(decodeOutput(Buffer.alloc(0)), '')
})
