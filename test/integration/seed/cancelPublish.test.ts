import type { TransferProgress } from '../../../src/transfer/index.ts'
import { afterAll, describe, expect, it } from 'vitest'
import { listSnapshots, readSnapshot } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

function abortOn(match: (update: TransferProgress) => boolean) {
  const controller = new AbortController()
  return {
    signal: controller.signal,
    onProgress: (update: TransferProgress) => {
      if (match(update))
        controller.abort()
    },
  }
}

describe('seedService.run cancelled while publishing', () => {
  it('keeps the previous @pre-seed when cancelled before the swap commits', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
    })
    try {
      await target.service.run()
      const preSeed = await readSnapshot(target.homeDir, '@pre-seed')
      expect(preSeed).toMatchObject({ tableCount: 1, rowCount: 1 })

      const error = await rejection(target.service.run({
        confirm: true,
        ...abortOn(update => update.phase === 'swap'),
      }))
      expect(error.code).toBe('ABORTED')
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toEqual(preSeed)
      expect((await listSnapshots(target.homeDir)).filter(({ name }) => name.startsWith('@pre-seed.next'))).toEqual([])

      // An empty database would drop @pre-seed, but only once the swap commits.
      await target.exec('DROP SCHEMA demo CASCADE')
      const empty = await rejection(target.service.run({
        ...abortOn(update => update.phase === 'swap'),
      }))
      expect(empty.code).toBe('ABORTED')
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toEqual(preSeed)

      await target.service.undo()
      expect(await target.query('SELECT id FROM keep')).toEqual([
        { id: 1 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('finishes @seed and the seed state when cancelled after the swap commits', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const result = await target.service.run(abortOn(update => update.phase === 'snapshot' && update.detail === '@seed'))
      expect(result).toMatchObject({ operation: 'seed', seedSnapshot: true })
      expect(await readSnapshot(target.homeDir, '@seed')).toMatchObject({ tableCount: 2 })
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({ live: true })
    }
    finally {
      await target.close()
    }
  })

  it('graceful close waits for @seed and the seed state after the swap commits', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      let closing: Promise<void> | null = null
      const result = await target.service.run({
        onProgress: (update) => {
          if (update.phase === 'snapshot' && update.detail === '@seed')
            closing ??= target.transfer.close()
        },
      })
      await closing
      expect(closing).not.toBeNull()
      expect(result).toMatchObject({ operation: 'seed', seedSnapshot: true })
      expect(await readSnapshot(target.homeDir, '@seed')).toMatchObject({ tableCount: 2 })
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({ live: true })
    }
    finally {
      await target.close()
    }
  })

  it('close stops a seed before the swap commits', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      let closing: Promise<void> | null = null
      const error = await rejection(target.service.run({
        onProgress: (update) => {
          if (update.phase === 'swap')
            closing ??= target.transfer.close()
        },
      }))
      await closing
      expect(error.code).toBe('ABORTED')
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
    }
    finally {
      await target.close()
    }
  })
})
