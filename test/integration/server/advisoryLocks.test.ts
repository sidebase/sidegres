import type { SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import net from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { CANCEL_REQUEST_CODE, cstr, FrontendMessageType, int32, message, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { SHARED_ADVISORY_WARNING } from '../../../src/server/advisoryGuard.ts'
import { startTestServer, TEST_BORROW_AFTER_MS } from '../../helpers/server.ts'
import { bindAndExecute, int16, parse, WireClient } from '../../helpers/wire.ts'
import { useTestServer, waitForWaiting } from './context.ts'

const TRY = (key: number) => `select pg_try_advisory_lock(${key}) as got`

async function cancelRequest(port: number, processId: number, secretKey: number) {
  const socket = net.connect({ port, host: '127.0.0.1' })
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
  socket.on('error', () => {})
  socket.write(Buffer.concat([
    int32(16),
    int32(CANCEL_REQUEST_CODE),
    int32(processId),
    int32(secretKey),
  ]))
  await closed
}

describe('server: advisory locks per connection', () => {
  const { connect, server } = useTestServer()

  async function cancel(processId: number, secretKey: number) {
    const socket = net.connect({ port: server().port, host: '127.0.0.1' })
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    socket.on('error', () => {})
    socket.write(Buffer.concat([
      int32(16),
      int32(CANCEL_REQUEST_CODE),
      int32(processId),
      int32(secretKey),
    ]))
    await closed
  }

  function settled<T>(promise: Promise<T>) {
    const state = { done: false }
    void promise.then(() => {
      state.done = true
    })
    return state
  }

  // Pools send it between clients (PgBouncer's server_reset_query); in Postgres it includes pg_advisory_unlock_all().
  it('dISCARD ALL releases the session locks of its connection only', async () => {
    const a = await connect()
    const b = await connect()
    // Twice: re-entrant.
    expect((await a.query(TRY(51))).rows).toEqual([
      ['t'],
    ])
    expect((await a.query(TRY(51))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(52))).rows).toEqual([
      ['t'],
    ])
    const waiting = b.query('select pg_advisory_lock(51)')
    expect((await a.query('DISCARD ALL')).errors).toEqual([])
    expect((await waiting).errors).toEqual([])
    expect((await a.query(TRY(52))).rows).toEqual([
      ['f'],
    ])
    expect((await a.query('select pg_advisory_unlock(51)')).rows).toEqual([
      ['f'],
    ])
  })

  it('keeps a lock from other connections until its owner unlocks', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(TRY(42))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(42))).rows).toEqual([
      ['f'],
    ])
    expect((await a.query(TRY(42))).rows).toEqual([
      ['t'],
    ])
    expect((await a.query('select pg_advisory_unlock(42)')).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(42))).rows).toEqual([
      ['f'],
    ])
    expect((await a.query('select pg_advisory_unlock(42)')).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(42))).rows).toEqual([
      ['t'],
    ])
    const notHeld = await a.query('select pg_advisory_unlock(42)')
    expect(notHeld.rows).toEqual([
      ['f'],
    ])
  })

  it('takes a free lock once: one unlock releases it', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('select pg_advisory_lock(11)')
    expect((await a.query('select pg_advisory_unlock(11)')).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(11))).rows).toEqual([
      ['t'],
    ])
  })

  it('unlock_all releases only the caller\'s locks', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('select pg_advisory_lock(1)')
    await b.query('select pg_advisory_lock(2)')
    expect((await b.query('select pg_advisory_unlock_all()')).rows).toEqual([
      [''],
    ])
    expect((await b.query(TRY(1))).rows).toEqual([
      ['f'],
    ])
    expect((await a.query(TRY(2))).rows).toEqual([
      ['t'],
    ])
  })

  it('makes a blocking lock wait, without the database lock, until unlock or disconnect', async () => {
    const a = await connect()
    const b = await connect()
    const c = await connect()
    await a.query('select pg_advisory_lock(7)')
    const waiting = b.query('select pg_advisory_lock(7)')
    const state = settled(waiting)
    // Others keep working meanwhile.
    expect((await c.query('select 1')).rows).toEqual([
      ['1'],
    ])
    expect(state.done).toBe(false)
    a.close()
    expect((await waiting).rows).toEqual([
      [''],
    ])
    const next = c.query('select pg_advisory_lock(7)')
    const nextState = settled(next)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(nextState.done).toBe(false)
    await b.query('select pg_advisory_unlock(7)')
    expect((await next).errors).toEqual([])
  })

  it('ends advisory portals with their transaction, an implicit one at Sync', async () => {
    const a = await connect()
    const b = await connect()
    await a.send(Buffer.concat([
      parse('adv', 'select pg_advisory_lock(61)'),
      message(FrontendMessageType.Bind, cstr('p1'), cstr('adv'), int16(0), int16(0), int16(0)),
      sync(),
    ]))
    const gone = await a.send(Buffer.concat([
      message(FrontendMessageType.Execute, cstr('p1'), int32(0)),
      sync(),
    ]))
    // The name as PGlite sees it: portals are namespaced per connection.
    expect(gone.errors).toEqual([
      expect.stringMatching(/^portal "\w*p1" does not exist$/),
    ])
    expect((await b.query(TRY(61))).rows).toEqual([
      ['t'],
    ])
    await b.query('select pg_advisory_unlock(61)')
    await a.query('begin')
    await a.send(Buffer.concat([
      message(FrontendMessageType.Bind, cstr('p2'), cstr('adv'), int16(0), int16(0), int16(0)),
      sync(),
    ]))
    const kept = await a.send(Buffer.concat([
      message(FrontendMessageType.Execute, cstr('p2'), int32(0)),
      sync(),
    ]))
    expect(kept.errors).toEqual([])
    await a.query('commit')
  })

  it('keeps tracking a savepoint portal across DEALLOCATE ALL: the portal lives on', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin; savepoint a; savepoint b')
    await a.query('select pg_advisory_xact_lock(63)')
    await a.send(Buffer.concat([
      parse('sp', 'savepoint a'),
      message(FrontendMessageType.Bind, cstr('p1'), cstr('sp'), int16(0), int16(0), int16(0)),
      sync(),
    ]))
    expect((await a.query('DEALLOCATE ALL')).errors).toEqual([])
    const executed = await a.send(Buffer.concat([
      message(FrontendMessageType.Execute, cstr('p1'), int32(0)),
      sync(),
    ]))
    expect(executed.errors).toEqual([])
    // The newer `a` is rolled back to: the lock taken before it stays, as in Postgres.
    await a.query('rollback to a')
    expect((await b.query(TRY(63))).rows).toEqual([
      ['f'],
    ])
    await a.query('rollback')
  })

  it.each(['DEALLOCATE ALL', 'DISCARD ALL'])('drops advisory statements on %s', async (reset) => {
    const a = await connect()
    await a.send(Buffer.concat([
      parse('adv', 'select pg_advisory_lock(62)'),
      sync(),
    ]))
    expect((await a.query(reset)).errors).toEqual([])
    const gone = await a.send(Buffer.concat([
      message(FrontendMessageType.Bind, cstr(''), cstr('adv'), int16(0), int16(0), int16(0)),
      message(FrontendMessageType.Execute, cstr(''), int32(0)),
      sync(),
    ]))
    expect(gone.errors).toEqual([
      expect.stringMatching(/^prepared statement "\w*adv" does not exist$/),
    ])
  })

  it('cancels a waiting lock with 57014', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('select pg_advisory_lock(8)')
    const waiting = b.query('select pg_advisory_lock(8)')
    await new Promise(resolve => setTimeout(resolve, 50))
    await cancel(b.processId, b.secretKey ?? 0)
    const result = await waiting
    expect(result.errors).toEqual(['canceling statement due to user request'])
    expect(b.errorCodes).toEqual(['57014'])
    expect((await b.query(TRY(8))).rows).toEqual([
      ['f'],
    ])
  })

  it('fails the open transaction on a canceled wait or a bad key, like Postgres', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('select pg_advisory_lock(12)')
    await b.query('begin')
    const waiting = b.query('select pg_advisory_lock(12)')
    await new Promise(resolve => setTimeout(resolve, 50))
    await a.query('select 1')
    await cancel(b.processId, b.secretKey ?? 0)
    const canceled = await waiting
    expect(b.errorCodes).toEqual(['57014'])
    expect(canceled.status).toBe(TransactionStatus.FailedTransaction)
    await b.query('rollback')

    await b.query('begin')
    const bad = await b.send(Buffer.concat([
      parse('bad', 'select pg_advisory_lock($1)'),
      message(FrontendMessageType.Bind, cstr(''), cstr('bad'), int16(0), int16(1), int32(3), Buffer.from('abc'), int16(0)),
      message(FrontendMessageType.Execute, cstr(''), int32(0)),
      sync(),
    ]))
    expect(bad.errors).toEqual(['invalid input syntax for type bigint'])
    expect(bad.status).toBe(TransactionStatus.FailedTransaction)
    await b.query('rollback')
    // Outside a transaction it is answered here.
    expect((await b.send(Buffer.concat([
      message(FrontendMessageType.Bind, cstr(''), cstr('bad'), int16(0), int16(1), int32(3), Buffer.from('abc'), int16(0)),
      message(FrontendMessageType.Execute, cstr(''), int32(0)),
      sync(),
    ]))).status).toBe(TransactionStatus.Idle)
  })

  it('answers NULL keys with NULL and takes no lock', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query('select pg_advisory_lock(null)')).rows).toEqual([
      [null],
    ])
    expect((await a.query('select pg_try_advisory_lock(13, null)')).rows).toEqual([
      [null],
    ])
    expect((await a.send(Buffer.concat([
      parse('', 'select pg_try_advisory_lock($1)'),
      message(FrontendMessageType.Bind, cstr(''), cstr(''), int16(0), int16(1), int32(-1), int16(0)),
      message(FrontendMessageType.Execute, cstr(''), int32(0)),
      sync(),
    ]))).rows).toEqual([
      [null],
    ])
    expect((await b.query(TRY(13))).rows).toEqual([
      ['t'],
    ])
  })

  it('fails the connection that closes a cycle of advisory waits with 40P01', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('select pg_advisory_lock(21)')
    await b.query('select pg_advisory_lock(22)')
    const waiting = a.query('select pg_advisory_lock(22)')
    await new Promise(resolve => setTimeout(resolve, 50))
    const failed = await b.query('select pg_advisory_lock(21)')
    expect(failed.errors).toEqual(['deadlock detected'])
    expect(b.errorCodes).toEqual(['40P01'])
    await b.query('select pg_advisory_unlock(22)')
    expect((await waiting).errors).toEqual([])
    expect((await b.query('select pg_try_advisory_lock(22)')).rows).toEqual([
      ['f'],
    ])
  })

  it('fails a waiter that holds the database lock with 40P01 when the holder waits for it', async () => {
    const holder = await connect()
    const waiter = await connect()
    await holder.query('select pg_advisory_lock(9)')
    await waiter.query('create table deadlocked (x int)')
    await waiter.query('begin; insert into deadlocked values (1)')
    // The holder queues behind the waiter's transaction (CREATE never borrows it).
    const queued = holder.query('create table after_deadlock (x int)')
    await new Promise(resolve => setTimeout(resolve, 50))
    const failed = await waiter.query('select pg_advisory_lock(9)')
    expect(failed.errors).toEqual(['deadlock detected'])
    expect(waiter.errorCodes).toEqual(['40P01'])
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    await waiter.query('rollback')
    expect((await queued).errors).toEqual([])
    expect((await holder.query('select count(*) from deadlocked')).rows).toEqual([
      ['0'],
    ])
  })

  it('detects the deadlock when the holder queues later', { timeout: 10_000 }, async () => {
    const holder = await connect()
    const waiter = await connect()
    await holder.query('select pg_advisory_lock(10)')
    await waiter.query('begin; select 1')
    const waiting = waiter.query('select pg_advisory_lock(10)')
    await new Promise(resolve => setTimeout(resolve, 50))
    const queued = holder.query('create table after_later (x int)')
    const failed = await waiting
    expect(failed.errors).toEqual(['deadlock detected'])
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    await waiter.query('rollback')
    expect((await queued).errors).toEqual([])
  })

  it('holds transaction-level locks until the transaction ends', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    expect((await a.query('select pg_advisory_xact_lock(5)')).status).toBe(TransactionStatus.InTransaction)
    expect((await b.query(TRY(5))).rows).toEqual([
      ['f'],
    ])
    await a.query('commit')
    expect((await b.query(TRY(5))).rows).toEqual([
      ['t'],
    ])
  })

  it('releases a transaction-level lock of a batch cancelled while it waited for the database', async () => {
    const owner = await connect()
    await owner.query('BEGIN')
    await owner.query('SELECT 1')
    const a = await connect()
    const pending = a.send(Buffer.concat([
      parse('', 'select pg_advisory_xact_lock(1313)'),
      bindAndExecute(''),
      parse('r13s2', 'select 42'),
      bindAndExecute('r13s2'),
    ]))
    await waitForWaiting(server(), 1)
    await cancel(a.processId, a.secretKey ?? 0)
    await a.writeFlushed(sync())
    expect((await pending).status).toBe(TransactionStatus.Idle)
    await owner.query('COMMIT')
    const c = await connect()
    expect((await c.query(TRY(1313))).rows).toEqual([
      ['t'],
    ])
  })

  it('releases transaction-level locks taken after a savepoint on ROLLBACK TO, as Postgres does', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    await a.query('select pg_advisory_xact_lock(11)')
    await a.query('savepoint s1')
    await a.query('select pg_advisory_xact_lock(12)')
    await a.query('savepoint "S2"; select 1')
    await a.query('select pg_try_advisory_xact_lock(13)')
    await a.query('rollback to savepoint "S2"')
    expect((await b.query(TRY(13))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(12))).rows).toEqual([
      ['f'],
    ])
    // RELEASE hands the lock to the enclosing level: a later ROLLBACK TO of an outer savepoint frees it.
    await a.query('savepoint s3')
    await a.query('select pg_advisory_xact_lock(14)')
    await a.query('release s3')
    await a.query('ROLLBACK TO S1')
    expect((await b.query(TRY(12))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(14))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(11))).rows).toEqual([
      ['f'],
    ])
    await a.query('commit')
    expect((await b.query(TRY(11))).rows).toEqual([
      ['t'],
    ])
  })

  it('keeps transaction-level locks when a BEGIN ATOMIC body hides statement ends', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    await a.query('select pg_advisory_xact_lock(31)')
    await a.query('CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SELECT 2')
    expect((await b.query(TRY(31))).rows).toEqual([
      ['f'],
    ])
    await a.query('commit')
    expect((await b.query(TRY(31))).rows).toEqual([
      ['t'],
    ])
  })

  it('releases nothing on ROLLBACK TO after a U& savepoint name it cannot read', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    await a.query('savepoint n')
    await a.query('select pg_advisory_xact_lock(41)')
    await a.query('savepoint U&"\\006E"')
    await a.query('select pg_advisory_xact_lock(42)')
    await a.query('rollback to n')
    expect((await b.query(TRY(41))).rows).toEqual([
      ['f'],
    ])
    await a.query('rollback')
    expect((await b.query(TRY(41))).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(TRY(42))).rows).toEqual([
      ['t'],
    ])
  })

  it.each([
    ['a BEGIN ATOMIC body', 'CREATE FUNCTION f1() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SAVEPOINT a'],
    ['SQL the lexer cannot read', `SAVEPOINT a; SELECT 'x\\'`],
  ])('releases nothing on ROLLBACK TO after a savepoint made in %s', async (_, batch) => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    await a.query('savepoint a')
    await a.query('savepoint b')
    await a.query('select pg_advisory_xact_lock(51)')
    expect((await a.query(batch)).errors).toEqual([])
    await a.query('rollback to a')
    expect((await b.query(TRY(51))).rows).toEqual([
      ['f'],
    ])
    await a.query('rollback')
    expect((await b.query(TRY(51))).rows).toEqual([
      ['t'],
    ])
  })

  it('holds locks per connection for keys given as expressions, evaluated by the engine', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`select pg_advisory_lock(hashtext('jobs'))`)).errors).toEqual([])
    expect((await b.query(`select pg_try_advisory_lock(hashtext('jobs')) as got`)).rows).toEqual([
      ['f'],
    ])
    expect((await a.query('select pg_try_advisory_lock(1 + 1, 6 / 2) as "Got"')).rows).toEqual([
      ['t'],
    ])
    expect((await b.query('select pg_try_advisory_lock(2, 3)')).rows).toEqual([
      ['f'],
    ])
    expect((await a.query(`select pg_advisory_unlock(hashtext('jobs'))`)).rows).toEqual([
      ['t'],
    ])
    expect((await b.query(`select pg_try_advisory_lock(hashtext('jobs'))`)).rows).toEqual([
      ['t'],
    ])
  })

  it('fails a key out of its cast\'s range like Postgres', async () => {
    const a = await connect()
    await a.query('select pg_advisory_lock(5000000000::int)')
    expect(a.errorCodes).toEqual(['22003'])
  })

  it('holds hash keys of migration tools per connection', async () => {
    const a = await connect()
    const b = await connect()
    for (const key of [
      `('x' || md5('migrate'))::bit(64)::bigint`,
      `('x' || encode(sha256('migrate'::bytea), 'hex'))::bit(64)::bigint`,
    ]) {
      expect((await a.query(`select pg_try_advisory_lock(${key})`)).rows).toEqual([
        ['t'],
      ])
      expect((await b.query(`select pg_try_advisory_lock(${key})`)).rows).toEqual([
        ['f'],
      ])
    }
  })

  it('passes keys with effects through: the settings guard still refuses them', async () => {
    const a = await connect()
    await a.query(`select pg_advisory_lock(length(set_config('log_statement', 'all', false)))`)
    expect(a.errorCodes).toEqual(['0A000'])
    expect((await a.query('show log_statement')).rows).toEqual([
      ['none'],
    ])
    // A set-returning key goes to the engine as it is: one shared session.
    expect((await a.query('select pg_try_advisory_lock(generate_series(81, 83))')).rows).toHaveLength(3)
  })

  it('evaluates expression keys inside the open transaction, and fails a bad one like Postgres', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('begin')
    await a.query('create table advisory_keys (v bigint)')
    await a.query('savepoint s')
    expect((await a.query('select pg_advisory_xact_lock(70 + 7)')).errors).toEqual([])
    expect((await b.query(TRY(77))).rows).toEqual([
      ['f'],
    ])
    await a.query('rollback to s')
    expect((await b.query(TRY(77))).rows).toEqual([
      ['t'],
    ])
    expect((await a.query('select pg_advisory_lock(5 order by 1)')).errors).toHaveLength(1)
    expect(a.errorCodes).toEqual(['42809'])
    await a.query('rollback')
    await a.query('begin')
    expect((await a.query('select pg_advisory_lock(1 / 0)')).errors).toEqual(['division by zero'])
    expect(a.errorCodes).toEqual(['42809', '22012'])
    expect((await a.query('select 1')).errors).toEqual(['current transaction is aborted, commands ignored until end of transaction block'])
    await a.query('rollback')
    expect((await a.query(`select to_regclass('advisory_keys') is null`)).rows).toEqual([
      ['t'],
    ])
  })

  it('follows savepoints sent through the extended protocol of a real driver', async () => {
    const { port } = server()
    const client = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
    })
    await client.connect()
    const b = await connect()
    try {
      await client.query('begin')
      await client.query({ name: 'sp', text: 'savepoint inner_sp' })
      await client.query({
        text: 'select pg_advisory_xact_lock($1)',
        values: [21],
      })
      expect((await b.query(TRY(21))).rows).toEqual([
        ['f'],
      ])
      await client.query({ name: 'rb', text: 'rollback to savepoint inner_sp' })
      expect((await b.query(TRY(21))).rows).toEqual([
        ['t'],
      ])
      await client.query('commit')
    }
    finally {
      await client.end()
    }
  })

  it('fails a lock past the lock table with 53200 and a hint, like Postgres out of shared memory', { timeout: 30_000 }, async () => {
    const { port } = server()
    const client = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
    })
    await client.connect()
    try {
      for (let key = 0; key < 6400; key++)
        await client.query(`select pg_advisory_lock(${1_000_000 + key})`)
      await expect(client.query('select pg_try_advisory_lock(42)')).rejects.toMatchObject({
        code: '53200',
        message: 'out of shared memory',
        hint: expect.stringContaining('at most 6400 advisory locks'),
      })
      // A key it holds is taken again.
      expect((await client.query('select pg_try_advisory_lock(1000000) as got')).rows).toEqual([
        { got: true },
      ])
      // Inside a transaction it fails the transaction, as an error would.
      await client.query('begin')
      await expect(client.query('select pg_advisory_xact_lock(42)')).rejects.toMatchObject({
        code: '53200',
        hint: expect.any(String),
      })
      await expect(client.query('select 1')).rejects.toMatchObject({ code: '25P02' })
      await client.query('rollback')
      await client.query('select pg_advisory_unlock_all()')
      expect((await client.query('select pg_try_advisory_lock(42) as got')).rows).toEqual([
        { got: true },
      ])
    }
    finally {
      await client.end()
    }
  })

  it('answers extended calls with parameters, text and binary', async () => {
    const a = await connect()
    const b = await connect()
    const key = Buffer.alloc(8)
    key.writeBigInt64BE(99n)
    const bindExecute = (binary: boolean) => Buffer.concat([
      message(FrontendMessageType.Bind, cstr(''), cstr('try'), int16(1), int16(1), int16(1), int32(8), key, int16(1), int16(binary ? 1 : 0)),
      message(FrontendMessageType.Execute, cstr(''), int32(0)),
    ])
    expect((await a.send(Buffer.concat([
      parse('try', 'select pg_try_advisory_lock($1)'),
      bindExecute(false),
      sync(),
    ]))).rows).toEqual([
      ['t'],
    ])
    expect((await b.send(Buffer.concat([
      parse('try', 'select pg_try_advisory_lock($1)'),
      bindExecute(false),
      sync(),
    ]))).rows).toEqual([
      ['f'],
    ])
    expect((await b.send(Buffer.concat([
      bindExecute(false),
      sync(),
    ]))).rows).toEqual([
      ['f'],
    ])
    expect((await a.send(Buffer.concat([
      bindExecute(true),
      sync(),
    ]))).rows).toEqual([
      ['\u0001'],
    ])
  })

  it('encodes each column of a several-call select in its own Bind result format', async () => {
    const a = await connect()
    const bind = (...formats: number[]) => message(FrontendMessageType.Bind, cstr(''), cstr('two'), int16(0), int16(0), int16(formats.length), ...formats.map(int16))
    const execute = message(FrontendMessageType.Execute, cstr(''), int32(0))
    const mixed = await a.send(Buffer.concat([
      parse('two', 'select pg_try_advisory_lock(301) as text_col, pg_try_advisory_lock(302) as binary_col'),
      bind(0, 1),
      execute,
      sync(),
    ]))
    expect(mixed.errors).toEqual([])
    expect(mixed.rows).toEqual([
      ['t', '\u0001'],
    ])
    const wrongCount = await a.send(Buffer.concat([
      bind(0, 1, 0),
      execute,
      sync(),
    ]))
    expect(wrongCount.errors).toEqual([
      'bind message has 3 result formats but query has 2 columns',
    ])
    const badCode = await a.send(Buffer.concat([
      bind(2),
      execute,
      sync(),
    ]))
    expect(badCode.errors).toEqual([
      'unsupported format code: 2',
    ])
    expect((await a.query('select pg_advisory_unlock_all()')).errors).toEqual([])
  })

  it('serializes clients of a real driver like a migration lock', async () => {
    const { port } = server()
    await (await connect()).query('create table migrations (name text)')
    const migrate = async () => {
      const client = new pg.Client({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        database: 'postgres',
      })
      await client.connect()
      try {
        await client.query('SELECT pg_advisory_lock($1)', [72707369])
        const { rows } = await client.query<{ n: string }>('select count(*) as n from migrations')
        if (rows[0]?.n === '0') {
          await new Promise(resolve => setTimeout(resolve, 30))
          await client.query(`insert into migrations values ('init')`)
        }
        await client.query('SELECT pg_advisory_unlock(72707369)')
      }
      finally {
        await client.end()
      }
    }
    await Promise.all([
      migrate(),
      migrate(),
      migrate(),
    ])
    expect((await (await connect()).query('select count(*) from migrations')).rows).toEqual([
      ['1'],
    ])
  })
})

describe('server: several advisory calls in one select', () => {
  it.each([
    ['off', 0],
    ['on', TEST_BORROW_AFTER_MS],
  ])('answers each call per connection, left to right (borrowing %s)', async (_borrowing, borrowAfterMs) => {
    const server = await startTestServer({
      prisma: { borrowAfterMs },
    })
    try {
      const a = await WireClient.connect(server.port)
      const b = await WireClient.connect(server.port)
      await a.query('begin')
      await a.query('select pg_advisory_xact_lock(77)')
      expect(await b.query('SELECT pg_try_advisory_xact_lock_shared(77) AS shared, pg_try_advisory_xact_lock(77) AS excl')).toEqual({
        rows: [
          ['f', 'f'],
        ],
        errors: [],
        status: TransactionStatus.Idle,
      })
      expect((await b.send(Buffer.concat([
        parse('', 'select pg_try_advisory_lock($1) as a, pg_try_advisory_lock_shared($1) as b'),
        message(FrontendMessageType.Bind, cstr(''), cstr(''), int16(0), int16(1), int32(2), Buffer.from('77'), int16(0)),
        message(FrontendMessageType.Execute, cstr(''), int32(0)),
        sync(),
      ]))).rows).toEqual([
        ['f', 'f'],
      ])
      await a.query('commit')
      expect((await b.query('select pg_try_advisory_lock_shared(77), pg_try_advisory_lock(77)')).rows).toEqual([
        ['t', 't'],
      ])
      expect((await a.query('select pg_try_advisory_lock_shared(77) s')).rows).toEqual([
        ['f'],
      ])
      a.close()
      b.close()
    }
    finally {
      await server.close()
    }
  })

  it('names the columns like Postgres and mixes void and boolean results, also through a driver with parameters', async () => {
    const server = await startTestServer()
    const client = new pg.Client({
      host: '127.0.0.1',
      port: server.port,
      user: 'postgres',
      database: 'postgres',
    })
    try {
      await client.connect()
      const simple = await client.query('select pg_advisory_lock(5), pg_try_advisory_lock(6) as "X", pg_advisory_unlock(7) y')
      expect(simple.fields.map(field => field.name)).toEqual(['pg_advisory_lock', 'X', 'y'])
      expect(simple.rows).toEqual([
        { pg_advisory_lock: '', X: true, y: false },
      ])
      const extended = await client.query('select pg_try_advisory_lock($1) as first, pg_advisory_unlock($1) as second, pg_try_advisory_lock($2, $3)', [8, 1, 2])
      expect(extended.fields.map(field => field.name)).toEqual(['first', 'second', 'pg_try_advisory_lock'])
      expect(extended.rows).toEqual([
        { first: true, second: true, pg_try_advisory_lock: true },
      ])
    }
    finally {
      await client.end()
      await server.close()
    }
  })

  it('keeps session locks taken before a later call fails, like Postgres', async () => {
    const server = await startTestServer()
    try {
      const [a, b, c] = await Promise.all([1, 2, 3].map(() => WireClient.connect(server.port)))
      if (!a || !b || !c)
        throw new Error('no clients')
      await a.query('select pg_advisory_lock(41)')
      const waiting = b.query('select pg_advisory_lock(43), pg_advisory_lock(41)')
      // b takes 43 and starts waiting for 41 in the same turn: once 43 is taken, b waits.
      await vi.waitFor(async () => {
        expect((await c.query('select pg_try_advisory_lock(43) as got, pg_advisory_unlock(43)')).rows[0]?.[0]).toBe('f')
      })
      await cancelRequest(server.port, b.processId, b.secretKey ?? 0)
      const failed = await waiting
      expect(b.errorCodes).toEqual(['57014'])
      expect(failed.status).toBe(TransactionStatus.Idle)
      // Session locks do not follow transaction semantics: 43 stays taken.
      expect((await c.query('select pg_try_advisory_lock(43)')).rows).toEqual([
        ['f'],
      ])
      await b.query('select pg_advisory_unlock_all()')
      expect((await c.query('select pg_try_advisory_lock(43), pg_advisory_unlock(43)')).rows).toEqual([
        ['t', 't'],
      ])

      // A transaction-level lock ends with the failed (implicit) transaction.
      const xact = b.query('select pg_advisory_xact_lock(44), pg_advisory_lock(41)')
      await vi.waitFor(async () => {
        expect((await c.query('select pg_try_advisory_lock(44) as got, pg_advisory_unlock(44)')).rows[0]?.[0]).toBe('f')
      })
      await cancelRequest(server.port, b.processId, b.secretKey ?? 0)
      expect((await xact).status).toBe(TransactionStatus.Idle)
      expect((await c.query('select pg_try_advisory_lock(44), pg_advisory_unlock(44)')).rows).toEqual([
        ['t', 't'],
      ])

      // In an open transaction it stays until ROLLBACK; the WARNING of an earlier call comes before the error.
      await b.query('begin')
      const received = b.received.length
      const explicit = b.query('select pg_advisory_unlock(99), pg_advisory_xact_lock(45), pg_advisory_lock(41)')
      await vi.waitFor(async () => {
        expect((await c.query('select pg_try_advisory_lock(45) as got, pg_advisory_unlock(45)')).rows[0]?.[0]).toBe('f')
      })
      await cancelRequest(server.port, b.processId, b.secretKey ?? 0)
      expect((await explicit).status).toBe(TransactionStatus.FailedTransaction)
      expect(b.received.slice(received)).toEqual(['N', 'E', 'Z'])
      expect((await c.query('select pg_try_advisory_lock(45)')).rows).toEqual([
        ['f'],
      ])
      await b.query('rollback')
      expect((await c.query('select pg_try_advisory_lock(45)')).rows).toEqual([
        ['t'],
      ])
      for (const client of [a, b, c])
        client.close()
    }
    finally {
      await server.close()
    }
  })
})

describe('server: advisory calls the server does not answer', () => {
  const warnings: string[] = []
  const debug: string[] = []
  let current: SidegresServer | null = null

  beforeAll(async () => {
    current = await startTestServer({
      logger: {
        ...silentLogger,
        level: 'debug',
        debug: (...args: unknown[]) => {
          debug.push(args.map(String).join(' '))
        },
        warn: (...args: unknown[]) => {
          warnings.push(args.map(String).join(' '))
        },
      },
    })
  })

  it('logs one query line per advisory execute, prepared calls too', async () => {
    const a = await WireClient.connect(current?.port ?? 0)
    try {
      const execute = Buffer.concat([
        message(FrontendMessageType.Bind, cstr(''), cstr('lock_q'), int16(0), int16(0), int16(0)),
        message(FrontendMessageType.Execute, cstr(''), int32(0)),
      ])
      await a.send(Buffer.concat([
        parse('lock_q', 'select pg_try_advisory_lock(4711)'),
        execute,
        execute,
        sync(),
      ]))
      expect(debug.filter(line => /\] \d+ms select pg_try_advisory_lock\(\?\)$/.test(line))).toHaveLength(2)
    }
    finally {
      a.close()
    }
  })

  afterAll(async () => {
    await current?.close()
  })

  it('passes calls inside larger SQL to the shared session and warns once per connection', async () => {
    const port = current?.port ?? 0
    const a = await WireClient.connect(port)
    try {
      expect((await a.query('begin; select pg_advisory_xact_lock(31); commit')).errors).toEqual([])
      expect((await a.query('select 1 where pg_try_advisory_lock(32)')).errors).toEqual([])
      expect(warnings.filter(line => line.includes(SHARED_ADVISORY_WARNING))).toHaveLength(1)
      const b = await WireClient.connect(port)
      expect((await b.query(`select pg_advisory_lock(hashtext('jobs'))`)).errors).toEqual([])
      b.close()
      expect(warnings.filter(line => line.includes(SHARED_ADVISORY_WARNING))).toHaveLength(1)
    }
    finally {
      a.close()
    }
  })
})
