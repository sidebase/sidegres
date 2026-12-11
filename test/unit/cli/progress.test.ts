import { describe, expect, it } from 'vitest'
import { progressLine } from '../../../src/cli/ui/progress.ts'

describe('progress lines', () => {
  it('labels phases and shows counts with or without a total', () => {
    expect(progressLine({ phase: 'apply' })).toBe('  applying SQL statements')
    expect(progressLine({ phase: 'checks' })).toBe('  running seed checks')
    expect(progressLine({ phase: 'apply', done: 10_000 })).toBe('  applying SQL statements: 10000 so far')
    expect(progressLine({ phase: 'load-baseline', detail: '@capture 2026-11-27T10:00:00.000Z' })).toBe('  loading baseline @capture 2026-11-27T10:00:00.000Z')
    expect(progressLine({ phase: 'compare' })).toBe('  comparing data')
    expect(progressLine({ phase: 'load', done: 1, total: 4 })).toBe('  loading archive 1 / 4')
    expect(progressLine({ phase: 'custom' })).toBe('  custom')
  })

  it('shows seed download bytes and after seconds', () => {
    expect(progressLine({ phase: 'download' })).toBe('  downloading seed')
    expect(progressLine({
      phase: 'download',
      done: 1536,
      total: 2 * 1024 * 1024,
      detail: 'data.sql',
    })).toBe('  downloading seed data.sql 1.5 KB / 2.0 MB')
    expect(progressLine({ phase: 'download', done: 100 })).toBe('  downloading seed 100 B')
    expect(progressLine({ phase: 'after', done: 12 })).toBe('  running after (12s)')
    expect(progressLine({ phase: 'apply', detail: 'data.sql' })).toBe('  applying SQL statements data.sql')
  })
})
