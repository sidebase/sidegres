import type { WireServer } from '../../../src/server/index.ts'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { simpleQuery, TransactionStatus } from '../../../src/protocol/index.ts'
import { createWireServer, FrameBudget } from '../../../src/server/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { track, WireClient } from '../../helpers/wire.ts'
import { USERS_TABLE_SQL } from './context.ts'

describe('server: idle_in_transaction_session_timeout and idle_session_timeout', () => {
  const clock = new FakeClock()
  const budget = new FrameBudget(1024 ** 2)
  const clients: WireClient[] = []
  let database: Database
  let wire: WireServer

  async function connect() {
    const client = await WireClient.connect(wire.port)
    clients.push(client)
    return client
  }

  function closed(client: WireClient) {
    return new Promise<void>((resolve) => {
      if (client.socket.destroyed)
        resolve()
      client.socket.once('close', () => resolve())
    })
  }

  /** The connection got its answer and is idle: its timer runs. */
  async function waitForIdleTimers(count: number) {
    await vi.waitFor(() => expect(clock.pending).toBe(count))
  }

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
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
        serverParams: {},
        maxConnections: 20,
      },
      logger: silentLogger,
      clock,
      frameBudget: budget,
    })
    const setup = await connect()
    await setup.query(USERS_TABLE_SQL)
  })

  afterEach(async () => {
    clients.splice(0).forEach(client => client.close())
    await vi.waitFor(() => expect(wire.registry.size).toBe(0))
    clock.advance(60_000)
    const cleanup = await WireClient.connect(wire.port)
    await cleanup.query('TRUNCATE users')
    cleanup.close()
    await vi.waitFor(() => expect(wire.registry.size).toBe(0))
  })

  afterAll(async () => {
    await wire.close()
    await database.close()
  })

  it('keeps SET, SHOW and RESET per connection and away from PGlite', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`SET idle_session_timeout = '90s'`)).errors).toEqual([])
    expect((await a.query(`SET SESSION idle_in_transaction_session_timeout TO 1500`)).errors).toEqual([])
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['90s'],
    ])
    expect((await a.query('SHOW idle_in_transaction_session_timeout')).rows).toEqual([
      ['1500ms'],
    ])
    expect((await b.query('SHOW idle_session_timeout')).rows).toEqual([
      ['0'],
    ])
    expect((await a.query(`SELECT current_setting('idle_session_timeout')`)).rows).toEqual([
      ['0'],
    ])

    expect((await a.query('RESET idle_session_timeout')).errors).toEqual([])
    expect((await a.query('SET idle_in_transaction_session_timeout = DEFAULT')).errors).toEqual([])
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['0'],
    ])
    expect((await a.query('SHOW idle_in_transaction_session_timeout')).rows).toEqual([
      ['0'],
    ])

    expect((await a.query(`SET idle_session_timeout = 'soon'`)).errors).toEqual([
      'invalid value for parameter "idle_session_timeout": "soon"',
    ])
    expect(a.errorCodes).toEqual(['22023'])

    await a.query('BEGIN')
    await a.query('SELECT 1/0')
    const failed = await a.query(`SET idle_session_timeout = '1s'`)
    expect(failed.errors).toEqual([
      'current transaction is aborted, commands ignored until end of transaction block',
    ])
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    await a.query('ROLLBACK')

    await a.query(`SET idle_session_timeout = '1s'`)
    expect((await a.query('RESET ALL')).errors).toEqual([])
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['0'],
    ])
    expect(clock.pending).toBe(0)
  })

  it('ends a forgotten transaction with 25P03, rolls it back and lets a waiting connection go on', async () => {
    const a = await connect()
    const b = await connect()
    await a.query(`SET idle_in_transaction_session_timeout = '500ms'`)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('forgotten')`)
    await waitForIdleTimers(1)

    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    await vi.waitFor(() => expect(database.lock.status().waiting).toBe(1))
    clock.advance(499)
    expect(state.settled).toBe(false)
    const aClosed = closed(a)
    clock.advance(1)
    await aClosed
    expect(a.fatalCodes).toEqual(['25P03'])
    expect(a.errors).toEqual(['terminating connection due to idle-in-transaction timeout'])
    expect((await count).rows).toEqual([
      ['0'],
    ])
  })

  it('ends an idle session with 57P05', async () => {
    const a = await connect()
    await a.query(`SET idle_session_timeout = '1s'`)
    await waitForIdleTimers(1)
    const aClosed = closed(a)
    clock.advance(1000)
    await aClosed
    expect(a.fatalCodes).toEqual(['57P05'])
    expect(a.errors).toEqual(['terminating connection due to idle-session timeout'])
  })

  it('restarts the timer on each message and times only the state the connection is in', async () => {
    const a = await connect()
    await a.query(`SET idle_session_timeout = '1s'`)
    await waitForIdleTimers(1)
    clock.advance(600)
    await a.query('SELECT 1')
    await waitForIdleTimers(1)
    clock.advance(600)
    expect(clock.pending).toBe(1)

    // Inside a transaction only the idle-in-transaction timeout counts: it is off here.
    await a.query('BEGIN')
    await waitForIdleTimers(0)
    clock.advance(5000)
    expect(a.socket.destroyed).toBe(false)
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
    await waitForIdleTimers(1)

    await a.query('RESET idle_session_timeout')
    await waitForIdleTimers(0)
    await a.query(`SET idle_in_transaction_session_timeout = '1s'`)
    expect(clock.pending).toBe(0)
    await a.query('BEGIN')
    await waitForIdleTimers(1)
    await a.query('ROLLBACK')
    await waitForIdleTimers(0)
  })

  it('stops the idle timer while a message arrives', async () => {
    const a = await connect()
    await a.query(`SET idle_session_timeout = '1s'`)
    await waitForIdleTimers(1)
    const query = simpleQuery('SELECT 1')
    await a.writeFlushed(query.subarray(0, 8))
    await vi.waitFor(() => expect(budget.usedBytes).toBe(8))
    // Only the partial-frame timer is left.
    clock.advance(5000)
    expect(clock.pending).toBe(1)
    const result = a.nextResult()
    await a.writeFlushed(query.subarray(8))
    expect((await result).rows).toEqual([
      ['1'],
    ])
    await waitForIdleTimers(1)
  })

  it('turns a timeout off when a query of several statements sets it to 0', async () => {
    const a = await connect()
    await a.query(`SET idle_session_timeout = '1s'`)
    await a.query(`SET idle_in_transaction_session_timeout = '1s'`)
    expect((await a.query(`SET statement_timeout = 0; SET idle_session_timeout = 0; SET idle_in_transaction_session_timeout = DEFAULT; SELECT 1`)).errors).toEqual([])
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['0'],
    ])
    expect((await a.query('SHOW idle_in_transaction_session_timeout')).rows).toEqual([
      ['0'],
    ])
    await a.query('BEGIN')
    expect(clock.pending).toBe(0)
    await a.query('ROLLBACK')
    expect(clock.pending).toBe(0)
  })

  it.each([
    ['an earlier statement failed', 'SELECT 1/0; RESET ALL'],
    ['a later statement failed', 'RESET ALL; SELECT 1/0'],
    ['the transaction was rolled back', 'BEGIN; SET idle_session_timeout = 0; ROLLBACK'],
  ])('keeps a timeout when %s', async (_case, sql) => {
    const a = await connect()
    await a.query(`SET idle_session_timeout = '90s'`)
    await a.query(sql)
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['90s'],
    ])
  })

  it('fails the open transaction on an invalid idle timeout, as Postgres does', async () => {
    const a = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('kept?')`)
    const refused = await a.query(`SET idle_session_timeout = 'soon'`)
    expect(refused.errors).toEqual([
      'invalid value for parameter "idle_session_timeout": "soon"',
    ])
    expect(refused.status).toBe(TransactionStatus.FailedTransaction)
    await a.query('COMMIT')
    expect((await a.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })
})
