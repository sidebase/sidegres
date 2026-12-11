import type { PGliteInstance } from '../../../src/database/index.ts'
import type { WireServer } from '../../../src/server/index.ts'
import { Buffer } from 'node:buffer'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { DEFAULT_MAX_CONNECTIONS } from '../../../src/defaults.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { createWireServer } from '../../../src/server/index.ts'
import { parse, WireClient } from '../../helpers/wire.ts'

const FAIL_MARKER = 'pglite_should_throw'
const OOM_MARKER = 'pglite_runs_out_of_memory'

/** A database whose PGlite call throws for every message containing the marker. */
class ThrowingDatabase extends Database {
  override async exec(message: Uint8Array): Promise<Buffer> {
    if (Buffer.from(message).includes(FAIL_MARKER)) {
      throw new Error('simulated PGlite failure')
    }
    if (Buffer.from(message).includes(OOM_MARKER)) {
      throw new RangeError('Array buffer allocation failed')
    }
    return super.exec(message)
  }
}

describe('server: PGlite exceptions', () => {
  let instance: PGliteInstance
  let database: Database
  let wire: WireServer
  const clients: WireClient[] = []

  async function connect() {
    const client = await WireClient.connect(wire.port)
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    instance = await createPGlite({ dataDir: 'memory://', extensions: [], synchronousCommit: false })
    database = new ThrowingDatabase(instance, {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    wire = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger: silentLogger }),
      shadow: new ShadowDatabases({
        options: {
          shadowDatabase: false,
          extensions: [],
          synchronousCommit: false,
          borrowAfterMs: 0,
        },
        logger: silentLogger,
      }),
      options: {
        port: 0,
        hosts: ['127.0.0.1'],
        mainDatabaseAliases: new Set(),
        serverParams: { server_version: '18.0' },
        maxConnections: DEFAULT_MAX_CONNECTIONS,
      },
      logger: silentLogger,
    })
  })

  afterAll(async () => {
    clients.forEach(client => client.close())
    await wire.close()
    await database.close()
  })

  it('answers a failing simple query with XX000 "pglite: ..." and ReadyForQuery, then keeps serving', async () => {
    const a = await connect()
    const b = await connect()
    const failed = await a.query(`SELECT '${FAIL_MARKER}'`)
    expect(failed).toEqual({
      rows: [],
      errors: ['pglite: simulated PGlite failure'],
      status: TransactionStatus.Idle,
    })
    expect(a.errorCodes).toEqual(['XX000'])
    expect((await a.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect((await b.query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
    expect(wire.registry.list()).toHaveLength(2)
  })

  it('reports the failure of a message inside an extended batch once and answers the Sync', async () => {
    const client = await connect()
    const failed = await client.send(Buffer.concat([
      parse('s1', `SELECT '${FAIL_MARKER}'`),
      sync(),
    ]))
    expect(failed.errors).toEqual(['pglite: simulated PGlite failure'])
    expect(failed.status).toBe(TransactionStatus.Idle)
    expect((await client.query('SELECT 3')).rows).toEqual([
      ['3'],
    ])
  })

  it('keeps the open transaction status after a failure inside a transaction', async () => {
    const client = await connect()
    await client.query('BEGIN')
    expect((await client.query(`SELECT '${FAIL_MARKER}'`)).status).toBe(TransactionStatus.InTransaction)
    expect((await client.query('ROLLBACK')).status).toBe(TransactionStatus.Idle)
  })

  it('answers an allocation failure while building an answer with XX000 and frees the lock', async () => {
    const client = await connect()
    const failed = await client.query(`SELECT '${OOM_MARKER}'`)
    expect(failed.errors).toEqual(['pglite: Array buffer allocation failed'])
    expect(failed.status).toBe(TransactionStatus.Idle)
    expect(database.lock.status().owner).toBeNull()
    expect((await (await connect()).query('SELECT 4')).rows).toEqual([
      ['4'],
    ])
  })
})
