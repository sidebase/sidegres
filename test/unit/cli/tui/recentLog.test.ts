import { stripVTControlCharacters } from 'node:util'
import { describe, expect, it } from 'vitest'
import { recentLogBlock } from '../../../../src/cli/tui/actions/recentLog.ts'
import { renderBlock } from '../../../../src/cli/tui/guide.ts'
import { logEntryRows } from '../../../../src/cli/ui/logSection.ts'
import { localClockTime } from '../../../../src/transfer/files.ts'

const AT = Date.parse('2026-12-09T10:11:12.000Z')
const TIME = localClockTime(AT)

describe('recent log block (g)', () => {
  it('says so when nothing was logged', () => {
    expect(stripVTControlCharacters(renderBlock(recentLogBlock([]), 80))).toBe('◇  Log · nothing logged yet\n')
  })

  it('lists the lines oldest first, multi-line text below its value column', () => {
    const block = recentLogBlock([
      { level: 'info', plain: 'listening', at: AT },
      { level: 'warn', plain: 'slow\n  second\tline', at: AT },
    ])
    expect(block.details.map(detail => detail.style)).toEqual([undefined, 'yellow', 'yellow'])
    expect(stripVTControlCharacters(renderBlock(block, 80)).split('\n')).toEqual([
      '◇  Log (2 lines)',
      `│  ${TIME} info  listening`,
      `│  ${TIME} warn  slow`,
      '│                 second  line',
      '',
    ])
    expect(recentLogBlock([
      { level: 'debug', plain: 'x', at: AT },
    ]).title).toBe('Log (1 line)')
  })

  it('wraps long lines like other blocks', () => {
    const rows = stripVTControlCharacters(renderBlock(recentLogBlock([
      {
        level: 'error',
        plain: 'word '.repeat(20).trim(),
        at: AT,
      },
    ]), 50)).split('\n')
    expect(rows[1]).toMatch(new RegExp(`^│  ${TIME} error word`))
    expect(rows[2]).toMatch(/^│ {17}word/)
    expect(rows.every(row => row.length < 50)).toBe(true)
  })

  it('rows look like the start screen\'s log section rows: level 5 wide, one space, continuation under the text', () => {
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      const entry = { level, plain: 'first\nsecond', at: AT }
      const block = stripVTControlCharacters(renderBlock(recentLogBlock([entry]), 80)).split('\n').slice(1, 3)
      const section = logEntryRows(entry, 80, false).map(row => `│${row}`)
      expect(block).toEqual(section)
    }
  })
})
