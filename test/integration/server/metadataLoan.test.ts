import type { SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cstr, FrontendMessageType, message, sync, TARGET_STATEMENT, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer, TEST_BORROW_AFTER_MS, waitForStatus } from '../../helpers/server.ts'
import { bindAndExecute, int16, parse, track, WireClient } from '../../helpers/wire.ts'
import { USERS_TABLE_SQL, waitForWaiting } from './context.ts'

const run = promisify(execFile)
const HAS_PGBENCH = spawnSync('pgbench', ['--version']).status === 0

describe.each([
  ['off', 0],
  ['on', TEST_BORROW_AFTER_MS],
])('server: Parse while another connection is idle in its transaction (borrowing %s)', (_borrowing, borrowAfterMs) => {
  let server: SidegresServer
  const clients: WireClient[] = []

  async function connect(params: Readonly<Record<string, string>> = {}, applicationName = 'spec') {
    const client = await WireClient.connect(server.port, 'postgres', applicationName, params)
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    server = await startTestServer({
      prisma: { borrowAfterMs },
    })
    const setup = await WireClient.connect(server.port)
    await setup.query(`${USERS_TABLE_SQL}; CREATE ROLE metadata_role; CREATE TYPE metadata_mood AS ENUM ('ok', 'sad'); CREATE DOMAIN metadata_positive AS int`)
    setup.close()
  })

  afterEach(async () => {
    for (const client of clients.splice(0))
      client.close()
    await waitForStatus(server, (status) => {
      expect(status.lock.owner).toBeNull()
    })
    const cleanup = await WireClient.connect(server.port)
    await cleanup.query('TRUNCATE users')
    cleanup.close()
  })

  afterAll(async () => {
    await server.close()
  })

  async function openTransaction() {
    const a = await connect()
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    return a
  }

  it('answers Parse and Sync at once, and Bind then waits for the transaction', async () => {
    const a = await openTransaction()
    const b = await connect()

    const parsed = await b.send(Buffer.concat([
      parse('count_users', 'SELECT count(*) FROM users'),
      message(FrontendMessageType.Describe, Buffer.from(TARGET_STATEMENT), cstr('count_users')),
      sync(),
    ]))
    expect(parsed.errors).toEqual([])
    expect(parsed.status).toBe(TransactionStatus.Idle)
    expect(b.received).toEqual(expect.arrayContaining(['1', 't', 'T']))

    const counted = b.send(Buffer.concat([
      bindAndExecute('count_users'),
      sync(),
    ]))
    const state = track(counted)
    await waitForWaiting(server, 1)
    expect(state.settled).toBe(false)
    expect((await a.query('COMMIT')).errors).toEqual([])
    const result = await counted
    expect(result.errors).toEqual([])
    expect(result.rows).toEqual([
      ['1'],
    ])
    expect(b.fatalCodes).toEqual([])
  })

  it('keeps the transaction intact when the Parse fails', async () => {
    const a = await openTransaction()
    const b = await connect()

    const parsed = await b.send(Buffer.concat([
      parse('broken', 'SELECT * FROM missing_table'),
      sync(),
    ]))
    expect(parsed.errors).toHaveLength(1)
    expect(parsed.status).toBe(TransactionStatus.Idle)

    const inside = await a.query('SELECT count(*) FROM users')
    expect(inside.errors).toEqual([])
    expect(inside.status).toBe(TransactionStatus.InTransaction)
    expect(inside.rows).toEqual([
      ['1'],
    ])
    expect((await a.query('COMMIT')).errors).toEqual([])
    expect((await b.query('SELECT count(*) FROM users')).rows).toEqual([
      ['1'],
    ])
  })

  it.each([
    ['search_path', `SET LOCAL search_path TO pg_catalog`],
    ['role', `SET LOCAL ROLE metadata_role`],
  ])('waits when the transaction has another %s', async (_setting, sql) => {
    const a = await openTransaction()
    expect((await a.query(sql)).errors).toEqual([])
    const b = await connect()

    const parsed = b.send(Buffer.concat([
      parse('count_users', 'SELECT count(*) FROM users'),
      sync(),
    ]))
    const state = track(parsed)
    await waitForWaiting(server, 1)
    expect(state.settled).toBe(false)
    await a.query('COMMIT')
    expect((await parsed).errors).toEqual([])
    expect((await b.send(Buffer.concat([
      bindAndExecute('count_users'),
      sync(),
    ]))).rows).toEqual([
      ['1'],
    ])
  })

  /** B's Parse of `sql` waits for A until `end` runs on A; then B's statement gives what it gives B as a simple query. */
  async function expectParseWaits(a: WireClient, b: WireClient, sql: string, end: string) {
    const parsed = b.send(Buffer.concat([
      parse('waits', sql),
      sync(),
    ]))
    const state = track(parsed)
    await waitForWaiting(server, 1)
    expect(state.settled).toBe(false)
    expect((await a.query(end)).errors).toEqual([])
    expect((await parsed).errors).toEqual([])
    const executed = await b.send(Buffer.concat([
      bindAndExecute('waits'),
      sync(),
    ]))
    expect(executed.errors).toEqual([])
    const simple = await b.query(sql)
    expect(simple.errors).toEqual([])
    expect(executed.rows).toEqual(simple.rows)
    return executed.rows
  }

  const TOKYO_MIDNIGHT = `SELECT extract(epoch FROM '2024-01-01 00:00'::timestamptz)::bigint`

  it('waits when the transaction has another TimeZone', async () => {
    const a = await openTransaction()
    await a.query(`SET LOCAL TimeZone TO 'Asia/Tokyo'`)
    const b = await connect()
    expect(await expectParseWaits(a, b, TOKYO_MIDNIGHT, 'COMMIT')).not.toEqual([
      ['1704034800'],
    ])
  })

  it('waits when the transaction has another standard_conforming_strings', async () => {
    const a = await openTransaction()
    await a.query('SET LOCAL standard_conforming_strings TO off')
    const b = await connect()
    expect(await expectParseWaits(a, b, String.raw`SELECT length('a\b')`, 'COMMIT')).toEqual([
      ['3'],
    ])
  })

  it('waits when the transaction has other timezone_abbreviations', async () => {
    const a = await openTransaction()
    await a.query(`SET LOCAL timezone_abbreviations TO 'India'`)
    const b = await connect()
    expect(await expectParseWaits(a, b, `SELECT extract(epoch FROM '2024-01-01 00:00 IST'::timestamptz)::bigint`, 'COMMIT')).not.toEqual([
      ['1704047400'],
    ])
  })

  it('waits when the client got another TimeZone in its startup packet', async () => {
    const a = await openTransaction()
    const b = await connect({ TimeZone: 'Asia/Tokyo' })
    expect(await expectParseWaits(a, b, TOKYO_MIDNIGHT, 'COMMIT')).toEqual([
      ['1704034800'],
    ])
  })

  it.each([
    ['ALTER TABLE', 'ALTER TABLE users ADD COLUMN extra int'],
    ['DROP TABLE', 'DROP TABLE users'],
    ['ALTER TYPE', `ALTER TYPE metadata_mood RENAME VALUE 'sad' TO 'blue'`],
    ['ALTER TYPE … ADD VALUE', `ALTER TYPE metadata_mood ADD VALUE 'happy'`],
    ['ALTER DOMAIN', 'ALTER DOMAIN metadata_positive ADD CONSTRAINT positive CHECK (VALUE > 0)'],
  ])('waits for uncommitted %s of the transaction', async (_ddl, ddl) => {
    const a = await openTransaction()
    expect((await a.query(ddl)).errors).toEqual([])
    const b = await connect()
    expect(await expectParseWaits(a, b, 'SELECT * FROM users', 'ROLLBACK')).toEqual([])
  })

  /** B's Parse and Sync are answered inside A's transaction: before any borrow threshold, without waiting for the lock. */
  async function expectParseAtOnce(b: WireClient) {
    const started = performance.now()
    const parsed = await b.send(Buffer.concat([
      parse('at_once', 'SELECT count(*) FROM users'),
      sync(),
    ]))
    expect(parsed.errors).toEqual([])
    expect(parsed.status).toBe(TransactionStatus.Idle)
    expect(performance.now() - started).toBeLessThan(TEST_BORROW_AFTER_MS)
  }

  it.each([
    ['statement_timeout', `SET statement_timeout TO '10s'`],
    ['application_name', `SET application_name TO 'other_pool'`],
  ])('lends when the transaction changed %s, which Parse never reads', async (_setting, sql) => {
    const a = await openTransaction()
    expect((await a.query(sql)).errors).toEqual([])
    await expectParseAtOnce(await connect())
    await a.query('COMMIT')
  })

  it('answers a Flush with nothing pending and lends the Parse after it', async () => {
    const a = await openTransaction()
    const b = await connect()
    const started = performance.now()
    const parsed = await b.send(Buffer.concat([
      message(FrontendMessageType.Flush),
      parse('after_flush', 'SELECT count(*) FROM users'),
      sync(),
    ]))
    expect(parsed.errors).toEqual([])
    expect(parsed.status).toBe(TransactionStatus.Idle)
    expect(performance.now() - started).toBeLessThan(TEST_BORROW_AFTER_MS)
    await a.query('COMMIT')
  })

  it.each<[string, Array<string | Buffer>]>([
    [
      'BEGIN',
      ['BEGIN'],
    ],
    [
      'BEGIN and SET',
      [`BEGIN; SET LOCAL lock_timeout TO '5s'`],
    ],
    [
      'a committed SELECT',
      ['SELECT 1; COMMIT; BEGIN'],
    ],
    [
      'COMMIT and BEGIN in a later query',
      ['BEGIN; SELECT 1', 'COMMIT; BEGIN'],
    ],
    [
      'COMMIT and BEGIN as Executes of one batch',
      [
        'BEGIN; SELECT 1',
        Buffer.concat([
          parse('', 'COMMIT'),
          bindAndExecute(''),
          parse('', 'BEGIN'),
          bindAndExecute(''),
          sync(),
        ]),
      ],
    ],
  ])('waits a moment after %s alone, so the transaction can still set its isolation level', async (_opened, steps) => {
    const a = await connect()
    // Both connected first: the METADATA_DELAY_MS window covers only the Parse, the wait check and the SET.
    const b = await connect()
    for (const step of steps) {
      const result = typeof step === 'string'
        ? await a.query(step)
        : await a.send(step)
      expect(result.errors).toEqual([])
      expect(result.status).toBe(TransactionStatus.InTransaction)
    }
    const parsed = b.send(Buffer.concat([
      parse('before_snapshot', 'SELECT count(*) FROM users'),
      sync(),
    ]))
    const state = track(parsed)
    await waitForWaiting(server, 1)
    expect(state.settled).toBe(false)
    const isolation = await a.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    expect(isolation.errors).toEqual([])
    expect((await a.query('SHOW transaction_isolation')).rows).toEqual([
      ['serializable'],
    ])
    expect((await a.query('COMMIT')).errors).toEqual([])
    expect((await parsed).errors).toEqual([])
  })

  it('lends when the client has another application_name from its startup packet', async () => {
    const a = await openTransaction()
    await expectParseAtOnce(await connect({}, 'pool_b'))
    await a.query('COMMIT')
  })

  it('keeps a suspended unnamed portal of the transaction usable', async () => {
    const a = await connect()
    await a.query('BEGIN')
    const first = await a.send(Buffer.concat([
      parse('', 'SELECT generate_series(1, 3)'),
      message(FrontendMessageType.Bind, cstr(''), cstr(''), int16(0), int16(0), int16(0)),
      message(FrontendMessageType.Execute, cstr(''), Buffer.from([0, 0, 0, 1])),
      sync(),
    ]))
    expect(first.rows).toEqual([
      ['1'],
    ])
    const b = await connect()
    const parsed = b.send(Buffer.concat([
      parse('later', 'SELECT 1'),
      sync(),
    ]))
    if (borrowAfterMs === 0) {
      // The unnamed portal is not renamed: the loan's savepoint query would drop it.
      const state = track(parsed)
      await waitForWaiting(server, 1)
      expect(state.settled).toBe(false)
    }
    const rest = await a.send(Buffer.concat([
      message(FrontendMessageType.Execute, cstr(''), Buffer.alloc(4)),
      sync(),
    ]))
    expect(rest.errors).toEqual([])
    expect(rest.rows).toEqual([
      ['2'],
      ['3'],
    ])
    await a.query('COMMIT')
    expect((await parsed).errors).toEqual([])
  })
})

describe.skipIf(!HAS_PGBENCH)(`server: pgbench with prepared statements on one thread${HAS_PGBENCH ? '' : ' (skipped: pgbench not found on PATH)'}`, () => {
  let server: SidegresServer

  beforeAll(async () => {
    server = await startTestServer({
      prisma: { borrowAfterMs: 0 },
    })
  })

  afterAll(async () => {
    await server.close()
  })

  it('runs four clients without waiting on each other forever', async () => {
    const connection = [
      '-h',
      '127.0.0.1',
      '-p',
      String(server.port),
      '-U',
      'postgres',
    ]
    const env = { ...process.env, PGPASSWORD: 'postgres', PGCONNECT_TIMEOUT: '10' }
    // Server-side data generation: COPY FROM STDIN is refused.
    await run('pgbench', [
      ...connection,
      '-i',
      '-I',
      'dtGp',
      '-s',
      '1',
      'postgres',
    ], { env, timeout: 60_000 })
    const { stdout } = await run('pgbench', [
      ...connection,
      '-n',
      '-M',
      'prepared',
      '-c',
      '4',
      '-j',
      '1',
      '-t',
      '20',
      'postgres',
    ], { env, timeout: 60_000 })
    expect(stdout).toContain('number of transactions actually processed: 80/80')
  }, 120_000)
})
