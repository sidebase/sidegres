import { describe, expect, it } from 'vitest'
import { parseDurationMs, waitTimeout } from '../../../src/database/waitTimeout.ts'

describe('parseDurationMs', () => {
  it.each([
    ['500ms', 500],
    ['1s', 1000],
    ['2min', 120_000],
    ['250', 250],
    ['1h', 3_600_000],
    ['1d', 86_400_000],
    ['1500us', 2],
    ['0.5s', 500],
    ['.25s', 250],
    [' 3 s ', 3000],
    ['30d', 2_592_000_000],
    ['0', 0],
    ['0ms', 0],
    ['100us', 0],
  ])('reads %j as %d ms', (value, ms) => {
    expect(parseDurationMs(value)).toBe(ms)
  })

  it.each([
    '',
    '-1',
    '1S',
    '5 years',
    'abc',
    '1e3',
  ])('cannot read %j', (value) => {
    expect(parseDurationMs(value)).toBeNull()
  })
})

describe('waitTimeout', () => {
  it('waits forever without either setting', () => {
    expect(waitTimeout(undefined, undefined)).toBeNull()
    expect(waitTimeout('0', '0')).toBeNull()
    expect(waitTimeout('abc', '100us')).toBeNull()
    expect(waitTimeout('30d', undefined)).toEqual({ setting: 'lock_timeout', ms: 2 ** 31 - 1 })
  })

  it('picks the shorter one, lock_timeout on a tie', () => {
    expect(waitTimeout('500ms', undefined)).toEqual({ setting: 'lock_timeout', ms: 500 })
    expect(waitTimeout(undefined, '1s')).toEqual({ setting: 'statement_timeout', ms: 1000 })
    expect(waitTimeout('2s', '1s')).toEqual({ setting: 'statement_timeout', ms: 1000 })
    expect(waitTimeout('1s', '2s')).toEqual({ setting: 'lock_timeout', ms: 1000 })
    expect(waitTimeout('1s', '1000')).toEqual({ setting: 'lock_timeout', ms: 1000 })
    expect(waitTimeout('0', '1s')).toEqual({ setting: 'statement_timeout', ms: 1000 })
  })
})
