import type { Queryable } from '../../../src/transfer/counts.ts'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

const counted = vi.hoisted(() => {
  const dbs: unknown[] = []
  return { dbs }
})

vi.mock('../../../src/transfer/counts.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/transfer/counts.ts')>()
  return {
    ...original,
    countRows: (db: Queryable) => {
      counted.dbs.push(db)
      return original.countRows(db)
    },
  }
})

afterAll(() => seedDirs.cleanup())

describe('seedService.run with confirm', () => {
  it.each([false, true])('counts the outgoing rows only for the snapshot (memory: %s)', { timeout: HEAVY_TIMEOUT_MS }, async (memory) => {
    const target = await harness({ memory, initial: 'CREATE TABLE client_work (id int); INSERT INTO client_work VALUES (1)' })
    try {
      const live = await target.database.runInternal('transfer', () => target.database.withInstance(async pglite => pglite))
      counted.dbs.length = 0
      const result = await target.service.run({ confirm: true })
      expect(result.tableCount).toBe(2)
      // Disk: only the @pre-seed snapshot records its row count.
      expect(counted.dbs.filter(db => db === live)).toHaveLength(memory ? 0 : 1)
    }
    finally {
      await target.close()
    }
  })
})
