import { describe, expect, it } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { DEFAULT_SHADOW_DATABASE, ShadowDatabases } from '../../../src/prisma/index.ts'

describe('shadow database instances', () => {
  it('creates a fresh in-memory database per call with the same extensions', async () => {
    const shadows = new ShadowDatabases({
      options: {
        shadowDatabase: DEFAULT_SHADOW_DATABASE,
        extensions: ['pg_trgm'],
        synchronousCommit: false,
        borrowAfterMs: 1000,
      },
      logger: silentLogger,
    })
    const first = await shadows.create()
    const second = await shadows.create()
    try {
      await first.query('CREATE EXTENSION pg_trgm; CREATE TABLE only_here (id int)')
      const response = await second.query('SELECT * FROM only_here')
      expect(response.toString('latin1')).toContain('only_here')
      expect(response.toString('latin1', 0, 1)).toBe('E')
      expect(first.sessionResetSql).toContain('synchronous_commit TO off')
    }
    finally {
      await first.close()
      await second.close()
    }
  })
})
