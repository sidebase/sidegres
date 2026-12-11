import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'fast-string-width'
import { describe, expect, it } from 'vitest'
import { logEntryRows, logSectionRows } from '../../../src/cli/ui/logSection.ts'
import { localClockTime } from '../../../src/transfer/files.ts'

const AT = Date.parse('2026-12-09T10:11:12.000Z')
const TIME = localClockTime(AT)

function plain(rows: readonly string[]) {
  return rows.map(row => stripVTControlCharacters(row))
}

describe('log section', () => {
  it('renders an entry as `  HH:MM:SS level text`', () => {
    expect(plain(logEntryRows({ level: 'warn', plain: 'slow query', at: AT }, 80, true))).toEqual([`  ${TIME} warn  slow query`])
    expect(plain(logEntryRows({ level: 'info', plain: 'x', at: AT }, 80, true))).toEqual([`  ${TIME} info  x`])
  })

  it('splits multi-line text into rows below the message column', () => {
    expect(plain(logEntryRows({ level: 'error', plain: 'failed:\n  at line 2', at: AT }, 80, true))).toEqual([
      `  ${TIME} error failed:`,
      `                   at line 2`,
    ])
  })

  it('cuts rows to the width, leaving the bar and a spare column', () => {
    const [row = ''] = plain(logEntryRows({
      level: 'debug',
      plain: 'x'.repeat(200),
      at: AT,
    }, 50, true))
    expect(stringWidth(row)).toBe(50 - 1 - 1)
    expect(row.endsWith('…')).toBe(true)
  })

  it('shows all rows under the limit, otherwise `… N earlier` and the last ones', () => {
    const rows = Array.from({ length: 5 }, (_, index) => `  row ${index}`)
    expect(plain(logSectionRows(rows, 0, 5, true, 80))).toEqual(['  log', ...rows])
    expect(plain(logSectionRows(rows, 0, 3, true, 80))).toEqual([
      '  log',
      '  … 3 earlier · g full log',
      '  row 3',
      '  row 4',
    ])
    expect(plain(logSectionRows(rows, 10, 6, true, 80))).toEqual(['  log', '  … 10 earlier · g full log', ...rows])
  })

  it('fits the earlier-lines notice to a narrow terminal, like the rows', () => {
    const [, notice = ''] = plain(logSectionRows(['  a', '  b'], 10, 3, true, 24))
    expect(stringWidth(`│${notice}`)).toBeLessThan(24)
    expect(notice).toMatch(/^ {2}… 10 earlier · g fu…$/)
  })

  it('is empty without rows or below the minimum', () => {
    expect(logSectionRows([], 0, 15, true, 80)).toEqual([])
    expect(logSectionRows(['  a'], 0, 2, true, 80)).toEqual([])
  })
})
