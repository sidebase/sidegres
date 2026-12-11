import type { SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { createServer } from '../../../src/index.ts'
import { cstr, FrontendMessageType, int32, message, simpleQuery, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { TEST_BORROW_AFTER_MS } from '../../helpers/server.ts'
import { bindAndExecute, int16, parse, track, WireClient } from '../../helpers/wire.ts'
import { useTestServer, waitPastBorrowThreshold } from './context.ts'

const COMMAND_COMPLETE = 'C'

/** Waits until the borrower's statement ran inside the other transaction (its CommandComplete arrived). */
async function waitForCommandComplete(client: WireClient) {
  await vi.waitFor(() => expect(client.received).toContain(COMMAND_COMPLETE), { timeout: 10_000, interval: 20 })
}

describe('server: connection waiting for an idle open transaction (app code not using `tx`)', () => {
  const { server, connect } = useTestServer()

  it('runs inside that transaction after a while', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    const start = performance.now()
    expect(await b.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    expect(performance.now() - start).toBeGreaterThan(TEST_BORROW_AFTER_MS - 50)

    // Further statements waiting for this transaction no longer wait that long.
    const again = performance.now()
    const extended = await b.send(Buffer.concat([
      parse('', 'SELECT count(*) FROM users'),
      bindAndExecute(''),
      sync(),
    ]))
    expect(extended).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    expect(performance.now() - again).toBeLessThan(TEST_BORROW_AFTER_MS - 100)

    expect((await a.query('ROLLBACK')).status).toBe(TransactionStatus.Idle)
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })

  it('keeps the owner’s suspended unnamed portal across loans and retires each borrower portal', async () => {
    const owner = await connect()
    const borrower = await connect()
    const bind = (portal: string) => message(FrontendMessageType.Bind, cstr(portal), cstr(''), int16(0), int16(0), int16(0))
    const execute = (portal: string, limit = 0) => message(FrontendMessageType.Execute, cstr(portal), int32(limit))

    await owner.query('BEGIN')
    expect(await owner.send(Buffer.concat([
      parse('', 'SELECT generate_series(1, 3)'),
      bind(''),
      execute('', 1),
      sync(),
    ]))).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect(owner.received).toContain('s')

    const borrowerBatch = Buffer.concat([
      bind('reused'),
      execute('reused'),
      sync(),
    ])
    expect(await borrower.send(Buffer.concat([
      parse('', `SELECT 4 AS "${'x'.repeat(64)}"`),
      borrowerBatch,
    ]))).toEqual({
      rows: [
        ['4'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    expect(await borrower.send(borrowerBatch)).toEqual({
      rows: [
        ['4'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })

    expect(await owner.send(Buffer.concat([
      execute(''),
      sync(),
    ]))).toEqual({
      rows: [
        ['2'],
        ['3'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    await owner.query('COMMIT')
  })

  it('resumes an unnamed portal after a failed replacement is rolled back to a savepoint', async () => {
    const owner = await connect()
    const bind = (portal: string, statement: string) => message(FrontendMessageType.Bind, cstr(portal), cstr(statement), int16(0), int16(0), int16(0))
    const execute = (portal: string, limit = 0) => message(FrontendMessageType.Execute, cstr(portal), int32(limit))
    const control = (name: string, sql: string) => owner.send(Buffer.concat([
      parse(name, sql),
      bind(name, name),
      execute(name),
      sync(),
    ]))

    await owner.query('BEGIN')
    const suspended = await owner.send(Buffer.concat([
      parse('series', 'SELECT generate_series(1, 3)'),
      bind('', 'series'),
      execute('', 1),
      sync(),
    ]))
    expect(suspended).toMatchObject({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await control('save', 'SAVEPOINT nested')).errors).toEqual([])

    const failed = await owner.send(Buffer.concat([
      bind('', 'missing'),
      sync(),
    ]))
    expect(failed.errors).toHaveLength(1)
    expect(owner.errorCodes.at(-1)).toBe('26000')
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    expect((await control('revert', 'ROLLBACK TO SAVEPOINT nested')).status).toBe(TransactionStatus.InTransaction)

    const resumed = await owner.send(Buffer.concat([
      execute(''),
      sync(),
    ]))
    expect(resumed).toMatchObject({
      rows: [
        ['2'],
        ['3'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    for (const value of ['4', '5']) {
      const rebound = await owner.send(Buffer.concat([
        parse('', `SELECT ${value}`),
        bind('', ''),
        execute(''),
        sync(),
      ]))
      expect(rebound).toMatchObject({
        rows: [
          [value],
        ],
        errors: [],
        status: TransactionStatus.InTransaction,
      })
    }
    await owner.query('ROLLBACK')
  })

  it('keeps the transaction usable when that statement fails', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)

    const failed = await b.query('SELECT broken')
    expect(failed.errors).toHaveLength(1)
    expect(failed.status).toBe(TransactionStatus.Idle)
    const failedExtended = await b.send(Buffer.concat([
      parse('', 'SELECT broken'),
      bindAndExecute(''),
      sync(),
    ]))
    expect(failedExtended.errors).toHaveLength(1)
    expect(failedExtended.status).toBe(TransactionStatus.Idle)

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['1'],
    ])
  })

  it('commits or rolls back its writes with the transaction', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    expect((await b.query(`INSERT INTO users (name) VALUES ('b')`)).errors).toEqual([])
    await a.query('ROLLBACK')
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })

  it('rolls back only its own statements when it drops in the middle of a batch', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    b.socket.write(Buffer.concat([
      parse('', `INSERT INTO users (name) VALUES ('b')`),
      bindAndExecute(''),
    ]))
    await waitForCommandComplete(b)
    b.close()

    expect((await a.query('SELECT count(*) FROM users')).rows).toEqual([
      ['1'],
    ])
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('is disconnected when it tries to end that transaction, which stays intact', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    // No Sync: b stays inside the transaction of a.
    b.socket.write(Buffer.concat([
      parse('', `INSERT INTO users (name) VALUES ('b')`),
      bindAndExecute(''),
    ]))
    await waitForCommandComplete(b)
    const disconnected = new Promise<void>(resolve => b.socket.once('close', () => resolve()))
    b.socket.write(simpleQuery('SELECT 1; /* comment */ COMMIT'))
    await disconnected

    expect(await a.query('SELECT count(*) FROM users')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    expect((await a.query('COMMIT')).status).toBe(TransactionStatus.Idle)
  })

  it('cannot borrow a prepared transaction command after a failed safe reparse', async () => {
    const a = await connect()
    const b = await connect()
    expect((await b.send(Buffer.concat([
      parse('same', 'COMMIT'),
      sync(),
    ]))).errors).toEqual([])
    expect((await b.send(Buffer.concat([
      parse('same', 'SELECT 1'),
      sync(),
    ]))).errors).toHaveLength(1)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('owner')`)
    const execute = b.send(Buffer.concat([
      bindAndExecute('same'),
      sync(),
    ]))
    const state = track(execute)
    await waitPastBorrowThreshold(server())
    expect(state.settled).toBe(false)
    await a.query('ROLLBACK')
    expect((await execute).status).toBe(TransactionStatus.Idle)
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['0'],
    ])
  })

  it('still waits for a transaction held open by psql', async () => {
    const a = await connect('postgres', 'psql')
    const b = await connect()
    await a.query('BEGIN')
    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    await waitPastBorrowThreshold(server())
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await count).status).toBe(TransactionStatus.Idle)
  })

  it('still waits with an own transaction that has options', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    const begin = b.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    const state = track(begin)
    await waitPastBorrowThreshold(server())
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await begin).status).toBe(TransactionStatus.InTransaction)
  })

  it('still waits for a transaction with an own isolation level', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN')
    await a.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    await waitPastBorrowThreshold(server())
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await count).status).toBe(TransactionStatus.Idle)
  })

  it('still waits for a transaction opened with an own isolation level', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
    const count = b.query('SELECT count(*) FROM users')
    const state = track(count)
    await waitPastBorrowThreshold(server())
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await count).status).toBe(TransactionStatus.Idle)
  })

  it('keeps an unrelated client outside the open transaction by default', async () => {
    const off: SidegresServer = await createServer({
      dataDir: 'memory://',
      port: 0,
      hosts: ['127.0.0.1'],
    })
    try {
      const a = await WireClient.connect(off.port)
      const b = await WireClient.connect(off.port)
      await a.query('CREATE TABLE before_rollback (id int)')
      await a.query('BEGIN')
      await a.query('INSERT INTO before_rollback VALUES (1)')
      const select = b.query('SELECT count(*) FROM before_rollback')
      const state = track(select)
      await waitPastBorrowThreshold(off)
      expect(state.settled).toBe(false)
      await a.query('ROLLBACK')
      expect((await select).rows).toEqual([
        ['0'],
      ])
      a.close()
      b.close()
    }
    finally {
      await off.close()
    }
  })
})
