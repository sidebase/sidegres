import type { RuntimeConfig } from 'nuxt/schema'
import { randomUUID } from 'node:crypto'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { PrismaClient } from '../../generated/client.ts'

declare global {
  // eslint-disable-next-line vars-on-top
  var sidegresFixtureDatabase: ReturnType<typeof createDatabase> | undefined
}

function createDatabase(config: RuntimeConfig) {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: Number(config.poolSize),
    connectionTimeoutMillis: 5_000,
  })
  pool.on('error', () => {})
  const client = new PrismaClient({
    adapter: new PrismaPg(pool, { schema: config.databaseSchema }),
  })
  return {
    client,
    pool,
    id: randomUUID(),
    async close() {
      await client.$disconnect()
      await pool.end()
    },
  }
}

export function database() {
  return globalThis.sidegresFixtureDatabase ??= createDatabase(useRuntimeConfig())
}

export async function closeDatabase() {
  const instance = globalThis.sidegresFixtureDatabase
  globalThis.sidegresFixtureDatabase = undefined
  await instance?.close()
}
