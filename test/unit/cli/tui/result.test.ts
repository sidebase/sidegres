import type { SeedResult } from '../../../../src/seed/index.ts'
import type { TransferResult } from '../../../../src/transfer/index.ts'
import { describe, expect, it } from 'vitest'
import { errorResultBlock, neutralResultBlock, seedResultBlock, transferResultBlock } from '../../../../src/cli/tui/result.ts'
import { SidegresError } from '../../../../src/errors.ts'

function seedResult(overrides: Partial<SeedResult> = {}): SeedResult {
  return {
    operation: 'seed.refresh',
    label: 'acme/testdata',
    version: 'v2026.12.08-138a6f3',
    tableCount: 343,
    rowCount: 22793,
    after: 'pnpm',
    afterDurationMs: 2100,
    afterLines: 0,
    afterChangedSchema: false,
    verify: { total: 12, failed: [] },
    params: { 'testdata.target_date': '2026-12-08' },
    seedSnapshot: true,
    preSeedSnapshot: true,
    fromCache: false,
    durationMs: 900,
    ...overrides,
  }
}

function value(block: { details: { label: string, value: string }[] }, label: string) {
  return block.details.find(entry => entry.label === label)?.value
}

describe('seedResultBlock', () => {
  it('builds title and details', () => {
    const block = seedResultBlock({
      ...seedResult(),
      afterLines: 21,
      afterChangedSchema: false,
    }, { afterShown: 8 })
    expect(block).toMatchObject({
      status: 'ok',
      title: 'Refreshed acme/testdata v2026.12.08-138a6f3',
      durationMs: 900,
    })
    expect(block.details).toEqual([
      { label: 'tables', value: '343' },
      { label: 'rows', value: '22,793' },
      { label: 'params', value: 'testdata.target_date=2026-12-08' },
      { label: 'verify', value: '12/12 ok' },
      { label: 'after', value: 'finished in 2s (21 lines, last 8 shown)' },
    ])
  })

  it('reports the after lines the view actually showed: fewer on a short terminal, none when hidden', () => {
    const result = {
      ...seedResult(),
      afterLines: 21,
      afterChangedSchema: false,
    }
    expect(value(seedResultBlock(result, { afterShown: 3 }), 'after')).toBe('finished in 2s (21 lines, last 3 shown)')
    expect(value(seedResultBlock(result), 'after')).toBe('finished in 2s (21 lines)')
    expect(value(seedResultBlock({ ...result, afterLines: 3 }, { afterShown: 3 }), 'after')).toBe('finished in 2s (3 lines)')
  })

  it('counts failed checks, omits after without one, and drops source and params for undo', () => {
    const block = seedResultBlock(seedResult({
      operation: 'seed.undo',
      after: null,
      afterDurationMs: null,
      verify: {
        total: 3,
        failed: [
          { id: 'a', title: 'A', ok: false },
        ],
      },
    }))
    expect(block.title).toBe('Restored the data from before the seed')
    expect(value(block, 'verify')).toBe('2/3 ok')
    expect(value(block, 'after')).toBeUndefined()
    expect(value(block, 'params')).toBeUndefined()
  })

  it('escapes control characters from the release', () => {
    const block = seedResultBlock(seedResult({ label: 'evil\u001B[2J', fromCache: true }))
    expect(block.title).toContain('evil\\u001b[2J')
    expect(value(block, 'source')).toBe('from cache')
  })
})

describe('transferResultBlock', () => {
  it('lists file, size, tables and rows', () => {
    const result: TransferResult = {
      operation: 'export',
      file: '/tmp/export.sql',
      sizeBytes: 2048,
      format: 'sql',
      tableCount: 12,
      rowCount: 1500,
      durationMs: 1200,
    }
    expect(transferResultBlock('export', '', result)).toEqual({
      status: 'ok',
      title: 'Exported',
      durationMs: 1200,
      details: [
        { label: 'file', value: '/tmp/export.sql (2.0 KB)' },
        { label: 'tables', value: '12' },
        { label: 'rows', value: '1,500' },
      ],
    })
  })

  it('names the subject', () => {
    const block = transferResultBlock('snapshot.save', 'snap-1', {
      file: null,
      sizeBytes: null,
      tableCount: 1,
      rowCount: 2,
      durationMs: 0,
    })
    expect(block.title).toBe('Snapshot saved snap-1')
    expect(block.details).toEqual([
      { label: 'tables', value: '1' },
      { label: 'rows', value: '2' },
    ])
  })
})

describe('errorResultBlock', () => {
  it('shows a failed after command with phase, hint and the after tail', () => {
    // after.ts: command exit.
    const error = new SidegresError('SEED_FAILED', 'Seed after command exited with code 1: pnpm\nmore text', {
      details: { phase: 'after', afterOutput: 'Applying migration\n\nError: P3009\u0007 failed', exitCode: 1 },
    })
    const block = errorResultBlock(error, 'Seed')
    expect(block).toMatchObject({
      status: 'error',
      title: 'Seed failed: after command exited with code 1: pnpm',
      hint: 'the live data is unchanged',
    })
    expect(block.details).toEqual([
      { label: 'code', value: 'SEED_FAILED' },
      { label: 'phase', value: 'after' },
      { label: 'after', value: 'Applying migration' },
      { label: '', value: 'Error: P3009\\u0007 failed' },
    ])
  })

  // stage.ts seedFailed, SeedService refreshFailed, stage.ts verify.
  it.each([
    [
      'a failed apply step, keeping its file',
      new SidegresError('SEED_FAILED', 'Seed apply failed in data.sql: column x does not exist', {
        details: { phase: 'apply', file: 'data.sql' },
      }),
      'Seed',
      'Seed failed: column x does not exist',
      [
        { label: 'code', value: 'SEED_FAILED' },
        { label: 'phase', value: 'apply' },
        { label: 'file', value: 'data.sql' },
      ],
    ],
    [
      'a failed refresh',
      new SidegresError('SEED_FAILED', 'Seed refresh failed: relation "x" does not exist. The data is unchanged.', {
        details: { phase: 'refresh' },
      }),
      'Refresh',
      'Refresh failed: relation "x" does not exist. The data is unchanged.',
      [
        { label: 'code', value: 'SEED_FAILED' },
        { label: 'phase', value: 'refresh' },
      ],
    ],
    [
      'failed seed checks',
      new SidegresError('SEED_VERIFY_FAILED', 'Seed verify failed: 2 of 12 checks failed (a, b)', {
        details: { total: 12, failed: [] },
      }),
      'Verify',
      'Verify failed: 2 of 12 checks failed (a, b)',
      [
        { label: 'code', value: 'SEED_VERIFY_FAILED' },
      ],
    ],
  ])('strips the prefix of %s', (_name, error, operation, title, details) => {
    const block = errorResultBlock(error, operation)
    expect(block.title).toBe(title)
    expect(block.details).toEqual(details)
  })

  it('keeps messages of other codes and plain errors', () => {
    expect(errorResultBlock(new SidegresError('EXPORT_FAILED', 'Seed file missing'), 'Export').title).toBe('Export failed: Seed file missing')
    expect(errorResultBlock(new Error('boom\nstack'), 'Export')).toEqual({
      status: 'error',
      title: 'Export failed: boom',
      details: [],
    })
    expect(errorResultBlock('text', 'Seed').title).toBe('Seed failed: text')
    // Readable, not [object Object].
    expect(errorResultBlock({ reason: 'gone' }, 'Export').title).toBe(`Export failed: { reason: 'gone' }`)
  })
})

describe('neutralResultBlock', () => {
  it('has no symbol status and no details', () => {
    expect(neutralResultBlock('Seed cancelled')).toEqual({
      status: 'neutral',
      title: 'Seed cancelled',
      details: [],
    })
  })
})
