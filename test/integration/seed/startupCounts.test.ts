import { afterAll, describe, expect, it, vi } from 'vitest'
import { harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

const rowCounts = vi.hoisted(() => ({ calls: 0 }))

vi.mock('../../../src/transfer/counts.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/transfer/counts.ts')>()
  return {
    ...original,
    countRows: (...args: Parameters<typeof original.countRows>) => {
      rowCounts.calls++
      return original.countRows(...args)
    },
  }
})

afterAll(() => seedDirs.cleanup())

describe('seedService.startup decision', () => {
  it('checks table presence without counting rows', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ memory: true })
    try {
      await target.service.run()
      rowCounts.calls = 0
      expect(await target.service.startup({ auto: 'if-empty' })).toEqual({ action: 'none' })
      expect(rowCounts.calls).toBe(0)
    }
    finally {
      await target.close()
    }
  })
})
