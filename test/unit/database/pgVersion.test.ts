import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'

it('pG_MAJOR matches the server version of the pinned PGlite', async () => {
  const pglite = new PGlite()
  try {
    const { rows } = await pglite.query<{ server_version: string }>('SHOW server_version')
    expect(rows[0]?.server_version.split('.')[0]).toBe(PG_MAJOR)
  }
  finally {
    await pglite.close()
  }
})
