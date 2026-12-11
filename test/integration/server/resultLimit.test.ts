import type { Logger } from '../../../src/logger.ts'
import type { WireServer } from '../../../src/server/index.ts'
import { Buffer } from 'node:buffer'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { DEFAULT_MAX_CONNECTIONS } from '../../../src/defaults.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { createWireServer } from '../../../src/server/index.ts'
import { bindAndExecute, parse, WireClient } from '../../helpers/wire.ts'

const LIMIT = 64 * 1024
const TOO_LARGE = `SELECT repeat('x', 1000) FROM generate_series(1, 200)`

describe('server: answer size limit', () => {
  let database: Database
  let wire: WireServer
  const warnings: string[] = []
  const clients: pg.Client[] = []
  const logger: Logger = {
    ...silentLogger,
    warn: (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    },
  }

  async function connect() {
    const client = new pg.Client({
      host: '127.0.0.1',
      port: wire.port,
      user: 'postgres',
      database: 'postgres',
    })
    client.on('error', () => {})
    await client.connect()
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    const instance = await createPGlite({ dataDir: 'memory://', extensions: [], synchronousCommit: false })
    database = new Database(instance, {
      options: { borrowAfterMs: 0, backgroundTasks: false, maxResultBytes: LIMIT },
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
      logger,
    })
  })

  afterAll(async () => {
    await Promise.all(clients.map(client => client.end().catch(() => {})))
    await wire.close()
    await database.close()
  })

  it('redacts the literals after a line comment in the warning', async () => {
    const client = await connect()
    await expect(client.query(`-- note\nSELECT repeat('secret', 4096) FROM generate_series(1, 64)`)).rejects.toMatchObject({ code: '54000' })
    expect(warnings.some(line => line.includes('result too large') && line.includes('-- note SELECT repeat'))).toBe(true)
    expect(warnings.some(line => line.includes('secret'))).toBe(false)
  })

  it('answers a too large simple query with 54000 and a warning, then keeps serving the connection', async () => {
    const client = await connect()
    await expect(client.query(TOO_LARGE)).rejects.toMatchObject({
      code: '54000',
      message: expect.stringMatching(/^result too large: \d+ KB exceeds the 64 KB limit for one answer/),
    })
    expect(warnings.some(line => line.includes('result too large') && line.includes(`repeat('…', ?) FROM generate_series(?, ?)`))).toBe(true)
    expect(warnings.some(line => line.includes(`'x'`))).toBe(false)
    const small = await client.query('SELECT 1 AS one')
    expect(small.rows).toEqual([
      { one: 1 },
    ])
  })

  it('fails an open transaction like any error; a rollback undoes the statement', async () => {
    const client = await connect()
    await client.query('CREATE TABLE IF NOT EXISTS big (v text)')
    await client.query('BEGIN')
    await expect(client.query(`INSERT INTO big SELECT repeat('x', 1000) FROM generate_series(1, 200) RETURNING v`)).rejects.toMatchObject({ code: '54000' })
    await expect(client.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' })
    await client.query('ROLLBACK')
    const count = await client.query('SELECT count(*)::int AS n FROM big')
    expect(count.rows).toEqual([
      { n: 0 },
    ])
  })

  it('skips the rest of a pipelined batch after a too large Execute, up to Sync', async () => {
    const setup = await connect()
    await setup.query('CREATE TABLE IF NOT EXISTS pipelined (v int)')
    const client = await WireClient.connect(wire.port)
    try {
      const result = await client.send(Buffer.concat([
        parse('', TOO_LARGE),
        bindAndExecute(''),
        parse('', 'INSERT INTO pipelined VALUES (1)'),
        bindAndExecute(''),
        sync(),
      ]))
      expect(result.errors).toEqual([
        expect.stringContaining('result too large'),
      ])
      expect(client.errorCodes).toEqual(['54000'])
      expect(result.status).toBe(TransactionStatus.Idle)
      expect((await setup.query('SELECT count(*)::int AS n FROM pipelined')).rows).toEqual([
        { n: 0 },
      ])
      expect((await client.query('SELECT 1')).rows).toEqual([
        ['1'],
      ])
    }
    finally {
      client.close()
    }
  })

  it('rolls back the earlier statements of a batch whose Execute was too large', async () => {
    const setup = await connect()
    await setup.query('CREATE TABLE IF NOT EXISTS batched (v int)')
    const client = await WireClient.connect(wire.port)
    try {
      const result = await client.send(Buffer.concat([
        parse('', 'INSERT INTO batched VALUES (1)'),
        bindAndExecute(''),
        parse('', TOO_LARGE),
        bindAndExecute(''),
        sync(),
      ]))
      expect(client.errorCodes).toEqual(['54000'])
      expect(result.status).toBe(TransactionStatus.Idle)
      expect((await setup.query('SELECT count(*)::int AS n FROM batched')).rows).toEqual([
        { n: 0 },
      ])
    }
    finally {
      client.close()
    }
  })

  it('answers a too large extended-protocol result with 54000', async () => {
    const client = await connect()
    await expect(client.query({
      text: 'SELECT repeat($1, 1000) FROM generate_series(1, 200)',
      values: ['y'],
    })).rejects.toMatchObject({ code: '54000' })
    const small = await client.query({
      text: 'SELECT $1::int AS n',
      values: [7],
    })
    expect(small.rows).toEqual([
      { n: 7 },
    ])
  })
})
