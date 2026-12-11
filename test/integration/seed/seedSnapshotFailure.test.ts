import { afterAll, describe, expect, it, vi } from 'vitest'
import { readSnapshot } from '../../../src/home/index.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

const failSeedSnapshot = vi.hoisted(() => ({ enabled: false }))

vi.mock('../../../src/transfer/index.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/transfer/index.ts')>()
  return {
    ...original,
    saveSnapshot: async (...args: Parameters<typeof original.saveSnapshot>) => {
      if (failSeedSnapshot.enabled && args[2] === '@seed')
        throw new Error('disk full')
      return original.saveSnapshot(...args)
    },
  }
})

afterAll(() => seedDirs.cleanup())

describe('seedService: @seed save failure after the swap', () => {
  it('warns, removes the outdated @seed and keeps the seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      expect(await readSnapshot(target.homeDir, '@seed')).not.toBeNull()
      failSeedSnapshot.enabled = true
      const result = await target.service.run({
        confirm: true,
        params: { 'demo.target_date': '2026-06-10' },
      })
      expect(result.operation).toBe('seed')
      expect(await target.anchor()).toBe('2026-06-08')
      expect(target.logs.some(line => line.includes('saving @seed failed') && line.includes('disk full'))).toBe(true)
      expect(await readSnapshot(target.homeDir, '@seed')).toBeNull()
      expect((await rejection(target.service.reset())).code).toBe('SNAPSHOT_NOT_FOUND')
    }
    finally {
      failSeedSnapshot.enabled = false
      await target.close()
    }
  })
})
