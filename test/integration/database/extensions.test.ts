import { describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'

describe('extensions in PGlite', () => {
  it('makes only the selected extensions available', async () => {
    const withTrgm = await createPGlite({
      extensions: ['pg_trgm'],
    })
    const without = await createPGlite()
    try {
      await withTrgm.pglite.exec('CREATE EXTENSION pg_trgm')
      const { rows } = await withTrgm.pglite.query<{ similarity: number }>(`SELECT similarity('abc', 'abd') AS similarity`)
      expect(rows[0]?.similarity).toBeGreaterThan(0)
      await expect(without.pglite.exec('CREATE EXTENSION pg_trgm')).rejects.toThrow()
    }
    finally {
      await withTrgm.pglite.close()
      await without.pglite.close()
    }
  })
})
