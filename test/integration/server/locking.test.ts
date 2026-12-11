import type { SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Database } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { cstr, FrontendMessageType, message, simpleQuery, sync, TARGET_STATEMENT, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer, TEST_BORROW_AFTER_MS, waitForStatus } from '../../helpers/server.ts'
import { bindAndExecute, parse, track, WireClient } from '../../helpers/wire.ts'
import { USERS_TABLE_SQL, useTestServer, waitForLockHeldLonger, waitForWaiting } from './context.ts'

/** Parse + Describe of the statement + Flush, no Sync: how postgres.js asks for parameter types. */
function describeOnly(name: string, sql: string) {
  return Buffer.concat([
    parse(name, sql),
    message(FrontendMessageType.Describe, Buffer.from(TARGET_STATEMENT), cstr(name)),
    message(FrontendMessageType.Flush),
  ])
}

/** Counts the Syncs PGlite receives, also those the server sends itself. */
function countSyncs() {
  const syncByte = FrontendMessageType.Sync.charCodeAt(0)
  const exec = vi.spyOn(Database.prototype, 'exec')
  return {
    count: () => exec.mock.calls.filter(([raw]) => raw[0] === syncByte).length,
    restore: () => exec.mockRestore(),
  }
}

describe('server: lock and disconnect cleanup', () => {
  const { server, connect } = useTestServer()

  it('makes other connections wait for an open transaction', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    await waitForWaiting(server(), 1)
    expect(state.settled).toBe(false)

    await a.query('COMMIT')
    expect((await count).rows).toEqual([
      ['1'],
    ])
  })

  it('rolls back when a connection drops inside a transaction', async () => {
    const a = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('lost')`)
    a.close()

    const b = await connect()
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })

  it('removes a disconnected first-time waiter while the owner still holds the transaction', async () => {
    const owner = await connect()
    const waiter = await connect()
    await owner.query('BEGIN')
    await waiter.writeFlushed(simpleQuery('INSERT INTO users (name) VALUES (\'disconnected\')'))
    await waitForWaiting(server(), 1)
    waiter.close()

    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBe(`#${owner.processId}`)
      expect(status.lock.waiting).toBe(0)
      expect(status.connections.some(connection => connection.id === waiter.processId)).toBe(false)
    }, 1000)
    expect((await owner.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
    await owner.query('COMMIT')
  })

  it('resets session settings of a closed connection', async () => {
    const a = await connect()
    // Outside a transaction, like `pg_dump` does: would stick to the shared PGlite session.
    await a.query(`SET search_path TO ''`)
    expect((await a.query('SELECT count(*) FROM users')).errors).toHaveLength(1)
    a.close()

    const b = await connect()
    expect((await b.query('SHOW search_path')).rows[0]?.[0]).toContain('public')
    expect((await b.query('SELECT count(*) FROM users')).errors).toEqual([])
  })

  it('releases the database when a connection drops in the middle of a batch or message', async () => {
    const unfinishedBatch = await connect()
    // No Sync: the batch stays open and keeps the lock.
    await unfinishedBatch.writeFlushed(parse('s0', 'SELECT 1'))
    const halfMessage = await connect()
    await halfMessage.writeFlushed(simpleQuery('SELECT 1').subarray(0, 8))
    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBe(`#${unfinishedBatch.processId}`)
    })
    unfinishedBatch.close()
    halfMessage.close()

    const b = await connect()
    expect((await b.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('releases the database while a client waits on a metadata-only batch without Sync', async () => {
    const a = await connect()
    await a.writeFlushed(describeOnly('', 'SELECT 41 + 1 AS answer'))
    await vi.waitFor(() => expect(a.received).toContain('T'))
    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBeNull()
    })

    const b = await connect()
    expect((await b.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])

    const result = await a.send(Buffer.concat([
      bindAndExecute(''),
      sync(),
    ]))
    expect(result.errors).toEqual([])
    expect(result.rows).toEqual([
      ['42'],
    ])
    expect(result.status).toBe(TransactionStatus.Idle)
  })

  it('releases the database after a refused Parse in a metadata-only batch whose Sync has not arrived', async () => {
    const a = await connect()
    await a.writeFlushed(Buffer.concat([
      parse('fine', 'SELECT 1'),
      parse('refused', `COPY users TO PROGRAM 'cat'`),
      message(FrontendMessageType.Flush),
    ]))
    await vi.waitFor(() => expect(a.errorCodes).toEqual(['0A000']))
    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBeNull()
    })

    const b = await connect()
    expect((await b.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    const result = await a.send(sync())
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await a.send(Buffer.concat([
      bindAndExecute('fine'),
      sync(),
    ]))).rows).toEqual([
      ['1'],
    ])
  })

  it('answers the Sync of a metadata-only batch after the database was released', async () => {
    const a = await connect()
    await a.writeFlushed(describeOnly('meta', 'SELECT 1'))
    await vi.waitFor(() => expect(a.received).toContain('T'))
    const b = await connect()
    await b.query('BEGIN')

    // B holds the lock: the Sync must not wait for it.
    const result = await a.send(sync())
    expect(result.errors).toEqual([])
    expect(result.status).toBe(TransactionStatus.Idle)
    await b.query('COMMIT')
    expect((await a.send(Buffer.concat([
      bindAndExecute('meta'),
      sync(),
    ]))).rows).toEqual([
      ['1'],
    ])
  })

  it('releases the database after a failed Parse whose Sync has not arrived', async () => {
    const a = await connect()
    await a.writeFlushed(describeOnly('broken', 'SELECT * FROM missing_table'))
    await vi.waitFor(() => expect(a.errors).toHaveLength(1))

    const b = await connect()
    expect((await b.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])

    const result = await a.send(sync())
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await a.query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })

  it('answers an engine error of the internal Sync like any engine error and keeps the database', async () => {
    const a = await connect()
    const syncByte = FrontendMessageType.Sync.charCodeAt(0)
    const original = Database.prototype.exec
    let failed = false
    const exec = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, raw: Uint8Array) {
      if (!failed && raw[0] === syncByte) {
        failed = true
        return Promise.reject(new SidegresError('DISK_FULL', 'could not write: disk full', {
          details: { sqlState: '53100' },
        }))
      }
      return original.call(this, raw)
    })
    try {
      await a.writeFlushed(describeOnly('', 'SELECT 1'))
      await vi.waitFor(() => expect(a.errorCodes).toEqual(['53100']))
      expect(a.errors).toEqual(['pglite: could not write: disk full'])
      expect((await server().status()).lock.owner).toBe(`#${a.processId}`)
    }
    finally {
      exec.mockRestore()
    }
    const result = await a.send(sync())
    expect(result.status).toBe(TransactionStatus.Idle)
    expect(a.fatalCodes).toEqual([])
    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBeNull()
    })
  })

  it('keeps the database when the batch already bound a portal', async () => {
    const a = await connect()
    await a.writeFlushed(Buffer.concat([
      parse('bound', 'SELECT 1'),
      message(FrontendMessageType.Bind, cstr(''), cstr('bound'), Buffer.alloc(6)),
      message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr('bound')),
      message(FrontendMessageType.Flush),
    ]))
    await vi.waitFor(() => expect(a.received).toContain('3'))
    await waitForLockHeldLonger(server(), 200)
    expect((await server().status()).lock.owner).toBe(`#${a.processId}`)

    const result = await a.send(sync())
    expect(result.errors).toEqual([])
    expect(result.status).toBe(TransactionStatus.Idle)
    await waitForStatus(server(), (status) => {
      expect(status.lock.owner).toBeNull()
    })
  })

  it('runs a metadata-only start of a batch that arrives in one piece with the rest, without an extra Sync', async () => {
    const a = await connect()
    const syncs = countSyncs()
    try {
      const result = await a.send(Buffer.concat([
        describeOnly('', 'SELECT 6 * 7 AS answer'),
        bindAndExecute(''),
        sync(),
      ]))
      expect(result.errors).toEqual([])
      expect(result.rows).toEqual([
        ['42'],
      ])
      expect(result.status).toBe(TransactionStatus.Idle)
      expect(syncs.count()).toBe(1)
    }
    finally {
      syncs.restore()
    }
  })

  it('rolls back an extended BEGIN that ran before the client sent Sync', async () => {
    const unfinished = await connect()
    await unfinished.writeFlushed(Buffer.concat([
      parse('begin_batch', 'BEGIN'),
      bindAndExecute('begin_batch'),
      message(FrontendMessageType.Flush),
    ]))
    await vi.waitFor(() => expect(unfinished.commandTags).toContain('BEGIN'))
    unfinished.close()
    await waitForStatus(server(), (status) => {
      expect(status.connections.some(connection => connection.id === unfinished.processId)).toBe(false)
    })

    const writer = await connect()
    const result = await writer.query('INSERT INTO users (name) VALUES (\'committed\')')
    expect(result.status).toBe(TransactionStatus.Idle)
    const reader = await connect()
    expect((await reader.query('SELECT name FROM users')).rows).toEqual([
      ['committed'],
    ])
  })

  it.each([
    ['ROLE', 'session_role'],
    ['SESSION AUTHORIZATION', 'session_authorization'],
  ])('resets %s after a connection used it', async (setting, role) => {
    const switched = await connect()
    expect((await switched.query(`CREATE ROLE ${role}; SET ${setting} ${role}`)).errors).toEqual([])
    expect((await switched.query('SELECT current_user')).rows).toEqual([
      [role],
    ])
    switched.close()
    await waitForStatus(server(), (status) => {
      expect(status.connections.some(connection => connection.id === switched.processId)).toBe(false)
    })

    const next = await connect()
    const identity = await next.query('SELECT current_user, session_user')
    await next.query(`SET SESSION AUTHORIZATION postgres; DROP ROLE ${role}`)
    expect(identity.rows).toEqual([
      ['postgres', 'postgres'],
    ])
  })
})

describe('server: disconnect before Sync', () => {
  it.each([
    ['off', 0],
    ['on', TEST_BORROW_AFTER_MS],
  ])('rolls back an implicit transaction whose Execute ran (borrowing %s)', async (_borrowing, borrowAfterMs) => {
    const server = await startTestServer({
      prisma: { borrowAfterMs },
    })
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(USERS_TABLE_SQL)
      setup.close()
      const unfinished = await WireClient.connect(server.port)
      await unfinished.writeFlushed(Buffer.concat([
        parse('', `INSERT INTO users (name) VALUES ('uncommitted')`),
        bindAndExecute(''),
        message(FrontendMessageType.Flush),
      ]))
      await vi.waitFor(() => expect(unfinished.commandTags).toContain('INSERT 0 1'))
      unfinished.close()
      await waitForStatus(server, (status) => {
        expect(status.connections.some(connection => connection.id === unfinished.processId)).toBe(false)
      })

      const reader = await WireClient.connect(server.port)
      expect((await reader.query('SELECT count(*) FROM users')).rows).toEqual([
        ['0'],
      ])
      reader.close()
    }
    finally {
      await server.close()
    }
  })
})

describe('server: metadata-only batch without Sync', () => {
  it.each([
    ['off', 0],
    ['on', TEST_BORROW_AFTER_MS],
  ])('releases the database while the client waits (borrowing %s)', async (_borrowing, borrowAfterMs) => {
    const server = await startTestServer({
      prisma: { borrowAfterMs },
    })
    const clients: WireClient[] = []
    try {
      const a = await WireClient.connect(server.port)
      clients.push(a)
      await a.writeFlushed(describeOnly('typed', 'SELECT $1::int + 1 AS next'))
      await vi.waitFor(() => expect(a.received).toContain('T'))
      await waitForStatus(server, (status) => {
        expect(status.lock.owner).toBeNull()
      })

      const b = await WireClient.connect(server.port)
      clients.push(b)
      expect((await b.query('SELECT 1')).rows).toEqual([
        ['1'],
      ])
      const result = await a.send(Buffer.concat([
        message(FrontendMessageType.Bind, cstr(''), cstr('typed'), Buffer.from([0, 0, 0, 1, 0, 0, 0, 1]), Buffer.from('1'), Buffer.from([0, 0])),
        message(FrontendMessageType.Execute, cstr(''), Buffer.alloc(4)),
        sync(),
      ]))
      expect(result.errors).toEqual([])
      expect(result.rows).toEqual([
        ['2'],
      ])
      expect(result.status).toBe(TransactionStatus.Idle)
    }
    finally {
      for (const client of clients)
        client.close()
      await server.close()
    }
  })
})

describe('server: lock timeout', () => {
  it('rolls back and closes a connection that holds the lock too long while another waits', async () => {
    const server = await startTestServer({
      lockTimeoutMs: 300,
      prisma: { borrowAfterMs: 0 },
    })
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(USERS_TABLE_SQL)
      setup.close()
      const a = await WireClient.connect(server.port)
      const b = await WireClient.connect(server.port)
      await a.query('BEGIN')
      await a.query(`INSERT INTO users (name) VALUES ('held')`)
      const fatal = new Promise<string[]>((resolve) => {
        a.socket.once('close', () => resolve(a.errors))
      })
      const count = await b.query('SELECT count(*) FROM users')
      expect(count.rows).toEqual([
        ['0'],
      ])
      expect(await fatal).toEqual([
        expect.stringContaining('lock timeout'),
      ])
      expect(a.fatalCodes).toEqual(['57P01'])
      b.close()
    }
    finally {
      await server.close()
    }
  })
})

describe('server: lock_timeout and statement_timeout while waiting for the database', () => {
  let server: SidegresServer | null = null
  const clients: WireClient[] = []

  beforeAll(async () => {
    server = await startTestServer({
      prisma: { borrowAfterMs: 0 },
    })
    const setup = await WireClient.connect(server.port)
    await setup.query(USERS_TABLE_SQL)
    setup.close()
  })

  afterEach(() => {
    clients.splice(0).forEach(client => client.close())
  })

  afterAll(async () => {
    await server?.close()
  })

  async function connect() {
    if (server === null)
      throw new Error('server not started')
    const client = await WireClient.connect(server.port)
    clients.push(client)
    return client
  }

  /** `a` holds the database in an open transaction; `b` ran `settings` before. */
  async function blocked(settings: string) {
    const a = await connect()
    const b = await connect()
    await b.query(settings)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('held')`)
    return { a, b }
  }

  it.each([
    [
      'lock_timeout',
      `SET lock_timeout = '500ms'`,
      500,
      '55P03',
      'canceling statement due to lock timeout',
    ],
    [
      'statement_timeout',
      `SET statement_timeout = '500ms'`,
      500,
      '57014',
      'canceling statement due to statement timeout',
    ],
    [
      'the shorter statement_timeout',
      `SET lock_timeout = '5s'; SET statement_timeout = 400`,
      400,
      '57014',
      'canceling statement due to statement timeout',
    ],
    [
      'the shorter lock_timeout',
      `SET lock_timeout = '0.4s'; SET statement_timeout = '1min'`,
      400,
      '55P03',
      'canceling statement due to lock timeout',
    ],
  ])('ends the wait after %s and keeps the connection usable', async (_name, settings, ms, code, text) => {
    const { a, b } = await blocked(settings)
    const start = performance.now()
    const result = await b.query(`UPDATE users SET name = 'b'`)
    const waited = performance.now() - start
    expect(result.errors).toEqual([text])
    expect(result.status).toBe(TransactionStatus.Idle)
    expect(b.errorCodes).toEqual([code])
    expect(waited).toBeGreaterThan(ms - 50)
    expect(waited).toBeLessThan(ms + 1500)

    const extended = await b.send(Buffer.concat([
      parse('', 'SELECT 1'),
      bindAndExecute(''),
      sync(),
    ]))
    expect(extended.errors).toEqual([text])
    expect(extended.status).toBe(TransactionStatus.Idle)

    await a.query('COMMIT')
    expect((await b.query(`UPDATE users SET name = 'b' RETURNING name`)).rows).toEqual([
      ['b'],
    ])
    await b.query('TRUNCATE users')
  })

  it.each([
    ['0', `SET lock_timeout = 0; SET statement_timeout = 0`],
    ['unset', `SET lock_timeout = '500ms'; RESET lock_timeout`],
  ])('waits for the transaction when the timeouts are %s', async (_name, settings) => {
    const { a, b } = await blocked(settings)
    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    if (server === null)
      throw new Error('server not started')
    await waitForWaiting(server, 1)
    await waitForLockHeldLonger(server, 800)
    expect(state.settled).toBe(false)
    await a.query('ROLLBACK')
    expect((await count).rows).toEqual([
      ['0'],
    ])
  })
})

describe('server: lock_timeout with borrowing', () => {
  const { server, connect } = useTestServer()

  it('ends the wait before the borrow threshold when shorter', async () => {
    const a = await connect()
    const b = await connect()
    await b.query(`SET lock_timeout = '200ms'`)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    const start = performance.now()
    const result = await b.query('SELECT count(*) FROM users')
    expect(performance.now() - start).toBeLessThan(TEST_BORROW_AFTER_MS)
    expect(result.errors).toEqual(['canceling statement due to lock timeout'])
    expect(b.errorCodes).toEqual(['55P03'])
    await a.query('ROLLBACK')
  })

  it('borrows as usual when the lock_timeout is longer than the threshold', async () => {
    const a = await connect()
    const b = await connect()
    await b.query(`SET lock_timeout = '5s'`)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    expect(await b.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    await waitForWaiting(server(), 0)
    await a.query('ROLLBACK')
  })
})
