import type { LockOwner } from '../../../src/database/index.ts'
import type { Logger } from '../../../src/logger.ts'
import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { BORROW_SAVEPOINT, classifyBorrowSql, TransactionSharing } from '../../../src/prisma/index.ts'
import { BackendMessageType, cstr, errorResponse, FrontendMessageType, int32, message, parseFrontendMessage, readFinalStatus, simpleQuery, sync, TARGET_STATEMENT, TransactionStatus } from '../../../src/protocol/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { flushMicrotasks, settle } from '../../helpers/settle.ts'

const DENY_KEYWORDS = [
  'BEGIN',
  'START TRANSACTION',
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'SAVEPOINT s1',
  'RELEASE SAVEPOINT s1',
  'PREPARE q AS SELECT 1',
  'DEALLOCATE q',
  'COPY users FROM stdin',
  'LOCK TABLE users',
  'LISTEN channel',
  'UNLISTEN channel',
  'NOTIFY channel',
  'VACUUM',
  'DISCARD ALL',
  'SET search_path TO public',
  'DO $$BEGIN NULL; END$$',
  'CALL update_users()',
  'EXECUTE q',
  'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
  'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
]

const PLAIN_BEGINS = [
  'BEGIN',
  'START TRANSACTION',
  'BEGIN WORK',
  'BEGIN TRANSACTION',
]

function recordingLogger() {
  const warnings: string[] = []
  const errors: string[] = []
  const noop = () => {}
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: (text: string) => {
      warnings.push(text)
    },
    error: (text: string) => {
      errors.push(text)
    },
  }
  return { logger, warnings, errors }
}

function owner(id: number, lastSql = `statement of ${id}`): LockOwner {
  return { id, kind: 'connection', lastSql }
}

function int16(value: number) {
  const buf = Buffer.alloc(2)
  buf.writeInt16BE(value)
  return buf
}

const parseMessage = (name: string, sql: string) => parseFrontendMessage(message(FrontendMessageType.Parse, cstr(name), cstr(sql), int16(0)))
const bindMessage = (statement: string) => parseFrontendMessage(message(FrontendMessageType.Bind, cstr(''), cstr(statement), int16(0), int16(0), int16(0)))
const queryMessage = (sql: string) => parseFrontendMessage(simpleQuery(sql))
const executeMessage = () => parseFrontendMessage(message(FrontendMessageType.Execute, cstr(''), int32(0)))

function sharingFor(id = 1) {
  const { logger, warnings, errors } = recordingLogger()
  const shared = new TransactionSharing({ logger })
  return {
    shared,
    sharing: shared.forConnection(owner(id)),
    warnings,
    errors,
  }
}

describe('transactionSharing: which messages may borrow', () => {
  it.each(DENY_KEYWORDS.filter(sql => !PLAIN_BEGINS.includes(sql)))('never borrows %s', (sql) => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage(sql))).toBe(false)
    expect(sharing.mayBorrow(queryMessage(`  \n${sql.toLowerCase()}`))).toBe(false)
    expect(sharing.mayBorrow(parseMessage('', sql))).toBe(false)
  })

  it.each(PLAIN_BEGINS)('borrows a plain %s only as a simple Query, to start a transaction loan', (sql) => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage(sql))).toBe(true)
    expect(sharing.mayBorrow(queryMessage(`  \n${sql.toLowerCase()};`))).toBe(true)
    expect(sharing.mayBorrow(parseMessage('', sql))).toBe(false)
  })

  it.each([
    'BEGIN ISOLATION LEVEL SERIALIZABLE',
    'BEGIN READ ONLY',
    'START TRANSACTION READ WRITE',
    'BEGIN DEFERRABLE',
    'BEGIN; SELECT 1',
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
  ])('does not borrow %j: a transaction with options or more statements', (sql) => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage(sql))).toBe(false)
  })

  it('refuses a query when any of its statements is denied', () => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage('SELECT 1; COMMIT'))).toBe(false)
    expect(sharing.mayBorrow(queryMessage('SELECT 1; SELECT 2'))).toBe(true)
  })

  it('allows ordinary statements, also when they contain a keyword later', () => {
    const { sharing } = sharingFor()
    for (const sql of [
      'SELECT 1',
      `INSERT INTO users (name) VALUES ('begin')`,
      'UPDATE users SET name = name',
      'DELETE FROM users',
      'SELECT * FROM commits',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      'MERGE INTO users USING other ON users.id = other.id WHEN MATCHED THEN DO NOTHING',
      'TABLE users',
      'VALUES (1)',
    ]) {
      expect(sharing.mayBorrow(queryMessage(sql))).toBe(true)
      expect(sharing.mayBorrow(parseMessage('', sql))).toBe(true)
    }
  })

  it('allows named Describe and Close, Flush and Sync, and waits for unknown Execute or unsupported messages', () => {
    const { sharing } = sharingFor()
    const allowed = [
      message(FrontendMessageType.Describe, Buffer.from(TARGET_STATEMENT), cstr('s1')),
      message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr('s1')),
      message(FrontendMessageType.Flush),
      sync(),
    ]
    const refused = [
      executeMessage().raw,
      message(FrontendMessageType.Terminate),
      message(FrontendMessageType.CopyDone),
      message(FrontendMessageType.CopyFail, cstr('x')),
      message('d', Buffer.from('data')),
    ]
    expect(allowed.map(raw => sharing.mayBorrow(parseFrontendMessage(raw)))).toEqual([true, true, true, true])
    expect(refused.map(raw => sharing.mayBorrow(parseFrontendMessage(raw)))).toEqual([false, false, false, false, false])
  })

  it('remembers named statements: Bind of an allowed one borrows, of a denied one does not', () => {
    const { sharing } = sharingFor()
    sharing.observeMessage(parseMessage('allowed', 'SELECT 1'), message(BackendMessageType.ParseComplete))
    sharing.observeMessage(parseMessage('denied', 'COMMIT'), message(BackendMessageType.ParseComplete))
    expect(sharing.mayBorrow(bindMessage('allowed'))).toBe(true)
    expect(sharing.mayBorrow(bindMessage('denied'))).toBe(false)
  })

  it('does not replace confirmed metadata with an unconfirmed or rejected Parse', () => {
    const { sharing } = sharingFor()
    sharing.observeMessage(parseMessage('s1', 'COMMIT'), message(BackendMessageType.ParseComplete))
    expect(sharing.mayBorrow(bindMessage('s1'))).toBe(false)
    const reparse = parseMessage('s1', 'SELECT 1')
    expect(sharing.mayBorrow(reparse)).toBe(true)
    sharing.observeMessage(reparse, errorResponse('duplicate statement'))
    expect(sharing.mayBorrow(bindMessage('s1'))).toBe(false)
  })

  it('keeps the exclusions per connection', () => {
    const { shared } = sharingFor()
    const a = shared.forConnection(owner(1))
    const b = shared.forConnection(owner(2))
    a.observeMessage(parseMessage('s1', 'SELECT 1'), message(BackendMessageType.ParseComplete))
    expect(a.mayBorrow(bindMessage('s1'))).toBe(true)
    expect(b.mayBorrow(bindMessage('s1'))).toBe(false)
  })

  it('requires a safe Parse and confirmed Bind before executing the unnamed portal', () => {
    const { sharing } = sharingFor()
    const bind = bindMessage('')
    sharing.observeMessage(parseMessage('', 'COMMIT'), message(BackendMessageType.ParseComplete))
    expect(sharing.mayBorrow(bind)).toBe(false)
    sharing.observeMessage(bind, message(BackendMessageType.BindComplete))
    expect(sharing.mayBorrow(executeMessage())).toBe(false)
    sharing.observeMessage(parseMessage('', 'SELECT 1'), message(BackendMessageType.ParseComplete))
    expect(sharing.mayBorrow(bindMessage(''))).toBe(true)
    expect(sharing.mayBorrow(executeMessage())).toBe(false)
    sharing.observeMessage(bind, message(BackendMessageType.BindComplete))
    expect(sharing.mayBorrow(executeMessage())).toBe(true)
    sharing.forgetUnnamed()
    expect(sharing.mayBorrow(bind)).toBe(false)
    expect(sharing.mayBorrow(executeMessage())).toBe(false)
  })

  it.each([
    'SELECT 1; /* nested /* comment */ */ COMMIT',
    'SELECT 1; -- comment\nROLLBACK',
    `SELECT 'ambiguous\\string'`,
    `SELECT $unclosed$`,
    `SELECT 1 /* unclosed`,
  ])('waits on transaction control or ambiguous SQL in %j', (sql) => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage(sql))).toBe(false)
    expect(sharing.mayBorrow(parseMessage('named', sql))).toBe(false)
  })

  it.each([
    `SELECT ';COMMIT'`,
    `SELECT 'a'';COMMIT'`,
    `SELECT $$;ROLLBACK$$`,
    `SELECT E'a\\'b; COMMIT'`,
    `SELECT ";COMMIT" FROM users`,
    `SELECT "col"";ROLLBACK" FROM users`,
    `SELECT 1 -- ;COMMIT`,
    `/* leading /* nested */ comment */ SELECT 1`,
  ])('allows SQL with quoted and commented separators %j', (sql) => {
    const { sharing } = sharingFor()
    expect(sharing.mayBorrow(queryMessage(sql))).toBe(true)
    expect(sharing.mayBorrow(parseMessage('', sql))).toBe(true)
  })
})

describe('transactionSharing: transaction control', () => {
  it.each([
    ['BEGIN', 'begin'],
    ['begin work;', 'begin'],
    ['  START TRANSACTION ; ', 'begin'],
    ['COMMIT', 'commit'],
    ['end transaction', 'commit'],
    ['COMMIT WORK;', 'commit'],
    ['ROLLBACK', 'rollback'],
    ['abort', 'rollback'],
    ['ROLLBACK TRANSACTION', 'rollback'],
    ['BEGIN ISOLATION LEVEL SERIALIZABLE', null],
    ['COMMIT AND CHAIN', null],
    ['ROLLBACK TO SAVEPOINT s1', null],
    ['COMMIT; SELECT 1', null],
    ['COMMIT /* trailing comment */;', 'commit'],
    ['/* prefix */ BEGIN /* option */ TRANSACTION', 'begin'],
    ['SELECT 1', null],
  ])('classifies %j as %s', (sql, expected) => {
    expect(classifyBorrowSql(sql).control).toBe(expected)
  })

  it.each([
    ['DEALLOCATE ALL', true],
    ['DEALLOCATE PREPARE ALL', true],
    ['DEALLOCATE "all"', false],
    ['DEALLOCATE all_prepared', false],
    ['DEALLOCATE ALL; SELECT 1', false],
  ])('recognizes standalone DEALLOCATE ALL commands in %j', (sql, expected) => {
    expect(classifyBorrowSql(sql).deallocateAll).toBe(expected)
  })
})

describe('transactionSharing: which transactions are lent', () => {
  it.each([
    'psql',
    'pg_dump',
    'pg_restore',
    'psql 18.1',
  ])('never lends transactions of application %s', (name) => {
    const { sharing } = sharingFor()
    sharing.setApplicationName(name)
    expect(sharing.lendsTransaction).toBe(false)
    sharing.transactionEnded()
    expect(sharing.lendsTransaction).toBe(false)
  })

  it('lends transactions of other applications', () => {
    const { sharing } = sharingFor()
    for (const name of ['', 'app', 'prisma', 'my-psql']) {
      sharing.setApplicationName(name)
      expect(sharing.lendsTransaction).toBe(true)
    }
  })

  it.each([
    'BEGIN',
    'begin;',
    'BEGIN TRANSACTION',
    'BEGIN WORK',
    'START TRANSACTION',
    'START TRANSACTION;',
    '  \n  BEGIN',
    'begin transaction',
    'start transaction',
    'SELECT 1',
    'INSERT INTO users DEFAULT VALUES',
    'BEGIN; SELECT 1; INSERT INTO users DEFAULT VALUES',
    'BEGIN TRANSACTION; UPDATE users SET name = name;',
  ])('keeps lending after %j', (sql) => {
    const { sharing } = sharingFor()
    sharing.noteStatement(sql)
    expect(sharing.lendsTransaction).toBe(true)
  })

  it.each([
    'BEGIN ISOLATION LEVEL SERIALIZABLE',
    'begin read only',
    'BEGIN TRANSACTION READ WRITE',
    'BEGIN WORK ISOLATION LEVEL REPEATABLE READ',
    'START TRANSACTION READ ONLY',
    'START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY',
    'BEGIN NOT DEFERRABLE',
    'BEGIN DEFERRABLE',
    '  start transaction\n read only',
    'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
    'DECLARE c CURSOR FOR SELECT 1',
    'LOCK TABLE users IN EXCLUSIVE MODE',
    'BEGIN; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'SELECT 1; DECLARE c CURSOR FOR SELECT 1',
    'BEGIN;LOCK TABLE users',
    'BEGIN; /* prefix */ LOCK TABLE users',
    'SET /* prefix */ TRANSACTION READ ONLY',
    `SELECT 'ambiguous\\string'`,
    `SELECT 1 /* unclosed`,
  ])('stops lending the current transaction after %j', (sql) => {
    const { sharing } = sharingFor()
    sharing.noteStatement('BEGIN')
    expect(sharing.lendsTransaction).toBe(true)
    sharing.noteStatement(sql)
    expect(sharing.lendsTransaction).toBe(false)
    sharing.transactionEnded()
    expect(sharing.lendsTransaction).toBe(true)
  })
})

describe('transactionSharing: savepoint around a borrow', () => {
  const opened: Database[] = []

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(database => database.close()))
  })

  async function setup() {
    const clock = new FakeClock()
    const database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    })
    opened.push(database)
    await database.query('CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL)')
    return { clock, database }
  }

  /** Owner `a` opens a transaction, borrower `b` is granted the borrow by the lock. */
  async function borrowFrom(database: Database, clock: FakeClock, ownerSql: string) {
    const a = owner(1, 'BEGIN')
    const b = owner(2, 'SELECT count(*) FROM users')
    await database.lock.acquire(a)
    await database.query('BEGIN')
    await database.query(ownerSql)
    database.lock.markOwnerIdleInTransaction()
    const granted = settle(database.lock.acquire(b, { mayBorrow: true }))
    clock.advance(1000)
    await flushMicrotasks()
    expect(granted.value).toBe('borrowed')
    return { a, b }
  }

  it('runs the borrower behind a savepoint and logs each statement pair once', async () => {
    const { clock, database } = await setup()
    const { logger, warnings } = recordingLogger()
    const shared = new TransactionSharing({ logger })
    const { a, b } = await borrowFrom(database, clock, `INSERT INTO users (name) VALUES ('owner')`)
    const sharing = shared.forConnection(b)

    expect(await sharing.begin(database)).toBe(true)
    expect(sharing.isBorrowing).toBe(true)
    await database.query(`INSERT INTO users (name) VALUES ('borrower')`)
    await sharing.end(database, { rollback: true })
    expect(sharing.isBorrowing).toBe(false)

    const count = await database.query('SELECT count(*) FROM users')
    expect(count.toString('latin1')).toContain('\u0000\u0000\u0000\u00011')
    expect(readFinalStatus(count)).toBe(TransactionStatus.InTransaction)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('statement: SELECT count(*) FROM users')
    expect(warnings[0]).toContain('transaction was at: BEGIN')
    expect(warnings[0]).toContain('e.g. the global Prisma client')

    // Same pair again: no second log line.
    shared.logBorrowOnce(b, a)
    expect(warnings).toHaveLength(1)
  })

  it('releases the savepoint and keeps the borrower\'s writes when it succeeds', async () => {
    const { clock, database } = await setup()
    const { b } = await borrowFrom(database, clock, 'SELECT 1')
    const sharing = new TransactionSharing({ logger: recordingLogger().logger }).forConnection(b)
    await sharing.begin(database)
    await database.query(`INSERT INTO users (name) VALUES ('borrower')`)
    await sharing.end(database, { rollback: false })
    const savepointGone = await database.query(`ROLLBACK TO SAVEPOINT ${BORROW_SAVEPOINT}`)
    expect(savepointGone.toString('latin1')).toContain('does not exist')
  })

  it('returns false and ends the borrow when the owner\'s transaction cannot take a savepoint', async () => {
    const { clock, database } = await setup()
    const { a, b } = await borrowFrom(database, clock, 'SELECT broken')
    const { logger, warnings } = recordingLogger()
    const sharing = new TransactionSharing({ logger }).forConnection(b)

    expect(await sharing.begin(database)).toBe(false)
    expect(sharing.isBorrowing).toBe(false)
    expect(warnings).toEqual([])

    // The borrow has ended: the owner gets the lock back at once, the borrower now waits like everyone else.
    const ownerBack = settle(database.lock.acquire(a))
    const borrowerWaits = settle(database.lock.acquire(b))
    await flushMicrotasks()
    expect(ownerBack.value).toBe('owned')
    expect(borrowerWaits.done).toBe(false)
  })

  it('logs instead of throwing when leaving the borrow fails', async () => {
    const { clock, database } = await setup()
    const { b } = await borrowFrom(database, clock, 'SELECT 1')
    const { logger, errors } = recordingLogger()
    const sharing = new TransactionSharing({ logger }).forConnection(b)
    await sharing.begin(database)
    await database.query(`RELEASE SAVEPOINT ${BORROW_SAVEPOINT}`)
    await database.close()
    opened.splice(0)
    await sharing.end(database, { rollback: true })
    expect(errors).toEqual(['[#2] leaving borrowed transaction failed:'])
    expect(sharing.isBorrowing).toBe(false)
  })

  it('keeps a transaction loan open across statements and allows only its own DEALLOCATE ALL, COMMIT and ROLLBACK', async () => {
    const { clock, database } = await setup()
    const { b } = await borrowFrom(database, clock, 'SELECT 1')
    const sharing = new TransactionSharing({ logger: recordingLogger().logger }).forConnection(b)
    expect(await sharing.begin(database, 'transaction')).toBe(true)
    expect(sharing.isBorrowing).toBe(true)
    expect(sharing.inTransactionLoan).toBe(true)

    for (const sql of [
      'DEALLOCATE ALL',
      'deallocate prepare all;',
      'COMMIT',
      'END',
      'ROLLBACK',
      'ABORT',
      'SELECT 1',
    ]) {
      expect(sharing.mayBorrow(queryMessage(sql))).toBe(true)
    }
    for (const sql of [
      'BEGIN',
      'START TRANSACTION',
      'SET TRANSACTION READ ONLY',
      'SAVEPOINT s1',
      'DEALLOCATE q',
      'SELECT 1; COMMIT',
      'COMMIT AND CHAIN',
      'ROLLBACK TO SAVEPOINT s1',
    ]) {
      expect(sharing.mayBorrow(queryMessage(sql))).toBe(false)
    }
    expect(sharing.mayBorrow(parseMessage('', 'COMMIT'))).toBe(false)

    await sharing.end(database, { rollback: false })
    expect(sharing.isBorrowing).toBe(false)
    expect(sharing.inTransactionLoan).toBe(false)
  })

  it('does not allow DEALLOCATE ALL, COMMIT or ROLLBACK in a statement loan', async () => {
    const { clock, database } = await setup()
    const { b } = await borrowFrom(database, clock, 'SELECT 1')
    const sharing = new TransactionSharing({ logger: recordingLogger().logger }).forConnection(b)
    await sharing.begin(database)
    expect(sharing.inTransactionLoan).toBe(false)
    for (const sql of [
      'DEALLOCATE ALL',
      'COMMIT',
      'ROLLBACK',
      'BEGIN',
    ]) {
      expect(sharing.mayBorrow(queryMessage(sql))).toBe(false)
    }
    await sharing.end(database, { rollback: false })
  })

  it('logs a transaction loan once, at the borrower\'s first statement after BEGIN and DEALLOCATE ALL', async () => {
    const { clock, database } = await setup()
    const { logger, warnings } = recordingLogger()
    const b: LockOwner & { lastSql: string } = { id: 2, kind: 'connection', lastSql: 'BEGIN' }
    await borrowFrom(database, clock, `INSERT INTO users (name) VALUES ('owner')`)
    const sharing = new TransactionSharing({ logger }).forConnection(b)
    await sharing.begin(database, 'transaction')
    sharing.noteStatement('BEGIN')
    sharing.noteStatement('DEALLOCATE ALL')
    expect(warnings).toEqual([])
    b.lastSql = 'SELECT count(*) FROM users'
    sharing.noteStatement(b.lastSql)
    sharing.noteStatement('SELECT 2')
    await sharing.end(database, { rollback: false })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('statement: SELECT count(*) FROM users')
    expect(warnings[0]).toContain('transaction was at: BEGIN')
  })

  it('logs a transaction loan without statements when it ends', async () => {
    const { clock, database } = await setup()
    const { logger, warnings } = recordingLogger()
    const { b } = await borrowFrom(database, clock, 'SELECT 1')
    const sharing = new TransactionSharing({ logger }).forConnection(b)
    await sharing.begin(database, 'transaction')
    expect(warnings).toEqual([])
    await sharing.end(database, { rollback: true })
    expect(warnings).toHaveLength(1)
  })

  it('rolls back only the borrower\'s writes of a transaction loan', async () => {
    const { clock, database } = await setup()
    const { b } = await borrowFrom(database, clock, `INSERT INTO users (name) VALUES ('owner')`)
    const sharing = new TransactionSharing({ logger: recordingLogger().logger }).forConnection(b)
    await sharing.begin(database, 'transaction')
    await database.query(`INSERT INTO users (name) VALUES ('borrower 1')`)
    await database.query(`INSERT INTO users (name) VALUES ('borrower 2')`)
    await sharing.end(database, { rollback: true })
    const count = await database.query('SELECT count(*) FROM users')
    expect(count.toString('latin1')).toContain('\u0000\u0000\u0000\u00011')
    expect(readFinalStatus(count)).toBe(TransactionStatus.InTransaction)
  })
})
