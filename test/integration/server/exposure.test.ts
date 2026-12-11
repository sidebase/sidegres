import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { DEFAULT_MAX_CONNECTIONS } from '../../../src/defaults.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { createWireServer } from '../../../src/server/index.ts'

describe('server: hosts reachable from other machines', () => {
  let database: Database

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
  })

  afterAll(async () => {
    await database?.close()
  })

  async function warningsFor(hosts: string[]) {
    const logger = {
      ...silentLogger,
      warn: vi.fn(),
    }
    const wire = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger }),
      shadow: new ShadowDatabases({
        options: {
          shadowDatabase: false,
          extensions: [],
          synchronousCommit: false,
          borrowAfterMs: 0,
        },
        logger,
      }),
      options: {
        port: 0,
        hosts,
        mainDatabaseAliases: new Set(),
        serverParams: {},
        maxConnections: DEFAULT_MAX_CONNECTIONS,
      },
      logger,
    })
    await wire.close()
    return logger.warn.mock.calls.map(call => String(call[0]))
  }

  it('warns once that a non-loopback host has no authentication', async () => {
    expect(await warningsFor(['0.0.0.0'])).toEqual([
      'Listening on 0.0.0.0 without authentication; anyone who can reach it has full access',
    ])
  })

  it('does not warn for loopback hosts', async () => {
    expect(await warningsFor(['127.0.0.1'])).toEqual([])
  })
})
