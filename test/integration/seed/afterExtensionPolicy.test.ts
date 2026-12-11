import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { editManifest, harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

const TRGM = `SELECT count(*)::int AS count FROM pg_extension WHERE extname = 'pg_trgm'`

describe('seed after with the extension policy', () => {
  it.each([false, true])('runs after with the configured pg_trgm policy (memory: %s)', { timeout: HEAVY_TIMEOUT_MS }, async (memory) => {
    const seen: number[] = []
    const target = await harness({
      memory,
      extensions: ['pg_trgm'],
      autoCreateExtension: 'transfer',
      definition: seedOptions => localDir('./testdata', {
        ...seedOptions,
        after: async (ctx) => {
          const client = new pg.Client({ connectionString: ctx.url })
          await client.connect()
          try {
            const count = async () => (await client.query<{ count: number }>(TRGM)).rows[0]?.count ?? -1
            seen.push(await count())
            await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
            seen.push(await count())
          }
          finally {
            await client.end()
          }
        },
      }),
    })
    try {
      await target.service.run({ confirm: true })
      expect(seen).toEqual([1, 1])
      expect(await target.query<{ count: number }>(TRGM)).toEqual([
        { count: 1 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('verifies with pg_trgm installed by the configured policy, before after runs', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const order: string[] = []
    const target = await harness({
      extensions: ['pg_trgm'],
      autoCreateExtension: 'transfer',
      prepare: async (seedDir) => {
        await writeFile(join(seedDir, 'verify.sql'), `SELECT 'trgm' AS id, 'pg_trgm works' AS title, similarity('abc', 'abc') = 1 AS ok;\n`)
        await editManifest(seedDir, () => {})
      },
      definition: seedOptions => localDir('./testdata', {
        ...seedOptions,
        after: async () => {
          order.push('after')
        },
      }),
    })
    try {
      const result = await target.service.run({ confirm: true })
      expect(result.verify).toEqual({ total: 1, failed: [] })
      expect(order).toEqual(['after'])
    }
    finally {
      await target.close()
    }
  })
})
