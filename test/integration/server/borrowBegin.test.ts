import type { Logger, SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { cstr, FrontendMessageType, message, simpleQuery, sync, TARGET_STATEMENT, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer, TEST_BORROW_AFTER_MS, waitForStatus } from '../../helpers/server.ts'
import { bindAndExecute, parse, track, WireClient } from '../../helpers/wire.ts'
import { USERS_TABLE_SQL, useTestServer, waitForLockHeldLonger, waitForWaiting } from './context.ts'

const NOT_BORROWED_MS = TEST_BORROW_AFTER_MS + 400

/** Waits until the server is handling `sql` from `client`: it reached the lock, its message is in flight. */
function waitForStatement(server: SidegresServer, client: WireClient, sql: string) {
  return waitForStatus(server, (status) => {
    const connection = status.connections.find(candidate => candidate.id === client.processId)
    if (connection?.lastSql !== sql)
      throw new Error(`connection #${client.processId} is at ${connection?.lastSql}`)
  })
}

function statementMessage(type: string, name: string) {
  return message(type, Buffer.from(TARGET_STATEMENT), cstr(name))
}

/** One query the way the Prisma 6 engine sends it with `pgbouncer=true`: each line is its own round trip. */
async function engineQuery(client: WireClient, sql: string) {
  const begin = await client.query('BEGIN')
  const deallocate = await client.query('DEALLOCATE ALL')
  const prepared = await client.send(Buffer.concat([
    parse('s0', sql),
    statementMessage(FrontendMessageType.Describe, 's0'),
    sync(),
  ]))
  const result = await client.send(Buffer.concat([
    bindAndExecute('s0'),
    sync(),
  ]))
  const closed = await client.send(Buffer.concat([
    statementMessage(FrontendMessageType.Close, 's0'),
    sync(),
  ]))
  const commit = await client.query('COMMIT')
  return {
    statuses: [
      begin,
      deallocate,
      prepared,
      result,
      closed,
      commit,
    ].map(step => step.status),
    rows: result.rows,
    errors: [
      begin,
      deallocate,
      prepared,
      result,
      closed,
      commit,
    ].flatMap(step => step.errors),
  }
}

describe('server: connection that opens its own transaction while another one is idle in a transaction', () => {
  const { server, connect } = useTestServer()

  it('replays the Prisma 6 engine sequence inside the idle transaction, seeing its uncommitted row', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    const start = performance.now()
    const run = await engineQuery(b, 'SELECT count(*) FROM users')
    expect(performance.now() - start).toBeGreaterThan(TEST_BORROW_AFTER_MS - 50)
    expect(run).toEqual({
      statuses: [
        TransactionStatus.InTransaction,
        TransactionStatus.InTransaction,
        TransactionStatus.InTransaction,
        TransactionStatus.InTransaction,
        TransactionStatus.InTransaction,
        TransactionStatus.Idle,
      ],
      rows: [
        ['1'],
      ],
      errors: [],
    })
    expect(b.commandTags).toEqual([
      'BEGIN',
      'DEALLOCATE ALL',
      'SELECT 1',
      'COMMIT',
    ])

    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['1'],
    ])
  })

  it('keeps the borrower\'s writes in the owner\'s transaction after its COMMIT', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    expect((await b.query('COMMIT')).status).toBe(TransactionStatus.Idle)

    expect((await a.query('SELECT count(*) FROM users')).rows).toEqual([
      ['2'],
    ])
    await a.query('ROLLBACK')
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })

  it('undoes only the borrower\'s writes on its ROLLBACK', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b1')`)
    await b.query(`INSERT INTO users (name) VALUES ('b2')`)
    expect(await b.query('ROLLBACK')).toEqual({ rows: [], errors: [], status: TransactionStatus.Idle })
    expect(b.commandTags.at(-1)).toBe('ROLLBACK')

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('reports a failed transaction after an error until the borrower ends it, and leaves the owner usable', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)

    const failed = await b.query('SELECT broken')
    expect(failed.errors).toHaveLength(1)
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    const ignored = await b.query('SELECT 1')
    expect(ignored.errors).toHaveLength(1)
    expect(ignored.status).toBe(TransactionStatus.FailedTransaction)
    expect((await b.query('ROLLBACK')).status).toBe(TransactionStatus.Idle)

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('answers a statement PGlite fails silently inside a loan with 54001, and leaves the owner usable', { timeout: 30_000 }, async () => {
    // PGlite swallows the V8 stack overflow of this one and answers nothing.
    const deep = `SELECT ${Array.from({ length: 6000 }).fill('1').join('+')}`
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    // A single statement borrowed outside a transaction of its own.
    const single = await b.query(deep)
    expect(b.errorCodes).toEqual(['54001'])
    expect(single.status).toBe(TransactionStatus.Idle)

    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    const failed = await b.query(deep)
    expect(failed.errors).toHaveLength(1)
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    expect((await b.query('ROLLBACK')).status).toBe(TransactionStatus.Idle)

    expect(await a.query('SELECT name FROM users')).toEqual({
      rows: [
        ['a'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('answers COMMIT after an error with ROLLBACK, like Postgres', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    await b.query('SELECT broken')
    expect((await b.query('COMMIT')).status).toBe(TransactionStatus.Idle)
    expect(b.commandTags.at(-1)).toBe('ROLLBACK')
    expect((await a.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
    await a.query('COMMIT')
  })

  it('rolls back the borrower\'s writes when it disconnects mid-loan, and leaves the owner usable', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    const closed = new Promise<void>(resolve => b.socket.once('close', () => resolve()))
    b.close()
    await closed

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('lets the owner wait during the loan and proceed once the borrower commits', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)

    const ownerQuery = a.query('SELECT count(*) FROM users')
    const owner = track(ownerQuery)
    await waitForLockHeldLonger(server(), NOT_BORROWED_MS)
    expect(owner.settled).toBe(false)

    await b.query('COMMIT')
    expect(await ownerQuery).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    await a.query('COMMIT')
  })

  it('rolls back the owner\'s transaction when it disconnects with a message waiting for the loan', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)

    a.socket.write(simpleQuery('SELECT 1'))
    await waitForStatement(server(), a, 'SELECT 1')
    a.close()
    // Normally the server handles a's close before c's startup. If not, a's SELECT runs after the loan and a is cleaned
    // up as a plain owner: the test then passes without covering the fix, it cannot fail.
    const c = await connect()
    expect((await b.query('COMMIT')).status).toBe(TransactionStatus.Idle)

    expect(await c.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['0'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
  })

  it('keeps the owner\'s named prepared statement when the borrower sends DEALLOCATE ALL', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    expect((await a.send(Buffer.concat([
      parse('own', 'SELECT count(*) FROM users'),
      sync(),
    ]))).errors).toEqual([])

    await b.query('BEGIN')
    expect(await b.query('DEALLOCATE ALL')).toEqual({ rows: [], errors: [], status: TransactionStatus.InTransaction })
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    await b.query('COMMIT')

    expect(await a.send(Buffer.concat([
      bindAndExecute('own'),
      sync(),
    ]))).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    await a.query('COMMIT')
  })

  it('keeps the owner\'s SQL prepared statement when the borrower sends DEALLOCATE ALL', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query('PREPARE lender_plan AS SELECT 5')).errors).toEqual([])
    await a.query('BEGIN')
    await a.query('SELECT 1')

    await b.query('BEGIN')
    expect((await b.query('DEALLOCATE ALL')).errors).toEqual([])
    await b.query('COMMIT')

    expect((await a.query('EXECUTE lender_plan')).rows).toEqual([
      ['5'],
    ])
    await a.query('COMMIT')
    await a.query('DEALLOCATE lender_plan')
  })

  it('does not let a second waiter borrow while a loan is open', async () => {
    const a = await connect()
    const b = await connect()
    const c = await connect()
    await a.query('BEGIN')
    await b.query('BEGIN')

    const thirdQuery = c.query('SELECT count(*) FROM users')
    const third = track(thirdQuery)
    await waitForWaiting(server(), 1)
    await waitForLockHeldLonger(server(), NOT_BORROWED_MS)
    expect(third.settled).toBe(false)

    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    await b.query('COMMIT')
    // Loan over: the waiter may borrow now.
    expect((await thirdQuery).rows).toEqual([
      ['1'],
    ])
    await a.query('COMMIT')
  })

  it.each([
    'BEGIN ISOLATION LEVEL SERIALIZABLE',
    'BEGIN READ ONLY',
    'START TRANSACTION ISOLATION LEVEL REPEATABLE READ',
  ])('does not borrow with %j', async (sql) => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    const begin = b.query(sql)
    const state = track(begin)
    await waitForWaiting(server(), 1)
    await waitForLockHeldLonger(server(), NOT_BORROWED_MS)
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await begin).status).toBe(TransactionStatus.InTransaction)
    await b.query('COMMIT')
  })

  it('does not borrow with BEGIN sent through Parse', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    const begin = b.send(Buffer.concat([
      parse('', 'BEGIN'),
      bindAndExecute(''),
      sync(),
    ]))
    const state = track(begin)
    await waitForWaiting(server(), 1)
    await waitForLockHeldLonger(server(), NOT_BORROWED_MS)
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await begin).status).toBe(TransactionStatus.InTransaction)
    await b.query('COMMIT')
  })

  it.each([
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'BEGIN',
    'SAVEPOINT s1',
  ])('disconnects a borrower that sends %j inside the loan, the owner\'s transaction stays intact', async (sql) => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    await b.query('BEGIN')
    await b.query(`INSERT INTO users (name) VALUES ('b')`)
    const closed = new Promise<void>(resolve => b.socket.once('close', () => resolve()))
    b.socket.write(simpleQuery(sql))
    await closed

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })
})

describe('server: logging and switching off transaction loans', () => {
  it('logs a loan once, with the borrower\'s first real statement', async () => {
    const warnings: string[] = []
    const noop = () => {}
    const logger: Logger = {
      debug: noop,
      info: noop,
      warn: (text: string) => {
        warnings.push(text)
      },
      error: noop,
    }
    const server = await startTestServer({ logger })
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(USERS_TABLE_SQL)
      setup.close()
      const a = await WireClient.connect(server.port)
      const b = await WireClient.connect(server.port)
      await a.query('BEGIN')
      await a.query(`INSERT INTO users (name) VALUES ('a')`)
      await engineQuery(b, 'SELECT count(*) FROM users')
      await engineQuery(b, 'SELECT count(*) FROM users')
      await a.query('COMMIT')

      const borrows = warnings.filter(text => text.includes('ran inside the open transaction'))
      expect(borrows).toHaveLength(1)
      expect(borrows[0]).toContain('statement: SELECT count(*) FROM users')
      expect(borrows[0]).toContain(`transaction was at: INSERT INTO users (name) VALUES ('…')`)
      a.close()
      b.close()
    }
    finally {
      await server.close()
    }
  })

  it('terminates the idle borrower and rolls back both clients after a lock timeout', async () => {
    const server = await startTestServer({ lockTimeoutMs: TEST_BORROW_AFTER_MS * 3 })
    const clients: WireClient[] = []
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(USERS_TABLE_SQL)
      setup.close()
      const [a, b, c] = await Promise.all([1, 2, 3].map(() => WireClient.connect(server.port)))
      if (!a || !b || !c)
        throw new Error('clients missing')
      clients.push(a, b, c)
      await a.query('BEGIN')
      await a.query(`INSERT INTO users (name) VALUES ('a')`)
      await b.query('BEGIN')
      await b.query(`INSERT INTO users (name) VALUES ('b')`)

      a.socket.write(simpleQuery('SELECT 1'))
      await waitForStatement(server, a, 'SELECT 1')
      const aClosed = new Promise<void>(resolve => a.socket.once('close', () => resolve()))
      const bClosed = new Promise<void>(resolve => b.socket.once('close', () => resolve()))
      // A waiting connection arms the lock timeout for a.
      const count = c.query('SELECT count(*) FROM users')
      await Promise.all([aClosed, bClosed])
      expect(a.fatalCodes).toEqual(['57P01'])
      expect(b.fatalCodes).toEqual(['57P01'])

      expect(await count).toEqual({
        rows: [
          ['0'],
        ],
        errors: [],
        status: TransactionStatus.Idle,
      })
    }
    finally {
      for (const client of clients) {
        client.close()
      }
      await server.close()
    }
  })

  it('still waits with BEGIN when borrowing is switched off', async () => {
    const off = await startTestServer({
      prisma: { borrowAfterMs: 0 },
    })
    try {
      const a = await WireClient.connect(off.port)
      const b = await WireClient.connect(off.port)
      await a.query('BEGIN')
      const begin = b.query('BEGIN')
      const state = track(begin)
      await waitForWaiting(off, 1)
      await waitForLockHeldLonger(off, NOT_BORROWED_MS)
      expect(state.settled).toBe(false)
      await a.query('COMMIT')
      expect((await begin).status).toBe(TransactionStatus.InTransaction)
      await b.query('COMMIT')
      a.close()
      b.close()
    }
    finally {
      await off.close()
    }
  })
})
