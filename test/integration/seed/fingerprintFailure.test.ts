import { afterAll, describe, expect, it, vi } from 'vitest'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

const failing = vi.hoisted(() => ({ on: false }))

vi.mock('../../../src/transfer/diff/fingerprint.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/transfer/diff/fingerprint.ts')>()
  return {
    ...original,
    schemaFingerprint: async (...args: Parameters<typeof original.schemaFingerprint>) => {
      if (failing.on)
        throw new Error('fingerprint broke')
      return original.schemaFingerprint(...args)
    },
  }
})

afterAll(() => seedDirs.cleanup())

describe('seed: schema fingerprint around `after`', () => {
  it('does not report a failing fingerprint as an `after` failure', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let ran = false
    const target = await harness({
      definition: seedOptions => localDir('./testdata', {
        ...seedOptions,
        after: async () => {
          ran = true
          failing.on = true
        },
      }),
    })
    try {
      const error = await rejection(target.service.run())
      expect(ran).toBe(true)
      expect(error.code).toBe('SEED_FAILED')
      expect(error.message).toBe('Seed stage failed: fingerprint broke')
      expect(error.message).not.toMatch(/^Seed after failed/)
      expect(error.details).not.toMatchObject({ phase: 'after' })
    }
    finally {
      failing.on = false
      await target.close()
    }
  })
})
