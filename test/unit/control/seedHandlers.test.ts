import type { SeedResult } from '../../../src/seed/index.ts'
import { describe, expect, it } from 'vitest'
import { seedRefreshParamsSchema, seedResultLogLine, seedRunParamsSchema } from '../../../src/seedHandlers.ts'

const RESULT: SeedResult = {
  operation: 'seed',
  label: 'acme/app-testdata',
  version: 'v1',
  tableCount: 1,
  rowCount: 1,
  after: null,
  afterDurationMs: null,
  afterLines: 0,
  afterChangedSchema: false,
  verify: null,
  params: {},
  seedSnapshot: true,
  preSeedSnapshot: false,
  fromCache: false,
  durationMs: 41_000,
}

describe('seedResultLogLine', () => {
  it('names the operation, source and duration', () => {
    expect(seedResultLogLine(RESULT)).toBe('seeded acme/app-testdata v1 in 41s (cli)')
  })

  it('names no source for undo (the restored data is not from this seed)', () => {
    expect(seedResultLogLine({ ...RESULT, operation: 'seed.undo' })).toBe('restored the data from before the seed in 41s (cli)')
  })

  it('escapes control characters in label and version', () => {
    expect(seedResultLogLine({ ...RESULT, label: 'acme\u001B]0;x', version: 'v1\u001B[2J\rforged' }))
      .toBe('seeded acme\\u001b]0;x v1\\u001b[2J\\u000dforged in 41s (cli)')
  })
})

describe('seed params over control', () => {
  it('accepts null (unset) and keeps an empty string', () => {
    expect(seedRunParamsSchema.parse({
      confirmed: false,
      params: { a: null, b: '' },
    }).params).toEqual({ a: null, b: '' })
    expect(seedRefreshParamsSchema.parse({
      params: { a: null, b: '' },
    }).params).toEqual({ a: null, b: '' })
  })
})
